// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {DualPQHookeVerifier} from "./DualPQHookeVerifier.sol";

/// @title YulActorCriticBrain — In-EVM Packed-INT16 Yul Actor-Critic Online RL Engine (SYNAPSE-PQ27)
/// @notice Autonomous on-chain neural policy engine for SYNAPSE-PQ27:
///         - 16x Bit-Packed INT16 SIMD Storage (15 core parameter slots + GRU-lite h_t + EMA x_t + PQ trust-region anchor)
///         - Pure Yul (`assembly`) zero-symmetric (`sdiv`, `f(-x) == -f(x)`) Q12 matrix multiply, 16-bit `signextend`,
///           LeakyReLU(1/4), GRU-lite EMA, TD(0) temporal alignment with `h_{t-1}`, and Huber-clipped online learning
///         - Actor Trust-Region Manifold (`|w - wAnchor| <= 256`, `|b - bAnchor| <= 192` + L2 restoring pull + signed
///           action-direction modulation with inverted slippage risk sign): mathematically prevents blind same-sign
///           saturation to 12% slippage even after 2,000+ consecutive extreme rewards!
///         - Anti-poisoning smoothing & step-clamping enforced on ALL paths (evolve, cooldown fast-path, and `inferSmoothed`)
///         - On-chain 5-rule / 4-scenario anti-regression benchmark spanning distinct burn progress `x[4]` regimes
contract YulActorCriticBrain {
    int256 public constant Q12 = 4096;
    int256 public constant W_MIN = -8192; // -2.0 in Q12
    int256 public constant W_MAX = 8192; // +2.0 in Q12
    int256 public constant HUBER_DELTA = 1024; // 0.25 in Q12
    int256 public constant MAX_STEP_DELTA = 16; // max synaptic step per epoch
    int256 public constant MAX_ACTOR_DRIFT = 256; // trust-region half-width around Dual-PQ anchor weights
    int256 public constant MAX_ACTOR_BIAS_DRIFT = 192; // trust-region half-width around Dual-PQ anchor biases
    int256 public constant MAX_FEATURE_STEP_DELTA = 1024;
    uint256 public constant MIN_EVOLVE_BLOCKS = 3;

    // Constitutional Policy Hard Bounds
    uint16 public constant MIN_BURN_SPLIT_BPS = 5000;
    uint16 public constant MAX_BURN_SPLIT_BPS = 7500;
    uint16 public constant MIN_AUCTION_LAMBDA_BPS = 15;
    uint16 public constant MAX_AUCTION_LAMBDA_BPS = 200;
    uint16 public constant MIN_SURGE_MULT_BPS = 10_000;
    uint16 public constant MAX_SURGE_MULT_BPS = 30_000;
    uint16 public constant MIN_SLIPPAGE_BPS = 100;
    uint16 public constant MAX_SLIPPAGE_BPS = 1200;

    bytes32 public constant ACTION_DEEP_WEIGHTS_UPGRADE = keccak256("SYNAPSE_PQ27_DEEP_WEIGHTS_UPGRADE");

    // Lower 80 bits of _b2 hold 5 int16 output biases; bits [80..95] hold lastV; bits [96..191] hold lastBlk & epoch
    uint256 private constant B2_BIAS_MASK = (uint256(1) << 80) - 1;
    uint256 private constant B2_META_NO_LASTV_MASK = ~((uint256(1) << 96) - 1);

    struct NeuralPolicy {
        uint16 burnSplitBps; // [5000, 7500]
        uint16 auctionDecayLambdaBps; // [15, 200]
        uint16 surgeAggressionBps; // [10000, 30000]
        uint16 antiMevMaxSlippageBps; // [100, 1200]
        int32 criticValueQ12; // V(s_t) in Q12
    }

    // -------------------------------------------------------------------------
    // EXACT 15-SLOT BIT-PACKED INT16 NEURAL PARAMETERS + STATE + PQ ANCHOR
    // (All Yul reads/writes use symbolic `.slot` — zero hardcoded slot numbers!)
    // -------------------------------------------------------------------------
    uint256[8] private _w1; // 128 input->hidden int16 weights (8 slots)
    uint256 private _b1; // 16 hidden int16 biases (1 slot)
    uint256[5] private _w2; // 80 hidden->output int16 weights (5 slots: 0..3 Actor, 4 Critic)
    uint256 private _b2; // 5 output biases + packed lastV + lastEvolveBlock + epoch (1 slot)

    uint256 private _hPrev; // 16 int16 GRU-lite recurrent hidden state h_{t-1}
    uint256 private _xEma; // 8 int16 EMA-smoothed features + bit 128 init flag

    // Dual-PQ verified anchor manifold constraining online Actor adaptation
    uint256[5] private _w2Anchor;
    uint256 private _b2Anchor;

    DualPQHookeVerifier public immutable pqVerifier;
    address public immutable bootstrapper;
    address public vault;
    bool public vaultBound;

    event VaultBound(address indexed vault);
    event NeuralSynapseEvolved(
        uint256 indexed epoch,
        int32 tdErrorQ12,
        int32 rewardQ12,
        bytes32 synapseHash,
        uint16 burnSplitBps,
        uint16 surgeMultBps,
        uint16 auctionLambdaBps
    );
    event DeepWeightsUpgradedPQ(
        uint256 indexed dualEpoch,
        bytes32 indexed newSynapseHash,
        bytes32 indexed newHashChainTip,
        bool usedNativeMl,
        bool usedNativeSlh
    );

    error OnlyBootstrapper();
    error AlreadyBound();
    error ZeroAddress();
    error InvalidVaultContract();
    error OnlyVault();
    error WeightOutOfBox(uint256 slotIdx, uint256 laneIdx, int256 value);
    error BenchmarkRegressionFailed(uint8 ruleId);

    constructor(
        address pqVerifier_,
        address bootstrapper_,
        uint256[8] memory initW1,
        uint256 initB1,
        uint256[5] memory initW2,
        uint256 initB2
    ) {
        if (pqVerifier_ == address(0) || bootstrapper_ == address(0)) revert ZeroAddress();
        pqVerifier = DualPQHookeVerifier(pqVerifier_);
        bootstrapper = bootstrapper_;

        uint256 cleanB2 = initB2 & B2_BIAS_MASK;
        _validateAllWeights(initW1, initB1, initW2, cleanB2);
        _runOnChainAntiRegressionBenchmark(initW1, initB1, initW2, cleanB2);

        for (uint256 i = 0; i < 8; ++i) {
            _w1[i] = initW1[i];
        }
        _b1 = initB1;
        for (uint256 k = 0; k < 5; ++k) {
            _w2[k] = initW2[k];
            _w2Anchor[k] = initW2[k];
        }
        _b2Anchor = cleanB2;
        // Seed epoch=1, lastEvolveBlock=0, lastV=0 in upper bits of _b2
        _b2 = cleanB2 | (uint256(1) << 144);
    }

    /// @notice One-time irreversible binding of the authorized `NeuroQuantumFlapVaultV2` contract.
    function bindVault(address vault_) external {
        if (msg.sender != bootstrapper) revert OnlyBootstrapper();
        if (vaultBound) revert AlreadyBound();
        if (vault_ == address(0) || vault_.code.length == 0) revert InvalidVaultContract();
        vault = vault_;
        vaultBound = true;
        emit VaultBound(vault_);
    }

    function rlMeta() public view returns (uint48 epochNum, uint48 lastEvolveBlk, int16 lastVQ12) {
        uint256 word = _b2;
        assembly {
            lastVQ12 := signextend(1, shr(80, word))
            lastEvolveBlk := and(shr(96, word), 0xffffffffffff)
            epochNum := and(shr(144, word), 0xffffffffffff)
        }
    }

    function epoch() external view returns (uint256) {
        (uint48 ep,,) = rlMeta();
        return uint256(ep);
    }

    function lastEvolveBlock() external view returns (uint256) {
        (, uint48 blk,) = rlMeta();
        return uint256(blk);
    }

    function lastValueQ12() external view returns (int32) {
        (,, int16 v) = rlMeta();
        return int32(v);
    }

    function recurrentHiddenState() external view returns (uint256) {
        return _hPrev;
    }

    function smoothedFeaturesWord() external view returns (uint256) {
        return _xEma;
    }

    function getPackedWeights()
        external
        view
        returns (uint256[8] memory w1Out, uint256 b1Out, uint256[5] memory w2Out, uint256 b2Out)
    {
        for (uint256 i = 0; i < 8; ++i) {
            w1Out[i] = _w1[i];
        }
        b1Out = _b1;
        for (uint256 k = 0; k < 5; ++k) {
            w2Out[k] = _w2[k];
        }
        b2Out = _b2 & B2_BIAS_MASK;
    }

    /// @notice Deterministic cryptographic commitment over all 15 neural parameter slots (excluding epoch metadata).
    function synapseHash() public view returns (bytes32 h) {
        assembly {
            let ptr := mload(0x40)
            let w1Base := _w1.slot
            for { let i := 0 } lt(i, 8) { i := add(i, 1) } {
                mstore(add(ptr, mul(i, 0x20)), sload(add(w1Base, i)))
            }
            mstore(add(ptr, 0x100), sload(_b1.slot))
            let w2Base := _w2.slot
            for { let k := 0 } lt(k, 5) { k := add(k, 1) } {
                mstore(add(ptr, mul(add(9, k), 0x20)), sload(add(w2Base, k)))
            }
            mstore(add(ptr, mul(14, 0x20)), and(sload(_b2.slot), 0xffffffffffffffffffff))
            h := keccak256(ptr, 480)
        }
    }

    /// @notice Pure Yul forward inference (read-only; clamps raw inputs to [-4096, 4096]).
    function infer(int16[8] calldata x) external view returns (NeuralPolicy memory policy) {
        policy = _unpackPolicy(_yulForwardStorage(_packAndClamp8Calldata(x), _hPrev));
    }

    /// @notice Pure Yul forward inference from bit-packed 8x int16 word (clamped to [-4096, 4096]).
    function inferPacked(uint256 xPacked) external view returns (NeuralPolicy memory policy) {
        policy = _unpackPolicy(_yulForwardStorage(_clampPacked8(xPacked), _hPrev));
    }

    /// @notice Read-only forward inference with anti-flashloan EMA smoothing and step-clamping.
    function inferSmoothed(int16[8] calldata rawX) external view returns (NeuralPolicy memory policy) {
        uint256 xSmoothed = _computeSmoothedFeaturesPure(_pack8Calldata(rawX), _xEma);
        policy = _unpackPolicy(_yulForwardStorage(xSmoothed, _hPrev));
    }

    /// @notice Vault-only online forward inference + block-gated TD(0) Actor-Critic synaptic evolution.
    function evolveAndInfer(int16[8] calldata rawX, int32 rawRewardQ12)
        external
        returns (NeuralPolicy memory policy, bool evolved, int32 tdErrorQ12)
    {
        if (msg.sender != vault) revert OnlyVault();

        uint256 b2Word = _b2;
        uint256 lastBlk;
        assembly {
            lastBlk := and(shr(96, b2Word), 0xffffffffffff)
        }

        uint256 rawPacked = _pack8Calldata(rawX);

        // Block-gated anti-flashloan shield: cooldown fast-path enforces EMA smoothing and step-clamping
        if (lastBlk != 0 && block.number < lastBlk + MIN_EVOLVE_BLOCKS) {
            uint256 xSafe = _computeSmoothedFeaturesPure(rawPacked, _xEma);
            policy = _unpackPolicy(_yulForwardStorage(xSafe, _hPrev));
            return (policy, false, 0);
        }

        (policy, tdErrorQ12) = _runEvolveBranch(rawPacked, rawRewardQ12, b2Word);
        evolved = true;
    }

    function _runEvolveBranch(uint256 rawPacked, int32 rawRewardQ12, uint256 b2Word)
        internal
        returns (NeuralPolicy memory policy, int32 tdErrorQ12)
    {
        uint256 xSmoothed = _computeSmoothedFeaturesPure(rawPacked, _xEma);
        _xEma = xSmoothed | (uint256(1) << 128);

        int256 reward = int256(rawRewardQ12);
        if (reward > 4096) reward = 4096;
        if (reward < -4096) reward = -4096;

        (uint256 outPack, int256 tdErr, bytes32 newHash) = _yulEvolveStep(xSmoothed, reward, b2Word);
        policy = _unpackPolicy(outPack);
        tdErrorQ12 = int32(tdErr);

        uint256 nextEpoch = ((b2Word >> 144) & 0xffffffffffff) + 1;
        emit NeuralSynapseEvolved(
            nextEpoch,
            tdErrorQ12,
            int32(reward),
            newHash,
            policy.burnSplitBps,
            policy.surgeAggressionBps,
            policy.auctionDecayLambdaBps
        );
    }

    /// @notice Pure Yul forward pass + `h_{t-1}`-aligned zero-symmetric (`sdiv`) TD(0) online synaptic update
    ///         constrained to the Dual-PQ anchored Actor trust-region manifold.
    function _yulEvolveStep(uint256 xSmoothed, int256 reward, uint256 b2Word)
        internal
        returns (uint256 outPack, int256 tdErr, bytes32 newHash)
    {
        assembly {
            let ptr := mload(0x40)
            let xBase := add(ptr, 0x400)
            for { let i := 0 } lt(i, 8) { i := add(i, 1) } {
                mstore(add(xBase, mul(i, 0x20)), signextend(1, shr(mul(i, 16), xSmoothed)))
            }

            let hashBuf := add(ptr, 0x200)
            let w1SlotBase := _w1.slot
            for { let i := 0 } lt(i, 8) { i := add(i, 1) } {
                mstore(add(hashBuf, mul(i, 0x20)), sload(add(w1SlotBase, i)))
            }

            // Preserve h_{t-1} before writing h_t for exact TD(0) temporal credit assignment
            let hPrevWord := sload(_hPrev.slot)
            let hGradWord := hPrevWord
            {
                let b1Word := sload(_b1.slot)
                mstore(add(hashBuf, 0x100), b1Word)

                let hNewPacked := 0
                for { let j := 0 } lt(j, 16) { j := add(j, 1) } {
                    let shift := mul(j, 16)
                    let acc := 0
                    acc := add(acc, mul(signextend(1, shr(shift, mload(add(hashBuf, 0x00)))), mload(add(xBase, 0x00))))
                    acc := add(acc, mul(signextend(1, shr(shift, mload(add(hashBuf, 0x20)))), mload(add(xBase, 0x20))))
                    acc := add(acc, mul(signextend(1, shr(shift, mload(add(hashBuf, 0x40)))), mload(add(xBase, 0x40))))
                    acc := add(acc, mul(signextend(1, shr(shift, mload(add(hashBuf, 0x60)))), mload(add(xBase, 0x60))))
                    acc := add(acc, mul(signextend(1, shr(shift, mload(add(hashBuf, 0x80)))), mload(add(xBase, 0x80))))
                    acc := add(acc, mul(signextend(1, shr(shift, mload(add(hashBuf, 0xa0)))), mload(add(xBase, 0xa0))))
                    acc := add(acc, mul(signextend(1, shr(shift, mload(add(hashBuf, 0xc0)))), mload(add(xBase, 0xc0))))
                    acc := add(acc, mul(signextend(1, shr(shift, mload(add(hashBuf, 0xe0)))), mload(add(xBase, 0xe0))))

                    // Zero-symmetric truncation toward zero (f(-x) == -f(x))
                    let z := add(signextend(1, shr(shift, b1Word)), sdiv(acc, 4096))
                    if slt(z, 0) { z := sdiv(z, 4) }
                    let hVal := sdiv(add(mul(3, z), signextend(1, shr(shift, hPrevWord))), 4)
                    if sgt(hVal, 16384) { hVal := 16384 }
                    if slt(hVal, sub(0, 16384)) { hVal := sub(0, 16384) }

                    mstore(add(ptr, mul(j, 0x20)), hVal)
                    hNewPacked := or(hNewPacked, shl(shift, and(hVal, 0xffff)))
                }
                sstore(_hPrev.slot, hNewPacked)
                // Genesis epoch bootstrap when hPrevWord == 0
                if iszero(hGradWord) { hGradWord := hNewPacked }
            }

            let yBase := add(ptr, 0x500)
            let w2SlotBase := _w2.slot
            function dot16Unrolled(wSlot, hBase) -> s {
                s := add(s, mul(signextend(1, wSlot), mload(hBase)))
                s := add(s, mul(signextend(1, shr(16, wSlot)), mload(add(hBase, 0x20))))
                s := add(s, mul(signextend(1, shr(32, wSlot)), mload(add(hBase, 0x40))))
                s := add(s, mul(signextend(1, shr(48, wSlot)), mload(add(hBase, 0x60))))
                s := add(s, mul(signextend(1, shr(64, wSlot)), mload(add(hBase, 0x80))))
                s := add(s, mul(signextend(1, shr(80, wSlot)), mload(add(hBase, 0xa0))))
                s := add(s, mul(signextend(1, shr(96, wSlot)), mload(add(hBase, 0xc0))))
                s := add(s, mul(signextend(1, shr(112, wSlot)), mload(add(hBase, 0xe0))))
                s := add(s, mul(signextend(1, shr(128, wSlot)), mload(add(hBase, 0x100))))
                s := add(s, mul(signextend(1, shr(144, wSlot)), mload(add(hBase, 0x120))))
                s := add(s, mul(signextend(1, shr(160, wSlot)), mload(add(hBase, 0x140))))
                s := add(s, mul(signextend(1, shr(176, wSlot)), mload(add(hBase, 0x160))))
                s := add(s, mul(signextend(1, shr(192, wSlot)), mload(add(hBase, 0x180))))
                s := add(s, mul(signextend(1, shr(208, wSlot)), mload(add(hBase, 0x1a0))))
                s := add(s, mul(signextend(1, shr(224, wSlot)), mload(add(hBase, 0x1c0))))
                s := add(s, mul(signextend(1, shr(240, wSlot)), mload(add(hBase, 0x1e0))))
            }
            for { let k := 0 } lt(k, 5) { k := add(k, 1) } {
                let w2Slot := sload(add(w2SlotBase, k))
                mstore(add(hashBuf, mul(add(9, k), 0x20)), w2Slot)
                let sum := dot16Unrolled(w2Slot, ptr)
                mstore(add(yBase, mul(k, 0x20)), add(signextend(1, shr(mul(k, 16), b2Word)), sdiv(sum, 4096)))
            }

            let currV := mload(add(yBase, 0x80))
            if sgt(currV, 16384) { currV := 16384 }
            if slt(currV, sub(0, 16384)) { currV := sub(0, 16384) }

            // TD(0) advantage error with zero-symmetric sdiv: delta_t = R_t + (7/8)*V(s_t) - V(s_{t-1})
            tdErr := sub(add(reward, sdiv(mul(7, currV), 8)), signextend(1, shr(80, b2Word)))
            let clippedTd := tdErr
            if sgt(clippedTd, 1024) { clippedTd := 1024 }
            if slt(clippedTd, sub(0, 1024)) { clippedTd := sub(0, 1024) }

            let curEpoch := and(shr(144, b2Word), 0xffffffffffff)
            let kTarget := mod(curEpoch, 5)

            // Update rotating output head kTarget with h_{t-1}:
            // - Critic (k==4): unconstrained box [-8192, +8192]
            // - Actor (k in 0..3): signed direction + inverted slippage risk (k==3) + PQ anchor trust-region ±256!
            {
                let w2Old := mload(add(hashBuf, mul(add(9, kTarget), 0x20)))
                let w2Anc := sload(add(_w2Anchor.slot, kTarget))
                let isActor := lt(kTarget, 4)

                // Compute signed TD modulation for Actor vs pure TD for Critic
                let effTd := clippedTd
                if isActor {
                    if eq(kTarget, 3) {
                        // Slippage head: positive reward TIGHTENS slippage (inverted sign!)
                        effTd := sub(0, clippedTd)
                    }
                    if lt(kTarget, 3) {
                        // Action-direction sign modulation: reinforce sign of taken action logit y_k
                        if slt(mload(add(yBase, mul(kTarget, 0x20))), 0) {
                            effTd := sub(0, clippedTd)
                        }
                    }
                }

                let w2New := 0
                for { let j := 0 } lt(j, 16) { j := add(j, 1) } {
                    let shift := mul(j, 16)
                    let wOld := signextend(1, shr(shift, w2Old))
                    let hjPrev := signextend(1, shr(shift, hGradWord))
                    let dw := sdiv(mul(effTd, hjPrev), 65536)

                    if isActor {
                        // Elastic L2 pull toward Dual-PQ anchor + hard trust-region [wAnc - 256, wAnc + 256]
                        let wAnc := signextend(1, shr(shift, w2Anc))
                        dw := add(dw, sdiv(sub(wAnc, wOld), 16))
                        if sgt(dw, 16) { dw := 16 }
                        if slt(dw, sub(0, 16)) { dw := sub(0, 16) }
                        let wn := add(wOld, dw)
                        let lo := sub(wAnc, 256)
                        let hi := add(wAnc, 256)
                        if slt(lo, sub(0, 8192)) { lo := sub(0, 8192) }
                        if sgt(hi, 8192) { hi := 8192 }
                        if sgt(wn, hi) { wn := hi }
                        if slt(wn, lo) { wn := lo }
                        w2New := or(w2New, shl(shift, and(wn, 0xffff)))
                    }
                    if iszero(isActor) {
                        if sgt(dw, 16) { dw := 16 }
                        if slt(dw, sub(0, 16)) { dw := sub(0, 16) }
                        let wn := add(wOld, dw)
                        if sgt(wn, 8192) { wn := 8192 }
                        if slt(wn, sub(0, 8192)) { wn := sub(0, 8192) }
                        w2New := or(w2New, shl(shift, and(wn, 0xffff)))
                    }
                }
                sstore(add(w2SlotBase, kTarget), w2New)
                mstore(add(hashBuf, mul(add(9, kTarget), 0x20)), w2New)
            }

            // Update output biases in _b2 (Actor biases clamped within ±192 of _b2Anchor; Critic full box!)
            {
                let b2Anc := sload(_b2Anchor.slot)
                let dbBase := sdiv(clippedTd, 128)
                let b2BiasesNew := 0
                for { let k := 0 } lt(k, 5) { k := add(k, 1) } {
                    let shift := mul(k, 16)
                    let bk := signextend(1, shr(shift, b2Word))
                    let step := dbBase
                    if lt(k, 4) {
                        if eq(k, 3) { step := sub(0, step) }
                        if lt(k, 3) {
                            if slt(mload(add(yBase, mul(k, 0x20))), 0) { step := sub(0, step) }
                        }
                        if iszero(eq(k, kTarget)) { step := sdiv(step, 2) }
                        let bAnc := signextend(1, shr(shift, b2Anc))
                        step := add(step, sdiv(sub(bAnc, bk), 16))
                        let bn := add(bk, step)
                        let lo := sub(bAnc, 192)
                        let hi := add(bAnc, 192)
                        if slt(lo, sub(0, 8192)) { lo := sub(0, 8192) }
                        if sgt(hi, 8192) { hi := 8192 }
                        if sgt(bn, hi) { bn := hi }
                        if slt(bn, lo) { bn := lo }
                        b2BiasesNew := or(b2BiasesNew, shl(shift, and(bn, 0xffff)))
                    }
                    if eq(k, 4) {
                        if iszero(eq(k, kTarget)) { step := sdiv(step, 2) }
                        let bn := add(bk, step)
                        if sgt(bn, 8192) { bn := 8192 }
                        if slt(bn, sub(0, 8192)) { bn := sub(0, 8192) }
                        b2BiasesNew := or(b2BiasesNew, shl(shift, and(bn, 0xffff)))
                    }
                }
                let newB2Word := or(
                    b2BiasesNew,
                    or(
                        shl(80, and(currV, 0xffff)),
                        or(shl(96, and(number(), 0xffffffffffff)), shl(144, and(add(curEpoch, 1), 0xffffffffffff)))
                    )
                )
                sstore(_b2.slot, newB2Word)
                mstore(add(hashBuf, mul(14, 0x20)), b2BiasesNew)
            }

            newHash := keccak256(hashBuf, 480)

            {
                let y0 := mload(add(yBase, 0x00))
                if sgt(y0, 4096) { y0 := 4096 }
                if slt(y0, sub(0, 4096)) { y0 := sub(0, 4096) }
                let burnBps := add(5000, div(mul(add(y0, 4096), 2500), 8192))

                let y1 := mload(add(yBase, 0x20))
                if sgt(y1, 4096) { y1 := 4096 }
                if slt(y1, sub(0, 4096)) { y1 := sub(0, 4096) }
                let lambdaBps := add(15, div(mul(add(y1, 4096), 185), 8192))

                let y2 := mload(add(yBase, 0x40))
                if sgt(y2, 4096) { y2 := 4096 }
                if slt(y2, sub(0, 4096)) { y2 := sub(0, 4096) }
                let surgeBps := add(10000, div(mul(add(y2, 4096), 20000), 8192))

                let y3 := mload(add(yBase, 0x60))
                if sgt(y3, 4096) { y3 := 4096 }
                if slt(y3, sub(0, 4096)) { y3 := sub(0, 4096) }
                let slipBps := add(100, div(mul(add(y3, 4096), 1100), 8192))

                outPack := or(
                    burnBps,
                    or(shl(16, lambdaBps), or(shl(32, surgeBps), or(shl(48, slipBps), shl(64, and(currV, 0xffff)))))
                )
            }
        }
    }

    /// @notice Dual Post-Quantum (ML-DSA-65 + SLH-DSA-128s + action-bound hash-chain) deep weight upgrade guarded
    ///         by the 5-rule / 4-scenario on-chain anti-regression benchmark.
    function evolveDeepWeightsPQ(
        uint256[8] calldata newW1,
        uint256 newB1,
        uint256[5] calldata newW2,
        uint256 newB2,
        bytes32 expectedPrevTip,
        DualPQHookeVerifier.DualPQProof calldata proof
    ) external returns (bytes32 newSynapseHash, bytes32 newTip) {
        uint256 cleanB2 = newB2 & B2_BIAS_MASK;

        _validateAllWeights(newW1, newB1, newW2, cleanB2);
        _runOnChainAntiRegressionBenchmark(newW1, newB1, newW2, cleanB2);

        bytes32 payloadHash = keccak256(abi.encode(newW1, newB1, newW2, cleanB2));

        uint256 newDualEpoch;
        bool usedNativeMl;
        bool usedNativeSlh;
        (newTip, newDualEpoch, usedNativeMl, usedNativeSlh) =
            pqVerifier.consumeDualPQHashChain(expectedPrevTip, ACTION_DEEP_WEIGHTS_UPGRADE, payloadHash, proof);

        for (uint256 i = 0; i < 8; ++i) {
            _w1[i] = newW1[i];
        }
        _b1 = newB1;
        for (uint256 k = 0; k < 5; ++k) {
            _w2[k] = newW2[k];
            _w2Anchor[k] = newW2[k];
        }
        _b2Anchor = cleanB2;

        // Reset both _hPrev and stale lastV (bits [80..95]) while preserving lastBlk & epoch (bits [96..255])
        _b2 = cleanB2 | (_b2 & B2_META_NO_LASTV_MASK);
        _hPrev = 0;

        newSynapseHash = synapseHash();
        emit DeepWeightsUpgradedPQ(newDualEpoch, newSynapseHash, newTip, usedNativeMl, usedNativeSlh);
    }

    function evaluateCurrentBenchmarks()
        external
        view
        returns (
            NeuralPolicy memory bull,
            NeuralPolicy memory crash,
            NeuralPolicy memory mev,
            NeuralPolicy memory dry
        )
    {
        uint256[8] memory w1M;
        for (uint256 i = 0; i < 8; ++i) {
            w1M[i] = _w1[i];
        }
        uint256[5] memory w2M;
        for (uint256 k = 0; k < 5; ++k) {
            w2M[k] = _w2[k];
        }
        uint256 b1M = _b1;
        uint256 b2M = _b2 & B2_BIAS_MASK;

        bull = _forwardMemory(w1M, b1M, w2M, b2M, _scenarioBull());
        crash = _forwardMemory(w1M, b1M, w2M, b2M, _scenarioCrash());
        mev = _forwardMemory(w1M, b1M, w2M, b2M, _scenarioMev());
        dry = _forwardMemory(w1M, b1M, w2M, b2M, _scenarioDry());
    }

    // -------------------------------------------------------------------------
    // Pure Yul Feature Smoothing, Clamping, Forward Pass & 5-Rule Benchmark
    // -------------------------------------------------------------------------

    function _clampPacked8(uint256 rawPacked) internal pure returns (uint256 clamped) {
        assembly {
            for { let i := 0 } lt(i, 8) { i := add(i, 1) } {
                let shift := mul(i, 16)
                let v := signextend(1, shr(shift, rawPacked))
                if sgt(v, 4096) { v := 4096 }
                if slt(v, sub(0, 4096)) { v := sub(0, 4096) }
                clamped := or(clamped, shl(shift, and(v, 0xffff)))
            }
        }
    }

    /// @notice Pure zero-symmetric anti-flashloan feature smoothing.
    function _computeSmoothedFeaturesPure(uint256 rawPacked, uint256 prevWord)
        internal
        pure
        returns (uint256 smoothed)
    {
        assembly {
            let initialized := and(shr(128, prevWord), 1)
            if iszero(initialized) {
                for { let i := 0 } lt(i, 8) { i := add(i, 1) } {
                    let shift := mul(i, 16)
                    let v := signextend(1, shr(shift, rawPacked))
                    if sgt(v, 4096) { v := 4096 }
                    if slt(v, sub(0, 4096)) { v := sub(0, 4096) }
                    smoothed := or(smoothed, shl(shift, and(v, 0xffff)))
                }
            }
            if initialized {
                for { let i := 0 } lt(i, 8) { i := add(i, 1) } {
                    let shift := mul(i, 16)
                    let rawV := signextend(1, shr(shift, rawPacked))
                    if sgt(rawV, 4096) { rawV := 4096 }
                    if slt(rawV, sub(0, 4096)) { rawV := sub(0, 4096) }
                    let oldV := signextend(1, shr(shift, prevWord))
                    let diff := sub(rawV, oldV)
                    if sgt(diff, 1024) { diff := 1024 }
                    if slt(diff, sub(0, 1024)) { diff := sub(0, 1024) }
                    // Zero-symmetric sdiv(oldV + clampedTarget, 2)
                    let nextV := sdiv(add(oldV, add(oldV, diff)), 2)
                    smoothed := or(smoothed, shl(shift, and(nextV, 0xffff)))
                }
            }
        }
    }

    function _yulForwardStorage(uint256 xPacked, uint256 hPrevWord) internal view returns (uint256 outPack) {
        assembly {
            function hiddenLayerF(xp, hp, dst) {
                let x0 := signextend(1, xp)
                let x1 := signextend(1, shr(16, xp))
                let x2 := signextend(1, shr(32, xp))
                let x3 := signextend(1, shr(48, xp))
                let x4 := signextend(1, shr(64, xp))
                let x5 := signextend(1, shr(80, xp))
                let x6 := signextend(1, shr(96, xp))
                let x7 := signextend(1, shr(112, xp))

                let w1Base := add(dst, 0x200)
                mstore(w1Base, sload(_w1.slot))
                mstore(add(w1Base, 0x20), sload(add(_w1.slot, 1)))
                mstore(add(w1Base, 0x40), sload(add(_w1.slot, 2)))
                mstore(add(w1Base, 0x60), sload(add(_w1.slot, 3)))
                mstore(add(w1Base, 0x80), sload(add(_w1.slot, 4)))
                mstore(add(w1Base, 0xa0), sload(add(_w1.slot, 5)))
                mstore(add(w1Base, 0xc0), sload(add(_w1.slot, 6)))
                mstore(add(w1Base, 0xe0), sload(add(_w1.slot, 7)))
                mstore(add(w1Base, 0x100), sload(_b1.slot))

                for { let shift := 0 } lt(shift, 256) { shift := add(shift, 16) } {
                    let acc := mul(signextend(1, shr(shift, mload(w1Base))), x0)
                    acc := add(acc, mul(signextend(1, shr(shift, mload(add(w1Base, 0x20)))), x1))
                    acc := add(acc, mul(signextend(1, shr(shift, mload(add(w1Base, 0x40)))), x2))
                    acc := add(acc, mul(signextend(1, shr(shift, mload(add(w1Base, 0x60)))), x3))
                    acc := add(acc, mul(signextend(1, shr(shift, mload(add(w1Base, 0x80)))), x4))
                    acc := add(acc, mul(signextend(1, shr(shift, mload(add(w1Base, 0xa0)))), x5))
                    acc := add(acc, mul(signextend(1, shr(shift, mload(add(w1Base, 0xc0)))), x6))
                    acc := add(acc, mul(signextend(1, shr(shift, mload(add(w1Base, 0xe0)))), x7))

                    let z := add(signextend(1, shr(shift, mload(add(w1Base, 0x100)))), sdiv(acc, 4096))
                    if slt(z, 0) { z := sdiv(z, 4) }
                    let hVal := sdiv(add(mul(3, z), signextend(1, shr(shift, hp))), 4)
                    if sgt(hVal, 16384) { hVal := 16384 }
                    if slt(hVal, sub(0, 16384)) { hVal := sub(0, 16384) }
                    mstore(dst, hVal)
                    dst := add(dst, 0x20)
                }
            }

            function dot16F(wSlot, hBase) -> s {
                s := mul(signextend(1, wSlot), mload(hBase))
                s := add(s, mul(signextend(1, shr(16, wSlot)), mload(add(hBase, 0x20))))
                s := add(s, mul(signextend(1, shr(32, wSlot)), mload(add(hBase, 0x40))))
                s := add(s, mul(signextend(1, shr(48, wSlot)), mload(add(hBase, 0x60))))
                s := add(s, mul(signextend(1, shr(64, wSlot)), mload(add(hBase, 0x80))))
                s := add(s, mul(signextend(1, shr(80, wSlot)), mload(add(hBase, 0xa0))))
                s := add(s, mul(signextend(1, shr(96, wSlot)), mload(add(hBase, 0xc0))))
                s := add(s, mul(signextend(1, shr(112, wSlot)), mload(add(hBase, 0xe0))))
                s := add(s, mul(signextend(1, shr(128, wSlot)), mload(add(hBase, 0x100))))
                s := add(s, mul(signextend(1, shr(144, wSlot)), mload(add(hBase, 0x120))))
                s := add(s, mul(signextend(1, shr(160, wSlot)), mload(add(hBase, 0x140))))
                s := add(s, mul(signextend(1, shr(176, wSlot)), mload(add(hBase, 0x160))))
                s := add(s, mul(signextend(1, shr(192, wSlot)), mload(add(hBase, 0x180))))
                s := add(s, mul(signextend(1, shr(208, wSlot)), mload(add(hBase, 0x1a0))))
                s := add(s, mul(signextend(1, shr(224, wSlot)), mload(add(hBase, 0x1c0))))
                s := add(s, mul(signextend(1, shr(240, wSlot)), mload(add(hBase, 0x1e0))))
            }

            let ptr := mload(0x40)
            hiddenLayerF(xPacked, hPrevWord, ptr)

            let b2Word := sload(_b2.slot)
            let w2SlotBase := _w2.slot

            let y0 := add(signextend(1, b2Word), sdiv(dot16F(sload(w2SlotBase), ptr), 4096))
            if sgt(y0, 4096) { y0 := 4096 }
            if slt(y0, sub(0, 4096)) { y0 := sub(0, 4096) }
            let burnBps := add(5000, div(mul(add(y0, 4096), 2500), 8192))

            let y1 := add(signextend(1, shr(16, b2Word)), sdiv(dot16F(sload(add(w2SlotBase, 1)), ptr), 4096))
            if sgt(y1, 4096) { y1 := 4096 }
            if slt(y1, sub(0, 4096)) { y1 := sub(0, 4096) }
            let lambdaBps := add(15, div(mul(add(y1, 4096), 185), 8192))

            let y2 := add(signextend(1, shr(32, b2Word)), sdiv(dot16F(sload(add(w2SlotBase, 2)), ptr), 4096))
            if sgt(y2, 4096) { y2 := 4096 }
            if slt(y2, sub(0, 4096)) { y2 := sub(0, 4096) }
            let surgeBps := add(10000, div(mul(add(y2, 4096), 20000), 8192))

            let y3 := add(signextend(1, shr(48, b2Word)), sdiv(dot16F(sload(add(w2SlotBase, 3)), ptr), 4096))
            if sgt(y3, 4096) { y3 := 4096 }
            if slt(y3, sub(0, 4096)) { y3 := sub(0, 4096) }
            let slipBps := add(100, div(mul(add(y3, 4096), 1100), 8192))

            let currV := add(signextend(1, shr(64, b2Word)), sdiv(dot16F(sload(add(w2SlotBase, 4)), ptr), 4096))
            if sgt(currV, 16384) { currV := 16384 }
            if slt(currV, sub(0, 16384)) { currV := sub(0, 16384) }

            outPack := or(
                burnBps,
                or(shl(16, lambdaBps), or(shl(32, surgeBps), or(shl(48, slipBps), shl(64, and(currV, 0xffff)))))
            )
        }
    }

    function _forwardMemory(
        uint256[8] memory w1M,
        uint256 b1M,
        uint256[5] memory w2M,
        uint256 b2M,
        uint256 xPacked
    ) internal pure returns (NeuralPolicy memory policy) {
        uint256 outPack;
        assembly {
            let ptr := mload(0x40)
            let xBase := add(ptr, 0x200)
            for { let i := 0 } lt(i, 8) { i := add(i, 1) } {
                mstore(add(xBase, mul(i, 0x20)), signextend(1, shr(mul(i, 16), xPacked)))
            }

            for { let j := 0 } lt(j, 16) { j := add(j, 1) } {
                let shift := mul(j, 16)
                let acc := 0
                for { let i := 0 } lt(i, 8) { i := add(i, 1) } {
                    let wSlot := mload(add(w1M, mul(i, 0x20)))
                    acc := add(acc, mul(signextend(1, shr(shift, wSlot)), mload(add(xBase, mul(i, 0x20)))))
                }
                let z := add(signextend(1, shr(shift, b1M)), sdiv(acc, 4096))
                if slt(z, 0) { z := sdiv(z, 4) }
                let hVal := sdiv(mul(3, z), 4)
                if sgt(hVal, 16384) { hVal := 16384 }
                if slt(hVal, sub(0, 16384)) { hVal := sub(0, 16384) }
                mstore(add(ptr, mul(j, 0x20)), hVal)
            }

            let yBase := add(ptr, 0x300)
            for { let k := 0 } lt(k, 5) { k := add(k, 1) } {
                let w2Slot := mload(add(w2M, mul(k, 0x20)))
                let sum := 0
                for { let j := 0 } lt(j, 16) { j := add(j, 1) } {
                    sum := add(sum, mul(signextend(1, shr(mul(j, 16), w2Slot)), mload(add(ptr, mul(j, 0x20)))))
                }
                mstore(add(yBase, mul(k, 0x20)), add(signextend(1, shr(mul(k, 16), b2M)), sdiv(sum, 4096)))
            }

            let y0 := mload(add(yBase, 0x00))
            if sgt(y0, 4096) { y0 := 4096 }
            if slt(y0, sub(0, 4096)) { y0 := sub(0, 4096) }
            let burnBps := add(5000, div(mul(add(y0, 4096), 2500), 8192))

            let y1 := mload(add(yBase, 0x20))
            if sgt(y1, 4096) { y1 := 4096 }
            if slt(y1, sub(0, 4096)) { y1 := sub(0, 4096) }
            let lambdaBps := add(15, div(mul(add(y1, 4096), 185), 8192))

            let y2 := mload(add(yBase, 0x40))
            if sgt(y2, 4096) { y2 := 4096 }
            if slt(y2, sub(0, 4096)) { y2 := sub(0, 4096) }
            let surgeBps := add(10000, div(mul(add(y2, 4096), 20000), 8192))

            let y3 := mload(add(yBase, 0x60))
            if sgt(y3, 4096) { y3 := 4096 }
            if slt(y3, sub(0, 4096)) { y3 := sub(0, 4096) }
            let slipBps := add(100, div(mul(add(y3, 4096), 1100), 8192))

            let currV := mload(add(yBase, 0x80))
            if sgt(currV, 16384) { currV := 16384 }
            if slt(currV, sub(0, 16384)) { currV := sub(0, 16384) }

            outPack := or(
                burnBps,
                or(shl(16, lambdaBps), or(shl(32, surgeBps), or(shl(48, slipBps), shl(64, and(currV, 0xffff)))))
            )
        }
        policy = _unpackPolicy(outPack);
    }

    function _unpackPolicy(uint256 outPack) internal pure returns (NeuralPolicy memory p) {
        p.burnSplitBps = uint16(outPack & 0xffff);
        p.auctionDecayLambdaBps = uint16((outPack >> 16) & 0xffff);
        p.surgeAggressionBps = uint16((outPack >> 32) & 0xffff);
        p.antiMevMaxSlippageBps = uint16((outPack >> 48) & 0xffff);
        p.criticValueQ12 = int32(int16(uint16((outPack >> 64) & 0xffff)));
    }

    function _pack8Calldata(int16[8] calldata x) internal pure returns (uint256 packed) {
        assembly {
            packed := and(calldataload(x), 0xffff)
            packed := or(packed, shl(16, and(calldataload(add(x, 0x20)), 0xffff)))
            packed := or(packed, shl(32, and(calldataload(add(x, 0x40)), 0xffff)))
            packed := or(packed, shl(48, and(calldataload(add(x, 0x60)), 0xffff)))
            packed := or(packed, shl(64, and(calldataload(add(x, 0x80)), 0xffff)))
            packed := or(packed, shl(80, and(calldataload(add(x, 0xa0)), 0xffff)))
            packed := or(packed, shl(96, and(calldataload(add(x, 0xc0)), 0xffff)))
            packed := or(packed, shl(112, and(calldataload(add(x, 0xe0)), 0xffff)))
        }
    }

    function _packAndClamp8Calldata(int16[8] calldata x) internal pure returns (uint256 packed) {
        assembly {
            for { let i := 0 } lt(i, 8) { i := add(i, 1) } {
                let v := signextend(1, calldataload(add(x, mul(i, 0x20))))
                if sgt(v, 4096) { v := 4096 }
                if slt(v, sub(0, 4096)) { v := sub(0, 4096) }
                packed := or(packed, shl(mul(i, 16), and(v, 0xffff)))
            }
        }
    }

    function _pack8Const(int16 x0, int16 x1, int16 x2, int16 x3, int16 x4, int16 x5, int16 x6, int16 x7)
        internal
        pure
        returns (uint256)
    {
        return uint256(uint16(x0)) | (uint256(uint16(x1)) << 16) | (uint256(uint16(x2)) << 32)
            | (uint256(uint16(x3)) << 48) | (uint256(uint16(x4)) << 64) | (uint256(uint16(x5)) << 80)
            | (uint256(uint16(x6)) << 96) | (uint256(uint16(x7)) << 112);
    }

    // 4 canonical BSC Flap market stress-test tensors spanning distinct burnProgress x[4] regimes
    function _scenarioBull() internal pure returns (uint256) {
        return _pack8Const(1200, 600, -400, 1600, 200, 1000, 800, -600);
    }

    function _scenarioCrash() internal pure returns (uint256) {
        return _pack8Const(-2800, 3200, 3600, 2800, 1200, 3200, -2400, 1600);
    }

    function _scenarioMev() internal pure returns (uint256) {
        return _pack8Const(2600, 3400, 400, 1400, 2400, 800, 2800, -2400);
    }

    function _scenarioDry() internal pure returns (uint256) {
        return _pack8Const(0, 200, 0, 400, 3600, 1800, 0, 2400);
    }

    function _validateSlotBox(uint256 slotIdx, uint256 word, uint256 lanes) internal pure {
        for (uint256 j = 0; j < lanes; ++j) {
            int256 v;
            assembly {
                v := signextend(1, shr(mul(j, 16), word))
            }
            if (v < W_MIN || v > W_MAX) revert WeightOutOfBox(slotIdx, j, v);
        }
    }

    function _validateAllWeights(
        uint256[8] memory w1M,
        uint256 b1M,
        uint256[5] memory w2M,
        uint256 b2M
    ) internal pure {
        for (uint256 i = 0; i < 8; ++i) {
            _validateSlotBox(i, w1M[i], 16);
        }
        _validateSlotBox(8, b1M, 16);
        for (uint256 k = 0; k < 5; ++k) {
            _validateSlotBox(9 + k, w2M[k], 16);
        }
        _validateSlotBox(14, b2M, 5);
    }

    /// @notice 5-rule on-chain anti-regression benchmark rejecting defective or unsafe weight upgrades.
    function _runOnChainAntiRegressionBenchmark(
        uint256[8] memory w1M,
        uint256 b1M,
        uint256[5] memory w2M,
        uint256 b2M
    ) internal pure {
        NeuralPolicy memory pBull = _forwardMemory(w1M, b1M, w2M, b2M, _scenarioBull());
        NeuralPolicy memory pCrash = _forwardMemory(w1M, b1M, w2M, b2M, _scenarioCrash());
        NeuralPolicy memory pMev = _forwardMemory(w1M, b1M, w2M, b2M, _scenarioMev());
        NeuralPolicy memory pDry = _forwardMemory(w1M, b1M, w2M, b2M, _scenarioDry());

        // Rule 1: -30% Flash Crash MUST trigger strong counter-attack (>= 1.8x surge & > Dry + 0.25x)
        if (pCrash.surgeAggressionBps < 18_000 || pCrash.surgeAggressionBps < pDry.surgeAggressionBps + 2500) {
            revert BenchmarkRegressionFailed(1);
        }
        // Rule 2: Crash MUST preserve iron floor backing (burnSplit <= 7000) & Bull >= 5500
        if (pCrash.burnSplitBps > 7000 || pBull.burnSplitBps < 5500) {
            revert BenchmarkRegressionFailed(2);
        }
        // Rule 3: MEV Sandwich Spike MUST strictly tighten slippage (<= 5% and < Crash slippage)
        if (pMev.antiMevMaxSlippageBps > 500 || pMev.antiMevMaxSlippageBps >= pCrash.antiMevMaxSlippageBps) {
            revert BenchmarkRegressionFailed(3);
        }
        // Rule 4: Dry Sideways Chop MUST decay CGDA strictly faster than Bull (<= reverts!) & conserve ammo <= 1.8x
        if (pDry.auctionDecayLambdaBps <= pBull.auctionDecayLambdaBps || pDry.surgeAggressionBps > 18_000) {
            revert BenchmarkRegressionFailed(4);
        }
        // Rule 5: Normal regimes MUST keep anti-MEV slippage <= 7% and bounded Critic state-values |V(s)| <= 4096
        if (
            pBull.antiMevMaxSlippageBps > 700 || pDry.antiMevMaxSlippageBps > 700 || pBull.criticValueQ12 > 4096
                || pBull.criticValueQ12 < -4096 || pCrash.criticValueQ12 > 4096 || pCrash.criticValueQ12 < -4096
        ) {
            revert BenchmarkRegressionFailed(5);
        }
    }
}
