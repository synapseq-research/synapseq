// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {VaultBaseV3} from "./flap/FlapVaultBase.sol";
import {VaultUISchema} from "./flap/IVaultSchemasV1.sol";
import {BscPqcAndCas20Lib} from "./lib/BscPqcAndCas20Lib.sol";
import {SynapseMathLib} from "./lib/SynapseMathLib.sol";
import {SynapseUISchema, OracleStepOut, PulsePayoutPreview, TelemetryView} from "./lib/SynapseSchemaLib.sol";
import {YulActorCriticBrain} from "./YulActorCriticBrain.sol";
import {DualPQHookeVerifier} from "./DualPQHookeVerifier.sol";
import {SynapseFloorCreditBank} from "./SynapseFloorCreditBank.sol";

interface IPancakeRouter02Minimal {
    function swapExactETHForTokensSupportingFeeOnTransferTokens(
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external payable;
}

interface IPancakeV3SmartRouter {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

interface IFlashBurnReceiver {
    function onFlashBurnAuction(address token, uint256 requiredBurnTokens, uint256 bnbPayout, bytes calldata data)
        external
        payable;
}

/// @title NeuroQuantumFlapVaultV3
/// @notice Non-pausable BSC Flap V6 autonomous vault combining an immutable 20% Protocol Research Fund
///         allocation (for post-quantum cryptography research, formal verification, and protocol infrastructure)
///         with an isolated, zero-owner 80% autonomous protocol treasury coordinating:
///         - Protocol Research Fund (`RESEARCH_FUND_BPS = 2000`, 20.00% immutable allocation), permissionlessly
///           settleable and strictly isolated from protocol reserves
///         - Chamber 1: CGDA Dutch burn auctions with zero-capital flash burn and incentivized stale recycle
///         - Chamber 2: Recursive neural buyback-burn across Flap Curve, PancakeSwap V2, and PancakeSwap V3
///         - Chamber 3: Companion `SynapseFloorCreditBank` for monotonic floor reserve & PQ Vault Locks
///         - Chamber 4: Basefee-anchored permissionless gas reimbursement for pulses, stale recycles, and oracle pokes
contract NeuroQuantumFlapVaultV3 is VaultBaseV3 {
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    address internal constant DEFAULT_BSC_PORTAL = 0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0;
    address internal constant DEFAULT_PANCAKE_V2_ROUTER = 0x10ED43C718714eb63d5aA57B78B54704E256024E;
    address internal constant DEFAULT_PANCAKE_V2_FACTORY = 0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73;
    address internal constant DEFAULT_PANCAKE_V3_ROUTER = 0x13f4EA83D0bd40E75C8222255bc855a974568Dd4;
    address internal constant DEFAULT_PANCAKE_V3_FACTORY = 0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865;
    address internal constant DEFAULT_WBNB = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;

    bytes32 internal constant ACTION_PULSE_BURN = keccak256("SYNAPSE_PQ27_PULSE_BURN");

    uint16 public constant RESEARCH_FUND_BPS = 2000;
    uint16 internal constant GAS_TANK_TAX_BPS = 500;
    uint16 internal constant AUCTION_SHARE_OF_BURN_BPS = 4000;

    uint256 internal constant MAX_GAS_TANK_WEI = 0.05 ether;
    uint256 internal constant MAX_TOTAL_PAYOUT_PER_PULSE = 0.006 ether;
    uint256 internal constant MAX_POKE_REIMBURSE_WEI = 0.0005 ether;
    uint256 internal constant MAX_RECYCLE_REIMBURSE_WEI = 0.001 ether;
    uint16 internal constant MAX_PAYOUT_PCT_OF_TAX_BPS = 500;
    uint16 internal constant MAX_PAYOUT_PCT_OF_STRIKE_BPS = 1000;
    uint16 internal constant CALLER_BOUNTY_BPS = 50;
    uint256 internal constant MAX_CALLER_BOUNTY_WEI = 0.003 ether;
    uint256 internal constant GAS_REIMBURSE_OVERHEAD = 65_000;

    uint256 internal constant MIN_GATLING_TRIGGER_WEI = 0.003 ether;
    uint256 internal constant MIN_ROUND_SPEND_WEI = 0.003 ether;
    uint256 internal constant BASE_GATLING_LOT_WEI = 0.05 ether;
    uint256 internal constant MIN_AUCTION_LOT_WEI = 0.005 ether;
    uint256 internal constant MAX_AUCTION_LOT_WEI = 0.25 ether;
    uint256 internal constant STALE_AUCTION_BLOCKS = 400;
    uint256 internal constant POKE_PAID_COOLDOWN_BLOCKS = 20;
    uint256 internal constant MIN_FALLBACK_DEX_WBNB = 0.1 ether;

    enum DexVenue {
        FLAP_CURVE,
        PANCAKE_V2,
        PANCAKE_V3
    }

    struct VaultConfig {
        address brain;
        address pqVerifier;
        address creditBank;
        address portal;
        address pancakeV2Router;
        address pancakeV2Factory;
        address pancakeV3Router;
        address pancakeV3Factory;
        address wbnb;
        address bootstrapper;
        address researchTreasury;
    }

    // -------------------------------------------------------------------------
    // Immutables (Zero Protocol-Treasury Owner)
    // -------------------------------------------------------------------------
    YulActorCriticBrain public immutable brain;
    DualPQHookeVerifier public immutable pqVerifier;
    SynapseFloorCreditBank public immutable creditBank;
    address public immutable portal;
    address internal immutable _pancakeV2Router;
    address internal immutable _pancakeV2Factory;
    address internal immutable _pancakeV3Router;
    address internal immutable _pancakeV3Factory;
    address internal immutable _wbnb;
    address public immutable bootstrapper;
    SynapseUISchema internal immutable _uiSchema;

    // -------------------------------------------------------------------------
    // Bound Token, Venue & Chamber 1/2/4 State
    // -------------------------------------------------------------------------
    address public token;
    bool public tokenBound;
    bool public graduatedLatched;
    DexVenue public graduatedVenue;
    uint16 public observedBurnTaxBps;
    uint16 internal _observedBuyTaxBps;
    uint24 public graduatedV3Fee;
    address public graduatedV3Pool;
    uint256 internal _initialSupply;

    uint128 private _rawReceivedAccum;
    uint128 private _receiveNonce;

    uint256 public pendingTaxWei;
    address public researchTreasury;
    uint256 public researchFundReserveWei;
    uint256 public auctionFreeWei;
    uint256 public gatlingReserveWei;
    uint256 public gasTankWei;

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

    // Neural Policy & Two-Stage Cross-Block Geometric EMA Oracle
    YulActorCriticBrain.NeuralPolicy public activePolicy;
    uint256 public emaPriceWei;
    uint256 public emaObsSpotWei;
    uint256 internal _prevSpotPriceWei;
    uint256 internal _ewmaVolQ12;
    uint256 internal _sellShockEmaQ12;
    uint64 public lastOracleBlock;
    uint64 public emaObsBlock;
    uint64 public lastPaidPokeBlock;

    struct ProtocolStats {
        uint256 totalTaxSyncedWei;
        uint256 totalGatlingBnbSpent;
        uint256 totalGatlingTokensBurned;
        uint256 totalAuctionBnbPaid;
        uint256 totalAuctionTokensBurned;
        uint256 totalFlashBurnAuctions;
        uint256 totalFloorForwardedWei;
        uint256 totalGasReimbursedWei;
        uint256 totalCallerBountyWei;
        uint256 pulseCount;
        uint256 totalResearchFundAccruedWei;
        uint256 totalResearchFundSettledWei;
    }

    ProtocolStats public stats;

    uint256 private _reentrancyLock = 1;

    struct PulseCtx {
        uint256 gasStart;
        uint256 floorBefore;
        uint256 prevEma;
        uint256 preSpot;
        uint256 availableBefore;
        uint256 reservedPayoutBudget;
        uint256 totalSpent;
        uint256 totalBought;
        uint256 totalDeadBurned;
        uint8 roundsRun;
        DexVenue venue;
    }

    struct FlashCtx {
        uint64 id;
        uint64 startBlk;
        uint256 requiredTokens;
        uint256 floorBefore;
        uint256 effBefore;
        uint256 tokBalBefore;
        uint256 vaultBalBefore;
        uint256 defaultedBefore;
    }

    event TokenBound(address indexed token, address indexed bootstrapper);
    event OraclePoked(uint256 spotPriceWei, uint256 newEmaPriceWei, uint256 blockNumber, uint256 reimburseWei);
    event StaleAuctionRecycled(
        uint64 indexed oldAuctionId, uint128 refundedBnb, uint64 indexed newAuctionId, uint256 reimburseWei
    );
    event GasTankDeposited(address indexed sender, uint256 addedToTankWei, uint256 overflowToFloorWei);
    event ResearchFundSettled(address indexed caller, address indexed recipient, uint256 amountWei);
    event ResearchTreasuryUpdated(address indexed oldTreasury, address indexed newTreasury);
    event TaxSynced(
        uint256 deltaWei,
        uint256 researchFundAdded,
        uint256 gasTankAdded,
        uint256 auctionAdded,
        uint256 gatlingAdded,
        uint256 floorForwarded,
        uint16 burnSplitBps
    );
    event NeuralPulseExecuted(
        uint256 indexed pulseId,
        address indexed caller,
        uint8 venue,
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
    event FlashBurnAuctionFilled(
        uint64 indexed auctionId,
        address indexed caller,
        address indexed receiver,
        uint256 tokensBurnedDead,
        uint256 bnbPaid,
        uint32 fillLatencyBlocks,
        uint256 newFloorPriceWei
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
    error OnlyCreditBank();
    error OnlyResearchTreasury();
    error NothingToClaim();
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
    error InsufficientFlashBurn();
    error VaultBalanceInvariantViolation();
    error SlippageViolation();
    error ZeroFloorPrice();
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

    constructor(VaultConfig memory cfg) {
        if (
            cfg.brain == address(0) || cfg.pqVerifier == address(0) || cfg.creditBank == address(0)
                || cfg.bootstrapper == address(0) || cfg.researchTreasury == address(0)
        ) {
            revert ZeroAddress();
        }
        brain = YulActorCriticBrain(cfg.brain);
        pqVerifier = DualPQHookeVerifier(cfg.pqVerifier);
        creditBank = SynapseFloorCreditBank(payable(cfg.creditBank));
        portal = cfg.portal == address(0) ? DEFAULT_BSC_PORTAL : cfg.portal;
        _pancakeV2Router = cfg.pancakeV2Router == address(0) ? DEFAULT_PANCAKE_V2_ROUTER : cfg.pancakeV2Router;
        _pancakeV2Factory = cfg.pancakeV2Factory == address(0) ? DEFAULT_PANCAKE_V2_FACTORY : cfg.pancakeV2Factory;
        _pancakeV3Router = cfg.pancakeV3Router == address(0) ? DEFAULT_PANCAKE_V3_ROUTER : cfg.pancakeV3Router;
        _pancakeV3Factory = cfg.pancakeV3Factory == address(0) ? DEFAULT_PANCAKE_V3_FACTORY : cfg.pancakeV3Factory;
        _wbnb = cfg.wbnb == address(0) ? DEFAULT_WBNB : cfg.wbnb;
        bootstrapper = cfg.bootstrapper;
        researchTreasury = cfg.researchTreasury;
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
    // Flap VaultBaseV3 Metadata & Lightweight Receive
    // -------------------------------------------------------------------------

    function description() public pure override returns (string memory) {
        return "SynapseQ NeuroQuantumFlapVaultV3: Autonomous Yul RL + Dual-PQ + CGDA Flash-Burn + Floor Credit Vault with immutable 20% Protocol Research Fund allocation.";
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

    /// @notice Flap Rule 005 lightweight tax receiver (< 30,000 gas).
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

        (bool pOk,,, uint16 pBuyTax, uint16 pSellTax,) = _uiSchema.readPortalMeta(portal, token_);
        if (pOk) {
            if (pSellTax > 0) observedBurnTaxBps = pSellTax > 10_000 ? 10_000 : pSellTax;
            if (pBuyTax > 0) _observedBuyTaxBps = pBuyTax > 2500 ? 2500 : pBuyTax;
        }

        (, uint256 spot,,) = _resolveVenueAndPrice(token_);
        if (spot > 0) {
            emaPriceWei = spot;
            _prevSpotPriceWei = spot;
            lastOracleBlock = uint64(block.number);
        }
        emit TokenBound(token_, msg.sender);
    }

    // -------------------------------------------------------------------------
    // CreditBank Companion Hooks (Chamber 3 <-> Chamber 4 & Brain)
    // -------------------------------------------------------------------------

    function gasTankRoom() external view returns (uint256) {
        unchecked {
            return gasTankWei < MAX_GAS_TANK_WEI ? MAX_GAS_TANK_WEI - gasTankWei : 0;
        }
    }

    function depositGasTank() external payable {
        if (msg.value == 0) return;
        uint256 toTank;
        uint256 overflow;
        unchecked {
            uint256 room = gasTankWei < MAX_GAS_TANK_WEI ? MAX_GAS_TANK_WEI - gasTankWei : 0;
            toTank = msg.value < room ? msg.value : room;
            overflow = msg.value - toTank;
        }
        if (toTank > 0) gasTankWei += toTank;
        if (overflow > 0) {
            creditBank.depositFloorReserve{value: overflow}();
            stats.totalFloorForwardedWei += overflow;
        }
        emit GasTankDeposited(msg.sender, toTank, overflow);
    }

    function onCreditBankEvent(uint8 sourceEngine, int32 rewardQ12, int16 floorDeltaBps)
        external
        nonReentrant
        returns (bool autoOpened)
    {
        if (msg.sender != address(creditBank)) revert OnlyCreditBank();
        if (!tokenBound) return false;

        _feedBrainAndSyncPolicy(sourceEngine, rewardQ12, floorDeltaBps);
        if (sourceEngine == 4 && !activeAuction.active && auctionFreeWei >= MIN_AUCTION_LOT_WEI) {
            _openBurnAuctionInternal(emaPriceWei);
            autoOpened = true;
        }
    }

    // -------------------------------------------------------------------------
    // Protocol Research Fund (RESEARCH_FUND_BPS = 2000, Immutable 20% Allocation)
    // Dedicated to post-quantum cryptography research, formal verification, and protocol infrastructure
    // -------------------------------------------------------------------------

    /// @notice Permissionlessly syncs latest Flap tax and settles all accrued 20% Protocol Research Fund to `researchTreasury`.
    function settleResearchFund() external nonReentrant onlyBound returns (uint256 paid) {
        return _settleResearchFundTo(researchTreasury);
    }

    /// @notice Allows `researchTreasury` to sync latest Flap tax and withdraw accrued 20% Protocol Research Fund directly to `to`.
    function claimResearchFund(address payable to) external nonReentrant onlyBound returns (uint256 paid) {
        if (msg.sender != researchTreasury) revert OnlyResearchTreasury();
        if (to == address(0)) revert ZeroAddress();
        return _settleResearchFundTo(to);
    }

    /// @notice Rotates the Protocol Research Treasury address (only callable by current `researchTreasury`).
    function setResearchTreasury(address newTreasury) external nonReentrant {
        if (msg.sender != researchTreasury) revert OnlyResearchTreasury();
        if (newTreasury == address(0)) revert ZeroAddress();
        address oldTreasury = researchTreasury;
        researchTreasury = newTreasury;
        emit ResearchTreasuryUpdated(oldTreasury, newTreasury);
    }

    function _settleResearchFundTo(address recipient) internal returns (uint256 paid) {
        _syncTaxWithReservedOutflow(0);
        paid = researchFundReserveWei;
        if (paid == 0) revert NothingToClaim();
        researchFundReserveWei = 0;
        unchecked {
            stats.totalResearchFundSettledWei += paid;
        }
        _sendBnb(recipient, paid);
        emit ResearchFundSettled(msg.sender, recipient, paid);
    }

    // -------------------------------------------------------------------------
    // Permissionless Tax Sync & Self-Funding Two-Stage Oracle Poke
    // -------------------------------------------------------------------------

    function syncTax() external nonReentrant onlyBound {
        _syncTaxWithReservedOutflow(0);
        (, uint256 spot,,) = _resolveVenueAndPrice(token);
        _updatePriceOracle(spot);
    }

    function pokeOracle() external nonReentrant onlyBound returns (uint256 newEmaPriceWei) {
        uint256 gasStart = gasleft();
        (, uint256 spot,,) = _resolveVenueAndPrice(token);
        uint256 emaBefore = emaPriceWei;

        bool eligible;
        if (spot > 0 && emaBefore > 0 && block.number > uint256(lastOracleBlock) && gasTankWei > 0) {
            uint256 diff = spot > emaBefore ? spot - emaBefore : emaBefore - spot;
            if (
                (diff >= emaBefore || diff * 10_000 >= emaBefore * 1500)
                    && (lastPaidPokeBlock == 0 || block.number >= uint256(lastPaidPokeBlock) + POKE_PAID_COOLDOWN_BLOCKS)
            ) {
                eligible = true;
            }
        }

        bool stage2Confirmed = _updatePriceOracle(spot);
        newEmaPriceWei = emaPriceWei;

        uint256 paidWei = 0;
        if (eligible && stage2Confirmed && newEmaPriceWei != emaBefore) {
            lastPaidPokeBlock = uint64(block.number);
            paidWei = _reimburseFromGasTankOnly(gasStart, 45_000, MAX_POKE_REIMBURSE_WEI, 100);
        }

        emit OraclePoked(spot, newEmaPriceWei, block.number, paidWei);
    }

    // -------------------------------------------------------------------------
    // Core Views: Venue, Floor, Solvency, Delegated Preview & Telemetry
    // -------------------------------------------------------------------------

    function effectiveCirculating() public view returns (uint256) {
        if (!tokenBound) return 0;
        uint256 ts = _tokSupply();
        uint256 burned = _tokBal(DEAD) + _tokBal(address(0));
        return ts > burned ? ts - burned : 0;
    }

    function provableFloorPrice() public view returns (uint256) {
        return creditBank.provableFloorPrice();
    }

    function floorReserveBNB() external view returns (uint256) {
        return creditBank.floorReserveBNB();
    }

    function currentVenue() public view returns (DexVenue venue) {
        if (!tokenBound) return DexVenue.FLAP_CURVE;
        (venue,,,) = _resolveVenueAndPrice(token);
    }

    function isGraduated() public view returns (bool) {
        return currentVenue() != DexVenue.FLAP_CURVE;
    }

    function currentSpotPriceWei() public view returns (uint256 spot) {
        if (!tokenBound) return 0;
        (, spot,,) = _resolveVenueAndPrice(token);
    }

    function totalAccountedWei() public view returns (uint256) {
        unchecked {
            return pendingTaxWei + researchFundReserveWei + auctionFreeWei + uint256(activeAuction.bnbPayout)
                + gatlingReserveWei + gasTankWei;
        }
    }

    function solvencyInvariantCheck() external view returns (bool ok, uint256 rawBalance, uint256 accounted) {
        rawBalance = address(this).balance;
        accounted = totalAccountedWei();
        ok = rawBalance >= accounted;
    }

    function currentAuctionRequiredTokens() external view returns (uint256) {
        return requiredAuctionTokens();
    }

    function requiredAuctionTokens() public view returns (uint256) {
        if (!activeAuction.active) return 0;
        return _uiSchema.computeRequiredAuctionTokens(address(this));
    }

    function previewPulsePayout(uint256 estGasUsed, uint256 gasPriceWei)
        external
        view
        returns (PulsePayoutPreview memory)
    {
        address target = address(_uiSchema);
        bytes4 sel = SynapseUISchema.buildPulsePreview.selector;
        assembly {
            let ptr := mload(0x40)
            mstore(ptr, sel)
            mstore(add(ptr, 0x04), address())
            mstore(add(ptr, 0x24), estGasUsed)
            mstore(add(ptr, 0x44), gasPriceWei)
            let ok := staticcall(gas(), target, ptr, 0x64, 0x00, 0x00)
            let sz := returndatasize()
            returndatacopy(0x00, 0x00, sz)
            if iszero(ok) { revert(0x00, sz) }
            return(0x00, sz)
        }
    }

    function vaultTelemetry() external view returns (TelemetryView memory) {
        address target = address(_uiSchema);
        bytes4 sel = SynapseUISchema.buildTelemetry.selector;
        assembly {
            mstore(0x00, sel)
            mstore(0x04, address())
            let ok := staticcall(gas(), target, 0x00, 0x24, 0x00, 0x00)
            let sz := returndatasize()
            returndatacopy(0x00, 0x00, sz)
            if iszero(ok) { revert(0x00, sz) }
            return(0x00, sz)
        }
    }

    // -------------------------------------------------------------------------
    // CHAMBER 2: Recursive Neural Buyback-Burn (Flap Curve / PancakeV2 / PancakeV3)
    // -------------------------------------------------------------------------

    function pulseNeuralBurn(uint256 minTokensOut, uint8 maxRounds)
        external
        nonReentrant
        onlyBound
        returns (uint256 totalBurnedDead, uint256 totalSpentBnb, uint256 callerPayoutWei)
    {
        return _executePulseNeuralBurn(minTokensOut, maxRounds);
    }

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
        (ctx.venue, ctx.preSpot) = _syncAndDetectVenue();
        // Snapshot pre-tx EMA before advancing oracle so same-tx oracle jumps cannot relax slippage
        ctx.prevEma = emaPriceWei;
        _updatePriceOracle(ctx.preSpot);

        activePolicy = brain.inferSmoothed(_buildMarketTensor());

        if (gatlingReserveWei < MIN_GATLING_TRIGGER_WEI) revert InsufficientGatlingAmmo();

        unchecked {
            ctx.availableBefore = gatlingReserveWei + gasTankWei;
            ctx.reservedPayoutBudget = (ctx.availableBefore * MAX_PAYOUT_PCT_OF_TAX_BPS) / 10_000;
            if (ctx.reservedPayoutBudget > MAX_TOTAL_PAYOUT_PER_PULSE) {
                ctx.reservedPayoutBudget = MAX_TOTAL_PAYOUT_PER_PULSE;
            }
        }
        _runGatlingRounds(ctx, maxRounds);
        unchecked {
            uint256 refPrice = ctx.prevEma > 0 ? ctx.prevEma : emaPriceWei;
            if (ctx.preSpot > 0 && (refPrice == 0 || ctx.preSpot < refPrice)) {
                refPrice = ctx.preSpot;
            }
            uint256 dynamicFloorOut = 0;
            if (refPrice > 0 && ctx.totalSpent > 0) {
                uint256 expectedAtRef = (ctx.totalSpent * 1e18) / refPrice;
                uint256 dexFeeBps = ctx.venue == DexVenue.PANCAKE_V3
                    ? (uint256(graduatedV3Fee) + 99) / 100
                    : (ctx.venue == DexVenue.PANCAKE_V2 ? 25 : 100);
                uint256 effectiveSlip = uint256(activePolicy.antiMevMaxSlippageBps) + uint256(_observedBuyTaxBps) + dexFeeBps;
                if (effectiveSlip > 5000) effectiveSlip = 5000;
                dynamicFloorOut = (expectedAtRef * (10_000 - effectiveSlip)) / 10_000;
            }
            uint256 requiredOut = minTokensOut > dynamicFloorOut ? minTokensOut : dynamicFloorOut;
            if (ctx.totalBought < requiredOut || ctx.totalDeadBurned == 0) revert SlippageViolation();

            stats.totalGatlingBnbSpent += ctx.totalSpent;
            stats.totalGatlingTokensBurned += ctx.totalDeadBurned;
            stats.pulseCount++;
        }

        uint256 floorAfter = provableFloorPrice();
        (int32 burnRew, int16 floorDelta) = _uiSchema.computeBurnRewardAndFloorDelta(
            ctx.floorBefore, floorAfter, ctx.totalSpent, ctx.totalDeadBurned, emaPriceWei
        );
        _feedBrainAndSyncPolicy(1, burnRew, floorDelta);

        if (!activeAuction.active && auctionFreeWei >= MIN_AUCTION_LOT_WEI) {
            _openBurnAuctionInternal(ctx.prevEma);
        }

        uint256 strikeCap;
        unchecked {
            strikeCap = (ctx.totalSpent * MAX_PAYOUT_PCT_OF_STRIKE_BPS) / 10_000;
        }
        callerPayoutWei = _settleGasReimbursement(
            ctx.gasStart, ctx.totalSpent, ctx.reservedPayoutBudget < strikeCap ? ctx.reservedPayoutBudget : strikeCap
        );

        emit NeuralPulseExecuted(
            stats.pulseCount,
            msg.sender,
            uint8(ctx.venue),
            ctx.roundsRun,
            ctx.totalSpent,
            ctx.totalDeadBurned,
            callerPayoutWei,
            floorAfter
        );

        return (ctx.totalDeadBurned, ctx.totalSpent, callerPayoutWei);
    }

    function _runGatlingRounds(PulseCtx memory ctx, uint8 maxRounds) internal {
        unchecked {
            uint256 gatlingHoldback = ctx.reservedPayoutBudget > gasTankWei ? ctx.reservedPayoutBudget - gasTankWei : 0;
            if (gatlingReserveWei < gatlingHoldback + MIN_ROUND_SPEND_WEI) revert InsufficientGatlingAmmo();

            uint8 rounds = maxRounds == 0 ? 1 : (maxRounds > 4 ? 4 : maxRounds);
            uint256 targetTotalSpend = (BASE_GATLING_LOT_WEI * uint256(activePolicy.surgeAggressionBps)) / 10_000;
            uint256 perRoundBase;
            {
                uint256 maxSpendable = gatlingReserveWei - gatlingHoldback;
                uint256 budgetForRounds = maxSpendable < targetTotalSpend ? maxSpendable : targetTotalSpend;
                perRoundBase = budgetForRounds / uint256(rounds);
                if (perRoundBase < MIN_ROUND_SPEND_WEI) perRoundBase = MIN_ROUND_SPEND_WEI;
            }

            for (uint8 r = 0; r < rounds; ++r) {
                uint256 spendThisRound;
                {
                    uint256 availNow = gatlingReserveWei > gatlingHoldback ? gatlingReserveWei - gatlingHoldback : 0;
                    if (availNow < MIN_ROUND_SPEND_WEI) break;
                    uint256 remBudget = targetTotalSpend > ctx.totalSpent ? targetTotalSpend - ctx.totalSpent : 0;
                    if (remBudget < MIN_ROUND_SPEND_WEI) break;
                    uint256 want = (r + 1 == rounds) ? remBudget : perRoundBase;
                    spendThisRound = availNow < want ? availNow : want;
                }
                if (spendThisRound < MIN_ROUND_SPEND_WEI) break;

                gatlingReserveWei -= spendThisRound;
                (uint256 actualSpent, uint256 got, uint256 burnedDead) = _buyAndBurnSingleRound(spendThisRound, ctx.venue);
                ctx.totalSpent += actualSpent;
                ctx.totalBought += got;
                ctx.totalDeadBurned += burnedDead;
                ctx.roundsRun++;

                _syncTaxWithReservedOutflow(0);
            }
        }
    }

    // -------------------------------------------------------------------------
    // CHAMBER 1: CGDA Dutch Auction, Incentivized Stale Recycle & Flash Burn
    // -------------------------------------------------------------------------

    function openBurnAuction() external nonReentrant onlyBound returns (uint64 auctionId) {
        _syncTaxWithReservedOutflow(0);
        uint256 prevEma = emaPriceWei;
        (, uint256 spot,,) = _resolveVenueAndPrice(token);
        _updatePriceOracle(spot);
        if (activeAuction.active) revert AuctionAlreadyActive();
        if (auctionFreeWei < MIN_AUCTION_LOT_WEI) revert InsufficientAuctionReserve();
        return _openBurnAuctionInternal(prevEma);
    }

    function recycleStaleAuction()
        external
        nonReentrant
        onlyBound
        returns (uint64 newAuctionId, uint256 reimburseWei)
    {
        uint256 gasStart = gasleft();
        BurnAuction memory a = activeAuction;
        if (!a.active) revert AuctionNotActive();
        if (block.number < uint256(a.startBlock) + STALE_AUCTION_BLOCKS) revert AuctionNotStale();

        activeAuction.active = false;
        activeAuction.bnbPayout = 0;
        auctionFreeWei += uint256(a.bnbPayout);
        lastAuctionFillBlocks = uint32(STALE_AUCTION_BLOCKS);

        _syncTaxWithReservedOutflow(0);
        uint256 prevEma = emaPriceWei;
        (, uint256 spot,,) = _resolveVenueAndPrice(token);
        _updatePriceOracle(spot);
        newAuctionId = _openBurnAuctionInternal(prevEma);

        reimburseWei = _reimburseFromGasTankOnly(gasStart, 55_000, MAX_RECYCLE_REIMBURSE_WEI, 115);
        emit StaleAuctionRecycled(a.id, a.bnbPayout, newAuctionId, reimburseWei);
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

        activeAuction.active = false;
        activeAuction.bnbPayout = 0;

        tokensBurnedDead = _pullAndBurnAuctionTokens(msg.sender, req, maxTokensIn);

        (uint32 fillLatency, uint256 floorAfter) =
            _finalizeAuctionFill(startBlk, bnbPaid, tokensBurnedDead, floorBefore, bnbPaid);

        _sendBnb(recipient, bnbPaid);

        emit BurnAuctionFilled(curId, msg.sender, recipient, tokensBurnedDead, bnbPaid, fillLatency, floorAfter);
    }

    function flashFillBurnAuction(address receiver, bytes calldata data)
        external
        nonReentrant
        onlyBound
        returns (uint256 actualBurned, uint256 bnbPayout)
    {
        if (receiver == address(0)) revert ZeroAddress();
        if (!activeAuction.active) revert AuctionNotActive();

        FlashCtx memory f;
        f.requiredTokens = requiredAuctionTokens();
        if (f.requiredTokens == 0) revert AuctionNotActive();

        f.id = activeAuction.id;
        f.startBlk = activeAuction.startBlock;
        bnbPayout = uint256(activeAuction.bnbPayout);
        f.floorBefore = provableFloorPrice();

        activeAuction.active = false;
        activeAuction.bnbPayout = 0;

        _syncTaxWithReservedOutflow(bnbPayout);

        f.effBefore = effectiveCirculating();
        f.tokBalBefore = _tokBal(address(this));
        f.vaultBalBefore = address(this).balance;
        f.defaultedBefore = creditBank.totalDefaultedTokensBurned();

        IFlashBurnReceiver(receiver).onFlashBurnAuction{value: bnbPayout}(token, f.requiredTokens, bnbPayout, data);

        uint256 tokBalAfter = _tokBal(address(this));
        if (tokBalAfter > f.tokBalBefore) {
            _burnTokens(tokBalAfter - f.tokBalBefore);
        }

        unchecked {
            uint256 effAfter = effectiveCirculating();
            uint256 defaultedDelta = creditBank.totalDefaultedTokensBurned() - f.defaultedBefore;
            uint256 rawDrop = f.effBefore > effAfter ? f.effBefore - effAfter : 0;
            actualBurned = rawDrop > defaultedDelta ? rawDrop - defaultedDelta : 0;
        }

        if (actualBurned < f.requiredTokens) revert InsufficientFlashBurn();
        if (address(this).balance < f.vaultBalBefore - bnbPayout) revert VaultBalanceInvariantViolation();

        unchecked {
            stats.totalFlashBurnAuctions++;
        }
        (uint32 fillLatency, uint256 floorAfter) =
            _finalizeAuctionFill(f.startBlk, bnbPayout, actualBurned, f.floorBefore, 0);

        emit FlashBurnAuctionFilled(f.id, msg.sender, receiver, actualBurned, bnbPayout, fillLatency, floorAfter);
    }

    // -------------------------------------------------------------------------
    // Internal Accounting, Oracle, Venue Detection & Execution Helpers
    // -------------------------------------------------------------------------

    function _finalizeAuctionFill(
        uint64 startBlk,
        uint256 bnbPaid,
        uint256 burned,
        uint256 floorBefore,
        uint256 pendingOutflow
    ) internal returns (uint32 fillLatency, uint256 floorAfter) {
        unchecked {
            stats.totalAuctionTokensBurned += burned;
            stats.totalAuctionBnbPaid += bnbPaid;
            fillLatency = uint32(block.number > startBlk ? block.number - startBlk : 1);
        }
        lastAuctionFillBlocks = fillLatency;

        _syncTaxWithReservedOutflow(pendingOutflow);
        (, uint256 spot,,) = _resolveVenueAndPrice(token);
        _updatePriceOracle(spot);
        floorAfter = provableFloorPrice();
        (int32 burnRew, int16 floorDelta) =
            _uiSchema.computeBurnRewardAndFloorDelta(floorBefore, floorAfter, bnbPaid, burned, emaPriceWei);
        _feedBrainAndSyncPolicy(2, burnRew, floorDelta);

        if (auctionFreeWei >= MIN_AUCTION_LOT_WEI) {
            _openBurnAuctionInternal(emaPriceWei);
        }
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
            uint256 grossExtra;
            unchecked {
                grossExtra = ((req - received) * req + received - 1) / received;
            }
            if (req + grossExtra > maxTokensIn) revert InsufficientTokenDelivery();
            _tokXferFrom(payer, address(this), grossExtra);
            received = _tokBal(address(this)) - vaultBalBefore;
            if (received < req) revert InsufficientTokenDelivery();
        }

        tokensBurnedDead = _burnTokens(received);
        if (tokensBurnedDead < req) revert InsufficientTokenDelivery();
    }

    function _syncTaxWithReservedOutflow(uint256 pendingOutflowWei) internal {
        if (tokenBound) {
            address tok = token;
            assembly {
                mstore(0x00, shl(224, 0xf3635019)) // taxProcessor()
                let okTp := staticcall(gas(), tok, 0x00, 0x04, 0x00, 0x20)
                if and(okTp, iszero(lt(returndatasize(), 0x20))) {
                    let tp := and(mload(0x00), 0xffffffffffffffffffffffffffffffffffffffff)
                    if tp {
                        mstore(0x00, shl(224, 0xe9c4a3ac)) // dispatch()
                        pop(call(gas(), tp, 0, 0x00, 0x04, 0x00, 0x00))
                    }
                }
            }
        }

        uint256 delta;
        uint256 researchFundAdded;
        uint256 gasAdded;
        uint256 auctionAdded;
        uint256 gatlingAdded;
        uint256 floorAdded;
        uint16 burnBps;
        unchecked {
            uint256 rawBal = address(this).balance;
            uint256 accounted = totalAccountedWei() + pendingOutflowWei;
            delta = pendingTaxWei + (rawBal > accounted ? rawBal - accounted : 0);
            if (delta == 0) return;

            pendingTaxWei = 0;
            stats.totalTaxSyncedWei += delta;

            researchFundAdded = (delta * RESEARCH_FUND_BPS) / 10_000;
            researchFundReserveWei += researchFundAdded;
            stats.totalResearchFundAccruedWei += researchFundAdded;

            uint256 protocolNet = delta - researchFundAdded;

            uint256 gasShare = (protocolNet * GAS_TANK_TAX_BPS) / 10_000;
            uint256 tankRoom = gasTankWei < MAX_GAS_TANK_WEI ? MAX_GAS_TANK_WEI - gasTankWei : 0;
            gasAdded = gasShare < tankRoom ? gasShare : tankRoom;
            gasTankWei += gasAdded;

            burnBps = activePolicy.burnSplitBps;
            if (burnBps < 5000) burnBps = 5000;
            if (burnBps > 7500) burnBps = 7500;
            uint256 burnShare = (protocolNet * uint256(burnBps)) / 10_000;
            auctionAdded = (burnShare * AUCTION_SHARE_OF_BURN_BPS) / 10_000;
            gatlingAdded = burnShare - auctionAdded;

            auctionFreeWei += auctionAdded;
            gatlingReserveWei += gatlingAdded;
            floorAdded = protocolNet - gasAdded - burnShare;
        }

        if (floorAdded > 0) {
            unchecked {
                stats.totalFloorForwardedWei += floorAdded;
            }
            creditBank.depositFloorReserve{value: floorAdded}();
        }

        emit TaxSynced(delta, researchFundAdded, gasAdded, auctionAdded, gatlingAdded, floorAdded, burnBps);
    }

    function _updatePriceOracle(uint256 spot) internal returns (bool stage2Confirmed) {
        if (spot == 0) return false;
        if (emaPriceWei == 0) {
            emaPriceWei = spot;
            _prevSpotPriceWei = spot;
            lastOracleBlock = uint64(block.number);
            return false;
        }
        if (block.number <= uint256(lastOracleBlock)) return false;

        OracleStepOut memory o = _uiSchema.computeOracleStep(address(this), spot, _ewmaVolQ12, _sellShockEmaQ12);
        emaPriceWei = o.nextEma;
        emaObsSpotWei = o.nextObsSpot;
        emaObsBlock = o.nextObsBlk;
        _ewmaVolQ12 = o.nextVol;
        _sellShockEmaQ12 = o.nextShock;
        stage2Confirmed = o.stage2Confirmed;
        _prevSpotPriceWei = spot;
        lastOracleBlock = uint64(block.number);
    }

    function _buildMarketTensor() internal view returns (int16[8] memory) {
        (, uint256 spot,,) = _resolveVenueAndPrice(token);
        return _uiSchema.computeMarketTensor(
            address(this), spot, _prevSpotPriceWei, _ewmaVolQ12, _sellShockEmaQ12, _initialSupply > 0 ? _initialSupply : _tokSupply()
        );
    }

    function _feedBrainAndSyncPolicy(uint8 sourceEngine, int32 rewardQ12, int16 floorDeltaBps) internal {
        int16[8] memory features = _buildMarketTensor();
        (YulActorCriticBrain.NeuralPolicy memory nextPolicy, bool evolved,) =
            brain.evolveAndInferWithFloor(features, rewardQ12, floorDeltaBps);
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

    function _openBurnAuctionInternal(uint256 refPriceOverride) internal returns (uint64 id) {
        uint256 refPrice = refPriceOverride > 0 ? refPriceOverride : emaPriceWei;
        if (refPrice == 0) (, refPrice,,) = _resolveVenueAndPrice(token);
        if (refPrice == 0) revert ZeroFloorPrice();

        (uint256 lot, uint256 startTok, uint256 minFloor, uint16 boostBps) =
            _uiSchema.computeNewAuctionParams(address(this), refPrice);
        if (startTok == 0) revert ZeroFloorPrice();
        if (lot > type(uint128).max || startTok > type(uint128).max || minFloor > type(uint128).max) {
            revert AmountOverflow();
        }

        unchecked {
            auctionFreeWei -= lot;
            id = ++_auctionSeq;
        }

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

    function _effectiveGasPrice() internal view returns (uint256 effGas) {
        effGas = SynapseMathLib.dynamicReimburseGasCap(block.basefee);
        if (tx.gasprice < effGas) effGas = tx.gasprice;
    }

    function _settleGasReimbursement(uint256 gasStart, uint256 strikeBnb, uint256 maxBudgetWei)
        internal
        returns (uint256 totalPaid)
    {
        uint256 gasUsed;
        uint256 effGas = _effectiveGasPrice();
        uint256 fromTank;
        uint256 fromTax;
        uint256 actualReimb;
        uint256 actualBounty;
        unchecked {
            gasUsed = gasStart - gasleft() + GAS_REIMBURSE_OVERHEAD;
            uint256 reimburseWei = gasUsed * effGas;

            uint256 bounty = (strikeBnb * CALLER_BOUNTY_BPS) / 10_000;
            uint256 marginBounty = (reimburseWei * 25) / 100;
            if (marginBounty > bounty) bounty = marginBounty;
            if (bounty > MAX_CALLER_BOUNTY_WEI) bounty = MAX_CALLER_BOUNTY_WEI;

            uint256 targetPay = reimburseWei + bounty;
            if (targetPay > maxBudgetWei) targetPay = maxBudgetWei;

            fromTank = targetPay < gasTankWei ? targetPay : gasTankWei;
            uint256 remaining = targetPay - fromTank;
            fromTax = remaining < gatlingReserveWei ? remaining : gatlingReserveWei;
            totalPaid = fromTank + fromTax;
            if (totalPaid == 0) return 0;

            actualReimb = totalPaid < reimburseWei ? totalPaid : reimburseWei;
            actualBounty = totalPaid - actualReimb;
        }
        if (!_payoutReimbursement(fromTank, fromTax, actualReimb, actualBounty)) return 0;
        emit GasTankReimbursed(msg.sender, gasUsed, effGas, actualReimb, actualBounty, fromTank, fromTax);
    }

    function _reimburseFromGasTankOnly(uint256 gasStart, uint256 overheadGas, uint256 maxCapWei, uint256 pctMult)
        internal
        returns (uint256 paidWei)
    {
        if (gasTankWei == 0) return 0;
        uint256 effGas = _effectiveGasPrice();
        unchecked {
            paidWei = ((gasStart - gasleft() + overheadGas) * effGas * pctMult) / 100;
            if (paidWei > maxCapWei) paidWei = maxCapWei;
            if (paidWei > gasTankWei) paidWei = gasTankWei;
        }
        if (paidWei == 0) return 0;
        return _payoutReimbursement(paidWei, 0, paidWei, 0) ? paidWei : 0;
    }

    function _payoutReimbursement(uint256 fromTank, uint256 fromTax, uint256 reimb, uint256 bounty)
        internal
        returns (bool ok)
    {
        unchecked {
            gasTankWei -= fromTank;
            gatlingReserveWei -= fromTax;
            stats.totalGasReimbursedWei += reimb;
            stats.totalCallerBountyWei += bounty;
        }
        (ok,) = payable(msg.sender).call{value: fromTank + fromTax}("");
        if (!ok) {
            unchecked {
                gasTankWei += fromTank;
                gatlingReserveWei += fromTax;
                stats.totalGasReimbursedWei -= reimb;
                stats.totalCallerBountyWei -= bounty;
            }
        }
    }

    function _burnTokens(uint256 amt) internal returns (uint256 effectiveBurned) {
        uint256 effBefore = effectiveCirculating();
        uint256 balBefore = _tokBal(address(this));

        if (BscPqcAndCas20Lib.tryBurnNoCodeCheck(token, amt)) {
            uint256 effAfter = effectiveCirculating();
            if (effBefore > effAfter) {
                unchecked {
                    effectiveBurned = effBefore - effAfter;
                }
                _recordObservedBurnTax(amt, effectiveBurned);
                return effectiveBurned;
            }
            uint256 balAfter = _tokBal(address(this));
            uint256 spent = balBefore > balAfter ? balBefore - balAfter : 0;
            if (spent >= amt) revert InsufficientTokenDelivery();
            unchecked {
                amt -= spent;
            }
        }

        uint256 effBeforeXfer = effectiveCirculating();
        _tokXfer(DEAD, amt);
        uint256 effAfterXfer = effectiveCirculating();
        effectiveBurned = effBeforeXfer > effAfterXfer ? effBeforeXfer - effAfterXfer : 0;
        _recordObservedBurnTax(amt, effectiveBurned);
    }

    function _recordObservedBurnTax(uint256 sent, uint256 burned) internal {
        if (sent == 0 || burned >= sent) return;
        uint256 taxBps;
        unchecked {
            taxBps = ((sent - burned) * 10_000 + sent - 1) / sent;
        }
        if (taxBps > 10_000) taxBps = 10_000;
        if (taxBps > uint256(observedBurnTaxBps)) {
            observedBurnTaxBps = uint16(taxBps);
            creditBank.ratchetObservedBurnTax(uint16(taxBps));
        }
    }

    function _syncAndDetectVenue() internal returns (DexVenue venue, uint256 spotPriceWei) {
        address v3Pool;
        uint24 v3Fee;
        (venue, spotPriceWei, v3Pool, v3Fee) = _resolveVenueAndPrice(token);
        if (!graduatedLatched && venue != DexVenue.FLAP_CURVE) {
            graduatedLatched = true;
            graduatedVenue = venue;
            if (venue == DexVenue.PANCAKE_V3) {
                graduatedV3Pool = v3Pool;
                graduatedV3Fee = v3Fee;
            }
        }
    }

    function _resolveVenueAndPrice(address tok)
        internal
        view
        returns (DexVenue venue, uint256 spotPriceWei, address v3Pool, uint24 v3Fee)
    {
        uint8 ven;
        (ven, spotPriceWei, v3Pool, v3Fee) =
            _uiSchema.resolveVenueAndPrice(address(this), _pancakeV2Factory, _pancakeV3Factory, _wbnb, tok);
        venue = DexVenue(ven);
    }

    function _buyAndBurnSingleRound(uint256 bnbIn, DexVenue venue)
        internal
        returns (uint256 actualSpent, uint256 got, uint256 burnedDead)
    {
        uint256 balBefore = _tokBal(address(this));
        address tok = token;
        actualSpent = bnbIn;

        if (venue == DexVenue.FLAP_CURVE) {
            address pAddr = portal;
            bool ok;
            assembly {
                let ptr := mload(0x40)
                mstore(ptr, shl(224, 0xef7ec2e7))
                mstore(add(ptr, 0x04), 0x20)
                mstore(add(ptr, 0x24), 0)
                mstore(add(ptr, 0x44), tok)
                mstore(add(ptr, 0x64), bnbIn)
                mstore(add(ptr, 0x84), 1)
                mstore(add(ptr, 0xa4), 0xa0)
                mstore(add(ptr, 0xc4), 0)
                ok := call(gas(), pAddr, bnbIn, ptr, 0xe4, 0, 0)
            }
            if (!ok) revert SlippageViolation();
        } else if (venue == DexVenue.PANCAKE_V2) {
            address rAddr = _pancakeV2Router;
            address wAddr = _wbnb;
            bool ok;
            assembly {
                let ptr := mload(0x40)
                mstore(ptr, shl(224, 0xb6f9de95))
                mstore(add(ptr, 0x04), 1)
                mstore(add(ptr, 0x24), 0x80)
                mstore(add(ptr, 0x44), address())
                mstore(add(ptr, 0x64), timestamp())
                mstore(add(ptr, 0x84), 2)
                mstore(add(ptr, 0xa4), wAddr)
                mstore(add(ptr, 0xc4), tok)
                ok := call(gas(), rAddr, bnbIn, ptr, 0xe4, 0, 0)
            }
            if (!ok) revert SlippageViolation();
        } else {
            actualSpent = _swapOnPancakeV3(tok, bnbIn);
        }

        uint256 balAfter = _tokBal(address(this));
        got = balAfter > balBefore ? balAfter - balBefore : 0;
        if (got == 0) revert SlippageViolation();

        burnedDead = _burnTokens(got);
    }

    function _swapOnPancakeV3(address tok, uint256 bnbIn) internal returns (uint256 actualSpent) {
        address wAddr = _wbnb;
        address r3Addr = _pancakeV3Router;
        uint24 fee3 = graduatedV3Fee;
        actualSpent = bnbIn;
        uint256 wbnbBefore = BscPqcAndCas20Lib.balanceOfNoCodeCheck(wAddr, address(this));
        bool depOk;
        assembly {
            mstore(0x00, shl(224, 0xd0e30db0))
            depOk := call(gas(), wAddr, bnbIn, 0x00, 0x04, 0, 0)
        }
        if (!depOk) revert TransferFailed();
        if (!BscPqcAndCas20Lib.approveNoCodeCheck(wAddr, r3Addr, bnbIn)) revert TransferFailed();
        bool swapOk;
        assembly {
            let ptr := mload(0x40)
            mstore(ptr, shl(224, 0x04e45aaf))
            mstore(add(ptr, 0x04), wAddr)
            mstore(add(ptr, 0x24), tok)
            mstore(add(ptr, 0x44), fee3)
            mstore(add(ptr, 0x64), address())
            mstore(add(ptr, 0x84), bnbIn)
            mstore(add(ptr, 0xa4), 1)
            mstore(add(ptr, 0xc4), 0)
            swapOk := call(gas(), r3Addr, 0, ptr, 0xe4, 0, 0)
        }
        if (!swapOk) revert SlippageViolation();
        BscPqcAndCas20Lib.approveNoCodeCheck(wAddr, r3Addr, 0);

        uint256 wbnbAfter = BscPqcAndCas20Lib.balanceOfNoCodeCheck(wAddr, address(this));
        if (wbnbAfter > wbnbBefore) {
            uint256 residual;
            unchecked {
                residual = wbnbAfter - wbnbBefore;
            }
            uint256 ptBefore = pendingTaxWei;
            bool wdOk;
            assembly {
                let ptr := mload(0x40)
                mstore(ptr, shl(224, 0x2e1a7d4d)) // withdraw(uint256)
                mstore(add(ptr, 0x04), residual)
                wdOk := call(gas(), wAddr, 0, ptr, 0x24, 0, 0)
            }
            if (wdOk && pendingTaxWei > ptBefore) {
                unchecked {
                    uint256 returnedWei = pendingTaxWei - ptBefore;
                    pendingTaxWei = ptBefore;
                    gatlingReserveWei += returnedWei;
                    actualSpent = bnbIn > returnedWei ? bnbIn - returnedWei : 0;
                }
            }
        }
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
}
