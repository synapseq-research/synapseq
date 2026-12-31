// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @title BscPqcAndCas20Lib
/// @notice Return-bomb-proof, zero-panic, zero-extcodesize-assumption ERC-20 + BEP-702 CAS20 (`0xca52...`) helper.
/// @dev Safety guarantees:
///      - Uses Yul fixed 32-byte return buffers (immune to EIP-150 63/64 return-data bomb OOG).
///      - Zero Solidity `abi.decode(ret, (bool))` panic on non-canonical booleans.
///      - Supports zero-bytecode initialized BEP-702 CAS20 tokens even on empty-return calls, while rejecting dead EOAs.
library BscPqcAndCas20Lib {
    address internal constant CAS20_FACTORY = 0xCA5f000000000000000000000000000000000000;

    bytes4 internal constant SEL_BALANCE_OF = 0x70a08231; // balanceOf(address)
    bytes4 internal constant SEL_DECIMALS = 0x313ce567; // decimals()
    bytes4 internal constant SEL_TOTAL_SUPPLY = 0x18160ddd; // totalSupply()
    bytes4 internal constant SEL_TRANSFER = 0xa9059cbb; // transfer(address,uint256)
    bytes4 internal constant SEL_TRANSFER_FROM = 0x23b872dd; // transferFrom(address,address,uint256)
    bytes4 internal constant SEL_APPROVE = 0x095ea7b3; // approve(address,uint256)
    bytes4 internal constant SEL_BURN = 0x42966c68; // burn(uint256)
    bytes4 internal constant SEL_IS_CAS20_INIT = 0xdd90c132; // isCAS20Initialized(address)

    error TokenCallFailed();

    function isCAS20Initialized(address token) internal view returns (bool okInit) {
        address fac = CAS20_FACTORY;
        assembly {
            let ptr := mload(0x40)
            mstore(ptr, 0xdd90c13200000000000000000000000000000000000000000000000000000000)
            mstore(add(ptr, 0x04), token)
            mstore(0x00, 0)
            let ok := staticcall(gas(), fac, ptr, 0x24, 0x00, 0x20)
            okInit := and(and(ok, eq(returndatasize(), 0x20)), eq(mload(0x00), 1))
        }
    }

    function verifyTokenOperational(address token) internal view returns (bool) {
        if (token == address(0)) return false;
        if (isCAS20Initialized(token)) return true;
        uint256 ts;
        bool ok;
        assembly {
            mstore(0x00, 0x18160ddd00000000000000000000000000000000000000000000000000000000)
            ok := staticcall(gas(), token, 0x00, 0x04, 0x00, 0x20)
            if and(ok, iszero(lt(returndatasize(), 0x20))) { ts := mload(0x00) }
        }
        return ok && ts > 0;
    }

    function balanceOfNoCodeCheck(address token, address account) internal view returns (uint256 bal) {
        bool ok;
        assembly {
            let ptr := mload(0x40)
            mstore(ptr, 0x70a0823100000000000000000000000000000000000000000000000000000000)
            mstore(add(ptr, 0x04), account)
            ok := staticcall(gas(), token, ptr, 0x24, 0x00, 0x20)
            ok := and(ok, iszero(lt(returndatasize(), 0x20)))
            bal := mload(0x00)
        }
        if (!ok) revert TokenCallFailed();
    }

    function totalSupplyNoCodeCheck(address token) internal view returns (uint256 ts) {
        bool ok;
        assembly {
            mstore(0x00, 0x18160ddd00000000000000000000000000000000000000000000000000000000)
            ok := staticcall(gas(), token, 0x00, 0x04, 0x00, 0x20)
            ok := and(ok, iszero(lt(returndatasize(), 0x20)))
            ts := mload(0x00)
        }
        if (!ok) revert TokenCallFailed();
    }

    function decimalsNoCodeCheck(address token) internal view returns (uint8 dec) {
        uint256 raw;
        bool ok;
        assembly {
            mstore(0x00, 0x313ce56700000000000000000000000000000000000000000000000000000000)
            ok := staticcall(gas(), token, 0x00, 0x04, 0x00, 0x20)
            ok := and(ok, iszero(lt(returndatasize(), 0x20)))
            raw := mload(0x00)
        }
        if (!ok || raw > 36) return 18;
        return uint8(raw);
    }

    function _checkRet(address token, bool ok, uint256 rds, uint256 word) private view returns (bool) {
        if (!ok) return false;
        if (rds == 0) return token.code.length > 0 || isCAS20Initialized(token);
        return rds >= 32 && word == 1;
    }

    function transferNoCodeCheck(address token, address to, uint256 amount) internal returns (bool) {
        bool ok;
        uint256 rds;
        uint256 word;
        assembly {
            let ptr := mload(0x40)
            mstore(ptr, 0xa9059cbb00000000000000000000000000000000000000000000000000000000)
            mstore(add(ptr, 0x04), to)
            mstore(add(ptr, 0x24), amount)
            mstore(0x00, 0)
            ok := call(gas(), token, 0, ptr, 0x44, 0x00, 0x20)
            rds := returndatasize()
            word := mload(0x00)
        }
        return _checkRet(token, ok, rds, word);
    }

    function transferFromNoCodeCheck(address token, address from, address to, uint256 amount) internal returns (bool) {
        bool ok;
        uint256 rds;
        uint256 word;
        assembly {
            let ptr := mload(0x40)
            mstore(ptr, 0x23b872dd00000000000000000000000000000000000000000000000000000000)
            mstore(add(ptr, 0x04), from)
            mstore(add(ptr, 0x24), to)
            mstore(add(ptr, 0x44), amount)
            mstore(0x00, 0)
            ok := call(gas(), token, 0, ptr, 0x64, 0x00, 0x20)
            rds := returndatasize()
            word := mload(0x00)
        }
        return _checkRet(token, ok, rds, word);
    }

    function approveNoCodeCheck(address token, address spender, uint256 amount) internal returns (bool) {
        bool ok;
        uint256 rds;
        uint256 word;
        assembly {
            let ptr := mload(0x40)
            mstore(ptr, 0x095ea7b300000000000000000000000000000000000000000000000000000000)
            mstore(add(ptr, 0x04), spender)
            mstore(add(ptr, 0x24), amount)
            mstore(0x00, 0)
            ok := call(gas(), token, 0, ptr, 0x44, 0x00, 0x20)
            rds := returndatasize()
            word := mload(0x00)
        }
        return _checkRet(token, ok, rds, word);
    }

    /// @notice Attempts native ERC-20 `burn(uint256)` (reduces totalSupply cleanly without transfer tax).
    function tryBurnNoCodeCheck(address token, uint256 amount) internal returns (bool) {
        bool ok;
        uint256 rds;
        uint256 word;
        assembly {
            let ptr := mload(0x40)
            mstore(ptr, 0x42966c6800000000000000000000000000000000000000000000000000000000)
            mstore(add(ptr, 0x04), amount)
            mstore(0x00, 0)
            ok := call(gas(), token, 0, ptr, 0x24, 0x00, 0x20)
            rds := returndatasize()
            word := mload(0x00)
        }
        return _checkRet(token, ok, rds, word);
    }
}
