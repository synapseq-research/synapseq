#!/usr/bin/env node
/**
 * Zero-Net-Cost Perpetual Permissionless Keeper for SynapseQ V3
 * (`NeuroQuantumFlapVaultV3` + `SynapseFloorCreditBank`) on BSC Mainnet (chainId = 56).
 *
 * Core operational invariants:
 *  - Physical Dev/Keeper Wallet Isolation: reads on-chain `vault.bootstrapper()` at startup and
 *    refuses to start if `wallet.address === bootstrapper` unless `--allow-dev-keeper` is explicit.
 *  - Low-Fee Chain Gas Floor: `max(eth_gasPrice * 1.2, 0.12 gwei)` (emergency `0.06 gwei`),
 *    never hardcoded to `1 gwei`.
 *  - On-Chain `block.timestamp` Alignment: `alignedNowSec = min(wallNowSec, blockTimestamp)`
 *    for cooldowns & loan expiry checks; `max(wallNowSec, blockTimestamp) + offset` for PQ deadlines.
 *  - Modular CreditBank Default Scanning: reads `vault.creditBank()`, incrementally scans overdue
 *    debt-bearing loans for `creditBank.defaultAndBurn(loanId)`, and strictly skips zero-debt
 *    Post-Quantum Vault Locks (`debtBNB == 0`).
 *  - Self-Funding Maintenance: supports incentivized `recycleStaleAuction()` (`STALE_AUCTION_BLOCKS = 400`),
 *    incentivized `pokeOracle()` with two-stage cross-block geometric catch-up, and 3-venue buyback-burn
 *    (`FLAP_CURVE`, `PANCAKE_V2`, `PANCAKE_V3`).
 *  - Zero-Net-Cost Profit Gate: every candidate action is strictly gated by
 *    `expectedPayoutWei >= txCostWei * 115 / 100` (guaranteeing monotonically non-decreasing balance).
 *  - Low-Gas Hard Brake (`lowGasPaused: true`): never broadcasts or signs if wallet cannot cover gas.
 *  - Ultra-Low Footprint: pure Node.js, aggregated `vaultTelemetry()` per cycle, default `2500ms` poll,
 *    strictly silent (no external notifications).
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  ethers,
  BSC,
  RUNTIME_DIR,
  DEFAULT_DEPLOYMENT_FILE,
  DEFAULT_V3_DEPLOYMENT_FILE,
  BSC_DEFAULT_MIN_GAS_WEI,
  BSC_EMERGENCY_MIN_GAS_WEI,
  DEX_VENUE,
  VAULT_V3_MIN_ABI,
  CREDIT_BANK_MIN_ABI,
  PQ_VERIFIER_MIN_ABI,
  sanitizeTmpDir,
  isMainEntry,
  parseCliArgs,
  loadArtifactOrFallbackAbi,
  loadJsonIfExists,
  atomicWriteJson,
  redactSecrets,
  BscRpcPool,
  computeBscDynamicGasPriceWei,
  computeDynamicReimburseGasCapWei,
  getDynamicBscGasPrice,
  estimateGasWithBuffer,
  quoteBscBuyMinOut,
  loadEvmWallet,
} from './lib/bsc-rpc-pool.mjs';
import {
  DEFAULT_DUAL_PQ_IDENTITY_FILE,
  ACTION_PULSE_BURN,
  generateDualPqIdentity,
  loadDualPqIdentityStrict,
  computePulsePqDigest,
  signMlDsa65Digest,
  verifyMlDsa65Local,
} from './lib/pq-dual-signer.mjs';

sanitizeTmpDir();

// ---------------------------------------------------------------------------
// V3 Contract-Mirrored Economic & Operational Constants
// ---------------------------------------------------------------------------
export const MIN_GATLING_TRIGGER_WEI = ethers.parseEther('0.003');
export const MIN_ROUND_SPEND_WEI = ethers.parseEther('0.003');
export const BASE_GATLING_LOT_WEI = ethers.parseEther('0.05');
export const MIN_AUCTION_LOT_WEI = ethers.parseEther('0.005');
export const MAX_GAS_TANK_WEI = ethers.parseEther('0.05');
export const MAX_TOTAL_PAYOUT_PER_PULSE_WEI = ethers.parseEther('0.006');
export const MAX_CALLER_BOUNTY_WEI = ethers.parseEther('0.003');
export const MAX_DEFAULT_BOUNTY_WEI = ethers.parseEther('0.01');
export const MIN_DEBT_PRINCIPAL_WEI = ethers.parseEther('0.001'); // SynapseFloorCreditBank.MIN_DEBT_PRINCIPAL_WEI
export const MAX_POKE_REIMBURSE_WEI = ethers.parseEther('0.0005');
export const MAX_RECYCLE_REIMBURSE_WEI = ethers.parseEther('0.001');
export const RESEARCH_FUND_BPS = 2000n;
export const GAS_TANK_TAX_BPS = 500n;
export const AUCTION_SHARE_OF_BURN_BPS = 4000n;
export const MAX_PAYOUT_PCT_OF_TAX_BPS = 500n;
export const MAX_PAYOUT_PCT_OF_STRIKE_BPS = 1000n;
export const CALLER_BOUNTY_BPS = 50n;
export const DEFAULT_CALLER_SURPLUS_BPS = 1000n;
export const MIN_RESERVE_RATIO_BPS = 500n;
export const GAS_REIMBURSE_OVERHEAD = 65_000n;
export const POKE_REIMBURSE_OVERHEAD = 45_000n;
export const POKE_REIMBURSE_PCT = 100n; // Stage-2 pokeOracle reimburses 100% bounded gas (cap 0.0005 BNB)
export const RECYCLE_REIMBURSE_OVERHEAD = 55_000n;
export const RECYCLE_REIMBURSE_PCT = 115n; // recycleStaleAuction reimburses 115% bounded gas (cap 0.001 BNB)
export const STALE_AUCTION_BLOCKS = 400; // V3 stale auction recovery window (~3 min on BSC)
export const ORACLE_POKE_DEV_BPS = 1500; // >=15% spot-vs-EMA deviation qualifies for Stage-2 reimbursed pokeOracle()
export const ORACLE_TWO_STAGE_DEV_BPS = 1000; // >=10% arms two-stage cross-block geometric catch-up
export const ORACLE_TWO_STAGE_CONFIRM_BLOCKS = 6; // SynapseUISchema.MIN_CONFIRM_BLOCKS
export const ORACLE_TWO_STAGE_MAX_OBS_AGE_BLOCKS = 32; // SynapseUISchema.MAX_OBS_AGE_BLOCKS
export const ORACLE_TWO_STAGE_MAX_STEPS = 4; // SynapseUISchema.MAX_STAGE2_STEPS (anchor clears on confirm)
export const ORACLE_POKE_PAID_COOLDOWN_BLOCKS = 20; // NeuroQuantumFlapVaultV3.POKE_PAID_COOLDOWN_BLOCKS
export const ORACLE_POKE_COOLDOWN_SEC = 10;

// Zero-Net-Cost Profit Gate: expectedPayoutWei >= txCostWei * 115 / 100
export const PROFIT_GATE_MIN_PCT = 115n;
export const MAINT_SURPLUS_MIN_MULTIPLE = 3n;

// Calibrated BSC Gas Bounds (used for pre-preview & low-gas hard brake)
export const EST_PULSE_GAS_USED = 520_000n;
export const EST_PULSE_PQ_GAS_USED = 950_000n;
export const EST_DEFAULT_BURN_GAS_USED = 280_000n;
export const EST_OPEN_AUCTION_GAS_USED = 170_000n;
export const EST_RECYCLE_AUCTION_GAS_USED = 195_000n;
export const EST_POKE_ORACLE_GAS_USED = 85_000n;
export const GAS_LIMIT_BUFFER_BPS = 12_500n; // +25% safety headroom

// Low-Footprint Timing & Safety Parameters
export const DEFAULT_POLL_MS = 2500;
export const MIN_POLL_MS = 250;
export const MAX_POLL_MS = 10_000;
export const MAX_RETRY_AFTER_MS = 1500;
export const LOW_GAS_PAUSE_BACKOFF_MS = 5000;
export const LOW_GAS_WARN_BNB_WEI = ethers.parseEther('0.005');
export const IN_FLIGHT_HOLD_MS = 9000;
export const DEFAULT_PULSE_COOLDOWN_SEC = 3;
export const DEFAULT_PQ_DEADLINE_OFFSET_SEC = 25;
export const MAX_LOAN_SCAN_PER_CYCLE = 12;

export const DEFAULT_KEEPER_STATE_FILE = path.join(RUNTIME_DIR, 'keeper-state.json');
export const DEFAULT_KEEPER_LOCK_FILE = path.join(RUNTIME_DIR, 'keeper.lock');

export function clampPollIntervalMs(rawMs) {
  const n = Number(rawMs);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_POLL_MS;
  return Math.max(MIN_POLL_MS, Math.min(MAX_POLL_MS, Math.floor(n)));
}

export function clampRetryAfterMs(headerValue) {
  const n = Number(headerValue);
  if (!Number.isFinite(n) || n <= 0) return 250;
  const ms = n <= 60 ? Math.floor(n * 1000) : Math.floor(n);
  return Math.max(50, Math.min(MAX_RETRY_AFTER_MS, ms));
}

// ---------------------------------------------------------------------------
// Timestamp Alignment, Two-Stage Oracle Geometry & Zero-Net-Cost Profit Gate
// ---------------------------------------------------------------------------
export function resolveChainAlignedNowSec(snapshot, wallNowSec = Math.floor(Date.now() / 1000)) {
  const blkTs = Number(snapshot?.blockTimestamp || 0);
  if (blkTs > 0) return Math.min(wallNowSec, blkTs);
  return wallNowSec;
}

export function resolveChainAlignedDeadlineSec(
  snapshot,
  offsetSec = DEFAULT_PQ_DEADLINE_OFFSET_SEC,
  wallNowSec = Math.floor(Date.now() / 1000),
) {
  const blkTs = Number(snapshot?.blockTimestamp || 0);
  const base = blkTs > 0 ? Math.max(wallNowSec, blkTs) : wallNowSec;
  return base + Math.max(5, Number(offsetSec) || DEFAULT_PQ_DEADLINE_OFFSET_SEC);
}

export function computeEmaDeviationBps(spotPriceWei, emaPriceWei) {
  const spot = BigInt(spotPriceWei || 0n);
  const ema = BigInt(emaPriceWei || 0n);
  if (spot === 0n || ema === 0n) return 0;
  const diff = spot >= ema ? spot - ema : ema - spot;
  return Number((diff * 10_000n) / ema);
}

/**
 * Resolves the exact V3 two-stage cross-block geometric EMA catch-up state
 * mirroring `SynapseUISchema._stepEmaWithObs` (`MIN_CONFIRM_BLOCKS = 6`, `MAX_OBS_AGE_BLOCKS = 32`,
 * `MAX_STAGE2_STEPS = 4`, clearing `emaObsSpotWei`/`emaObsBlock` to 0 after Stage-2 confirmation).
 */
export function resolveOracleTwoStageStatus(snapshot) {
  const t = snapshot?.telemetry;
  const spot = BigInt(t?.spotPriceWei || 0n);
  const ema = BigInt(t?.emaPrice || 0n);
  const devBps = computeEmaDeviationBps(spot, ema);
  if (spot === 0n || ema === 0n || devBps < ORACLE_TWO_STAGE_DEV_BPS) {
    return {
      stage: 'IN_BAND',
      direction: 'none',
      deviationBps: devBps,
      freshObs: false,
      obsExpired: false,
      sameDir: false,
      readyForStage2: false,
      blocksUntilStage2: 0,
      clearsObsAnchorOnConfirm: false,
    };
  }

  const up = spot > ema;
  const obsBlock = Number(snapshot?.emaObsBlock || 0);
  const obsSpot = BigInt(snapshot?.emaObsSpotWei || 0n);
  const curBlock = Number(snapshot?.blockNumber || 0);
  const obsExpired = obsBlock > 0 && curBlock > obsBlock + ORACLE_TWO_STAGE_MAX_OBS_AGE_BLOCKS;
  const freshObs = obsBlock > 0 && !obsExpired;
  const sameDir = freshObs && (up ? obsSpot > ema : obsSpot < ema);

  if (!sameDir) {
    return {
      stage: 'STAGE1_ARM_OBSERVATION',
      direction: up ? 'up' : 'down',
      deviationBps: devBps,
      freshObs,
      obsExpired,
      sameDir: false,
      readyForStage2: false,
      blocksUntilStage2: 0,
      clearsObsAnchorOnConfirm: false,
    };
  }

  const targetBlock = obsBlock + ORACLE_TWO_STAGE_CONFIRM_BLOCKS;
  if (curBlock >= targetBlock) {
    return {
      stage: 'STAGE2_GEOMETRIC_CONFIRM',
      direction: up ? 'up' : 'down',
      deviationBps: devBps,
      freshObs: true,
      obsExpired: false,
      sameDir: true,
      readyForStage2: true,
      blocksUntilStage2: 0,
      clearsObsAnchorOnConfirm: true,
    };
  }

  return {
    stage: 'WAITING_STAGE2_BLOCKS',
    direction: up ? 'up' : 'down',
    deviationBps: devBps,
    freshObs: true,
    obsExpired: false,
    sameDir: true,
    readyForStage2: false,
    blocksUntilStage2: targetBlock - curBlock,
    clearsObsAnchorOnConfirm: false,
  };
}

/**
 * Core Zero-Net-Cost Profit Gate:
 * Strictly enforces `expectedPayoutWei >= txCostWei * 115 / 100` (exact integer cross-multiplication).
 * For maintenance actions (`OPEN_BURN_AUCTION`, `RECYCLE_STALE_AUCTION`, `POKE_ORACLE`),
 * strict default rejects unless EITHER direct on-chain reimbursement >= 115% OR
 * `allowSurplusFundedMaintenance` is explicitly enabled AND verified `realizedNetProfitWei >= txCostWei * 3`.
 */
export function evaluateProfitGate({
  actionName,
  expectedPayoutWei,
  estGasLimit,
  gasPriceWei,
  realizedNetProfitWei = 0n,
  allowSurplusFundedAuction = false,
  allowSurplusFundedMaintenance = false,
}) {
  const payout = BigInt(expectedPayoutWei || 0n);
  const gasLim = BigInt(estGasLimit || 0n);
  const gasPrice = BigInt(gasPriceWei || 0n);
  const txCostWei = gasLim * gasPrice;
  const minRequiredPayoutWei = (txCostWei * PROFIT_GATE_MIN_PCT + 99n) / 100n;
  const netDeltaWei = payout - txCostWei;

  // Strict 115% mathematical profit gate: expectedPayoutWei * 100 >= txCostWei * 115
  if (txCostWei === 0n || payout * 100n >= txCostWei * PROFIT_GATE_MIN_PCT) {
    return {
      allow: true,
      fundedBySurplus: false,
      actionName,
      expectedPayoutWei: payout,
      txCostWei,
      minRequiredPayoutWei,
      netDeltaWei,
      profitRatioPct: txCostWei > 0n ? Number((payout * 10_000n) / txCostWei) / 100 : Infinity,
      reason: 'profit_gate_positive_ge_115pct',
    };
  }

  // Optional realized-profit-surplus funding strictly for maintenance actions (net P&L stays >= +200% txCost)
  const isMaintAction =
    actionName === 'OPEN_BURN_AUCTION' ||
    actionName === 'RECYCLE_STALE_AUCTION' ||
    actionName === 'POKE_ORACLE';
  const surplusOptIn =
    allowSurplusFundedMaintenance || (actionName === 'OPEN_BURN_AUCTION' && allowSurplusFundedAuction);
  if (isMaintAction && surplusOptIn && BigInt(realizedNetProfitWei || 0n) >= txCostWei * MAINT_SURPLUS_MIN_MULTIPLE) {
    return {
      allow: true,
      fundedBySurplus: true,
      actionName,
      expectedPayoutWei: payout,
      txCostWei,
      minRequiredPayoutWei,
      netDeltaWei,
      realizedNetProfitWei: BigInt(realizedNetProfitWei),
      profitRatioPct: txCostWei > 0n ? Number((payout * 10_000n) / txCostWei) / 100 : 0,
      reason: 'maintenance_funded_strictly_from_realized_profit_surplus',
    };
  }

  return {
    allow: false,
    fundedBySurplus: false,
    actionName,
    expectedPayoutWei: payout,
    txCostWei,
    minRequiredPayoutWei,
    netDeltaWei,
    profitRatioPct: txCostWei > 0n ? Number((payout * 10_000n) / txCostWei) / 100 : 0,
    reason: 'profit_gate_unprofitable',
  };
}

function computeVaultUnsyncedTaxWei(telemetry) {
  // V3 invariant: floorReserve lives on SynapseFloorCreditBank, NOT in NeuroQuantumFlapVaultV3 balance.
  // researchFundReserve is isolated inside NeuroQuantumFlapVaultV3 and included in totalAccountedWei().
  const rawBal = BigInt(telemetry.rawBalanceWei || 0n);
  const accounted =
    BigInt(telemetry.pendingTax || 0n) +
    BigInt(telemetry.researchFundReserve || 0n) +
    BigInt(telemetry.auctionFree || 0n) +
    BigInt(telemetry.auctionLocked || 0n) +
    BigInt(telemetry.gatlingReserve || 0n) +
    BigInt(telemetry.gasTank || 0n);
  return BigInt(telemetry.pendingTax || 0n) + (rawBal > accounted ? rawBal - accounted : 0n);
}

/**
 * Exact offline/deterministic mirror of `NeuroQuantumFlapVaultV3.previewPulsePayout(estGasUsed, gasPriceWei)`.
 * Used in dry-run/offline simulation; live mode ALWAYS queries on-chain `previewPulsePayout()`.
 */
export function simulatePreviewPulsePayoutOffline(telemetry, estGasUsed, gasPriceWei, baseFeeWei = 0n) {
  if (!telemetry || !telemetry.bound) {
    return {
      canPulse: false,
      availableTaxWei: 0n,
      projectedStrikeBnb: 0n,
      expectedReimburseWei: 0n,
      expectedBountyWei: 0n,
      expectedTotalPayoutWei: 0n,
      estTxCostWei: BigInt(estGasUsed || 0n) * BigInt(gasPriceWei || 0n),
      isProfitPositive: false,
    };
  }

  const unsynced = computeVaultUnsyncedTaxWei(telemetry);
  let projGasTank = BigInt(telemetry.gasTank || 0n);
  let projGatling = BigInt(telemetry.gatlingReserve || 0n);
  if (unsynced > 0n) {
    const researchShare = (unsynced * RESEARCH_FUND_BPS) / 10_000n;
    const protocolNet = unsynced - researchShare;
    const gShare = (protocolNet * GAS_TANK_TAX_BPS) / 10_000n;
    const gRoom = projGasTank < MAX_GAS_TANK_WEI ? MAX_GAS_TANK_WEI - projGasTank : 0n;
    projGasTank += gShare < gRoom ? gShare : gRoom;
    let burnSplit = BigInt(telemetry.burnSplitBps ?? 6500);
    if (burnSplit < 5000n) burnSplit = 5000n;
    if (burnSplit > 7500n) burnSplit = 7500n;
    const burnShare = (protocolNet * burnSplit) / 10_000n;
    const aShare = (burnShare * AUCTION_SHARE_OF_BURN_BPS) / 10_000n;
    projGatling += burnShare - aShare;
  }

  const availableTaxWei = projGatling + projGasTank;
  const estGas = BigInt(estGasUsed || EST_PULSE_GAS_USED);
  const gp = BigInt(gasPriceWei || BSC_DEFAULT_MIN_GAS_WEI);
  const estTxCostWei = estGas * gp;

  if (projGatling < MIN_GATLING_TRIGGER_WEI) {
    return {
      canPulse: false,
      availableTaxWei,
      projectedStrikeBnb: 0n,
      expectedReimburseWei: 0n,
      expectedBountyWei: 0n,
      expectedTotalPayoutWei: 0n,
      estTxCostWei,
      isProfitPositive: false,
    };
  }

  let maxBudget = (availableTaxWei * MAX_PAYOUT_PCT_OF_TAX_BPS) / 10_000n;
  if (maxBudget > MAX_TOTAL_PAYOUT_PER_PULSE_WEI) maxBudget = MAX_TOTAL_PAYOUT_PER_PULSE_WEI;
  const maxFromGatling = maxBudget > projGasTank ? maxBudget - projGasTank : 0n;
  const spendable = projGatling > maxFromGatling ? projGatling - maxFromGatling : 0n;

  const surgeBps = BigInt(telemetry.surgeAggressionBps || 12_000);
  const targetLot = (BASE_GATLING_LOT_WEI * surgeBps) / 10_000n;
  const projectedStrikeBnb = spendable < targetLot ? spendable : targetLot;
  if (projectedStrikeBnb < MIN_ROUND_SPEND_WEI) {
    return {
      canPulse: false,
      availableTaxWei,
      projectedStrikeBnb: 0n,
      expectedReimburseWei: 0n,
      expectedBountyWei: 0n,
      expectedTotalPayoutWei: 0n,
      estTxCostWei,
      isProfitPositive: false,
    };
  }

  const strikeCap = (projectedStrikeBnb * MAX_PAYOUT_PCT_OF_STRIKE_BPS) / 10_000n;
  if (maxBudget > strikeCap) maxBudget = strikeCap;

  const dynCap = computeDynamicReimburseGasCapWei(baseFeeWei);
  const effGas = gp < dynCap ? gp : dynCap;
  let expectedReimburseWei = (estGas + GAS_REIMBURSE_OVERHEAD) * effGas;

  const pctBounty = (projectedStrikeBnb * CALLER_BOUNTY_BPS) / 10_000n;
  const marginBounty = (expectedReimburseWei * 25n) / 100n;
  let expectedBountyWei = pctBounty > marginBounty ? pctBounty : marginBounty;
  if (expectedBountyWei > MAX_CALLER_BOUNTY_WEI) expectedBountyWei = MAX_CALLER_BOUNTY_WEI;

  const rawTotal = expectedReimburseWei + expectedBountyWei;
  const expectedTotalPayoutWei = rawTotal < maxBudget ? rawTotal : maxBudget;
  if (expectedTotalPayoutWei < expectedReimburseWei) {
    expectedReimburseWei = expectedTotalPayoutWei;
    expectedBountyWei = 0n;
  } else {
    expectedBountyWei = expectedTotalPayoutWei - expectedReimburseWei;
  }

  const isProfitPositive = estTxCostWei === 0n || expectedTotalPayoutWei * 100n >= estTxCostWei * PROFIT_GATE_MIN_PCT;
  return {
    canPulse: true,
    availableTaxWei,
    projectedStrikeBnb,
    expectedReimburseWei,
    expectedBountyWei,
    expectedTotalPayoutWei,
    estTxCostWei,
    isProfitPositive,
  };
}

/**
 * Exact mirror of `SynapseFloorCreditBank.defaultAndBurn` surplus caller bounty calculation.
 * Strictly returns 0n for zero-debt Post-Quantum Vault Locks (`debtBNB == 0`) and enforces
 * both monotonic floor price and the >= 5% cash reserve ratio invariant.
 */
export function estimateDefaultAndBurnBountyWei(loan, telemetry) {
  if (!loan || !loan.active || !telemetry) return 0n;
  const col = BigInt(loan.collateralTokens || 0n);
  const debt = BigInt(loan.debtBNB || 0n);
  if (debt === 0n) return 0n; // Zero-debt PQ Vault Lock: immune to defaultAndBurn!

  const floorBefore = BigInt(telemetry.floorPriceWei || 0n);
  const floorReserve = BigInt(telemetry.floorReserve || 0n);
  const totalDebt = BigInt(telemetry.totalActiveDebt || 0n);
  const effCirc = BigInt(telemetry.effectiveCirc || 0n);
  if (col === 0n || floorBefore === 0n) return 0n;

  const impliedVal = (col * floorBefore) / 10n ** 18n;
  if (impliedVal <= debt) return 0n;

  const surplus = impliedVal - debt;
  let bounty = (surplus * DEFAULT_CALLER_SURPLUS_BPS) / 10_000n;
  if (bounty > MAX_DEFAULT_BOUNTY_WEI) bounty = MAX_DEFAULT_BOUNTY_WEI;
  if (bounty > floorReserve) bounty = floorReserve;

  const effAfter = effCirc > col ? effCirc - col : 0n;
  if (effAfter > 0n && bounty > 0n) {
    const remainingDebt = totalDebt > debt ? totalDebt - debt : 0n;
    const candReserve = floorReserve - bounty;
    const candBacking = candReserve + remainingDebt;
    const candFloor = (candBacking * 10n ** 18n) / effAfter;
    if (candFloor < floorBefore || candReserve * 10_000n < candBacking * MIN_RESERVE_RATIO_BPS) {
      return 0n;
    }
  }
  return bounty;
}

/**
 * Exact mirror of `NeuroQuantumFlapVaultV3.recycleStaleAuction()` gas-tank reimbursement
 * (`_reimburseFromGasTankOnly(gasStart, 55_000, 0.001 ether, 115)` paying 115% of effGas * (gasUsed + 55k)).
 */
export function estimateRecycleStaleAuctionPayoutWei(
  telemetry,
  estGasUsed = EST_RECYCLE_AUCTION_GAS_USED,
  gasPriceWei = BSC_DEFAULT_MIN_GAS_WEI,
  baseFeeWei = 0n,
) {
  if (!telemetry || !telemetry.bound) return 0n;
  const unsynced = computeVaultUnsyncedTaxWei(telemetry);
  let projGasTank = BigInt(telemetry.gasTank || 0n);
  if (unsynced > 0n) {
    const researchShare = (unsynced * RESEARCH_FUND_BPS) / 10_000n;
    const protocolNet = unsynced - researchShare;
    const gShare = (protocolNet * GAS_TANK_TAX_BPS) / 10_000n;
    const gRoom = projGasTank < MAX_GAS_TANK_WEI ? MAX_GAS_TANK_WEI - projGasTank : 0n;
    projGasTank += gShare < gRoom ? gShare : gRoom;
  }
  if (projGasTank === 0n) return 0n;

  const gp = BigInt(gasPriceWei || BSC_DEFAULT_MIN_GAS_WEI);
  const dynCap = computeDynamicReimburseGasCapWei(baseFeeWei);
  const effGas = gp < dynCap ? gp : dynCap;
  let paid = ((BigInt(estGasUsed) + RECYCLE_REIMBURSE_OVERHEAD) * effGas * RECYCLE_REIMBURSE_PCT) / 100n;
  if (paid > MAX_RECYCLE_REIMBURSE_WEI) paid = MAX_RECYCLE_REIMBURSE_WEI;
  if (paid > projGasTank) paid = projGasTank;
  return paid;
}

/**
 * Exact mirror of `NeuroQuantumFlapVaultV3.pokeOracle()` gas-tank reimbursement:
 * ONLY pays when Stage-2 confirmation triggers (`stage2Confirmed == true`, i.e.,
 * `emaObsBlock + 6 <= block.number <= emaObsBlock + 32` in the same direction),
 * deviation >= 15%, `block.number > lastOracleBlock`, `block.number >= lastPaidPokeBlock + 20`,
 * and `gasTankWei > 0`, paying 100% of bounded `(gasUsed + 45_000) * effGas` capped at `0.0005 BNB`.
 * Strictly returns 0n during Stage-1 observation arming or waiting blocks.
 */
export function estimatePokeOraclePayoutWei(
  snapshot,
  estGasUsed = EST_POKE_ORACLE_GAS_USED,
  gasPriceWei = BSC_DEFAULT_MIN_GAS_WEI,
) {
  const t = snapshot?.telemetry;
  if (!t || !t.bound) return 0n;
  const gasTank = BigInt(t.gasTank || 0n);
  if (gasTank === 0n) return 0n;

  // Stage-1 arming & waiting blocks NEVER receive gas-tank reimbursement on-chain
  const twoStage = resolveOracleTwoStageStatus(snapshot);
  if (!twoStage.readyForStage2) return 0n;

  const devBps = computeEmaDeviationBps(t.spotPriceWei, t.emaPrice);
  if (devBps < ORACLE_POKE_DEV_BPS) return 0n;

  const curBlock = Number(snapshot?.blockNumber || 0);
  const lastOracleBlock = Number(snapshot?.lastOracleBlock || 0);
  const lastPaidPokeBlock = Number(snapshot?.lastPaidPokeBlock || 0);
  if (curBlock > 0 && lastOracleBlock > 0 && curBlock <= lastOracleBlock) return 0n;
  if (curBlock > 0 && lastPaidPokeBlock > 0 && curBlock < lastPaidPokeBlock + ORACLE_POKE_PAID_COOLDOWN_BLOCKS) {
    return 0n;
  }

  const gp = BigInt(gasPriceWei || snapshot?.gasPriceWei || BSC_DEFAULT_MIN_GAS_WEI);
  const dynCap = computeDynamicReimburseGasCapWei(snapshot?.baseFeeWei || 0n);
  const effGas = gp < dynCap ? gp : dynCap;
  let paid = ((BigInt(estGasUsed) + POKE_REIMBURSE_OVERHEAD) * effGas * POKE_REIMBURSE_PCT) / 100n;
  if (paid > MAX_POKE_REIMBURSE_WEI) paid = MAX_POKE_REIMBURSE_WEI;
  if (paid > gasTank) paid = gasTank;
  return paid;
}

export function computeProjectedAuctionFreeWei(telemetry) {
  if (!telemetry) return 0n;
  const unsynced = computeVaultUnsyncedTaxWei(telemetry);
  let proj = BigInt(telemetry.auctionFree || 0n);
  if (unsynced > 0n) {
    const researchShare = (unsynced * RESEARCH_FUND_BPS) / 10_000n;
    const protocolNet = unsynced - researchShare;
    let burnSplit = BigInt(telemetry.burnSplitBps ?? 6500);
    if (burnSplit < 5000n) burnSplit = 5000n;
    if (burnSplit > 7500n) burnSplit = 7500n;
    const burnShare = (protocolNet * burnSplit) / 10_000n;
    proj += (burnShare * AUCTION_SHARE_OF_BURN_BPS) / 10_000n;
  }
  return proj;
}

// ---------------------------------------------------------------------------
// OS Exclusive PID Lock & Wakeable Sleeper
// ---------------------------------------------------------------------------
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function acquireKeeperProcessLock(lockFile = DEFAULT_KEEPER_LOCK_FILE) {
  const abs = path.resolve(lockFile);
  fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 });

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(abs, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + '\n', 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return abs;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      const existing = loadJsonIfExists(abs, null);
      const holderPid = Number(existing?.pid || 0);
      if (holderPid && holderPid !== process.pid && isPidAlive(holderPid)) {
        throw new Error(`Keeper process lock active (pid=${holderPid}, file=${abs}); refusing dual instance`);
      }
      try {
        fs.unlinkSync(abs);
      } catch {}
    }
  }
  throw new Error(`Failed to acquire keeper process lock: ${abs}`);
}

export function releaseKeeperProcessLock(lockFile = DEFAULT_KEEPER_LOCK_FILE) {
  try {
    const abs = path.resolve(lockFile);
    const existing = loadJsonIfExists(abs, null);
    if (!existing || Number(existing.pid) === process.pid) {
      fs.unlinkSync(abs);
    }
  } catch {}
}

export function createWakeableSleeper() {
  let pendingWake = false;
  let roundInFlight = false;
  let timer = null;
  let resolver = null;

  return {
    beginRound() {
      roundInFlight = true;
    },
    endRound() {
      roundInFlight = false;
    },
    wake() {
      pendingWake = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (resolver) {
        const fn = resolver;
        resolver = null;
        fn('woken');
      }
    },
    sleep(ms) {
      const waitMs = clampPollIntervalMs(ms);
      if (pendingWake && !roundInFlight) {
        pendingWake = false;
        return Promise.resolve('immediate');
      }
      return new Promise((resolve) => {
        resolver = resolve;
        timer = setTimeout(() => {
          timer = null;
          resolver = null;
          pendingWake = false;
          resolve('timeout');
        }, waitMs);
      });
    },
    hasPendingWake() {
      return pendingWake;
    },
  };
}

// ---------------------------------------------------------------------------
// State Persistence, In-Flight Tracking & Monotonic Profit Ledger
// ---------------------------------------------------------------------------
export function loadKeeperState(stateFile = DEFAULT_KEEPER_STATE_FILE) {
  return loadJsonIfExists(stateFile, {
    schemaVersion: 3,
    rounds: 0,
    minBlockNumber: 0,
    lastPulseSec: 0,
    lastOraclePokeSec: 0,
    lastScannedLoanId: 0,
    knownActiveLoanIds: [],
    consecutiveErrors: 0,
    lastRoundAt: null,
    lastPlan: null,
    inFlight: null,
    lowGasPaused: false,
    profitLedger: {
      txsSettled: 0,
      totalGasPaidWei: '0',
      totalPayoutReceivedWei: '0',
      realizedNetProfitWei: '0',
      realizedNetProfitBnb: '0.0',
      recent: [],
    },
    signedIntents: [],
    broadcastHistory: [],
  });
}

export function persistSignedIntentBeforeBroadcast(stateFile, state, intentRecord) {
  const next = {
    ...state,
    signedIntents: [...(state.signedIntents || []).slice(-49), redactSecrets(intentRecord)],
  };
  atomicWriteJson(stateFile, next, 0o600);
  return next;
}

export function recordProfitSettlement(
  state,
  { txHash, actionName, gasPaidWei, payoutReceivedWei, balanceBeforeWei, balanceAfterWei },
) {
  const prev = state.profitLedger || {
    txsSettled: 0,
    totalGasPaidWei: '0',
    totalPayoutReceivedWei: '0',
    realizedNetProfitWei: '0',
    recent: [],
  };
  const paid = BigInt(gasPaidWei || 0n);
  const recv = BigInt(payoutReceivedWei || 0n);
  const net = recv - paid;
  const totalPaid = BigInt(prev.totalGasPaidWei || '0') + paid;
  const totalRecv = BigInt(prev.totalPayoutReceivedWei || '0') + recv;
  const totalNet = totalRecv - totalPaid;

  return {
    ...state,
    profitLedger: {
      txsSettled: Number(prev.txsSettled || 0) + 1,
      totalGasPaidWei: totalPaid.toString(),
      totalPayoutReceivedWei: totalRecv.toString(),
      realizedNetProfitWei: totalNet.toString(),
      realizedNetProfitBnb: ethers.formatEther(totalNet),
      recent: [
        ...(prev.recent || []).slice(-29),
        {
          at: new Date().toISOString(),
          txHash,
          actionName,
          gasPaidBnb: ethers.formatEther(paid),
          payoutReceivedBnb: ethers.formatEther(recv),
          netProfitBnb: ethers.formatEther(net),
          balanceBeforeBnb: balanceBeforeWei !== undefined ? ethers.formatEther(balanceBeforeWei) : null,
          balanceAfterBnb: balanceAfterWei !== undefined ? ethers.formatEther(balanceAfterWei) : null,
        },
      ],
    },
  };
}

export async function checkInFlightStatus(
  inFlight,
  rpcPool,
  nowMs = Date.now(),
  vaultArtifact = null,
  creditBankArtifact = null,
) {
  if (!inFlight || !inFlight.txHash) return { hold: false, cleared: false, reason: 'none' };
  try {
    const { result: receipt } = await rpcPool.call('eth_getTransactionReceipt', [inFlight.txHash]);
    if (receipt && receipt.blockNumber) {
      const gasUsed = BigInt(receipt.gasUsed || '0x0');
      const effPrice = BigInt(receipt.effectiveGasPrice || inFlight.gasPrice || '0x0');
      const gasPaidWei = gasUsed * effPrice;
      let payoutReceivedWei = 0n;
      const ifaces = [
        new ethers.Interface(vaultArtifact?.abi || VAULT_V3_MIN_ABI),
        new ethers.Interface(creditBankArtifact?.abi || CREDIT_BANK_MIN_ABI),
      ];
      if (Array.isArray(receipt.logs)) {
        for (const l of receipt.logs) {
          for (const iface of ifaces) {
            try {
              const p = iface.parseLog(l);
              if (p?.name === 'GasTankReimbursed') {
                payoutReceivedWei += BigInt(p.args.reimburseWei || 0n) + BigInt(p.args.bountyWei || 0n);
                break;
              } else if (p?.name === 'LoanDefaultedAndBurned') {
                payoutReceivedWei += BigInt(p.args.callerBountyWei || 0n);
                break;
              } else if (p?.name === 'StaleAuctionRecycled' || p?.name === 'OraclePoked') {
                payoutReceivedWei += BigInt(p.args.reimburseWei || 0n);
                break;
              }
            } catch {}
          }
        }
      }
      return {
        hold: false,
        cleared: true,
        mined: true,
        status: Number(BigInt(receipt.status || '0x0')),
        blockNumber: Number(BigInt(receipt.blockNumber)),
        gasPaidWei,
        payoutReceivedWei,
        reason: 'mined',
      };
    }
  } catch {}

  const ageMs = nowMs - Number(inFlight.sentAt || 0);
  if (ageMs < IN_FLIGHT_HOLD_MS) {
    return { hold: true, cleared: false, ageMs, reason: 'in_flight_unconfirmed_hold' };
  }
  return { hold: false, cleared: true, mined: false, ageMs, reason: 'in_flight_hold_expired' };
}

// ---------------------------------------------------------------------------
// Startup & Runtime Guards: Dev/Keeper Isolation, PQ Key Match, Low-Gas Brake
// ---------------------------------------------------------------------------
export async function assertNonDevKeeperWallet({
  rpcPool,
  vaultAddress,
  vaultArtifact = null,
  walletAddress,
  allowDevKeeper = false,
  requireLiveCheck = false,
}) {
  if (allowDevKeeper) {
    return { checked: false, isolated: true, override: true };
  }
  if (!vaultAddress || !ethers.isAddress(vaultAddress) || !walletAddress) {
    if (requireLiveCheck) {
      throw new Error(
        `Keeper fail-fast: live keeper requires valid deployed --vault address & wallet (got vault=${vaultAddress})`,
      );
    }
    return { checked: false, isolated: true };
  }
  const { result: code } = await rpcPool.call('eth_getCode', [ethers.getAddress(vaultAddress), 'latest']);
  if (!code || code.length <= 2) {
    if (requireLiveCheck) {
      throw new Error(`Keeper fail-fast: vault address ${vaultAddress} has NO on-chain bytecode on BSC (56)`);
    }
    return { checked: false, isolated: true };
  }
  const vaultIface = new ethers.Interface(vaultArtifact?.abi || VAULT_V3_MIN_ABI);
  const { result } = await rpcPool.call('eth_call', [
    { to: ethers.getAddress(vaultAddress), data: vaultIface.encodeFunctionData('bootstrapper', []) },
    'latest',
  ]);
  const bootstrapper = String(vaultIface.decodeFunctionResult('bootstrapper', result)[0] || '');
  if (bootstrapper && bootstrapper.toLowerCase() === String(walletAddress).toLowerCase()) {
    throw new Error(
      `Keeper isolation violation: refusing live Keeper on Dev/bootstrapper wallet ${walletAddress} (prevents Dev gas exhaustion & Dev-buy mislabeling). Use an isolated --key-file or pass --allow-dev-keeper.`,
    );
  }
  return { checked: true, isolated: true, bootstrapper };
}

export async function assertVaultPqVerifierKeyMatch({
  rpcPool,
  vaultAddress,
  vaultArtifact = null,
  pqIdentity,
  urls = null,
}) {
  if (!pqIdentity?.mlPubKeyHash) {
    throw new Error('PQ fail-fast: pqIdentity missing mlPubKeyHash');
  }
  const vaultIface = new ethers.Interface(vaultArtifact?.abi || VAULT_V3_MIN_ABI);
  const pqIface = new ethers.Interface(PQ_VERIFIER_MIN_ABI);
  const { result: pqRes } = await rpcPool.call(
    'eth_call',
    [{ to: ethers.getAddress(vaultAddress), data: vaultIface.encodeFunctionData('pqVerifier', []) }, 'latest'],
    { urls },
  );
  const pqVerifierAddr = String(vaultIface.decodeFunctionResult('pqVerifier', pqRes)[0] || '');
  if (!pqVerifierAddr || pqVerifierAddr === ethers.ZeroAddress) {
    throw new Error('PQ fail-fast: vault.pqVerifier() returned zero address');
  }
  const { result: hashRes } = await rpcPool.call(
    'eth_call',
    [{ to: ethers.getAddress(pqVerifierAddr), data: pqIface.encodeFunctionData('mlPubKeyHash', []) }, 'latest'],
    { urls },
  );
  const onChainHash = String(pqIface.decodeFunctionResult('mlPubKeyHash', hashRes)[0] || '');
  if (!onChainHash || onChainHash.toLowerCase() !== String(pqIdentity.mlPubKeyHash).toLowerCase()) {
    throw new Error(
      `PQ fail-fast: on-chain DualPQHookeVerifier.mlPubKeyHash() (${onChainHash}) != local --pq-file (${pqIdentity.mlPubKeyHash})`,
    );
  }
  return { matched: true, pqVerifierAddr, mlPubKeyHash: onChainHash };
}

export async function checkKeeperGasBudget({
  keeperBnbWei,
  rpcPool,
  estimatedGasLimit = EST_PULSE_GAS_USED,
  liveGasPriceWei = null,
}) {
  const bal = BigInt(keeperBnbWei ?? 0n);
  const gasLimit = BigInt(estimatedGasLimit);
  const rawLiveGas =
    liveGasPriceWei !== null && liveGasPriceWei !== undefined
      ? BigInt(liveGasPriceWei)
      : (await getDynamicBscGasPrice(rpcPool)).liveGasPriceWei;

  const normalGasPriceWei = computeBscDynamicGasPriceWei(rawLiveGas, { emergency: false, multiplierBps: 12_000n });
  const normalCostWei = gasLimit * normalGasPriceWei;
  if (bal >= (normalCostWei * 115n) / 100n) {
    return {
      ok: true,
      lowGasPaused: false,
      emergencyGas: false,
      lowGasWarning: bal < LOW_GAS_WARN_BNB_WEI,
      gasPriceWei: normalGasPriceWei,
      estimatedCostWei: normalCostWei,
      keeperBnbWei: bal,
    };
  }

  const emergencyGasPriceWei = computeBscDynamicGasPriceWei(rawLiveGas, { emergency: true, multiplierBps: 10_500n });
  const emergencyCostWei = gasLimit * emergencyGasPriceWei;
  if (bal >= (emergencyCostWei * 105n) / 100n) {
    return {
      ok: true,
      lowGasPaused: false,
      emergencyGas: true,
      lowGasWarning: true,
      gasPriceWei: emergencyGasPriceWei,
      estimatedCostWei: emergencyCostWei,
      keeperBnbWei: bal,
    };
  }

  const neededWei = (emergencyCostWei * 105n) / 100n;
  return {
    ok: false,
    lowGasPaused: true,
    emergencyGas: true,
    lowGasWarning: true,
    gasPriceWei: emergencyGasPriceWei,
    estimatedCostWei: emergencyCostWei,
    keeperBnbWei: bal,
    neededBnbWei: neededWei,
    keeperBnb: ethers.formatEther(bal),
    neededBnb: ethers.formatEther(neededWei),
    reason: 'low_gas_paused',
  };
}

// ---------------------------------------------------------------------------
// Single-RPC Aggregated V3 Telemetry + CreditBank Loan Scan + Oracle Metadata
// ---------------------------------------------------------------------------
export async function readVaultTelemetrySnapshot({
  rpcPool,
  vaultAddress = '',
  creditBankAddress = '',
  vaultArtifact = null,
  creditBankArtifact = null,
  estPulseGasUsed = EST_PULSE_GAS_USED,
  requireLiveVault = false,
  minBlockNumber = 0,
  knownActiveLoanIds = [],
  lastScannedLoanId = 0,
  urls = null,
}) {
  const vaultIface = new ethers.Interface(vaultArtifact?.abi || VAULT_V3_MIN_ABI);
  const creditBankIface = new ethers.Interface(creditBankArtifact?.abi || CREDIT_BANK_MIN_ABI);
  const candidateUrls = urls && urls.length ? [...urls] : rpcPool.orderedUrls();

  let hasLiveVault = false;
  let pinnedUrl = candidateUrls[0];
  if (vaultAddress && ethers.isAddress(vaultAddress)) {
    const { result: code, url } = await rpcPool.call(
      'eth_getCode',
      [ethers.getAddress(vaultAddress), 'latest'],
      { urls: candidateUrls },
    );
    pinnedUrl = url;
    hasLiveVault = typeof code === 'string' && code.length > 2;
  }

  if (requireLiveVault && !hasLiveVault) {
    throw new Error(
      `Keeper fail-fast: live broadcast refuses simulated fallback; vault "${vaultAddress}" has no bytecode on BSC (56)`,
    );
  }

  if (!hasLiveVault) {
    const blk = await rpcPool.getLatestBlockMonotonic({ minBlockNumber, urls: candidateUrls });
    const gasInfo = await getDynamicBscGasPrice(rpcPool, { urls: [blk.url] });
    const dryTelemetry = {
      tokenAddr: ethers.ZeroAddress,
      bound: false,
      graduated: false,
      venue: DEX_VENUE.FLAP_CURVE,
      rawBalanceWei: 0n,
      pendingTax: 0n,
      auctionFree: 0n,
      auctionLocked: 0n,
      gatlingReserve: 0n,
      floorReserve: 0n,
      gasTank: 0n,
      totalActiveDebt: 0n,
      floorPriceWei: 0n,
      spotPriceWei: 0n,
      emaPrice: 0n,
      effectiveCirc: 0n,
      brainEpoch: 0,
      brainRegimeCode: 0,
      brainSynapseHash: ethers.ZeroHash,
      burnSplitBps: 6500,
      auctionDecayLambdaBps: 50,
      surgeAggressionBps: 12_000,
      antiMevMaxSlippageBps: 500,
      auctionActive: false,
      auctionReqTokens: 0n,
      researchFundReserve: 0n,
      researchTreasury: ethers.ZeroAddress,
    };
    return {
      source: 'dry-run-bsc-predeploy',
      blockNumber: blk.blockNumber,
      blockTimestamp: blk.blockTimestamp,
      baseFeeWei: blk.baseFeeWei,
      liveGasPriceWei: gasInfo.liveGasPriceWei,
      gasPriceWei: gasInfo.gasPriceWei,
      rpc: blk.url,
      vaultAddress: vaultAddress && ethers.isAddress(vaultAddress) ? ethers.getAddress(vaultAddress) : ethers.ZeroAddress,
      creditBankAddress:
        creditBankAddress && ethers.isAddress(creditBankAddress)
          ? ethers.getAddress(creditBankAddress)
          : ethers.ZeroAddress,
      graduatedV3Pool: ethers.ZeroAddress,
      graduatedV3Fee: 0,
      telemetry: dryTelemetry,
      pulsePreview: simulatePreviewPulsePayoutOffline(dryTelemetry, estPulseGasUsed, gasInfo.gasPriceWei, blk.baseFeeWei),
      auctionStartBlock: 0,
      lastOracleBlock: 0,
      emaObsBlock: 0,
      emaObsSpotWei: 0n,
      lastPaidPokeBlock: 0,
      nextLoanId: 1,
      activeLoans: [],
      zeroDebtPqVaultsSkipped: 0,
      scannedUpToLoanId: lastScannedLoanId,
    };
  }

  const addr = ethers.getAddress(vaultAddress);
  const orderedForBatch = [pinnedUrl, ...candidateUrls.filter((u) => u !== pinnedUrl)];
  let lastErr;

  for (const url of orderedForBatch) {
    try {
      const single = [url];
      const [blk, gasInfo, telRes, cbAddrRes] = await Promise.all([
        rpcPool.getLatestBlockMonotonic({ minBlockNumber, urls: single }),
        getDynamicBscGasPrice(rpcPool, { urls: single }),
        rpcPool.call('eth_call', [{ to: addr, data: vaultIface.encodeFunctionData('vaultTelemetry', []) }, 'latest'], {
          urls: single,
        }),
        creditBankAddress && ethers.isAddress(creditBankAddress)
          ? Promise.resolve(null)
          : rpcPool
              .call('eth_call', [{ to: addr, data: vaultIface.encodeFunctionData('creditBank', []) }, 'latest'], {
                urls: single,
              })
              .catch(() => null),
      ]);

      const resolvedCreditBank =
        creditBankAddress && ethers.isAddress(creditBankAddress)
          ? ethers.getAddress(creditBankAddress)
          : cbAddrRes?.result
            ? ethers.getAddress(String(vaultIface.decodeFunctionResult('creditBank', cbAddrRes.result)[0]))
            : ethers.ZeroAddress;

      const t = vaultIface.decodeFunctionResult('vaultTelemetry', telRes.result)[0];
      const telemetry = {
        tokenAddr: ethers.getAddress(t.tokenAddr),
        bound: Boolean(t.bound),
        graduated: Boolean(t.graduated),
        venue: Number(t.venue ?? (t.graduated ? DEX_VENUE.PANCAKE_V2 : DEX_VENUE.FLAP_CURVE)),
        rawBalanceWei: BigInt(t.rawBalanceWei),
        pendingTax: BigInt(t.pendingTax),
        auctionFree: BigInt(t.auctionFree),
        auctionLocked: BigInt(t.auctionLocked),
        gatlingReserve: BigInt(t.gatlingReserve),
        floorReserve: BigInt(t.floorReserve),
        gasTank: BigInt(t.gasTank),
        totalActiveDebt: BigInt(t.totalActiveDebt),
        floorPriceWei: BigInt(t.floorPriceWei),
        spotPriceWei: BigInt(t.spotPriceWei),
        emaPrice: BigInt(t.emaPrice),
        effectiveCirc: BigInt(t.effectiveCirc),
        brainEpoch: Number(t.brainEpoch),
        brainRegimeCode: Number(t.brainRegimeCode ?? 0),
        brainSynapseHash: String(t.brainSynapseHash),
        burnSplitBps: Number(t.burnSplitBps),
        auctionDecayLambdaBps: Number(t.auctionDecayLambdaBps),
        surgeAggressionBps: Number(t.surgeAggressionBps),
        antiMevMaxSlippageBps: Number(t.antiMevMaxSlippageBps),
        auctionActive: Boolean(t.auctionActive),
        auctionReqTokens: BigInt(t.auctionReqTokens),
        researchFundReserve: BigInt(t.researchFundReserve ?? 0n),
        researchTreasury: t.researchTreasury ? ethers.getAddress(t.researchTreasury) : ethers.ZeroAddress,
      };

      const devBps = computeEmaDeviationBps(telemetry.spotPriceWei, telemetry.emaPrice);
      const needOracleMeta = devBps >= ORACLE_TWO_STAGE_DEV_BPS || telemetry.spotPriceWei > telemetry.emaPrice;
      const needV3PoolMeta = telemetry.venue === DEX_VENUE.PANCAKE_V3;

      const [
        prevRes,
        activeAuctionRes,
        nextLoanRes,
        lastOracleBlkRes,
        emaObsBlkRes,
        emaObsSpotRes,
        lastPaidPokeRes,
        v3PoolRes,
        v3FeeRes,
      ] = await Promise.all([
        rpcPool.call(
          'eth_call',
          [
            {
              to: addr,
              data: vaultIface.encodeFunctionData('previewPulsePayout', [BigInt(estPulseGasUsed), gasInfo.gasPriceWei]),
            },
            'latest',
          ],
          { urls: single },
        ),
        telemetry.auctionActive
          ? rpcPool
              .call('eth_call', [{ to: addr, data: vaultIface.encodeFunctionData('activeAuction', []) }, 'latest'], {
                urls: single,
              })
              .catch(() => null)
          : Promise.resolve(null),
        resolvedCreditBank !== ethers.ZeroAddress
          ? rpcPool
              .call(
                'eth_call',
                [{ to: resolvedCreditBank, data: creditBankIface.encodeFunctionData('nextLoanId', []) }, 'latest'],
                { urls: single },
              )
              .catch(() => null)
          : Promise.resolve(null),
        needOracleMeta
          ? rpcPool
              .call('eth_call', [{ to: addr, data: vaultIface.encodeFunctionData('lastOracleBlock', []) }, 'latest'], {
                urls: single,
              })
              .catch(() => null)
          : Promise.resolve(null),
        needOracleMeta
          ? rpcPool
              .call('eth_call', [{ to: addr, data: vaultIface.encodeFunctionData('emaObsBlock', []) }, 'latest'], {
                urls: single,
              })
              .catch(() => null)
          : Promise.resolve(null),
        needOracleMeta
          ? rpcPool
              .call('eth_call', [{ to: addr, data: vaultIface.encodeFunctionData('emaObsSpotWei', []) }, 'latest'], {
                urls: single,
              })
              .catch(() => null)
          : Promise.resolve(null),
        needOracleMeta
          ? rpcPool
              .call('eth_call', [{ to: addr, data: vaultIface.encodeFunctionData('lastPaidPokeBlock', []) }, 'latest'], {
                urls: single,
              })
              .catch(() => null)
          : Promise.resolve(null),
        needV3PoolMeta
          ? rpcPool
              .call('eth_call', [{ to: addr, data: vaultIface.encodeFunctionData('graduatedV3Pool', []) }, 'latest'], {
                urls: single,
              })
              .catch(() => null)
          : Promise.resolve(null),
        needV3PoolMeta
          ? rpcPool
              .call('eth_call', [{ to: addr, data: vaultIface.encodeFunctionData('graduatedV3Fee', []) }, 'latest'], {
                urls: single,
              })
              .catch(() => null)
          : Promise.resolve(null),
      ]);

      const pvDecoded = vaultIface.decodeFunctionResult('previewPulsePayout', prevRes.result);
      const pv = pvDecoded.length === 1 && pvDecoded[0] && typeof pvDecoded[0] === 'object' ? pvDecoded[0] : pvDecoded;
      const pulsePreview = {
        canPulse: Boolean(pv.canPulse ?? pv[0]),
        availableTaxWei: BigInt(pv.availableTaxWei ?? pv[1]),
        projectedStrikeBnb: BigInt(pv.projectedStrikeBnb ?? pv[2]),
        expectedReimburseWei: BigInt(pv.expectedReimburseWei ?? pv[3]),
        expectedBountyWei: BigInt(pv.expectedBountyWei ?? pv[4]),
        expectedTotalPayoutWei: BigInt(pv.expectedTotalPayoutWei ?? pv[5]),
        estTxCostWei: BigInt(pv.estTxCostWei ?? pv[6]),
        isProfitPositive: Boolean(pv.isProfitPositive ?? pv[7]),
      };

      let auctionStartBlock = 0;
      if (activeAuctionRes?.result) {
        const auc = vaultIface.decodeFunctionResult('activeAuction', activeAuctionRes.result);
        auctionStartBlock = Number(auc.startBlock ?? auc[1] ?? 0);
      }

      const lastOracleBlock = lastOracleBlkRes?.result
        ? Number(vaultIface.decodeFunctionResult('lastOracleBlock', lastOracleBlkRes.result)[0])
        : 0;
      const emaObsBlock = emaObsBlkRes?.result
        ? Number(vaultIface.decodeFunctionResult('emaObsBlock', emaObsBlkRes.result)[0])
        : 0;
      const emaObsSpotWei = emaObsSpotRes?.result
        ? BigInt(vaultIface.decodeFunctionResult('emaObsSpotWei', emaObsSpotRes.result)[0])
        : 0n;
      const lastPaidPokeBlock = lastPaidPokeRes?.result
        ? Number(vaultIface.decodeFunctionResult('lastPaidPokeBlock', lastPaidPokeRes.result)[0])
        : 0;
      const graduatedV3Pool = v3PoolRes?.result
        ? ethers.getAddress(String(vaultIface.decodeFunctionResult('graduatedV3Pool', v3PoolRes.result)[0]))
        : ethers.ZeroAddress;
      const graduatedV3Fee = v3FeeRes?.result
        ? Number(vaultIface.decodeFunctionResult('graduatedV3Fee', v3FeeRes.result)[0])
        : 0;

      // Bounded incremental loan scan directly from SynapseFloorCreditBank (strictly skips debtBNB == 0 PQ Vault Locks!)
      const nextLoanId = nextLoanRes?.result
        ? Number(creditBankIface.decodeFunctionResult('nextLoanId', nextLoanRes.result)[0])
        : 1;
      const idsToCheck = new Set((knownActiveLoanIds || []).map(Number).filter((n) => n >= 1 && n < nextLoanId));
      const scanStart = Math.max(1, Number(lastScannedLoanId || 0) + 1);
      const scanEnd = Math.min(nextLoanId - 1, scanStart + MAX_LOAN_SCAN_PER_CYCLE - 1);
      for (let id = scanStart; id <= scanEnd; id++) idsToCheck.add(id);

      const activeLoans = [];
      let zeroDebtPqVaultsSkipped = 0;
      if (resolvedCreditBank !== ethers.ZeroAddress && idsToCheck.size > 0) {
        const loanChecks = await Promise.all(
          [...idsToCheck].slice(0, MAX_LOAN_SCAN_PER_CYCLE).map(async (loanId) => {
            try {
              const lr = await rpcPool.call(
                'eth_call',
                [{ to: resolvedCreditBank, data: creditBankIface.encodeFunctionData('loans', [BigInt(loanId)]) }, 'latest'],
                { urls: single },
              );
              const l = creditBankIface.decodeFunctionResult('loans', lr.result);
              return {
                loanId,
                borrower: ethers.getAddress(l.borrower ?? l[0]),
                collateralTokens: BigInt(l.collateralTokens ?? l[1]),
                debtBNB: BigInt(l.debtBNB ?? l[2]),
                openedAt: Number(l.openedAt ?? l[3]),
                maturity: Number(l.maturity ?? l[4]),
                active: Boolean(l.active ?? l[5]),
                pqUnlockPubKeyHash: String(l.pqUnlockPubKeyHash ?? l[6] ?? ethers.ZeroHash),
              };
            } catch {
              return null;
            }
          }),
        );
        for (const row of loanChecks) {
          if (!row || !row.active) continue;
          if (row.debtBNB === 0n) {
            zeroDebtPqVaultsSkipped += 1;
            continue;
          }
          activeLoans.push(row);
        }
      }

      rpcPool.setPreferredUrl(url);
      return {
        source: 'live-vault',
        blockNumber: blk.blockNumber,
        blockTimestamp: blk.blockTimestamp,
        baseFeeWei: blk.baseFeeWei,
        liveGasPriceWei: gasInfo.liveGasPriceWei,
        gasPriceWei: gasInfo.gasPriceWei,
        rpc: url,
        vaultAddress: addr,
        creditBankAddress: resolvedCreditBank,
        graduatedV3Pool,
        graduatedV3Fee,
        telemetry,
        pulsePreview,
        auctionStartBlock,
        lastOracleBlock,
        emaObsBlock,
        emaObsSpotWei,
        lastPaidPokeBlock,
        nextLoanId,
        activeLoans,
        zeroDebtPqVaultsSkipped,
        scannedUpToLoanId: Math.max(Number(lastScannedLoanId || 0), scanEnd),
      };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------------------
// Deterministic Multi-Action Profit-Gated V3 Keeper Planner
//   Priorities:
//     1) creditBank.defaultAndBurn (overdue debt-bearing loans ONLY; skips debtBNB == 0 PQ locks)
//     2) vault.pulseNeuralBurn / pulseNeuralBurnPQ (plus two-stage pokeOracle rally unlock)
//     3) vault.recycleStaleAuction (STALE_AUCTION_BLOCKS = 400, directly gas-tank reimbursed!)
//     4) vault.pokeOracle (deviation >= 15%, directly gas-tank reimbursed + two-stage catch-up!)
//     5) vault.openBurnAuction (strictly profit-gated)
// ---------------------------------------------------------------------------
export function evaluateKeeperPlan(
  snapshot,
  {
    nowSec = Math.floor(Date.now() / 1000),
    lastPulseSec = 0,
    lastOraclePokeSec = 0,
    pulseCooldownSec = DEFAULT_PULSE_COOLDOWN_SEC,
    oraclePokeCooldownSec = ORACLE_POKE_COOLDOWN_SEC,
    usePq = false,
    realizedNetProfitWei = 0n,
    allowSurplusFundedAuction = false,
    allowSurplusFundedMaintenance = false,
    maxRounds = 2,
    gasPriceWei = null,
  } = {},
) {
  const t = snapshot?.telemetry;
  if (!snapshot || !t || !t.bound || !t.tokenAddr || t.tokenAddr === ethers.ZeroAddress) {
    return {
      shouldFire: false,
      actionName: 'WAIT_UNBOUND',
      profitGate: null,
      reason: 'vault unbound or invalid token',
    };
  }

  const effectiveGasPrice = BigInt(gasPriceWei ?? snapshot.gasPriceWei ?? BSC_DEFAULT_MIN_GAS_WEI);
  const rejectedCandidates = [];

  // 1) Overdue Debt-Bearing Loan Default-and-Burn on SynapseFloorCreditBank
  //    Strictly skips zero-debt Post-Quantum Vault Locks (`debtBNB === 0n`)!
  const overdueLoans = (snapshot.activeLoans || [])
    .filter((l) => l && l.active && BigInt(l.debtBNB || 0n) > 0n && nowSec > Number(l.maturity))
    .map((l) => ({
      loan: l,
      expectedBountyWei: estimateDefaultAndBurnBountyWei(l, t),
    }))
    .sort((a, b) => (b.expectedBountyWei > a.expectedBountyWei ? 1 : b.expectedBountyWei < a.expectedBountyWei ? -1 : 0));

  for (const cand of overdueLoans) {
    const estGasLimit = (EST_DEFAULT_BURN_GAS_USED * GAS_LIMIT_BUFFER_BPS) / 10_000n;
    const gate = evaluateProfitGate({
      actionName: 'DEFAULT_AND_BURN',
      expectedPayoutWei: cand.expectedBountyWei,
      estGasLimit,
      gasPriceWei: effectiveGasPrice,
    });
    if (gate.allow) {
      return {
        shouldFire: true,
        actionName: 'DEFAULT_AND_BURN',
        targetContract: 'SynapseFloorCreditBank',
        loanId: cand.loan.loanId,
        expectedPayoutWei: cand.expectedBountyWei,
        estGasLimit,
        gasPriceWei: effectiveGasPrice,
        profitGate: gate,
        reason: `overdue creditBank loan #${cand.loan.loanId} bounty ${ethers.formatEther(cand.expectedBountyWei)} BNB >= 115% txCost`,
      };
    }
    rejectedCandidates.push({
      actionName: 'DEFAULT_AND_BURN',
      loanId: cand.loan.loanId,
      reason: gate.reason,
      profitGate: gate,
    });
  }

  // 2) Recursive Neural Buyback-Burn (`pulseNeuralBurn` / `pulseNeuralBurnPQ`, auto-opens CGDA auction!)
  const cooldownReady = !lastPulseSec || nowSec >= Number(lastPulseSec) + Number(pulseCooldownSec);
  const pulseGasUsed = usePq ? EST_PULSE_PQ_GAS_USED : EST_PULSE_GAS_USED;
  const pulseEstGasLimit = (pulseGasUsed * GAS_LIMIT_BUFFER_BPS) / 10_000n;
  const preview =
    snapshot.pulsePreview ||
    simulatePreviewPulsePayoutOffline(t, pulseGasUsed, effectiveGasPrice, snapshot.baseFeeWei || 0n);
  const twoStage = resolveOracleTwoStageStatus(snapshot);

  if (preview.canPulse && cooldownReady) {
    const slipBps = BigInt(t.antiMevMaxSlippageBps || 500);
    const rallyLimitWei =
      t.emaPrice > 0n ? (t.emaPrice * (10_000n + (slipBps > 50n ? slipBps - 50n : slipBps))) / 10_000n : 0n;
    const blockedByUpsideEma = t.emaPrice > 0n && t.spotPriceWei > rallyLimitWei;

    if (blockedByUpsideEma && twoStage.stage !== 'WAITING_STAGE2_BLOCKS') {
      const pokeGasLimit = (EST_POKE_ORACLE_GAS_USED * GAS_LIMIT_BUFFER_BPS) / 10_000n;
      const directPokePayoutWei =
        snapshot.pokeDirectPayoutWei !== undefined
          ? BigInt(snapshot.pokeDirectPayoutWei)
          : estimatePokeOraclePayoutWei(snapshot, EST_POKE_ORACLE_GAS_USED, effectiveGasPrice);

      // 2a) Check direct gas-tank reimbursed Stage-2 pokeOracle() first (100% bounded gas, 20-block cooldown)
      const directPokeGate = evaluateProfitGate({
        actionName: 'POKE_ORACLE',
        expectedPayoutWei: directPokePayoutWei,
        estGasLimit: pokeGasLimit,
        gasPriceWei: effectiveGasPrice,
      });
      if (directPokeGate.allow) {
        return {
          shouldFire: true,
          actionName: 'POKE_ORACLE',
          targetContract: 'NeuroQuantumFlapVaultV3',
          oracleStage: twoStage.stage,
          emaDeviationBps: twoStage.deviationBps,
          expectedPayoutWei: directPokePayoutWei,
          estGasLimit: pokeGasLimit,
          gasPriceWei: effectiveGasPrice,
          profitGate: directPokeGate,
          reason: `reimbursed Stage-2 pokeOracle (${twoStage.stage}, dev=${twoStage.deviationBps}bps) unlocks rally pulse`,
        };
      }

      // 2b) Stage-1 (or cooldown-limited Stage-2) rally unlock:
      //     Authorized when unlocked pulseNeuralBurn payout covers >= 115% of ALL required two-stage pokes + pulse gas!
      //     Each Stage-1 (+5%) + Stage-2 (up to 4x 5%, anchor clears) pair covers 1.05^5 ~= 1.2763x.
      const ratio = Number(t.spotPriceWei) / Math.max(1, Number(rallyLimitWei));
      const stage2Jump = Math.pow(1.05, ORACLE_TWO_STAGE_MAX_STEPS); // 1.05^4 ~= 1.2155x
      const pairJump = Math.pow(1.05, ORACLE_TWO_STAGE_MAX_STEPS + 1); // 1.05^5 ~= 1.2763x
      let pokesNeededCount = 1;
      if (twoStage.readyForStage2) {
        const remRatio = ratio / stage2Jump;
        pokesNeededCount =
          remRatio <= 1.0 ? 1 : 1 + 2 * Math.ceil(Math.log(Math.max(1.0001, remRatio)) / Math.log(pairJump));
      } else {
        pokesNeededCount = 2 * Math.max(1, Math.ceil(Math.log(Math.max(1.0001, ratio)) / Math.log(pairJump)));
      }
      const pokesNeeded = BigInt(Math.max(1, Math.min(20, pokesNeededCount)));
      const combinedCostWei = (pokesNeeded * pokeGasLimit + pulseEstGasLimit) * effectiveGasPrice;
      const unlockedNetProfitOk = preview.expectedTotalPayoutWei * 100n >= combinedCostWei * PROFIT_GATE_MIN_PCT;
      if (unlockedNetProfitOk) {
        return {
          shouldFire: true,
          actionName: 'POKE_ORACLE',
          targetContract: 'NeuroQuantumFlapVaultV3',
          oracleStage: twoStage.stage,
          emaDeviationBps: twoStage.deviationBps,
          pokesNeeded: Number(pokesNeeded),
          pulseEstGasLimit,
          expectedPayoutWei: directPokePayoutWei,
          unlockedPulsePayoutWei: preview.expectedTotalPayoutWei,
          estGasLimit: pokeGasLimit,
          gasPriceWei: effectiveGasPrice,
          profitGate: {
            allow: true,
            fundedBySurplus: false,
            mode: 'unlocked_pulse_net_profit',
            txCostWei: pokeGasLimit * effectiveGasPrice,
            combinedCostWei,
            expectedPayoutWei: directPokePayoutWei,
            unlockedPulsePayoutWei: preview.expectedTotalPayoutWei,
            profitRatioPct:
              combinedCostWei > 0n ? Number((preview.expectedTotalPayoutWei * 10_000n) / combinedCostWei) / 100 : Infinity,
            reason: `unlocked pulse payout ${ethers.formatEther(preview.expectedTotalPayoutWei)} BNB >= 115% of ${pokesNeeded} two-stage pokes + pulse cost`,
          },
          reason: `spot > emaPrice + ${slipBps}bps (${twoStage.stage}, ~${pokesNeeded} pokes needed); advancing oracle to unlock profitable pulse`,
        };
      }
    }

    const gate = evaluateProfitGate({
      actionName: usePq ? 'PULSE_NEURAL_BURN_PQ' : 'PULSE_NEURAL_BURN',
      expectedPayoutWei: preview.expectedTotalPayoutWei,
      estGasLimit: pulseEstGasLimit,
      gasPriceWei: effectiveGasPrice,
    });
    if (gate.allow && !blockedByUpsideEma) {
      return {
        shouldFire: true,
        actionName: usePq ? 'PULSE_NEURAL_BURN_PQ' : 'PULSE_NEURAL_BURN',
        targetContract: 'NeuroQuantumFlapVaultV3',
        venue: Number(t.venue ?? (t.graduated ? DEX_VENUE.PANCAKE_V2 : DEX_VENUE.FLAP_CURVE)),
        usePq: Boolean(usePq),
        maxRounds: Math.max(1, Math.min(4, Number(maxRounds) || 2)),
        projectedStrikeBnb: preview.projectedStrikeBnb,
        expectedPayoutWei: preview.expectedTotalPayoutWei,
        estGasLimit: pulseEstGasLimit,
        gasPriceWei: effectiveGasPrice,
        profitGate: gate,
        reason: `pulseNeuralBurn payout ${ethers.formatEther(preview.expectedTotalPayoutWei)} BNB >= 115% txCost (strike=${ethers.formatEther(preview.projectedStrikeBnb)} BNB)`,
      };
    }
    rejectedCandidates.push({
      actionName: 'PULSE_NEURAL_BURN',
      reason: blockedByUpsideEma
        ? twoStage.stage === 'WAITING_STAGE2_BLOCKS'
          ? `waiting_${twoStage.blocksUntilStage2}_blocks_for_stage2_oracle_confirm`
          : 'ema_oracle_behind_rally_awaiting_poke'
        : gate.reason,
      profitGate: gate,
    });
  }

  // 3) Incentivized Stale CGDA Auction Recovery (`recycleStaleAuction`, STALE_AUCTION_BLOCKS = 400)
  const auctionStartBlock = Number(snapshot.auctionStartBlock || 0);
  const auctionAgeBlocks =
    t.auctionActive && auctionStartBlock > 0 && snapshot.blockNumber >= auctionStartBlock
      ? snapshot.blockNumber - auctionStartBlock
      : 0;
  if (t.auctionActive && auctionStartBlock > 0 && auctionAgeBlocks >= STALE_AUCTION_BLOCKS) {
    const recycleGasLimit = (EST_RECYCLE_AUCTION_GAS_USED * GAS_LIMIT_BUFFER_BPS) / 10_000n;
    const directRecyclePayoutWei =
      snapshot.recycleDirectPayoutWei !== undefined
        ? BigInt(snapshot.recycleDirectPayoutWei)
        : estimateRecycleStaleAuctionPayoutWei(t, EST_RECYCLE_AUCTION_GAS_USED, effectiveGasPrice, snapshot.baseFeeWei || 0n);
    const gate = evaluateProfitGate({
      actionName: 'RECYCLE_STALE_AUCTION',
      expectedPayoutWei: directRecyclePayoutWei,
      estGasLimit: recycleGasLimit,
      gasPriceWei: effectiveGasPrice,
      realizedNetProfitWei,
      allowSurplusFundedAuction,
      allowSurplusFundedMaintenance: allowSurplusFundedMaintenance || allowSurplusFundedAuction,
    });
    if (gate.allow) {
      return {
        shouldFire: true,
        actionName: 'RECYCLE_STALE_AUCTION',
        targetContract: 'NeuroQuantumFlapVaultV3',
        auctionAgeBlocks,
        expectedPayoutWei: directRecyclePayoutWei,
        estGasLimit: recycleGasLimit,
        gasPriceWei: effectiveGasPrice,
        profitGate: gate,
        reason: `stale CGDA auction (${auctionAgeBlocks} >= ${STALE_AUCTION_BLOCKS} blocks) recycled with ${ethers.formatEther(directRecyclePayoutWei)} BNB reimbursement`,
      };
    }
    rejectedCandidates.push({ actionName: 'RECYCLE_STALE_AUCTION', auctionAgeBlocks, reason: gate.reason, profitGate: gate });
  }

  // 4) Incentivized Two-Stage EMA Oracle Poke (`pokeOracle`, deviation >= 15%)
  const emaDeviationBps = twoStage.deviationBps;
  const oraclePokeCooldownOk = !lastOraclePokeSec || nowSec >= Number(lastOraclePokeSec) + Number(oraclePokeCooldownSec);
  if (emaDeviationBps >= ORACLE_POKE_DEV_BPS && twoStage.stage !== 'WAITING_STAGE2_BLOCKS') {
    const pokeGasLimit = (EST_POKE_ORACLE_GAS_USED * GAS_LIMIT_BUFFER_BPS) / 10_000n;
    const directPokePayoutWei =
      snapshot.pokeDirectPayoutWei !== undefined
        ? BigInt(snapshot.pokeDirectPayoutWei)
        : estimatePokeOraclePayoutWei(snapshot, EST_POKE_ORACLE_GAS_USED, effectiveGasPrice);

    // Paid two-stage pokes are rate-limited on-chain by lastPaidPokeBlock + 3; unpaid pokes obey oraclePokeCooldownSec
    const canAttemptPoke = directPokePayoutWei > 0n ? oraclePokeCooldownOk || twoStage.readyForStage2 : oraclePokeCooldownOk;
    if (canAttemptPoke) {
      const gate = evaluateProfitGate({
        actionName: 'POKE_ORACLE',
        expectedPayoutWei: directPokePayoutWei,
        estGasLimit: pokeGasLimit,
        gasPriceWei: effectiveGasPrice,
        realizedNetProfitWei,
        allowSurplusFundedMaintenance,
      });
      if (gate.allow) {
        return {
          shouldFire: true,
          actionName: 'POKE_ORACLE',
          targetContract: 'NeuroQuantumFlapVaultV3',
          oracleStage: twoStage.stage,
          emaDeviationBps,
          expectedPayoutWei: directPokePayoutWei,
          estGasLimit: pokeGasLimit,
          gasPriceWei: effectiveGasPrice,
          profitGate: gate,
          reason: `spot-vs-EMA deviation ${emaDeviationBps} bps >= ${ORACLE_POKE_DEV_BPS} bps (${twoStage.stage}); poking oracle under 115% profit gate`,
        };
      }
      rejectedCandidates.push({ actionName: 'POKE_ORACLE', emaDeviationBps, oracleStage: twoStage.stage, reason: gate.reason, profitGate: gate });
    }
  }

  // 5) Idle CGDA Auction Ignition (`openBurnAuction`, strictly profit-gated!)
  const projAuctionFree = computeProjectedAuctionFreeWei(t);
  if (!t.auctionActive && projAuctionFree >= MIN_AUCTION_LOT_WEI) {
    const auctionGasLimit = (EST_OPEN_AUCTION_GAS_USED * GAS_LIMIT_BUFFER_BPS) / 10_000n;
    const directAuctionPayoutWei = BigInt(snapshot.auctionDirectPayoutWei || 0n);
    const gate = evaluateProfitGate({
      actionName: 'OPEN_BURN_AUCTION',
      expectedPayoutWei: directAuctionPayoutWei,
      estGasLimit: auctionGasLimit,
      gasPriceWei: effectiveGasPrice,
      realizedNetProfitWei,
      allowSurplusFundedAuction,
      allowSurplusFundedMaintenance,
    });
    if (gate.allow) {
      return {
        shouldFire: true,
        actionName: 'OPEN_BURN_AUCTION',
        targetContract: 'NeuroQuantumFlapVaultV3',
        projectedAuctionLotWei: projAuctionFree,
        expectedPayoutWei: directAuctionPayoutWei,
        estGasLimit: auctionGasLimit,
        gasPriceWei: effectiveGasPrice,
        profitGate: gate,
        reason: gate.fundedBySurplus
          ? 'idle CGDA auction opened strictly from verified realized keeper profit surplus'
          : 'idle CGDA auction profitable >= 115% txCost',
      };
    }
    rejectedCandidates.push({ actionName: 'OPEN_BURN_AUCTION', reason: gate.reason, profitGate: gate });
  }

  const primaryReject = rejectedCandidates[0] || null;
  return {
    shouldFire: false,
    actionName: 'HOLD',
    profitGate: primaryReject?.profitGate || null,
    rejectedCandidates,
    reason: primaryReject
      ? `${primaryReject.actionName} held by Zero-Net-Cost Profit Gate (${primaryReject.reason})`
      : !cooldownReady
        ? 'pulse cooldown active'
        : 'no profitable keeper trigger satisfied',
  };
}

// ---------------------------------------------------------------------------
// Calldata & Optional ML-DSA-65 Execution Builder (Zero Hardcoded 1-wei Slippage)
// ---------------------------------------------------------------------------
export async function buildKeeperExecutionTx({
  plan,
  snapshot,
  rpcPool,
  vaultArtifact = null,
  creditBankArtifact = null,
  pqIdentity = null,
  slippageBps = null,
  deadlineOffsetSec = DEFAULT_PQ_DEADLINE_OFFSET_SEC,
  nowSec = Math.floor(Date.now() / 1000),
  dryRun = true,
  fromAddress = null,
  signFn = signMlDsa65Digest,
  verifyFn = verifyMlDsa65Local,
}) {
  const vaultIface = new ethers.Interface(vaultArtifact?.abi || VAULT_V3_MIN_ABI);
  const creditBankIface = new ethers.Interface(creditBankArtifact?.abi || CREDIT_BANK_MIN_ABI);
  const t = snapshot.telemetry;

  if (plan.actionName === 'DEFAULT_AND_BURN') {
    const targetBank = snapshot.creditBankAddress;
    if (!targetBank || !ethers.isAddress(targetBank) || targetBank === ethers.ZeroAddress) {
      throw new Error('DEFAULT_AND_BURN requires valid snapshot.creditBankAddress (SynapseFloorCreditBank)');
    }
    const data = creditBankIface.encodeFunctionData('defaultAndBurn', [BigInt(plan.loanId)]);
    let simulatedBountyWei = plan.expectedPayoutWei;
    if (!dryRun && snapshot.source === 'live-vault') {
      const simRes = await rpcPool.call(
        'eth_call',
        [{ ...(fromAddress ? { from: fromAddress } : {}), to: ethers.getAddress(targetBank), data }, 'latest'],
        { urls: snapshot.rpc ? rpcPool.urlsPreferring(snapshot.rpc) : null },
      );
      const decoded = creditBankIface.decodeFunctionResult('defaultAndBurn', simRes.result);
      simulatedBountyWei = BigInt(decoded.callerBountyWei ?? decoded[1] ?? 0n);
    }
    return {
      to: ethers.getAddress(targetBank),
      data,
      value: 0n,
      quote: null,
      pqMeta: null,
      verifiedExpectedPayoutWei: simulatedBountyWei,
    };
  }

  if (plan.actionName === 'RECYCLE_STALE_AUCTION') {
    const data = vaultIface.encodeFunctionData('recycleStaleAuction', []);
    let verifiedPayoutWei = plan.expectedPayoutWei || 0n;
    if (!dryRun && snapshot.source === 'live-vault') {
      const simGasPriceWei = BigInt(plan.gasPriceWei || snapshot.gasPriceWei || BSC_DEFAULT_MIN_GAS_WEI);
      const simRes = await rpcPool.call(
        'eth_call',
        [
          {
            ...(fromAddress ? { from: fromAddress } : {}),
            to: snapshot.vaultAddress,
            data,
            gasPrice: ethers.toQuantity(simGasPriceWei),
          },
          'latest',
        ],
        { urls: snapshot.rpc ? rpcPool.urlsPreferring(snapshot.rpc) : null },
      );
      const decoded = vaultIface.decodeFunctionResult('recycleStaleAuction', simRes.result);
      verifiedPayoutWei = BigInt(decoded.reimburseWei ?? decoded[1] ?? 0n);
    }
    return {
      to: snapshot.vaultAddress,
      data,
      value: 0n,
      quote: null,
      pqMeta: null,
      verifiedExpectedPayoutWei: verifiedPayoutWei,
    };
  }

  if (plan.actionName === 'POKE_ORACLE') {
    const data = vaultIface.encodeFunctionData('pokeOracle', []);
    let verifiedPayoutWei = plan.expectedPayoutWei || 0n;
    if (!dryRun && snapshot.source === 'live-vault') {
      const simGasPriceWei = BigInt(plan.gasPriceWei || snapshot.gasPriceWei || BSC_DEFAULT_MIN_GAS_WEI);
      const simRes = await rpcPool.call(
        'eth_call',
        [
          {
            ...(fromAddress ? { from: fromAddress } : {}),
            to: snapshot.vaultAddress,
            data,
            gasPrice: ethers.toQuantity(simGasPriceWei),
          },
          'latest',
        ],
        { urls: snapshot.rpc ? rpcPool.urlsPreferring(snapshot.rpc) : null },
      );
      const decoded = vaultIface.decodeFunctionResult('pokeOracle', simRes.result);
      const newEmaWei = BigInt(decoded.newEmaPriceWei ?? decoded[0] ?? 0n);
      if (newEmaWei === BigInt(t.emaPrice || 0n)) {
        verifiedPayoutWei = 0n; // No EMA movement -> contract pays 0 reimbursement
      }
    }
    return {
      to: snapshot.vaultAddress,
      data,
      value: 0n,
      quote: null,
      pqMeta: null,
      verifiedExpectedPayoutWei: verifiedPayoutWei,
    };
  }

  if (plan.actionName === 'OPEN_BURN_AUCTION') {
    const data = vaultIface.encodeFunctionData('openBurnAuction', []);
    if (!dryRun && snapshot.source === 'live-vault') {
      await rpcPool.call(
        'eth_call',
        [{ ...(fromAddress ? { from: fromAddress } : {}), to: snapshot.vaultAddress, data }, 'latest'],
        { urls: snapshot.rpc ? rpcPool.urlsPreferring(snapshot.rpc) : null },
      );
    }
    return {
      to: snapshot.vaultAddress,
      data,
      value: 0n,
      quote: null,
      pqMeta: null,
      verifiedExpectedPayoutWei: plan.expectedPayoutWei || 0n,
    };
  }

  // PULSE_NEURAL_BURN / PULSE_NEURAL_BURN_PQ across Flap Curve (0), PancakeV2 (1), or PancakeV3 (2)
  const policySlip = BigInt(slippageBps ?? t.antiMevMaxSlippageBps ?? 500);
  const quote = await quoteBscBuyMinOut({
    rpcPool,
    tokenAddress: t.tokenAddr,
    spendBnbWei: plan.projectedStrikeBnb,
    graduated: t.graduated,
    venue: t.venue,
    v3PoolAddress: snapshot.graduatedV3Pool || null,
    v3FeeTier: snapshot.graduatedV3Fee || 2500,
    slippageBps: policySlip,
    spotPriceWei: t.spotPriceWei,
    emaPriceWei: t.emaPrice,
    urls: snapshot.rpc ? rpcPool.urlsPreferring(snapshot.rpc) : null,
  });

  let data;
  let pqMeta = null;

  if (plan.actionName === 'PULSE_NEURAL_BURN_PQ' && pqIdentity) {
    const executorAddr =
      fromAddress && ethers.isAddress(fromAddress)
        ? ethers.getAddress(fromAddress)
        : dryRun
          ? '0x0000000000000000000000000000000000777702'
          : '';
    if (!executorAddr) {
      throw new Error('PQ fail-fast: live pulseNeuralBurnPQ requires explicit executor wallet address');
    }
    let pqVerifierAddr = snapshot.pqVerifierAddress || '0x0000000000000000000000000000000000777703';
    let singleNonce = 0n;
    const deadline = BigInt(nowSec + Number(deadlineOffsetSec || DEFAULT_PQ_DEADLINE_OFFSET_SEC));
    if (snapshot.source === 'live-vault') {
      const pqAddrRes = await rpcPool.call(
        'eth_call',
        [{ to: snapshot.vaultAddress, data: vaultIface.encodeFunctionData('pqVerifier', []) }, 'latest'],
        { urls: snapshot.rpc ? rpcPool.urlsPreferring(snapshot.rpc) : null },
      );
      pqVerifierAddr = String(vaultIface.decodeFunctionResult('pqVerifier', pqAddrRes.result)[0]);
      const pqIface = new ethers.Interface(PQ_VERIFIER_MIN_ABI);
      const nonceRes = await rpcPool.call(
        'eth_call',
        [{ to: pqVerifierAddr, data: pqIface.encodeFunctionData('singleNonces', [snapshot.vaultAddress]) }, 'latest'],
        { urls: snapshot.rpc ? rpcPool.urlsPreferring(snapshot.rpc) : null },
      );
      singleNonce = BigInt(pqIface.decodeFunctionResult('singleNonces', nonceRes.result)[0]);
    }
    const digest = computePulsePqDigest({
      chainId: BSC.chainId,
      pqVerifier: pqVerifierAddr,
      vault: snapshot.vaultAddress,
      token: t.tokenAddr,
      executor: executorAddr,
      minTokensOut: quote.minTokensOut,
      maxRounds: plan.maxRounds,
      singleNonce,
      deadline,
      action: ACTION_PULSE_BURN,
    });
    if (snapshot.source === 'live-vault') {
      const onChainDigestRes = await rpcPool.call(
        'eth_call',
        [
          {
            to: snapshot.vaultAddress,
            data: vaultIface.encodeFunctionData('computePulsePQDigest', [
              executorAddr,
              quote.minTokensOut,
              plan.maxRounds,
              deadline,
            ]),
          },
          'latest',
        ],
        { urls: snapshot.rpc ? rpcPool.urlsPreferring(snapshot.rpc) : null },
      );
      const onChainDigest = String(vaultIface.decodeFunctionResult('computePulsePQDigest', onChainDigestRes.result)[0]);
      if (onChainDigest.toLowerCase() !== digest.toLowerCase()) {
        throw new Error(`PQ digest mismatch: local=${digest} != onChain computePulsePQDigest=${onChainDigest}`);
      }
    }
    const { mlPubKey, mlSig } = await signFn(pqIdentity, digest);
    const localVerified = await verifyFn(mlPubKey, digest, mlSig);
    if (!localVerified) {
      throw new Error('ML-DSA-65 local self-verification failed before encoding pulseNeuralBurnPQ');
    }
    data = vaultIface.encodeFunctionData('pulseNeuralBurnPQ', [
      quote.minTokensOut,
      plan.maxRounds,
      deadline,
      mlPubKey,
      mlSig,
    ]);
    pqMeta = {
      algorithm: 'NIST-FIPS-204-ML-DSA-65',
      executor: executorAddr,
      singleNonce: singleNonce.toString(),
      deadline: deadline.toString(),
      digest,
      localVerified,
    };
  } else {
    data = vaultIface.encodeFunctionData('pulseNeuralBurn', [quote.minTokensOut, plan.maxRounds]);
  }

  let verifiedPayoutWei = plan.expectedPayoutWei;
  if (!dryRun && snapshot.source === 'live-vault') {
    const simGasPriceWei = BigInt(plan.gasPriceWei || snapshot.gasPriceWei || BSC_DEFAULT_MIN_GAS_WEI);
    const simRes = await rpcPool.call(
      'eth_call',
      [
        {
          ...(fromAddress ? { from: fromAddress } : {}),
          to: snapshot.vaultAddress,
          data,
          gasPrice: ethers.toQuantity(simGasPriceWei),
        },
        'latest',
      ],
      { urls: snapshot.rpc ? rpcPool.urlsPreferring(snapshot.rpc) : null },
    );
    const fnName = pqMeta ? 'pulseNeuralBurnPQ' : 'pulseNeuralBurn';
    const decoded = vaultIface.decodeFunctionResult(fnName, simRes.result);
    verifiedPayoutWei = BigInt(decoded.callerPayoutWei ?? decoded[2] ?? plan.expectedPayoutWei);
  }

  return {
    to: snapshot.vaultAddress,
    data,
    value: 0n,
    quote,
    pqMeta,
    verifiedExpectedPayoutWei: verifiedPayoutWei,
  };
}

// ---------------------------------------------------------------------------
// Single Production Keeper Cycle
// ---------------------------------------------------------------------------
export async function runKeeperCycle({
  rpcPool,
  vaultAddress,
  creditBankAddress = '',
  vaultArtifact = null,
  creditBankArtifact = null,
  pqIdentity = null,
  usePq = false,
  stateFile = DEFAULT_KEEPER_STATE_FILE,
  slippageBps = null,
  maxRounds = 2,
  allowSurplusFundedAuction = false,
  allowSurplusFundedMaintenance = false,
  broadcastLive = false,
  wallet = null,
}) {
  const prevState = loadKeeperState(stateFile);
  let curState = prevState;

  if (broadcastLive && prevState?.inFlight) {
    const flight = await checkInFlightStatus(prevState.inFlight, rpcPool, Date.now(), vaultArtifact, creditBankArtifact);
    if (flight.hold) {
      return {
        at: new Date().toISOString(),
        skipped: true,
        reason: 'in_flight_unconfirmed_hold',
        inFlight: { txHash: prevState.inFlight.txHash, nonce: prevState.inFlight.nonce, ageMs: flight.ageMs },
      };
    }
    if (flight.cleared) {
      let updated = {
        ...prevState,
        inFlight: null,
        minBlockNumber:
          flight.mined && flight.blockNumber
            ? Math.max(Number(prevState.minBlockNumber || 0), Number(flight.blockNumber))
            : Number(prevState.minBlockNumber || 0),
      };
      if (flight.mined && wallet) {
        const balNowHex = await rpcPool
          .call('eth_getBalance', [wallet.address, 'latest'])
          .then((r) => r.result)
          .catch(() => null);
        updated = recordProfitSettlement(updated, {
          txHash: prevState.inFlight.txHash,
          actionName: prevState.inFlight.actionName,
          gasPaidWei: flight.gasPaidWei,
          payoutReceivedWei: flight.payoutReceivedWei,
          balanceBeforeWei: prevState.inFlight.balanceBeforeWei ? BigInt(prevState.inFlight.balanceBeforeWei) : undefined,
          balanceAfterWei: balNowHex ? BigInt(balNowHex) : undefined,
        });
      }
      atomicWriteJson(stateFile, updated, 0o600);
      curState = updated;
    }
  }

  const estPulseGas = usePq && pqIdentity ? EST_PULSE_PQ_GAS_USED : EST_PULSE_GAS_USED;
  const snapshot = await readVaultTelemetrySnapshot({
    rpcPool,
    vaultAddress,
    creditBankAddress,
    vaultArtifact,
    creditBankArtifact,
    estPulseGasUsed: estPulseGas,
    requireLiveVault: Boolean(broadcastLive),
    minBlockNumber: Number(curState.minBlockNumber || 0),
    knownActiveLoanIds: curState.knownActiveLoanIds || [],
    lastScannedLoanId: Number(curState.lastScannedLoanId || 0),
  });

  // Persist active debt-bearing loan cursor cleanly (zero-debt PQ locks already skipped)
  const nextActiveIds = (snapshot.activeLoans || []).filter((l) => BigInt(l.debtBNB || 0n) > 0n).map((l) => l.loanId);
  if (
    snapshot.scannedUpToLoanId !== curState.lastScannedLoanId ||
    JSON.stringify(nextActiveIds) !== JSON.stringify(curState.knownActiveLoanIds || [])
  ) {
    curState = {
      ...curState,
      lastScannedLoanId: snapshot.scannedUpToLoanId,
      knownActiveLoanIds: nextActiveIds,
    };
  }

  const wallNowSec = Math.floor(Date.now() / 1000);
  const alignedNowSec = resolveChainAlignedNowSec(snapshot, wallNowSec);
  const deadlineNowSec = resolveChainAlignedDeadlineSec(snapshot, 0, wallNowSec);
  const realizedNetProfitWei = BigInt(curState.profitLedger?.realizedNetProfitWei || '0');

  const plan = evaluateKeeperPlan(snapshot, {
    nowSec: alignedNowSec,
    lastPulseSec: Number(curState.lastPulseSec || 0),
    lastOraclePokeSec: Number(curState.lastOraclePokeSec || 0),
    usePq: Boolean(usePq && pqIdentity),
    realizedNetProfitWei,
    allowSurplusFundedAuction,
    allowSurplusFundedMaintenance,
    maxRounds,
    gasPriceWei: snapshot.gasPriceWei,
  });

  // Low-Gas Hard Brake before any PQ signing or tx broadcast
  let keeperGasStatus = null;
  let gasBudget = null;
  let keeperBalBeforeWei = null;
  if (broadcastLive && wallet) {
    const balRes = await rpcPool.call('eth_getBalance', [wallet.address, 'latest']);
    keeperBalBeforeWei = BigInt(balRes.result);
    keeperGasStatus = {
      wallet: wallet.address,
      bnb: ethers.formatEther(keeperBalBeforeWei),
      lowGasWarning: keeperBalBeforeWei < LOW_GAS_WARN_BNB_WEI,
    };

    if (plan.shouldFire) {
      gasBudget = await checkKeeperGasBudget({
        keeperBnbWei: keeperBalBeforeWei,
        rpcPool,
        estimatedGasLimit: plan.estGasLimit,
        liveGasPriceWei: snapshot.liveGasPriceWei,
      });
      if (!gasBudget.ok) {
        atomicWriteJson(
          stateFile,
          {
            ...curState,
            lowGasPaused: true,
            lastLowGasAt: new Date().toISOString(),
            keeperBnb: gasBudget.keeperBnb,
            neededBnb: gasBudget.neededBnb,
          },
          0o600,
        );
        return {
          at: new Date().toISOString(),
          skipped: true,
          reason: 'low_gas_paused',
          keeperGas: {
            ...keeperGasStatus,
            lowGasPaused: true,
            neededBnb: gasBudget.neededBnb,
          },
          plan: { shouldFire: false, deferredAction: plan.actionName, reason: 'low_gas_paused' },
        };
      }
    }
  }

  let execution = null;
  if (plan.shouldFire) {
    const built = await buildKeeperExecutionTx({
      plan,
      snapshot,
      rpcPool,
      vaultArtifact,
      creditBankArtifact,
      pqIdentity,
      slippageBps,
      nowSec: deadlineNowSec,
      dryRun: !broadcastLive,
      fromAddress: wallet?.address || null,
    });

    if (!broadcastLive) {
      execution = {
        mode: 'dry-run',
        broadcasted: false,
        to: built.to,
        calldataBytes: (built.data.length - 2) / 2,
        rail: built.quote?.rail || plan.actionName,
        expectedTokens: built.quote ? built.quote.expectedTokens.toString() : '0',
        minTokensOut: built.quote ? built.quote.minTokensOut.toString() : '0',
        pqMeta: built.pqMeta,
      };
    } else {
      if (!wallet) throw new Error('Live keeper broadcast requires an EVM wallet via --key-file or BSC_PRIVATE_KEY');
      const provider = rpcPool.getProvider();
      const effectiveGasPrice = gasBudget?.gasPriceWei ?? snapshot.gasPriceWei;
      const [nonceHex, estInfo] = await Promise.all([
        rpcPool.call('eth_getTransactionCount', [wallet.address, 'pending']).then((r) => r.result),
        estimateGasWithBuffer(
          rpcPool,
          { from: wallet.address, to: built.to, data: built.data, value: '0x0' },
          GAS_LIMIT_BUFFER_BPS,
        ),
      ]);

      // Final pre-sign Zero-Net-Cost Profit Gate using REAL estimated gasLimit & live simulated payout
      let finalGate = evaluateProfitGate({
        actionName: plan.actionName,
        expectedPayoutWei: built.verifiedExpectedPayoutWei,
        estGasLimit: estInfo.gasLimit,
        gasPriceWei: effectiveGasPrice,
        realizedNetProfitWei,
        allowSurplusFundedAuction,
        allowSurplusFundedMaintenance,
      });
      if (
        !finalGate.allow &&
        plan.actionName === 'POKE_ORACLE' &&
        plan.profitGate?.mode === 'unlocked_pulse_net_profit' &&
        BigInt(plan.unlockedPulsePayoutWei || 0n) > 0n
      ) {
        const pokesNeeded = BigInt(Math.max(1, Number(plan.pokesNeeded || 1)));
        const pulseGasLim = BigInt(plan.pulseEstGasLimit || (estPulseGas * GAS_LIMIT_BUFFER_BPS) / 10_000n);
        const combinedCostWei = (pokesNeeded * estInfo.gasLimit + pulseGasLim) * effectiveGasPrice;
        const unlockedPayout = BigInt(plan.unlockedPulsePayoutWei);
        if (unlockedPayout * 100n >= combinedCostWei * PROFIT_GATE_MIN_PCT) {
          finalGate = {
            allow: true,
            fundedBySurplus: false,
            mode: 'unlocked_pulse_net_profit',
            actionName: plan.actionName,
            expectedPayoutWei: built.verifiedExpectedPayoutWei,
            unlockedPulsePayoutWei: unlockedPayout,
            txCostWei: estInfo.gasLimit * effectiveGasPrice,
            combinedCostWei,
            profitRatioPct: combinedCostWei > 0n ? Number((unlockedPayout * 10_000n) / combinedCostWei) / 100 : Infinity,
            reason: 'unlocked_pulse_net_profit_ge_115pct_verified',
          };
        }
      }
      if (!finalGate.allow) {
        return {
          at: new Date().toISOString(),
          skipped: true,
          reason: finalGate.reason,
          finalProfitGate: finalGate,
          plan: { shouldFire: false, deferredAction: plan.actionName, reason: finalGate.reason },
        };
      }

      const nonce = Number(BigInt(nonceHex));
      const signedRawTx = await wallet.connect(provider).signTransaction({
        type: 0,
        chainId: BSC.chainId,
        nonce,
        to: built.to,
        value: 0n,
        data: built.data,
        gasLimit: estInfo.gasLimit,
        gasPrice: effectiveGasPrice,
      });

      const intentId = ethers.keccak256(signedRawTx);
      const updatedState = persistSignedIntentBeforeBroadcast(stateFile, curState, {
        intentId,
        at: new Date().toISOString(),
        actionName: plan.actionName,
        to: built.to,
        nonce,
        gasLimit: estInfo.gasLimit.toString(),
        gasPriceWei: effectiveGasPrice.toString(),
        expectedPayoutWei: built.verifiedExpectedPayoutWei.toString(),
        txCostWei: finalGate.txCostWei.toString(),
        minTokensOut: built.quote ? built.quote.minTokensOut.toString() : '0',
      });

      const bcast = await rpcPool.broadcastRawTxShortCircuit(signedRawTx);
      const inFlightRec = bcast.accepted
        ? {
            txHash: bcast.txHash || intentId,
            nonce,
            sentAt: Date.now(),
            actionName: plan.actionName,
            to: built.to,
            gasPrice: effectiveGasPrice.toString(),
            balanceBeforeWei: keeperBalBeforeWei !== null ? keeperBalBeforeWei.toString() : null,
          }
        : null;

      atomicWriteJson(
        stateFile,
        {
          ...updatedState,
          lowGasPaused: false,
          lastPulseSec:
            plan.actionName === 'PULSE_NEURAL_BURN' || plan.actionName === 'PULSE_NEURAL_BURN_PQ'
              ? alignedNowSec
              : Number(updatedState.lastPulseSec || 0),
          lastOraclePokeSec:
            plan.actionName === 'POKE_ORACLE' ? alignedNowSec : Number(updatedState.lastOraclePokeSec || 0),
          rounds: (updatedState.rounds || 0) + 1,
          consecutiveErrors: 0,
          lastRoundAt: new Date().toISOString(),
          lastPlan: plan.actionName,
          inFlight: inFlightRec,
          broadcastHistory: [
            ...(updatedState.broadcastHistory || []).slice(-99),
            { at: new Date().toISOString(), intentId, actionName: plan.actionName, ...bcast },
          ],
        },
        0o600,
      );

      execution = {
        mode: 'live-broadcast',
        broadcasted: Boolean(bcast.accepted),
        txHash: bcast.txHash || null,
        status: bcast.status,
        rpc: bcast.rpc,
        to: built.to,
        gasPriceGwei: Number(effectiveGasPrice) / 1e9,
        gasLimit: estInfo.gasLimit.toString(),
        finalProfitGate: finalGate,
        pqMeta: built.pqMeta,
      };
    }
  }

  return {
    at: new Date().toISOString(),
    keeperGas: keeperGasStatus,
    snapshot: {
      source: snapshot.source,
      blockNumber: snapshot.blockNumber,
      blockTimestamp: snapshot.blockTimestamp,
      liveGasPriceGwei: Number(snapshot.liveGasPriceWei) / 1e9,
      gasPriceGwei: Number(snapshot.gasPriceWei) / 1e9,
      rpc: snapshot.rpc,
      vaultAddress: snapshot.vaultAddress,
      creditBankAddress: snapshot.creditBankAddress,
      tokenAddress: snapshot.telemetry.tokenAddr,
      bound: snapshot.telemetry.bound,
      graduated: snapshot.telemetry.graduated,
      venue: snapshot.telemetry.venue,
      gatlingReserveBnb: ethers.formatEther(snapshot.telemetry.gatlingReserve),
      auctionFreeBnb: ethers.formatEther(snapshot.telemetry.auctionFree),
      floorReserveBnb: ethers.formatEther(snapshot.telemetry.floorReserve),
      gasTankBnb: ethers.formatEther(snapshot.telemetry.gasTank),
      researchFundReserveBnb: ethers.formatEther(snapshot.telemetry.researchFundReserve || 0n),
      researchTreasury: snapshot.telemetry.researchTreasury || ethers.ZeroAddress,
      auctionActive: snapshot.telemetry.auctionActive,
      brainEpoch: snapshot.telemetry.brainEpoch,
      brainRegimeCode: snapshot.telemetry.brainRegimeCode,
      activeDebtLoansTracked: (snapshot.activeLoans || []).length,
      zeroDebtPqVaultsSkipped: Number(snapshot.zeroDebtPqVaultsSkipped || 0),
    },
    plan: {
      shouldFire: plan.shouldFire,
      actionName: plan.actionName,
      targetContract: plan.targetContract || null,
      expectedPayoutBnb: ethers.formatEther(plan.expectedPayoutWei || 0n),
      profitGate: plan.profitGate,
      reason: plan.reason,
    },
    execution,
  };
}

export async function runKeeperMain(argv = process.argv.slice(2)) {
  sanitizeTmpDir();
  const args = parseCliArgs(argv);
  const once = Boolean(args.once);
  const broadcastRequested = Boolean(args.live || args.broadcast);
  const confirmMainnet = Boolean(args['confirm-mainnet']);
  const dryRun = Boolean(args['dry-run']) || !broadcastRequested;

  if (broadcastRequested && !confirmMainnet) {
    throw new Error('Refusing live broadcast: BOTH --live (or --broadcast) AND --confirm-mainnet are required');
  }
  if (broadcastRequested && Boolean(args['dry-run'])) {
    throw new Error('Conflicting flags: cannot combine --dry-run with --live / --broadcast');
  }

  const defaultDepFile = fs.existsSync(DEFAULT_V3_DEPLOYMENT_FILE) ? DEFAULT_V3_DEPLOYMENT_FILE : DEFAULT_DEPLOYMENT_FILE;
  const deployment = loadJsonIfExists(String(args.deployment || defaultDepFile), {});
  const vaultAddress = String(args.vault || process.env.VAULT_ADDRESS || deployment?.vault || '').trim();
  const creditBankAddress = String(
    args['credit-bank'] || process.env.CREDIT_BANK_ADDRESS || deployment?.creditBank || '',
  ).trim();
  const pollMs = clampPollIntervalMs(args['poll-ms'] ?? process.env.KEEPER_POLL_MS ?? DEFAULT_POLL_MS);
  const slippageBps = args['slippage-bps'] !== undefined ? BigInt(args['slippage-bps']) : null;
  const maxRounds = Math.max(1, Math.min(4, Number(args['max-rounds-per-pulse'] || 2)));
  const usePq = Boolean(args['use-pq']);
  const allowSurplusFundedAuction = Boolean(args['fund-auction-from-profit']);
  const allowSurplusFundedMaintenance = Boolean(args['fund-maint-from-profit']);
  const stateFile = String(args['state-file'] || DEFAULT_KEEPER_STATE_FILE);
  const lockFile = String(args['lock-file'] || DEFAULT_KEEPER_LOCK_FILE);
  const rpcUrls = args.rpc
    ? String(args.rpc)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : BSC.rpcUrls;

  const explicitPqFile = String(args['pq-file'] || process.env.PQ_IDENTITY_FILE || '').trim();
  const pqFile = explicitPqFile || deployment?.postQuantum?.identityFile || null;
  let pqIdentity = null;
  if (usePq) {
    if (pqFile && fs.existsSync(pqFile)) {
      pqIdentity = loadDualPqIdentityStrict(pqFile);
    } else if (!dryRun) {
      throw new Error(`PQ fail-fast: --use-pq in live mode requires existing 0600 --pq-file (got "${pqFile}")`);
    } else {
      pqIdentity = await generateDualPqIdentity();
    }
  }

  const rpcPool = new BscRpcPool(rpcUrls);
  const vaultArtifact = loadArtifactOrFallbackAbi('NeuroQuantumFlapVaultV3', VAULT_V3_MIN_ABI);
  const creditBankArtifact = loadArtifactOrFallbackAbi('SynapseFloorCreditBank', CREDIT_BANK_MIN_ABI);

  const wallet = !dryRun
    ? loadEvmWallet({ keyFile: args['key-file'] || null, envVar: 'BSC_PRIVATE_KEY' })
    : null;

  if (!dryRun) {
    if (!vaultAddress || !ethers.isAddress(vaultAddress)) {
      throw new Error(`Keeper fail-fast: live keeper requires valid --vault address (got "${vaultAddress}")`);
    }
    const startupChecks = [
      assertNonDevKeeperWallet({
        rpcPool,
        vaultAddress,
        vaultArtifact,
        walletAddress: wallet.address,
        allowDevKeeper: Boolean(args['allow-dev-keeper']),
        requireLiveCheck: true,
      }),
    ];
    if (usePq && pqIdentity) {
      startupChecks.push(
        assertVaultPqVerifierKeyMatch({
          rpcPool,
          vaultAddress,
          vaultArtifact,
          pqIdentity,
        }),
      );
    }
    const [iso] = await Promise.all(startupChecks);
    if (!Boolean(args['allow-dev-keeper']) && iso.checked !== true) {
      throw new Error('Keeper fail-fast: on-chain non-Dev bootstrapper check did not complete');
    }
    acquireKeeperProcessLock(lockFile);
  }

  const sleeper = createWakeableSleeper();
  const maxLoopRounds = once ? 1 : Number(args['max-rounds'] || Infinity);
  let lastResult = null;

  try {
    for (let round = 1; round <= maxLoopRounds; round++) {
      sleeper.beginRound();
      let sleepMs = pollMs;
      try {
        lastResult = await runKeeperCycle({
          rpcPool,
          vaultAddress,
          creditBankAddress,
          vaultArtifact,
          creditBankArtifact,
          pqIdentity,
          usePq,
          stateFile,
          slippageBps,
          maxRounds,
          allowSurplusFundedAuction,
          allowSurplusFundedMaintenance,
          broadcastLive: !dryRun,
          wallet,
        });
        if (lastResult?.reason === 'low_gas_paused') {
          sleepMs = LOW_GAS_PAUSE_BACKOFF_MS;
        }
        console.log(
          JSON.stringify(
            { round, pollMs, dryRun, ...lastResult },
            (_, v) => (typeof v === 'bigint' ? v.toString() : v),
            2,
          ),
        );
      } catch (err) {
        const msg = err?.shortMessage || err?.message || String(err);
        console.error(JSON.stringify({ round, level: 'error', at: new Date().toISOString(), error: msg }));
        if (once) throw err;
      } finally {
        sleeper.endRound();
      }
      if (round < maxLoopRounds) {
        await sleeper.sleep(sleepMs);
      }
    }
  } finally {
    if (!dryRun) {
      releaseKeeperProcessLock(lockFile);
    }
  }

  return lastResult;
}

if (isMainEntry(import.meta.url)) {
  runKeeperMain().catch((err) => {
    console.error('[keeper fatal]', err?.shortMessage || err?.message || err);
    process.exit(1);
  });
}
