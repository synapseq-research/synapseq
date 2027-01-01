// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IPortalTypes} from "../flap/IPortal.sol";
import {YulActorCriticBrain} from "../YulActorCriticBrain.sol";
import {SynapseMathLib} from "../lib/SynapseMathLib.sol";
import {BscPqcAndCas20Lib} from "../lib/BscPqcAndCas20Lib.sol";
import {IFlashBurnReceiver, IPancakeV3SmartRouter, IPancakeRouter02Minimal} from "../NeuroQuantumFlapVaultV3.sol";
import {SynapseFloorCreditBank} from "../SynapseFloorCreditBank.sol";

/// @title MockHookePrecompile71
/// @notice Simulates BSC BEP-736 Hooke native ML-DSA-65 precompile at `0x71` on Anvil BSC Fork.
///         Delegates to the BSC Mainnet ML-DSA-65 EVM verifier (`0xaf96...7126`).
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
///         Delegates to the BSC Mainnet SLH-DSA-128s EVM verifier (`0xaa9b...5011`).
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
    string public name = "SynapseQ V3 Test";
    string public symbol = "SYNQ";
    uint8 public constant decimals = 18;
    uint256 public totalSupply = 1_000_000_000 ether;

    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    address public taxProcessor;
    address public feeCollector;
    uint16 public transferTaxBps;
    uint16 public deadTransferTaxBps;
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
/// @notice Flap V6 bonding curve Portal mock with live x*y=k pricing, 3% BNB tax rebate,
///         and arbitrary `uint8 status` / `dexPool` override for V2/V3 graduation and dust-pool tests.
contract MockFlapPortalCurve {
    MockFlapTaxToken public token;
    address payable public vaultTaxReceiver;
    uint8 public rawStatus = 1; // 1 = Tradable, 4 = DEX, 5 = Staged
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
        uint256 price = (virtualBnbReserve * 1e18) / virtualTokenReserve;
        uint256 circ = 1_000_000_000 ether - virtualTokenReserve;
        bytes memory out = new bytes(576);
        uint256 st = rawStatus;
        uint256 res = virtualBnbReserve;
        uint256 tax = buyTaxBps;
        address pl = dexPool;
        assembly {
            mstore(add(out, 0x20), st)
            mstore(add(out, 0x40), res)
            mstore(add(out, 0x60), circ)
            mstore(add(out, 0x80), price)
            mstore(add(out, 0xa0), 6)
            mstore(add(out, 0x1a0), tax)
            mstore(add(out, 0x1c0), tax)
            mstore(add(out, 0x1e0), pl)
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

/// @title MockPancakeV3Pool
/// @notice Minimal PancakeSwap V3 pool mock exposing `token0`, `token1`, `fee`, `liquidity`, and `slot0`.
contract MockPancakeV3Pool {
    address public immutable token0;
    address public immutable token1;
    uint24 public immutable fee;
    uint160 public sqrtPriceX96;
    uint128 public liquidity;

    constructor(address tokenA, address tokenB, uint24 fee_, uint160 initSqrtPriceX96) {
        (token0, token1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        fee = fee_;
        sqrtPriceX96 = initSqrtPriceX96;
        liquidity = 1_000_000 ether;
    }

    function setSqrtPriceX96(uint160 nextSqrtPriceX96) external {
        sqrtPriceX96 = nextSqrtPriceX96;
    }

    function setLiquidity(uint128 nextLiquidity) external {
        liquidity = nextLiquidity;
    }

    function slot0()
        external
        view
        returns (
            uint160 sqrtPriceX96_,
            int24 tick,
            uint16 observationIndex,
            uint16 observationCardinality,
            uint16 observationCardinalityNext,
            uint32 feeProtocol,
            bool unlocked
        )
    {
        return (sqrtPriceX96, 0, 0, 1, 1, 0, true);
    }
}

/// @title MockPancakeV3Factory
/// @notice Minimal PancakeSwap V3 factory mock registering canonical `(token0, token1, fee) => pool` mappings.
contract MockPancakeV3Factory {
    mapping(address => mapping(address => mapping(uint24 => address))) private _pools;

    function setPool(address tokenA, address tokenB, uint24 fee_, address pool) external {
        (address t0, address t1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        _pools[t0][t1][fee_] = pool;
        _pools[t1][t0][fee_] = pool;
    }

    function getPool(address tokenA, address tokenB, uint24 fee_) external view returns (address) {
        return _pools[tokenA][tokenB][fee_];
    }
}

/// @title MockPancakeV3Router
/// @notice Minimal PancakeSwap V3 SmartRouter mock supporting `exactInputSingle` against `MockPancakeV3Pool`.
contract MockPancakeV3Router is IPancakeV3SmartRouter {
    MockPancakeV3Pool public immutable pool;

    constructor(address pool_) {
        pool = MockPancakeV3Pool(pool_);
    }

    function exactInputSingle(ExactInputSingleParams calldata params)
        external
        payable
        override
        returns (uint256 amountOut)
    {
        require(params.fee == pool.fee(), "BAD_FEE");
        require(
            (params.tokenIn == pool.token0() && params.tokenOut == pool.token1())
                || (params.tokenIn == pool.token1() && params.tokenOut == pool.token0()),
            "BAD_PAIR"
        );
        require(BscPqcAndCas20Lib.transferFromNoCodeCheck(params.tokenIn, msg.sender, address(this), params.amountIn), "PULL_FAIL");

        bool outIsToken0 = (params.tokenOut == pool.token0());
        uint256 priceWei = SynapseMathLib.priceFromSqrtPriceX96(pool.sqrtPriceX96(), outIsToken0);
        require(priceWei > 0, "ZERO_PRICE");

        uint256 netIn = (params.amountIn * (1_000_000 - uint256(params.fee))) / 1_000_000;
        amountOut = (netIn * 1e18) / priceWei;
        require(amountOut >= params.amountOutMinimum && amountOut > 0, "SLIPPAGE");

        require(BscPqcAndCas20Lib.transferNoCodeCheck(params.tokenOut, params.recipient, amountOut), "OUT_FAIL");
    }
}

/// @title MockFlashBurnArbitrageur
/// @notice Zero-capital flash Dutch burn arbitrageur: starts with 0 BNB & 0 tokens, uses part of `bnbPayout`
///         to buy `requiredBurnTokens` on PancakeSwap V2, delivers tokens to burn, and pockets net BNB profit.
contract MockFlashBurnArbitrageur is IFlashBurnReceiver {
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 public totalProfitWei;

    receive() external payable {}

    function onFlashBurnAuction(address token, uint256 requiredBurnTokens, uint256 bnbPayout, bytes calldata data)
        external
        payable
        override
    {
        require(msg.value == bnbPayout, "BAD_PAYOUT");
        (address router, address wbnb, uint256 swapBnbWei, bool sendBackToVault) =
            abi.decode(data, (address, address, uint256, bool));
        require(swapBnbWei < bnbPayout, "NO_SPREAD");

        address[] memory path = new address[](2);
        path[0] = wbnb;
        path[1] = token;
        uint256 balBefore = BscPqcAndCas20Lib.balanceOfNoCodeCheck(token, address(this));
        IPancakeRouter02Minimal(router).swapExactETHForTokensSupportingFeeOnTransferTokens{value: swapBnbWei}(
            1, path, address(this), block.timestamp
        );
        uint256 bought = BscPqcAndCas20Lib.balanceOfNoCodeCheck(token, address(this)) - balBefore;
        require(bought >= requiredBurnTokens, "SHORT_BUY");

        if (sendBackToVault) {
            // Send enough so vault burns >= requiredBurnTokens after any transfer tax
            require(BscPqcAndCas20Lib.transferNoCodeCheck(token, msg.sender, bought), "XFER_VAULT_FAIL");
        } else {
            require(BscPqcAndCas20Lib.transferNoCodeCheck(token, DEAD, bought), "XFER_DEAD_FAIL");
        }

        totalProfitWei += (bnbPayout - swapBnbWei);
    }
}

/// @title MockMaliciousFlashBurner
/// @notice Adversarial flash burn receiver testing under-burn, theft, and cross-contract default-credit theft.
contract MockMaliciousFlashBurner is IFlashBurnReceiver {
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;

    receive() external payable {}

    function onFlashBurnAuction(address token, uint256 requiredBurnTokens, uint256, bytes calldata data)
        external
        payable
        override
    {
        (uint8 mode, address target, uint256 extraId) = abi.decode(data, (uint8, address, uint256));
        if (mode == 0) {
            // Mode 0: Pocket BNB and burn nothing
            return;
        } else if (mode == 1) {
            // Mode 1: Under-burn by 1 token (even if receiver already holds tokens)
            uint256 underAmt = requiredBurnTokens > 1 ether ? requiredBurnTokens - 1 ether : 0;
            if (underAmt > 0) {
                BscPqcAndCas20Lib.transferNoCodeCheck(token, DEAD, underAmt);
            }
        } else if (mode == 2) {
            // Mode 2: Attempt to steal circulating drop via CreditBank.defaultAndBurn during flash callback
            SynapseFloorCreditBank(payable(target)).defaultAndBurn(extraId);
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
            mstore(0x00, 2)
            return(0x00, 4096)
        }
    }
}

/// @title MockResearchTreasuryReentrant
/// @notice Adversarial researchTreasury testing reentrancy defenses on `settleResearchFund()` and `claimResearchFund()`.
contract MockResearchTreasuryReentrant {
    address public targetVault;
    uint8 public attackMode; // 0 = honest, 1 = reenter settle + bubble, 2 = reenter claim + bubble, 3 = reenter settle + capture, 4 = reenter claim + capture, 5 = reenter setResearchTreasury + capture
    bool public reentrancyAttempted;
    bool public innerCallOk;
    bytes4 public lastInnerRevertSelector;
    uint256 public receiveCount;

    function configure(address vault_, uint8 mode_) external {
        targetVault = vault_;
        attackMode = mode_;
        reentrancyAttempted = false;
        innerCallOk = false;
        lastInnerRevertSelector = bytes4(0);
    }

    function callClaim(address payable to) external returns (uint256) {
        (bool ok, bytes memory ret) = targetVault.call(abi.encodeWithSignature("claimResearchFund(address)", to));
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        return abi.decode(ret, (uint256));
    }

    function callSetTreasury(address nextTreasury) external {
        (bool ok, bytes memory ret) =
            targetVault.call(abi.encodeWithSignature("setResearchTreasury(address)", nextTreasury));
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
    }

    receive() external payable {
        receiveCount++;
        if (attackMode == 0 || reentrancyAttempted) return;
        reentrancyAttempted = true;

        bytes memory payload;
        if (attackMode == 1 || attackMode == 3) {
            payload = abi.encodeWithSignature("settleResearchFund()");
        } else if (attackMode == 5) {
            payload = abi.encodeWithSignature("setResearchTreasury(address)", address(0x000000000000000000000000000000000000dEaD));
        } else {
            payload = abi.encodeWithSignature("claimResearchFund(address)", address(this));
        }

        (bool ok, bytes memory ret) = targetVault.call(payload);
        innerCallOk = ok;
        if (!ok && ret.length >= 4) {
            bytes4 sel;
            assembly {
                sel := mload(add(ret, 32))
            }
            lastInnerRevertSelector = sel;
        }
        if (!ok && (attackMode == 1 || attackMode == 2)) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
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

    function measureEvolveGasWarm(YulActorCriticBrain brain, int16[8] calldata x, int32 rewardQ12)
        external
        returns (uint256 warmGasUsed, bool evolved, int32 tdErr, YulActorCriticBrain.NeuralPolicy memory policy)
    {
        brain.inferSmoothed(x);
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

    function probePriceFromSqrtPriceX96(uint160 sqrtPriceX96, bool tokenIsToken0) external pure returns (uint256) {
        return SynapseMathLib.priceFromSqrtPriceX96(sqrtPriceX96, tokenIsToken0);
    }

    function probeNonCanonicalTransfer(address badToken) external returns (bool) {
        return BscPqcAndCas20Lib.transferNoCodeCheck(badToken, address(1), 100);
    }
}
