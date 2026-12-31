// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IPortalTypes} from "../flap/IPortal.sol";
import {YulActorCriticBrain} from "../YulActorCriticBrain.sol";
import {SynapseMathLib} from "../lib/SynapseMathLib.sol";
import {BscPqcAndCas20Lib} from "../lib/BscPqcAndCas20Lib.sol";

/// @title MockHookePrecompile71
/// @notice Simulates BSC BEP-736 Hooke native ML-DSA-65 precompile at `0x71` on Anvil BSC Fork.
///         Uses the REAL BSC Mainnet deployed ML-DSA-65 EVM verifier (`0xaf96...7126`) under the hood.
contract MockHookePrecompile71 {
    address internal constant REAL_ML_VERIFIER = 0xaf966D966D97883a8Bb52f57a8933AC36FB77126;

    fallback() external {
        if (msg.data.length != 5293) {
            bytes32 z = bytes32(0);
            assembly {
                mstore(0x00, z)
                return(0x00, 32)
            }
        }
        bytes calldata pk = msg.data[0:1952];
        bytes calldata digest = msg.data[1952:1984];
        bytes calldata sig = msg.data[1984:5293];
        (bool ok, bytes memory ret) = REAL_ML_VERIFIER.staticcall(abi.encodePacked(pk, sig, digest));
        uint256 outWord = (ok && ret.length == 32 && uint256(bytes32(ret)) == 1) ? 1 : 0;
        assembly {
            mstore(0x00, outWord)
            return(0x00, 32)
        }
    }
}

/// @title MockHookePrecompile72
/// @notice Simulates BSC BEP-736 Hooke native SLH-DSA-128s precompile at `0x72` on Anvil BSC Fork.
///         Uses the REAL BSC Mainnet deployed Glaux SLH-DSA-128s EVM verifier (`0xaa9b...5011`) under the hood.
contract MockHookePrecompile72 {
    address internal constant REAL_SLH_VERIFIER = 0xaA9B58FF401A68C546c6367549f37A8E91D45011;
    bytes4 internal constant SEL_VERIFY_PURE = 0x3187b2d4;

    fallback() external {
        if (msg.data.length != 7920) {
            bytes32 z = bytes32(0);
            assembly {
                mstore(0x00, z)
                return(0x00, 32)
            }
        }
        bytes calldata pk = msg.data[0:32];
        bytes calldata digest = msg.data[32:64];
        bytes calldata sig = msg.data[64:7920];
        bytes memory payload = abi.encodeWithSelector(SEL_VERIFY_PURE, pk, bytes(""), digest, sig);
        (bool ok, bytes memory ret) = REAL_SLH_VERIFIER.staticcall(payload);
        uint256 outWord = (ok && ret.length == 32 && uint256(bytes32(ret)) == 1) ? 1 : 0;
        assembly {
            mstore(0x00, outWord)
            return(0x00, 32)
        }
    }
}

/// @title MockFlapTaxToken
/// @notice ERC-20 with configurable transfer tax and optional transfer-to-DEAD tax for fork testing.
contract MockFlapTaxToken {
    string public name = "SYNAPSE PQ27 Test";
    string public symbol = "SYNPQ";
    uint8 public constant decimals = 18;
    uint256 public totalSupply = 1_000_000_000 ether;

    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    address public taxProcessor;
    address public feeCollector;
    uint16 public transferTaxBps;
    uint16 public deadTransferTaxBps; // Optional transfer-to-DEAD burn tax for high-tax LTV tests
    mapping(address => bool) public taxExempt;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor(address initialHolder, uint16 transferTaxBps_) {
        balanceOf[initialHolder] = totalSupply;
        transferTaxBps = transferTaxBps_;
        feeCollector = initialHolder;
        taxExempt[initialHolder] = true;
    }

    function setDeadTransferTaxBps(uint16 bps_) external {
        deadTransferTaxBps = bps_;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        return _transfer(msg.sender, to, amount);
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 cur = allowance[from][msg.sender];
        require(cur >= amount, "ALLOWANCE");
        if (cur != type(uint256).max) allowance[from][msg.sender] = cur - amount;
        return _transfer(from, to, amount);
    }

    function _transfer(address from, address to, uint256 amount) internal returns (bool) {
        require(balanceOf[from] >= amount, "BALANCE");
        balanceOf[from] -= amount;
        if (to == DEAD && deadTransferTaxBps > 0) {
            uint256 burnFee = (amount * uint256(deadTransferTaxBps)) / 10_000;
            balanceOf[feeCollector] += burnFee;
            balanceOf[DEAD] += (amount - burnFee);
            return true;
        }
        uint256 tax = 0;
        if (transferTaxBps > 0 && !taxExempt[from] && !taxExempt[to] && to != DEAD) {
            tax = (amount * uint256(transferTaxBps)) / 10_000;
            balanceOf[DEAD] += tax;
        }
        balanceOf[to] += (amount - tax);
        return true;
    }
}

/// @title MockFlapPortalCurve
/// @notice Realistic Flap V6 bonding curve Portal mock with live x*y=k pricing, 3% BNB tax rebate,
///         and arbitrary `uint8 status` override for testing Staged/InDuel/future-enum dust V2 resistance.
contract MockFlapPortalCurve {
    MockFlapTaxToken public token;
    address payable public vaultTaxReceiver;
    uint8 public rawStatus = 1; // 1 = Tradable, 4 = DEX, 5 = Staged, 7 = future enum!
    address public dexPool;

    uint256 public virtualBnbReserve = 20 ether;
    uint256 public virtualTokenReserve = 800_000_000 ether;
    uint16 public buyTaxBps = 300;

    receive() external payable {}

    function initCurve(address token_, address payable vault_, uint256 vBnb, uint256 vTok) external {
        token = MockFlapTaxToken(token_);
        vaultTaxReceiver = vault_;
        virtualBnbReserve = vBnb;
        virtualTokenReserve = vTok;
        rawStatus = 1;
        dexPool = address(0);
    }

    function setRawStatus(uint8 s) external {
        rawStatus = s;
    }

    function graduateToDex(address poolAddr) external {
        rawStatus = 4;
        dexPool = poolAddr;
    }

    function getTokenV8(address) external view returns (bytes memory) {
        // Return exact 18-word ABI encoding matching BSC Flap Portal getTokenV8 with arbitrary uint8 status!
        uint256 price = (virtualBnbReserve * 1e18) / virtualTokenReserve;
        uint256 circ = 1_000_000_000 ether - virtualTokenReserve;
        bytes memory out = new bytes(576);
        uint256 st = rawStatus;
        uint256 res = virtualBnbReserve;
        uint256 tax = buyTaxBps;
        address pl = dexPool;
        assembly {
            mstore(add(out, 0x20), st) // word 0: status
            mstore(add(out, 0x40), res) // word 1: reserve
            mstore(add(out, 0x60), circ) // word 2: circulatingSupply
            mstore(add(out, 0x80), price) // word 3: price
            mstore(add(out, 0xa0), 6) // word 4: tokenVersion
            mstore(add(out, 0x1a0), tax) // word 12: buyTaxRate
            mstore(add(out, 0x1c0), tax) // word 13: sellTaxRate
            mstore(add(out, 0x1e0), pl) // word 14: pool
            return(add(out, 0x20), 576)
        }
    }

    function swapExactInput(IPortalTypes.ExactInputParams calldata p) external payable returns (uint256 outTokens) {
        require(rawStatus == 1, "NOT_TRADABLE");
        require(msg.value == p.inputAmount && msg.value > 0, "BAD_VALUE");

        uint256 taxWei = (msg.value * uint256(buyTaxBps)) / 10_000;
        uint256 netIn = msg.value - taxWei;

        outTokens = (virtualTokenReserve * netIn) / (virtualBnbReserve + netIn);
        require(outTokens >= p.minOutputAmount && outTokens > 0, "SLIPPAGE");

        virtualBnbReserve += netIn;
        virtualTokenReserve -= outTokens;

        require(token.transfer(msg.sender, outTokens), "XFER_FAIL");

        if (taxWei > 0 && vaultTaxReceiver != address(0)) {
            (bool ok,) = vaultTaxReceiver.call{value: taxWei}("");
            require(ok, "TAX_SEND_FAIL");
        }
    }
}

/// @title MockBurnToDeadNoSupplyDropToken
/// @notice Implements `burn(uint256)` by transferring to `DEAD` without reducing `totalSupply`.
contract MockBurnToDeadNoSupplyDropToken is MockFlapTaxToken {
    constructor(address initialHolder) MockFlapTaxToken(initialHolder, 0) {}

    function burn(uint256 amount) external returns (bool) {
        return _transfer(msg.sender, DEAD, amount);
    }
}

/// @title MockNonCanonicalReturnToken
/// @notice Adversarial token returning `uint256(2)` and 4KB junk data to test Yul fixed-buffer call safety.
contract MockNonCanonicalReturnToken {
    function transfer(address, uint256) external pure returns (bool) {
        assembly {
            // Write 2 into word 0 and return 4096 bytes of junk (return-bomb + non-canonical boolean!)
            mstore(0x00, 2)
            return(0x00, 4096)
        }
    }
}

/// @title BrainGasBenchHarness
/// @notice On-chain gas profiler and fixed-point / low-level token helper test harness.
contract BrainGasBenchHarness {
    function measureInferGas(YulActorCriticBrain brain, int16[8] calldata x)
        external
        view
        returns (uint256 coldGas, uint256 warmGas, YulActorCriticBrain.NeuralPolicy memory policy)
    {
        uint256 g0 = gasleft();
        policy = brain.infer(x);
        coldGas = g0 - gasleft();

        uint256 g1 = gasleft();
        policy = brain.infer(x);
        warmGas = g1 - gasleft();
    }

    function measureInferPackedGas(YulActorCriticBrain brain, uint256 xPacked)
        external
        view
        returns (uint256 coldGas, uint256 warmGas, YulActorCriticBrain.NeuralPolicy memory policy)
    {
        uint256 g0 = gasleft();
        policy = brain.inferPacked(xPacked);
        coldGas = g0 - gasleft();

        uint256 g1 = gasleft();
        policy = brain.inferPacked(xPacked);
        warmGas = g1 - gasleft();
    }

    function measureEvolveGas(YulActorCriticBrain brain, int16[8] calldata x, int32 rewardQ12)
        external
        returns (uint256 gasUsed, bool evolved, int32 tdErr, YulActorCriticBrain.NeuralPolicy memory policy)
    {
        uint256 g0 = gasleft();
        (policy, evolved, tdErr) = brain.evolveAndInfer(x, rewardQ12);
        gasUsed = g0 - gasleft();
    }

    /// @notice Measures realistic in-tx WARM `evolveAndInfer` gas (matching `pulseNeuralBurn` after `inferSmoothed`).
    function measureEvolveGasWarm(YulActorCriticBrain brain, int16[8] calldata x, int32 rewardQ12)
        external
        returns (uint256 warmGasUsed, bool evolved, int32 tdErr, YulActorCriticBrain.NeuralPolicy memory policy)
    {
        brain.inferSmoothed(x); // Warms weight/state slots identically to pulseNeuralBurn pre-swap!
        uint256 g0 = gasleft();
        (policy, evolved, tdErr) = brain.evolveAndInfer(x, rewardQ12);
        warmGasUsed = g0 - gasleft();
    }

    function probeExpNegWad(uint256 xWad) external pure returns (uint256) {
        return SynapseMathLib.expNegWad(xWad);
    }

    function probeDynamicGasCap(uint256 baseFee) external pure returns (uint256) {
        return SynapseMathLib.dynamicReimburseGasCap(baseFee);
    }

    function probeSignedRelDev(uint256 a, uint256 b) external pure returns (int16) {
        return SynapseMathLib.signedRelDevQ12(a, b);
    }

    function probeNonCanonicalTransfer(address badToken) external returns (bool) {
        return BscPqcAndCas20Lib.transferNoCodeCheck(badToken, address(1), 100);
    }
}
