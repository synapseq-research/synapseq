// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {VaultBaseV3} from "./flap/FlapVaultBase.sol";
import {VaultUISchema} from "./flap/IVaultSchemasV1.sol";
import {IPortal, IPortalTypes} from "./flap/IPortal.sol";
import {BscPqcAndCas20Lib} from "./lib/BscPqcAndCas20Lib.sol";
import {SynapseMathLib} from "./lib/SynapseMathLib.sol";
import {SynapseUISchema} from "./lib/SynapseSchemaLib.sol";
import {YulActorCriticBrain} from "./YulActorCriticBrain.sol";
import {DualPQHookeVerifier} from "./DualPQHookeVerifier.sol";

interface IPancakeRouter02Minimal {
    function swapExactETHForTokensSupportingFeeOnTransferTokens(
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external payable;
}

/// @title NeuroQuantumFlapVaultV2 (Codename: SYNAPSE-PQ27)
/// @notice Zero-Admin, Zero-Owner, Non-Pausable, Non-Extractable BSC Flap V6 Native Autonomous Vault.
///         Orchestrates four closed-loop coupled chambers driven by `YulActorCriticBrain`:
///           - Chamber 1: Inverse-MEV Continuous Gradual Dutch Auction (CGDA) with Padé [4/4] decay and stale recycle
///           - Chamber 2: Recursive Neural Gatling + 3x Anti-Dump buyback-and-burn with strict EMA anti-sandwich floor
///           - Chamber 3: Monotonic zero-liquidation BNB iron-floor central bank with burn-tax-adjusted LTV
///           - Chamber 4: Basefee-anchored profit-positive permissionless gas-reimbursement rail
///         Auto-detects Flap Portal inner curve vs. graduated PancakeSwap V2 outer DEX with strict pool validation,
///         pending-outflow-aware solvency accounting, and native `burn()` / BEP-702 CAS20 compatibility.
contract NeuroQuantumFlapVaultV2 is VaultBaseV3 {
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    address internal constant DEFAULT_BSC_PORTAL = 0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0;
    address internal constant DEFAULT_PANCAKE_ROUTER = 0x10ED43C718714eb63d5aA57B78B54704E256024E;
    address internal constant DEFAULT_PANCAKE_FACTORY = 0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73;
    address internal constant DEFAULT_WBNB = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;

    bytes32 internal constant ACTION_PULSE_BURN = keccak256("SYNAPSE_PQ27_PULSE_BURN");

    uint16 internal constant GAS_TANK_TAX_BPS = 500; // 5% of tax -> gasTank (overflow -> floorReserveBNB)
    uint16 internal constant AUCTION_SHARE_OF_BURN_BPS = 4000; // 40% of burnSplit -> CGDA, 60% -> Neural Gatling
    uint16 internal constant MAX_LTV_BPS = 9500; // 95% LTV hard ceiling (dynamically tightened for burn-tax tokens!)
    uint16 internal constant LOAN_ORIG_FEE_BPS = 50; // 0.5% one-time fee (80% floor, 20% gasTank)
    uint16 internal constant ORIG_FEE_TO_GAS_BPS = 2000;
    uint16 internal constant DEFAULT_CALLER_SURPLUS_BPS = 1000;

    uint256 internal constant MIN_LOAN_DURATION = 1 days;
    uint256 internal constant MAX_LOAN_DURATION = 365 days;
    uint256 internal constant MIN_CIRCULATING_GUARD = 1e18;

    uint256 internal constant MAX_GAS_TANK_WEI = 0.05 ether;
    uint256 internal constant MAX_TOTAL_PAYOUT_PER_PULSE = 0.006 ether;
    uint16 internal constant MAX_PAYOUT_PCT_OF_TAX_BPS = 500; // <= 5% of available tax
    uint16 internal constant MAX_PAYOUT_PCT_OF_STRIKE_BPS = 1000; // <= 10% of actual strikeBnb
    uint16 internal constant CALLER_BOUNTY_BPS = 50; // 0.5% caller bounty
    uint256 internal constant MAX_CALLER_BOUNTY_WEI = 0.003 ether;
    uint256 internal constant MAX_DEFAULT_BOUNTY_WEI = 0.01 ether;
    uint256 internal constant GAS_REIMBURSE_OVERHEAD = 65_000;

    uint256 internal constant MIN_GATLING_TRIGGER_WEI = 0.003 ether;
    uint256 internal constant MIN_ROUND_SPEND_WEI = 0.003 ether; // minimum spend per recursive round
    uint256 internal constant BASE_GATLING_LOT_WEI = 0.05 ether;
    uint256 internal constant MIN_AUCTION_LOT_WEI = 0.005 ether;
    uint256 internal constant MAX_AUCTION_LOT_WEI = 0.25 ether;
    uint256 internal constant STALE_AUCTION_BLOCKS = 600; // ~4.5 min BSC stale auction recovery
    uint256 internal constant MIN_FALLBACK_DEX_WBNB = 0.1 ether; // minimum WBNB depth for non-Portal V2 fallback

    bytes4 private constant SEL_GET_TOKEN_V8 = bytes4(keccak256("getTokenV8(address)"));
    bytes4 private constant SEL_GET_TOKEN_V5 = bytes4(keccak256("getTokenV5(address)"));

    // -------------------------------------------------------------------------
    // Immutables (Zero Admin / Zero Owner!)
    // -------------------------------------------------------------------------
    YulActorCriticBrain public immutable brain;
    DualPQHookeVerifier public immutable pqVerifier;
    address public immutable portal;
    address internal immutable _pancakeRouter;
    address internal immutable _pancakeFactory;
    address internal immutable _wbnb;
    /// @notice One-time token binder ONLY; retains ZERO privilege after `bindToken` succeeds.
    address public immutable bootstrapper;
    SynapseUISchema internal immutable _uiSchema;

    // -------------------------------------------------------------------------
    // Bound Token & 4-Chamber Accounting State
    // -------------------------------------------------------------------------
    address public token;
    bool public tokenBound;
    bool public graduatedLatched;
    uint16 public observedBurnTaxBps; // preloaded from Portal sellTaxRate and ratcheted on observed burn tax
    uint16 internal _observedBuyTaxBps; // preloaded from Portal buyTaxRate for Flap taxed-token slippage baseline
    uint256 internal _initialSupply; // captured in bindToken for native burn()-aware burnProgress x[4]

    uint128 private _rawReceivedAccum;
    uint128 private _receiveNonce;

    uint256 public pendingTaxWei;
    uint256 public auctionFreeWei;
    uint256 public gatlingReserveWei;
    uint256 public floorReserveBNB;
    uint256 public gasTankWei;

    // Chamber 3: Zero-Liquidation Iron-Floor Central Bank
    uint256 public totalActiveDebtBNB;
    uint256 public totalLockedCollateral;
    uint256 public nextLoanId = 1;

    struct Loan {
        address borrower;
        uint128 collateralTokens;
        uint128 debtBNB;
        uint64 openedAt;
        uint64 maturity;
        bool active;
    }

    mapping(uint256 => Loan) public loans;

    // Chamber 1: CGDA Inverse-MEV Burn Auction
    struct BurnAuction {
        uint64 id;
        uint64 startBlock;
        uint16 decayLambdaBps;
        uint16 panicFloorBoostBps;
        uint128 bnbPayout;
        uint128 startTokens;
        uint128 minTokensFloor;
        bool active;
    }

    BurnAuction public activeAuction;
    uint64 internal _auctionSeq;
    uint32 public lastAuctionFillBlocks;

    // Neural Brain Policy & EMA Market Microstructure Oracle
    YulActorCriticBrain.NeuralPolicy public activePolicy;
    uint256 public emaPriceWei;
    uint256 internal _prevSpotPriceWei;
    uint256 internal _ewmaVolQ12;
    uint256 internal _sellShockEmaQ12;
    uint256 internal _lastPriceBlock;

    struct ProtocolStats {
        uint256 totalTaxSyncedWei;
        uint256 totalGatlingBnbSpent;
        uint256 totalGatlingTokensBurned;
        uint256 totalAuctionBnbPaid;
        uint256 totalAuctionTokensBurned;
        uint256 totalDefaultedTokensBurned;
        uint256 totalGasReimbursedWei;
        uint256 totalCallerBountyWei;
        uint256 pulseCount;
    }

    ProtocolStats public stats;

    uint256 private _reentrancyLock = 1;

    struct PulseCtx {
        uint256 gasStart;
        uint256 floorBefore;
        uint256 preSpot;
        uint256 availableBefore;
        uint256 reservedPayoutBudget;
        uint256 totalSpent;
        uint256 totalBought;
        uint256 totalDeadBurned;
        uint8 roundsRun;
        bool graduated;
    }

    struct PulsePayoutPreview {
        bool canPulse;
        uint256 availableTaxWei;
        uint256 projectedStrikeBnb;
        uint256 expectedReimburseWei;
        uint256 expectedBountyWei;
        uint256 expectedTotalPayoutWei;
        uint256 estTxCostWei;
        bool isProfitPositive;
    }

    struct TelemetryView {
        address tokenAddr;
        bool bound;
        bool graduated;
        uint256 rawBalanceWei;
        uint256 pendingTax;
        uint256 auctionFree;
        uint256 auctionLocked;
        uint256 gatlingReserve;
        uint256 floorReserve;
        uint256 gasTank;
        uint256 totalActiveDebt;
        uint256 floorPriceWei;
        uint256 spotPriceWei;
        uint256 emaPrice;
        uint256 effectiveCirc;
        uint256 brainEpoch;
        bytes32 brainSynapseHash;
        uint16 burnSplitBps;
        uint16 auctionDecayLambdaBps;
        uint16 surgeAggressionBps;
        uint16 antiMevMaxSlippageBps;
        bool auctionActive;
        uint256 auctionReqTokens;
    }

    event TokenBound(address indexed token, address indexed bootstrapper);
    event OraclePoked(uint256 spotPriceWei, uint256 newEmaPriceWei, uint256 blockNumber);
    event StaleAuctionRecycled(uint64 indexed oldAuctionId, uint128 refundedBnb, uint64 indexed newAuctionId);
    event TaxSynced(
        uint256 deltaWei,
        uint256 gasTankAdded,
        uint256 auctionAdded,
        uint256 gatlingAdded,
        uint256 floorAdded,
        uint16 burnSplitBps
    );
    event NeuralPulseExecuted(
        uint256 indexed pulseId,
        address indexed caller,
        bool graduatedDex,
        uint8 roundsRun,
        uint256 bnbSpent,
        uint256 tokensBurnedDead,
        uint256 payoutToCallerWei,
        uint256 newFloorPriceWei
    );
    event BurnAuctionOpened(
        uint64 indexed auctionId,
        uint128 bnbPayout,
        uint128 startTokens,
        uint128 minTokensFloor,
        uint16 decayLambdaBps,
        uint16 panicFloorBoostBps
    );
    event BurnAuctionFilled(
        uint64 indexed auctionId,
        address indexed filler,
        address indexed recipient,
        uint256 tokensBurnedDead,
        uint256 bnbPaid,
        uint32 fillLatencyBlocks,
        uint256 newFloorPriceWei
    );
    event LoanOpened(
        uint256 indexed loanId,
        address indexed borrower,
        uint128 collateralTokens,
        uint128 debtBNB,
        uint256 netBnbSent,
        uint256 origFeeFloor,
        uint256 origFeeGasTank,
        uint64 maturity,
        uint256 newFloorPriceWei
    );
    event LoanRepaid(uint256 indexed loanId, address indexed borrower, uint128 debtBNB, uint128 collateralReturned);
    event LoanDefaultedAndBurned(
        uint256 indexed loanId,
        address indexed caller,
        uint256 tokensBurnedDead,
        uint128 debtCancelled,
        uint256 callerBountyWei,
        uint256 floorBeforeWei,
        uint256 floorAfterWei,
        bool autoOpenedAuction
    );
    event GasTankReimbursed(
        address indexed caller,
        uint256 gasUsed,
        uint256 effectiveGasPrice,
        uint256 reimburseWei,
        uint256 bountyWei,
        uint256 fromTankWei,
        uint256 fromTaxWei
    );
    event ClosedLoopCouplingSynced(
        uint8 indexed sourceEngine,
        int32 rewardQ12,
        bool brainEvolved,
        uint16 burnSplitBps,
        uint16 surgeAggressionBps,
        uint16 auctionLambdaBps,
        uint16 antiMevSlippageBps
    );

    error ZeroAddress();
    error OnlyBootstrapper();
    error TokenAlreadyBound();
    error TokenNotBound();
    error InvalidToken();
    error Reentrancy();
    error AmountOverflow();
    error InsufficientGatlingAmmo();
    error InsufficientAuctionReserve();
    error AuctionAlreadyActive();
    error AuctionNotActive();
    error AuctionNotStale();
    error MaxTokensExceeded();
    error InsufficientTokenDelivery();
    error SlippageViolation();
    error InvalidDuration();
    error ZeroCollateral();
    error ZeroFloorPrice();
    error SupplyFloorGuard();
    error ExcessiveBurnTax();
    error InsufficientFloorLiquidity();
    error FloorMonotonicityViolation();
    error LoanNotActive();
    error NotBorrower();
    error LoanExpired();
    error LoanNotExpired();
    error ExactRepayRequired();
    error TransferFailed();
    error ExpiredDeadline();

    modifier nonReentrant() {
        _enterLock();
        _;
        _reentrancyLock = 1;
    }

    modifier onlyBound() {
        _checkBound();
        _;
    }

    function _enterLock() internal {
        if (_reentrancyLock != 1) revert Reentrancy();
        _reentrancyLock = 2;
    }

    function _checkBound() internal view {
        if (!tokenBound) revert TokenNotBound();
    }

    function _tokBal(address account) internal view returns (uint256) {
        return BscPqcAndCas20Lib.balanceOfNoCodeCheck(token, account);
    }

    function _tokSupply() internal view returns (uint256) {
        return BscPqcAndCas20Lib.totalSupplyNoCodeCheck(token);
    }

    function _tokXfer(address to, uint256 amt) internal {
        if (!BscPqcAndCas20Lib.transferNoCodeCheck(token, to, amt)) revert TransferFailed();
    }

    function _tokXferFrom(address from, address to, uint256 amt) internal {
        if (!BscPqcAndCas20Lib.transferFromNoCodeCheck(token, from, to, amt)) revert TransferFailed();
    }

    function _sendBnb(address to, uint256 amt) internal {
        (bool ok,) = payable(to).call{value: amt}("");
        if (!ok) revert TransferFailed();
    }

    /// @notice Shared basefee-anchored gas reimbursement + caller bounty calculator (used by preview and settlement).
    function _computePayoutSplit(uint256 gasUsed, uint256 gasPriceWei, uint256 strikeBnb, uint256 maxBudgetWei)
        internal
        view
        returns (uint256 effGas, uint256 reimbWei, uint256 bountyWei, uint256 totalPayWei)
    {
        effGas = SynapseMathLib.dynamicReimburseGasCap(block.basefee);
        if (gasPriceWei < effGas) effGas = gasPriceWei;
        reimbWei = gasUsed * effGas;

        uint256 bounty = (strikeBnb * CALLER_BOUNTY_BPS) / 10_000;
        uint256 marginBounty = (reimbWei * 25) / 100;
        if (marginBounty > bounty) bounty = marginBounty;
        if (bounty > MAX_CALLER_BOUNTY_WEI) bounty = MAX_CALLER_BOUNTY_WEI;

        totalPayWei = reimbWei + bounty;
        if (totalPayWei > maxBudgetWei) totalPayWei = maxBudgetWei;
        if (totalPayWei < reimbWei) {
            reimbWei = totalPayWei;
            bountyWei = 0;
        } else {
            bountyWei = totalPayWei - reimbWei;
        }
    }

    /// @notice Burns `amt` tokens prioritizing native `burn()` while preventing double-deduction on DEAD-transfer burns.
    function _burnTokens(uint256 amt) internal returns (uint256 effectiveBurned) {
        uint256 effBefore = effectiveCirculating();
        uint256 balBefore = _tokBal(address(this));

        if (BscPqcAndCas20Lib.tryBurnNoCodeCheck(token, amt)) {
            uint256 effAfter = effectiveCirculating();
            if (effBefore > effAfter) {
                effectiveBurned = effBefore - effAfter;
                _recordObservedBurnTax(amt, effectiveBurned);
                return effectiveBurned;
            }
            // burn() did not reduce effectiveCirculating(): verify vault balance was not drained!
            uint256 balAfter = _tokBal(address(this));
            uint256 spent = balBefore > balAfter ? balBefore - balAfter : 0;
            if (spent >= amt) revert InsufficientTokenDelivery();
            amt -= spent;
        }

        uint256 effBeforeXfer = effectiveCirculating();
        _tokXfer(DEAD, amt);
        uint256 effAfterXfer = effectiveCirculating();
        effectiveBurned = effBeforeXfer > effAfterXfer ? effBeforeXfer - effAfterXfer : 0;
        _recordObservedBurnTax(amt, effectiveBurned);
    }

    function _recordObservedBurnTax(uint256 sent, uint256 burned) internal {
        if (sent == 0 || burned >= sent) return;
        uint256 taxBps = ((sent - burned) * 10_000 + sent - 1) / sent;
        if (taxBps > 10_000) taxBps = 10_000;
        if (taxBps > uint256(observedBurnTaxBps)) {
            observedBurnTaxBps = uint16(taxBps);
        }
    }

    constructor(
        address brain_,
        address pqVerifier_,
        address portal_,
        address pancakeRouter_,
        address pancakeFactory_,
        address wbnb_,
        address bootstrapper_
    ) {
        if (brain_ == address(0) || pqVerifier_ == address(0) || bootstrapper_ == address(0)) {
            revert ZeroAddress();
        }
        brain = YulActorCriticBrain(brain_);
        pqVerifier = DualPQHookeVerifier(pqVerifier_);
        portal = portal_ == address(0) ? DEFAULT_BSC_PORTAL : portal_;
        _pancakeRouter = pancakeRouter_ == address(0) ? DEFAULT_PANCAKE_ROUTER : pancakeRouter_;
        _pancakeFactory = pancakeFactory_ == address(0) ? DEFAULT_PANCAKE_FACTORY : pancakeFactory_;
        _wbnb = wbnb_ == address(0) ? DEFAULT_WBNB : wbnb_;
        bootstrapper = bootstrapper_;
        _uiSchema = new SynapseUISchema();

        activePolicy = YulActorCriticBrain.NeuralPolicy({
            burnSplitBps: 6500,
            auctionDecayLambdaBps: 50,
            surgeAggressionBps: 12_000,
            antiMevMaxSlippageBps: 500,
            criticValueQ12: 0
        });
        _receiveNonce = 1;
    }

    // -------------------------------------------------------------------------
    // Flap VaultBaseV3 Required Metadata & Ultra-Low-Gas Receive
    // -------------------------------------------------------------------------

    function description() public pure override returns (string memory) {
        return "SYNAPSE-PQ27 NeuroQuantumFlapVaultV2: Zero-Admin Yul RL + Dual-PQ + CGDA + Monotonic Iron Floor.";
    }

    function vaultUISchema() public view override returns (VaultUISchema memory) {
        address target = address(_uiSchema);
        bytes4 sel = SynapseUISchema.buildUISchema.selector;
        assembly {
            mstore(0x00, sel)
            let ok := staticcall(gas(), target, 0x00, 0x04, 0x00, 0x00)
            let sz := returndatasize()
            returndatacopy(0x00, 0x00, sz)
            if iszero(ok) { revert(0x00, sz) }
            return(0x00, sz)
        }
    }

    function vaultQuoteToken() public pure override returns (address) {
        return address(0);
    }

    /// @notice Flap Rule 005 ultra-low-gas receive hook.
    receive() external payable {
        unchecked {
            _rawReceivedAccum += uint128(msg.value);
            _receiveNonce += 1;
        }
        pendingTaxWei += msg.value;
    }

    /// @notice One-time irreversible token binding by `bootstrapper`.
    function bindToken(address token_) external {
        if (msg.sender != bootstrapper) revert OnlyBootstrapper();
        if (tokenBound) revert TokenAlreadyBound();
        if (!BscPqcAndCas20Lib.verifyTokenOperational(token_)) revert InvalidToken();

        token = token_;
        tokenBound = true;
        _initialSupply = _tokSupply();

        // Preload Flap Portal sellTaxRate / buyTaxRate so Loan #1 enforces burn-tax-safe LTV immediately
        (bool pOk,,, uint16 pBuyTax, uint16 pSellTax,) = _readPortalMeta(token_);
        if (pOk) {
            if (pSellTax > 0) observedBurnTaxBps = pSellTax > 10_000 ? 10_000 : pSellTax;
            if (pBuyTax > 0) _observedBuyTaxBps = pBuyTax > 2500 ? 2500 : pBuyTax;
        }

        uint256 spot = _quoteSpotPriceWei(token_);
        if (spot > 0) {
            emaPriceWei = spot;
            _prevSpotPriceWei = spot;
            _lastPriceBlock = block.number;
        }
        emit TokenBound(token_, msg.sender);
    }

    /// @notice Permissionless tax sync and single-step EMA oracle advancement.
    function syncTax() external nonReentrant onlyBound {
        _syncTaxWithReservedOutflow(0);
        _updatePriceOracle();
    }

    /// @notice Permissionless oracle poke allowing EMA to track multi-block trends independently of swaps.
    function pokeOracle() external nonReentrant onlyBound returns (uint256 newEmaPriceWei) {
        _updatePriceOracle();
        newEmaPriceWei = emaPriceWei;
        emit OraclePoked(_quoteSpotPriceWei(token), newEmaPriceWei, block.number);
    }

    // -------------------------------------------------------------------------
    // Core Views: Monotonic Floor, Solvency, Profit Gate, Single-RPC Telemetry
    // -------------------------------------------------------------------------

    function effectiveCirculating() public view returns (uint256) {
        if (!tokenBound) return 0;
        uint256 ts = _tokSupply();
        uint256 burned = _tokBal(DEAD) + _tokBal(address(0));
        return ts > burned ? ts - burned : 0;
    }

    function totalFloorBacking() public view returns (uint256) {
        return floorReserveBNB + totalActiveDebtBNB;
    }

    function provableFloorPrice() public view returns (uint256) {
        uint256 eff = effectiveCirculating();
        if (eff == 0) return 0;
        return (totalFloorBacking() * 1e18) / eff;
    }

    /// @notice Effective borrow LTV ceiling dynamically tightened if token imposes burn or transfer-to-DEAD tax.
    function effectiveLtvBps() public view returns (uint16) {
        if (observedBurnTaxBps >= 9000) return 0;
        uint256 safeCap = 10_000 - uint256(observedBurnTaxBps) - 500;
        return safeCap < MAX_LTV_BPS ? uint16(safeCap) : MAX_LTV_BPS;
    }

    function isGraduated() public view returns (bool) {
        if (graduatedLatched) return true;
        if (!tokenBound) return false;
        return _detectGraduated(token);
    }

    function currentSpotPriceWei() public view returns (uint256) {
        if (!tokenBound) return 0;
        return _quoteSpotPriceWei(token);
    }

    function totalAccountedWei() public view returns (uint256) {
        return pendingTaxWei + auctionFreeWei + uint256(activeAuction.bnbPayout) + gatlingReserveWei + floorReserveBNB
            + gasTankWei;
    }

    function solvencyInvariantCheck() external view returns (bool ok, uint256 rawBalance, uint256 accounted) {
        rawBalance = address(this).balance;
        accounted = totalAccountedWei();
        ok = rawBalance >= accounted;
    }

    function requiredAuctionTokens() public view returns (uint256) {
        BurnAuction memory a = activeAuction;
        if (!a.active) return 0;
        uint256 dt = block.number > a.startBlock ? block.number - a.startBlock : 0;
        uint256 xWad = dt * uint256(a.decayLambdaBps) * 1e14;
        uint256 decayFactor = SynapseMathLib.expNegWad(xWad);
        uint256 req = (uint256(a.startTokens) * decayFactor) / 1e18;

        // Coupling D dynamic panic floor guard
        uint256 effFloor = uint256(a.minTokensFloor);
        uint16 surge = activePolicy.surgeAggressionBps;
        if (surge > 15_000) {
            uint256 extraBps = ((uint256(surge) - 15_000) * 2000) / 15_000;
            if (extraBps > uint256(a.panicFloorBoostBps)) {
                uint256 boosted = (effFloor * (10_000 + extraBps - uint256(a.panicFloorBoostBps))) / 10_000;
                if (boosted > uint256(a.startTokens)) boosted = uint256(a.startTokens);
                effFloor = boosted;
            }
        }
        return req < effFloor ? effFloor : req;
    }

    function previewPulsePayout(uint256 estGasUsed, uint256 gasPriceWei)
        external
        view
        returns (PulsePayoutPreview memory p)
    {
        p.estTxCostWei = estGasUsed * gasPriceWei;
        if (!tokenBound) return p;

        uint256 maxBudget;
        {
            uint256 rawBal = address(this).balance;
            uint256 acc = totalAccountedWei();
            uint256 unsynced = pendingTaxWei + (rawBal > acc ? rawBal - acc : 0);

            uint256 projGasTank = gasTankWei;
            uint256 projGatling = gatlingReserveWei;
            if (unsynced > 0) {
                uint256 gShare = (unsynced * GAS_TANK_TAX_BPS) / 10_000;
                uint256 gRoom = projGasTank < MAX_GAS_TANK_WEI ? MAX_GAS_TANK_WEI - projGasTank : 0;
                projGasTank += gShare < gRoom ? gShare : gRoom;
                uint256 burnShare = (unsynced * uint256(activePolicy.burnSplitBps)) / 10_000;
                projGatling += burnShare - (burnShare * AUCTION_SHARE_OF_BURN_BPS) / 10_000;
            }

            p.availableTaxWei = projGatling + projGasTank;
            if (projGatling < MIN_GATLING_TRIGGER_WEI) return p;

            maxBudget = (p.availableTaxWei * MAX_PAYOUT_PCT_OF_TAX_BPS) / 10_000;
            if (maxBudget > MAX_TOTAL_PAYOUT_PER_PULSE) maxBudget = MAX_TOTAL_PAYOUT_PER_PULSE;
            uint256 maxFromGatling = maxBudget > projGasTank ? maxBudget - projGasTank : 0;
            uint256 spendable = projGatling > maxFromGatling ? projGatling - maxFromGatling : 0;
            uint256 targetLot = (BASE_GATLING_LOT_WEI * uint256(activePolicy.surgeAggressionBps)) / 10_000;
            p.projectedStrikeBnb = spendable < targetLot ? spendable : targetLot;
            if (p.projectedStrikeBnb < MIN_ROUND_SPEND_WEI) return p;

            uint256 strikeCap = (p.projectedStrikeBnb * MAX_PAYOUT_PCT_OF_STRIKE_BPS) / 10_000;
            if (maxBudget > strikeCap) maxBudget = strikeCap;
        }

        (, p.expectedReimburseWei, p.expectedBountyWei, p.expectedTotalPayoutWei) = _computePayoutSplit(
            estGasUsed + GAS_REIMBURSE_OVERHEAD, gasPriceWei, p.projectedStrikeBnb, maxBudget
        );

        p.canPulse = true;
        p.isProfitPositive = (p.estTxCostWei == 0) || (p.expectedTotalPayoutWei * 100 >= p.estTxCostWei * 115);
    }

    function vaultTelemetry() external view returns (TelemetryView memory t) {
        t.tokenAddr = token;
        t.bound = tokenBound;
        t.graduated = isGraduated();
        t.rawBalanceWei = address(this).balance;
        t.pendingTax = pendingTaxWei;
        t.auctionFree = auctionFreeWei;
        t.auctionLocked = uint256(activeAuction.bnbPayout);
        t.gatlingReserve = gatlingReserveWei;
        t.floorReserve = floorReserveBNB;
        t.gasTank = gasTankWei;
        t.totalActiveDebt = totalActiveDebtBNB;
        t.floorPriceWei = provableFloorPrice();
        t.spotPriceWei = currentSpotPriceWei();
        t.emaPrice = emaPriceWei;
        t.effectiveCirc = effectiveCirculating();
        t.brainEpoch = brain.epoch();
        t.brainSynapseHash = brain.synapseHash();
        t.burnSplitBps = activePolicy.burnSplitBps;
        t.auctionDecayLambdaBps = activePolicy.auctionDecayLambdaBps;
        t.surgeAggressionBps = activePolicy.surgeAggressionBps;
        t.antiMevMaxSlippageBps = activePolicy.antiMevMaxSlippageBps;
        t.auctionActive = activeAuction.active;
        t.auctionReqTokens = requiredAuctionTokens();
    }

    // -------------------------------------------------------------------------
    // CHAMBER 2: 0.45s Recursive Neural Gatling + 3x Anti-Dump + Profit-Positive Gas Self-Funding
    // -------------------------------------------------------------------------

    function pulseNeuralBurn(uint256 minTokensOut, uint8 maxRounds)
        external
        nonReentrant
        onlyBound
        returns (uint256 totalBurnedDead, uint256 totalSpentBnb, uint256 callerPayoutWei)
    {
        return _executePulseNeuralBurn(minTokensOut, maxRounds);
    }

    /// @notice Domain-separated digest for ML-DSA-65 signed `pulseNeuralBurnPQ`.
    function computePulsePQDigest(address caller, uint256 minTokensOut, uint8 maxRounds, uint64 deadline)
        public
        view
        returns (bytes32)
    {
        bytes32 payloadHash = keccak256(abi.encode(token, caller, minTokensOut, maxRounds, deadline));
        return pqVerifier.computeSinglePQDigest(address(this), ACTION_PULSE_BURN, payloadHash);
    }

    function pulseNeuralBurnPQ(
        uint256 minTokensOut,
        uint8 maxRounds,
        uint64 deadline,
        bytes calldata mlPubKey,
        bytes calldata mlSig
    )
        external
        nonReentrant
        onlyBound
        returns (uint256 totalBurnedDead, uint256 totalSpentBnb, uint256 callerPayoutWei)
    {
        if (block.timestamp > deadline) revert ExpiredDeadline();
        bytes32 payloadHash = keccak256(abi.encode(token, msg.sender, minTokensOut, maxRounds, deadline));
        pqVerifier.consumeSingleMLDSA(ACTION_PULSE_BURN, payloadHash, mlPubKey, mlSig);
        return _executePulseNeuralBurn(minTokensOut, maxRounds);
    }

    function _executePulseNeuralBurn(uint256 minTokensOut, uint8 maxRounds)
        internal
        returns (uint256 totalBurnedDead, uint256 totalSpentBnb, uint256 callerPayoutWei)
    {
        PulseCtx memory ctx;
        ctx.gasStart = gasleft();
        ctx.floorBefore = provableFloorPrice();

        _syncTaxWithReservedOutflow(0);
        _updatePriceOracle();

        // Read-only pre-swap neural inference so lastEvolveBlock is reserved for the real post-swap burn reward
        activePolicy = brain.inferSmoothed(_buildMarketTensor(0));

        if (gatlingReserveWei < MIN_GATLING_TRIGGER_WEI) revert InsufficientGatlingAmmo();

        ctx.availableBefore = gatlingReserveWei + gasTankWei;
        ctx.reservedPayoutBudget = (ctx.availableBefore * MAX_PAYOUT_PCT_OF_TAX_BPS) / 10_000;
        if (ctx.reservedPayoutBudget > MAX_TOTAL_PAYOUT_PER_PULSE) {
            ctx.reservedPayoutBudget = MAX_TOTAL_PAYOUT_PER_PULSE;
        }

        ctx.preSpot = _quoteSpotPriceWei(token);
        {
            uint256 gatlingHoldback = ctx.reservedPayoutBudget > gasTankWei ? ctx.reservedPayoutBudget - gasTankWei : 0;
            if (gatlingReserveWei <= gatlingHoldback + MIN_ROUND_SPEND_WEI - 1) revert InsufficientGatlingAmmo();

            uint8 rounds = maxRounds == 0 ? 1 : (maxRounds > 4 ? 4 : maxRounds);
            ctx.graduated = _syncAndCheckGraduated();

            uint256 targetTotalSpend = (BASE_GATLING_LOT_WEI * uint256(activePolicy.surgeAggressionBps)) / 10_000;
            uint256 maxSpendable = gatlingReserveWei - gatlingHoldback;
            uint256 budgetForRounds = maxSpendable < targetTotalSpend ? maxSpendable : targetTotalSpend;
            uint256 perRoundBase = budgetForRounds / uint256(rounds);
            if (perRoundBase < MIN_ROUND_SPEND_WEI) perRoundBase = MIN_ROUND_SPEND_WEI;

            for (uint8 r = 0; r < rounds; ++r) {
                uint256 availNow = gatlingReserveWei > gatlingHoldback ? gatlingReserveWei - gatlingHoldback : 0;
                if (availNow < MIN_ROUND_SPEND_WEI) break;

                // Final round spends remaining budget plus any in-tx rebated tax up to targetTotalSpend
                uint256 remBudget = targetTotalSpend > ctx.totalSpent ? targetTotalSpend - ctx.totalSpent : 0;
                if (remBudget < MIN_ROUND_SPEND_WEI) break;
                uint256 want = (r + 1 == rounds) ? remBudget : perRoundBase;
                uint256 spendThisRound = availNow < want ? availNow : want;
                if (spendThisRound < MIN_ROUND_SPEND_WEI) break;

                gatlingReserveWei -= spendThisRound;
                (uint256 got, uint256 burnedDead) = _buyAndBurnSingleRound(spendThisRound, ctx.graduated);
                ctx.totalSpent += spendThisRound;
                ctx.totalBought += got;
                ctx.totalDeadBurned += burnedDead;
                ctx.roundsRun++;

                _syncTaxWithReservedOutflow(0);
            }
        }

        // Strict anti-sandwich reference price:
        // Pins upside strictly to emaPriceWei (advanced across blocks via permissionless pokeOracle/syncTax)
        // and anchors downside to preSpot so same-block frontrun pumps revert with SlippageViolation.
        {
            uint256 refPrice = emaPriceWei;
            if (ctx.preSpot > 0 && (refPrice == 0 || ctx.preSpot < refPrice)) {
                refPrice = ctx.preSpot;
            }
            uint256 dynamicFloorOut = 0;
            if (refPrice > 0 && ctx.totalSpent > 0) {
                uint256 expectedAtRef = (ctx.totalSpent * 1e18) / refPrice;
                uint256 feeAllowance = uint256(_observedBuyTaxBps) + (ctx.graduated ? 25 : 100);
                uint256 effectiveSlip = uint256(activePolicy.antiMevMaxSlippageBps) + feeAllowance;
                if (effectiveSlip > 5000) effectiveSlip = 5000;
                dynamicFloorOut = (expectedAtRef * (10_000 - effectiveSlip)) / 10_000;
            }
            uint256 requiredOut = minTokensOut > dynamicFloorOut ? minTokensOut : dynamicFloorOut;
            if (ctx.totalBought < requiredOut || ctx.totalDeadBurned == 0) revert SlippageViolation();
        }

        stats.totalGatlingBnbSpent += ctx.totalSpent;
        stats.totalGatlingTokensBurned += ctx.totalDeadBurned;
        stats.pulseCount++;

        // Single post-swap online TD(0) evolution fed with actual on-chain burn reward
        uint256 floorAfter = provableFloorPrice();
        _feedBrainAndSyncPolicy(
            1, _computeBurnRewardQ12(ctx.floorBefore, floorAfter, ctx.totalSpent, ctx.totalDeadBurned), 0
        );

        if (!activeAuction.active && auctionFreeWei >= MIN_AUCTION_LOT_WEI) {
            _openBurnAuctionInternal();
        }

        // Cap total caller payout by both 5% of available tax and 10% of actual strikeBnb
        uint256 strikeCap = (ctx.totalSpent * MAX_PAYOUT_PCT_OF_STRIKE_BPS) / 10_000;
        uint256 finalCap = ctx.reservedPayoutBudget < strikeCap ? ctx.reservedPayoutBudget : strikeCap;
        callerPayoutWei = _settleGasReimbursement(ctx.gasStart, ctx.totalSpent, finalCap);

        emit NeuralPulseExecuted(
            stats.pulseCount,
            msg.sender,
            ctx.graduated,
            ctx.roundsRun,
            ctx.totalSpent,
            ctx.totalDeadBurned,
            callerPayoutWei,
            floorAfter
        );

        return (ctx.totalDeadBurned, ctx.totalSpent, callerPayoutWei);
    }

    // -------------------------------------------------------------------------
    // CHAMBER 1: CGDA Inverse-MEV Continuous Dutch Auction + Stale Recovery
    // -------------------------------------------------------------------------

    function openBurnAuction() external nonReentrant onlyBound returns (uint64 auctionId) {
        _syncTaxWithReservedOutflow(0);
        _updatePriceOracle();
        if (activeAuction.active) revert AuctionAlreadyActive();
        if (auctionFreeWei < MIN_AUCTION_LOT_WEI) revert InsufficientAuctionReserve();
        return _openBurnAuctionInternal();
    }

    /// @notice Permissionless recovery if an active CGDA auction goes unfilled for `STALE_AUCTION_BLOCKS`.
    function recycleStaleAuction() external nonReentrant onlyBound returns (uint64 newAuctionId) {
        BurnAuction memory a = activeAuction;
        if (!a.active) revert AuctionNotActive();
        if (block.number < uint256(a.startBlock) + STALE_AUCTION_BLOCKS) revert AuctionNotStale();

        activeAuction.active = false;
        activeAuction.bnbPayout = 0;
        auctionFreeWei += uint256(a.bnbPayout);

        _syncTaxWithReservedOutflow(0);
        _updatePriceOracle();
        newAuctionId = _openBurnAuctionInternal();
        emit StaleAuctionRecycled(a.id, a.bnbPayout, newAuctionId);
    }

    function fillBurnAuction(uint256 maxTokensIn, address recipient)
        external
        nonReentrant
        onlyBound
        returns (uint256 tokensBurnedDead, uint256 bnbPaid)
    {
        if (recipient == address(0)) revert ZeroAddress();
        if (!activeAuction.active) revert AuctionNotActive();

        uint256 req = requiredAuctionTokens();
        if (req == 0 || req > maxTokensIn) revert MaxTokensExceeded();

        uint64 curId = activeAuction.id;
        uint64 startBlk = activeAuction.startBlock;
        bnbPaid = uint256(activeAuction.bnbPayout);
        uint256 floorBefore = provableFloorPrice();

        // CEI: Clear active auction BEFORE external token/BNB transfers
        activeAuction.active = false;
        activeAuction.bnbPayout = 0;

        tokensBurnedDead = _pullAndBurnAuctionTokens(msg.sender, req, maxTokensIn);

        stats.totalAuctionTokensBurned += tokensBurnedDead;
        stats.totalAuctionBnbPaid += bnbPaid;

        uint32 fillLatency = uint32(block.number > startBlk ? block.number - startBlk : 1);
        lastAuctionFillBlocks = fillLatency;

        // Reserve pending `bnbPaid` outflow so `_syncTaxWithReservedOutflow` excludes it from unaccounted tax delta
        _syncTaxWithReservedOutflow(bnbPaid);
        _updatePriceOracle();
        uint256 floorAfter = provableFloorPrice();
        _feedBrainAndSyncPolicy(2, _computeBurnRewardQ12(floorBefore, floorAfter, bnbPaid, tokensBurnedDead), 0);

        if (auctionFreeWei >= MIN_AUCTION_LOT_WEI) {
            _openBurnAuctionInternal();
        }

        _sendBnb(recipient, bnbPaid);

        emit BurnAuctionFilled(curId, msg.sender, recipient, tokensBurnedDead, bnbPaid, fillLatency, floorAfter);
    }

    function _pullAndBurnAuctionTokens(address payer, uint256 req, uint256 maxTokensIn)
        internal
        returns (uint256 tokensBurnedDead)
    {
        uint256 vaultBalBefore = _tokBal(address(this));
        _tokXferFrom(payer, address(this), req);
        uint256 received = _tokBal(address(this)) - vaultBalBefore;

        if (received < req) {
            if (received == 0) revert InsufficientTokenDelivery();
            uint256 shortfall = req - received;
            uint256 grossExtra = (shortfall * req + received - 1) / received;
            if (req + grossExtra > maxTokensIn) revert InsufficientTokenDelivery();
            _tokXferFrom(payer, address(this), grossExtra);
            received = _tokBal(address(this)) - vaultBalBefore;
            if (received < req) revert InsufficientTokenDelivery();
        }

        tokensBurnedDead = _burnTokens(received);
        if (tokensBurnedDead == 0) revert InsufficientTokenDelivery();
    }

    // -------------------------------------------------------------------------
    // CHAMBER 3: Mathematically Monotonic Zero-Liquidation BNB Iron-Floor Central Bank
    // -------------------------------------------------------------------------

    function borrowBNB(uint256 collateralTokens, uint256 durationSecs)
        external
        nonReentrant
        onlyBound
        returns (uint256 loanId, uint256 netBnbSent)
    {
        if (collateralTokens == 0) revert ZeroCollateral();
        if (durationSecs < MIN_LOAN_DURATION || durationSecs > MAX_LOAN_DURATION) revert InvalidDuration();

        _syncTaxWithReservedOutflow(0);

        uint256 balBefore = _tokBal(address(this));
        _tokXferFrom(msg.sender, address(this), collateralTokens);
        uint256 actualCollateral = _tokBal(address(this)) - balBefore;
        if (actualCollateral == 0) revert ZeroCollateral();
        if (actualCollateral > type(uint128).max) revert AmountOverflow();

        uint256 effCirc = effectiveCirculating();
        if (effCirc <= MIN_CIRCULATING_GUARD || totalLockedCollateral + actualCollateral + MIN_CIRCULATING_GUARD > effCirc) {
            revert SupplyFloorGuard();
        }

        uint256 floorBefore = provableFloorPrice();
        if (floorBefore == 0) revert ZeroFloorPrice();

        // Dynamically tighten LTV when burn tax > 0 so defaultAndBurn preserves floor monotonicity
        uint256 grossPrincipal;
        {
            uint16 ltvBps = effectiveLtvBps();
            if (ltvBps == 0) revert ExcessiveBurnTax();
            grossPrincipal = (actualCollateral * floorBefore * uint256(ltvBps)) / (10_000 * 1e18);
            if (grossPrincipal == 0) revert ZeroFloorPrice();
            if (grossPrincipal > type(uint128).max) revert AmountOverflow();
        }

        uint256 gasFeeAdded;
        uint256 floorFeeKept;
        {
            uint256 origFee = (grossPrincipal * LOAN_ORIG_FEE_BPS) / 10_000;
            netBnbSent = grossPrincipal - origFee;

            uint256 gasFeeRaw = (origFee * ORIG_FEE_TO_GAS_BPS) / 10_000;
            uint256 tankRoom = gasTankWei < MAX_GAS_TANK_WEI ? MAX_GAS_TANK_WEI - gasTankWei : 0;
            gasFeeAdded = gasFeeRaw < tankRoom ? gasFeeRaw : tankRoom;
            floorFeeKept = origFee - gasFeeAdded;

            uint256 totalFloorOutflow = netBnbSent + gasFeeAdded;
            if (totalFloorOutflow > floorReserveBNB) revert InsufficientFloorLiquidity();

            floorReserveBNB -= totalFloorOutflow;
            gasTankWei += gasFeeAdded;
            totalActiveDebtBNB += grossPrincipal;
            totalLockedCollateral += actualCollateral;
        }

        loanId = nextLoanId++;
        uint64 maturity = uint64(block.timestamp + durationSecs);
        loans[loanId] = Loan({
            borrower: msg.sender,
            collateralTokens: uint128(actualCollateral),
            debtBNB: uint128(grossPrincipal),
            openedAt: uint64(block.timestamp),
            maturity: maturity,
            active: true
        });

        uint256 floorAfter = provableFloorPrice();
        _feedBrainAndSyncPolicy(3, floorAfter > floorBefore ? int32(512) : int32(128), 0);

        _sendBnb(msg.sender, netBnbSent);

        emit LoanOpened(
            loanId,
            msg.sender,
            uint128(actualCollateral),
            uint128(grossPrincipal),
            netBnbSent,
            floorFeeKept,
            gasFeeAdded,
            maturity,
            floorAfter
        );
    }

    function repayBNB(uint256 loanId) external payable nonReentrant onlyBound {
        Loan storage l = loans[loanId];
        if (!l.active) revert LoanNotActive();
        if (msg.sender != l.borrower) revert NotBorrower();
        if (block.timestamp > l.maturity) revert LoanExpired();
        if (msg.value != uint256(l.debtBNB)) revert ExactRepayRequired();

        uint128 debt = l.debtBNB;
        uint128 col = l.collateralTokens;
        l.active = false;

        totalActiveDebtBNB -= uint256(debt);
        totalLockedCollateral -= uint256(col);
        floorReserveBNB += uint256(debt);

        _tokXfer(msg.sender, uint256(col));
        emit LoanRepaid(loanId, msg.sender, debt, col);
    }

    function defaultAndBurn(uint256 loanId)
        external
        nonReentrant
        onlyBound
        returns (uint256 burnedDead, uint256 callerBountyWei, uint256 floorAfter)
    {
        Loan storage l = loans[loanId];
        if (!l.active) revert LoanNotActive();
        if (block.timestamp <= l.maturity) revert LoanNotExpired();

        uint128 debt = l.debtBNB;
        uint128 col = l.collateralTokens;
        uint256 floorBefore = provableFloorPrice();

        l.active = false;
        totalActiveDebtBNB -= uint256(debt);
        totalLockedCollateral -= uint256(col);

        // Native burn() priority with DEAD fallback, recording any empirical burn tax
        burnedDead = _burnTokens(uint256(col));
        stats.totalDefaultedTokensBurned += burnedDead;

        uint256 impliedVal = (burnedDead * floorBefore) / 1e18;
        if (impliedVal > uint256(debt)) {
            uint256 surplus = impliedVal - uint256(debt);
            callerBountyWei = (surplus * DEFAULT_CALLER_SURPLUS_BPS) / 10_000;
            if (callerBountyWei > MAX_DEFAULT_BOUNTY_WEI) callerBountyWei = MAX_DEFAULT_BOUNTY_WEI;
            if (callerBountyWei > floorReserveBNB) callerBountyWei = floorReserveBNB;

            uint256 effAfter = effectiveCirculating();
            if (effAfter > 0 && callerBountyWei > 0) {
                uint256 candidateFloor = ((floorReserveBNB - callerBountyWei + totalActiveDebtBNB) * 1e18) / effAfter;
                if (candidateFloor < floorBefore) {
                    callerBountyWei = 0;
                }
            }
        }

        if (callerBountyWei > 0) {
            floorReserveBNB -= callerBountyWei;
        }

        floorAfter = provableFloorPrice();
        // Enforce strict on-chain floor monotonicity invariant
        if (floorAfter < floorBefore) revert FloorMonotonicityViolation();

        // Pass pending `callerBountyWei` outflow so it is excluded from unaccounted tax delta
        _syncTaxWithReservedOutflow(callerBountyWei);
        _feedBrainAndSyncPolicy(4, floorAfter > floorBefore ? int32(1536) : int32(256), 0);

        bool autoOpened = false;
        if (!activeAuction.active && auctionFreeWei >= MIN_AUCTION_LOT_WEI) {
            _openBurnAuctionInternal();
            autoOpened = true;
        }

        if (callerBountyWei > 0) _sendBnb(msg.sender, callerBountyWei);

        emit LoanDefaultedAndBurned(
            loanId, msg.sender, burnedDead, debt, callerBountyWei, floorBefore, floorAfter, autoOpened
        );
    }

    // -------------------------------------------------------------------------
    // Internal Tax Sync, Neural Coupling, DEX Routing & Dynamic Gas-Reimbursement Rail
    // -------------------------------------------------------------------------

    function _syncTaxWithReservedOutflow(uint256 pendingOutflowWei) internal {
        if (tokenBound) {
            address tok = token;
            assembly {
                // Safe return-bomb-proof taxProcessor().dispatch() best-effort pull
                mstore(0x00, 0xf363501900000000000000000000000000000000000000000000000000000000) // taxProcessor()
                let ok := staticcall(gas(), tok, 0x00, 0x04, 0x00, 0x20)
                if and(ok, iszero(lt(returndatasize(), 0x20))) {
                    let tp := and(mload(0x00), 0xffffffffffffffffffffffffffffffffffffffff)
                    if tp {
                        mstore(0x00, 0xe9c4a3ac00000000000000000000000000000000000000000000000000000000) // dispatch()
                        pop(call(gas(), tp, 0, 0x00, 0x04, 0x00, 0x00))
                    }
                }
            }
        }

        uint256 rawBal = address(this).balance;
        uint256 accounted = totalAccountedWei() + pendingOutflowWei;
        uint256 forcedExtra = rawBal > accounted ? rawBal - accounted : 0;
        uint256 delta = pendingTaxWei + forcedExtra;
        if (delta == 0) return;

        pendingTaxWei = 0;
        stats.totalTaxSyncedWei += delta;

        uint256 gasShare = (delta * GAS_TANK_TAX_BPS) / 10_000;
        uint256 tankRoom = gasTankWei < MAX_GAS_TANK_WEI ? MAX_GAS_TANK_WEI - gasTankWei : 0;
        uint256 gasAdded = gasShare < tankRoom ? gasShare : tankRoom;
        gasTankWei += gasAdded;

        uint16 burnBps = activePolicy.burnSplitBps;
        if (burnBps < 5000) burnBps = 5000;
        if (burnBps > 7500) burnBps = 7500;
        uint256 burnShare = (delta * uint256(burnBps)) / 10_000;
        uint256 auctionAdded = (burnShare * AUCTION_SHARE_OF_BURN_BPS) / 10_000;
        uint256 gatlingAdded = burnShare - auctionAdded;

        auctionFreeWei += auctionAdded;
        gatlingReserveWei += gatlingAdded;

        uint256 floorAdded = delta - gasAdded - burnShare;
        floorReserveBNB += floorAdded;

        emit TaxSynced(delta, gasAdded, auctionAdded, gatlingAdded, floorAdded, burnBps);
    }

    function _updatePriceOracle() internal {
        uint256 spot = _quoteSpotPriceWei(token);
        if (spot == 0) return;
        if (emaPriceWei == 0) {
            emaPriceWei = spot;
            _prevSpotPriceWei = spot;
            _lastPriceBlock = block.number;
            return;
        }
        if (block.number > _lastPriceBlock) {
            int16 stepDev = SynapseMathLib.signedRelDevQ12(spot, emaPriceWei);
            uint256 absDev = stepDev < 0 ? uint256(int256(-stepDev)) : uint256(int256(stepDev));
            _ewmaVolQ12 = (_ewmaVolQ12 * 3 + absDev) / 4;
            if (stepDev < 0) {
                uint256 shock = (absDev * 3) / 2;
                if (shock > 4096) shock = 4096;
                _sellShockEmaQ12 = (_sellShockEmaQ12 + shock * 3) / 4;
            } else {
                _sellShockEmaQ12 = (_sellShockEmaQ12 * 3) / 4;
            }
            _prevSpotPriceWei = spot;
            uint256 maxUp = (emaPriceWei * 12_000) / 10_000;
            uint256 maxDown = (emaPriceWei * 8000) / 10_000;
            uint256 clampedSpot = spot > maxUp ? maxUp : (spot < maxDown ? maxDown : spot);
            emaPriceWei = (emaPriceWei * 3 + clampedSpot) / 4;
            _lastPriceBlock = block.number;
        }
    }

    function _buildMarketTensor(int16 extraShockQ12) internal view returns (int16[8] memory x) {
        uint256 spot = _quoteSpotPriceWei(token);
        uint256 ema = emaPriceWei > 0 ? emaPriceWei : spot;

        x[0] = SynapseMathLib.signedRelDevQ12(spot, ema);
        x[1] = SynapseMathLib.clampInt16(int256(_ewmaVolQ12), 0, 4096);
        x[2] = SynapseMathLib.clampInt16(int256(_sellShockEmaQ12) + int256(extraShockQ12), -4096, 4096);

        uint256 ammo = gatlingReserveWei + auctionFreeWei;
        uint256 tp = (ammo * 4096) / 0.25 ether;
        x[3] = SynapseMathLib.clampInt16(int256(tp > 4096 ? 4096 : tp), 0, 4096);

        // Native burn()-aware burnProgress x[4]: accounts for both supply-reducing burn() and DEAD/0x0 burns
        uint256 initSup = _initialSupply > 0 ? _initialSupply : _tokSupply();
        uint256 effC = effectiveCirculating();
        uint256 totalBurned = initSup > effC ? initSup - effC : 0;
        uint256 bp = initSup > 0 ? (totalBurned * 4096) / initSup : 0;
        x[4] = SynapseMathLib.clampInt16(int256(bp > 4096 ? 4096 : bp), 0, 4096);

        uint256 fp = provableFloorPrice();
        uint256 fr = spot > 0 ? (fp * 4096) / spot : 0;
        x[5] = SynapseMathLib.clampInt16(int256(fr > 4096 ? 4096 : fr), 0, 4096);

        x[6] = SynapseMathLib.signedRelDevQ12(spot, _prevSpotPriceWei > 0 ? _prevSpotPriceWei : ema);

        int256 latNorm = (int256(uint256(lastAuctionFillBlocks)) - 15) * 160;
        x[7] = SynapseMathLib.clampInt16(latNorm, -4096, 4096);
    }

    function _feedBrainAndSyncPolicy(uint8 sourceEngine, int32 rewardQ12, int16 extraShockQ12) internal {
        int16[8] memory features = _buildMarketTensor(extraShockQ12);
        (YulActorCriticBrain.NeuralPolicy memory nextPolicy, bool evolved,) = brain.evolveAndInfer(features, rewardQ12);
        activePolicy = nextPolicy;
        emit ClosedLoopCouplingSynced(
            sourceEngine,
            rewardQ12,
            evolved,
            nextPolicy.burnSplitBps,
            nextPolicy.surgeAggressionBps,
            nextPolicy.auctionDecayLambdaBps,
            nextPolicy.antiMevMaxSlippageBps
        );
    }

    function _computeBurnRewardQ12(
        uint256 floorBefore,
        uint256 floorAfter,
        uint256 bnbSpent,
        uint256 burnedDead
    ) internal view returns (int32) {
        int256 rFloor = 0;
        if (floorBefore > 0 && floorAfter > floorBefore) {
            uint256 dfBps = ((floorAfter - floorBefore) * 10_000) / floorBefore;
            rFloor = int256(dfBps * 256);
            if (rFloor > 2048) rFloor = 2048;
        } else if (floorAfter > floorBefore) {
            rFloor = 512;
        }

        int256 rEff = 256;
        int256 slipPen = 0;
        if (emaPriceWei > 0 && bnbSpent > 0) {
            uint256 fairTokens = (bnbSpent * 1e18) / emaPriceWei;
            if (fairTokens > 0) {
                if (burnedDead >= fairTokens) {
                    uint256 bonus = ((burnedDead - fairTokens) * 2048) / fairTokens;
                    rEff = int256(512 + (bonus > 1536 ? 1536 : bonus));
                } else {
                    uint256 loss = ((fairTokens - burnedDead) * 2048) / fairTokens;
                    slipPen = int256(loss > 2048 ? 2048 : loss);
                }
            }
        }

        int256 total = rFloor + rEff - slipPen;
        if (total > 4096) total = 4096;
        if (total < -4096) total = -4096;
        return int32(total);
    }

    function _openBurnAuctionInternal() internal returns (uint64 id) {
        uint256 lot = auctionFreeWei < MAX_AUCTION_LOT_WEI ? auctionFreeWei : MAX_AUCTION_LOT_WEI;
        uint256 refPrice = emaPriceWei > 0 ? emaPriceWei : _quoteSpotPriceWei(token);
        if (refPrice == 0) revert ZeroFloorPrice();

        uint256 fairTokens = (lot * 1e18) / refPrice;
        if (fairTokens == 0) revert ZeroFloorPrice();

        uint256 startMultBps = 13_000;
        if (lastAuctionFillBlocks > 0 && lastAuctionFillBlocks <= 5) {
            startMultBps = 14_500;
        } else if (lastAuctionFillBlocks >= 30) {
            startMultBps = 11_500;
        }

        uint16 boostBps = 0;
        if (activePolicy.surgeAggressionBps > 15_000) {
            boostBps = uint16(((uint256(activePolicy.surgeAggressionBps) - 15_000) * 2000) / 15_000);
        }
        uint256 floorMultBps = 8500 + uint256(boostBps);
        if (floorMultBps > startMultBps) floorMultBps = startMultBps;

        uint256 startTok = (fairTokens * startMultBps) / 10_000;
        uint256 minFloor = (fairTokens * floorMultBps) / 10_000;
        // Explicit uint128 bounds check before narrowing casts
        if (lot > type(uint128).max || startTok > type(uint128).max || minFloor > type(uint128).max) {
            revert AmountOverflow();
        }

        auctionFreeWei -= lot;
        id = ++_auctionSeq;

        activeAuction = BurnAuction({
            id: id,
            startBlock: uint64(block.number),
            decayLambdaBps: activePolicy.auctionDecayLambdaBps,
            panicFloorBoostBps: boostBps,
            bnbPayout: uint128(lot),
            startTokens: uint128(startTok),
            minTokensFloor: uint128(minFloor),
            active: true
        });

        emit BurnAuctionOpened(
            id, uint128(lot), uint128(startTok), uint128(minFloor), activePolicy.auctionDecayLambdaBps, boostBps
        );
    }

    function _settleGasReimbursement(uint256 gasStart, uint256 strikeBnb, uint256 maxBudgetWei)
        internal
        returns (uint256 totalPaid)
    {
        uint256 gasUsed = gasStart - gasleft() + GAS_REIMBURSE_OVERHEAD;
        (uint256 effGas, uint256 reimburseWei,, uint256 targetPay) =
            _computePayoutSplit(gasUsed, tx.gasprice, strikeBnb, maxBudgetWei);

        uint256 fromTank = targetPay < gasTankWei ? targetPay : gasTankWei;
        uint256 remaining = targetPay - fromTank;
        uint256 fromTax = remaining < gatlingReserveWei ? remaining : gatlingReserveWei;
        totalPaid = fromTank + fromTax;
        if (totalPaid == 0) return 0;

        gasTankWei -= fromTank;
        gatlingReserveWei -= fromTax;

        uint256 actualReimb = totalPaid < reimburseWei ? totalPaid : reimburseWei;
        uint256 actualBounty = totalPaid - actualReimb;
        stats.totalGasReimbursedWei += actualReimb;
        stats.totalCallerBountyWei += actualBounty;

        (bool ok,) = payable(msg.sender).call{value: totalPaid}("");
        if (!ok) {
            gasTankWei += fromTank;
            gatlingReserveWei += fromTax;
            stats.totalGasReimbursedWei -= actualReimb;
            stats.totalCallerBountyWei -= actualBounty;
            return 0;
        }

        emit GasTankReimbursed(msg.sender, gasUsed, effGas, actualReimb, actualBounty, fromTank, fromTax);
    }

    function _syncAndCheckGraduated() internal returns (bool) {
        if (graduatedLatched) return true;
        bool g = _detectGraduated(token);
        if (g) graduatedLatched = true;
        return g;
    }

    /// @notice Forward-compatible raw Portal V8/V5 reader (masked status, price, buyTax, sellTax, pool).
    function _readPortalMeta(address tok)
        internal
        view
        returns (bool ok, uint8 status, uint256 price, uint16 buyTaxBps, uint16 sellTaxBps, address portalPool)
    {
        bytes memory ret;
        (ok, ret) = portal.staticcall(abi.encodeWithSelector(SEL_GET_TOKEN_V8, tok));
        if (!ok || ret.length < 128) {
            (ok, ret) = portal.staticcall(abi.encodeWithSelector(SEL_GET_TOKEN_V5, tok));
        }
        if (ok && ret.length >= 128) {
            uint256 len = ret.length;
            assembly {
                status := and(mload(add(ret, 0x20)), 0xff) // word 0: masked uint8 TokenStatus
                price := mload(add(ret, 0x80)) // word 3: price (1e18 BNB per token)
                if iszero(lt(len, 480)) {
                    buyTaxBps := and(mload(add(ret, 0x1a0)), 0xffff) // word 12: buyTaxRate
                    sellTaxBps := and(mload(add(ret, 0x1c0)), 0xffff) // word 13: sellTaxRate
                    portalPool := and(mload(add(ret, 0x1e0)), 0xffffffffffffffffffffffffffffffffffffffff) // word 14
                }
            }
            return (true, status, price, buyTaxBps, sellTaxBps, portalPool);
        }
        return (false, 0, 0, 0, 0, address(0));
    }

    function _readPancakePrice(address tok)
        internal
        view
        returns (address pair, uint256 resWbnb, uint256 priceWei)
    {
        address fac = _pancakeFactory;
        address wAddr = _wbnb;
        assembly {
            let ptr := mload(0x40)
            // getPair(address,address) = 0xe6a43905
            mstore(ptr, 0xe6a4390500000000000000000000000000000000000000000000000000000000)
            mstore(add(ptr, 0x04), tok)
            mstore(add(ptr, 0x24), wAddr)
            mstore(0x00, 0)
            let ok := staticcall(gas(), fac, ptr, 0x44, 0x00, 0x20)
            if and(ok, iszero(lt(returndatasize(), 0x20))) {
                pair := and(mload(0x00), 0xffffffffffffffffffffffffffffffffffffffff)
            }
            if pair {
                // getReserves() = 0x0902f1ac -> returns (r0, r1, ts) in 96 bytes
                mstore(ptr, 0x0902f1ac00000000000000000000000000000000000000000000000000000000)
                let okR := staticcall(gas(), pair, ptr, 0x04, ptr, 0x60)
                if and(okR, iszero(lt(returndatasize(), 0x40))) {
                    let r0 := mload(ptr)
                    let r1 := mload(add(ptr, 0x20))
                    if and(gt(r0, 0), gt(r1, 0)) {
                        // token0() = 0x0dfe1681
                        mstore(0x00, 0x0dfe168100000000000000000000000000000000000000000000000000000000)
                        let okT := staticcall(gas(), pair, 0x00, 0x04, 0x00, 0x20)
                        if and(okT, iszero(lt(returndatasize(), 0x20))) {
                            let t0 := and(mload(0x00), 0xffffffffffffffffffffffffffffffffffffffff)
                            let resTok := r1
                            resWbnb := r0
                            if iszero(eq(t0, wAddr)) {
                                resWbnb := r1
                                resTok := r0
                            }
                            priceWei := div(mul(resWbnb, 1000000000000000000), resTok)
                        }
                    }
                }
            }
        }
    }

    /// @notice Strict graduation gate:
    ///         - When Portal responds: only `status == 4 (DEX)` with verified V2 pair liquidity counts as graduated.
    ///         - When Portal is unavailable (non-Portal token): requires V2 WBNB reserve >= `MIN_FALLBACK_DEX_WBNB`.
    function _detectGraduated(address tok) internal view returns (bool) {
        (bool ok, uint8 status,,,, address portalPool) = _readPortalMeta(tok);
        if (ok) {
            if (status != uint8(IPortalTypes.TokenStatus.DEX)) return false;
            (address pair, uint256 resWbnb,) = _readPancakePrice(tok);
            if (pair == address(0) || resWbnb == 0) return false;
            if (portalPool != address(0) && pair != portalPool) return false;
            return true;
        }
        (, uint256 fallbackWbnb,) = _readPancakePrice(tok);
        return fallbackWbnb >= MIN_FALLBACK_DEX_WBNB;
    }

    /// @notice Spot price oracle enforcing expected Portal pool match and minimum non-Portal WBNB depth.
    function _quoteSpotPriceWei(address tok) internal view returns (uint256) {
        (bool ok, uint8 status, uint256 portalPrice,,, address portalPool) = _readPortalMeta(tok);
        if (!graduatedLatched && ok && status != uint8(IPortalTypes.TokenStatus.DEX)) {
            return portalPrice;
        }
        (address pair, uint256 resWbnb, uint256 dexPrice) = _readPancakePrice(tok);
        if (pair == address(0) || resWbnb == 0) return 0;
        if (ok && portalPool != address(0) && pair != portalPool) return 0;
        if (!ok && !graduatedLatched && resWbnb < MIN_FALLBACK_DEX_WBNB) return 0;
        return dexPrice;
    }

    function _buyAndBurnSingleRound(uint256 bnbIn, bool graduated)
        internal
        returns (uint256 got, uint256 burnedDead)
    {
        uint256 balBefore = _tokBal(address(this));

        if (!graduated) {
            IPortal(portal).swapExactInput{value: bnbIn}(
                IPortalTypes.ExactInputParams({
                    inputToken: address(0),
                    outputToken: token,
                    inputAmount: bnbIn,
                    minOutputAmount: 1,
                    permitData: ""
                })
            );
        } else {
            address[] memory path = new address[](2);
            path[0] = _wbnb;
            path[1] = token;
            IPancakeRouter02Minimal(_pancakeRouter).swapExactETHForTokensSupportingFeeOnTransferTokens{value: bnbIn}(
                1, path, address(this), block.timestamp
            );
        }

        uint256 balAfter = _tokBal(address(this));
        got = balAfter > balBefore ? balAfter - balBefore : 0;
        if (got == 0) revert SlippageViolation();

        burnedDead = _burnTokens(got);
    }
}
