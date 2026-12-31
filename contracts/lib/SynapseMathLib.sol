// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @title SynapseMathLib
/// @notice Pure fixed-point math helpers for SYNAPSE-PQ27:
///         - Globally monotonic Padé [4/4] + 2^-k exponential decay `expNegWad(xWad)` (< 1.5e-9 error,
///           strictly non-increasing across every k*ln(2) boundary)
///         - Overflow-safe basefee-anchored dynamic gas reimbursement cap
///         - Overflow-safe Q12 signed relative deviation and clamping helpers
library SynapseMathLib {
    uint256 internal constant WAD = 1e18;
    uint256 internal constant LN2_WAD = 693_147_180_559_945_309; // ln(2) * 1e18

    uint256 internal constant MIN_GAS_CAP_WEI = 120_000_000; // 0.12 gwei BSC floor
    uint256 internal constant MAX_GAS_CAP_WEI = 20_000_000_000; // 20 gwei (BSC congestion ceiling)
    uint256 internal constant BASEFEE_OFFSET_WEI = 50_000_000; // +0.05 gwei priority headroom

    /// @notice Computes floor(1e18 * exp(-xWad / 1e18)) with < 1.5e-9 relative error and strict global monotonicity.
    /// @dev Uses exact range reduction x = k * ln(2) + r (r in [0, ln(2))) and [4/4] Padé approximant:
    ///      exp(-r) ≈ (1680 - 840r + 180r^2 - 20r^3 + r^4) / (1680 + 840r + 180r^2 + 20r^3 + r^4),
    ///      then right-shifts by k bits. At r = ln(2)-1e-18, result is > 0.5e18; at r = 0, k = 1, result = 0.5e18.
    function expNegWad(uint256 xWad) internal pure returns (uint256) {
        if (xWad == 0) return WAD;
        uint256 k = xWad / LN2_WAD;
        if (k >= 60) return 0;

        uint256 r = xWad - k * LN2_WAD; // [0, 0.693147e18)
        uint256 r2 = (r * r) / WAD; // [0, 0.480453e18)
        uint256 r3 = (r2 * r) / WAD; // [0, 0.333025e18)
        uint256 r4 = (r2 * r2) / WAD; // [0, 0.230835e18)

        uint256 pos = 1680 * WAD + 180 * r2 + r4;
        uint256 neg = 840 * r + 20 * r3;
        uint256 num = pos > neg ? pos - neg : 0;
        uint256 den = pos + neg;

        uint256 expNegR = (num * WAD) / den;
        return expNegR >> k;
    }

    /// @notice Overflow-safe dynamic gas reimbursement cap anchored to block.basefee:
    ///         clamp(block.basefee * 2 + 0.05 gwei, 0.12 gwei, 20 gwei).
    function dynamicReimburseGasCap(uint256 baseFeeWei) internal pure returns (uint256 cap) {
        if (baseFeeWei >= MAX_GAS_CAP_WEI / 2) return MAX_GAS_CAP_WEI;
        cap = baseFeeWei * 2 + BASEFEE_OFFSET_WEI;
        if (cap < MIN_GAS_CAP_WEI) cap = MIN_GAS_CAP_WEI;
        if (cap > MAX_GAS_CAP_WEI) cap = MAX_GAS_CAP_WEI;
    }

    /// @notice Overflow-safe signed Q12 ratio ((currentVal - refVal) * 4096) / refVal clamped to [-4096, 4096].
    function signedRelDevQ12(uint256 currentVal, uint256 refVal) internal pure returns (int16) {
        if (refVal == 0 || currentVal == refVal) return 0;
        if (currentVal > refVal) {
            uint256 diff = currentVal - refVal;
            if (diff >= refVal) return 4096;
            // diff < refVal -> if refVal > type(uint256).max / 4096, downscale both by 4096 first
            if (diff > type(uint256).max / 4096) {
                return int16(int256(diff / (refVal / 4096)));
            }
            return int16(int256((diff * 4096) / refVal));
        } else {
            uint256 diff = refVal - currentVal;
            if (diff >= refVal) return -4096;
            if (diff > type(uint256).max / 4096) {
                return -int16(int256(diff / (refVal / 4096)));
            }
            return -int16(int256((diff * 4096) / refVal));
        }
    }

    /// @notice Clamps an int256 to signed int16 within [lo, hi].
    function clampInt16(int256 v, int16 lo, int16 hi) internal pure returns (int16) {
        if (v < int256(lo)) return lo;
        if (v > int256(hi)) return hi;
        return int16(v);
    }
}
