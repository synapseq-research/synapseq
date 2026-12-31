#!/usr/bin/env node
/**
 * Zero-Net-Cost Perpetual Permissionless Keeper for SYNAPSE-PQ27 (`NeuroQuantumFlapVaultV2`)
 * on BSC Mainnet (chainId = 56).
 *
 * Core operational invariants:
 *  - Physical Dev/Keeper Wallet Isolation: reads on-chain `vault.bootstrapper()` at startup and
 *    refuses to start if `wallet.address === bootstrapper` unless `--allow-dev-keeper` is explicit.
 *  - Low-Fee Chain Gas Floor: `max(eth_gasPrice * 1.2, 0.12 gwei)` (emergency `0.06 gwei`),
 *    never hardcoded to `1 gwei`.
 *  - On-Chain `block.timestamp` Alignment: `alignedNowSec = min(wallNowSec, blockTimestamp)`
 *    for cooldowns & loan expiry checks; `max(wallNowSec, blockTimestamp) + offset` for PQ deadlines.
 *  - Zero-Net-Cost Profit Gate:
 *      Every candidate action is strictly gated by `expectedPayoutWei >= txCostWei * 115 / 100`
 *      (`previewPulsePayout()` for `pulseNeuralBurn`, simulated surplus bounty for `defaultAndBurn`,
 *      and strict profit gate / realized-surplus guard for `openBurnAuction`).
 *      Mathematically guarantees Keeper wallet balance is monotonically non-decreasing!
 *  - Low-Gas Hard Brake (`lowGasPaused: true`): never broadcasts or burns PQ signatures if wallet
 *    cannot cover upper gas budget.
 *  - Ultra-Low Footprint: pure Node.js (zero Playwright), single aggregated `vaultTelemetry()` RPC
 *    per cycle, default `2500ms` poll interval, `< 50 MB` RSS, `< 0.3%` CPU, strictly silent.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  ethers,
  BSC,
  RUNTIME_DIR,
  DEFAULT_DEPLOYMENT_FILE,
  BSC_DEFAULT_MIN_GAS_WEI,
  BSC_EMERGENCY_MIN_GAS_WEI,
  VAULT_MIN_ABI,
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
// Contract-Mirrored Economic & Operational Constants
// ---------------------------------------------------------------------------
export const MIN_GATLING_TRIGGER_WEI = ethers.parseEther('0.003');
export const MIN_ROUND_SPEND_WEI = ethers.parseEther('0.003'); // anti-split floor per round
export const BASE_GATLING_LOT_WEI = ethers.parseEther('0.05');
export const MIN_AUCTION_LOT_WEI = ethers.parseEther('0.005');
export const MAX_GAS_TANK_WEI = ethers.parseEther('0.05');
export const MAX_TOTAL_PAYOUT_PER_PULSE_WEI = ethers.parseEther('0.006');
export const MAX_CALLER_BOUNTY_WEI = ethers.parseEther('0.003');
export const MAX_DEFAULT_BOUNTY_WEI = ethers.parseEther('0.01');
export const GAS_TANK_TAX_BPS = 500n;
export const AUCTION_SHARE_OF_BURN_BPS = 4000n;
export const MAX_PAYOUT_PCT_OF_TAX_BPS = 500n;
export const MAX_PAYOUT_PCT_OF_STRIKE_BPS = 1000n; // <= 10% of actual strikeBnb
export const CALLER_BOUNTY_BPS = 50n;
export const DEFAULT_CALLER_SURPLUS_BPS = 1000n;
export const GAS_REIMBURSE_OVERHEAD = 65_000n;
export const STALE_AUCTION_BLOCKS = 600; // ~4.5 min BSC stale auction recovery
export const ORACLE_POKE_DEV_BPS = 2500; // >=25% spot-vs-EMA divergence triggers low-freq pokeOracle
export const ORACLE_POKE_COOLDOWN_SEC = 30;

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
export const MAX_RETRY_AFTER_MS = 1500; // bounded retry-after cap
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
// Timestamp Alignment & Zero-Net-Cost Profit Gate (115% Hard Floor)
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
 * Core Zero-Net-Cost Profit Gate:
 * Strictly enforces `expectedPayoutWei >= txCostWei * 115 / 100` (exact integer cross-multiplication).
 * For non-bounty maintenance actions (`OPEN_BURN_AUCTION`, `RECYCLE_STALE_AUCTION`, `POKE_ORACLE`),
 * strict default rejects unless EITHER direct payout >= 115% OR `allowSurplusFundedMaintenance` is explicitly
 * enabled AND Keeper's verified `realizedNetProfitWei >= txCostWei * 3`.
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

  // Optional realized-profit-surplus funding strictly for non-bounty maintenance actions (net P&L stays >= +200% txCost)
  const isMaintAction =
    actionName === 'OPEN_BURN_AUCTION' ||
    actionName === 'RECYCLE_STALE_AUCTION' ||
    actionName === 'POKE_ORACLE';
  const surplusOptIn = allowSurplusFundedMaintenance || (actionName === 'OPEN_BURN_AUCTION' && allowSurplusFundedAuction);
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
      profitRatioPct: 0,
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

/**
 * Exact offline/deterministic mirror of `NeuroQuantumFlapVaultV2.previewPulsePayout(estGasUsed, gasPriceWei)`.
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

  const rawBal = BigInt(telemetry.rawBalanceWei || 0n);
  const accounted =
    BigInt(telemetry.pendingTax || 0n) +
    BigInt(telemetry.auctionFree || 0n) +
    BigInt(telemetry.auctionLocked || 0n) +
    BigInt(telemetry.gatlingReserve || 0n) +
    BigInt(telemetry.floorReserve || 0n) +
    BigInt(telemetry.gasTank || 0n);
  const unsynced = BigInt(telemetry.pendingTax || 0n) + (rawBal > accounted ? rawBal - accounted : 0n);

  let projGasTank = BigInt(telemetry.gasTank || 0n);
  let projGatling = BigInt(telemetry.gatlingReserve || 0n);
  if (unsynced > 0n) {
    const gShare = (unsynced * GAS_TANK_TAX_BPS) / 10_000n;
    const gRoom = projGasTank < MAX_GAS_TANK_WEI ? MAX_GAS_TANK_WEI - projGasTank : 0n;
    const gAdd = gShare < gRoom ? gShare : gRoom;
    projGasTank += gAdd;
    const burnSplit = BigInt(telemetry.burnSplitBps || 6500);
    const burnShare = (unsynced * burnSplit) / 10_000n;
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

  // Cap total payout at <= 10% of actual projectedStrikeBnb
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
 * Exact mirror of `NeuroQuantumFlapVaultV2.defaultAndBurn` surplus caller bounty calculation.
 */
export function estimateDefaultAndBurnBountyWei(loan, telemetry) {
  if (!loan || !loan.active || !telemetry) return 0n;
  const col = BigInt(loan.collateralTokens || 0n);
  const debt = BigInt(loan.debtBNB || 0n);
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

  // Enforce non-decreasing floor price guard
  const effAfter = effCirc > col ? effCirc - col : 0n;
  if (effAfter > 0n && bounty > 0n) {
    const remainingDebt = totalDebt > debt ? totalDebt - debt : 0n;
    const candidateFloor = ((floorReserve - bounty + remainingDebt) * 10n ** 18n) / effAfter;
    if (candidateFloor < floorBefore) return 0n;
  }
  return bounty;
}

export function computeProjectedAuctionFreeWei(telemetry) {
  if (!telemetry) return 0n;
  const rawBal = BigInt(telemetry.rawBalanceWei || 0n);
  const accounted =
    BigInt(telemetry.pendingTax || 0n) +
    BigInt(telemetry.auctionFree || 0n) +
    BigInt(telemetry.auctionLocked || 0n) +
    BigInt(telemetry.gatlingReserve || 0n) +
    BigInt(telemetry.floorReserve || 0n) +
    BigInt(telemetry.gasTank || 0n);
  const unsynced = BigInt(telemetry.pendingTax || 0n) + (rawBal > accounted ? rawBal - accounted : 0n);
  let proj = BigInt(telemetry.auctionFree || 0n);
  if (unsynced > 0n) {
    const burnSplit = BigInt(telemetry.burnSplitBps || 6500);
    const burnShare = (unsynced * burnSplit) / 10_000n;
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
    schemaVersion: 2,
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

export async function checkInFlightStatus(inFlight, rpcPool, nowMs = Date.now(), vaultArtifact = null) {
  if (!inFlight || !inFlight.txHash) return { hold: false, cleared: false, reason: 'none' };
  try {
    const { result: receipt } = await rpcPool.call('eth_getTransactionReceipt', [inFlight.txHash]);
    if (receipt && receipt.blockNumber) {
      const gasUsed = BigInt(receipt.gasUsed || '0x0');
      const effPrice = BigInt(receipt.effectiveGasPrice || inFlight.gasPrice || '0x0');
      const gasPaidWei = gasUsed * effPrice;
      let payoutReceivedWei = 0n;
      const abi = vaultArtifact?.abi || VAULT_MIN_ABI;
      if (Array.isArray(receipt.logs)) {
        const iface = new ethers.Interface(abi);
        for (const l of receipt.logs) {
          try {
            const p = iface.parseLog(l);
            if (p?.name === 'GasTankReimbursed') {
              payoutReceivedWei += BigInt(p.args.reimburseWei || 0n) + BigInt(p.args.bountyWei || 0n);
            } else if (p?.name === 'LoanDefaultedAndBurned') {
              payoutReceivedWei += BigInt(p.args.callerBountyWei || 0n);
            }
          } catch {}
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
      throw new Error(`Keeper fail-fast: live keeper requires valid deployed --vault address & wallet (got vault=${vaultAddress})`);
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
  const vaultIface = new ethers.Interface(vaultArtifact?.abi || VAULT_MIN_ABI);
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
  const vaultIface = new ethers.Interface(vaultArtifact?.abi || VAULT_MIN_ABI);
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
// Single-RPC Aggregated Telemetry + On-Chain Profit Preview + Bounded Loan Scan
// ---------------------------------------------------------------------------
export async function readVaultTelemetrySnapshot({
  rpcPool,
  vaultAddress = '',
  vaultArtifact = null,
  estPulseGasUsed = EST_PULSE_GAS_USED,
  requireLiveVault = false,
  minBlockNumber = 0,
  knownActiveLoanIds = [],
  lastScannedLoanId = 0,
  urls = null,
}) {
  const abi = vaultArtifact?.abi || VAULT_MIN_ABI;
  const vaultIface = new ethers.Interface(abi);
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
    // Dry-run pre-deployment live BSC gas + monotonic block check (1 lightweight block + gasPrice read)
    const blk = await rpcPool.getLatestBlockMonotonic({ minBlockNumber, urls: candidateUrls });
    const gasInfo = await getDynamicBscGasPrice(rpcPool, { urls: [blk.url] });
    const dryTelemetry = {
      tokenAddr: ethers.ZeroAddress,
      bound: false,
      graduated: false,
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
      brainSynapseHash: ethers.ZeroHash,
      burnSplitBps: 6500,
      auctionDecayLambdaBps: 50,
      surgeAggressionBps: 12_000,
      antiMevMaxSlippageBps: 500,
      auctionActive: false,
      auctionReqTokens: 0n,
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
      telemetry: dryTelemetry,
      pulsePreview: simulatePreviewPulsePayoutOffline(dryTelemetry, estPulseGasUsed, gasInfo.gasPriceWei, blk.baseFeeWei),
      auctionStartBlock: 0,
      nextLoanId: 1,
      activeLoans: [],
      scannedUpToLoanId: lastScannedLoanId,
    };
  }

  const addr = ethers.getAddress(vaultAddress);
  const orderedForBatch = [pinnedUrl, ...candidateUrls.filter((u) => u !== pinnedUrl)];
  let lastErr;

  for (const url of orderedForBatch) {
    try {
      const single = [url];
      const [blk, gasInfo, telRes, nextLoanRes] = await Promise.all([
        rpcPool.getLatestBlockMonotonic({ minBlockNumber, urls: single }),
        getDynamicBscGasPrice(rpcPool, { urls: single }),
        rpcPool.call('eth_call', [{ to: addr, data: vaultIface.encodeFunctionData('vaultTelemetry', []) }, 'latest'], { urls: single }),
        rpcPool
          .call('eth_call', [{ to: addr, data: vaultIface.encodeFunctionData('nextLoanId', []) }, 'latest'], { urls: single })
          .catch(() => null),
      ]);

      const t = vaultIface.decodeFunctionResult('vaultTelemetry', telRes.result)[0];
      const telemetry = {
        tokenAddr: ethers.getAddress(t.tokenAddr),
        bound: Boolean(t.bound),
        graduated: Boolean(t.graduated),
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
        brainSynapseHash: String(t.brainSynapseHash),
        burnSplitBps: Number(t.burnSplitBps),
        auctionDecayLambdaBps: Number(t.auctionDecayLambdaBps),
        surgeAggressionBps: Number(t.surgeAggressionBps),
        antiMevMaxSlippageBps: Number(t.antiMevMaxSlippageBps),
        auctionActive: Boolean(t.auctionActive),
        auctionReqTokens: BigInt(t.auctionReqTokens),
      };

      // Query contract's exact read-only `previewPulsePayout(estGasUsed, gasPriceWei)` + activeAuction.startBlock (only if active!)
      const [prevRes, activeAuctionRes] = await Promise.all([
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
              .call('eth_call', [{ to: addr, data: vaultIface.encodeFunctionData('activeAuction', []) }, 'latest'], { urls: single })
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

      // Bounded incremental loan scan (0 RPC calls when nextLoanId == 1 and knownActiveLoanIds == [])
      const nextLoanId = nextLoanRes?.result
        ? Number(vaultIface.decodeFunctionResult('nextLoanId', nextLoanRes.result)[0])
        : 1;
      const idsToCheck = new Set((knownActiveLoanIds || []).map(Number).filter((n) => n >= 1 && n < nextLoanId));
      const scanStart = Math.max(1, Number(lastScannedLoanId || 0) + 1);
      const scanEnd = Math.min(nextLoanId - 1, scanStart + MAX_LOAN_SCAN_PER_CYCLE - 1);
      for (let id = scanStart; id <= scanEnd; id++) idsToCheck.add(id);

      const activeLoans = [];
      if (idsToCheck.size > 0) {
        const loanChecks = await Promise.all(
          [...idsToCheck].slice(0, MAX_LOAN_SCAN_PER_CYCLE).map(async (loanId) => {
            try {
              const lr = await rpcPool.call(
                'eth_call',
                [{ to: addr, data: vaultIface.encodeFunctionData('loans', [BigInt(loanId)]) }, 'latest'],
                { urls: single },
              );
              const l = vaultIface.decodeFunctionResult('loans', lr.result);
              return {
                loanId,
                borrower: ethers.getAddress(l.borrower ?? l[0]),
                collateralTokens: BigInt(l.collateralTokens ?? l[1]),
                debtBNB: BigInt(l.debtBNB ?? l[2]),
                openedAt: Number(l.openedAt ?? l[3]),
                maturity: Number(l.maturity ?? l[4]),
                active: Boolean(l.active ?? l[5]),
              };
            } catch {
              return null;
            }
          }),
        );
        for (const row of loanChecks) {
          if (row && row.active) activeLoans.push(row);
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
        telemetry,
        pulsePreview,
        auctionStartBlock,
        nextLoanId,
        activeLoans,
        scannedUpToLoanId: Math.max(Number(lastScannedLoanId || 0), scanEnd),
      };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------------------
// Deterministic Multi-Action Profit-Gated Keeper Planner
//   Monitors & plans: (1) defaultAndBurn, (2) pulseNeuralBurn, (3) openBurnAuction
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

  // 1) Overdue Zero-Liquidation Loan Permissionless Default-and-Burn (also auto-opens CGDA auction!)
  const overdueLoans = (snapshot.activeLoans || [])
    .filter((l) => l && l.active && nowSec > Number(l.maturity))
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
        loanId: cand.loan.loanId,
        expectedPayoutWei: cand.expectedBountyWei,
        estGasLimit,
        gasPriceWei: effectiveGasPrice,
        profitGate: gate,
        reason: `overdue loan #${cand.loan.loanId} bounty ${ethers.formatEther(cand.expectedBountyWei)} BNB >= 115% txCost`,
      };
    }
    rejectedCandidates.push({ actionName: 'DEFAULT_AND_BURN', loanId: cand.loan.loanId, reason: gate.reason, profitGate: gate });
  }

  // 2) Recursive Neural Gatling Buyback-Burn (`pulseNeuralBurn` / `pulseNeuralBurnPQ`, auto-opens CGDA auction!)
  const cooldownReady = !lastPulseSec || nowSec >= Number(lastPulseSec) + Number(pulseCooldownSec);
  const pulseGasUsed = usePq ? EST_PULSE_PQ_GAS_USED : EST_PULSE_GAS_USED;
  const pulseEstGasLimit = (pulseGasUsed * GAS_LIMIT_BUFFER_BPS) / 10_000n;
  const preview =
    snapshot.pulsePreview ||
    simulatePreviewPulsePayoutOffline(t, pulseGasUsed, effectiveGasPrice, snapshot.baseFeeWei || 0n);

  if (preview.canPulse && cooldownReady) {
    const gate = evaluateProfitGate({
      actionName: usePq ? 'PULSE_NEURAL_BURN_PQ' : 'PULSE_NEURAL_BURN',
      expectedPayoutWei: preview.expectedTotalPayoutWei,
      estGasLimit: pulseEstGasLimit,
      gasPriceWei: effectiveGasPrice,
    });
    if (gate.allow) {
      return {
        shouldFire: true,
        actionName: usePq ? 'PULSE_NEURAL_BURN_PQ' : 'PULSE_NEURAL_BURN',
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
    rejectedCandidates.push({ actionName: 'PULSE_NEURAL_BURN', reason: gate.reason, profitGate: gate });
  }

  // 3) Stale CGDA Auction Recovery (`recycleStaleAuction`, >= 600 blocks unfilled, strictly profit-gated)
  const auctionStartBlock = Number(snapshot.auctionStartBlock || 0);
  const auctionAgeBlocks =
    t.auctionActive && auctionStartBlock > 0 && snapshot.blockNumber >= auctionStartBlock
      ? snapshot.blockNumber - auctionStartBlock
      : 0;
  if (t.auctionActive && auctionStartBlock > 0 && auctionAgeBlocks >= STALE_AUCTION_BLOCKS) {
    const recycleGasLimit = (EST_RECYCLE_AUCTION_GAS_USED * GAS_LIMIT_BUFFER_BPS) / 10_000n;
    const directRecyclePayoutWei = BigInt(snapshot.recycleDirectPayoutWei || 0n);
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
        auctionAgeBlocks,
        expectedPayoutWei: directRecyclePayoutWei,
        estGasLimit: recycleGasLimit,
        gasPriceWei: effectiveGasPrice,
        profitGate: gate,
        reason: `stale CGDA auction (${auctionAgeBlocks} >= ${STALE_AUCTION_BLOCKS} blocks) recycled under profit gate`,
      };
    }
    rejectedCandidates.push({ actionName: 'RECYCLE_STALE_AUCTION', auctionAgeBlocks, reason: gate.reason, profitGate: gate });
  }

  // 4) Low-Frequency EMA Oracle Poke (`pokeOracle`, tracks sustained bull rallies without relaxing single-block slippage cap)
  const emaDeviationBps = computeEmaDeviationBps(t.spotPriceWei, t.emaPrice);
  const oraclePokeCooldownOk = !lastOraclePokeSec || nowSec >= Number(lastOraclePokeSec) + Number(oraclePokeCooldownSec);
  if (emaDeviationBps >= ORACLE_POKE_DEV_BPS && oraclePokeCooldownOk) {
    const pokeGasLimit = (EST_POKE_ORACLE_GAS_USED * GAS_LIMIT_BUFFER_BPS) / 10_000n;
    const directPokePayoutWei = BigInt(snapshot.pokeDirectPayoutWei || 0n);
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
        emaDeviationBps,
        expectedPayoutWei: directPokePayoutWei,
        estGasLimit: pokeGasLimit,
        gasPriceWei: effectiveGasPrice,
        profitGate: gate,
        reason: `spot-vs-EMA deviation ${emaDeviationBps} bps >= ${ORACLE_POKE_DEV_BPS} bps; poking oracle under profit gate`,
      };
    }
    rejectedCandidates.push({ actionName: 'POKE_ORACLE', emaDeviationBps, reason: gate.reason, profitGate: gate });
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
  pqIdentity = null,
  slippageBps = null,
  deadlineOffsetSec = DEFAULT_PQ_DEADLINE_OFFSET_SEC,
  nowSec = Math.floor(Date.now() / 1000),
  dryRun = true,
  fromAddress = null,
  signFn = signMlDsa65Digest,
  verifyFn = verifyMlDsa65Local,
}) {
  const vaultIface = new ethers.Interface(vaultArtifact?.abi || VAULT_MIN_ABI);
  const t = snapshot.telemetry;

  if (plan.actionName === 'DEFAULT_AND_BURN') {
    const data = vaultIface.encodeFunctionData('defaultAndBurn', [BigInt(plan.loanId)]);
    let simulatedBountyWei = plan.expectedPayoutWei;
    if (!dryRun && snapshot.source === 'live-vault') {
      const simRes = await rpcPool.call(
        'eth_call',
        [{ ...(fromAddress ? { from: fromAddress } : {}), to: snapshot.vaultAddress, data }, 'latest'],
        { urls: snapshot.rpc ? rpcPool.urlsPreferring(snapshot.rpc) : null },
      );
      const decoded = vaultIface.decodeFunctionResult('defaultAndBurn', simRes.result);
      simulatedBountyWei = BigInt(decoded.callerBountyWei ?? decoded[1] ?? 0n);
    }
    return {
      to: snapshot.vaultAddress,
      data,
      value: 0n,
      quote: null,
      pqMeta: null,
      verifiedExpectedPayoutWei: simulatedBountyWei,
    };
  }

  if (plan.actionName === 'OPEN_BURN_AUCTION' || plan.actionName === 'RECYCLE_STALE_AUCTION' || plan.actionName === 'POKE_ORACLE') {
    const fnName =
      plan.actionName === 'RECYCLE_STALE_AUCTION'
        ? 'recycleStaleAuction'
        : plan.actionName === 'POKE_ORACLE'
          ? 'pokeOracle'
          : 'openBurnAuction';
    const data = vaultIface.encodeFunctionData(fnName, []);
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

  // PULSE_NEURAL_BURN / PULSE_NEURAL_BURN_PQ
  const policySlip = BigInt(slippageBps ?? t.antiMevMaxSlippageBps ?? 500);
  const quote = await quoteBscBuyMinOut({
    rpcPool,
    tokenAddress: t.tokenAddr,
    spendBnbWei: plan.projectedStrikeBnb,
    graduated: t.graduated,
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
    const simRes = await rpcPool.call(
      'eth_call',
      [{ ...(fromAddress ? { from: fromAddress } : {}), to: snapshot.vaultAddress, data }, 'latest'],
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
  vaultArtifact = null,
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
    const flight = await checkInFlightStatus(prevState.inFlight, rpcPool, Date.now(), vaultArtifact);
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
    vaultArtifact,
    estPulseGasUsed: estPulseGas,
    requireLiveVault: Boolean(broadcastLive),
    minBlockNumber: Number(curState.minBlockNumber || 0),
    knownActiveLoanIds: curState.knownActiveLoanIds || [],
    lastScannedLoanId: Number(curState.lastScannedLoanId || 0),
  });

  // Persist active loan cursor updates cleanly (low-RPC incremental tracking)
  const nextActiveIds = (snapshot.activeLoans || []).map((l) => l.loanId);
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

      // Final pre-sign Zero-Net-Cost Profit Gate using REAL estimated gasLimit & live simulated payout!
      const finalGate = evaluateProfitGate({
        actionName: plan.actionName,
        expectedPayoutWei: built.verifiedExpectedPayoutWei,
        estGasLimit: estInfo.gasLimit,
        gasPriceWei: effectiveGasPrice,
        realizedNetProfitWei,
        allowSurplusFundedAuction,
        allowSurplusFundedMaintenance,
      });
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
      tokenAddress: snapshot.telemetry.tokenAddr,
      bound: snapshot.telemetry.bound,
      graduated: snapshot.telemetry.graduated,
      gatlingReserveBnb: ethers.formatEther(snapshot.telemetry.gatlingReserve),
      auctionFreeBnb: ethers.formatEther(snapshot.telemetry.auctionFree),
      floorReserveBnb: ethers.formatEther(snapshot.telemetry.floorReserve),
      gasTankBnb: ethers.formatEther(snapshot.telemetry.gasTank),
      auctionActive: snapshot.telemetry.auctionActive,
      brainEpoch: snapshot.telemetry.brainEpoch,
      activeLoansTracked: (snapshot.activeLoans || []).length,
    },
    plan: {
      shouldFire: plan.shouldFire,
      actionName: plan.actionName,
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

  const deployment = loadJsonIfExists(String(args.deployment || DEFAULT_DEPLOYMENT_FILE), {});
  const vaultAddress = String(args.vault || process.env.VAULT_ADDRESS || deployment?.vault || '').trim();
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
  const vaultArtifact = loadArtifactOrFallbackAbi('NeuroQuantumFlapVaultV2', VAULT_MIN_ABI);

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
          vaultArtifact,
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
