// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {BscPqcAndCas20Lib} from "./lib/BscPqcAndCas20Lib.sol";
import {DualPQHookeVerifier} from "./DualPQHookeVerifier.sol";

interface IVaultCreditCompanion {
    function gasTankRoom() external view returns (uint256);

    function depositGasTank() external payable;

    function onCreditBankEvent(uint8 sourceEngine, int32 rewardQ12, int16 floorDeltaBps)
        external
        returns (bool autoOpened);
}

/// @title SynapseFloorCreditBank
/// @notice Immutable, zero-owner Chamber 3 floor reserve central bank with burn-tax-adjusted LTV,
///         zero-liquidation BNB loans, monotonic floor enforcement, and user-level ML-DSA-65 PQ Vault Locks.
contract SynapseFloorCreditBank {
    address public constant owner = address(0);
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    address internal constant DEFAULT_BSC_PORTAL = 0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0;

    uint16 public constant MAX_LTV_BPS = 9500; // 95% LTV ceiling (tightened when burn tax > 0)
    uint16 public constant LOAN_ORIG_FEE_BPS = 50; // 0.5% one-time origination fee
    uint16 public constant ORIG_FEE_TO_GAS_BPS = 2000; // 20% of fee -> Vault Chamber 4 gas tank
    uint16 public constant DEFAULT_CALLER_SURPLUS_BPS = 1000; // 10% of proven surplus to default caller
    uint16 public constant MIN_RESERVE_RATIO_BPS = 500; // floorReserveBNB >= 5% of totalFloorBacking()

    uint256 public constant MIN_LOAN_DURATION = 1 days;
    uint256 public constant MAX_LOAN_DURATION = 365 days;
    uint256 public constant MIN_CIRCULATING_GUARD = 1e18;
    uint256 public constant MAX_DEFAULT_BOUNTY_WEI = 0.01 ether;
    uint256 public constant MIN_DEBT_PRINCIPAL_WEI = 0.001 ether;
    uint256 public constant MIN_BRAIN_SIGNAL_PRINCIPAL_WEI = 0.005 ether;

    bytes4 private constant SEL_GET_TOKEN_V8 = bytes4(keccak256("getTokenV8(address)"));
    bytes4 private constant SEL_GET_TOKEN_V5 = bytes4(keccak256("getTokenV5(address)"));

    DualPQHookeVerifier public immutable pqVerifier;
    address public immutable portal;
    address public immutable bootstrapper;

    address public vault;
    address public token;
    bool public bound;

    uint256 public floorReserveBNB;
    uint256 public totalActiveDebtBNB;
    uint256 public totalLockedCollateral;
    uint256 public loanCount;
    uint16 public observedBurnTaxBps;

    uint256 public totalDefaultedTokensBurned;
    uint256 public totalOriginationFeesFloor;
    uint256 public totalOriginationFeesGasTank;

    struct Loan {
        address borrower;
        uint128 collateralTokens;
        uint128 debtBNB;
        uint64 openedAt;
        uint64 maturity;
        bool active;
        bytes32 pqUnlockPubKeyHash;
    }

    mapping(uint256 => Loan) public loans;

    uint256 private _reentrancyLock = 1;

    event VaultAndTokenBound(address indexed vault, address indexed token, uint16 preloadedBurnTaxBps);
    event FloorReserveDeposited(address indexed sender, uint256 amountWei, uint256 newFloorReserveWei, uint256 newFloorPriceWei);
    event ObservedBurnTaxRatcheted(uint16 newBurnTaxBps);
    event LoanOpened(
        uint256 indexed loanId,
        address indexed borrower,
        uint128 collateralTokens,
        uint128 debtBNB,
        uint256 netBnbSent,
        uint256 origFeeFloor,
        uint256 origFeeGasTank,
        uint64 maturity,
        bytes32 pqUnlockPubKeyHash,
        uint256 newFloorPriceWei
    );
    event LoanRepaid(uint256 indexed loanId, address indexed borrower, uint128 debtBNB, uint128 collateralReturned);
    event LoanRepaidPQ(
        uint256 indexed loanId,
        address indexed borrower,
        address indexed recipient,
        uint128 debtBNB,
        uint128 collateralReturned,
        bool usedNativeHooke71
    );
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

    error ZeroAddress();
    error InvalidVerifierContract();
    error OnlyBootstrapper();
    error OnlyVault();
    error AlreadyBound();
    error NotBound();
    error InvalidVaultContract();
    error InvalidToken();
    error Reentrancy();
    error ZeroCollateral();
    error AmountOverflow();
    error InvalidDuration();
    error InvalidBorrowLtv();
    error ZeroFloorPrice();
    error LoanBelowMinimum();
    error SupplyFloorGuard();
    error ExcessiveBurnTax();
    error InsufficientFloorLiquidity();
    error FloorMonotonicityViolation();
    error ReserveRatioViolation();
    error LoanNotActive();
    error NotBorrower();
    error LoanExpired();
    error LoanNotExpired();
    error ZeroDebtVaultCannotDefault();
    error ExactRepayRequired();
    error PostQuantumLockActive();
    error PostQuantumLockNotActive();
    error ExpiredDeadline();
    error PubKeyHashMismatch();
    error InvalidPQSignature();
    error InsufficientTokenDelivery();
    error TransferFailed();

    modifier nonReentrant() {
        if (_reentrancyLock != 1) revert Reentrancy();
        _reentrancyLock = 2;
        _;
        _reentrancyLock = 1;
    }

    modifier onlyBound() {
        if (!bound) revert NotBound();
        _;
    }

    constructor(address pqVerifier_, address portal_, address bootstrapper_) {
        if (pqVerifier_ == address(0) || bootstrapper_ == address(0)) revert ZeroAddress();
        if (pqVerifier_.code.length == 0) revert InvalidVerifierContract();

        pqVerifier = DualPQHookeVerifier(pqVerifier_);
        portal = portal_ == address(0) ? DEFAULT_BSC_PORTAL : portal_;
        bootstrapper = bootstrapper_;
    }

    /// @notice One-time irreversible binding of the companion vault and token, preloading Portal V8 sellTaxRate.
    function bindVaultAndToken(address vault_, address token_) external {
        if (msg.sender != bootstrapper) revert OnlyBootstrapper();
        if (bound) revert AlreadyBound();
        if (vault_ == address(0) || vault_.code.length == 0) revert InvalidVaultContract();
        if (!BscPqcAndCas20Lib.verifyTokenOperational(token_)) revert InvalidToken();

        vault = vault_;
        token = token_;
        bound = true;

        (bool pOk, uint16 pSellTax) = _readPortalSellTax(token_);
        if (pOk && pSellTax > 0) {
            observedBurnTaxBps = pSellTax > 10_000 ? 10_000 : pSellTax;
        }

        emit VaultAndTokenBound(vault_, token_, observedBurnTaxBps);
    }

    receive() external payable {
        _depositFloorReserve(msg.value);
    }

    /// @notice Adds native BNB directly to the monotonic floor reserve (callable by vault or external donors).
    function depositFloorReserve() external payable {
        _depositFloorReserve(msg.value);
    }

    /// @notice Vault-only monotonic upward ratchet for empirically observed burn tax.
    function ratchetObservedBurnTax(uint16 taxBps) external {
        if (msg.sender != vault) revert OnlyVault();
        if (taxBps > 10_000) taxBps = 10_000;
        if (taxBps > observedBurnTaxBps) {
            observedBurnTaxBps = taxBps;
            emit ObservedBurnTaxRatcheted(taxBps);
        }
    }

    // -------------------------------------------------------------------------
    // Core Views & Solvency Invariants
    // -------------------------------------------------------------------------

    function nextLoanId() external view returns (uint256) {
        return loanCount + 1;
    }

    function effectiveCirculating() public view returns (uint256) {
        if (!bound) return 0;
        uint256 ts = BscPqcAndCas20Lib.totalSupplyNoCodeCheck(token);
        uint256 burned =
            BscPqcAndCas20Lib.balanceOfNoCodeCheck(token, DEAD) + BscPqcAndCas20Lib.balanceOfNoCodeCheck(token, address(0));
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

    function floorSnapshot() external view returns (uint256 floorReserve, uint256 activeDebt, uint256 floorPrice) {
        floorReserve = floorReserveBNB;
        activeDebt = totalActiveDebtBNB;
        floorPrice = provableFloorPrice();
    }

    /// @notice Effective borrow LTV ceiling dynamically tightened when token imposes burn or transfer-to-DEAD tax.
    function effectiveLtvBps() public view returns (uint16) {
        if (observedBurnTaxBps >= 9000) return 0;
        uint256 safeCap = 10_000 - uint256(observedBurnTaxBps) - 500;
        return safeCap < MAX_LTV_BPS ? uint16(safeCap) : MAX_LTV_BPS;
    }

    function solvencyInvariantCheck() external view returns (bool ok, uint256 rawBalance, uint256 accounted) {
        rawBalance = address(this).balance;
        accounted = floorReserveBNB;
        ok = rawBalance >= accounted;
    }

    /// @notice Domain-separated ML-DSA-65 unlock digest bound to chain, bank, loan, borrower, pubkey hash, recipient, and deadline.
    function computeUserPQUnlockDigest(uint256 loanId, address recipient, uint64 deadline)
        public
        view
        returns (bytes32)
    {
        Loan storage l = loans[loanId];
        return keccak256(
            abi.encode(
                "SYNAPSE_PQ3_USER_UNLOCK",
                block.chainid,
                address(this),
                loanId,
                l.borrower,
                l.pqUnlockPubKeyHash,
                recipient,
                deadline
            )
        );
    }

    // -------------------------------------------------------------------------
    // Borrowing, Post-Quantum Vault Lock, Repayment & Permissionless Default
    // -------------------------------------------------------------------------

    /// @notice Opens either a zero-debt PQ Vault Lock (`borrowLtvBps == 0 && pqUnlockPubKeyHash != 0`),
    ///         a standard zero-liquidation BNB loan (`pqUnlockPubKeyHash == 0`), or a PQ-locked BNB loan.
    function borrowBNB(
        uint256 collateralAmount,
        uint64 durationSeconds,
        uint16 borrowLtvBps,
        bytes32 pqUnlockPubKeyHash
    ) external nonReentrant onlyBound returns (uint256 loanId, uint256 netBnbSent) {
        if (collateralAmount == 0) revert ZeroCollateral();

        // Pull collateral and measure exact net received (fee-on-transfer safe)
        uint256 balBefore = BscPqcAndCas20Lib.balanceOfNoCodeCheck(token, address(this));
        if (!BscPqcAndCas20Lib.transferFromNoCodeCheck(token, msg.sender, address(this), collateralAmount)) {
            revert TransferFailed();
        }
        uint256 actualCollateral = BscPqcAndCas20Lib.balanceOfNoCodeCheck(token, address(this)) - balBefore;
        if (actualCollateral == 0) revert ZeroCollateral();
        if (actualCollateral > type(uint128).max) revert AmountOverflow();

        uint256 effCirc = effectiveCirculating();
        if (effCirc <= MIN_CIRCULATING_GUARD || totalLockedCollateral + actualCollateral + MIN_CIRCULATING_GUARD > effCirc) {
            revert SupplyFloorGuard();
        }

        // Mode A: Zero-debt Post-Quantum Vault Lock (zero fee, immune to defaultAndBurn, ML-DSA-65 required to unlock)
        if (borrowLtvBps == 0) {
            if (pqUnlockPubKeyHash == bytes32(0)) revert InvalidBorrowLtv();
            totalLockedCollateral += actualCollateral;
            loanId = ++loanCount;
            loans[loanId] = Loan({
                borrower: msg.sender,
                collateralTokens: uint128(actualCollateral),
                debtBNB: 0,
                openedAt: uint64(block.timestamp),
                maturity: type(uint64).max,
                active: true,
                pqUnlockPubKeyHash: pqUnlockPubKeyHash
            });

            emit LoanOpened(
                loanId,
                msg.sender,
                uint128(actualCollateral),
                0,
                0,
                0,
                0,
                type(uint64).max,
                pqUnlockPubKeyHash,
                provableFloorPrice()
            );
            return (loanId, 0);
        }

        // Mode B & C: Debt-bearing loan (standard or PQ-locked)
        if (durationSeconds < MIN_LOAN_DURATION || durationSeconds > MAX_LOAN_DURATION) revert InvalidDuration();
        return _openDebtLoan(actualCollateral, durationSeconds, borrowLtvBps, pqUnlockPubKeyHash);
    }

    struct DebtLoanCtx {
        uint256 floorBefore;
        uint256 grossPrincipal;
        uint256 gasFeeAdded;
        uint256 floorFeeKept;
        uint256 floorAfter;
        uint64 maturity;
    }

    function _openDebtLoan(
        uint256 actualCollateral,
        uint64 durationSeconds,
        uint16 borrowLtvBps,
        bytes32 pqUnlockPubKeyHash
    ) internal returns (uint256 loanId, uint256 netBnbSent) {
        DebtLoanCtx memory c;
        {
            uint16 maxLtv = effectiveLtvBps();
            if (maxLtv == 0) revert ExcessiveBurnTax();
            if (borrowLtvBps > maxLtv) revert InvalidBorrowLtv();

            c.floorBefore = provableFloorPrice();
            if (c.floorBefore == 0) revert ZeroFloorPrice();

            c.grossPrincipal = (actualCollateral * c.floorBefore * uint256(borrowLtvBps)) / (10_000 * 1e18);
            if (c.grossPrincipal < MIN_DEBT_PRINCIPAL_WEI) revert LoanBelowMinimum();
            if (c.grossPrincipal > type(uint128).max) revert AmountOverflow();
        }

        {
            uint256 origFee = (c.grossPrincipal * LOAN_ORIG_FEE_BPS) / 10_000;
            netBnbSent = c.grossPrincipal - origFee;

            uint256 tankRoom = IVaultCreditCompanion(vault).gasTankRoom();
            uint256 gasFeeRaw = (origFee * ORIG_FEE_TO_GAS_BPS) / 10_000;
            c.gasFeeAdded = gasFeeRaw < tankRoom ? gasFeeRaw : tankRoom;
            c.floorFeeKept = origFee - c.gasFeeAdded;

            uint256 totalFloorOutflow = netBnbSent + c.gasFeeAdded;
            if (totalFloorOutflow > floorReserveBNB) revert InsufficientFloorLiquidity();

            floorReserveBNB -= totalFloorOutflow;
            totalActiveDebtBNB += c.grossPrincipal;
            totalLockedCollateral += actualCollateral;
            totalOriginationFeesFloor += c.floorFeeKept;
            totalOriginationFeesGasTank += c.gasFeeAdded;

            if (floorReserveBNB * 10_000 < totalFloorBacking() * MIN_RESERVE_RATIO_BPS) {
                revert InsufficientFloorLiquidity();
            }
        }

        loanId = ++loanCount;
        c.maturity = uint64(block.timestamp + durationSeconds);
        loans[loanId] = Loan({
            borrower: msg.sender,
            collateralTokens: uint128(actualCollateral),
            debtBNB: uint128(c.grossPrincipal),
            openedAt: uint64(block.timestamp),
            maturity: c.maturity,
            active: true,
            pqUnlockPubKeyHash: pqUnlockPubKeyHash
        });

        c.floorAfter = provableFloorPrice();

        if (c.gasFeeAdded > 0) {
            IVaultCreditCompanion(vault).depositGasTank{value: c.gasFeeAdded}();
        }
        if (c.grossPrincipal >= MIN_BRAIN_SIGNAL_PRINCIPAL_WEI) {
            try IVaultCreditCompanion(vault).onCreditBankEvent(
                3, c.floorAfter > c.floorBefore ? int32(512) : int32(128), _computeFloorDeltaBps(c.floorBefore, c.floorAfter)
            ) {} catch {}
        }

        _sendBnb(msg.sender, netBnbSent);

        emit LoanOpened(
            loanId,
            msg.sender,
            uint128(actualCollateral),
            uint128(c.grossPrincipal),
            netBnbSent,
            c.floorFeeKept,
            c.gasFeeAdded,
            c.maturity,
            pqUnlockPubKeyHash,
            c.floorAfter
        );
    }

    /// @notice Standard ECDSA repayment for loans without a Post-Quantum lock.
    function repayBNB(uint256 loanId) external payable nonReentrant onlyBound {
        Loan storage l = loans[loanId];
        if (!l.active) revert LoanNotActive();
        if (l.pqUnlockPubKeyHash != bytes32(0)) revert PostQuantumLockActive();
        if (msg.sender != l.borrower) revert NotBorrower();
        if (block.timestamp > l.maturity) revert LoanExpired();
        if (msg.value != uint256(l.debtBNB)) revert ExactRepayRequired();

        uint128 debt = l.debtBNB;
        uint128 col = l.collateralTokens;
        l.active = false;

        totalActiveDebtBNB -= uint256(debt);
        totalLockedCollateral -= uint256(col);
        floorReserveBNB += uint256(debt);

        if (!BscPqcAndCas20Lib.transferNoCodeCheck(token, msg.sender, uint256(col))) revert TransferFailed();
        emit LoanRepaid(loanId, msg.sender, debt, col);
    }

    /// @notice Unlocks a PQ-locked loan or zero-debt PQ Vault Lock via verified ML-DSA-65 signature.
    /// @dev Callable by any relayer or recovery wallet holding the valid ML-DSA-65 signature for `recipient`.
    function repayBNBPQ(
        uint256 loanId,
        address recipient,
        uint64 deadline,
        bytes calldata mlPubKey,
        bytes calldata mlSig
    ) external payable nonReentrant onlyBound {
        if (recipient == address(0)) revert ZeroAddress();
        if (block.timestamp > deadline) revert ExpiredDeadline();

        Loan storage l = loans[loanId];
        if (!l.active) revert LoanNotActive();
        if (l.pqUnlockPubKeyHash == bytes32(0)) revert PostQuantumLockNotActive();
        if (l.debtBNB > 0 && block.timestamp > l.maturity) revert LoanExpired();
        if (msg.value != uint256(l.debtBNB)) revert ExactRepayRequired();
        if (keccak256(mlPubKey) != l.pqUnlockPubKeyHash) revert PubKeyHashMismatch();

        bytes32 digest = computeUserPQUnlockDigest(loanId, recipient, deadline);
        (bool ok, bool usedNative) = pqVerifier.verifyExternalMLDSA(digest, mlPubKey, mlSig);
        if (!ok) revert InvalidPQSignature();

        address borrower = l.borrower;
        uint128 debt = l.debtBNB;
        uint128 col = l.collateralTokens;
        l.active = false;

        if (debt > 0) {
            totalActiveDebtBNB -= uint256(debt);
            floorReserveBNB += uint256(debt);
        }
        totalLockedCollateral -= uint256(col);

        if (!BscPqcAndCas20Lib.transferNoCodeCheck(token, recipient, uint256(col))) revert TransferFailed();
        emit LoanRepaidPQ(loanId, borrower, recipient, debt, col, usedNative);
    }

    /// @notice Permissionless default settlement for expired debt-bearing loans, burning collateral
    ///         and enforcing strict monotonic floor price and >= 5% cash reserve ratio invariants.
    function defaultAndBurn(uint256 loanId)
        external
        nonReentrant
        onlyBound
        returns (uint256 burnedDead, uint256 callerBountyWei, uint256 floorAfter)
    {
        Loan storage l = loans[loanId];
        if (!l.active) revert LoanNotActive();
        if (l.debtBNB == 0) revert ZeroDebtVaultCannotDefault();
        if (block.timestamp <= l.maturity) revert LoanNotExpired();

        uint128 debt = l.debtBNB;
        uint128 col = l.collateralTokens;
        uint256 floorBefore = provableFloorPrice();

        l.active = false;
        totalActiveDebtBNB -= uint256(debt);
        totalLockedCollateral -= uint256(col);

        burnedDead = _burnTokens(uint256(col));
        totalDefaultedTokensBurned += burnedDead;

        uint256 impliedVal = (burnedDead * floorBefore) / 1e18;
        if (impliedVal > uint256(debt)) {
            uint256 surplus = impliedVal - uint256(debt);
            callerBountyWei = (surplus * DEFAULT_CALLER_SURPLUS_BPS) / 10_000;
            if (callerBountyWei > MAX_DEFAULT_BOUNTY_WEI) callerBountyWei = MAX_DEFAULT_BOUNTY_WEI;
            if (callerBountyWei > floorReserveBNB) callerBountyWei = floorReserveBNB;

            uint256 effAfter = effectiveCirculating();
            if (effAfter > 0 && callerBountyWei > 0) {
                uint256 candReserve = floorReserveBNB - callerBountyWei;
                uint256 candBacking = candReserve + totalActiveDebtBNB;
                uint256 candFloor = (candBacking * 1e18) / effAfter;
                if (candFloor < floorBefore || candReserve * 10_000 < candBacking * MIN_RESERVE_RATIO_BPS) {
                    callerBountyWei = 0;
                }
            }
        }

        if (callerBountyWei > 0) {
            floorReserveBNB -= callerBountyWei;
        }

        floorAfter = provableFloorPrice();
        if (floorAfter < floorBefore) revert FloorMonotonicityViolation();
        if (floorReserveBNB * 10_000 < totalFloorBacking() * MIN_RESERVE_RATIO_BPS) revert ReserveRatioViolation();

        bool autoOpened = false;
        try IVaultCreditCompanion(vault).onCreditBankEvent(
            4, floorAfter > floorBefore ? int32(1536) : int32(256), _computeFloorDeltaBps(floorBefore, floorAfter)
        ) returns (bool opened) {
            autoOpened = opened;
        } catch {}

        if (callerBountyWei > 0) _sendBnb(msg.sender, callerBountyWei);

        emit LoanDefaultedAndBurned(
            loanId, msg.sender, burnedDead, debt, callerBountyWei, floorBefore, floorAfter, autoOpened
        );
    }

    // -------------------------------------------------------------------------
    // Internal Helpers
    // -------------------------------------------------------------------------

    function _depositFloorReserve(uint256 amountWei) internal {
        if (amountWei == 0) return;
        floorReserveBNB += amountWei;
        emit FloorReserveDeposited(msg.sender, amountWei, floorReserveBNB, provableFloorPrice());
    }

    function _burnTokens(uint256 amt) internal returns (uint256 effectiveBurned) {
        uint256 effBefore = effectiveCirculating();
        uint256 balBefore = BscPqcAndCas20Lib.balanceOfNoCodeCheck(token, address(this));

        if (BscPqcAndCas20Lib.tryBurnNoCodeCheck(token, amt)) {
            uint256 effAfter = effectiveCirculating();
            if (effBefore > effAfter) {
                effectiveBurned = effBefore - effAfter;
                _recordObservedBurnTax(amt, effectiveBurned);
                return effectiveBurned;
            }
            uint256 balAfter = BscPqcAndCas20Lib.balanceOfNoCodeCheck(token, address(this));
            uint256 spent = balBefore > balAfter ? balBefore - balAfter : 0;
            if (spent >= amt) revert InsufficientTokenDelivery();
            amt -= spent;
        }

        uint256 effBeforeXfer = effectiveCirculating();
        if (!BscPqcAndCas20Lib.transferNoCodeCheck(token, DEAD, amt)) revert TransferFailed();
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
            emit ObservedBurnTaxRatcheted(uint16(taxBps));
        }
    }

    function _readPortalSellTax(address tok) internal view returns (bool ok, uint16 sellTaxBps) {
        bytes memory ret;
        (ok, ret) = portal.staticcall(abi.encodeWithSelector(SEL_GET_TOKEN_V8, tok));
        if (!ok || ret.length < 128) {
            (ok, ret) = portal.staticcall(abi.encodeWithSelector(SEL_GET_TOKEN_V5, tok));
        }
        if (ok && ret.length >= 480) {
            assembly {
                sellTaxBps := and(mload(add(ret, 0x1c0)), 0xffff)
            }
            return (true, sellTaxBps);
        }
        return (ok && ret.length >= 128, 0);
    }

    function _computeFloorDeltaBps(uint256 floorBefore, uint256 floorAfter) internal pure returns (int16) {
        if (floorBefore == 0 || floorAfter == floorBefore) return 0;
        if (floorAfter > floorBefore) {
            uint256 diff = floorAfter - floorBefore;
            uint256 bps = diff > type(uint256).max / 10_000 ? 32_767 : (diff * 10_000) / floorBefore;
            return bps > 32_767 ? int16(32_767) : int16(uint16(bps));
        } else {
            uint256 diff = floorBefore - floorAfter;
            uint256 bps = diff > type(uint256).max / 10_000 ? 32_767 : (diff * 10_000) / floorBefore;
            return bps > 32_767 ? int16(-32_767) : -int16(uint16(bps));
        }
    }

    function _sendBnb(address to, uint256 amt) internal {
        (bool ok,) = payable(to).call{value: amt}("");
        if (!ok) revert TransferFailed();
    }
}
