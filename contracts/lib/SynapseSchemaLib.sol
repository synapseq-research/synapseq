// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {VaultUISchema, VaultMethodSchema, FieldDescriptor, ApproveAction} from "../flap/IVaultSchemasV1.sol";
import {IPortalTypes} from "../flap/IPortal.sol";
import {SynapseMathLib} from "./SynapseMathLib.sol";

struct OracleStepOut {
    uint256 nextEma;
    uint256 nextObsSpot;
    uint64 nextObsBlk;
    uint256 nextVol;
    uint256 nextShock;
    bool stage2Confirmed;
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
    uint8 venue;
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
    uint8 brainRegimeCode;
    bytes32 brainSynapseHash;
    uint16 burnSplitBps;
    uint16 auctionDecayLambdaBps;
    uint16 surgeAggressionBps;
    uint16 antiMevMaxSlippageBps;
    bool auctionActive;
    uint256 auctionReqTokens;
    uint256 researchFundReserve;
    address researchTreasury;
}

interface IVaultReadSurface {
    function portal() external view returns (address);
    function token() external view returns (address);
    function tokenBound() external view returns (bool);
    function graduatedLatched() external view returns (bool);
    function graduatedVenue() external view returns (uint8);
    function graduatedV3Pool() external view returns (address);
    function currentVenue() external view returns (uint8);
    function currentSpotPriceWei() external view returns (uint256);
    function pendingTaxWei() external view returns (uint256);
    function researchFundReserveWei() external view returns (uint256);
    function researchTreasury() external view returns (address);
    function auctionFreeWei() external view returns (uint256);
    function gatlingReserveWei() external view returns (uint256);
    function gasTankWei() external view returns (uint256);
    function emaPriceWei() external view returns (uint256);
    function emaObsSpotWei() external view returns (uint256);
    function emaObsBlock() external view returns (uint64);
    function lastAuctionFillBlocks() external view returns (uint32);
    function effectiveCirculating() external view returns (uint256);
    function provableFloorPrice() external view returns (uint256);
    function totalAccountedWei() external view returns (uint256);
    function requiredAuctionTokens() external view returns (uint256);
    function creditBank() external view returns (address);
    function brain() external view returns (address);
    function activeAuction()
        external
        view
        returns (
            uint64 id,
            uint64 startBlock,
            uint16 decayLambdaBps,
            uint16 panicFloorBoostBps,
            uint128 bnbPayout,
            uint128 startTokens,
            uint128 minTokensFloor,
            bool active
        );
    function activePolicy()
        external
        view
        returns (
            uint16 burnSplitBps,
            uint16 auctionDecayLambdaBps,
            uint16 surgeAggressionBps,
            uint16 antiMevMaxSlippageBps,
            int32 criticValueQ12
        );
}

interface ICreditBankRead {
    function floorSnapshot() external view returns (uint256 floorReserve, uint256 activeDebt, uint256 floorPrice);
}

interface IBrainRead {
    function brainSnapshot() external view returns (uint48 ep, uint8 regime, bytes32 synHash);
}

/// @title SynapseUISchema
/// @notice Stateless immutable UI schema, venue/oracle reader, CGDA decay evaluator, keeper preview,
///         and telemetry lens deployed by NeuroQuantumFlapVaultV3.
contract SynapseUISchema {
    uint16 public constant RESEARCH_FUND_BPS = 2000;
    uint16 internal constant GAS_TANK_TAX_BPS = 500;
    uint16 internal constant AUCTION_SHARE_OF_BURN_BPS = 4000;
    uint256 internal constant MAX_GAS_TANK_WEI = 0.05 ether;
    uint256 internal constant MAX_TOTAL_PAYOUT_PER_PULSE = 0.006 ether;
    uint16 internal constant MAX_PAYOUT_PCT_OF_TAX_BPS = 500;
    uint16 internal constant MAX_PAYOUT_PCT_OF_STRIKE_BPS = 1000;
    uint16 internal constant CALLER_BOUNTY_BPS = 50;
    uint256 internal constant MAX_CALLER_BOUNTY_WEI = 0.003 ether;
    uint256 internal constant GAS_REIMBURSE_OVERHEAD = 65_000;
    uint256 internal constant MIN_GATLING_TRIGGER_WEI = 0.003 ether;
    uint256 internal constant MIN_ROUND_SPEND_WEI = 0.003 ether;
    uint256 internal constant BASE_GATLING_LOT_WEI = 0.05 ether;
    uint256 internal constant MIN_FALLBACK_DEX_WBNB = 0.1 ether;
    uint256 internal constant MIN_CONFIRM_BLOCKS = 6;
    uint256 internal constant MAX_OBS_AGE_BLOCKS = 32;
    uint256 internal constant MAX_STAGE2_STEPS = 4;
    uint160 internal constant MIN_SQRT_RATIO = 4295128739;
    uint160 internal constant MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342;

    function buildUISchema() external pure returns (VaultUISchema memory s) {
        s.vaultType = "SYNAPSE-PQ3";
        s.description = "Autonomous Yul RL + Dual-PQ + CGDA Flash-Burn + Floor Credit Vault V3 (20% immutable Protocol Research Fund / 80% autonomous treasury)";
        s.methods = new VaultMethodSchema[](4);

        s.methods[0].name = "pulseNeuralBurn";
        s.methods[0].description = "Recursive neural buyback-burn across Flap, V2, and V3";
        s.methods[0].inputs = new FieldDescriptor[](2);
        s.methods[0].inputs[0] = FieldDescriptor("minTokensOut", "uint256", "Min tokens burned", 18);
        s.methods[0].inputs[1] = FieldDescriptor("maxRounds", "uint8", "Rounds (1..4)", 0);
        s.methods[0].isWriteMethod = true;

        s.methods[1].name = "fillBurnAuction";
        s.methods[1].description = "Continuous gradual Dutch burn auction";
        s.methods[1].inputs = new FieldDescriptor[](2);
        s.methods[1].inputs[0] = FieldDescriptor("maxTokensIn", "uint256", "Max tokens to burn", 18);
        s.methods[1].inputs[1] = FieldDescriptor("recipient", "address", "BNB recipient", 0);
        s.methods[1].approvals = new ApproveAction[](1);
        s.methods[1].approvals[0] = ApproveAction("taxToken", "maxTokensIn");
        s.methods[1].isWriteMethod = true;

        s.methods[2].name = "flashFillBurnAuction";
        s.methods[2].description = "Zero-capital flash Dutch burn auction";
        s.methods[2].inputs = new FieldDescriptor[](2);
        s.methods[2].inputs[0] = FieldDescriptor("receiver", "address", "Callback receiver", 0);
        s.methods[2].inputs[1] = FieldDescriptor("data", "bytes", "Callback calldata", 0);
        s.methods[2].isWriteMethod = true;

        s.methods[3].name = "provableFloorPrice";
        s.methods[3].description = "Monotonic floor price (1e18 BNB/token)";
        s.methods[3].outputs = new FieldDescriptor[](1);
        s.methods[3].outputs[0] = FieldDescriptor("floorPriceWei", "uint256", "Floor price", 18);
        s.methods[3].isWriteMethod = false;
    }

    function computeRequiredAuctionTokens(address vaultAddr) external view returns (uint256) {
        IVaultReadSurface v = IVaultReadSurface(vaultAddr);
        (
            ,
            uint64 startBlock,
            uint16 decayLambdaBps,
            uint16 panicFloorBoostBps,
            ,
            uint128 startTokens,
            uint128 minTokensFloor,
            bool active
        ) = v.activeAuction();
        if (!active) return 0;
        (,, uint16 surgeAggressionBps,,) = v.activePolicy();
        unchecked {
            uint256 dt = block.number > startBlock ? block.number - startBlock : 0;
            uint256 xWad = dt * uint256(decayLambdaBps) * 1e14;
            uint256 req = (uint256(startTokens) * SynapseMathLib.expNegWad(xWad)) / 1e18;

            uint256 effFloor = uint256(minTokensFloor);
            if (surgeAggressionBps > 15_000) {
                uint256 extraBps = ((uint256(surgeAggressionBps) - 15_000) * 2000) / 15_000;
                if (extraBps > uint256(panicFloorBoostBps)) {
                    uint256 boosted = (effFloor * (10_000 + extraBps - uint256(panicFloorBoostBps))) / 10_000;
                    if (boosted > uint256(startTokens)) boosted = uint256(startTokens);
                    effFloor = boosted;
                }
            }
            return req < effFloor ? effFloor : req;
        }
    }

    function readPortalMeta(address portal, address tok)
        public
        view
        returns (bool ok, uint8 status, uint256 price, uint16 buyTaxBps, uint16 sellTaxBps, address portalPool)
    {
        assembly {
            let ptr := mload(0x40)
            let out := add(ptr, 0x40)
            mstore(ptr, shl(224, 0xf1159a49)) // getTokenV8(address)
            mstore(add(ptr, 0x04), tok)
            let callOk := staticcall(gas(), portal, ptr, 0x24, out, 0x200)
            let rds := returndatasize()
            if or(iszero(callOk), lt(rds, 0x80)) {
                mstore(ptr, shl(224, 0x5c4bc504)) // getTokenV5(address)
                callOk := staticcall(gas(), portal, ptr, 0x24, out, 0x200)
                rds := returndatasize()
            }
            if and(callOk, iszero(lt(rds, 0x80))) {
                ok := 1
                status := and(mload(out), 0xff)
                price := mload(add(out, 0x60))
                if iszero(lt(rds, 0x1e0)) {
                    buyTaxBps := and(mload(add(out, 0x180)), 0xffff)
                    sellTaxBps := and(mload(add(out, 0x1a0)), 0xffff)
                    portalPool := and(mload(add(out, 0x1c0)), 0xffffffffffffffffffffffffffffffffffffffff)
                }
            }
        }
    }

    function resolveVenueAndPrice(
        address vaultAddr,
        address v2Factory,
        address v3Factory,
        address wbnb,
        address tok
    ) external view returns (uint8 venue, uint256 spotPriceWei, address v3Pool, uint24 v3Fee) {
        IVaultReadSurface v = IVaultReadSurface(vaultAddr);
        if (v.graduatedLatched()) {
            uint8 latchedVenue = v.graduatedVenue();
            if (latchedVenue == 2) {
                address lp = v.graduatedV3Pool();
                (bool v3Ok, uint24 f, uint256 v3Price) = _readPancakeV3Pool(v3Factory, lp, tok, wbnb, false);
                return (2, v3Ok ? v3Price : 0, lp, f);
            }
            (address pair, uint256 resWbnb, uint256 v2Price) = _readPancakeV2Price(v2Factory, wbnb, tok);
            return (latchedVenue, (pair != address(0) && resWbnb > 0) ? v2Price : 0, address(0), 0);
        }
        return _resolveUnlatched(v.portal(), v2Factory, v3Factory, wbnb, tok);
    }

    function _resolveUnlatched(address portal, address v2Factory, address v3Factory, address wbnb, address tok)
        internal
        view
        returns (uint8 venue, uint256 spotPriceWei, address v3Pool, uint24 v3Fee)
    {
        bool pOk;
        address portalPool;
        {
            uint8 status;
            uint256 portalPrice;
            (pOk, status, portalPrice,,, portalPool) = readPortalMeta(portal, tok);
            if (pOk && status != uint8(IPortalTypes.TokenStatus.DEX)) {
                return (0, portalPrice, address(0), 0);
            }
        }
        if (pOk) {
            {
                (address v2Pair, uint256 resWbnb, uint256 v2Price) = _readPancakeV2Price(v2Factory, wbnb, tok);
                if (v2Pair != address(0) && resWbnb > 0 && (portalPool == address(0) || portalPool == v2Pair)) {
                    return (1, v2Price, address(0), 0);
                }
            }
            if (portalPool != address(0) && portalPool.code.length > 0) {
                (bool v3Ok, uint24 f, uint256 v3Price) = _readPancakeV3Pool(v3Factory, portalPool, tok, wbnb, true);
                if (v3Ok) return (2, v3Price, portalPool, f);
            }
            return (0, 0, address(0), 0);
        }

        (address fbPair, uint256 fbWbnb, uint256 fbPrice) = _readPancakeV2Price(v2Factory, wbnb, tok);
        if (fbPair != address(0) && fbWbnb >= MIN_FALLBACK_DEX_WBNB) {
            return (1, fbPrice, address(0), 0);
        }
        return (0, 0, address(0), 0);
    }

    function _readPancakeV2Price(address fac, address wAddr, address tok)
        internal
        view
        returns (address pair, uint256 resWbnb, uint256 priceWei)
    {
        assembly {
            let ptr := mload(0x40)
            mstore(ptr, shl(224, 0xe6a43905))
            mstore(add(ptr, 0x04), tok)
            mstore(add(ptr, 0x24), wAddr)
            mstore(0x00, 0)
            let okP := staticcall(gas(), fac, ptr, 0x44, 0x00, 0x20)
            if and(okP, iszero(lt(returndatasize(), 0x20))) {
                pair := and(mload(0x00), 0xffffffffffffffffffffffffffffffffffffffff)
            }
            if pair {
                mstore(ptr, shl(224, 0x0902f1ac))
                let okR := staticcall(gas(), pair, ptr, 0x04, ptr, 0x60)
                if and(okR, iszero(lt(returndatasize(), 0x40))) {
                    let r0 := mload(ptr)
                    let r1 := mload(add(ptr, 0x20))
                    if and(gt(r0, 0), gt(r1, 0)) {
                        mstore(0x00, shl(224, 0x0dfe1681))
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

    function _readV3MatchAndFee(address pool, address tok, address wAddr)
        internal
        view
        returns (uint8 matchMode, uint24 feeTier)
    {
        assembly {
            mstore(0x00, shl(224, 0x0dfe1681)) // token0()
            let ok0 := staticcall(gas(), pool, 0x00, 0x04, 0x00, 0x20)
            if and(ok0, iszero(lt(returndatasize(), 0x20))) {
                let t0 := and(mload(0x00), 0xffffffffffffffffffffffffffffffffffffffff)
                mstore(0x00, shl(224, 0xd21220a7)) // token1()
                let ok1 := staticcall(gas(), pool, 0x00, 0x04, 0x00, 0x20)
                if and(ok1, iszero(lt(returndatasize(), 0x20))) {
                    let t1 := and(mload(0x00), 0xffffffffffffffffffffffffffffffffffffffff)
                    if and(eq(t0, tok), eq(t1, wAddr)) { matchMode := 1 }
                    if and(eq(t0, wAddr), eq(t1, tok)) { matchMode := 2 }
                    if matchMode {
                        mstore(0x00, shl(224, 0xddca3f43)) // fee()
                        let okF := staticcall(gas(), pool, 0x00, 0x04, 0x00, 0x20)
                        if and(okF, iszero(lt(returndatasize(), 0x20))) {
                            feeTier := and(mload(0x00), 0xffffff)
                        }
                    }
                }
            }
        }
    }

    function _readPancakeV3Pool(address v3Factory, address pool, address tok, address wAddr, bool requireLiquidity)
        internal
        view
        returns (bool ok, uint24 feeTier, uint256 priceWei)
    {
        if (pool == address(0) || pool.code.length == 0 || v3Factory == address(0)) return (false, 0, 0);
        uint8 matchMode;
        (matchMode, feeTier) = _readV3MatchAndFee(pool, tok, wAddr);
        if (matchMode == 0 || feeTier == 0) return (false, 0, 0);

        address fp;
        assembly {
            let ptr := mload(0x40)
            mstore(ptr, shl(224, 0x1698ee82)) // getPool(address,address,uint24)
            mstore(add(ptr, 0x04), tok)
            mstore(add(ptr, 0x24), wAddr)
            mstore(add(ptr, 0x44), feeTier)
            mstore(0x00, 0)
            let okG := staticcall(gas(), v3Factory, ptr, 0x64, 0x00, 0x20)
            if and(okG, iszero(lt(returndatasize(), 0x20))) {
                fp := and(mload(0x00), 0xffffffffffffffffffffffffffffffffffffffff)
            }
        }
        if (fp != pool) return (false, 0, 0);

        uint160 sqrtPriceX96;
        uint128 liq;
        assembly {
            if requireLiquidity {
                mstore(0x00, shl(224, 0x1a686502)) // liquidity()
                let okL := staticcall(gas(), pool, 0x00, 0x04, 0x00, 0x20)
                if and(okL, iszero(lt(returndatasize(), 0x20))) {
                    liq := and(mload(0x00), 0xffffffffffffffffffffffffffffffff)
                }
            }
            mstore(0x00, shl(224, 0x3850c7bd)) // slot0()
            let okS := staticcall(gas(), pool, 0x00, 0x04, 0x00, 0x20)
            if and(okS, iszero(lt(returndatasize(), 0x20))) {
                sqrtPriceX96 := and(mload(0x00), 0xffffffffffffffffffffffffffffffffffffffff)
            }
        }
        if (requireLiquidity && liq == 0) return (false, 0, 0);
        if (sqrtPriceX96 < MIN_SQRT_RATIO || sqrtPriceX96 > MAX_SQRT_RATIO) return (false, 0, 0);
        priceWei = SynapseMathLib.priceFromSqrtPriceX96(sqrtPriceX96, matchMode == 1);
        return (priceWei > 0, feeTier, priceWei);
    }

    function computeOracleStep(address vaultAddr, uint256 spot, uint256 ewmaVol, uint256 sellShock)
        external
        view
        returns (OracleStepOut memory o)
    {
        IVaultReadSurface v = IVaultReadSurface(vaultAddr);
        uint256 curEma = v.emaPriceWei();
        unchecked {
            {
                int16 stepDev = SynapseMathLib.signedRelDevQ12(spot, curEma);
                uint256 absDev = stepDev < 0 ? uint256(int256(-stepDev)) : uint256(int256(stepDev));
                o.nextVol = (ewmaVol * 3 + absDev) / 4;
                if (stepDev < 0) {
                    uint256 shock = (absDev * 3) / 2;
                    if (shock > 4096) shock = 4096;
                    o.nextShock = (sellShock + shock * 3) / 4;
                } else {
                    o.nextShock = (sellShock * 3) / 4;
                }
            }
            {
                uint256 maxUp = (curEma * 12_000) / 10_000;
                uint256 maxDown = (curEma * 8000) / 10_000;
                uint256 clampedSpot = spot > maxUp ? maxUp : (spot < maxDown ? maxDown : spot);
                o.nextEma = (curEma * 3 + clampedSpot) / 4;
            }
            (o.nextEma, o.nextObsSpot, o.nextObsBlk, o.stage2Confirmed) =
                _stepEmaWithObs(spot, curEma, o.nextEma, v.emaObsSpotWei(), v.emaObsBlock());
        }
    }

    function _stepEmaWithObs(
        uint256 spot,
        uint256 curEma,
        uint256 baseNextEma,
        uint256 obsSpot,
        uint64 obsBlk
    ) internal view returns (uint256 nextEma, uint256 nextObsSpot, uint64 nextObsBlk, bool stage2Confirmed) {
        unchecked {
            nextEma = baseNextEma;
            nextObsSpot = obsSpot;
            nextObsBlk = obsBlk;

            uint256 absDiff = spot > curEma ? spot - curEma : curEma - spot;
            if (absDiff >= curEma || absDiff * 10_000 >= curEma * 1000) {
                bool up = spot > curEma;
                bool fresh = obsBlk != 0 && block.number <= uint256(obsBlk) + MAX_OBS_AGE_BLOCKS;
                bool sameDir = fresh && (up ? obsSpot > curEma : obsSpot < curEma);
                if (!sameDir) {
                    nextObsSpot = spot;
                    nextObsBlk = uint64(block.number);
                } else if (block.number >= uint256(obsBlk) + MIN_CONFIRM_BLOCKS) {
                    uint256 target = up ? (spot < obsSpot ? spot : obsSpot) : (spot > obsSpot ? spot : obsSpot);
                    nextEma = _geometricCatchup(curEma, target, up);
                    nextObsSpot = 0;
                    nextObsBlk = 0;
                    stage2Confirmed = true;
                }
            } else if (obsBlk != 0) {
                nextObsBlk = 0;
                nextObsSpot = 0;
            }
        }
    }

    function _geometricCatchup(uint256 startEma, uint256 confirmedTarget, bool up)
        internal
        pure
        returns (uint256 stepEma)
    {
        unchecked {
            stepEma = startEma;
            uint256 mult = up ? 10_500 : 9500;
            for (uint256 s = 0; s < MAX_STAGE2_STEPS; ++s) {
                uint256 stepped = (stepEma * mult) / 10_000;
                if (up && stepped <= stepEma) stepped = stepEma + 1;
                if (up ? stepped >= confirmedTarget : stepped <= confirmedTarget) {
                    return confirmedTarget;
                }
                stepEma = stepped;
            }
        }
    }

    function computeMarketTensor(
        address vaultAddr,
        uint256 spot,
        uint256 prevSpot,
        uint256 ewmaVol,
        uint256 sellShock,
        uint256 initSup
    ) external view returns (int16[8] memory x) {
        IVaultReadSurface v = IVaultReadSurface(vaultAddr);
        uint256 ema = v.emaPriceWei();
        if (ema == 0) ema = spot;
        x[0] = SynapseMathLib.signedRelDevQ12(spot, ema);
        x[1] = SynapseMathLib.clampInt16(int256(ewmaVol), 0, 4096);
        x[2] = SynapseMathLib.clampInt16(int256(sellShock), -4096, 4096);
        x[6] = SynapseMathLib.signedRelDevQ12(spot, prevSpot > 0 ? prevSpot : ema);
        unchecked {
            uint256 tp = ((v.gatlingReserveWei() + v.auctionFreeWei()) * 4096) / 0.25 ether;
            x[3] = int16(uint16(tp > 4096 ? 4096 : tp));
            uint256 effC = v.effectiveCirculating();
            uint256 bp = initSup > 0 && initSup > effC ? ((initSup - effC) * 4096) / initSup : 0;
            x[4] = int16(uint16(bp > 4096 ? 4096 : bp));
            uint256 fr = spot > 0 ? (v.provableFloorPrice() * 4096) / spot : 0;
            x[5] = int16(uint16(fr > 4096 ? 4096 : fr));
            x[7] = SynapseMathLib.clampInt16((int256(uint256(v.lastAuctionFillBlocks())) - 15) * 160, -4096, 4096);
        }
    }

    function computeBurnRewardAndFloorDelta(
        uint256 floorBefore,
        uint256 floorAfter,
        uint256 bnbSpent,
        uint256 burnedDead,
        uint256 emaPriceWei
    ) external pure returns (int32 rewardQ12, int16 floorDeltaBps) {
        unchecked {
            if (floorBefore > 0 && floorAfter != floorBefore) {
                uint256 diff = floorAfter > floorBefore ? floorAfter - floorBefore : floorBefore - floorAfter;
                uint256 bps = diff > type(uint256).max / 10_000 ? 32_767 : (diff * 10_000) / floorBefore;
                if (bps > 32_767) bps = 32_767;
                floorDeltaBps = floorAfter > floorBefore ? int16(uint16(bps)) : -int16(uint16(bps));
            }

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
            rewardQ12 = int32(total);
        }
    }

    function computeNewAuctionParams(address vaultAddr, uint256 refPrice)
        external
        view
        returns (uint256 lot, uint256 startTok, uint256 minFloor, uint16 boostBps)
    {
        IVaultReadSurface v = IVaultReadSurface(vaultAddr);
        uint256 freeWei = v.auctionFreeWei();
        uint32 lastFillBlocks = v.lastAuctionFillBlocks();
        (,, uint16 surgeAggressionBps,,) = v.activePolicy();
        unchecked {
            lot = freeWei < 0.25 ether ? freeWei : 0.25 ether;
            if (refPrice == 0) return (lot, 0, 0, 0);
            uint256 fairTokens = (lot * 1e18) / refPrice;
            if (fairTokens == 0) return (lot, 0, 0, 0);

            uint256 startMultBps = 13_000;
            if (lastFillBlocks > 0 && lastFillBlocks <= 5) {
                startMultBps = 14_500;
            } else if (lastFillBlocks >= 30) {
                startMultBps = 11_500;
            }

            if (surgeAggressionBps > 15_000) {
                boostBps = uint16(((uint256(surgeAggressionBps) - 15_000) * 2000) / 15_000);
            }
            uint256 floorMultBps = 8500 + uint256(boostBps);
            if (floorMultBps > startMultBps) floorMultBps = startMultBps;

            startTok = (fairTokens * startMultBps) / 10_000;
            minFloor = (fairTokens * floorMultBps) / 10_000;
        }
    }

    function buildPulsePreview(address vaultAddr, uint256 estGasUsed, uint256 gasPriceWei)
        external
        view
        returns (PulsePayoutPreview memory p)
    {
        IVaultReadSurface v = IVaultReadSurface(vaultAddr);
        p.estTxCostWei = estGasUsed * gasPriceWei;
        if (!v.tokenBound()) return p;

        uint256 maxBudget;
        unchecked {
            (uint16 burnSplitBps,, uint16 surgeAggressionBps,,) = v.activePolicy();
            uint256 rawBal = vaultAddr.balance;
            uint256 acc = v.totalAccountedWei();
            uint256 unsynced = v.pendingTaxWei() + (rawBal > acc ? rawBal - acc : 0);

            uint256 projGasTank = v.gasTankWei();
            uint256 projGatling = v.gatlingReserveWei();
            if (unsynced > 0) {
                uint256 researchShare = (unsynced * RESEARCH_FUND_BPS) / 10_000;
                uint256 protocolNet = unsynced - researchShare;
                uint256 gShare = (protocolNet * GAS_TANK_TAX_BPS) / 10_000;
                uint256 gRoom = projGasTank < MAX_GAS_TANK_WEI ? MAX_GAS_TANK_WEI - projGasTank : 0;
                projGasTank += gShare < gRoom ? gShare : gRoom;
                uint256 burnBps = uint256(burnSplitBps);
                if (burnBps < 5000) burnBps = 5000;
                if (burnBps > 7500) burnBps = 7500;
                uint256 burnShare = (protocolNet * burnBps) / 10_000;
                projGatling += burnShare - (burnShare * AUCTION_SHARE_OF_BURN_BPS) / 10_000;
            }

            p.availableTaxWei = projGatling + projGasTank;
            if (projGatling < MIN_GATLING_TRIGGER_WEI) return p;

            maxBudget = (p.availableTaxWei * MAX_PAYOUT_PCT_OF_TAX_BPS) / 10_000;
            if (maxBudget > MAX_TOTAL_PAYOUT_PER_PULSE) maxBudget = MAX_TOTAL_PAYOUT_PER_PULSE;
            uint256 maxFromGatling = maxBudget > projGasTank ? maxBudget - projGasTank : 0;
            uint256 spendable = projGatling > maxFromGatling ? projGatling - maxFromGatling : 0;
            uint256 targetLot = (BASE_GATLING_LOT_WEI * uint256(surgeAggressionBps)) / 10_000;
            p.projectedStrikeBnb = spendable < targetLot ? spendable : targetLot;
            if (p.projectedStrikeBnb < MIN_ROUND_SPEND_WEI) return p;

            uint256 strikeCap = (p.projectedStrikeBnb * MAX_PAYOUT_PCT_OF_STRIKE_BPS) / 10_000;
            if (maxBudget > strikeCap) maxBudget = strikeCap;
        }
        unchecked {
            uint256 effGas = SynapseMathLib.dynamicReimburseGasCap(block.basefee);
            if (gasPriceWei < effGas) effGas = gasPriceWei;
            uint256 reimb = (estGasUsed + GAS_REIMBURSE_OVERHEAD) * effGas;
            uint256 bounty = (p.projectedStrikeBnb * CALLER_BOUNTY_BPS) / 10_000;
            uint256 margin = (reimb * 25) / 100;
            if (margin > bounty) bounty = margin;
            if (bounty > MAX_CALLER_BOUNTY_WEI) bounty = MAX_CALLER_BOUNTY_WEI;

            uint256 totalPay = reimb + bounty;
            if (totalPay > maxBudget) totalPay = maxBudget;
            if (totalPay < reimb) {
                reimb = totalPay;
                bounty = 0;
            } else {
                bounty = totalPay - reimb;
            }
            p.expectedReimburseWei = reimb;
            p.expectedBountyWei = bounty;
            p.expectedTotalPayoutWei = totalPay;
        }
        p.canPulse = true;
        p.isProfitPositive = (p.estTxCostWei == 0) || (p.expectedTotalPayoutWei * 100 >= p.estTxCostWei * 115);
    }

    function buildTelemetry(address vaultAddr) external view returns (TelemetryView memory t) {
        IVaultReadSurface v = IVaultReadSurface(vaultAddr);
        uint8 ven = v.currentVenue();
        t.tokenAddr = v.token();
        t.bound = v.tokenBound();
        t.graduated = ven != 0;
        t.venue = ven;
        t.rawBalanceWei = vaultAddr.balance;
        t.pendingTax = v.pendingTaxWei();
        t.auctionFree = v.auctionFreeWei();
        (,,,, uint128 bnbPayout,,, bool aucActive) = v.activeAuction();
        t.auctionLocked = uint256(bnbPayout);
        t.auctionActive = aucActive;
        t.gatlingReserve = v.gatlingReserveWei();
        t.gasTank = v.gasTankWei();
        (t.floorReserve, t.totalActiveDebt, t.floorPriceWei) = ICreditBankRead(v.creditBank()).floorSnapshot();
        t.spotPriceWei = v.currentSpotPriceWei();
        t.emaPrice = v.emaPriceWei();
        t.effectiveCirc = v.effectiveCirculating();
        (uint48 ep, uint8 regime, bytes32 synHash) = IBrainRead(v.brain()).brainSnapshot();
        t.brainEpoch = uint256(ep);
        t.brainRegimeCode = regime;
        t.brainSynapseHash = synHash;
        (t.burnSplitBps, t.auctionDecayLambdaBps, t.surgeAggressionBps, t.antiMevMaxSlippageBps,) = v.activePolicy();
        t.auctionReqTokens = v.requiredAuctionTokens();
        t.researchFundReserve = v.researchFundReserveWei();
        t.researchTreasury = v.researchTreasury();
    }
}
