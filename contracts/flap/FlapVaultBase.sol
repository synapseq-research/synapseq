// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {VaultUISchema} from "./IVaultSchemasV1.sol";

/// @title VaultBase / VaultBaseV2 / VaultBaseV3 (BSC Mainnet 56 Flap V6 Standard)
abstract contract VaultBase {
    error UnsupportedChain(uint256 chainId);

    function _getPortal() internal view returns (address portal) {
        uint256 chainId = block.chainid;
        if (chainId == 56) {
            return 0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0;
        } else if (chainId == 97) {
            return 0x5bEacaF7ABCbB3aB280e80D007FD31fcE26510e9;
        } else if (chainId == 196) {
            return 0xb30D8c4216E1f21F27444D2FfAee3ad577808678;
        }
        revert UnsupportedChain(chainId);
    }

    function _getGuardian() internal view returns (address guardian) {
        uint256 chainId = block.chainid;
        if (chainId == 56) {
            return 0x9e27098dcD8844bcc6287a557E0b4D09C86B8a4b;
        } else if (chainId == 97) {
            return 0x76Fa8C526f8Bc27ba6958B76DeEf92a0dbE46950;
        } else if (chainId == 196) {
            return 0x00004d58290854c5E9880F4b5B1993c6Ad8b0000;
        }
        revert UnsupportedChain(chainId);
    }

    function description() public view virtual returns (string memory);
}

abstract contract VaultBaseV2 is VaultBase {
    function vaultUISchema() public view virtual returns (VaultUISchema memory schema);
}

abstract contract VaultBaseV3 is VaultBaseV2 {
    function vaultQuoteToken() public view virtual returns (address quoteToken);

    function vaultSpecVersion() public pure virtual returns (string memory) {
        return "v3";
    }
}
