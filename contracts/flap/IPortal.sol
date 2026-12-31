// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @title IPortalTypes & IPortal (BSC Flap Portal 0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0)
interface IPortalTypes {
    enum DexThreshType {
        TWO_THIRDS,
        FOUR_FIFTHS,
        HALF,
        _95_PERCENT,
        _81_PERCENT,
        _1_PERCENT
    }

    enum TokenVersion {
        TOKEN_LEGACY_MINT_NO_PERMIT,
        TOKEN_LEGACY_MINT_NO_PERMIT_DUPLICATE,
        TOKEN_V2_PERMIT,
        TOKEN_GOPLUS,
        TOKEN_TAXED,
        TOKEN_TAXED_V2,
        TOKEN_TAXED_V3,
        TOKEN_V3_PERMIT
    }

    enum TokenStatus {
        Invalid,
        Tradable,
        InDuel,
        Killed,
        DEX,
        Staged
    }

    enum MigratorType {
        V3_MIGRATOR,
        V2_MIGRATOR,
        V4_UNI_MIGRATOR,
        PCS_INFINITY_CL_MIGRATOR
    }

    enum V3LPFeeProfile {
        LP_FEE_PROFILE_STANDARD,
        LP_FEE_PROFILE_LOW,
        LP_FEE_PROFILE_HIGH
    }

    enum DEXId {
        DEX0,
        DEX1,
        DEX2
    }

    struct ExactInputParams {
        address inputToken;
        address outputToken;
        uint256 inputAmount;
        uint256 minOutputAmount;
        bytes permitData;
    }

    struct QuoteExactInputParams {
        address inputToken;
        address outputToken;
        uint256 inputAmount;
    }

    struct TokenStateV5 {
        TokenStatus status;
        uint256 reserve;
        uint256 circulatingSupply;
        uint256 price;
        uint8 tokenVersion;
        uint256 r;
        uint256 h;
        uint256 k;
        uint256 dexSupplyThresh;
        address quoteTokenAddress;
        bool nativeToQuoteSwapEnabled;
        bytes32 extensionID;
    }

    struct TokenStateV8 {
        TokenStatus status;
        uint256 reserve;
        uint256 circulatingSupply;
        uint256 price;
        uint8 tokenVersion;
        uint256 r;
        uint256 h;
        uint256 k;
        uint256 dexSupplyThresh;
        address quoteTokenAddress;
        bool nativeToQuoteSwapEnabled;
        bytes32 extensionID;
        uint256 buyTaxRate;
        uint256 sellTaxRate;
        address pool;
        uint256 progress;
        V3LPFeeProfile lpFeeProfile;
        DEXId dexId;
    }
}

interface IPortal is IPortalTypes {
    function quoteExactInput(QuoteExactInputParams calldata params) external returns (uint256 outputAmount);

    function swapExactInput(ExactInputParams calldata params) external payable returns (uint256 outputAmount);

    function getTokenV5(address token) external view returns (TokenStateV5 memory state);

    function getTokenV8(address token) external view returns (TokenStateV8 memory state);
}
