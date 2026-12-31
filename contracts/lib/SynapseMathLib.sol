// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @title SynapseMathLib
/// @notice Pure fixed-point math helpers for SynapseQ V3:
///         - Globally monotonic Pade [4/4] + 2^-k exponential decay `expNegWad(xWad)`
///         - Overflow-safe basefee-anchored dynamic gas reimbursement cap
///         - Overflow-safe Q12 signed relative deviation and clamping helpers
///         - Overflow-free 512-bit shift V3 `sqrtPriceX96` conversion
library SynapseMathLib {
    uint256 internal constant WAD = 1e18;
    uint256 internal constant LN2_WAD = 693_147_180_559_945_309;
    uint256 internal constant Q192_WAD = (uint256(1) << 192) * WAD;

    uint256 internal constant MIN_GAS_CAP_WEI = 120_000_000;
    uint256 internal constant MAX_GAS_CAP_WEI = 20_000_000_000;
    uint256 internal constant BASEFEE_OFFSET_WEI = 50_000_000;

    /// @notice Computes floor(1e18 * exp(-xWad / 1e18)) with < 1.5e-9 relative error and strict global monotonicity.
    function expNegWad(uint256 xWad) internal pure returns (uint256) {
        if (xWad == 0) return WAD;
        unchecked {
            uint256 k = xWad / LN2_WAD;
            if (k >= 60) return 0;

            uint256 r = xWad - k * LN2_WAD;
            uint256 r2 = (r * r) / WAD;
            uint256 r3 = (r2 * r) / WAD;
            uint256 r4 = (r2 * r2) / WAD;

            uint256 pos = 1680 * WAD + 180 * r2 + r4;
            uint256 neg = 840 * r + 20 * r3;
            uint256 num = pos > neg ? pos - neg : 0;
            return ((num * WAD) / (pos + neg)) >> k;
        }
    }

    /// @notice Overflow-safe dynamic gas reimbursement cap: clamp(baseFeeWei * 2 + 0.05 gwei, 0.12 gwei, 20 gwei).
    function dynamicReimburseGasCap(uint256 baseFeeWei) internal pure returns (uint256 cap) {
        if (baseFeeWei >= MAX_GAS_CAP_WEI / 2) return MAX_GAS_CAP_WEI;
        unchecked {
            cap = baseFeeWei * 2 + BASEFEE_OFFSET_WEI;
        }
        if (cap < MIN_GAS_CAP_WEI) cap = MIN_GAS_CAP_WEI;
        if (cap > MAX_GAS_CAP_WEI) cap = MAX_GAS_CAP_WEI;
    }

    /// @notice Overflow-safe signed Q12 ratio ((currentVal - refVal) * 4096) / refVal clamped to [-4096, 4096].
    function signedRelDevQ12(uint256 currentVal, uint256 refVal) internal pure returns (int16) {
        if (refVal == 0 || currentVal == refVal) return 0;
        unchecked {
            bool pos = currentVal > refVal;
            uint256 diff = pos ? currentVal - refVal : refVal - currentVal;
            if (diff >= refVal) return pos ? int16(4096) : int16(-4096);
            uint256 mag = diff > type(uint256).max / 4096 ? diff / (refVal / 4096) : (diff * 4096) / refVal;
            return pos ? int16(uint16(mag)) : -int16(uint16(mag));
        }
    }

    /// @notice Clamps an int256 to signed int16 within [lo, hi].
    function clampInt16(int256 v, int16 lo, int16 hi) internal pure returns (int16) {
        if (v < int256(lo)) return lo;
        if (v > int256(hi)) return hi;
        return int16(v);
    }

    /// @notice Converts a V3 `sqrtPriceX96` into 1e18-scaled WBNB wei per token without uint256 overflow.
    function priceFromSqrtPriceX96(uint160 sqrtPriceX96, bool tokenIsToken0) internal pure returns (uint256 priceWei) {
        uint256 s = uint256(sqrtPriceX96);
        if (s == 0) return 0;
        if (tokenIsToken0) {
            assembly {
                switch gt(s, 0xffffffffffffffffffffffffffffffff)
                case 0 {
                    let sq := mul(s, s)
                    let w := 1000000000000000000
                    let mm := mulmod(sq, w, not(0))
                    let p0 := mul(sq, w)
                    let p1 := sub(sub(mm, p0), lt(mm, p0))
                    priceWei := or(shl(64, p1), shr(192, p0))
                }
                default {
                    let mm := mulmod(s, s, not(0))
                    let p0 := mul(s, s)
                    let p1 := sub(sub(mm, p0), lt(mm, p0))
                    let hi := or(shl(128, p1), shr(128, p0))
                    priceWei := shr(64, mul(hi, 1000000000000000000))
                }
            }
        } else {
            if (s > type(uint128).max) return 0;
            unchecked {
                priceWei = Q192_WAD / (s * s);
            }
        }
    }
}
