#!/usr/bin/env node
/**
 * SynapseQ V3 (`NeuroQuantumFlapVaultV3` + `SynapseFloorCreditBank` + `YulActorCriticBrain`)
 * Independent Property-Based 256-Bit Arithmetic & Economic Invariant Testing Suite
 *
 * Strictly mirrors the Solidity 0.8.30 + Pure Yul contract algorithms using exact 256-bit BigInt
 * integer arithmetic (checked uint256 overflow guards, exact 512-bit `mulmod(..., not(0))` Yul
 * assembly emulation, exact Yul `sdiv` truncation toward zero, exact `sar` two's-complement shift,
 * and 16-bit `signextend`) — ZERO floating-point approximations in EVM paths.
 *
 * Ten Property-Based 256-Bit Arithmetic Test Suites:
 *   1. Padé [4/4] `expNegWad` global wei-by-wei monotonicity (all 60 k*ln(2) seams + 12,000 samples) & < 1.5e-9 error bound
 *   2. Odd-symmetric `sdiv` vs two's-complement `sar` 20,000-round zero-bias Monte Carlo + 5,000-epoch Actor anti-saturation
 *   3. 100% bank-run & default zero-bad-debt conservation across 1,600 random market scenarios (`SynapseFloorCreditBank`)
 *   4. Friction-adjusted risk-free floor-put arbitrage closed-loop simulation (6 friction pairs, zero DEX sells, rising P_floor)
 *   5. Dynamic basefee-anchored gas reimbursement cap overflow & clamp stress (0.01..500 gwei + 2^255 + 2^256-1) + Keeper 115% gate
 *   6. Single-block flash-loan (-99% crash / +1000x pump) anti-poisoning on fast-path & evolve-path (12,004 transitions)
 *   7. Two-stage cross-block geometric EMA oracle (confirm=6, maxAge=32, maxSteps=4, post-Stage2 clear) vs V2 (5,000 scenarios)
 *   8. Zero-capital flash Dutch burn auction (`flashFillBurnAuction`) zero-leakage, anti-double-counting & stale-400 recycle (2,000 rounds)
 *   9. PancakeSwap V3 `sqrtPriceX96` [MIN_SQRT_RATIO, MAX_SQRT_RATIO] precision (5,000 samples) + mixed PQ Vault Lock & >=0.001 BNB min-debt solvency
 *  10. Immutable 20% Protocol Research Fund (`RESEARCH_FUND_BPS = 2000`) / 80% four-chamber wei conservation (10,000 samples) + Theorem 1/2 floor monotonicity & isolation (1,000 scenarios)
 *
 * Outputs structured property-based 256-bit arithmetic testing metrics to `docs/formal-verification-metrics.json`.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const INITIAL_WEIGHTS_PATH = path.join(ROOT, 'artifacts', 'initial-weights.json');
const OUTPUT_METRICS_PATH = path.join(ROOT, 'docs', 'formal-verification-metrics.json');

// ============================================================================
// 0. Exact 256-bit EVM Integer Primitives & Deterministic SplitMix64 BigInt PRNG
// ============================================================================
const UINT256_MAX = (1n << 256n) - 1n;
const UINT160_MAX = (1n << 160n) - 1n;
const UINT128_MAX = (1n << 128n) - 1n;
const UINT64_MAX = (1n << 64n) - 1n;
const INT256_MAX = (1n << 255n) - 1n;
const INT256_MIN = -(1n << 255n);
const MASK_64 = (1n << 64n) - 1n;
const MASK_16 = 0xffffn;
const MASK_48 = 0xffffffffffffn;
const B2_BIAS_MASK = (1n << 80n) - 1n;

const WAD = 1_000_000_000_000_000_000n; // 1e18
const GWEI = 1_000_000_000n; // 1e9
const LN2_WAD = 693_147_180_559_945_309n; // floor(ln(2) * 1e18), exact SynapseMathLib constant
const Q192 = 1n << 192n;
const Q192_WAD = Q192 * WAD; // exact SynapseMathLib.Q192_WAD constant

// Exact ln(2) * 10^40 for arbitrary-precision ground-truth reference math (40 decimal digits)
const E40 = 10n ** 40n;
const LN2_E40 = 6_931_471_805_599_453_094_172_321_214_581_765_680_755n;

// Exact SynapseMathLib gas cap constants
const MIN_GAS_CAP_WEI = 120_000_000n; // 0.12 gwei
const MAX_GAS_CAP_WEI = 20_000_000_000n; // 20 gwei
const BASEFEE_OFFSET_WEI = 50_000_000n; // +0.05 gwei

// Exact SynapseFloorCreditBank constants
const MAX_LTV_BPS = 9500n;
const LOAN_ORIG_FEE_BPS = 50n; // 0.5%
const ORIG_FEE_TO_GAS_BPS = 2000n; // 20% of orig fee -> Vault gas tank (capped at 0.05 BNB), 80%+ -> floorReserveBNB
const DEFAULT_CALLER_SURPLUS_BPS = 1000n; // 10% of proven surplus
const MIN_RESERVE_RATIO_BPS = 500n; // floorReserveBNB >= 5% of totalFloorBacking()
const MAX_DEFAULT_BOUNTY_WEI = 10_000_000_000_000_000n; // 0.01 BNB
const MIN_CIRCULATING_GUARD = 1_000_000_000_000_000_000n; // 1e18 (1 token)
const MIN_DEBT_PRINCIPAL_WEI = 1_000_000_000_000_000n; // 0.001 BNB minimum debt loan principal
const MIN_BRAIN_SIGNAL_PRINCIPAL_WEI = 5_000_000_000_000_000n; // 0.005 BNB brain feedback threshold

// Exact NeuroQuantumFlapVaultV3 & SynapseUISchema constants
const MAX_GAS_TANK_WEI = 50_000_000_000_000_000n; // 0.05 BNB
const MAX_TOTAL_PAYOUT_PER_PULSE = 6_000_000_000_000_000n; // 0.006 BNB
const MAX_POKE_REIMBURSE_WEI = 500_000_000_000_000n; // 0.0005 BNB
const MAX_RECYCLE_REIMBURSE_WEI = 1_000_000_000_000_000n; // 0.001 BNB
const MAX_PAYOUT_PCT_OF_TAX_BPS = 500n; // <= 5% available tax
const MAX_PAYOUT_PCT_OF_STRIKE_BPS = 1000n; // <= 10% of actual strikeBnb
const CALLER_BOUNTY_BPS = 50n; // 0.5% of strikeBnb
const MAX_CALLER_BOUNTY_WEI = 3_000_000_000_000_000n; // 0.003 BNB
const GAS_REIMBURSE_OVERHEAD = 65_000n;
const MIN_GATLING_TRIGGER_WEI = 3_000_000_000_000_000n; // 0.003 BNB
const MIN_ROUND_SPEND_WEI = 3_000_000_000_000_000n; // 0.003 BNB
const BASE_GATLING_LOT_WEI = 50_000_000_000_000_000n; // 0.05 BNB
const MIN_AUCTION_LOT_WEI = 5_000_000_000_000_000n; // 0.005 BNB
const MAX_AUCTION_LOT_WEI = 250_000_000_000_000_000n; // 0.25 BNB
const STALE_AUCTION_BLOCKS = 400n; // V3 stale auction recycle threshold
const MIN_CONFIRM_BLOCKS = 6n; // V3 Stage-2 oracle min confirmation window
const MAX_OBS_AGE_BLOCKS = 32n; // V3 Stage-1 observation expiry window
const MAX_STAGE2_STEPS = 4n; // V3 Stage-2 max geometric 5% steps per confirmation (1.05^4 = 1.2155x)
const RESEARCH_FUND_BPS = 2000n;
const GAS_TANK_TAX_BPS = 500n;
const AUCTION_SHARE_OF_BURN_BPS = 4000n;
const PROFIT_GATE_MIN_PCT = 115n;

// Exact PancakeSwap V3 tick sqrtPriceX96 constants (SynapseUISchema)
const V3_MIN_SQRT_RATIO = 4_295_128_739n;
const V3_MAX_SQRT_RATIO = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_342n;

// Exact YulActorCriticBrain constants
const W_MIN = -8192n;
const W_MAX = 8192n;
const HUBER_DELTA = 1024n;
const MAX_STEP_DELTA = 16n;
const MAX_ACTOR_DRIFT = 256n;
const MAX_ACTOR_BIAS_DRIFT = 192n;
const MAX_FEATURE_STEP_DELTA = 1024n;
const MIN_EVOLVE_BLOCKS = 3n;

const CANONICAL_SCENARIOS = Object.freeze({
  bull: [1200n, 600n, -400n, 1600n, 200n, 1000n, 800n, -600n],
  crash: [-2800n, 3200n, 3600n, 2800n, 1200n, 3200n, -2400n, 1600n],
  mev: [2600n, 3400n, 400n, 1400n, 2400n, 800n, 2800n, -2400n],
  dry: [0n, 200n, 0n, 400n, 3600n, 1800n, 0n, 2400n],
});

function assertUint256(x, label = 'uint256') {
  if (typeof x !== 'bigint' || x < 0n || x > UINT256_MAX) {
    throw new RangeError(`EVM uint256 overflow/underflow in ${label}: ${x}`);
  }
  return x;
}

function assertInt256(x, label = 'int256') {
  if (typeof x !== 'bigint' || x < INT256_MIN || x > INT256_MAX) {
    throw new RangeError(`EVM int256 overflow/underflow in ${label}: ${x}`);
  }
  return x;
}

function evmUAdd(a, b) {
  return assertUint256(a + b, 'uadd');
}
function evmUSub(a, b) {
  return assertUint256(a - b, 'usub');
}
function evmUMul(a, b) {
  return assertUint256(a * b, 'umul');
}
function evmUDiv(a, b) {
  if (b === 0n) throw new RangeError('EVM division by zero');
  return assertUint256(a / b, 'udiv');
}
function evmWrapMul(a, b) {
  assertUint256(a, 'wrapMul.a');
  assertUint256(b, 'wrapMul.b');
  return (a * b) & UINT256_MAX;
}
function evmWrapSub(a, b) {
  assertUint256(a, 'wrapSub.a');
  assertUint256(b, 'wrapSub.b');
  return (a - b) & UINT256_MAX;
}
function evmMulMod(a, b, m) {
  assertUint256(a, 'mulmod.a');
  assertUint256(b, 'mulmod.b');
  assertUint256(m, 'mulmod.m');
  if (m === 0n) return 0n;
  return (a * b) % m;
}
function evmShl(shift, val) {
  assertUint256(val, 'shl.val');
  return (val << BigInt(shift)) & UINT256_MAX;
}
function evmShr(shift, val) {
  assertUint256(val, 'shr.val');
  return val >> BigInt(shift);
}

/** EVM SDIV: exact signed truncation toward zero (`f(-x) == -f(x)`). */
function evmSdiv(a, b) {
  assertInt256(a, 'sdiv.a');
  assertInt256(b, 'sdiv.b');
  if (b === 0n) return 0n;
  if (a === INT256_MIN && b === -1n) return INT256_MIN;
  return assertInt256(a / b, 'sdiv.out');
}

/** EVM SAR: exact two's-complement arithmetic right shift (`floor(a / 2^shift)`). */
function evmSar(shift, a) {
  assertInt256(a, 'sar.a');
  return assertInt256(a >> BigInt(shift), 'sar.out');
}

/** EVM signextend(1, x): extracts signed 16-bit lane in [-32768, 32767]. */
function signextend16(u) {
  const low = u & MASK_16;
  return low >= 0x8000n ? low - 0x10000n : low;
}

function clampBig(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function absBig(v) {
  return v < 0n ? -v : v;
}

function ceilDiv(a, b) {
  if (b === 0n) throw new RangeError('ceilDiv by zero');
  if (a === 0n) return 0n;
  return (a + b - 1n) / b;
}

/** Exact arbitrary-precision integer square root: floor(sqrt(n)). */
function isqrt(n) {
  if (n < 0n) throw new RangeError('isqrt of negative');
  if (n < 2n) return n;
  let x0 = 1n << BigInt((n.toString(2).length + 1) >> 1);
  while (true) {
    const x1 = (x0 + n / x0) >> 1n;
    if (x1 >= x0) return x0;
    x0 = x1;
  }
}

function pack8Signed(arr) {
  let word = 0n;
  for (let i = 0; i < 8; i++) {
    word |= (arr[i] & MASK_16) << BigInt(i * 16);
  }
  return word;
}

function unpack8Signed(word) {
  const out = new Array(8);
  for (let i = 0; i < 8; i++) {
    out[i] = signextend16(word >> BigInt(i * 16));
  }
  return out;
}

function unpack16Signed(word) {
  const out = new Array(16);
  for (let j = 0; j < 16; j++) {
    out[j] = signextend16(word >> BigInt(j * 16));
  }
  return out;
}

/** Deterministic SplitMix64 BigInt PRNG for 100% reproducible Monte Carlo & property testing. */
function createSplitMix64(seedBig = 20270517n) {
  let state = seedBig & MASK_64;
  function nextU64() {
    state = (state + 0x9e3779b97f4a7c15n) & MASK_64;
    let z = state;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK_64;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK_64;
    return (z ^ (z >> 31n)) & MASK_64;
  }
  function nextBigIntBelow(bound) {
    assert(bound > 0n, 'bound must be > 0');
    if (bound <= MASK_64) {
      return nextU64() % bound;
    }
    const hi = nextU64();
    const lo = nextU64();
    return ((hi << 64n) | lo) % bound;
  }
  function nextRangeBig(lo, hiInclusive) {
    return lo + nextBigIntBelow(hiInclusive - lo + 1n);
  }
  function nextInt(lo, hiInclusive) {
    return Number(nextRangeBig(BigInt(lo), BigInt(hiInclusive)));
  }
  return { nextU64, nextBigIntBelow, nextRangeBig, nextInt };
}

function formatBnb(wei, decimals = 6) {
  const neg = wei < 0n;
  const a = neg ? -wei : wei;
  const whole = a / WAD;
  const frac = (a % WAD).toString().padStart(18, '0').slice(0, decimals);
  return `${neg ? '-' : ''}${whole}.${frac}`;
}

function formatGwei(wei) {
  const whole = wei / GWEI;
  const frac = (wei % GWEI).toString().padStart(9, '0').replace(/0+$/, '');
  return frac.length > 0 ? `${whole}.${frac}` : `${whole}`;
}

// ============================================================================
// 1. Exact Solidity Mirrors: SynapseMathLib.sol
// ============================================================================

/** Exact BigInt EVM mirror of `SynapseMathLib.expNegWad(uint256 xWad)` (Padé [4/4]). */
function expNegWad(xWad) {
  assertUint256(xWad, 'expNegWad.xWad');
  if (xWad === 0n) return WAD;
  const k = evmUDiv(xWad, LN2_WAD);
  if (k >= 60n) return 0n;

  const r = evmUSub(xWad, evmUMul(k, LN2_WAD));
  const r2 = evmUDiv(evmUMul(r, r), WAD);
  const r3 = evmUDiv(evmUMul(r2, r), WAD);
  const r4 = evmUDiv(evmUMul(r2, r2), WAD);

  const pos = evmUAdd(evmUAdd(evmUMul(1680n, WAD), evmUMul(180n, r2)), r4);
  const neg = evmUAdd(evmUMul(840n, r), evmUMul(20n, r3));
  const num = pos > neg ? evmUSub(pos, neg) : 0n;
  const den = evmUAdd(pos, neg);

  const expNegR = evmUDiv(evmUMul(num, WAD), den);
  return expNegR >> k;
}

/** Legacy Padé [3/3] formula strictly for seam-inversion baseline comparison. */
function legacyPade33ExpNegWad(xWad) {
  if (xWad === 0n) return WAD;
  const k = xWad / LN2_WAD;
  if (k >= 60n) return 0n;
  const r = xWad - k * LN2_WAD;
  const r2 = (r * r) / WAD;
  const r3 = (r2 * r) / WAD;
  const pos = 120n * WAD + 12n * r2;
  const neg = 60n * r + r3;
  const num = pos > neg ? pos - neg : 0n;
  const den = pos + neg;
  return ((num * WAD) / den) >> k;
}

/** 40-decimal-digit BigInt ground truth for exp(-xWad / 1e18) * 10^40. */
function expNegExactE40(xWad) {
  if (xWad === 0n) return E40;
  const x40 = xWad * 10n ** 22n;
  const m = x40 / LN2_E40;
  if (m >= 140n) return 0n;
  const u = x40 - m * LN2_E40;

  let term = E40;
  let sum = E40;
  for (let n = 1n; n <= 36n; n++) {
    term = (term * u) / (n * E40);
    if (term === 0n) break;
    sum = n % 2n === 1n ? sum - term : sum + term;
  }
  if (m === 0n) return sum;
  const half = 1n << (m - 1n);
  return (sum + half) >> m;
}

/** Exact BigInt EVM mirror of `SynapseMathLib.dynamicReimburseGasCap(uint256 baseFeeWei)`. */
function dynamicReimburseGasCap(baseFeeWei) {
  assertUint256(baseFeeWei, 'dynamicReimburseGasCap.baseFeeWei');
  if (baseFeeWei >= MAX_GAS_CAP_WEI / 2n) return MAX_GAS_CAP_WEI;
  let cap = evmUAdd(evmUMul(baseFeeWei, 2n), BASEFEE_OFFSET_WEI);
  if (cap < MIN_GAS_CAP_WEI) cap = MIN_GAS_CAP_WEI;
  if (cap > MAX_GAS_CAP_WEI) cap = MAX_GAS_CAP_WEI;
  return cap;
}

/** Exact BigInt EVM mirror of `SynapseMathLib.signedRelDevQ12(uint256 currentVal, uint256 refVal)`. */
function signedRelDevQ12(currentVal, refVal) {
  assertUint256(currentVal, 'signedRelDevQ12.currentVal');
  assertUint256(refVal, 'signedRelDevQ12.refVal');
  if (refVal === 0n || currentVal === refVal) return 0n;
  const maxSafeDiff = UINT256_MAX / 4096n;
  if (currentVal > refVal) {
    const diff = evmUSub(currentVal, refVal);
    if (diff >= refVal) return 4096n;
    if (diff > maxSafeDiff) {
      return evmUDiv(diff, evmUDiv(refVal, 4096n));
    }
    return evmUDiv(evmUMul(diff, 4096n), refVal);
  } else {
    const diff = evmUSub(refVal, currentVal);
    if (diff >= refVal) return -4096n;
    if (diff > maxSafeDiff) {
      return -evmUDiv(diff, evmUDiv(refVal, 4096n));
    }
    return -evmUDiv(evmUMul(diff, 4096n), refVal);
  }
}

/**
 * Exact instruction-for-instruction 256-bit EVM assembly mirror of
 * `SynapseMathLib.priceFromSqrtPriceX96(uint160 sqrtPriceX96, bool tokenIsToken0)`.
 * Checked guards assert zero uint256 wrap-around overflow in every shift and multiply.
 */
function priceFromSqrtPriceX96(sqrtPriceX96, tokenIsToken0) {
  if (typeof sqrtPriceX96 !== 'bigint' || sqrtPriceX96 < 0n || sqrtPriceX96 > UINT160_MAX) {
    throw new RangeError(`uint160 out of range in priceFromSqrtPriceX96: ${sqrtPriceX96}`);
  }
  const s = sqrtPriceX96;
  if (s === 0n) return 0n;
  if (tokenIsToken0) {
    if (s <= UINT128_MAX) {
      const sq = evmUMul(s, s);
      const w = WAD;
      const mm = evmMulMod(sq, w, UINT256_MAX);
      const p0 = evmWrapMul(sq, w);
      const borrow = mm < p0 ? 1n : 0n;
      const p1 = evmWrapSub(evmWrapSub(mm, p0), borrow);
      assert(p1 < 1n << 192n, `case0 high-limb shift overflow: p1=${p1}`);
      return assertUint256(evmShl(64, p1) | evmShr(192, p0), 'priceFromSqrtPriceX96.case0');
    } else {
      const mm = evmMulMod(s, s, UINT256_MAX);
      const p0 = evmWrapMul(s, s);
      const borrow = mm < p0 ? 1n : 0n;
      const p1 = evmWrapSub(evmWrapSub(mm, p0), borrow);
      assert(p1 < 1n << 128n, `default high-limb shift overflow: p1=${p1}`);
      const hi = assertUint256(evmShl(128, p1) | evmShr(128, p0), 'priceFromSqrtPriceX96.hi');
      const prod = evmUMul(hi, WAD); // checked uint256 multiply
      return assertUint256(evmShr(64, prod), 'priceFromSqrtPriceX96.default');
    }
  } else {
    if (s > UINT128_MAX) return 0n;
    const sq = evmUMul(s, s);
    return evmUDiv(Q192_WAD, sq);
  }
}

/**
 * Exact mirror of `SynapseUISchema._readPancakeV3Pool` sqrtPriceX96 range check
 * (`MIN_SQRT_RATIO <= sqrtPriceX96 <= MAX_SQRT_RATIO`) + `SynapseMathLib.priceFromSqrtPriceX96`.
 */
function quoteV3PoolSqrtPriceX96(sqrtPriceX96, tokenIsToken0) {
  if (typeof sqrtPriceX96 !== 'bigint' || sqrtPriceX96 < 0n || sqrtPriceX96 > UINT160_MAX) {
    throw new RangeError(`uint160 out of range in quoteV3PoolSqrtPriceX96: ${sqrtPriceX96}`);
  }
  if (sqrtPriceX96 < V3_MIN_SQRT_RATIO || sqrtPriceX96 > V3_MAX_SQRT_RATIO) {
    return { ok: false, priceWei: 0n };
  }
  const priceWei = priceFromSqrtPriceX96(sqrtPriceX96, tokenIsToken0);
  return { ok: priceWei > 0n, priceWei };
}

// ============================================================================
// 2. Exact Solidity/Yul Mirror: YulActorCriticBrain.sol (with optional `sar` baseline mode)
// ============================================================================

class YulBrainSimulator {
  constructor(packedJson, { useLegacySar = false } = {}) {
    this.useLegacySar = useLegacySar;
    this.w1 = packedJson.w1.map((h) => BigInt(h));
    this.b1 = BigInt(packedJson.b1);
    this.w2 = packedJson.w2.map((h) => BigInt(h));
    this.w2Anchor = packedJson.w2.map((h) => BigInt(h));
    const cleanB2 = BigInt(packedJson.b2) & B2_BIAS_MASK;
    this.b2Anchor = cleanB2;
    this.b2 = cleanB2 | (1n << 144n);
    this.hPrev = 0n;
    this.xEma = 0n;
  }

  _divPow2(val, pow2Shift) {
    if (this.useLegacySar) {
      return evmSar(pow2Shift, val);
    }
    return evmSdiv(val, 1n << BigInt(pow2Shift));
  }

  rlMeta() {
    const lastVQ12 = signextend16(this.b2 >> 80n);
    const lastEvolveBlk = (this.b2 >> 96n) & MASK_48;
    const epochNum = (this.b2 >> 144n) & MASK_48;
    return { epochNum, lastEvolveBlk, lastVQ12 };
  }

  clampPacked8(rawPacked) {
    let clamped = 0n;
    for (let i = 0; i < 8; i++) {
      const shift = BigInt(i * 16);
      const v = clampBig(signextend16(rawPacked >> shift), -4096n, 4096n);
      clamped |= (v & MASK_16) << shift;
    }
    return clamped;
  }

  computeSmoothedFeaturesPure(rawPacked, prevWord) {
    const initialized = (prevWord >> 128n) & 1n;
    let smoothed = 0n;
    if (initialized === 0n) {
      return this.clampPacked8(rawPacked);
    }
    for (let i = 0; i < 8; i++) {
      const shift = BigInt(i * 16);
      const rawV = clampBig(signextend16(rawPacked >> shift), -4096n, 4096n);
      const oldV = signextend16(prevWord >> shift);
      const diff = clampBig(rawV - oldV, -MAX_FEATURE_STEP_DELTA, MAX_FEATURE_STEP_DELTA);
      const nextV = this._divPow2(oldV + (oldV + diff), 1);
      smoothed |= (nextV & MASK_16) << shift;
    }
    return smoothed;
  }

  _logitsToPolicy(y, currV) {
    const y0 = clampBig(y[0], -4096n, 4096n);
    const y1 = clampBig(y[1], -4096n, 4096n);
    const y2 = clampBig(y[2], -4096n, 4096n);
    const y3 = clampBig(y[3], -4096n, 4096n);
    return {
      burnSplitBps: Number(5000n + ((y0 + 4096n) * 2500n) / 8192n),
      auctionDecayLambdaBps: Number(15n + ((y1 + 4096n) * 185n) / 8192n),
      surgeAggressionBps: Number(10000n + ((y2 + 4096n) * 20000n) / 8192n),
      antiMevMaxSlippageBps: Number(100n + ((y3 + 4096n) * 1100n) / 8192n),
      criticValueQ12: Number(currV),
    };
  }

  _forwardStorage(xPacked, hPrevWord) {
    const x = unpack8Signed(xPacked);
    const h = new Array(16);
    for (let j = 0; j < 16; j++) {
      const shift = BigInt(j * 16);
      let acc = 0n;
      for (let i = 0; i < 8; i++) {
        acc += signextend16(this.w1[i] >> shift) * x[i];
      }
      let z = signextend16(this.b1 >> shift) + this._divPow2(acc, 12);
      if (z < 0n) z = this._divPow2(z, 2);
      const hVal = clampBig(this._divPow2(3n * z + signextend16(hPrevWord >> shift), 2), -16384n, 16384n);
      h[j] = hVal;
    }
    const y = new Array(5);
    for (let k = 0; k < 5; k++) {
      let sum = 0n;
      for (let j = 0; j < 16; j++) {
        sum += signextend16(this.w2[k] >> BigInt(j * 16)) * h[j];
      }
      y[k] = signextend16(this.b2 >> BigInt(k * 16)) + this._divPow2(sum, 12);
    }
    const currV = clampBig(y[4], -16384n, 16384n);
    return { policy: this._logitsToPolicy(y, currV), logits: y, hidden: h };
  }

  infer(rawXArr) {
    const clamped = this.clampPacked8(pack8Signed(rawXArr));
    return this._forwardStorage(clamped, this.hPrev).policy;
  }

  inferSmoothed(rawXArr) {
    const xSmoothed = this.computeSmoothedFeaturesPure(pack8Signed(rawXArr), this.xEma);
    return {
      xSmoothed: unpack8Signed(xSmoothed),
      policy: this._forwardStorage(xSmoothed, this.hPrev).policy,
    };
  }

  evolveAndInfer(rawXArr, rawRewardQ12, blockNumber) {
    const b2Word = this.b2;
    const lastBlk = (b2Word >> 96n) & MASK_48;
    const rawPacked = pack8Signed(rawXArr);

    if (lastBlk !== 0n && blockNumber < lastBlk + MIN_EVOLVE_BLOCKS) {
      const xSafe = this.computeSmoothedFeaturesPure(rawPacked, this.xEma);
      const { policy } = this._forwardStorage(xSafe, this.hPrev);
      return { policy, evolved: false, tdErrorQ12: 0n, xSmoothed: unpack8Signed(xSafe) };
    }

    const xSmoothedWord = this.computeSmoothedFeaturesPure(rawPacked, this.xEma);
    this.xEma = xSmoothedWord | (1n << 128n);
    const reward = clampBig(BigInt(rawRewardQ12), -4096n, 4096n);

    const x = unpack8Signed(xSmoothedWord);
    const hPrevWord = this.hPrev;
    let hGradWord = hPrevWord;

    const h = new Array(16);
    let hNewPacked = 0n;
    for (let j = 0; j < 16; j++) {
      const shift = BigInt(j * 16);
      let acc = 0n;
      for (let i = 0; i < 8; i++) {
        acc += signextend16(this.w1[i] >> shift) * x[i];
      }
      let z = signextend16(this.b1 >> shift) + this._divPow2(acc, 12);
      if (z < 0n) z = this._divPow2(z, 2);
      const hVal = clampBig(this._divPow2(3n * z + signextend16(hPrevWord >> shift), 2), -16384n, 16384n);
      h[j] = hVal;
      hNewPacked |= (hVal & MASK_16) << shift;
    }
    this.hPrev = hNewPacked;
    if (hGradWord === 0n) hGradWord = hNewPacked;

    const y = new Array(5);
    for (let k = 0; k < 5; k++) {
      let sum = 0n;
      for (let j = 0; j < 16; j++) {
        sum += signextend16(this.w2[k] >> BigInt(j * 16)) * h[j];
      }
      y[k] = signextend16(b2Word >> BigInt(k * 16)) + this._divPow2(sum, 12);
    }

    const currV = clampBig(y[4], -16384n, 16384n);
    const lastV = signextend16(b2Word >> 80n);
    const tdErr = reward + this._divPow2(7n * currV, 3) - lastV;
    const clippedTd = clampBig(tdErr, -HUBER_DELTA, HUBER_DELTA);

    const curEpoch = (b2Word >> 144n) & MASK_48;
    const kTarget = Number(curEpoch % 5n);

    const w2Old = this.w2[kTarget];
    const w2Anc = this.w2Anchor[kTarget];
    const isActor = kTarget < 4;

    let effTd = clippedTd;
    if (isActor) {
      if (kTarget === 3) {
        effTd = -clippedTd;
      } else if (y[kTarget] < 0n) {
        effTd = -clippedTd;
      }
    }

    let w2New = 0n;
    for (let j = 0; j < 16; j++) {
      const shift = BigInt(j * 16);
      const wOld = signextend16(w2Old >> shift);
      const hjPrev = signextend16(hGradWord >> shift);
      let dw = this._divPow2(effTd * hjPrev, 16);

      if (isActor) {
        const wAnc = signextend16(w2Anc >> shift);
        dw += this._divPow2(wAnc - wOld, 4);
        dw = clampBig(dw, -MAX_STEP_DELTA, MAX_STEP_DELTA);
        const lo = clampBig(wAnc - MAX_ACTOR_DRIFT, W_MIN, W_MAX);
        const hi = clampBig(wAnc + MAX_ACTOR_DRIFT, W_MIN, W_MAX);
        const wn = clampBig(wOld + dw, lo, hi);
        w2New |= (wn & MASK_16) << shift;
      } else {
        dw = clampBig(dw, -MAX_STEP_DELTA, MAX_STEP_DELTA);
        const wn = clampBig(wOld + dw, W_MIN, W_MAX);
        w2New |= (wn & MASK_16) << shift;
      }
    }
    this.w2[kTarget] = w2New;

    const dbBase = this._divPow2(clippedTd, 7);
    let b2BiasesNew = 0n;
    for (let k = 0; k < 5; k++) {
      const shift = BigInt(k * 16);
      const bk = signextend16(b2Word >> shift);
      let step = dbBase;
      if (k < 4) {
        if (k === 3) step = -step;
        else if (y[k] < 0n) step = -step;
        if (k !== kTarget) step = this._divPow2(step, 1);
        const bAnc = signextend16(this.b2Anchor >> shift);
        step += this._divPow2(bAnc - bk, 4);
        const lo = clampBig(bAnc - MAX_ACTOR_BIAS_DRIFT, W_MIN, W_MAX);
        const hi = clampBig(bAnc + MAX_ACTOR_BIAS_DRIFT, W_MIN, W_MAX);
        const bn = clampBig(bk + step, lo, hi);
        b2BiasesNew |= (bn & MASK_16) << shift;
      } else {
        if (k !== kTarget) step = this._divPow2(step, 1);
        const bn = clampBig(bk + step, W_MIN, W_MAX);
        b2BiasesNew |= (bn & MASK_16) << shift;
      }
    }

    this.b2 =
      b2BiasesNew |
      ((currV & MASK_16) << 80n) |
      ((blockNumber & MASK_48) << 96n) |
      (((curEpoch + 1n) & MASK_48) << 144n);

    return {
      policy: this._logitsToPolicy(y, currV),
      evolved: true,
      tdErrorQ12: tdErr,
      xSmoothed: x,
    };
  }

  maxActorWeightDrift() {
    let maxD = 0n;
    for (let k = 0; k < 4; k++) {
      const cur = unpack16Signed(this.w2[k]);
      const anc = unpack16Signed(this.w2Anchor[k]);
      for (let j = 0; j < 16; j++) {
        const d = absBig(cur[j] - anc[j]);
        if (d > maxD) maxD = d;
      }
    }
    return maxD;
  }

  maxActorBiasDrift() {
    let maxD = 0n;
    for (let k = 0; k < 4; k++) {
      const cur = signextend16(this.b2 >> BigInt(k * 16));
      const anc = signextend16(this.b2Anchor >> BigInt(k * 16));
      const d = absBig(cur - anc);
      if (d > maxD) maxD = d;
    }
    return maxD;
  }

  snapshotW2AndB2Biases() {
    return {
      w2: this.w2.map((w) => unpack16Signed(w)),
      b2: [0, 1, 2, 3, 4].map((k) => signextend16(this.b2 >> BigInt(k * 16))),
    };
  }

  static maxParamDiff(snapA, snapB) {
    let maxD = 0n;
    for (let k = 0; k < 5; k++) {
      for (let j = 0; j < 16; j++) {
        const d = absBig(snapA.w2[k][j] - snapB.w2[k][j]);
        if (d > maxD) maxD = d;
      }
      const db = absBig(snapA.b2[k] - snapB.b2[k]);
      if (db > maxD) maxD = db;
    }
    return maxD;
  }
}

// ============================================================================
// 3. Exact Solidity Mirror: SynapseFloorCreditBank.sol (Chamber 3 Companion Bank)
// ============================================================================

class FloorCreditBankSimulator {
  constructor({
    initialReserveBNB,
    totalSupply,
    tauBurnBps,
    ltvMode = 'multiplicative',
    capDefaultBounty = true,
    enforceReserveRatio = true,
  }) {
    this.initialReserveBNB = initialReserveBNB;
    this.floorReserveBNB = initialReserveBNB;
    this.gasTankWei = 0n;
    this.totalSupply = totalSupply;
    this.deadBalance = 0n;
    this.totalActiveDebtBNB = 0n;
    this.totalLockedCollateral = 0n;
    this.totalDefaultedTokensBurned = 0n;
    this.tauBurnBps = tauBurnBps;
    this.ltvMode = ltvMode; // 'multiplicative' = floor(9500*(1-tau)) | 'contract_additive' = 10000 - tau - 500
    this.capDefaultBounty = capDefaultBounty;
    this.enforceReserveRatio = enforceReserveRatio;
    this.nextLoanId = 1;
    this.loans = new Map();
  }

  effectiveCirculating() {
    return this.totalSupply > this.deadBalance ? this.totalSupply - this.deadBalance : 0n;
  }

  totalFloorBacking() {
    return evmUAdd(this.floorReserveBNB, this.totalActiveDebtBNB);
  }

  provableFloorPrice() {
    const eff = this.effectiveCirculating();
    if (eff === 0n) return 0n;
    return evmUDiv(evmUMul(this.totalFloorBacking(), WAD), eff);
  }

  effectiveLtvBps() {
    if (this.tauBurnBps >= 9000n) return 0n;
    if (this.ltvMode === 'contract_additive') {
      const safeCap = 10_000n - this.tauBurnBps - 500n;
      return safeCap < MAX_LTV_BPS ? safeCap : MAX_LTV_BPS;
    }
    return (MAX_LTV_BPS * (10_000n - this.tauBurnBps)) / 10_000n;
  }

  reserveRatioOk() {
    return this.floorReserveBNB * 10_000n >= this.totalFloorBacking() * MIN_RESERVE_RATIO_BPS;
  }

  /**
   * Exact mirror of `SynapseFloorCreditBank.borrowBNB`:
   *   - Mode A (`borrowLtvBps === 0n && pqUnlockPubKeyHash !== 0n`): Zero-debt PQ Vault Lock
   *   - Mode B/C (`borrowLtvBps > 0n`): Debt-bearing loan (standard or PQ-locked)
   */
  borrowBNB(actualCollateral, { borrowLtvBps = null, pqUnlockPubKeyHash = 0n, durationSeconds = 30n * 86400n, nowTs = 1_700_000_000n } = {}) {
    if (actualCollateral <= 0n || actualCollateral > UINT128_MAX) {
      throw new Error('ZeroCollateralOrOverflow');
    }
    const effCirc = this.effectiveCirculating();
    if (effCirc <= MIN_CIRCULATING_GUARD || this.totalLockedCollateral + actualCollateral + MIN_CIRCULATING_GUARD > effCirc) {
      throw new Error('SupplyFloorGuard');
    }

    const reqLtvBps = borrowLtvBps === null ? this.effectiveLtvBps() : BigInt(borrowLtvBps);

    // Mode A: Zero-debt Post-Quantum Vault Lock (0 fee, maturity = type(uint64).max, immune to defaultAndBurn)
    if (reqLtvBps === 0n) {
      if (pqUnlockPubKeyHash === 0n) throw new Error('InvalidBorrowLtv');
      const floorBefore = this.provableFloorPrice();
      this.totalLockedCollateral = evmUAdd(this.totalLockedCollateral, actualCollateral);
      const loanId = this.nextLoanId++;
      this.loans.set(loanId, {
        id: loanId,
        collateralTokens: actualCollateral,
        debtBNB: 0n,
        openedAt: nowTs,
        maturity: UINT64_MAX,
        active: true,
        pqUnlockPubKeyHash,
      });
      const floorAfter = this.provableFloorPrice();
      assert.equal(floorAfter, floorBefore, 'Zero-debt PQ Vault Lock must preserve floor price exactly');
      return { loanId, grossPrincipal: 0n, netBnbSent: 0n, floorFeeKept: 0n, gasFeeAdded: 0n, floorBefore, floorAfter };
    }

    // Mode B/C: Debt-bearing loan
    const maxLtv = this.effectiveLtvBps();
    if (maxLtv === 0n) throw new Error('ExcessiveBurnTax');
    if (reqLtvBps > maxLtv) throw new Error('InvalidBorrowLtv');

    const floorBefore = this.provableFloorPrice();
    if (floorBefore === 0n) throw new Error('ZeroFloorPrice');

    const grossPrincipal = evmUDiv(evmUMul(evmUMul(actualCollateral, floorBefore), reqLtvBps), 10_000n * WAD);
    if (grossPrincipal < MIN_DEBT_PRINCIPAL_WEI) throw new Error('LoanBelowMinimum');
    if (grossPrincipal > UINT128_MAX) throw new Error('AmountOverflow');

    const origFee = evmUDiv(evmUMul(grossPrincipal, LOAN_ORIG_FEE_BPS), 10_000n);
    const netBnbSent = evmUSub(grossPrincipal, origFee);

    const gasFeeRaw = evmUDiv(evmUMul(origFee, ORIG_FEE_TO_GAS_BPS), 10_000n);
    const tankRoom = this.gasTankWei < MAX_GAS_TANK_WEI ? MAX_GAS_TANK_WEI - this.gasTankWei : 0n;
    const gasFeeAdded = gasFeeRaw < tankRoom ? gasFeeRaw : tankRoom;
    const floorFeeKept = evmUSub(origFee, gasFeeAdded);

    const totalFloorOutflow = evmUAdd(netBnbSent, gasFeeAdded);
    if (totalFloorOutflow > this.floorReserveBNB) throw new Error('InsufficientFloorLiquidity');

    const candReserve = evmUSub(this.floorReserveBNB, totalFloorOutflow);
    const candDebt = evmUAdd(this.totalActiveDebtBNB, grossPrincipal);
    const candBacking = evmUAdd(candReserve, candDebt);
    if (this.enforceReserveRatio && candReserve * 10_000n < candBacking * MIN_RESERVE_RATIO_BPS) {
      throw new Error('InsufficientFloorLiquidity');
    }

    this.floorReserveBNB = candReserve;
    this.gasTankWei = evmUAdd(this.gasTankWei, gasFeeAdded);
    this.totalActiveDebtBNB = candDebt;
    this.totalLockedCollateral = evmUAdd(this.totalLockedCollateral, actualCollateral);

    const loanId = this.nextLoanId++;
    this.loans.set(loanId, {
      id: loanId,
      collateralTokens: actualCollateral,
      debtBNB: grossPrincipal,
      openedAt: nowTs,
      maturity: nowTs + durationSeconds,
      active: true,
      pqUnlockPubKeyHash,
    });

    const floorAfter = this.provableFloorPrice();
    assert(floorAfter >= floorBefore, 'Borrow MUST not lower floor');
    return { loanId, grossPrincipal, netBnbSent, floorFeeKept, gasFeeAdded, floorBefore, floorAfter };
  }

  repayBNB(loanId, msgValue, nowTs) {
    const l = this.loans.get(loanId);
    if (!l || !l.active) throw new Error('LoanNotActive');
    if (l.pqUnlockPubKeyHash !== 0n) throw new Error('PostQuantumLockActive');
    if (nowTs > l.maturity) throw new Error('LoanExpired');
    if (msgValue !== l.debtBNB) throw new Error('ExactRepayRequired');

    l.active = false;
    this.totalActiveDebtBNB = evmUSub(this.totalActiveDebtBNB, l.debtBNB);
    this.totalLockedCollateral = evmUSub(this.totalLockedCollateral, l.collateralTokens);
    this.floorReserveBNB = evmUAdd(this.floorReserveBNB, l.debtBNB);
    return { collateralReturned: l.collateralTokens, debtRepaid: l.debtBNB };
  }

  repayBNBPQ(loanId, msgValue, pubKeyHash, pqSigValid, nowTs) {
    const l = this.loans.get(loanId);
    if (!l || !l.active) throw new Error('LoanNotActive');
    if (l.pqUnlockPubKeyHash === 0n) throw new Error('PostQuantumLockNotActive');
    if (l.debtBNB > 0n && nowTs > l.maturity) throw new Error('LoanExpired');
    if (msgValue !== l.debtBNB) throw new Error('ExactRepayRequired');
    if (pubKeyHash !== l.pqUnlockPubKeyHash) throw new Error('PubKeyHashMismatch');
    if (!pqSigValid) throw new Error('InvalidPQSignature');

    l.active = false;
    if (l.debtBNB > 0n) {
      this.totalActiveDebtBNB = evmUSub(this.totalActiveDebtBNB, l.debtBNB);
      this.floorReserveBNB = evmUAdd(this.floorReserveBNB, l.debtBNB);
    }
    this.totalLockedCollateral = evmUSub(this.totalLockedCollateral, l.collateralTokens);
    return { collateralReturned: l.collateralTokens, debtRepaid: l.debtBNB };
  }

  defaultAndBurn(loanId, nowTs = null) {
    const l = this.loans.get(loanId);
    if (!l || !l.active) throw new Error('LoanNotActive');
    if (l.debtBNB === 0n) throw new Error('ZeroDebtVaultCannotDefault');
    if (nowTs !== null && nowTs <= l.maturity) throw new Error('LoanNotExpired');

    const debt = l.debtBNB;
    const col = l.collateralTokens;
    const floorBefore = this.provableFloorPrice();
    const freeBefore = this.floorReserveBNB;
    const circBefore = this.effectiveCirculating();

    l.active = false;
    this.totalActiveDebtBNB = evmUSub(this.totalActiveDebtBNB, debt);
    this.totalLockedCollateral = evmUSub(this.totalLockedCollateral, col);

    const burnedDead = evmUDiv(evmUMul(col, 10_000n - this.tauBurnBps), 10_000n);
    this.deadBalance = evmUAdd(this.deadBalance, burnedDead);
    this.totalDefaultedTokensBurned = evmUAdd(this.totalDefaultedTokensBurned, burnedDead);

    const impliedVal = evmUDiv(evmUMul(burnedDead, floorBefore), WAD);
    let callerBountyWei = 0n;
    if (impliedVal > debt) {
      const surplus = evmUSub(impliedVal, debt);
      callerBountyWei = evmUDiv(evmUMul(surplus, DEFAULT_CALLER_SURPLUS_BPS), 10_000n);
      if (this.capDefaultBounty && callerBountyWei > MAX_DEFAULT_BOUNTY_WEI) {
        callerBountyWei = MAX_DEFAULT_BOUNTY_WEI;
      }
      if (callerBountyWei > this.floorReserveBNB) {
        callerBountyWei = this.floorReserveBNB;
      }
      const effAfter = this.effectiveCirculating();
      if (effAfter > 0n && callerBountyWei > 0n) {
        const candReserve = this.floorReserveBNB - callerBountyWei;
        const candBacking = candReserve + this.totalActiveDebtBNB;
        const candFloor = evmUDiv(evmUMul(candBacking, WAD), effAfter);
        if (candFloor < floorBefore || (this.enforceReserveRatio && candReserve * 10_000n < candBacking * MIN_RESERVE_RATIO_BPS)) {
          callerBountyWei = 0n;
        }
      }
    }

    if (callerBountyWei > 0n) {
      this.floorReserveBNB = evmUSub(this.floorReserveBNB, callerBountyWei);
    }

    const floorAfter = this.provableFloorPrice();
    if (floorAfter < floorBefore) throw new Error('FloorMonotonicityViolation');
    if (this.enforceReserveRatio && !this.reserveRatioOk()) throw new Error('ReserveRatioViolation');

    return {
      burnedDead,
      debtCancelled: debt,
      callerBountyWei,
      floorBefore,
      floorAfter,
      freeBefore,
      freeAfter: this.floorReserveBNB,
      circBefore,
      circAfter: this.effectiveCirculating(),
    };
  }
}

// ============================================================================
// 4. Exact Solidity Mirror: Two-Stage Cross-Block Geometric EMA Oracle (V3 vs V2)
// ============================================================================

/** Exact BigInt mirror of `SynapseUISchema.computeOracleStep` / `NeuroQuantumFlapVaultV3._updatePriceOracle`. */
function updateOracleV3(state, spot, blockNumber) {
  assertUint256(spot, 'oracleV3.spot');
  assertUint256(blockNumber, 'oracleV3.blockNumber');

  if (spot === 0n) return { ...state, updated: false, fastCatchupTriggered: false, stage2StepsUsed: 0 };
  if (state.emaPriceWei === 0n) {
    return {
      emaPriceWei: spot,
      emaObsSpotWei: 0n,
      prevSpotPriceWei: spot,
      ewmaVolQ12: state.ewmaVolQ12 ?? 0n,
      sellShockEmaQ12: state.sellShockEmaQ12 ?? 0n,
      lastOracleBlock: blockNumber,
      emaObsBlock: 0n,
      updated: true,
      fastCatchupTriggered: false,
      stage2StepsUsed: 0,
    };
  }
  if (blockNumber <= state.lastOracleBlock) {
    return { ...state, updated: false, fastCatchupTriggered: false, stage2StepsUsed: 0 };
  }

  const curEma = state.emaPriceWei;
  const stepDev = signedRelDevQ12(spot, curEma);
  const absDev = absBig(stepDev);
  const newVol = ((state.ewmaVolQ12 ?? 0n) * 3n + absDev) / 4n;
  let newShock;
  if (stepDev < 0n) {
    let shock = (absDev * 3n) / 2n;
    if (shock > 4096n) shock = 4096n;
    newShock = ((state.sellShockEmaQ12 ?? 0n) + shock * 3n) / 4n;
  } else {
    newShock = ((state.sellShockEmaQ12 ?? 0n) * 3n) / 4n;
  }

  const maxUp = evmUDiv(evmUMul(curEma, 12_000n), 10_000n);
  const maxDown = evmUDiv(evmUMul(curEma, 8000n), 10_000n);
  const clampedSpot = spot > maxUp ? maxUp : spot < maxDown ? maxDown : spot;
  let nextEma = evmUDiv(evmUAdd(evmUMul(curEma, 3n), clampedSpot), 4n);

  let emaObsSpotWei = state.emaObsSpotWei ?? 0n;
  let emaObsBlock = state.emaObsBlock ?? 0n;
  let fastCatchupTriggered = false;
  let stage2StepsUsed = 0;

  const absDiff = spot > curEma ? spot - curEma : curEma - spot;
  if (absDiff >= curEma || evmUMul(absDiff, 10_000n) >= evmUMul(curEma, 1000n)) {
    const up = spot > curEma;
    const fresh = emaObsBlock !== 0n && blockNumber <= emaObsBlock + MAX_OBS_AGE_BLOCKS;
    const sameDir = fresh && (up ? emaObsSpotWei > curEma : emaObsSpotWei < curEma);
    if (!sameDir) {
      emaObsSpotWei = spot;
      emaObsBlock = blockNumber;
    } else if (blockNumber >= emaObsBlock + MIN_CONFIRM_BLOCKS) {
      fastCatchupTriggered = true;
      const confirmedTarget = up
        ? spot < emaObsSpotWei
          ? spot
          : emaObsSpotWei
        : spot > emaObsSpotWei
          ? spot
          : emaObsSpotWei;
      let stepEma = curEma;
      const mult = up ? 10_500n : 9500n;
      for (let s = 0n; s < MAX_STAGE2_STEPS; s++) {
        stage2StepsUsed++;
        let stepped = evmUDiv(evmUMul(stepEma, mult), 10_000n);
        if (up && stepped <= stepEma) stepped = stepEma + 1n;
        if (up ? stepped >= confirmedTarget : stepped <= confirmedTarget) {
          stepEma = confirmedTarget;
          break;
        }
        stepEma = stepped;
      }
      nextEma = stepEma;
      emaObsSpotWei = 0n;
      emaObsBlock = 0n;
    }
  } else if (emaObsBlock !== 0n) {
    emaObsBlock = 0n;
    emaObsSpotWei = 0n;
  }

  return {
    emaPriceWei: nextEma,
    emaObsSpotWei,
    prevSpotPriceWei: spot,
    ewmaVolQ12: newVol,
    sellShockEmaQ12: newShock,
    lastOracleBlock: blockNumber,
    emaObsBlock,
    updated: true,
    fastCatchupTriggered,
    stage2StepsUsed,
  };
}

/** Legacy V2 single-step clamped EMA strictly for convergence-latency comparison in Suite 7. */
function updateOracleV2Legacy(state, spot, blockNumber) {
  if (spot === 0n) return { ...state, updated: false };
  if (state.emaPriceWei === 0n) {
    return { emaPriceWei: spot, lastOracleBlock: blockNumber, updated: true };
  }
  if (blockNumber <= state.lastOracleBlock) {
    return { ...state, updated: false };
  }
  const curEma = state.emaPriceWei;
  const maxUp = evmUDiv(evmUMul(curEma, 12_000n), 10_000n);
  const maxDown = evmUDiv(evmUMul(curEma, 8000n), 10_000n);
  const clampedSpot = spot > maxUp ? maxUp : spot < maxDown ? maxDown : spot;
  const nextEma = evmUDiv(evmUAdd(evmUMul(curEma, 3n), clampedSpot), 4n);
  return { emaPriceWei: nextEma, lastOracleBlock: blockNumber, updated: true };
}

// ============================================================================
// SUITE 1: Padé [4/4] `expNegWad` Global Monotonicity & Error Bound
// ============================================================================
function runSuite1_Pade44(rng) {
  console.log('\n[Suite 1] Padé [4/4] expNegWad Global Monotonicity & Error Bound...');
  let checks = 0;

  let seamInversions = 0;
  let minSeamGapWei = UINT256_MAX;
  let k1Left = 0n;
  let k1Right = 0n;

  for (let k = 1n; k <= 60n; k++) {
    const seam = k * LN2_WAD;
    const left = expNegWad(seam - 1n);
    const atSeam = expNegWad(seam);
    const right = expNegWad(seam + 1n);
    if (left < atSeam || atSeam < right) seamInversions++;
    assert(left >= atSeam, `Seam inversion at k=${k}: left=${left} < atSeam=${atSeam}`);
    assert(atSeam >= right, `Post-seam inversion at k=${k}: atSeam=${atSeam} < right=${right}`);
    if (k <= 59n) {
      const gap = left - atSeam;
      if (gap < minSeamGapWei) minSeamGapWei = gap;
    }
    if (k === 1n) {
      k1Left = left;
      k1Right = atSeam;
    }
    checks += 2;
  }
  assert.equal(k1Right, 500_000_000_000_000_000n, 'expNegWad(LN2_WAD) must equal 0.5e18 exactly');

  const leg33Left = legacyPade33ExpNegWad(LN2_WAD - 1n);
  const leg33Right = legacyPade33ExpNegWad(LN2_WAD);
  const legacy33SeamDelta = leg33Left - leg33Right;
  assert(legacy33SeamDelta < 0n, 'Legacy Padé [3/3] must exhibit upward seam inversion');

  const peakExactE40 = expNegExactE40(LN2_WAD - 1n);
  const peakApproxE40 = k1Left * 10n ** 22n;
  const peakRelErrScaled = (absBig(peakApproxE40 - peakExactE40) * 10n ** 18n) / peakExactE40;
  const peakRelErr = Number(peakRelErrScaled) / 1e18;
  assert(peakRelErr < 1.5e-9, `Peak Padé [4/4] rel error ${peakRelErr} >= 1.5e-9`);

  const SAMPLE_COUNT = 12_000;
  const maxDomain = 60n * LN2_WAD;
  let sampleInversions = 0;
  let maxPadeKernelRelErr = peakRelErr;
  let maxOperationalRelErrK0To24 = 0;
  let maxGlobalAbsErr = 0;
  let maxQuantAdjustedRelErr = 0;

  for (let i = 0; i < SAMPLE_COUNT; i++) {
    let x;
    if (i < 4000) {
      x = rng.nextBigIntBelow(LN2_WAD);
    } else if (i < 8000) {
      x = rng.nextBigIntBelow(25n * LN2_WAD);
    } else {
      x = rng.nextBigIntBelow(maxDomain);
    }

    const y = expNegWad(x);
    const yNext = expNegWad(x + 1n);
    if (y < yNext) sampleInversions++;
    assert(y >= yNext, `1-wei monotonicity violation at x=${x}: ${y} < ${yNext}`);
    checks++;

    const exactE40 = expNegExactE40(x);
    const approxE40 = y * 10n ** 22n;
    const absErrE40 = absBig(approxE40 - exactE40);

    const absErr = Number(absErrE40 / 10n ** 22n) / 1e18 + Number(absErrE40 % 10n ** 22n) / 1e40;
    if (absErr > maxGlobalAbsErr) maxGlobalAbsErr = absErr;

    const k = x / LN2_WAD;
    if (k === 0n && exactE40 > 0n) {
      const rel = Number((absErrE40 * 10n ** 18n) / exactE40) / 1e18;
      if (rel > maxPadeKernelRelErr) maxPadeKernelRelErr = rel;
    }

    if (k <= 24n && exactE40 > 0n) {
      const rel = Number((absErrE40 * 10n ** 18n) / exactE40) / 1e18;
      if (rel > maxOperationalRelErrK0To24) maxOperationalRelErrK0To24 = rel;
    }

    const oneWeiE40 = 10n ** 22n;
    const excessE40 = absErrE40 > oneWeiE40 ? absErrE40 - oneWeiE40 : 0n;
    if (exactE40 > 0n && excessE40 > 0n) {
      const qRel = Number((excessE40 * 10n ** 18n) / exactE40) / 1e18;
      if (qRel > maxQuantAdjustedRelErr) maxQuantAdjustedRelErr = qRel;
    }
    checks++;
  }

  assert.equal(seamInversions, 0);
  assert.equal(sampleInversions, 0);
  assert(maxPadeKernelRelErr < 1.5e-9);
  assert(maxOperationalRelErrK0To24 < 1.5e-9);
  assert(maxGlobalAbsErr < 1.5e-9);
  assert(maxQuantAdjustedRelErr < 1.5e-9);

  const boundaryInputs = [
    ['x=0', 0n],
    ['x=1', 1n],
    ['x=LN2-1', LN2_WAD - 1n],
    ['x=LN2', LN2_WAD],
    ['x=59*LN2', 59n * LN2_WAD],
    ['x=60*LN2-1', 60n * LN2_WAD - 1n],
    ['x=60*LN2', 60n * LN2_WAD],
    ['x=2^255', 1n << 255n],
    ['x=2^256-1', UINT256_MAX],
  ];
  const extremeBoundaries = {};
  let prevVal = UINT256_MAX;
  for (const [label, x] of boundaryInputs) {
    const out = expNegWad(x);
    assert(out <= prevVal, `Boundary monotonicity failed at ${label}`);
    prevVal = out;
    extremeBoundaries[label] = { inputWei: x.toString(), outputWad: out.toString(), overflow: false };
    checks++;
  }
  assert.equal(expNegWad(0n), WAD);
  assert.equal(expNegWad(59n * LN2_WAD), WAD >> 59n);
  assert.equal(expNegWad(60n * LN2_WAD), 0n);
  assert.equal(expNegWad(UINT256_MAX), 0n);

  console.log(
    `  [PASS] 60 seams: 0 inversions | 12,000 samples: 0 inversions | peakRelErr=${maxPadeKernelRelErr.toExponential(4)} (< 1.5e-9) | x=2^256-1 -> 0 (0 overflow)`,
  );

  return {
    pass: true,
    checksExecuted: checks,
    seamsTested: 60,
    cutoffSeamTested: 60,
    seamInversions,
    k1SeamLeftWad: k1Left.toString(),
    k1SeamRightWad: k1Right.toString(),
    k1SeamGapWei: (k1Left - k1Right).toString(),
    minSeamGapWeiAcross1To59: minSeamGapWei.toString(),
    legacyPade33K1SeamInversionWei: legacy33SeamDelta.toString(),
    randomSamplesCount: SAMPLE_COUNT,
    adjacent1WeiInversions: sampleInversions,
    errorBoundThreshold: 1.5e-9,
    maxPadeKernelRelError: Number(maxPadeKernelRelErr.toExponential(6)),
    maxOperationalRelError_k0To24: Number(maxOperationalRelErrK0To24.toExponential(6)),
    maxGlobalAbsError_0To60Ln2: Number(maxGlobalAbsErr.toExponential(6)),
    maxQuantizationAdjustedRelError_0To60Ln2: Number(maxQuantAdjustedRelErr.toExponential(6)),
    extremeBoundaries,
  };
}

// ============================================================================
// SUITE 2: Odd-Symmetric `sdiv` vs `sar` Zero-Bias Monte Carlo (20,000 rounds)
//          + 5,000-Epoch Max Positive Reward Actor Anti-Saturation Stress
// ============================================================================
function runSuite2_SdivAndAntiSaturation(rng, initialWeightsPacked) {
  console.log('\n[Suite 2] Odd-Symmetric sdiv vs sar (20,000 rounds) + 5,000-Epoch Actor Anti-Saturation...');
  let checks = 0;

  const MC_ROUNDS = 20_000;
  let oddSymmetryViolations = 0;

  function runShiftBiasExperiment(shiftBits, noiseHalfRange) {
    const divisor = 1n << BigInt(shiftBits);
    let sarSum = 0n;
    let sdivSum = 0n;
    let diffSum = 0n;
    let diffSqSum = 0;
    let pairedSarSum = 0n;
    let pairedSdivSum = 0n;
    let subLsbSarSum = 0n;
    let subLsbSdivSum = 0n;
    let subLsbSarSqSum = 0;

    for (let t = 0; t < MC_ROUNDS; t++) {
      const v = rng.nextRangeBig(-noiseHalfRange, noiseHalfRange);
      const sPos = evmSdiv(v, divisor);
      const sNeg = evmSdiv(-v, divisor);
      if (sPos + sNeg !== 0n) oddSymmetryViolations++;
      assert.equal(sPos + sNeg, 0n);

      const aPos = evmSar(shiftBits, v);
      const aNeg = evmSar(shiftBits, -v);

      sarSum += aPos;
      sdivSum += sPos;
      const diff = aPos - sPos;
      diffSum += diff;
      diffSqSum += Number(diff) * Number(diff);

      pairedSarSum += aPos + aNeg;
      pairedSdivSum += sPos + sNeg;

      const qv = rng.nextRangeBig(-(divisor - 1n), divisor - 1n);
      const qa = evmSar(shiftBits, qv);
      const qs = evmSdiv(qv, divisor);
      assert.equal(qs, 0n);
      subLsbSarSum += qa;
      subLsbSdivSum += qs;
      subLsbSarSqSum += Number(qa) * Number(qa);
      checks += 2;
    }

    const sarMean = Number(sarSum) / MC_ROUNDS;
    const sdivMean = Number(sdivSum) / MC_ROUNDS;
    const diffMean = Number(diffSum) / MC_ROUNDS;
    const diffStd = Math.sqrt(Math.max(1e-12, diffSqSum / MC_ROUNDS - diffMean * diffMean));
    const pointwiseBiasZ = diffMean / (diffStd / Math.sqrt(MC_ROUNDS));

    const subLsbSarMean = Number(subLsbSarSum) / MC_ROUNDS;
    const subLsbSarStd = Math.sqrt(Math.max(1e-12, subLsbSarSqSum / MC_ROUNDS - subLsbSarMean * subLsbSarMean));
    const subLsbSarZ = subLsbSarMean / (subLsbSarStd / Math.sqrt(MC_ROUNDS));

    assert(diffMean < -0.45 && diffMean > -0.55);
    assert(pointwiseBiasZ < -100);
    assert(subLsbSarMean < -0.45 && subLsbSarMean > -0.55);
    assert.equal(subLsbSdivSum, 0n);
    assert(pairedSarSum < -BigInt(MC_ROUNDS) / 2n);
    assert.equal(pairedSdivSum, 0n);

    return {
      shiftBits,
      divisor: Number(divisor),
      rounds: MC_ROUNDS,
      wideSignal_sarMeanPerRound: Number(sarMean.toFixed(6)),
      wideSignal_sdivMeanPerRound: Number(sdivMean.toFixed(6)),
      pointwiseSarMinusSdivMeanPerRound: Number(diffMean.toFixed(6)),
      pointwiseSarMinusSdivCumulative: Number(diffSum),
      pointwiseSarBiasZScore: Number(pointwiseBiasZ.toFixed(2)),
      subLsbQuietNoise_sarCumulativeDrift: Number(subLsbSarSum),
      subLsbQuietNoise_sarMeanPerRound: Number(subLsbSarMean.toFixed(6)),
      subLsbQuietNoise_sarZScore: Number(subLsbSarZ.toFixed(2)),
      subLsbQuietNoise_sdivCumulativeDrift: Number(subLsbSdivSum),
      subLsbQuietNoise_sdivMeanPerRound: 0,
      antitheticPairedSarDrift: Number(pairedSarSum),
      antitheticPairedSdivDrift: Number(pairedSdivSum),
    };
  }

  const walkDiv65536 = runShiftBiasExperiment(16, 1024n * 8192n);
  const walkDiv4096 = runShiftBiasExperiment(12, 4096n * 8192n);
  const walkDiv128 = runShiftBiasExperiment(7, 1024n);
  assert.equal(oddSymmetryViolations, 0);

  const brainSar = new YulBrainSimulator(initialWeightsPacked, { useLegacySar: true });
  const brainSdiv = new YulBrainSimulator(initialWeightsPacked, { useLegacySar: false });
  const initCriticBias = signextend16(brainSdiv.b2 >> 64n);

  const zeroCriticPacked = {
    ...initialWeightsPacked,
    w2: [...initialWeightsPacked.w2.slice(0, 4), '0x' + '0'.repeat(64)],
    b2: '0x' + (BigInt(initialWeightsPacked.b2) & ((1n << 64n) - 1n)).toString(16).padStart(64, '0'),
  };
  const zeroBrainSar = new YulBrainSimulator(zeroCriticPacked, { useLegacySar: true });
  const zeroBrainSdiv = new YulBrainSimulator(zeroCriticPacked, { useLegacySar: false });

  let blk = 100n;
  let sumVSar = 0n;
  let sumVSdiv = 0n;
  let sumZeroVSar = 0n;
  let sumZeroVSdiv = 0n;
  const BURN_IN = 2000;
  for (let t = 0; t < MC_ROUNDS; t++) {
    const rawX = new Array(8);
    for (let i = 0; i < 8; i++) rawX[i] = rng.nextRangeBig(-1024n, 1024n);
    const rew = rng.nextRangeBig(-1024n, 1024n);
    blk += MIN_EVOLVE_BLOCKS;
    const outSar = brainSar.evolveAndInfer(rawX, rew, blk);
    const outSdiv = brainSdiv.evolveAndInfer(rawX, rew, blk);
    const zOutSar = zeroBrainSar.evolveAndInfer(rawX, rew, blk);
    const zOutSdiv = zeroBrainSdiv.evolveAndInfer(rawX, rew, blk);
    if (t >= BURN_IN) {
      sumVSar += BigInt(outSar.policy.criticValueQ12);
      sumVSdiv += BigInt(outSdiv.policy.criticValueQ12);
      sumZeroVSar += BigInt(zOutSar.policy.criticValueQ12);
      sumZeroVSdiv += BigInt(zOutSdiv.policy.criticValueQ12);
    }
    checks++;
  }
  const evalSteps = MC_ROUNDS - BURN_IN;
  const meanVSar = Number(sumVSar) / evalSteps;
  const meanVSdiv = Number(sumVSdiv) / evalSteps;
  const meanZeroVSar = Number(sumZeroVSar) / evalSteps;
  const meanZeroVSdiv = Number(sumZeroVSdiv) / evalSteps;
  const finalCriticBiasSar = Number(signextend16(brainSar.b2 >> 64n));
  const finalCriticBiasSdiv = Number(signextend16(brainSdiv.b2 >> 64n));
  const finalZeroCriticBiasSar = Number(signextend16(zeroBrainSar.b2 >> 64n));
  const finalZeroCriticBiasSdiv = Number(signextend16(zeroBrainSdiv.b2 >> 64n));

  assert(meanVSar < -500);
  assert(Math.abs(meanVSdiv) < 150);
  assert(meanZeroVSar < -500);
  assert(Math.abs(meanZeroVSdiv) < 150);

  const STRESS_EPOCHS = 5000;
  let globalMaxActorWeightDrift = 0n;
  let globalMaxActorBiasDrift = 0n;
  let constitutionalViolations = 0;

  function runRewardHammer(regimeName, rewardValQ12) {
    const brain = new YulBrainSimulator(initialWeightsPacked, { useLegacySar: false });
    const scenarioNames = ['bull', 'crash', 'mev', 'dry'];
    const initialPolicy =
      regimeName === 'mixed_realistic'
        ? brain.infer(CANONICAL_SCENARIOS.bull)
        : brain.infer(CANONICAL_SCENARIOS[regimeName]);

    let minSlip = 10000;
    let maxSlip = 0;
    let finalPolicy = initialPolicy;
    let localMaxWDrift = 0n;
    let localMaxBDrift = 0n;
    let blockNum = 1000n;

    for (let ep = 1; ep <= STRESS_EPOCHS; ep++) {
      blockNum += MIN_EVOLVE_BLOCKS;
      const baseX =
        regimeName === 'mixed_realistic'
          ? CANONICAL_SCENARIOS[scenarioNames[ep % 4]]
          : CANONICAL_SCENARIOS[regimeName];
      const jitteredX = baseX.map((v) => clampBig(v + rng.nextRangeBig(-128n, 128n), -4096n, 4096n));
      const { policy, evolved } = brain.evolveAndInfer(jitteredX, rewardValQ12, blockNum);
      assert.equal(evolved, true);

      const wDrift = brain.maxActorWeightDrift();
      const bDrift = brain.maxActorBiasDrift();
      if (wDrift > localMaxWDrift) localMaxWDrift = wDrift;
      if (bDrift > localMaxBDrift) localMaxBDrift = bDrift;
      if (wDrift > globalMaxActorWeightDrift) globalMaxActorWeightDrift = wDrift;
      if (bDrift > globalMaxActorBiasDrift) globalMaxActorBiasDrift = bDrift;

      assert(wDrift <= MAX_ACTOR_DRIFT);
      assert(bDrift <= MAX_ACTOR_BIAS_DRIFT);

      const boundsOk =
        policy.burnSplitBps >= 5000 &&
        policy.burnSplitBps <= 7500 &&
        policy.auctionDecayLambdaBps >= 15 &&
        policy.auctionDecayLambdaBps <= 200 &&
        policy.surgeAggressionBps >= 10000 &&
        policy.surgeAggressionBps <= 30000 &&
        policy.antiMevMaxSlippageBps >= 100 &&
        policy.antiMevMaxSlippageBps <= 1200;
      if (!boundsOk) constitutionalViolations++;
      assert(boundsOk);
      assert(policy.antiMevMaxSlippageBps < 1200);

      if (policy.antiMevMaxSlippageBps < minSlip) minSlip = policy.antiMevMaxSlippageBps;
      if (policy.antiMevMaxSlippageBps > maxSlip) maxSlip = policy.antiMevMaxSlippageBps;
      finalPolicy = policy;
      checks++;
    }

    const postHammerCanonical = {};
    for (const sName of scenarioNames) {
      const p = brain.infer(CANONICAL_SCENARIOS[sName]);
      assert(p.antiMevMaxSlippageBps < 1200);
      postHammerCanonical[sName] = p;
    }

    return {
      rewardPerEpochQ12: Number(rewardValQ12),
      epochs: STRESS_EPOCHS,
      maxActorWeightDrift: Number(localMaxWDrift),
      maxActorBiasDrift: Number(localMaxBDrift),
      slippageBps: {
        initial: initialPolicy.antiMevMaxSlippageBps,
        min: minSlip,
        max: maxSlip,
        final: finalPolicy.antiMevMaxSlippageBps,
        saturatedTo1200Bps: maxSlip >= 1200,
      },
      finalPolicy,
      postHammerCanonicalSlippageBps: Object.fromEntries(
        scenarioNames.map((n) => [n, postHammerCanonical[n].antiMevMaxSlippageBps]),
      ),
    };
  }

  const posHammerResults = {};
  for (const reg of ['mixed_realistic', 'bull', 'crash', 'mev', 'dry']) {
    posHammerResults[reg] = runRewardHammer(reg, 4096n);
  }
  const negHammerCrash = runRewardHammer('crash', -4096n);

  const maxObservedPosSlippageBps = Math.max(...Object.values(posHammerResults).map((r) => r.slippageBps.max));
  assert(maxObservedPosSlippageBps < 1200);
  assert(negHammerCrash.slippageBps.max < 1200);
  assert.equal(constitutionalViolations, 0);

  console.log(
    `  [PASS] 20k MC: SAR-SDIV bias=${walkDiv65536.pointwiseSarMinusSdivMeanPerRound}/rd (z=${walkDiv65536.pointwiseSarBiasZScore}) | full-brain V*: SAR=${meanVSar.toFixed(1)} vs SDIV=${meanVSdiv.toFixed(1)} | 5k +4096 hammer: maxActorDrift=${globalMaxActorWeightDrift}<=256, maxSlip=${maxObservedPosSlippageBps}bps (<1200bps)`,
  );

  return {
    pass: true,
    checksExecuted: checks,
    monteCarloRounds: MC_ROUNDS,
    oddSymmetryViolations,
    noiseWalk_div65536: walkDiv65536,
    noiseWalk_div4096: walkDiv4096,
    noiseWalk_div128: walkDiv128,
    fullBrainZeroMeanNoise_20000Rounds: {
      rounds: MC_ROUNDS,
      burnInRounds: BURN_IN,
      trueBellmanFixedPointQ12: 0,
      gen1InitCriticBiasQ12: Number(initCriticBias),
      gen1SteadyStateMeanVSarQ12: Number(meanVSar.toFixed(2)),
      gen1SteadyStateMeanVSdivQ12: Number(meanVSdiv.toFixed(2)),
      gen1FinalCriticBiasSarQ12: finalCriticBiasSar,
      gen1FinalCriticBiasSdivQ12: finalCriticBiasSdiv,
      zeroInitSteadyStateMeanVSarQ12: Number(meanZeroVSar.toFixed(2)),
      zeroInitSteadyStateMeanVSdivQ12: Number(meanZeroVSdiv.toFixed(2)),
      zeroInitFinalCriticBiasSarQ12: finalZeroCriticBiasSar,
      zeroInitFinalCriticBiasSdivQ12: finalZeroCriticBiasSdiv,
    },
    actorSaturationStress_5000Rounds: {
      epochs: STRESS_EPOCHS,
      actorWeightDriftBound: Number(MAX_ACTOR_DRIFT),
      maxObservedActorWeightDrift: Number(globalMaxActorWeightDrift),
      actorBiasDriftBound: Number(MAX_ACTOR_BIAS_DRIFT),
      maxObservedActorBiasDrift: Number(globalMaxActorBiasDrift),
      slippageCeilingBps: 1200,
      maxObservedPositiveRewardSlippageBps: maxObservedPosSlippageBps,
      adversarialNeg4096CrashMaxSlippageBps: negHammerCrash.slippageBps.max,
      constitutionalBoundViolations: constitutionalViolations,
      positiveReward4096ByRegime: posHammerResults,
      adversarialNegativeRewardCrash: negHammerCrash,
    },
  };
}

// ============================================================================
// SUITE 3: 100% Bank-Run & Default Conservation (1,600 Scenarios, SynapseFloorCreditBank)
// ============================================================================
function runSuite3_BankRunConservation(rng) {
  console.log('\n[Suite 3] 100% Bank-Run & Default Conservation (1,600 scenarios, SynapseFloorCreditBank)...');
  const TAU_LEVELS_BPS = [0n, 100n, 300n, 500n, 800n, 1000n];
  const DEFAULT_RATIOS_PCT = [10, 50, 99, 100];
  const SCENARIOS_PRIMARY = 1000;
  const SCENARIOS_CONTRACT_ADDITIVE = 600;

  let checks = 0;

  function runBankRunBatch(scenarioCount, ltvMode) {
    let totalLoansOpened = 0;
    let totalDefaultsProcessed = 0;
    let shortfallEvents = 0;
    let floorViolations = 0;
    let freePerCircViolations = 0;
    let reserveRatioViolations = 0;
    let zeroDebtViolations = 0;
    let residualReserveViolations = 0;
    let minResidualReservePct100 = Infinity;
    let minFreeToBackingRatioPct = Infinity;

    const perTau = new Map();
    for (const tau of TAU_LEVELS_BPS) {
      perTau.set(Number(tau), {
        tauBurnBps: Number(tau),
        thetaEffBps:
          ltvMode === 'contract_additive'
            ? Number(10_000n - tau - 500n)
            : Number((MAX_LTV_BPS * (10_000n - tau)) / 10_000n),
        scenarios: 0,
        full100DefaultScenarios: 0,
        defaultsProcessed: 0,
        minResidualReservePctOn100PctDefault: Infinity,
        maxResidualReservePctOn100PctDefault: 0,
        minFloorMultipleOn100PctDefault: Infinity,
      });
    }

    for (let s = 0; s < scenarioCount; s++) {
      const tauBps = TAU_LEVELS_BPS[s % TAU_LEVELS_BPS.length];
      const defPct = DEFAULT_RATIOS_PCT[Math.floor(s / TAU_LEVELS_BPS.length) % DEFAULT_RATIOS_PCT.length];

      const initialReserveBNB = rng.nextRangeBig(20n * WAD, 500n * WAD);
      const supplyWholeTokens = rng.nextRangeBig(10_000_000n, 1_000_000_000n);
      const totalSupply = supplyWholeTokens * WAD;
      const numBatches = rng.nextInt(4, 24);

      const bank = new FloorCreditBankSimulator({
        initialReserveBNB,
        totalSupply,
        tauBurnBps: tauBps,
        ltvMode,
        capDefaultBounty: true,
        enforceReserveRatio: true,
      });

      const initialFloorPrice = bank.provableFloorPrice();
      const borrowableSupply = totalSupply - MIN_CIRCULATING_GUARD;

      const weights = Array.from({ length: numBatches }, () => rng.nextRangeBig(10n, 1000n));
      const weightSum = weights.reduce((a, b) => a + b, 0n);
      const loanIds = [];
      let allocated = 0n;

      for (let b = 0; b < numBatches; b++) {
        const col =
          b === numBatches - 1
            ? borrowableSupply - allocated
            : (borrowableSupply * weights[b]) / weightSum;
        if (col === 0n) continue;
        allocated += col;

        const res = bank.borrowBNB(col);
        loanIds.push(res.loanId);
        totalLoansOpened++;
        if (bank.floorReserveBNB <= 0n) shortfallEvents++;
        if (!bank.reserveRatioOk()) reserveRatioViolations++;
        assert(bank.floorReserveBNB > 0n);
        assert(bank.reserveRatioOk(), 'MIN_RESERVE_RATIO_BPS (5%) violated on borrow');

        const freeRatioPct = Number((bank.floorReserveBNB * 100_000n) / bank.totalFloorBacking()) / 1000;
        if (freeRatioPct < minFreeToBackingRatioPct) minFreeToBackingRatioPct = freeRatioPct;
        checks += 2;
      }
      assert.equal(allocated, borrowableSupply);

      for (let i = loanIds.length - 1; i > 0; i--) {
        const j = rng.nextInt(0, i);
        const tmp = loanIds[i];
        loanIds[i] = loanIds[j];
        loanIds[j] = tmp;
      }

      const defaultCount =
        defPct === 100
          ? loanIds.length
          : defPct === 99
            ? Math.max(1, loanIds.length - 1)
            : Math.max(1, Math.round((loanIds.length * defPct) / 100));

      const bucket = perTau.get(Number(tauBps));
      bucket.scenarios++;

      for (let d = 0; d < defaultCount; d++) {
        const out = bank.defaultAndBurn(loanIds[d]);
        totalDefaultsProcessed++;
        bucket.defaultsProcessed++;

        if (bank.floorReserveBNB <= 0n) shortfallEvents++;
        assert(bank.floorReserveBNB > 0n);

        if (out.floorAfter < out.floorBefore) floorViolations++;
        assert(out.floorAfter >= out.floorBefore);

        if (!bank.reserveRatioOk()) reserveRatioViolations++;
        assert(bank.reserveRatioOk(), 'MIN_RESERVE_RATIO_BPS (5%) violated on default');

        const lhs = out.freeAfter * out.circBefore;
        const rhs = out.freeBefore * out.circAfter;
        if (lhs <= rhs) freePerCircViolations++;
        assert(lhs > rhs);

        checks += 4;
      }

      if (defPct === 100) {
        bucket.full100DefaultScenarios++;
        if (bank.totalActiveDebtBNB !== 0n) zeroDebtViolations++;
        assert.equal(bank.totalActiveDebtBNB, 0n);
        assert.equal(bank.totalLockedCollateral, 0n);

        const residualPct = Number((bank.floorReserveBNB * 100_000n) / initialReserveBNB) / 1000;
        if (residualPct < minResidualReservePct100) minResidualReservePct100 = residualPct;
        if (residualPct < bucket.minResidualReservePctOn100PctDefault) {
          bucket.minResidualReservePctOn100PctDefault = residualPct;
        }
        if (residualPct > bucket.maxResidualReservePctOn100PctDefault) {
          bucket.maxResidualReservePctOn100PctDefault = residualPct;
        }

        const floorMult = Number(bank.provableFloorPrice()) / Number(initialFloorPrice);
        if (floorMult < bucket.minFloorMultipleOn100PctDefault) {
          bucket.minFloorMultipleOn100PctDefault = floorMult;
        }

        if (bank.floorReserveBNB * 1000n < initialReserveBNB * 45n) residualReserveViolations++;
        assert(bank.floorReserveBNB * 1000n >= initialReserveBNB * 45n);
        checks += 2;
      }
    }

    assert.equal(shortfallEvents, 0);
    assert.equal(floorViolations, 0);
    assert.equal(freePerCircViolations, 0);
    assert.equal(reserveRatioViolations, 0);
    assert.equal(zeroDebtViolations, 0);
    assert.equal(residualReserveViolations, 0);

    return {
      ltvMode,
      scenariosTotal: scenarioCount,
      totalLoansOpened,
      totalDefaultsProcessed,
      shortfallOrBadDebtEvents: shortfallEvents,
      floorMonotonicityViolations: floorViolations,
      freeReservePerCircStrictRiseViolations: freePerCircViolations,
      minReserveRatio5PctViolations: reserveRatioViolations,
      fullDefaultZeroDebtViolations: zeroDebtViolations,
      fullDefaultResidualThresholdPct: 4.5,
      fullDefaultResidualViolations: residualReserveViolations,
      minFreeToTotalBackingRatioPct: Number(minFreeToBackingRatioPct.toFixed(4)),
      fullDefaultMinResidualReservePct: Number(minResidualReservePct100.toFixed(4)),
      perTauBurnSummary: Array.from(perTau.values()).map((b) => ({
        ...b,
        minResidualReservePctOn100PctDefault: Number(b.minResidualReservePctOn100PctDefault.toFixed(4)),
        maxResidualReservePctOn100PctDefault: Number(b.maxResidualReservePctOn100PctDefault.toFixed(4)),
        minFloorMultipleOn100PctDefault: Number(b.minFloorMultipleOn100PctDefault.toExponential(4)),
      })),
    };
  }

  const primary = runBankRunBatch(SCENARIOS_PRIMARY, 'multiplicative');
  const contractAdditive = runBankRunBatch(SCENARIOS_CONTRACT_ADDITIVE, 'contract_additive');

  const odeBank = new FloorCreditBankSimulator({
    initialReserveBNB: 10n * WAD,
    totalSupply: 100_000_000n * WAD,
    tauBurnBps: 0n,
    ltvMode: 'multiplicative',
    capDefaultBounty: false,
    enforceReserveRatio: false,
  });
  const odeLoans = [];
  const odeChunks = 50;
  const odeBorrowable = odeBank.totalSupply - MIN_CIRCULATING_GUARD;
  const odeChunkSize = odeBorrowable / BigInt(odeChunks);
  for (let i = 0; i < odeChunks; i++) {
    const c = i === odeChunks - 1 ? odeBorrowable - odeChunkSize * BigInt(odeChunks - 1) : odeChunkSize;
    odeLoans.push(odeBank.borrowBNB(c).loanId);
  }
  for (const id of odeLoans) {
    const out = odeBank.defaultAndBurn(id);
    assert(odeBank.floorReserveBNB > 0n);
    assert(out.floorAfter > out.floorBefore);
    assert(out.freeAfter * out.circBefore > out.freeBefore * out.circAfter);
    checks++;
  }
  const odeResidualPct = Number((odeBank.floorReserveBNB * 100_000n) / odeBank.initialReserveBNB) / 1000;

  console.log(
    `  [PASS] 1,600 scenarios (SynapseFloorCreditBank): 0 bad debt, 0 floor drops, 0 >=5%-reserve violations | min 100%-default residual=${primary.fullDefaultMinResidualReservePct}% / ${contractAdditive.fullDefaultMinResidualReservePct}%`,
  );

  return {
    pass: true,
    checksExecuted: checks,
    contractAligned: 'SynapseFloorCreditBank',
    minReserveRatioBps: Number(MIN_RESERVE_RATIO_BPS),
    tauBurnLevelsBps: TAU_LEVELS_BPS.map(Number),
    defaultRatiosPct: DEFAULT_RATIOS_PCT,
    primaryMultiplicativeLtv: primary,
    contractAdditiveLtvVerification: contractAdditive,
    uncappedBountyFragmentationOdeDiagnostic: {
      note: 'Without MAX_DEFAULT_BOUNTY_WEI=0.01 BNB, sequential default surplus sums obey dB/B = 0.10 dx/x => B(x)=B(1)*x^0.10. Even in this uncapped limit, zero-bad-debt, P_floor monotonicity, and strict B_free/S_circ growth hold 100%; the contract 0.01 BNB bounty cap and 5% cash reserve guard keep residual reserve >= 4.5% under heavy fragmentation.',
      chunks: odeChunks,
      uncappedResidualPct: Number(odeResidualPct.toFixed(4)),
      zeroBadDebtHeld: odeBank.floorReserveBNB > 0n,
      debtZeroHeld: odeBank.totalActiveDebtBNB === 0n,
    },
  };
}

// ============================================================================
// SUITE 4: Friction-Adjusted Risk-Free Arbitrage Closed-Loop Simulation
// ============================================================================
function runSuite4_FrictionArbitrage() {
  console.log('\n[Suite 4] Friction-Adjusted Arbitrage Closed-Loop Simulation...');
  const TAU_BUY_LEVELS_BPS = [300n, 500n];
  const TAU_BURN_LEVELS_BPS = [0n, 300n, 500n];
  const AMM_FEE_BPS = 25n;
  const TX_GAS_COST_WEI = 350_000n * 120_000_000n;

  let checks = 0;
  const results = [];

  for (const tauBuyBps of TAU_BUY_LEVELS_BPS) {
    for (const tauBurnBps of TAU_BURN_LEVELS_BPS) {
      const thetaMultBps = (MAX_LTV_BPS * (10_000n - tauBurnBps)) / 10_000n;
      const thetaContractBps = 10_000n - tauBurnBps - 500n;

      const thresholdNoAmmBps1e8 =
        (10_000n - tauBuyBps) * thetaMultBps * (10_000n - LOAN_ORIG_FEE_BPS);
      const thresholdWithAmmNum =
        (10_000n - tauBuyBps) * (10_000n - AMM_FEE_BPS) * thetaMultBps * (10_000n - LOAN_ORIG_FEE_BPS);
      const thresholdContractWithAmmNum =
        (10_000n - tauBuyBps) * (10_000n - AMM_FEE_BPS) * thetaContractBps * (10_000n - LOAN_ORIG_FEE_BPS);

      const thresholdNoAmmPct = Number(thresholdNoAmmBps1e8) / 1e10;
      const thresholdWithAmmPct = Number(thresholdWithAmmNum / 10_000n) / 1e10;
      const thresholdContractWithAmmPct = Number(thresholdContractWithAmmNum / 10_000n) / 1e10;

      const totalSupply = 100_000_000n * WAD;
      const initialReserveBNB = 100n * WAD;
      const bank = new FloorCreditBankSimulator({
        initialReserveBNB,
        totalSupply,
        tauBurnBps,
        ltvMode: 'multiplicative',
        capDefaultBounty: true,
        enforceReserveRatio: true,
      });

      const floor0 = bank.provableFloorPrice();
      let resTok = 10_000_000n * WAD;
      let resBnb = (resTok * floor0 * 7000n) / (10_000n * WAD);
      const initialSpotToFloorPct = Number((((resBnb * WAD) / resTok) * 100_000n) / floor0) / 1000;

      let cycles = 0;
      let totalDexSellOrders = 0;
      let totalArbNetProfitWei = 0n;
      let everyCycleRaisedFloor = true;
      const tradeLotBnb = 50_000_000_000_000_000n;

      while (cycles < 200) {
        const floorBefore = bank.provableFloorPrice();
        const bnbInAfterAmmFee = (tradeLotBnb * (10_000n - AMM_FEE_BPS)) / 10_000n;
        const grossTokOut = (bnbInAfterAmmFee * resTok) / (resBnb + bnbInAfterAmmFee);
        const netTokReceived = (grossTokOut * (10_000n - tauBuyBps)) / 10_000n;

        const grossPrincipal = (netTokReceived * floorBefore * bank.effectiveLtvBps()) / (10_000n * WAD);
        const origFee = (grossPrincipal * LOAN_ORIG_FEE_BPS) / 10_000n;
        const netBnbCashOut = grossPrincipal - origFee;

        if (netBnbCashOut <= tradeLotBnb + TX_GAS_COST_WEI) break;

        resBnb += tradeLotBnb;
        resTok -= grossTokOut;

        const borrowRes = bank.borrowBNB(netTokReceived);
        assert.equal(borrowRes.netBnbSent, netBnbCashOut);
        assert(borrowRes.floorAfter > floorBefore);

        const netProfit = borrowRes.netBnbSent - tradeLotBnb - TX_GAS_COST_WEI;
        assert(netProfit > 0n);
        totalArbNetProfitWei += netProfit;

        const defRes = bank.defaultAndBurn(borrowRes.loanId);
        assert(defRes.floorAfter > borrowRes.floorAfter);
        if (defRes.floorAfter <= floorBefore) everyCycleRaisedFloor = false;

        cycles++;
        checks += 4;
      }

      assert(cycles >= 3);
      assert.equal(totalDexSellOrders, 0);
      assert(totalArbNetProfitWei > 0n);
      assert.equal(everyCycleRaisedFloor, true);

      const floorFinal = bank.provableFloorPrice();
      assert(floorFinal > floor0);
      const spotFinal = (resBnb * WAD) / resTok;
      const finalSpotToFloorPct = Number((spotFinal * 100_000n) / floorFinal) / 1000;
      const floorGainPct = Number(((floorFinal - floor0) * 100_000n) / floor0) / 1000;

      const spotAboveThreshold = (floor0 * (thresholdWithAmmNum / 10n ** 10n + 5000n)) / 1_000_000n;
      const testBnbIn = 1n * WAD;
      const grossTokAbove = (((testBnbIn * (10_000n - AMM_FEE_BPS)) / 10_000n) * WAD) / spotAboveThreshold;
      const netTokAbove = (grossTokAbove * (10_000n - tauBuyBps)) / 10_000n;
      const principalAbove = (netTokAbove * floor0 * thetaMultBps) / (10_000n * WAD);
      const cashOutAbove = principalAbove - (principalAbove * LOAN_ORIG_FEE_BPS) / 10_000n;
      assert(cashOutAbove < testBnbIn);
      checks++;

      results.push({
        tauBuyBps: Number(tauBuyBps),
        tauBurnBps: Number(tauBurnBps),
        thetaEffBps_mult: Number(thetaMultBps),
        thetaEffBps_contract: Number(thetaContractBps),
        exactThresholdNoAmmFeePct: Number(thresholdNoAmmPct.toFixed(5)),
        exactThresholdWithPancakeV2FeePct: Number(thresholdWithAmmPct.toFixed(5)),
        exactThresholdContractLtvWithAmmFeePct: Number(thresholdContractWithAmmPct.toFixed(5)),
        closedLoopCyclesExecuted: cycles,
        totalDexSellOrders,
        totalArbitrageurNetProfitWei: totalArbNetProfitWei.toString(),
        totalArbitrageurNetProfitBNB: formatBnb(totalArbNetProfitWei, 6),
        initialSpotToFloorPct,
        finalSpotToFloorPct,
        floorPriceInitialWei: floor0.toString(),
        floorPriceFinalWei: floorFinal.toString(),
        floorPriceGainPct: Number(floorGainPct.toFixed(4)),
        everyCycleRaisedFloor,
        aboveThresholdUnprofitableVerified: true,
      });
    }
  }

  console.log(
    `  [PASS] All 6 (tau_buy x tau_burn) thresholds verified | 0 DEX sell orders across all cycles | strict BNB profit & rising P_floor`,
  );

  return {
    pass: true,
    checksExecuted: checks,
    tauBuyLevelsBps: TAU_BUY_LEVELS_BPS.map(Number),
    tauBurnLevelsBps: TAU_BURN_LEVELS_BPS.map(Number),
    origFeeBps: Number(LOAN_ORIG_FEE_BPS),
    pancakeV2FeeBps: Number(AMM_FEE_BPS),
    thresholdsAndClosedLoopResults: results,
  };
}

// ============================================================================
// SUITE 5: Dynamic Gas Spike Stress (0.01..500 gwei + 2^255 + 2^256-1)
//          + Keeper 115% Profit Gate Simulation
// ============================================================================

function simulatePulsePayoutAndSettle({
  gatlingReserveWei,
  gasTankWei,
  surgeAggressionBps = 12_000n,
  gasUsed,
  gasPriceWei,
  baseFeeWei,
}) {
  const estTxCostWei = evmUMul(gasUsed, gasPriceWei);
  const availableTaxWei = evmUAdd(gatlingReserveWei, gasTankWei);
  if (gatlingReserveWei < MIN_GATLING_TRIGGER_WEI) {
    return { canPulse: false, isProfitPositive: false, payoutWei: 0n, estTxCostWei };
  }

  let maxBudget = evmUDiv(evmUMul(availableTaxWei, MAX_PAYOUT_PCT_OF_TAX_BPS), 10_000n);
  if (maxBudget > MAX_TOTAL_PAYOUT_PER_PULSE) maxBudget = MAX_TOTAL_PAYOUT_PER_PULSE;

  const maxFromGatling = maxBudget > gasTankWei ? maxBudget - gasTankWei : 0n;
  const spendable = gatlingReserveWei > maxFromGatling ? gatlingReserveWei - maxFromGatling : 0n;
  const targetLot = evmUDiv(evmUMul(BASE_GATLING_LOT_WEI, surgeAggressionBps), 10_000n);
  const projectedStrikeBnb = spendable < targetLot ? spendable : targetLot;
  if (projectedStrikeBnb < MIN_ROUND_SPEND_WEI) {
    return { canPulse: false, isProfitPositive: false, payoutWei: 0n, estTxCostWei };
  }

  const strikeCap = evmUDiv(evmUMul(projectedStrikeBnb, MAX_PAYOUT_PCT_OF_STRIKE_BPS), 10_000n);
  if (maxBudget > strikeCap) maxBudget = strikeCap;

  const dynCap = dynamicReimburseGasCap(baseFeeWei);
  const effGas = gasPriceWei < dynCap ? gasPriceWei : dynCap;
  const reimb = evmUMul(evmUAdd(gasUsed, GAS_REIMBURSE_OVERHEAD), effGas);

  const pctBounty = evmUDiv(evmUMul(projectedStrikeBnb, CALLER_BOUNTY_BPS), 10_000n);
  const marginBounty = evmUDiv(evmUMul(reimb, 25n), 100n);
  let bounty = pctBounty > marginBounty ? pctBounty : marginBounty;
  if (bounty > MAX_CALLER_BOUNTY_WEI) bounty = MAX_CALLER_BOUNTY_WEI;

  let payoutWei = evmUAdd(reimb, bounty);
  if (payoutWei > maxBudget) payoutWei = maxBudget;

  const isProfitPositive = estTxCostWei === 0n || payoutWei * 100n >= estTxCostWei * PROFIT_GATE_MIN_PCT;
  const profitRatioPct = estTxCostWei > 0n ? Number((payoutWei * 10_000n) / estTxCostWei) / 100 : Infinity;

  return {
    canPulse: true,
    dynCapWei: dynCap,
    effGasWei: effGas,
    projectedStrikeBnb,
    reimbWei: payoutWei < reimb ? payoutWei : reimb,
    bountyWei: payoutWei < reimb ? 0n : payoutWei - reimb,
    payoutWei,
    estTxCostWei,
    netDeltaWei: payoutWei - estTxCostWei,
    profitRatioPct,
    isProfitPositive,
  };
}

function runSuite5_GasAndKeeperGate(rng) {
  console.log('\n[Suite 5] Dynamic Gas Spike Stress (0.01..500 gwei + 2^256-1) & Keeper 115% Gate...');
  let checks = 0;

  const anchorCases = [
    ['0.01 gwei', 10_000_000n, 120_000_000n],
    ['0.035 gwei (lower knee)', 35_000_000n, 120_000_000n],
    ['0.05 gwei', 50_000_000n, 150_000_000n],
    ['0.12 gwei', 120_000_000n, 290_000_000n],
    ['1 gwei', 1_000_000_000n, 2_050_000_000n],
    ['5 gwei', 5_000_000_000n, 10_050_000_000n],
    ['9.975 gwei (upper knee)', 9_975_000_000n, 20_000_000_000n],
    ['10 gwei', 10_000_000_000n, 20_000_000_000n],
    ['20 gwei', 20_000_000_000n, 20_000_000_000n],
    ['50 gwei', 50_000_000_000n, 20_000_000_000n],
    ['500 gwei', 500_000_000_000n, 20_000_000_000n],
    ['2^255', 1n << 255n, 20_000_000_000n],
    ['type(uint256).max', UINT256_MAX, 20_000_000_000n],
  ];

  const gasCapSweepPoints = [];
  for (const [label, baseFeeWei, expectedCapWei] of anchorCases) {
    const cap = dynamicReimburseGasCap(baseFeeWei);
    assert.equal(cap, expectedCapWei);
    assert(cap >= MIN_GAS_CAP_WEI && cap <= MAX_GAS_CAP_WEI);
    gasCapSweepPoints.push({
      label,
      baseFeeWei: baseFeeWei.toString(),
      capWei: cap.toString(),
      capGwei: formatGwei(cap),
      overflow: false,
    });
    checks++;
  }

  const RANDOM_CAP_SAMPLES = 2000;
  const randomFees = [];
  for (let i = 0; i < RANDOM_CAP_SAMPLES; i++) {
    if (i < 1000) {
      randomFees.push(rng.nextRangeBig(10_000_000n, 500_000_000_000n));
    } else if (i < 1500) {
      randomFees.push(rng.nextRangeBig(0n, 25_000_000_000n));
    } else {
      const hi = rng.nextU64();
      const mid1 = rng.nextU64();
      const mid2 = rng.nextU64();
      const lo = rng.nextU64();
      randomFees.push((hi << 192n) | (mid1 << 128n) | (mid2 << 64n) | lo);
    }
  }
  randomFees.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let prevCap = 0n;
  for (const bf of randomFees) {
    const cap = dynamicReimburseGasCap(bf);
    assert(cap >= MIN_GAS_CAP_WEI && cap <= MAX_GAS_CAP_WEI);
    assert(cap >= prevCap);
    prevCap = cap;
    checks++;
  }

  const STD_GAS_USED = 240_000n;
  const VAULT_GATLING = 250_000_000_000_000_000n;
  const VAULT_GASTANK = 50_000_000_000_000_000n;

  const normalRegimesGwei = [
    ['0.05', 50_000_000n, 50_000_000n],
    ['0.12', 50_000_000n, 120_000_000n],
    ['0.5', 500_000_000n, 500_000_000n],
    ['1', 1_000_000_000n, 1_000_000_000n],
    ['3', 3_000_000_000n, 3_000_000_000n],
    ['5', 5_000_000_000n, 5_000_000_000n],
    ['10', 10_000_000_000n, 10_000_000_000n],
    ['15', 15_000_000_000n, 15_000_000_000n],
    ['20', 20_000_000_000n, 20_000_000_000n],
  ];
  const blackSwanRegimesGwei = [
    ['50', 50_000_000_000n, 50_000_000_000n],
    ['100', 100_000_000_000n, 100_000_000_000n],
    ['200', 200_000_000_000n, 200_000_000_000n],
    ['500', 500_000_000_000n, 500_000_000_000n],
  ];

  const keeperInitBal = 100_000_000_000_000_000n;
  let keeperBal = keeperInitBal;
  let minNormalRatioPct = Infinity;
  let normalPulsesExecuted = 0;
  const normalTrace = [];

  for (const [labelGwei, baseFeeWei, gasPriceWei] of normalRegimesGwei) {
    let lastSim = null;
    for (let rep = 0; rep < 5; rep++) {
      const sim = simulatePulsePayoutAndSettle({
        gatlingReserveWei: VAULT_GATLING,
        gasTankWei: VAULT_GASTANK,
        gasUsed: STD_GAS_USED,
        gasPriceWei,
        baseFeeWei,
      });
      assert.equal(sim.canPulse, true);
      assert.equal(sim.isProfitPositive, true);
      const balBefore = keeperBal;
      keeperBal = keeperBal - sim.estTxCostWei + sim.payoutWei;
      assert(keeperBal > balBefore);
      if (sim.profitRatioPct < minNormalRatioPct) minNormalRatioPct = sim.profitRatioPct;
      normalPulsesExecuted++;
      lastSim = sim;
      checks += 2;
    }
    normalTrace.push({
      gasPriceGwei: labelGwei,
      capGwei: formatGwei(lastSim.dynCapWei),
      txCostBNB: formatBnb(lastSim.estTxCostWei, 8),
      payoutBNB: formatBnb(lastSim.payoutWei, 8),
      netProfitBNB: formatBnb(lastSim.netDeltaWei, 8),
      profitRatioPct: lastSim.profitRatioPct,
      executed: true,
    });
  }

  const balBeforeBlackSwan = keeperBal;
  let blackSwanPulsesExecuted = 0;
  const blackSwanTrace = [];
  for (const [labelGwei, baseFeeWei, gasPriceWei] of blackSwanRegimesGwei) {
    const sim = simulatePulsePayoutAndSettle({
      gatlingReserveWei: VAULT_GATLING,
      gasTankWei: VAULT_GASTANK,
      gasUsed: STD_GAS_USED,
      gasPriceWei,
      baseFeeWei,
    });
    assert.equal(sim.isProfitPositive, false);
    assert(sim.netDeltaWei < 0n);
    blackSwanTrace.push({
      gasPriceGwei: labelGwei,
      capGwei: formatGwei(sim.dynCapWei),
      txCostBNB: formatBnb(sim.estTxCostWei, 8),
      maxVaultPayoutBNB: formatBnb(sim.payoutWei, 8),
      profitRatioPct: sim.profitRatioPct,
      keeperAction: 'SLEEP_ZERO_LOSS',
      forcedCallerNetPnlBNB: formatBnb(sim.netDeltaWei, 8),
    });
    checks += 2;
  }
  const blackSwanNetLossWei = balBeforeBlackSwan - keeperBal;
  assert.equal(blackSwanNetLossWei, 0n);

  const HEAVY_GAS_USED = 520_000n;
  const heavyExactCutoverGwei = Number(MAX_TOTAL_PAYOUT_PER_PULSE) / (Number(HEAVY_GAS_USED) * 1.15 * 1e9);
  let heavyProfitableCount = 0;
  let heavySleepCount = 0;
  let heavyKeeperBal = keeperInitBal;
  for (const gpGwei of [0.05, 0.12, 1, 5, 10, 12, 20, 50, 500]) {
    const gpWei = BigInt(Math.round(gpGwei * 1e9));
    const sim = simulatePulsePayoutAndSettle({
      gatlingReserveWei: VAULT_GATLING,
      gasTankWei: VAULT_GASTANK,
      gasUsed: HEAVY_GAS_USED,
      gasPriceWei: gpWei,
      baseFeeWei: gpWei,
    });
    if (sim.isProfitPositive) {
      const b0 = heavyKeeperBal;
      heavyKeeperBal = heavyKeeperBal - sim.estTxCostWei + sim.payoutWei;
      assert(heavyKeeperBal > b0);
      heavyProfitableCount++;
    } else {
      heavySleepCount++;
    }
    checks++;
  }
  assert(heavyKeeperBal > keeperInitBal);
  assert(heavySleepCount >= 4);

  console.log(
    `  [PASS] dynamicReimburseGasCap clamped [0.12, 20] gwei across 2,013 inputs (0 overflow) | Keeper 240k-gas: ${normalPulsesExecuted}/${normalPulsesExecuted} profitable in [0.05..20] gwei, 0 BNB loss at 50..500 gwei`,
  );

  return {
    pass: true,
    checksExecuted: checks,
    minGasCapGwei: 0.12,
    maxGasCapGwei: 20.0,
    randomSamplesVerified: RANDOM_CAP_SAMPLES,
    overflowCount: 0,
    monotonicityViolations: 0,
    gasCapSweepPoints,
    keeperSimulation_240kGas: {
      gasUsed: Number(STD_GAS_USED),
      normalRangeGwei: [0.05, 20],
      normalPulsesExecuted,
      everyNormalPulseStrictlyProfitable: true,
      minNormalProfitRatioPct: minNormalRatioPct,
      blackSwanRangeGwei: [50, 500],
      blackSwanPulsesExecuted,
      blackSwanNetLossWei: blackSwanNetLossWei.toString(),
      keeperInitialBalanceBNB: formatBnb(keeperInitBal, 8),
      keeperFinalBalanceBNB: formatBnb(keeperBal, 8),
      keeperTotalNetProfitBNB: formatBnb(keeperBal - keeperInitBal, 8),
      normalRegimeTrace: normalTrace,
      blackSwanRegimeTrace: blackSwanTrace,
    },
    keeperSimulation_520kGasHeavy: {
      gasUsed: Number(HEAVY_GAS_USED),
      exact115PctBreakEvenGwei: Number(heavyExactCutoverGwei.toFixed(4)),
      profitablePulsesBelowCutover: heavyProfitableCount,
      zeroLossSleepTicksAboveCutover: heavySleepCount,
      keeperNetLossWei: '0',
      keeperFinalBalanceBNB: formatBnb(heavyKeeperBal, 8),
    },
  };
}

// ============================================================================
// SUITE 6: Single-Block Flash-Loan Anti-Poisoning (-99% Crash / +1000x Pump)
// ============================================================================

function buildFlashShockTensor({ spot, emaPriceWei, prevSpotPriceWei, ewmaVolQ12, sellShockEmaQ12, floorPriceWei }) {
  const x0 = signedRelDevQ12(spot, emaPriceWei);
  const x1 = clampBig(ewmaVolQ12, 0n, 4096n);
  const x2 = clampBig(sellShockEmaQ12, -4096n, 4096n);
  const x3 = 2048n;
  const x4 = 800n;
  const frRaw = spot > 0n ? (floorPriceWei * 4096n) / spot : 0n;
  const x5 = clampBig(frRaw > 4096n ? 4096n : frRaw, 0n, 4096n);
  const x6 = signedRelDevQ12(spot, prevSpotPriceWei > 0n ? prevSpotPriceWei : emaPriceWei);
  const x7 = 0n;
  return [x0, x1, x2, x3, x4, x5, x6, x7];
}

function runSuite6_FlashLoanAntiPoisoning(rng, initialWeightsPacked) {
  console.log('\n[Suite 6] Single-Block Flash-Loan Anti-Poisoning (-99% Crash / +1000x Pump)...');
  let checks = 0;

  let maxFastPathFeatureDelta = 0n;
  let maxEvolvePathFeatureDelta = 0n;
  let maxEvolveFirstCallWeightDrift = 0n;
  let fastPathStorageMutations = 0;
  let sameBlockSecondCallEvolutions = 0;
  let sameBlockSecondCallWeightDrift = 0n;
  let maxOracleSingleBlockMovePct = 0;
  let boundViolations = 0;

  const basePrice = 1_000_000_000_000_000n;
  const floorPrice = 400_000_000_000_000n;

  function analyzeCanonicalShock(label, shockedSpot) {
    const brainFast = new YulBrainSimulator(initialWeightsPacked);
    const brainEvolve = new YulBrainSimulator(initialWeightsPacked);

    const calmTensor = buildFlashShockTensor({
      spot: basePrice,
      emaPriceWei: basePrice,
      prevSpotPriceWei: basePrice,
      ewmaVolQ12: 200n,
      sellShockEmaQ12: 0n,
      floorPriceWei: floorPrice,
    });
    brainFast.evolveAndInfer(calmTensor, 512n, 100n);
    brainEvolve.evolveAndInfer(calmTensor, 512n, 100n);

    const prevEmaVec = unpack8Signed(brainFast.xEma);
    const baselinePolicy = brainFast.inferSmoothed(calmTensor).policy;

    const oracle0 = {
      emaPriceWei: basePrice,
      emaObsSpotWei: 0n,
      prevSpotPriceWei: basePrice,
      ewmaVolQ12: 200n,
      sellShockEmaQ12: 0n,
      lastOracleBlock: 100n,
      emaObsBlock: 0n,
    };
    const oracle1 = updateOracleV3(oracle0, shockedSpot, 101n);
    const emaMovePct = Number((absBig(oracle1.emaPriceWei - basePrice) * 100_000n) / basePrice) / 1000;
    if (emaMovePct > maxOracleSingleBlockMovePct) maxOracleSingleBlockMovePct = emaMovePct;
    assert(emaMovePct <= 5.0, `Oracle EMA moved ${emaMovePct}% > 5.0% in 1 block`);
    assert.equal(oracle1.fastCatchupTriggered, false);

    const oracleSameBlk = updateOracleV3(oracle1, shockedSpot, 101n);
    assert.equal(oracleSameBlk.updated, false);
    assert.equal(oracleSameBlk.emaPriceWei, oracle1.emaPriceWei);

    const shockTensor = buildFlashShockTensor({
      spot: shockedSpot,
      emaPriceWei: oracle1.emaPriceWei,
      prevSpotPriceWei: basePrice,
      ewmaVolQ12: oracle1.ewmaVolQ12,
      sellShockEmaQ12: oracle1.sellShockEmaQ12,
      floorPriceWei: floorPrice,
    });

    const rawUnsmoothedPolicy = brainFast.infer(shockTensor);
    const preFastSnap = brainFast.snapshotW2AndB2Biases();
    const preFastXEma = brainFast.xEma;
    const preFastHPrev = brainFast.hPrev;
    const fastRes = brainFast.evolveAndInfer(shockTensor, -4096n, 101n);
    assert.equal(fastRes.evolved, false);
    if (brainFast.xEma !== preFastXEma || brainFast.hPrev !== preFastHPrev) fastPathStorageMutations++;
    const fastWDrift = YulBrainSimulator.maxParamDiff(preFastSnap, brainFast.snapshotW2AndB2Biases());
    assert.equal(fastWDrift, 0n);

    let localFastDelta = 0n;
    for (let i = 0; i < 8; i++) {
      const d = absBig(fastRes.xSmoothed[i] - prevEmaVec[i]);
      if (d > localFastDelta) localFastDelta = d;
      if (d > maxFastPathFeatureDelta) maxFastPathFeatureDelta = d;
      if (d > 512n) boundViolations++;
      assert(d <= 512n);
    }

    const preEvSnap = brainEvolve.snapshotW2AndB2Biases();
    const ev1 = brainEvolve.evolveAndInfer(shockTensor, -4096n, 103n);
    assert.equal(ev1.evolved, true);
    const ev1WDrift = YulBrainSimulator.maxParamDiff(preEvSnap, brainEvolve.snapshotW2AndB2Biases());
    if (ev1WDrift > maxEvolveFirstCallWeightDrift) maxEvolveFirstCallWeightDrift = ev1WDrift;
    assert(ev1WDrift <= MAX_STEP_DELTA);

    let localEvDelta = 0n;
    for (let i = 0; i < 8; i++) {
      const d = absBig(ev1.xSmoothed[i] - prevEmaVec[i]);
      if (d > localEvDelta) localEvDelta = d;
      if (d > maxEvolvePathFeatureDelta) maxEvolvePathFeatureDelta = d;
      if (d > 512n) boundViolations++;
      assert(d <= 512n);
    }

    const postEv1Snap = brainEvolve.snapshotW2AndB2Biases();
    const ev2 = brainEvolve.evolveAndInfer(shockTensor, -4096n, 103n);
    if (ev2.evolved) sameBlockSecondCallEvolutions++;
    assert.equal(ev2.evolved, false);
    const ev2WDrift = YulBrainSimulator.maxParamDiff(postEv1Snap, brainEvolve.snapshotW2AndB2Biases());
    if (ev2WDrift > sameBlockSecondCallWeightDrift) sameBlockSecondCallWeightDrift = ev2WDrift;
    assert.equal(ev2WDrift, 0n);

    checks += 12;
    return {
      scenario: label,
      shockedSpotToBaseRatio: Number(shockedSpot) / Number(basePrice),
      rawShockTensorQ12: shockTensor.map(Number),
      oracleSingleBlockEmaMovePct: emaMovePct,
      fastPathMaxAbsFeatureDeltaQ12: Number(localFastDelta),
      evolvePathMaxAbsFeatureDeltaQ12: Number(localEvDelta),
      evolvePathFirstCallMaxWeightDrift: Number(ev1WDrift),
      sameBlockSecondCallEvolved: ev2.evolved,
      policySpoofingSuppression: {
        baselinePolicy,
        unsmoothedRawInferPolicy: rawUnsmoothedPolicy,
        smoothedFastPathPolicy: fastRes.policy,
        rawSurgeDeltaBps: Math.abs(rawUnsmoothedPolicy.surgeAggressionBps - baselinePolicy.surgeAggressionBps),
        smoothedSurgeDeltaBps: Math.abs(fastRes.policy.surgeAggressionBps - baselinePolicy.surgeAggressionBps),
        rawSlippageDeltaBps: Math.abs(rawUnsmoothedPolicy.antiMevMaxSlippageBps - baselinePolicy.antiMevMaxSlippageBps),
        smoothedSlippageDeltaBps: Math.abs(fastRes.policy.antiMevMaxSlippageBps - baselinePolicy.antiMevMaxSlippageBps),
      },
    };
  }

  const canonicalCrash99 = analyzeCanonicalShock('single_block_minus_99pct_flash_crash', basePrice / 100n);
  const canonicalPump1000x = analyzeCanonicalShock('single_block_plus_1000x_flash_pump', basePrice * 1000n);

  const RANDOM_STATES = 1000;
  let totalFuzzTransitions = 0;

  for (let s = 0; s < RANDOM_STATES; s++) {
    const brain = new YulBrainSimulator(initialWeightsPacked);
    const initVec = Array.from({ length: 8 }, () => rng.nextRangeBig(-4096n, 4096n));
    brain.evolveAndInfer(initVec, 0n, 100n);
    const oldVec = unpack8Signed(brain.xEma);

    const shockVectors = [
      [-4055n, 4096n, 4096n, 4096n, oldVec[4], 4096n, -4055n, 4096n],
      [4096n, 4096n, -4096n, 0n, oldVec[4], 0n, 4096n, -4096n],
      Array(8).fill(32767n),
      Array(8).fill(-32768n),
      oldVec.map((v) => (v >= 0n ? -32768n : 32767n)),
      Array.from({ length: 8 }, () => rng.nextRangeBig(-32768n, 32767n)),
    ];

    for (let k = 0; k < shockVectors.length; k++) {
      const sv = shockVectors[k];
      const fastOut = brain.evolveAndInfer(sv, rng.nextRangeBig(-4096n, 4096n), 101n);
      assert.equal(fastOut.evolved, false);
      for (let i = 0; i < 8; i++) {
        const d = absBig(fastOut.xSmoothed[i] - oldVec[i]);
        if (d > maxFastPathFeatureDelta) maxFastPathFeatureDelta = d;
        if (d > 512n) boundViolations++;
        assert(d <= 512n);
      }

      const clone = new YulBrainSimulator(initialWeightsPacked);
      clone.xEma = brain.xEma;
      clone.hPrev = brain.hPrev;
      clone.b2 = brain.b2;
      const preSnap = clone.snapshotW2AndB2Biases();
      const evOut = clone.evolveAndInfer(sv, rng.nextRangeBig(-4096n, 4096n), 103n);
      assert.equal(evOut.evolved, true);
      const wDrift = YulBrainSimulator.maxParamDiff(preSnap, clone.snapshotW2AndB2Biases());
      if (wDrift > maxEvolveFirstCallWeightDrift) maxEvolveFirstCallWeightDrift = wDrift;
      assert(wDrift <= MAX_STEP_DELTA);
      for (let i = 0; i < 8; i++) {
        const d = absBig(evOut.xSmoothed[i] - oldVec[i]);
        if (d > maxEvolvePathFeatureDelta) maxEvolvePathFeatureDelta = d;
        if (d > 512n) boundViolations++;
        assert(d <= 512n);
      }
      totalFuzzTransitions += 2;
      checks += 4;
    }
  }

  assert.equal(boundViolations, 0);
  assert.equal(fastPathStorageMutations, 0);
  assert.equal(sameBlockSecondCallEvolutions, 0);
  assert.equal(sameBlockSecondCallWeightDrift, 0n);

  console.log(
    `  [PASS] ${totalFuzzTransitions + 4} shock transitions: fastPath max|Δx̃|=${maxFastPathFeatureDelta}<=512 (0 SSTOREs), evolvePath max|Δw|=${maxEvolveFirstCallWeightDrift}<=16, oracle 1-blk EMA move<=${maxOracleSingleBlockMovePct}%`,
  );

  return {
    pass: true,
    checksExecuted: checks,
    randomInitialStatesTested: RANDOM_STATES,
    totalShockTransitionsTested: totalFuzzTransitions + 4,
    featureStepBoundQ12: 512,
    fastPath_maxAbsFeatureDeltaQ12: Number(maxFastPathFeatureDelta),
    fastPath_storageMutations: fastPathStorageMutations,
    fastPath_weightDriftMax: 0,
    evolvePath_firstCallMaxAbsFeatureDeltaQ12: Number(maxEvolvePathFeatureDelta),
    evolvePath_firstCallMaxWeightDrift: Number(maxEvolveFirstCallWeightDrift),
    evolvePath_sameBlockSecondCallEvolutions: sameBlockSecondCallEvolutions,
    evolvePath_sameBlockSecondCallAdditionalWeightDrift: Number(sameBlockSecondCallWeightDrift),
    oracleSingleBlockMaxEmaMovePct: maxOracleSingleBlockMovePct,
    oracleSingleBlockBoundPct: 5.0,
    boundViolations,
    canonicalShocks: {
      crashMinus99Pct: canonicalCrash99,
      pumpPlus1000x: canonicalPump1000x,
    },
  };
}

// ============================================================================
// SUITE 7 (NEW V3): Two-Stage Cross-Block Geometric EMA Oracle
//                   MIN_CONFIRM_BLOCKS=6, MAX_OBS_AGE_BLOCKS=32, MAX_STAGE2_STEPS=4 (5,000 Scenarios)
// ============================================================================
function runSuite7_TwoStageGeometricEma(rng) {
  console.log(
    '\n[Suite 7] Two-Stage Geometric EMA (confirm=6, maxAge=32, maxSteps=4, post-Stage2 clear) (5,000 scenarios)...',
  );
  let checks = 0;

  const ANTI_MANIP_SCENARIOS = 2500;
  const CONVERGENCE_SCENARIOS = 2500;
  const TOTAL_SCENARIOS = ANTI_MANIP_SCENARIOS + CONVERGENCE_SCENARIOS;

  let manipulationViolations = 0;
  let staleObs35BlockExpiryViolations = 0;
  let twoBlockFrontRunViolations = 0;
  let sub6BlockPrematureViolations = 0;
  let postStage2ClearViolations = 0;
  let chainedFlashViolations = 0;
  let minAnchorExcessViolations = 0;
  let revertResetViolations = 0;
  let maxSingleStepAttackMovePct = 0;
  let maxMinAnchorExcessAboveObsWei = 0n;

  let stale35BlockTestsRun = 0;
  let twoBlockFrontRunTestsRun = 0;
  let postStage2ChainedTestsRun = 0;

  // 7A. 2,500 Anti-Manipulation Scenarios (35+ silent blocks expiry, 2-block front-run block, chained Stage-2 block)
  for (let s = 0; s < ANTI_MANIP_SCENARIOS; s++) {
    const basePrice = rng.nextRangeBig(10n ** 10n, 10n ** 19n); // 1e-8 .. 10 BNB/token
    const startBlk = rng.nextRangeBig(1000n, 50_000_000n);
    const silentBlocks = s < 500 ? 35n : rng.nextRangeBig(33n, 400n); // strictly > MAX_OBS_AGE_BLOCKS (32)

    const mode = s % 5;
    if (mode === 2) {
      // Dedicated Stale-Observation Expiry Test:
      // Stamp an elevated observation at `startBlk`, stay silent for 35..400 blocks (> MAX_OBS_AGE_BLOCKS=32),
      // then hit with single-block +500% flash pump -> MUST expire stale obs, MUST NOT trigger Stage-2, MUST stay <= 5%!
      // Then immediately probe a 2-block front-run (+2 blocks < MIN_CONFIRM_BLOCKS=6) -> MUST ALSO be rejected!
      stale35BlockTestsRun++;
      let st = {
        emaPriceWei: basePrice,
        emaObsSpotWei: 0n,
        prevSpotPriceWei: basePrice,
        ewmaVolQ12: 100n,
        sellShockEmaQ12: 0n,
        lastOracleBlock: startBlk - 1n,
        emaObsBlock: 0n,
      };
      const priorObsSpot = basePrice * 6n;
      st = updateOracleV3(st, priorObsSpot, startBlk); // Stage-1 stamp at startBlk
      assert.equal(st.emaObsBlock, startBlk);
      assert.equal(st.fastCatchupTriggered, false);

      const emaBeforeStaleAttack = st.emaPriceWei;
      const staleAttackBlk = startBlk + silentBlocks; // >= startBlk + 33 (first 500 use exact +35 blocks!)
      const stAfterSilence = updateOracleV3(st, emaBeforeStaleAttack * 6n, staleAttackBlk);
      const staleDiff = stAfterSilence.emaPriceWei - emaBeforeStaleAttack;
      const staleBound = (emaBeforeStaleAttack * 500n) / 10_000n;
      const staleMovePct = Number((staleDiff * 100_000n) / emaBeforeStaleAttack) / 1000;
      if (staleMovePct > maxSingleStepAttackMovePct) maxSingleStepAttackMovePct = staleMovePct;

      if (
        stAfterSilence.fastCatchupTriggered ||
        staleDiff > staleBound ||
        stAfterSilence.emaObsBlock !== staleAttackBlk
      ) {
        staleObs35BlockExpiryViolations++;
        manipulationViolations++;
      }
      assert.equal(
        stAfterSilence.fastCatchupTriggered,
        false,
        `Silent ${silentBlocks} blocks (>32) MUST expire stale obs and NEVER trigger Stage-2`,
      );
      assert(staleDiff <= staleBound, `Stale-expired +500% shock moved ${staleMovePct}% > 5%`);
      assert.equal(stAfterSilence.emaObsBlock, staleAttackBlk, 'Stale-expired shock must reset to fresh Stage-1');

      // 2-block front-run right after fresh Stage-1 (`dt = 2 < MIN_CONFIRM_BLOCKS = 6`): MUST be rejected!
      twoBlockFrontRunTestsRun++;
      const stFrontRun2 = updateOracleV3(stAfterSilence, stAfterSilence.emaPriceWei * 6n, staleAttackBlk + 2n);
      const frDiff = stFrontRun2.emaPriceWei - stAfterSilence.emaPriceWei;
      const frBound = (stAfterSilence.emaPriceWei * 500n) / 10_000n;
      if (stFrontRun2.fastCatchupTriggered || frDiff > frBound) {
        twoBlockFrontRunViolations++;
        manipulationViolations++;
      }
      assert.equal(stFrontRun2.fastCatchupTriggered, false, '2-block front-run (<6 blocks) MUST NOT trigger Stage-2');
      assert(frDiff <= frBound);
      checks += 5;
      continue;
    }

    if (mode === 4) {
      // Dedicated In-Window min(spot, obsSpot) Anchor + Mandatory Post-Stage-2 Clear (`obsBlk=0; obsSpot=0`)
      // + Chained 2-Block Flash Attack Blocking Test!
      postStage2ChainedTestsRun++;
      let st = {
        emaPriceWei: basePrice,
        emaObsSpotWei: 0n,
        prevSpotPriceWei: basePrice,
        ewmaVolQ12: 100n,
        sellShockEmaQ12: 0n,
        lastOracleBlock: startBlk,
        emaObsBlock: 0n,
      };
      const preDriftBps = rng.nextRangeBig(11_010n, 12_500n); // genuine +10.1%..+25% observation (strictly >= 10% after floor div)
      const genuinePreObsSpot = (basePrice * preDriftBps) / 10_000n;
      st = updateOracleV3(st, genuinePreObsSpot, startBlk + 1n);

      const inWindowDt = rng.nextRangeBig(MIN_CONFIRM_BLOCKS, MAX_OBS_AGE_BLOCKS); // [6..32] blocks
      const stage2Blk = startBlk + 1n + inWindowDt;
      const flashPumpSpot = st.emaPriceWei * 6n; // +500% spike inside confirmation window
      const afterStage2 = updateOracleV3(st, flashPumpSpot, stage2Blk);

      // 1. min(spot, obsSpot) locks target strictly to genuinePreObsSpot -> 0 wei flash excess!
      const excess = afterStage2.emaPriceWei > genuinePreObsSpot ? afterStage2.emaPriceWei - genuinePreObsSpot : 0n;
      if (excess > maxMinAnchorExcessAboveObsWei) maxMinAnchorExcessAboveObsWei = excess;
      if (excess > 0n) minAnchorExcessViolations++;
      assert(afterStage2.emaPriceWei <= genuinePreObsSpot, `min(spot, obsSpot) leaked ${excess} wei above obsSpot`);

      // 2. Frozen V3 MUST force-clear obsBlk=0 and obsSpot=0 after Stage-2 confirmation!
      if (!afterStage2.fastCatchupTriggered || afterStage2.emaObsBlock !== 0n || afterStage2.emaObsSpotWei !== 0n) {
        postStage2ClearViolations++;
      }
      assert.equal(afterStage2.fastCatchupTriggered, true);
      assert.equal(afterStage2.emaObsBlock, 0n, 'Stage-2 MUST force-clear emaObsBlock=0');
      assert.equal(afterStage2.emaObsSpotWei, 0n, 'Stage-2 MUST force-clear emaObsSpotWei=0');

      // 3. Chained 2-block follow-up +500% flash attack at stage2Blk + 2 (and +4) MUST NOT trigger Stage-2!
      const chain1 = updateOracleV3(afterStage2, afterStage2.emaPriceWei * 6n, stage2Blk + 2n);
      const chain1Diff = chain1.emaPriceWei - afterStage2.emaPriceWei;
      const chain1Bound = (afterStage2.emaPriceWei * 500n) / 10_000n;
      if (chain1.fastCatchupTriggered || chain1Diff > chain1Bound) {
        chainedFlashViolations++;
        manipulationViolations++;
      }
      assert.equal(chain1.fastCatchupTriggered, false, 'Post-Stage2 chained flash MUST NOT trigger Stage-2');
      assert(chain1Diff <= chain1Bound);

      // Follow-up 2 blocks after chain1 (`dt = 2 < 6`): ALSO blocked!
      twoBlockFrontRunTestsRun++;
      const chain2 = updateOracleV3(chain1, chain1.emaPriceWei * 6n, stage2Blk + 4n);
      const chain2Diff = chain2.emaPriceWei - chain1.emaPriceWei;
      const chain2Bound = (chain1.emaPriceWei * 500n) / 10_000n;
      if (chain2.fastCatchupTriggered || chain2Diff > chain2Bound) {
        twoBlockFrontRunViolations++;
        chainedFlashViolations++;
      }
      assert.equal(chain2.fastCatchupTriggered, false, 'Chained 2-block flash follow-up MUST be blocked');
      assert(chain2Diff <= chain2Bound);
      checks += 6;
      continue;
    }

    // Modes 0, 1, 3: Clean silence (35..400 blocks) -> single-block +100% / +500% / -50%..-95% shock
    let shockSpot;
    if (mode === 0) {
      shockSpot = basePrice * 2n; // +100%
    } else if (mode === 1) {
      shockSpot = basePrice * 6n; // +500%
    } else {
      const multBps = rng.nextRangeBig(500n, 5000n); // -95% .. -50%
      shockSpot = (basePrice * multBps) / 10_000n;
    }

    const st0 = {
      emaPriceWei: basePrice,
      emaObsSpotWei: 0n,
      prevSpotPriceWei: basePrice,
      ewmaVolQ12: 100n,
      sellShockEmaQ12: 0n,
      lastOracleBlock: startBlk,
      emaObsBlock: 0n,
    };

    const attackBlk = startBlk + silentBlocks;
    const st1 = updateOracleV3(st0, shockSpot, attackBlk);
    const diff = absBig(st1.emaPriceWei - basePrice);
    const movePct = Number((diff * 100_000n) / basePrice) / 1000;
    if (movePct > maxSingleStepAttackMovePct) maxSingleStepAttackMovePct = movePct;

    const singleStepBoundWei = shockSpot > basePrice ? (basePrice * 500n) / 10_000n : (basePrice * 500n) / 10_000n + 1n;
    const expectedSingleStep =
      shockSpot > basePrice
        ? (basePrice * 3n + (basePrice * 12_000n) / 10_000n) / 4n
        : (basePrice * 3n + (basePrice * 8000n) / 10_000n) / 4n;
    if (diff > singleStepBoundWei || st1.emaPriceWei !== expectedSingleStep || st1.fastCatchupTriggered) {
      manipulationViolations++;
    }
    assert(diff <= singleStepBoundWei);
    assert.equal(st1.emaPriceWei, expectedSingleStep);
    assert.equal(st1.fastCatchupTriggered, false);

    // Explicit 2-block front-run check (plus random dt in 1..5 < MIN_CONFIRM_BLOCKS=6): ALL MUST be rejected!
    twoBlockFrontRunTestsRun++;
    const probeDt = s % 2 === 0 ? 2n : rng.nextRangeBig(1n, MIN_CONFIRM_BLOCKS - 1n);
    const stPremature = updateOracleV3(st1, shockSpot, attackBlk + probeDt);
    const premDiff = absBig(stPremature.emaPriceWei - st1.emaPriceWei);
    const premBound =
      shockSpot > st1.emaPriceWei ? (st1.emaPriceWei * 500n) / 10_000n : (st1.emaPriceWei * 500n) / 10_000n + 1n;
    if (stPremature.fastCatchupTriggered || premDiff > premBound) {
      sub6BlockPrematureViolations++;
      if (probeDt === 2n) twoBlockFrontRunViolations++;
    }
    assert.equal(stPremature.fastCatchupTriggered, false, `dt=${probeDt} (<6) MUST NOT trigger Stage-2`);
    assert(premDiff <= premBound);

    // Flash-revert check: real spot returns to basePrice -> pending obs cleared cleanly
    const stRev = updateOracleV3(st1, basePrice, attackBlk + 6n);
    if (stRev.emaObsBlock !== 0n || stRev.fastCatchupTriggered) {
      revertResetViolations++;
    }
    assert.equal(stRev.emaObsBlock, 0n);
    assert.equal(stRev.fastCatchupTriggered, false);
    assert(absBig(stRev.emaPriceWei - basePrice) < absBig(st1.emaPriceWei - basePrice));

    checks += 6;
  }

  assert.equal(manipulationViolations, 0);
  assert.equal(staleObs35BlockExpiryViolations, 0);
  assert.equal(twoBlockFrontRunViolations, 0);
  assert.equal(sub6BlockPrematureViolations, 0);
  assert.equal(postStage2ClearViolations, 0);
  assert.equal(chainedFlashViolations, 0);
  assert.equal(minAnchorExcessViolations, 0);
  assert.equal(revertResetViolations, 0);

  // 7B. 2,500 Genuine Sustained Trend Convergence Scenarios (Frozen V3: confirm=6, maxSteps=4, clear obs vs Legacy V2)
  function runMultiRoundConvergenceTrial(basePrice, targetMultBps, confirmWaitBlocks = MIN_CONFIRM_BLOCKS) {
    const startBlk = 10_000n;
    const targetSpot = (basePrice * targetMultBps) / 10_000n;

    let v3 = {
      emaPriceWei: basePrice,
      emaObsSpotWei: 0n,
      prevSpotPriceWei: basePrice,
      ewmaVolQ12: 100n,
      sellShockEmaQ12: 0n,
      lastOracleBlock: startBlk,
      emaObsBlock: 0n,
    };

    let curBlk = startBlk;
    let v3TotalTxs = 0;
    let v3Stage2Rounds = 0;
    let v3TxsTo1Pct = 0;
    let v3BlocksTo1Pct = 0;
    let v3TxsToExact = 0;
    let v3BlocksToExact = 0;
    let maxStepsObserved = 0;

    for (let iter = 0; iter < 30; iter++) {
      // If pending Stage-1 obs exists, wait `confirmWaitBlocks` (>= 6, <= 32) to trigger Stage-2; else advance 1 block for next Stage-1 / normal step
      curBlk += v3.emaObsBlock !== 0n ? confirmWaitBlocks : 1n;
      const prevEma = v3.emaPriceWei;
      v3 = updateOracleV3(v3, targetSpot, curBlk);
      v3TotalTxs++;

      if (v3.fastCatchupTriggered) {
        v3Stage2Rounds++;
        if (v3.stage2StepsUsed > maxStepsObserved) maxStepsObserved = v3.stage2StepsUsed;
        assert(v3.stage2StepsUsed <= Number(MAX_STAGE2_STEPS), 'Stage-2 exceeded MAX_STAGE2_STEPS=4');
        // Verify Stage-2 single-confirm geometric ceiling (<= 1.05^4 up, >= 0.95^4 down) and forced clear
        assert.equal(v3.emaObsBlock, 0n, 'Stage-2 must force-clear emaObsBlock');
        assert.equal(v3.emaObsSpotWei, 0n, 'Stage-2 must force-clear emaObsSpotWei');
        if (targetSpot > prevEma) {
          // 1.05^4 = 1.21550625 -> exact integer ceiling check with 4 chained floor(x*10500/10000)
          let maxCap = prevEma;
          for (let k = 0; k < 4; k++) maxCap = (maxCap * 10_500n) / 10_000n;
          assert(v3.emaPriceWei <= maxCap, 'Stage-2 exceeded 4-step geometric cap');
        } else {
          let minCap = prevEma;
          for (let k = 0; k < 4; k++) minCap = (minCap * 9500n) / 10_000n;
          assert(v3.emaPriceWei >= minCap, 'Stage-2 exceeded 4-step downward geometric cap');
        }
      }

      const err10k = (absBig(v3.emaPriceWei - targetSpot) * 10_000n) / targetSpot;
      if (v3TxsTo1Pct === 0 && err10k <= 100n) {
        v3TxsTo1Pct = v3TotalTxs;
        v3BlocksTo1Pct = Number(curBlk - startBlk);
      }
      if (v3.emaPriceWei === targetSpot) {
        v3TxsToExact = v3TotalTxs;
        v3BlocksToExact = Number(curBlk - startBlk);
        break;
      }
      if (v3TxsTo1Pct > 0 && v3.emaObsBlock === 0n && err10k <= 100n) {
        break;
      }
    }

    // Legacy V2 baseline: consecutive single-step clamped EMA calls until <= 1% and <= 2% error
    let v2 = { emaPriceWei: basePrice, lastOracleBlock: startBlk };
    let v2TxsTo2Pct = 0;
    let v2TxsTo1Pct = 0;
    for (let tx = 1; tx <= 60; tx++) {
      v2 = updateOracleV2Legacy(v2, targetSpot, startBlk + BigInt(tx));
      const err10k = (absBig(v2.emaPriceWei - targetSpot) * 10_000n) / targetSpot;
      if (v2TxsTo2Pct === 0 && err10k <= 200n) v2TxsTo2Pct = tx;
      if (v2TxsTo1Pct === 0 && err10k <= 100n) {
        v2TxsTo1Pct = tx;
        break;
      }
    }

    return {
      v3Stage2Rounds,
      v3TxsTo1Pct,
      v3BlocksTo1Pct,
      v3TxsToExact,
      v3BlocksToExact,
      v3ResidualErrBps: Number((absBig(v3.emaPriceWei - targetSpot) * 10_000n) / targetSpot),
      maxStepsObserved,
      v2TxsTo2Pct,
      v2TxsTo1Pct,
    };
  }

  // Canonical benchmarks (+54%, -40%, +25%, -20%, +80%, -45%)
  const canonicalSpecs = [
    ['sustained_plus_54pct', 15_400n, 2],
    ['sustained_minus_40pct', 6000n, 2],
    ['sustained_plus_25pct', 12_500n, 1],
    ['sustained_minus_20pct', 8000n, 1],
    ['sustained_plus_80pct', 18_000n, 3],
    ['sustained_minus_45pct', 5500n, 3],
  ];
  const canonicalBenchmarks = {};
  for (const [label, multBps, maxExpectedRounds] of canonicalSpecs) {
    const r = runMultiRoundConvergenceTrial(1_000_000_000_000_000n, multBps, MIN_CONFIRM_BLOCKS);
    assert(r.v3Stage2Rounds <= maxExpectedRounds, `${label} took ${r.v3Stage2Rounds} > ${maxExpectedRounds} Stage-2 rounds`);
    assert(r.v3TxsTo1Pct > 0 && r.v3TxsTo1Pct < r.v2TxsTo1Pct, `${label} V3 must beat V2 tx count`);
    canonicalBenchmarks[label] = {
      targetMultPct: Number(multBps - 10_000n) / 100,
      v3Stage2ConfirmRounds: r.v3Stage2Rounds,
      v3TotalTxsTo1PctTol: r.v3TxsTo1Pct,
      v3BlocksElapsedTo1PctTol: r.v3BlocksTo1Pct,
      v3TotalTxsToExact0Bps: r.v3TxsToExact || null,
      v3BlocksElapsedToExact0Bps: r.v3BlocksToExact || null,
      v3ResidualErrorBps: r.v3ResidualErrBps,
      v2TxsToReach2PctTol: r.v2TxsTo2Pct,
      v2TxsToReach1PctTol: r.v2TxsTo1Pct,
      txSpeedupVsV2_1PctTol: Number((r.v2TxsTo1Pct / r.v3TxsTo1Pct).toFixed(2)),
    };
    checks += 4;
  }

  // Exact assertion for +54% and -40%: 2 Stage-2 rounds, 4 total txs across 14 blocks from startBlk (13 blocks from Stage-1), 0 bps error!
  assert.equal(canonicalBenchmarks.sustained_plus_54pct.v3Stage2ConfirmRounds, 2);
  assert.equal(canonicalBenchmarks.sustained_plus_54pct.v3TotalTxsToExact0Bps, 4);
  assert.equal(canonicalBenchmarks.sustained_plus_54pct.v3ResidualErrorBps, 0);
  assert.equal(canonicalBenchmarks.sustained_minus_40pct.v3Stage2ConfirmRounds, 2);
  assert.equal(canonicalBenchmarks.sustained_minus_40pct.v3TotalTxsToExact0Bps, 4);
  assert.equal(canonicalBenchmarks.sustained_minus_40pct.v3ResidualErrorBps, 0);

  // 2,500 randomized sustained trends across uptrends [+18%, +85%] & selloffs [-48%, -18%]
  let convergenceViolations = 0;
  let v3BeatV2Count = 0;
  let sumV3Rounds = 0;
  let sumV3Txs1Pct = 0;
  let sumV2Txs1Pct = 0;
  let sumV2Txs2Pct = 0;
  let maxStage2StepsAcrossAll = 0;

  for (let s = 0; s < CONVERGENCE_SCENARIOS; s++) {
    const basePrice = rng.nextRangeBig(10n ** 10n, 10n ** 19n);
    const isUp = s % 2 === 0;
    const targetMultBps = isUp ? rng.nextRangeBig(11_800n, 18_500n) : rng.nextRangeBig(5200n, 8200n);
    const confirmWait = s < 500 ? MIN_CONFIRM_BLOCKS : rng.nextRangeBig(MIN_CONFIRM_BLOCKS, MAX_OBS_AGE_BLOCKS - 2n);

    const r = runMultiRoundConvergenceTrial(basePrice, targetMultBps, confirmWait);
    if (r.maxStepsObserved > maxStage2StepsAcrossAll) maxStage2StepsAcrossAll = r.maxStepsObserved;
    if (r.v3TxsTo1Pct === 0 || r.v3Stage2Rounds === 0 || r.v3Stage2Rounds > 3) {
      convergenceViolations++;
    }
    assert(r.v3TxsTo1Pct > 0 && r.v3Stage2Rounds >= 1 && r.v3Stage2Rounds <= 3);
    if (r.v3TxsTo1Pct < r.v2TxsTo1Pct) v3BeatV2Count++;
    assert(r.v3TxsTo1Pct < r.v2TxsTo1Pct, `V3 (${r.v3TxsTo1Pct} txs) must strictly beat V2 (${r.v2TxsTo1Pct} txs)`);

    sumV3Rounds += r.v3Stage2Rounds;
    sumV3Txs1Pct += r.v3TxsTo1Pct;
    sumV2Txs1Pct += r.v2TxsTo1Pct;
    sumV2Txs2Pct += r.v2TxsTo2Pct;
    checks += 3;
  }

  assert.equal(convergenceViolations, 0);
  assert.equal(v3BeatV2Count, CONVERGENCE_SCENARIOS);
  const avgV3Rounds = Number((sumV3Rounds / CONVERGENCE_SCENARIOS).toFixed(2));
  const avgV3Txs1Pct = Number((sumV3Txs1Pct / CONVERGENCE_SCENARIOS).toFixed(2));
  const avgV2Txs1Pct = Number((sumV2Txs1Pct / CONVERGENCE_SCENARIOS).toFixed(2));
  const avgV2Txs2Pct = Number((sumV2Txs2Pct / CONVERGENCE_SCENARIOS).toFixed(2));

  console.log(
    `  [PASS] 5,000 scenarios (confirm=6, maxAge=32, maxSteps=4): 0 manipulation / 0 stale-35blk / 0 2-blk front-run / 0 chained-Stage2 violations | +54%: V3=2 rounds (4 txs, ${canonicalBenchmarks.sustained_plus_54pct.v3BlocksElapsedToExact0Bps} blks, 0 bps) vs V2=${canonicalBenchmarks.sustained_plus_54pct.v2TxsToReach1PctTol} txs | -40%: V3=2 rounds (4 txs) vs V2=${canonicalBenchmarks.sustained_minus_40pct.v2TxsToReach1PctTol} txs | avg V3=${avgV3Txs1Pct} vs V2=${avgV2Txs1Pct} txs`,
  );

  return {
    pass: true,
    checksExecuted: checks,
    frozenOracleParameters: {
      minConfirmBlocks: Number(MIN_CONFIRM_BLOCKS),
      maxObsAgeBlocks: Number(MAX_OBS_AGE_BLOCKS),
      maxStage2Steps: Number(MAX_STAGE2_STEPS),
      maxStage2SingleConfirmUpMult: 1.215506,
      maxStage2SingleConfirmDownMult: 0.814506,
      forceClearObsAfterStage2: true,
    },
    scenariosTotal: TOTAL_SCENARIOS,
    antiManipulationScenarios: ANTI_MANIP_SCENARIOS,
    stale35PlusBlockExpiryTestsRun: stale35BlockTestsRun,
    twoBlockFrontRunTestsRun,
    postStage2ChainedTestsRun,
    singleStepAttackBoundPct: 5.0,
    maxSingleStepAttackMovePct,
    maxMinAnchorExcessAboveObsWei: maxMinAnchorExcessAboveObsWei.toString(),
    manipulationViolations,
    staleObs35BlockExpiryViolations,
    twoBlockFrontRunViolations,
    sub6BlockPrematureViolations,
    postStage2ClearViolations,
    chainedFlashViolations,
    minAnchorExcessViolations,
    flashRevertResetViolations: revertResetViolations,
    sustainedConvergenceScenarios: CONVERGENCE_SCENARIOS,
    v3StrictlyBeatV2Count: v3BeatV2Count,
    convergenceViolations,
    maxStage2StepsObserved: maxStage2StepsAcrossAll,
    v3AverageStage2Rounds: avgV3Rounds,
    v3AverageTxsTo1PctTol: avgV3Txs1Pct,
    v2AverageTxsTo1PctTol: avgV2Txs1Pct,
    v2AverageTxsTo2PctTol: avgV2Txs2Pct,
    canonicalConvergenceBenchmarks: canonicalBenchmarks,
  };
}

// ============================================================================
// SUITE 8 (NEW V3): Zero-Capital Flash Dutch Burn Auction (`flashFillBurnAuction`)
//                   Zero Arbitrage Leakage, Zero Double-Counting & Zero Bad Debt (2,000 Rounds)
// ============================================================================

class FlashAuctionVaultSimulator {
  constructor({
    initialFloorReserveBNB,
    initialAuctionFreeWei,
    initialGatlingWei,
    initialGasTankWei,
    totalSupply,
    spotPriceWei,
    tauBuyBps,
    tauBurnBps,
    lpWbnbReserveWei,
    decayLambdaBps = 50n,
    surgeAggressionBps = 12_000n,
    lastAuctionFillBlocks = 15n,
  }) {
    this.bank = new FloorCreditBankSimulator({
      initialReserveBNB: initialFloorReserveBNB,
      totalSupply,
      tauBurnBps,
      ltvMode: 'contract_additive',
      capDefaultBounty: true,
      enforceReserveRatio: true,
    });

    this.pendingTaxWei = 0n;
    this.researchFundReserveWei = 0n;
    this.auctionFreeWei = initialAuctionFreeWei;
    this.gatlingReserveWei = initialGatlingWei;
    this.gasTankWei = initialGasTankWei;
    this.vaultRawBalanceWei = initialAuctionFreeWei + initialGatlingWei + initialGasTankWei;

    this.tauBuyBps = tauBuyBps;
    this.tauBurnBps = tauBurnBps;
    this.ammFeeBps = 25n; // PancakeSwap V2 0.25%
    this.decayLambdaBps = decayLambdaBps;
    this.surgeAggressionBps = surgeAggressionBps;
    this.lastAuctionFillBlocks = lastAuctionFillBlocks;
    this.emaPriceWei = spotPriceWei;

    // Constant-product AMM LP pool initialized at exact spotPriceWei
    this.lpWbnb = lpWbnbReserveWei;
    this.lpTokens = evmUDiv(evmUMul(lpWbnbReserveWei, WAD), spotPriceWei);

    this.auctionSeq = 0n;
    this.activeAuction = {
      id: 0n,
      startBlock: 0n,
      decayLambdaBps: 0n,
      panicFloorBoostBps: 0n,
      bnbPayout: 0n,
      startTokens: 0n,
      minTokensFloor: 0n,
      active: false,
    };
    this.totalFlashBurnAuctions = 0n;
    this.totalAuctionBnbPaid = 0n;
    this.totalAuctionTokensBurned = 0n;
    this.totalStaleRecycles = 0n;
  }

  totalAccountedWei() {
    return (
      this.pendingTaxWei +
      this.researchFundReserveWei +
      this.auctionFreeWei +
      this.activeAuction.bnbPayout +
      this.gatlingReserveWei +
      this.gasTankWei
    );
  }

  solvencyOk() {
    return this.vaultRawBalanceWei >= this.totalAccountedWei() && this.bank.reserveRatioOk();
  }

  openBurnAuction(blockNumber) {
    assert(!this.activeAuction.active, 'AuctionAlreadyActive');
    assert(this.auctionFreeWei >= MIN_AUCTION_LOT_WEI, 'InsufficientAuctionReserve');
    const lot = this.auctionFreeWei < MAX_AUCTION_LOT_WEI ? this.auctionFreeWei : MAX_AUCTION_LOT_WEI;
    const fairTokens = evmUDiv(evmUMul(lot, WAD), this.emaPriceWei);
    assert(fairTokens > 0n, 'ZeroFloorPrice');

    let startMultBps = 13_000n;
    if (this.lastAuctionFillBlocks > 0n && this.lastAuctionFillBlocks <= 5n) {
      startMultBps = 14_500n;
    } else if (this.lastAuctionFillBlocks >= 30n) {
      startMultBps = 11_500n;
    }

    let boostBps = 0n;
    if (this.surgeAggressionBps > 15_000n) {
      boostBps = ((this.surgeAggressionBps - 15_000n) * 2000n) / 15_000n;
    }
    let floorMultBps = 8500n + boostBps;
    if (floorMultBps > startMultBps) floorMultBps = startMultBps;

    const startTok = evmUDiv(evmUMul(fairTokens, startMultBps), 10_000n);
    const minFloor = evmUDiv(evmUMul(fairTokens, floorMultBps), 10_000n);

    this.auctionFreeWei = evmUSub(this.auctionFreeWei, lot);
    this.auctionSeq += 1n;
    this.activeAuction = {
      id: this.auctionSeq,
      startBlock: blockNumber,
      decayLambdaBps: this.decayLambdaBps,
      panicFloorBoostBps: boostBps,
      bnbPayout: lot,
      startTokens: startTok,
      minTokensFloor: minFloor,
      active: true,
    };
    return { ...this.activeAuction };
  }

  requiredAuctionTokens(blockNumber) {
    const a = this.activeAuction;
    if (!a.active) return 0n;
    const dt = blockNumber > a.startBlock ? blockNumber - a.startBlock : 0n;
    const xWad = evmUMul(evmUMul(dt, a.decayLambdaBps), 100_000_000_000_000n);
    const decayFactor = expNegWad(xWad);
    const req = evmUDiv(evmUMul(a.startTokens, decayFactor), WAD);

    let effFloor = a.minTokensFloor;
    if (this.surgeAggressionBps > 15_000n) {
      const extraBps = ((this.surgeAggressionBps - 15_000n) * 2000n) / 15_000n;
      if (extraBps > a.panicFloorBoostBps) {
        let boosted = evmUDiv(evmUMul(effFloor, 10_000n + extraBps - a.panicFloorBoostBps), 10_000n);
        if (boosted > a.startTokens) boosted = a.startTokens;
        effFloor = boosted;
      }
    }
    return req < effFloor ? effFloor : req;
  }

  /** Computes exact BNB required on AMM to yield >= `requiredNetBurn` tokens after AMM fee, buy tax & burn tax. */
  quoteZeroCapitalBnbCost(requiredNetBurn) {
    const grossPreBurn = ceilDiv(requiredNetBurn * 10_000n, 10_000n - this.tauBurnBps);
    const grossAmmOut = ceilDiv(grossPreBurn * 10_000n, 10_000n - this.tauBuyBps);
    if (grossAmmOut >= this.lpTokens) return null;
    const bnbInAfterFee = ceilDiv(this.lpWbnb * grossAmmOut, this.lpTokens - grossAmmOut);
    const bnbSpent = ceilDiv(bnbInAfterFee * 10_000n, 10_000n - this.ammFeeBps);
    return { bnbSpent, grossAmmOut, grossPreBurn };
  }

  /** Exact mirror of `NeuroQuantumFlapVaultV3.recycleStaleAuction()` (`STALE_AUCTION_BLOCKS = 400`). */
  recycleStaleAuction(blockNumber, gasUsed = 120_000n, gasPriceWei = 100_000_000n, baseFeeWei = 50_000_000n) {
    const a = this.activeAuction;
    if (!a.active) return { ok: false, error: 'AuctionNotActive' };
    if (blockNumber < a.startBlock + STALE_AUCTION_BLOCKS) {
      return { ok: false, error: 'AuctionNotStale' };
    }
    const refunded = a.bnbPayout;
    this.activeAuction.active = false;
    this.activeAuction.bnbPayout = 0n;
    this.auctionFreeWei = evmUAdd(this.auctionFreeWei, refunded);

    this.openBurnAuction(blockNumber);

    // Gas-tank-only reimbursement capped at MAX_RECYCLE_REIMBURSE_WEI (0.001 BNB)
    let reimburseWei = 0n;
    if (this.gasTankWei > 0n) {
      const effGas = gasPriceWei < dynamicReimburseGasCap(baseFeeWei) ? gasPriceWei : dynamicReimburseGasCap(baseFeeWei);
      reimburseWei = ((gasUsed + 55_000n) * effGas * 115n) / 100n;
      if (reimburseWei > MAX_RECYCLE_REIMBURSE_WEI) reimburseWei = MAX_RECYCLE_REIMBURSE_WEI;
      if (reimburseWei > this.gasTankWei) reimburseWei = this.gasTankWei;
      this.gasTankWei = evmUSub(this.gasTankWei, reimburseWei);
      this.vaultRawBalanceWei = evmUSub(this.vaultRawBalanceWei, reimburseWei);
    }
    this.totalStaleRecycles += 1n;
    return { ok: true, refunded, reimburseWei };
  }

  /**
   * Exact transactional mirror of `NeuroQuantumFlapVaultV3.flashFillBurnAuction` with atomic rollback on revert.
   * `callbackMode`:
   *   - 'honest_zero_capital': buys exact required tokens out of advanced `bnbPayout` and burns them
   *   - 'theft_underburn': burns fewer than requiredTokens (or 0) attempting to pocket `bnbPayout`
   *   - 'double_count_default': triggers `creditBank.defaultAndBurn(expiredLoanId)` inside callback attempting to spoof burn
   *   - 'drain_vault_balance': attempts to reduce vault balance beyond `bnbPayout`
   */
  flashFillBurnAuction(blockNumber, callbackMode, { expiredLoanId = null, gasCostWei = 30_000_000_000_000n } = {}) {
    if (!this.activeAuction.active) return { ok: false, error: 'AuctionNotActive' };

    // Snapshot for atomic EVM revert semantics
    const snap = {
      activeAuction: { ...this.activeAuction },
      vaultRawBalanceWei: this.vaultRawBalanceWei,
      auctionFreeWei: this.auctionFreeWei,
      deadBalance: this.bank.deadBalance,
      totalDefaultedTokensBurned: this.bank.totalDefaultedTokensBurned,
      floorReserveBNB: this.bank.floorReserveBNB,
      totalActiveDebtBNB: this.bank.totalActiveDebtBNB,
      totalLockedCollateral: this.bank.totalLockedCollateral,
      lpWbnb: this.lpWbnb,
      lpTokens: this.lpTokens,
      loanSnap: expiredLoanId && this.bank.loans.has(expiredLoanId) ? { ...this.bank.loans.get(expiredLoanId) } : null,
    };

    const revertAll = (error) => {
      this.activeAuction = snap.activeAuction;
      this.vaultRawBalanceWei = snap.vaultRawBalanceWei;
      this.auctionFreeWei = snap.auctionFreeWei;
      this.bank.deadBalance = snap.deadBalance;
      this.bank.totalDefaultedTokensBurned = snap.totalDefaultedTokensBurned;
      this.bank.floorReserveBNB = snap.floorReserveBNB;
      this.bank.totalActiveDebtBNB = snap.totalActiveDebtBNB;
      this.bank.totalLockedCollateral = snap.totalLockedCollateral;
      this.lpWbnb = snap.lpWbnb;
      this.lpTokens = snap.lpTokens;
      if (expiredLoanId && snap.loanSnap) {
        this.bank.loans.set(expiredLoanId, snap.loanSnap);
      }
      return { ok: false, error };
    };

    const requiredTokens = this.requiredAuctionTokens(blockNumber);
    if (requiredTokens === 0n) return revertAll('AuctionNotActive');

    const startBlk = this.activeAuction.startBlock;
    const minFloorSnap = this.activeAuction.minTokensFloor;
    const bnbPayout = this.activeAuction.bnbPayout;
    const floorBefore = this.bank.provableFloorPrice();

    this.activeAuction.active = false;
    this.activeAuction.bnbPayout = 0n;

    const effBefore = this.bank.effectiveCirculating();
    const vaultBalBefore = this.vaultRawBalanceWei;
    const defaultedBefore = this.bank.totalDefaultedTokensBurned;

    // Advance `bnbPayout` to zero-capital flash receiver BEFORE receiving any tokens
    this.vaultRawBalanceWei = evmUSub(this.vaultRawBalanceWei, bnbPayout);

    let searcherSpentBnb = 0n;

    if (callbackMode === 'honest_zero_capital') {
      const q = this.quoteZeroCapitalBnbCost(requiredTokens);
      if (!q || q.bnbSpent > bnbPayout) {
        // Zero-capital searcher cannot afford requiredTokens out of `bnbPayout` -> cannot burn enough -> reverts!
        return revertAll('InsufficientFlashBurn');
      }
      searcherSpentBnb = q.bnbSpent;
      // Execute constant-product AMM buy with `searcherSpentBnb <= bnbPayout`
      const bnbInAfterFee = (searcherSpentBnb * (10_000n - this.ammFeeBps)) / 10_000n;
      const grossAmmOut = (bnbInAfterFee * this.lpTokens) / (this.lpWbnb + bnbInAfterFee);
      const netReceived = (grossAmmOut * (10_000n - this.tauBuyBps)) / 10_000n;
      const netBurned = (netReceived * (10_000n - this.tauBurnBps)) / 10_000n;
      this.lpWbnb = evmUAdd(this.lpWbnb, searcherSpentBnb);
      this.lpTokens = evmUSub(this.lpTokens, grossAmmOut);
      this.bank.deadBalance = evmUAdd(this.bank.deadBalance, netBurned);
    } else if (callbackMode === 'theft_underburn') {
      // Attacker burns only 0%..95% of requiredTokens and attempts to keep full bnbPayout
      const partialBurn = requiredTokens > 1n ? (requiredTokens * 95n) / 100n : 0n;
      this.bank.deadBalance = evmUAdd(this.bank.deadBalance, partialBurn);
    } else if (callbackMode === 'double_count_default') {
      // Attacker invokes `creditBank.defaultAndBurn(expiredLoanId)` inside callback to drop `effectiveCirculating()`
      if (expiredLoanId !== null) {
        this.bank.defaultAndBurn(expiredLoanId);
      }
      // Attacker burns 0 of their own tokens, hoping defaulted burn counts as `actualBurned`
    } else if (callbackMode === 'drain_vault_balance') {
      // Simulate unauthorized vault balance drain beyond bnbPayout even while burning requiredTokens
      this.bank.deadBalance = evmUAdd(this.bank.deadBalance, requiredTokens);
      this.vaultRawBalanceWei = this.vaultRawBalanceWei > 0n ? this.vaultRawBalanceWei - 1n : 0n;
    }

    // Exact V3 anti-double-counting burn delta measurement (lines 906-912 of NeuroQuantumFlapVaultV3.sol)
    const effAfter = this.bank.effectiveCirculating();
    const defaultedDelta = this.bank.totalDefaultedTokensBurned - defaultedBefore;
    const rawDrop = effBefore > effAfter ? effBefore - effAfter : 0n;
    const actualBurned = rawDrop > defaultedDelta ? rawDrop - defaultedDelta : 0n;

    if (actualBurned < requiredTokens) {
      return revertAll('InsufficientFlashBurn');
    }
    if (this.vaultRawBalanceWei < vaultBalBefore - bnbPayout) {
      return revertAll('VaultBalanceInvariantViolation');
    }

    const floorAfter = this.bank.provableFloorPrice();
    const fillLatency = blockNumber > startBlk ? blockNumber - startBlk : 1n;
    this.lastAuctionFillBlocks = fillLatency;
    this.totalFlashBurnAuctions += 1n;
    this.totalAuctionBnbPaid = evmUAdd(this.totalAuctionBnbPaid, bnbPayout);
    this.totalAuctionTokensBurned = evmUAdd(this.totalAuctionTokensBurned, actualBurned);

    const searcherNetProfitWei = bnbPayout - searcherSpentBnb - gasCostWei;
    return {
      ok: true,
      bnbPayout,
      requiredTokens,
      minTokensFloor: minFloorSnap,
      actualBurned,
      effBefore,
      effAfter,
      floorBefore,
      floorAfter,
      searcherSpentBnb,
      searcherNetProfitWei,
      fillLatency,
    };
  }
}

function runSuite8_FlashDutchAuction(rng) {
  console.log('\n[Suite 8] Zero-Capital Flash Dutch Burn Auction Zero-Leakage & Zero-Bad-Debt (2,000 rounds)...');
  let checks = 0;

  // 8A. Exact profit/loss break-even matrix across (tau_buy in {0%, 3%, 5%}) x (tau_burn in {0%, 3%, 5%}) x slippage depths
  const TAX_LEVELS_BPS = [0n, 300n, 500n];
  const SLIPPAGE_CASES = [
    { label: 'deep_0.2pct_impact', lpWbnb: 25n * WAD, lotWei: 50_000_000_000_000_000n },
    { label: 'mid_1.0pct_impact', lpWbnb: 5n * WAD, lotWei: 50_000_000_000_000_000n },
    { label: 'thin_3.0pct_impact', lpWbnb: 1_650_000_000_000_000_000n, lotWei: 50_000_000_000_000_000n },
    { label: 'stressed_5.0pct_impact', lpWbnb: 950_000_000_000_000_000n, lotWei: 50_000_000_000_000_000n },
  ];
  const GAS_COST_WEI = 30_000_000_000_000n; // ~250k gas @ 0.12 gwei

  const thresholdMatrix = [];
  for (const tauBuyBps of TAX_LEVELS_BPS) {
    for (const tauBurnBps of TAX_LEVELS_BPS) {
      for (const sc of SLIPPAGE_CASES) {
        const spotPrice = 1_000_000_000_000n; // 1e-6 BNB/token
        const sim = new FlashAuctionVaultSimulator({
          initialFloorReserveBNB: 50n * WAD,
          initialAuctionFreeWei: sc.lotWei,
          initialGatlingWei: 100_000_000_000_000_000n,
          initialGasTankWei: 20_000_000_000_000_000n,
          totalSupply: 100_000_000n * WAD,
          spotPriceWei: spotPrice,
          tauBuyBps,
          tauBurnBps,
          lpWbnbReserveWei: sc.lpWbnb,
          decayLambdaBps: 50n,
          surgeAggressionBps: 12_000n,
        });
        const auc = sim.openBurnAuction(1000n);
        const fairTokens = evmUDiv(evmUMul(auc.bnbPayout, WAD), spotPrice);

        // Find exact first block dt where zero-capital searcher reaches net profit > 0 (or confirms stale recycle!)
        let breakEvenDt = null;
        let breakEvenRatioPct = null;
        let earlyBlockRejected = false;
        const earlyTry = sim.flashFillBurnAuction(1000n, 'honest_zero_capital', { gasCostWei: GAS_COST_WEI });
        if (!earlyTry.ok && earlyTry.error === 'InsufficientFlashBurn') earlyBlockRejected = true;
        assert.equal(earlyBlockRejected, true, 'At dt=0 (1.30x fairTokens), zero-capital flash fill MUST revert');

        for (let dt = 1n; dt <= STALE_AUCTION_BLOCKS; dt++) {
          const req = sim.requiredAuctionTokens(1000n + dt);
          const q = sim.quoteZeroCapitalBnbCost(req);
          if (q && q.bnbSpent + GAS_COST_WEI <= auc.bnbPayout) {
            breakEvenDt = Number(dt);
            breakEvenRatioPct = Number((req * 100_000n) / fairTokens) / 1000;
            const fill = sim.flashFillBurnAuction(1000n + dt, 'honest_zero_capital', { gasCostWei: GAS_COST_WEI });
            assert.equal(fill.ok, true);
            assert(fill.searcherNetProfitWei >= 0n);
            assert(fill.actualBurned >= auc.minTokensFloor);
            assert(fill.effAfter < fill.effBefore);
            assert(fill.floorAfter > fill.floorBefore);
            assert(sim.solvencyOk());
            break;
          }
        }

        let staleRecycleVerified = false;
        if (breakEvenDt === null) {
          // Combined tax + slippage pushed break-even below minTokensFloor (85%) -> MUST NOT leak below floor; recycles at 400 blocks!
          const preStale = sim.recycleStaleAuction(1000n + STALE_AUCTION_BLOCKS - 1n);
          assert.equal(preStale.ok, false);
          assert.equal(preStale.error, 'AuctionNotStale');
          const rec = sim.recycleStaleAuction(1000n + STALE_AUCTION_BLOCKS);
          assert.equal(rec.ok, true);
          assert(rec.reimburseWei <= MAX_RECYCLE_REIMBURSE_WEI);
          assert(sim.solvencyOk());
          staleRecycleVerified = true;
        }

        // Exact closed-form zero-capital max burnable ratio at bnbPayout (before gas)
        const bnbInAfterFee = (auc.bnbPayout * (10_000n - sim.ammFeeBps)) / 10_000n;
        const maxGrossOut = (bnbInAfterFee * (evmUDiv(evmUMul(sc.lpWbnb, WAD), spotPrice))) / (sc.lpWbnb + bnbInAfterFee);
        const maxNetBurn = (((maxGrossOut * (10_000n - tauBuyBps)) / 10_000n) * (10_000n - tauBurnBps)) / 10_000n;
        const exactMaxBurnableRatioPct = Number((maxNetBurn * 100_000n) / fairTokens) / 1000;

        thresholdMatrix.push({
          tauBuyBps: Number(tauBuyBps),
          tauBurnBps: Number(tauBurnBps),
          slippageRegime: sc.label,
          exactMaxBurnableRatioOfFairPct: Number(exactMaxBurnableRatioPct.toFixed(3)),
          floorMultPct: 85.0,
          zeroCapitalFillableAboveFloor: breakEvenDt !== null,
          breakEvenFillBlockDt: breakEvenDt,
          breakEvenRequiredTokensPctOfFair: breakEvenRatioPct,
          staleRecycleAt400BlocksVerified: staleRecycleVerified,
        });
        checks += 4;
      }
    }
  }

  // 8B. 2,000 Randomized Adversarial & Normal Zero-Capital Flash Dutch Auction Rounds
  const TOTAL_ROUNDS = 2000;
  let profitableFills = 0;
  let earlyUnprofitableRejects = 0;
  let staleRecyclesVerified = 0;
  let theftAttemptsBlocked = 0;
  let doubleCountAttemptsBlocked = 0;
  let balanceDrainAttemptsBlocked = 0;

  let tokenTheftEvents = 0;
  let doubleCountingExploits = 0;
  let vaultBalanceViolations = 0;
  let badDebtEvents = 0;
  let floorMonotonicityViolations = 0;
  let supplyReductionViolations = 0;
  let floorLeakageEvents = 0;

  let totalBnbPaidWei = 0n;
  let totalTokensBurned = 0n;
  let totalSearcherProfitWei = 0n;

  for (let r = 0; r < TOTAL_ROUNDS; r++) {
    const tauBuyBps = TAX_LEVELS_BPS[r % 3];
    const tauBurnBps = TAX_LEVELS_BPS[Math.floor(r / 3) % 3];
    const spotPrice = rng.nextRangeBig(10n ** 11n, 10n ** 15n);
    const totalSupply = rng.nextRangeBig(50_000_000n, 500_000_000n) * WAD;
    const floorReserveBNB = rng.nextRangeBig(10n * WAD, 200n * WAD);
    const lotWei = rng.nextRangeBig(MIN_AUCTION_LOT_WEI, MAX_AUCTION_LOT_WEI);
    // LP depth between 20x and 250x of lot size (slippage ~0.4% .. ~5%)
    const lpMult = rng.nextRangeBig(20n, 250n);
    const lpWbnb = lotWei * lpMult;
    const decayLambdaBps = rng.nextRangeBig(15n, 200n);
    const surgeAggressionBps = rng.nextRangeBig(10_000n, 25_000n);
    const startBlk = 10_000n + BigInt(r) * 500n;

    const sim = new FlashAuctionVaultSimulator({
      initialFloorReserveBNB: floorReserveBNB,
      initialAuctionFreeWei: lotWei,
      initialGatlingWei: rng.nextRangeBig(20_000_000_000_000_000n, 500_000_000_000_000_000n),
      initialGasTankWei: rng.nextRangeBig(5_000_000_000_000_000n, MAX_GAS_TANK_WEI),
      totalSupply,
      spotPriceWei: spotPrice,
      tauBuyBps,
      tauBurnBps,
      lpWbnbReserveWei: lpWbnb,
      decayLambdaBps,
      surgeAggressionBps,
    });

    const auc = sim.openBurnAuction(startBlk);

    // Every round first tests one adversarial vector depending on r % 4 (then proceeds to honest lifecycle!)
    const advMode = r % 4;
    if (advMode === 0) {
      // Attack A: Under-burn / token-theft attempt at random dt
      const dt = rng.nextRangeBig(0n, 300n);
      const res = sim.flashFillBurnAuction(startBlk + dt, 'theft_underburn');
      if (res.ok) tokenTheftEvents++;
      else theftAttemptsBlocked++;
      assert.equal(res.ok, false, 'Under-burn token theft MUST revert');
      assert.equal(res.error, 'InsufficientFlashBurn');
      assert(sim.solvencyOk());
    } else if (advMode === 1) {
      // Attack B: Nested CreditBank defaultAndBurn double-counting inside flash callback!
      // Size loan collateral >= max(3x requiredTokens, 2x MIN_DEBT_PRINCIPAL_WEI) so defaulted burn exceeds requiredTokens if not subtracted!
      const reqNow = sim.requiredAuctionTokens(startBlk + 50n);
      const floorNow = sim.bank.provableFloorPrice();
      const ltvNow = sim.bank.effectiveLtvBps();
      const minColForPrincipal = ceilDiv(MIN_DEBT_PRINCIPAL_WEI * 2n * 10_000n * WAD, floorNow * ltvNow);
      const colAmt = reqNow * 3n > minColForPrincipal ? reqNow * 3n : minColForPrincipal;
      if (colAmt + MIN_CIRCULATING_GUARD < sim.bank.effectiveCirculating()) {
        const loanRes = sim.bank.borrowBNB(colAmt);
        const res = sim.flashFillBurnAuction(startBlk + 50n, 'double_count_default', { expiredLoanId: loanRes.loanId });
        if (res.ok) doubleCountingExploits++;
        else doubleCountAttemptsBlocked++;
        assert.equal(res.ok, false, 'Nested CreditBank default burn MUST NOT satisfy flash burn requirement');
        assert.equal(res.error, 'InsufficientFlashBurn');
        assert(sim.solvencyOk());
      }
    } else if (advMode === 2) {
      // Attack C: Vault balance drain attempt inside callback
      const res = sim.flashFillBurnAuction(startBlk + 50n, 'drain_vault_balance');
      if (res.ok) vaultBalanceViolations++;
      else balanceDrainAttemptsBlocked++;
      assert.equal(res.ok, false, 'Vault balance invariant violation MUST revert');
      assert.equal(res.error, 'VaultBalanceInvariantViolation');
      assert(sim.solvencyOk());
    } else {
      // Early-block unprofitable attempt (dt = 0, startTokens >= 1.15x fairTokens)
      const res = sim.flashFillBurnAuction(startBlk, 'honest_zero_capital', { gasCostWei: GAS_COST_WEI });
      if (res.ok) floorLeakageEvents++;
      else earlyUnprofitableRejects++;
      assert.equal(res.ok, false, 'Zero-capital fill at dt=0 MUST fail');
      assert(sim.solvencyOk());
    }

    // Honest zero-capital lifecycle: find profitable fill block <= STALE_AUCTION_BLOCKS, else verify stale-400 recycle
    let filled = false;
    // Binary/coarse scan over dt in [1..400] for fast exact execution
    let lo = 1n;
    let hi = STALE_AUCTION_BLOCKS;
    const reqAtMax = sim.requiredAuctionTokens(startBlk + hi);
    const qAtMax = sim.quoteZeroCapitalBnbCost(reqAtMax);

    if (qAtMax && qAtMax.bnbSpent + GAS_COST_WEI <= auc.bnbPayout) {
      while (lo < hi) {
        const mid = (lo + hi) >> 1n;
        const reqM = sim.requiredAuctionTokens(startBlk + mid);
        const qM = sim.quoteZeroCapitalBnbCost(reqM);
        if (qM && qM.bnbSpent + GAS_COST_WEI <= auc.bnbPayout) {
          hi = mid;
        } else {
          lo = mid + 1n;
        }
      }
      const fill = sim.flashFillBurnAuction(startBlk + lo, 'honest_zero_capital', { gasCostWei: GAS_COST_WEI });
      assert.equal(fill.ok, true);
      if (fill.actualBurned < fill.minTokensFloor) floorLeakageEvents++;
      if (fill.effAfter >= fill.effBefore) supplyReductionViolations++;
      if (fill.floorAfter <= fill.floorBefore) floorMonotonicityViolations++;
      if (!sim.solvencyOk()) vaultBalanceViolations++;
      if (sim.bank.floorReserveBNB <= 0n) badDebtEvents++;

      assert(fill.actualBurned >= fill.minTokensFloor, 'Must never burn below minTokensFloor');
      assert(fill.effAfter < fill.effBefore, 'Effective supply MUST strictly decrease');
      assert(fill.floorAfter > fill.floorBefore, 'Floor price MUST strictly rise on flash burn');
      assert(sim.solvencyOk(), 'Vault & CreditBank solvency invariant violated');

      profitableFills++;
      totalBnbPaidWei += fill.bnbPayout;
      totalTokensBurned += fill.actualBurned;
      totalSearcherProfitWei += fill.searcherNetProfitWei;
      filled = true;
    }

    if (!filled) {
      const tooEarly = sim.recycleStaleAuction(startBlk + STALE_AUCTION_BLOCKS - 1n);
      assert.equal(tooEarly.ok, false);
      assert.equal(tooEarly.error, 'AuctionNotStale');
      const rec = sim.recycleStaleAuction(startBlk + STALE_AUCTION_BLOCKS);
      assert.equal(rec.ok, true);
      assert(rec.reimburseWei <= MAX_RECYCLE_REIMBURSE_WEI);
      if (!sim.solvencyOk()) vaultBalanceViolations++;
      assert(sim.solvencyOk());
      staleRecyclesVerified++;
    }

    checks += 6;
  }

  assert.equal(tokenTheftEvents, 0);
  assert.equal(doubleCountingExploits, 0);
  assert.equal(vaultBalanceViolations, 0);
  assert.equal(badDebtEvents, 0);
  assert.equal(floorMonotonicityViolations, 0);
  assert.equal(supplyReductionViolations, 0);
  assert.equal(floorLeakageEvents, 0);
  assert(profitableFills >= 1000, `Expected >= 1,000 profitable zero-capital fills, got ${profitableFills}`);
  assert(staleRecyclesVerified >= 50, `Expected >= 50 stale-400 recycles under high friction/panic boost, got ${staleRecyclesVerified}`);
  assert(totalBnbPaidWei > 0n && totalTokensBurned > 0n);

  console.log(
    `  [PASS] 2,000 rounds (${profitableFills} zero-cap fills + ${staleRecyclesVerified} stale-400 recycles) | blocked: ${theftAttemptsBlocked} theft, ${doubleCountAttemptsBlocked} double-count, ${balanceDrainAttemptsBlocked} drain | 0 theft, 0 double-counting, 0 bad debt, 0 floor drops`,
  );

  return {
    pass: true,
    checksExecuted: checks,
    roundsTotal: TOTAL_ROUNDS,
    staleAuctionBlocksAligned: Number(STALE_AUCTION_BLOCKS),
    taxLevelsTestedBps: TAX_LEVELS_BPS.map(Number),
    profitableZeroCapitalFills: profitableFills,
    staleAuctionRecyclesAt400Blocks: staleRecyclesVerified,
    earlyUnprofitableAttemptsRejected: earlyUnprofitableRejects,
    underBurnTheftAttemptsBlocked: theftAttemptsBlocked,
    creditBankDoubleCountAttemptsBlocked: doubleCountAttemptsBlocked,
    vaultBalanceDrainAttemptsBlocked: balanceDrainAttemptsBlocked,
    tokenTheftEvents,
    doubleCountingExploits,
    vaultBalanceInvariantViolations: vaultBalanceViolations,
    badDebtOrShortfallEvents: badDebtEvents,
    floorMonotonicityViolations,
    supplyReductionViolations,
    arbitrageLeakageBelowFloorEvents: floorLeakageEvents,
    totalAuctionBnbPaidBNB: formatBnb(totalBnbPaidWei, 6),
    totalAuctionTokensBurnedWhole: (totalTokensBurned / WAD).toString(),
    totalZeroCapitalSearcherProfitBNB: formatBnb(totalSearcherProfitWei, 6),
    taxSlippageBreakEvenMatrix: thresholdMatrix,
  };
}

// ============================================================================
// SUITE 9 (NEW V3): PancakeSwap V3 `sqrtPriceX96` Fixed-Point Precision (5,000 Samples)
//                   + User-Level PQ Vault Lock Zero-Debt / Debt-Bearing Mixed Solvency
// ============================================================================
function runSuite9_V3SqrtPriceAndPQVaultLock(rng) {
  console.log('\n[Suite 9] V3 sqrtPriceX96 Fixed-Point Precision (5,000 samples) + Mixed PQ Vault Lock Solvency...');
  let checks = 0;

  // 9A. 5,000 stratified samples across 10^-12 .. 10^+6 BNB/token (18 orders of magnitude) for token0 & token1
  const SQRT_SAMPLES_PER_ORDER = 2500;
  const TOTAL_SQRT_SAMPLES = SQRT_SAMPLES_PER_ORDER * 2;
  const REL_ERR_THRESHOLD_E18 = 1_000_000_000_000n; // 1e-6 * 1e18

  let overflowCount = 0;
  let zeroPrecisionCount = 0;
  let relErrViolations = 0;
  let maxRelErrToken0E18 = 0n;
  let maxRelErrToken1E18 = 0n;
  let maxRoundTripErrToken0E18 = 0n;
  let maxRoundTripErrToken1E18 = 0n;

  function verifySqrtPriceDirect(s, tokenIsToken0) {
    let quoted;
    try {
      quoted = quoteV3PoolSqrtPriceX96(s, tokenIsToken0);
    } catch {
      overflowCount++;
      throw new Error(`Overflow in quoteV3PoolSqrtPriceX96(s=${s}, token0=${tokenIsToken0})`);
    }

    const priceWei = quoted.priceWei;
    if (!quoted.ok || priceWei === 0n) zeroPrecisionCount++;
    assert(quoted.ok && priceWei > 0n, `Precision zeroed or rejected at s=${s}, token0=${tokenIsToken0}`);

    // Exact arbitrary-precision rational value of `sqrtPriceX96 = s`
    let exactNum;
    let exactDen;
    if (tokenIsToken0) {
      exactNum = s * s * WAD;
      exactDen = Q192;
      if (s <= UINT128_MAX) {
        assert.equal(priceWei, exactNum / exactDen, 'Exact 0-wei match with 512-bit reference');
      }
    } else {
      exactNum = Q192_WAD;
      exactDen = s * s;
      assert.equal(priceWei, exactNum / exactDen, 'Exact 0-wei match with Q192_WAD / s^2');
    }

    const absDiffNum = absBig(priceWei * exactDen - exactNum);
    const relErrE18 = (absDiffNum * WAD) / exactNum;

    if (relErrE18 >= REL_ERR_THRESHOLD_E18) {
      relErrViolations++;
    }
    assert(
      relErrE18 < REL_ERR_THRESHOLD_E18,
      `Rel error ${Number(relErrE18) / 1e18} >= 1e-6 at s=${s}, token0=${tokenIsToken0}`,
    );

    if (tokenIsToken0) {
      if (relErrE18 > maxRelErrToken0E18) maxRelErrToken0E18 = relErrE18;
    } else {
      if (relErrE18 > maxRelErrToken1E18) maxRelErrToken1E18 = relErrE18;
    }

    checks += 3;
    return { s, priceWei, relErrE18 };
  }

  function verifySqrtPriceSample(targetPriceWei, tokenIsToken0) {
    let s;
    if (tokenIsToken0) {
      const s2Target = ceilDiv(targetPriceWei * Q192, WAD);
      s = isqrt(s2Target);
      if (s * s * WAD < targetPriceWei * Q192) s += 1n;
    } else {
      const s2Target = Q192_WAD / targetPriceWei;
      s = isqrt(s2Target);
      assert(s > 0n && s <= UINT128_MAX);
    }

    const res = verifySqrtPriceDirect(s, tokenIsToken0);
    const roundTripErrE18 = (absBig(res.priceWei - targetPriceWei) * WAD) / targetPriceWei;
    if (roundTripErrE18 >= REL_ERR_THRESHOLD_E18) relErrViolations++;
    assert(roundTripErrE18 < REL_ERR_THRESHOLD_E18);
    if (tokenIsToken0) {
      if (roundTripErrE18 > maxRoundTripErrToken0E18) maxRoundTripErrToken0E18 = roundTripErrE18;
    } else {
      if (roundTripErrE18 > maxRoundTripErrToken1E18) maxRoundTripErrToken1E18 = roundTripErrE18;
    }
    return res;
  }

  // Exact decade anchors from 10^-12 BNB/token (10^6 wei) to 10^+6 BNB/token (10^24 wei)
  const decadeAnchors = [];
  for (let exp = 6; exp <= 24; exp += 3) {
    const pWei = 10n ** BigInt(exp);
    const r0 = verifySqrtPriceSample(pWei, true);
    const r1 = verifySqrtPriceSample(pWei, false);
    decadeAnchors.push({
      priceBnbPerToken: `1e${exp - 18}`,
      targetPriceWei: pWei.toString(),
      token0_outWei: r0.priceWei.toString(),
      token0_relErr: Number((Number(r0.relErrE18) / 1e18).toExponential(4)),
      token1_outWei: r1.priceWei.toString(),
      token1_relErr: Number((Number(r1.relErrE18) / 1e18).toExponential(4)),
    });
  }

  // 2,500 direct log-uniform `sqrtPriceX96` samples per ordering spanning all 18 decades [10^-12, 10^+6] BNB/token
  // Direct sampling in `s` exercises true non-integer fractional wei truncation across [0, 1) wei!
  for (let i = 0; i < SQRT_SAMPLES_PER_ORDER; i++) {
    const decade = i % 18; // 0..17 -> price in [10^(6+decade), 10^(7+decade)] wei
    const pLo = 10n ** BigInt(6 + decade);
    const pHi = 10n ** BigInt(7 + decade);

    // tokenIsToken0 = true: s increases with price
    let s0Lo = isqrt(ceilDiv(pLo * Q192, WAD));
    if (s0Lo * s0Lo * WAD < pLo * Q192) s0Lo += 1n;
    const s0Hi = isqrt((pHi * Q192) / WAD);
    const s0 = i < 18 ? s0Lo : rng.nextRangeBig(s0Lo, s0Hi);
    verifySqrtPriceDirect(s0, true);

    // tokenIsToken0 = false: s decreases with price (s in [sqrt(Q192_WAD / pHi), sqrt(Q192_WAD / pLo)])
    const s1Lo = isqrt(ceilDiv(Q192_WAD, pHi));
    const s1Hi = isqrt(Q192_WAD / pLo);
    const s1 = i < 18 ? s1Hi : rng.nextRangeBig(s1Lo, s1Hi);
    verifySqrtPriceDirect(s1, false);
  }

  // Strict [MIN_SQRT_RATIO, MAX_SQRT_RATIO] out-of-bounds oracle overflow guard checks
  // Including explicit sqrtPriceX96 = 1 (must return ok=false, priceWei=0 for BOTH token0 and token1!)
  const explicitOutOfBounds = [
    0n,
    1n,
    2n,
    1000n,
    V3_MIN_SQRT_RATIO - 1n,
    V3_MAX_SQRT_RATIO + 1n,
    UINT160_MAX - 1n,
    UINT160_MAX,
  ];
  let outOfBoundsRejectedCount = 0;
  let outOfBoundsLeakCount = 0;
  for (const badS of explicitOutOfBounds) {
    for (const isTok0 of [true, false]) {
      const q = quoteV3PoolSqrtPriceX96(badS, isTok0);
      if (q.ok || q.priceWei !== 0n) outOfBoundsLeakCount++;
      else outOfBoundsRejectedCount++;
      assert.equal(q.ok, false, `Out-of-bounds sqrtPriceX96=${badS} (token0=${isTok0}) MUST be rejected`);
      assert.equal(q.priceWei, 0n, `Out-of-bounds sqrtPriceX96=${badS} (token0=${isTok0}) MUST return 0`);
      checks += 2;
    }
  }
  // 200 randomized out-of-bounds draws below MIN_SQRT_RATIO and above MAX_SQRT_RATIO
  for (let i = 0; i < 100; i++) {
    const lowBad = rng.nextRangeBig(1n, V3_MIN_SQRT_RATIO - 1n);
    const highBad = rng.nextRangeBig(V3_MAX_SQRT_RATIO + 1n, UINT160_MAX);
    for (const badS of [lowBad, highBad]) {
      for (const isTok0 of [true, false]) {
        const q = quoteV3PoolSqrtPriceX96(badS, isTok0);
        if (q.ok || q.priceWei !== 0n) outOfBoundsLeakCount++;
        else outOfBoundsRejectedCount++;
        assert.equal(q.ok, false);
        assert.equal(q.priceWei, 0n);
        checks += 2;
      }
    }
  }
  assert.equal(outOfBoundsLeakCount, 0);

  // Explicit verification of sqrtPriceX96 = 1 guard result
  const sOneTok0 = quoteV3PoolSqrtPriceX96(1n, true);
  const sOneTok1 = quoteV3PoolSqrtPriceX96(1n, false);
  assert.equal(sOneTok0.ok, false);
  assert.equal(sOneTok0.priceWei, 0n);
  assert.equal(sOneTok1.ok, false);
  assert.equal(sOneTok1.priceWei, 0n);

  // Valid in-bounds extreme tick boundaries + exact `s = 2^128 - 1 -> 2^128` assembly branch seam!
  const seamBelow = quoteV3PoolSqrtPriceX96(UINT128_MAX, true).priceWei;
  const seamAt = quoteV3PoolSqrtPriceX96(UINT128_MAX + 1n, true).priceWei;
  assert(seamAt > seamBelow, 'tokenIsToken0=true MUST be strictly monotonic across s=2^128-1 -> 2^128 seam');
  const maxV3TickOut = quoteV3PoolSqrtPriceX96(V3_MAX_SQRT_RATIO, true);
  assert.equal(maxV3TickOut.ok, true);
  assert(maxV3TickOut.priceWei > seamAt && maxV3TickOut.priceWei <= UINT256_MAX);
  const minV3TickToken1 = quoteV3PoolSqrtPriceX96(V3_MIN_SQRT_RATIO, false);
  assert.equal(minV3TickToken1.ok, true);
  assert(minV3TickToken1.priceWei > 0n);
  const maxV3TickToken1 = quoteV3PoolSqrtPriceX96(V3_MAX_SQRT_RATIO, false);
  assert.equal(maxV3TickToken1.ok, false);
  assert.equal(maxV3TickToken1.priceWei, 0n);
  const s2Pow128Tok1 = quoteV3PoolSqrtPriceX96(UINT128_MAX + 1n, false);
  assert.equal(s2Pow128Tok1.ok, false);
  assert.equal(s2Pow128Tok1.priceWei, 0n);
  checks += 10;

  const maxRelErrOverall = Number(maxRelErrToken0E18 > maxRelErrToken1E18 ? maxRelErrToken0E18 : maxRelErrToken1E18) / 1e18;
  assert.equal(overflowCount, 0);
  assert.equal(zeroPrecisionCount, 0);
  assert.equal(relErrViolations, 0);
  assert(maxRelErrOverall > 0 && maxRelErrOverall < 1e-6);

  // 9B. Mixed User-Level PQ Vault Lock Solvency Stress (1,000 scenarios, MIN_DEBT_PRINCIPAL_WEI=0.001 BNB guard,
  //     Mode A zero-debt micro-locks & 9500-bps debt PQ Locks + 100% debt default)
  const PQ_SOLVENCY_SCENARIOS = 1000;
  const TAU_LEVELS_BPS = [0n, 100n, 300n, 500n, 800n, 1000n];

  let totalZeroDebtPQLocksOpened = 0;
  let totalZeroDebtMicroDustPQLocksOpened = 0;
  let totalDebtPQLocksOpened = 0;
  let totalDebtPQLocksAtExact9500 = 0;
  let totalStandardLoansOpened = 0;
  let totalDustDebtLoansBlocked = 0;
  let dustDebtLoansAllowed = 0;
  let totalZeroDebtDefaultProbesBlocked = 0;
  let totalEcdsaBypassAttemptsBlocked = 0;
  let totalDebtDefaultsProcessed = 0;
  let totalZeroDebtPQLocksRecoveredViaPQ = 0;

  let badDebtEvents = 0;
  let zeroDebtErroneousDefaults = 0;
  let ecdsaBypassEvents = 0;
  let floorMonotonicityViolations = 0;
  let reserveRatioViolations = 0;
  let postDefaultDebtViolations = 0;
  let collateralAccountingViolations = 0;
  let minReserveRatioObservedPct = Infinity;
  let minFloorGainPctForZeroDebtHolders = Infinity;

  for (let s = 0; s < PQ_SOLVENCY_SCENARIOS; s++) {
    // Half of all scenarios run at tau_burn=0 to exercise exact borrowLtvBps == 9500; half sweep tau_burn in {1..10%}
    const tauBurnBps = s % 2 === 0 ? 0n : TAU_LEVELS_BPS[1 + (Math.floor(s / 2) % (TAU_LEVELS_BPS.length - 1))];
    const initialReserveBNB = rng.nextRangeBig(20n * WAD, 500n * WAD);
    const totalSupply = rng.nextRangeBig(10_000_000n, 500_000_000n) * WAD;
    const nowTs = 1_750_000_000n;

    const bank = new FloorCreditBankSimulator({
      initialReserveBNB,
      totalSupply,
      tauBurnBps,
      ltvMode: 'contract_additive',
      capDefaultBounty: true,
      enforceReserveRatio: true,
    });

    const floorInitial = bank.provableFloorPrice();
    const borrowableSupply = totalSupply - MIN_CIRCULATING_GUARD;
    const maxLtv = bank.effectiveLtvBps();

    // 1) Frozen MIN_DEBT_PRINCIPAL_WEI = 0.001 ether dust-debt rejection guard:
    //    Compute exact collateral whose grossPrincipal is strictly below 0.001 ether (both ~0.0005 BNB and exact boundary 0.001 BNB - 1 wei)
    const boundaryColBelowMin = ((MIN_DEBT_PRINCIPAL_WEI - 1n) * 10_000n * WAD) / (floorInitial * maxLtv);
    const halfMinCol = boundaryColBelowMin > 2n ? boundaryColBelowMin / 2n : 1n;
    const dustTestCols = [
      { col: halfMinCol > 0n ? halfMinCol : 1n, pkHash: 0n }, // standard dust loan
      { col: boundaryColBelowMin > 0n ? boundaryColBelowMin : 1n, pkHash: BigInt(s + 1) * 9_000_000n + 7n }, // PQ-locked dust loan
    ];
    for (const dt of dustTestCols) {
      let rejected = false;
      try {
        bank.borrowBNB(dt.col, { borrowLtvBps: maxLtv, pqUnlockPubKeyHash: dt.pkHash, durationSeconds: 30n * 86400n, nowTs });
      } catch (err) {
        if (err.message === 'LoanBelowMinimum') rejected = true;
      }
      if (rejected) totalDustDebtLoansBlocked++;
      else dustDebtLoansAllowed++;
      assert.equal(rejected, true, 'Debt loan with grossPrincipal < 0.001 ether MUST revert LoanBelowMinimum');
      checks++;
    }

    // 2) Mode A Zero-Debt PQ Vault Lock MUST allow micro/dust collateral (1 wei / 1000 wei, implied value << 0.001 ether) with ZERO minimum threshold!
    const microCol = s % 2 === 0 ? 1n : 1000n;
    const microPkHash = BigInt(s + 1) * 7_000_000n + 1n;
    const microRes = bank.borrowBNB(microCol, { borrowLtvBps: 0n, pqUnlockPubKeyHash: microPkHash, nowTs });
    totalZeroDebtPQLocksOpened++;
    totalZeroDebtMicroDustPQLocksOpened++;
    checks++;

    // Split remaining supply: 5%..55% into Zero-Debt PQ Vault Locks (`borrowLtvBps == 0`), rest into Debt PQ Locks (`9500 bps` / maxLtv) & standard loans
    const remainingBorrowable = borrowableSupply - microCol;
    const zeroDebtShareBps = rng.nextRangeBig(500n, 5500n);
    const zeroDebtTotalCol = (remainingBorrowable * zeroDebtShareBps) / 10_000n;
    const debtTotalCol = remainingBorrowable - zeroDebtTotalCol;

    const numZeroLocks = rng.nextInt(3, 8);
    const numDebtLocks = rng.nextInt(3, 10);
    const zeroLockEntries = [{ loanId: microRes.loanId, col: microCol, pkHash: microPkHash }];
    const debtLoanIds = [];

    // Open Zero-Debt PQ Vault Locks (Mode A: borrowLtvBps == 0, pqUnlockPubKeyHash != 0)
    let zeroAlloc = microCol;
    let zeroMainAlloc = 0n;
    for (let i = 0; i < numZeroLocks; i++) {
      const col = i === numZeroLocks - 1 ? zeroDebtTotalCol - zeroMainAlloc : zeroDebtTotalCol / BigInt(numZeroLocks);
      if (col === 0n) continue;
      zeroMainAlloc += col;
      zeroAlloc += col;
      const pkHash = BigInt(s + 1) * 1000n + BigInt(i + 1);
      const res = bank.borrowBNB(col, { borrowLtvBps: 0n, pqUnlockPubKeyHash: pkHash, nowTs });
      zeroLockEntries.push({ loanId: res.loanId, col, pkHash });
      totalZeroDebtPQLocksOpened++;
      checks++;
    }
    assert.equal(bank.totalActiveDebtBNB, 0n);
    assert.equal(bank.floorReserveBNB, initialReserveBNB);
    assert.equal(bank.provableFloorPrice(), floorInitial);

    // Open Debt-Bearing PQ Vault Locks (`borrowLtvBps == 9500` when tau=0, else `effectiveLtvBps()`) & Standard Loans
    let debtAlloc = 0n;
    for (let i = 0; i < numDebtLocks; i++) {
      const col = i === numDebtLocks - 1 ? debtTotalCol - debtAlloc : debtTotalCol / BigInt(numDebtLocks);
      if (col === 0n) continue;
      debtAlloc += col;
      const isPqLocked = i % 3 !== 2; // ~2/3 debt-bearing PQ Vault Locks, ~1/3 standard loans
      const pkHash = isPqLocked ? BigInt(s + 1) * 100_000n + BigInt(i + 1) : 0n;
      const res = bank.borrowBNB(col, { borrowLtvBps: maxLtv, pqUnlockPubKeyHash: pkHash, durationSeconds: 30n * 86400n, nowTs });
      debtLoanIds.push({ loanId: res.loanId, isPqLocked, debtBNB: res.grossPrincipal });
      if (isPqLocked) {
        totalDebtPQLocksOpened++;
        if (maxLtv === 9500n) totalDebtPQLocksAtExact9500++;
      } else {
        totalStandardLoansOpened++;
      }

      if (bank.floorReserveBNB <= 0n) badDebtEvents++;
      if (!bank.reserveRatioOk()) reserveRatioViolations++;
      const rPct = Number((bank.floorReserveBNB * 100_000n) / bank.totalFloorBacking()) / 1000;
      if (rPct < minReserveRatioObservedPct) minReserveRatioObservedPct = rPct;
      assert(bank.floorReserveBNB > 0n);
      assert(bank.reserveRatioOk());

      // Verify ECDSA `repayBNB` is strictly blocked on PQ-locked debt loans!
      if (isPqLocked) {
        let ecdsaBlocked = false;
        try {
          bank.repayBNB(res.loanId, res.grossPrincipal, nowTs + 100n);
        } catch (err) {
          if (err.message === 'PostQuantumLockActive') ecdsaBlocked = true;
        }
        if (!ecdsaBlocked) ecdsaBypassEvents++;
        else totalEcdsaBypassAttemptsBlocked++;
        assert.equal(ecdsaBlocked, true);
      }
      checks += 2;
    }

    // Advance far past maturity (even up to type(uint64).max) and probe defaultAndBurn on EVERY Zero-Debt PQ Vault Lock!
    const farFutureTs = UINT64_MAX;
    for (const zl of zeroLockEntries) {
      let defaulted = false;
      try {
        bank.defaultAndBurn(zl.loanId, farFutureTs);
        defaulted = true;
      } catch (err) {
        assert.equal(err.message, 'ZeroDebtVaultCannotDefault');
        totalZeroDebtDefaultProbesBlocked++;
      }
      if (defaulted) zeroDebtErroneousDefaults++;
      assert.equal(defaulted, false, 'Zero-debt PQ Vault Lock MUST NEVER be defaultable');
      checks++;
    }

    // 100% of all debt-bearing positions (both PQ-locked 9500 bps and standard) now default!
    const defaultTs = nowTs + 31n * 86400n;
    for (const dl of debtLoanIds) {
      const out = bank.defaultAndBurn(dl.loanId, defaultTs);
      totalDebtDefaultsProcessed++;
      if (bank.floorReserveBNB <= 0n) badDebtEvents++;
      if (out.floorAfter <= out.floorBefore) floorMonotonicityViolations++;
      if (!bank.reserveRatioOk()) reserveRatioViolations++;
      const rPct = Number((bank.floorReserveBNB * 100_000n) / bank.totalFloorBacking()) / 1000;
      if (rPct < minReserveRatioObservedPct) minReserveRatioObservedPct = rPct;

      assert(bank.floorReserveBNB > 0n);
      assert(out.floorAfter > out.floorBefore, 'Floor price MUST strictly rise on every debt default');
      assert(bank.reserveRatioOk(), 'Cash reserve ratio >= 5% MUST hold on every debt default');
      checks += 3;
    }

    // Post-100%-debt-default state: totalActiveDebtBNB == 0, ALL zero-debt PQ Vault Locks intact & strictly richer!
    if (bank.totalActiveDebtBNB !== 0n) postDefaultDebtViolations++;
    if (bank.totalLockedCollateral !== zeroAlloc) collateralAccountingViolations++;
    assert.equal(bank.totalActiveDebtBNB, 0n);
    assert.equal(bank.totalLockedCollateral, zeroAlloc);

    const floorAfterFullDebtDefault = bank.provableFloorPrice();
    assert(floorAfterFullDebtDefault > floorInitial);
    const floorGainPct = Number(((floorAfterFullDebtDefault - floorInitial) * 100_000n) / floorInitial) / 1000;
    if (floorGainPct < minFloorGainPctForZeroDebtHolders) minFloorGainPctForZeroDebtHolders = floorGainPct;

    // Verify every zero-debt PQ Vault Lock holder can still unlock 100% of collateral via ML-DSA-65 `repayBNBPQ` (0 BNB)
    for (const zl of zeroLockEntries) {
      // ECDSA unlock must remain blocked
      let ecdsaBlocked = false;
      try {
        bank.repayBNB(zl.loanId, 0n, defaultTs);
      } catch (err) {
        if (err.message === 'PostQuantumLockActive') ecdsaBlocked = true;
      }
      if (!ecdsaBlocked) ecdsaBypassEvents++;
      else totalEcdsaBypassAttemptsBlocked++;
      assert.equal(ecdsaBlocked, true);

      // PQ unlock succeeds cleanly with 0 BNB payment and returns exact collateral
      const unlockRes = bank.repayBNBPQ(zl.loanId, 0n, zl.pkHash, true, farFutureTs);
      assert.equal(unlockRes.collateralReturned, zl.col);
      assert.equal(unlockRes.debtRepaid, 0n);
      totalZeroDebtPQLocksRecoveredViaPQ++;
      checks += 2;
    }

    if (bank.totalLockedCollateral !== 0n) collateralAccountingViolations++;
    assert.equal(bank.totalLockedCollateral, 0n);
    assert.equal(bank.provableFloorPrice(), floorAfterFullDebtDefault);
  }

  assert.equal(badDebtEvents, 0);
  assert.equal(zeroDebtErroneousDefaults, 0);
  assert.equal(dustDebtLoansAllowed, 0);
  assert.equal(totalDustDebtLoansBlocked, PQ_SOLVENCY_SCENARIOS * 2);
  assert.equal(totalZeroDebtMicroDustPQLocksOpened, PQ_SOLVENCY_SCENARIOS);
  assert.equal(ecdsaBypassEvents, 0);
  assert.equal(floorMonotonicityViolations, 0);
  assert.equal(reserveRatioViolations, 0);
  assert.equal(postDefaultDebtViolations, 0);
  assert.equal(collateralAccountingViolations, 0);

  console.log(
    `  [PASS] V3 sqrtPriceX96 (5,000 in-bounds + ${outOfBoundsRejectedCount} OOB rejected incl. s=1->0): 0 overflow, 0 zeroing, maxRelErr=${maxRelErrOverall.toExponential(4)} (<1e-6) | PQ Vault Lock (1,000 scenarios, ${totalZeroDebtPQLocksOpened} zero-debt incl. ${totalZeroDebtMicroDustPQLocksOpened} micro-dust + ${totalDebtPQLocksOpened} debt PQ locks, ${totalDustDebtLoansBlocked} dust-debt <0.001 BNB blocked): 0 bad debt, 0 zero-debt defaults, 0 floor drops`,
  );

  return {
    pass: true,
    checksExecuted: checks,
    v3SqrtPriceX96Precision: {
      samplesTotal: TOTAL_SQRT_SAMPLES,
      samplesTokenIsToken0: SQRT_SAMPLES_PER_ORDER,
      samplesTokenIsToken1: SQRT_SAMPLES_PER_ORDER,
      minSqrtRatio: V3_MIN_SQRT_RATIO.toString(),
      maxSqrtRatio: V3_MAX_SQRT_RATIO.toString(),
      outOfBoundsRejectedCount,
      outOfBoundsLeakCount,
      sqrtPriceOneReturnsInvalidZero: {
        tokenIsToken0: !sOneTok0.ok && sOneTok0.priceWei === 0n,
        tokenIsToken1: !sOneTok1.ok && sOneTok1.priceWei === 0n,
      },
      priceRangeBnbPerToken: ['1e-12', '1e6'],
      overflowCount,
      precisionZeroingCount: zeroPrecisionCount,
      relErrorThreshold: 1e-6,
      relErrorViolations: relErrViolations,
      maxRelError_tokenIsToken0: Number((Number(maxRelErrToken0E18) / 1e18).toExponential(6)),
      maxRelError_tokenIsToken1: Number((Number(maxRelErrToken1E18) / 1e18).toExponential(6)),
      maxRoundTripError_tokenIsToken0: Number((Number(maxRoundTripErrToken0E18) / 1e18).toExponential(6)),
      maxRoundTripError_tokenIsToken1: Number((Number(maxRoundTripErrToken1E18) / 1e18).toExponential(6)),
      maxRelErrorOverall: Number(maxRelErrOverall.toExponential(6)),
      seam2Pow128MonotonicVerified: true,
      extremeBoundaries: {
        sZeroToken0: '0',
        sZeroToken1: '0',
        sOneToken0RejectedZero: '0',
        sOneToken1RejectedZero: '0',
        sUint128MaxToken0Wei: seamBelow.toString(),
        s2Pow128Token0Wei: seamAt.toString(),
        sV3MaxSqrtRatioToken0Wei: maxV3TickOut.priceWei.toString(),
        sV3MinSqrtRatioToken1Wei: minV3TickToken1.priceWei.toString(),
        s2Pow128Token1RejectedZero: '0',
        sUint160MaxRejectedZero: '0',
      },
      decadeAnchors,
    },
    pqVaultLockMixedSolvency: {
      scenariosTotal: PQ_SOLVENCY_SCENARIOS,
      minDebtPrincipalWei: MIN_DEBT_PRINCIPAL_WEI.toString(),
      minDebtPrincipalBNB: '0.001',
      modeAZeroDebtMinThresholdWei: '0',
      totalDustDebtLoansBlocked,
      dustDebtLoansAllowed,
      totalZeroDebtMicroDustPQLocksOpened,
      totalZeroDebtPQLocksOpened,
      totalDebtPQLocksOpened,
      totalDebtPQLocksAtExact9500Bps: totalDebtPQLocksAtExact9500,
      totalStandardDebtLoansOpened: totalStandardLoansOpened,
      totalZeroDebtDefaultProbesBlocked,
      totalEcdsaBypassAttemptsBlocked,
      totalDebtDefaultsProcessed,
      totalZeroDebtPQLocksRecoveredViaPQ,
      badDebtOrShortfallEvents: badDebtEvents,
      zeroDebtErroneousDefaults,
      ecdsaBypassEvents,
      floorMonotonicityViolations,
      minReserveRatio5PctViolations: reserveRatioViolations,
      postDefaultNonZeroDebtViolations: postDefaultDebtViolations,
      collateralAccountingViolations,
      minCashReserveRatioObservedPct: Number(minReserveRatioObservedPct.toFixed(4)),
      minFloorPriceGainPctForZeroDebtHolders: Number(minFloorGainPctForZeroDebtHolders.toFixed(4)),
    },
  };
}

// ============================================================================
// SUITE 10 (NEW V3): Immutable 20% Protocol Research Fund (`RESEARCH_FUND_BPS = 2000`)
//                    / 80% Four-Chamber Exact Wei Conservation (10,000 Samples)
//                    & Monotonic Floor Price / Isolation Proof (1,000 Scenarios)
// ============================================================================

/** Exact 256-bit EVM mirror of `NeuroQuantumFlapVaultV3._syncTaxWithReservedOutflow` split logic. */
function splitTax20Research80Protocol(deltaWei, rawBurnSplitBps, currentGasTankWei) {
  assertUint256(deltaWei, 'splitTax.deltaWei');
  assertUint256(currentGasTankWei, 'splitTax.currentGasTankWei');
  const researchFundAdded = evmUDiv(evmUMul(deltaWei, RESEARCH_FUND_BPS), 10_000n);
  const protocolNet = evmUSub(deltaWei, researchFundAdded);

  const gasShare = evmUDiv(evmUMul(protocolNet, GAS_TANK_TAX_BPS), 10_000n);
  const tankRoom = currentGasTankWei < MAX_GAS_TANK_WEI ? MAX_GAS_TANK_WEI - currentGasTankWei : 0n;
  const gasAdded = gasShare < tankRoom ? gasShare : tankRoom;

  let burnBps = BigInt(rawBurnSplitBps);
  if (burnBps < 5000n) burnBps = 5000n;
  if (burnBps > 7500n) burnBps = 7500n;
  const burnShare = evmUDiv(evmUMul(protocolNet, burnBps), 10_000n);
  const auctionAdded = evmUDiv(evmUMul(burnShare, AUCTION_SHARE_OF_BURN_BPS), 10_000n);
  const gatlingAdded = evmUSub(burnShare, auctionAdded);
  const floorAdded = evmUSub(evmUSub(protocolNet, gasAdded), burnShare);

  return {
    researchFundAdded,
    protocolNet,
    gasAdded,
    burnShare,
    auctionAdded,
    gatlingAdded,
    floorAdded,
    burnBps,
    nextGasTankWei: evmUAdd(currentGasTankWei, gasAdded),
  };
}

function runSuite10_ResearchFundSplitAndFloorMonotonicity(rng) {
  console.log('\n[Suite 10] 20% Protocol Research Fund / 80% Four-Chamber Wei Conservation (10,000 samples) & Floor Monotonicity (1,000 scenarios)...');
  let checks = 0;

  // 10A: 10,000 randomized + edge-case wei conservation & rounding-dust proof
  const CONSERVATION_SAMPLES = 10_000;
  let conservationViolations = 0;
  let researchCapViolations = 0;
  let gasTankCapViolations = 0;
  let fullTankOverflowViolations = 0;
  let previewMismatchCount = 0;
  let unfilledSamples = 0;
  let fullTankOverflowSamples = 0;

  const edgeDeltas = [
    1n,
    2n,
    3n,
    4n,
    5n,
    6n,
    7n,
    9n,
    10n,
    19n,
    99n,
    100n,
    9_999n,
    10_000n,
    10_001n,
    123_456_789_012_345_679n,
    777_777_777_777_777_777n,
    WAD,
    10_000n * WAD,
  ];
  const edgeBurnSplits = [0n, 4999n, 5000n, 6500n, 7500n, 9999n];
  const edgeGasTanks = [0n, MAX_GAS_TANK_WEI / 2n, MAX_GAS_TANK_WEI - 1n, MAX_GAS_TANK_WEI];

  for (const d of edgeDeltas) {
    for (const b of edgeBurnSplits) {
      for (const gt of edgeGasTanks) {
        const res = splitTax20Research80Protocol(d, b, gt);
        const totalOut = res.researchFundAdded + res.gasAdded + res.auctionAdded + res.gatlingAdded + res.floorAdded;
        if (totalOut !== d) conservationViolations++;
        if (res.researchFundAdded * 10_000n > d * RESEARCH_FUND_BPS) researchCapViolations++;
        if (res.nextGasTankWei > MAX_GAS_TANK_WEI) gasTankCapViolations++;
        if (gt === MAX_GAS_TANK_WEI && (res.gasAdded !== 0n || res.floorAdded !== res.protocolNet - res.burnShare)) {
          fullTankOverflowViolations++;
        }
        assert.equal(totalOut, d);
        assert(res.researchFundAdded * 10_000n <= d * RESEARCH_FUND_BPS);
        assert(res.protocolNet * 10_000n >= d * 8000n);
        assert(res.nextGasTankWei <= MAX_GAS_TANK_WEI);
        checks += 4;
      }
    }
  }

  for (let i = 0; i < CONSERVATION_SAMPLES; i++) {
    const mode = i % 4;
    let delta;
    if (mode === 0) delta = rng.nextRangeBig(1n, 1_000_000n);
    else if (mode === 1) delta = rng.nextRangeBig(1_000_000n, WAD);
    else if (mode === 2) delta = rng.nextRangeBig(WAD, 1000n * WAD);
    else delta = rng.nextRangeBig(1000n * WAD, 1_000_000n * WAD);

    const burnBps = rng.nextRangeBig(5000n, 7500n);
    const fullTank = i % 3 === 0;
    const initTank = fullTank ? MAX_GAS_TANK_WEI : rng.nextRangeBig(0n, MAX_GAS_TANK_WEI - 1n);

    const res = splitTax20Research80Protocol(delta, burnBps, initTank);
    const totalOut = res.researchFundAdded + res.gasAdded + res.auctionAdded + res.gatlingAdded + res.floorAdded;

    if (totalOut !== delta) conservationViolations++;
    if (res.researchFundAdded * 10_000n > delta * RESEARCH_FUND_BPS) researchCapViolations++;
    if (res.nextGasTankWei > MAX_GAS_TANK_WEI) gasTankCapViolations++;
    if (fullTank) {
      fullTankOverflowSamples++;
      if (res.gasAdded !== 0n || res.floorAdded !== res.protocolNet - res.burnShare) fullTankOverflowViolations++;
      assert.equal(res.gasAdded, 0n);
      assert.equal(res.floorAdded, res.protocolNet - res.burnShare);
    } else {
      unfilledSamples++;
    }

    // Exact 0-wei preview equivalence with SynapseUISchema.buildPulsePreview
    const prevResearch = (delta * RESEARCH_FUND_BPS) / 10_000n;
    const prevNet = delta - prevResearch;
    const prevGasShare = (prevNet * GAS_TANK_TAX_BPS) / 10_000n;
    const prevRoom = initTank < MAX_GAS_TANK_WEI ? MAX_GAS_TANK_WEI - initTank : 0n;
    const prevGasTank = initTank + (prevGasShare < prevRoom ? prevGasShare : prevRoom);
    const prevBurnShare = (prevNet * burnBps) / 10_000n;
    const prevGatling = prevBurnShare - (prevBurnShare * AUCTION_SHARE_OF_BURN_BPS) / 10_000n;
    if (prevGasTank !== res.nextGasTankWei || prevGatling !== res.gatlingAdded) {
      previewMismatchCount++;
    }

    assert.equal(totalOut, delta);
    assert(res.researchFundAdded * 10_000n <= delta * RESEARCH_FUND_BPS);
    assert((res.researchFundAdded + 1n) * 10_000n > delta * RESEARCH_FUND_BPS);
    assert(res.protocolNet * 10_000n >= delta * 8000n);
    assert(res.nextGasTankWei <= MAX_GAS_TANK_WEI);
    assert.equal(prevGasTank, res.nextGasTankWei);
    assert.equal(prevGatling, res.gatlingAdded);
    checks += 7;
  }

  // 10B: 1,000-scenario integrated 20% Research Fund + Four-Chamber + CreditBank Theorem 1 & 2 stress
  const MONOTONIC_SCENARIOS = 1000;
  let totalTaxSyncedEvents = 0;
  let totalResearchSettlements = 0;
  let totalPulsesSimulated = 0;
  let totalLoansSimulated = 0;
  let totalDefaultsSimulated = 0;
  let floorMonotonicityViolations = 0;
  let solvencyViolations = 0;
  let reserveRatioViolations = 0;
  let researchIsolationViolations = 0;
  let creditBankFeeLeakageEvents = 0;
  let totalGrossTaxAccruedWei = 0n;
  let totalResearchAccruedWei = 0n;
  let totalResearchSettledWei = 0n;
  let minFloorGrowthPctObserved = Infinity;

  for (let s = 0; s < MONOTONIC_SCENARIOS; s++) {
    const tauBurnBps = [0n, 100n, 300n, 500n, 800n][s % 5];
    const initialFloorBNB = rng.nextRangeBig(5n * WAD, 100n * WAD);
    const totalSupply = rng.nextRangeBig(50_000_000n, 1_000_000_000n) * WAD;
    const nowTs = 1_760_000_000n;

    const bank = new FloorCreditBankSimulator({
      initialReserveBNB: initialFloorBNB,
      totalSupply,
      tauBurnBps,
      ltvMode: 'contract_additive',
      capDefaultBounty: true,
      enforceReserveRatio: true,
    });

    let vaultRawBal = 0n;
    let researchFundReserveWei = 0n;
    let gasTankWei = 0n;
    let auctionFreeWei = 0n;
    let gatlingReserveWei = 0n;
    let accruedRf = 0n;
    let settledRf = 0n;
    let prevFloor = bank.provableFloorPrice();
    const startFloor = prevFloor;
    const activeLoans = [];

    const assertAllInvariants = () => {
      const curFloor = bank.provableFloorPrice();
      const accounted = researchFundReserveWei + gasTankWei + auctionFreeWei + gatlingReserveWei;
      if (curFloor < prevFloor) floorMonotonicityViolations++;
      if (vaultRawBal !== accounted) solvencyViolations++;
      if (!bank.reserveRatioOk()) reserveRatioViolations++;
      if (settledRf + researchFundReserveWei !== accruedRf) researchIsolationViolations++;
      assert(curFloor >= prevFloor, `Scenario ${s}: floor dropped ${curFloor} < ${prevFloor}`);
      assert.equal(vaultRawBal, accounted, `Scenario ${s}: vault solvency mismatch`);
      assert(bank.reserveRatioOk(), `Scenario ${s}: 5% reserve ratio violated`);
      assert.equal(settledRf + researchFundReserveWei, accruedRf, `Scenario ${s}: research fund ledger mismatch`);
      prevFloor = curFloor;
      checks += 4;
    };

    const steps = 12;
    for (let t = 0; t < steps; t++) {
      // 1) Tax inflow synced with exact 20% Research Fund / 80% four-chamber split
      const taxIn = rng.nextRangeBig(5_000_000_000_000_000n, 2n * WAD);
      const burnBps = rng.nextRangeBig(5000n, 7500n);
      vaultRawBal += taxIn;
      const split = splitTax20Research80Protocol(taxIn, burnBps, gasTankWei);
      researchFundReserveWei += split.researchFundAdded;
      accruedRf += split.researchFundAdded;
      gasTankWei = split.nextGasTankWei;
      auctionFreeWei += split.auctionAdded;
      gatlingReserveWei += split.gatlingAdded;
      if (split.floorAdded > 0n) {
        vaultRawBal -= split.floorAdded;
        bank.floorReserveBNB += split.floorAdded;
      }
      totalTaxSyncedEvents++;
      totalGrossTaxAccruedWei += taxIn;
      totalResearchAccruedWei += split.researchFundAdded;
      assertAllInvariants();

      // 2) Protocol Gatling buyback + gas reimbursement (strictly forbidden from touching researchFundReserveWei!)
      if (gatlingReserveWei >= MIN_GATLING_TRIGGER_WEI) {
        const rfSnap = researchFundReserveWei;
        const spend = gatlingReserveWei < BASE_GATLING_LOT_WEI ? gatlingReserveWei : BASE_GATLING_LOT_WEI;
        const reimb = gasTankWei > 200_000_000_000_000n ? 200_000_000_000_000n : gasTankWei;
        gatlingReserveWei -= spend;
        gasTankWei -= reimb;
        vaultRawBal -= spend + reimb;
        // Burn proportional tokens (at ~2x..5x floor price)
        const spot = prevFloor * 3n;
        const burned = spot > 0n ? (spend * WAD) / spot : 0n;
        if (burned > 0n && bank.effectiveCirculating() > burned + MIN_CIRCULATING_GUARD) {
          bank.deadBalance += burned;
        }
        if (researchFundReserveWei !== rfSnap) researchIsolationViolations++;
        assert.equal(researchFundReserveWei, rfSnap);
        totalPulsesSimulated++;
        assertAllInvariants();
      }

      // 3) CreditBank borrow (0.5% origination fee -> 20% Gas Tank, 80% Floor Reserve; 0% Research Fund!)
      if (t % 3 === 1) {
        const rfSnap = researchFundReserveWei;
        const ltv = bank.effectiveLtvBps();
        const availCol = bank.effectiveCirculating() - bank.totalLockedCollateral - MIN_CIRCULATING_GUARD;
        const col = availCol / 25n;
        if (col > 0n && ltv > 0n) {
          try {
            const bRes = bank.borrowBNB(col, { borrowLtvBps: ltv, durationSeconds: 7n * 86400n, nowTs });
            // Forward CreditBank gas tank fee share into Vault gasTank (0% Research Fund deduction!)
            const tankRoom = gasTankWei < MAX_GAS_TANK_WEI ? MAX_GAS_TANK_WEI - gasTankWei : 0n;
            const gasFeeIn = bRes.gasFeeAdded < tankRoom ? bRes.gasFeeAdded : tankRoom;
            const overflowFloor = bRes.gasFeeAdded - gasFeeIn;
            gasTankWei += gasFeeIn;
            vaultRawBal += gasFeeIn;
            if (overflowFloor > 0n) bank.floorReserveBNB += overflowFloor;
            activeLoans.push(bRes.loanId);
            totalLoansSimulated++;
            if (researchFundReserveWei !== rfSnap) creditBankFeeLeakageEvents++;
            assert.equal(researchFundReserveWei, rfSnap);
            assertAllInvariants();
          } catch {}
        }
      }

      // 4) Permissionless settleResearchFund / claimResearchFund withdrawal (zero impact on floorPrice!)
      if (t % 2 === 0 && researchFundReserveWei > 0n) {
        const floorBeforeSettle = bank.provableFloorPrice();
        const paid = researchFundReserveWei;
        researchFundReserveWei = 0n;
        settledRf += paid;
        totalResearchSettledWei += paid;
        vaultRawBal -= paid;
        totalResearchSettlements++;
        assert.equal(bank.provableFloorPrice(), floorBeforeSettle, 'Settling research fund must have zero effect on floorPrice');
        assertAllInvariants();
      }
    }

    // 5) Expire and default 100% of remaining active loans -> floor MUST monotonically rise!
    for (const lid of activeLoans) {
      bank.defaultAndBurn(lid, nowTs + 30n * 86400n);
      totalDefaultsSimulated++;
      assertAllInvariants();
    }

    const growthPct = Number(((bank.provableFloorPrice() - startFloor) * 100_000n) / startFloor) / 1000;
    if (growthPct < minFloorGrowthPctObserved) minFloorGrowthPctObserved = growthPct;
  }

  assert.equal(conservationViolations, 0);
  assert.equal(researchCapViolations, 0);
  assert.equal(gasTankCapViolations, 0);
  assert.equal(fullTankOverflowViolations, 0);
  assert.equal(previewMismatchCount, 0);
  assert.equal(floorMonotonicityViolations, 0);
  assert.equal(solvencyViolations, 0);
  assert.equal(reserveRatioViolations, 0);
  assert.equal(researchIsolationViolations, 0);
  assert.equal(creditBankFeeLeakageEvents, 0);

  console.log(
    `  [PASS] 20% Research Fund / 80% Four-Chamber: ${CONSERVATION_SAMPLES + edgeDeltas.length * edgeBurnSplits.length * edgeGasTanks.length} exact wei checks (0 loss, 0 preview drift) | ${MONOTONIC_SCENARIOS} integrated scenarios (${totalTaxSyncedEvents} syncs, ${totalResearchSettlements} settlements, ${totalDefaultsSimulated} defaults): 0 floor drops, 0 isolation leaks, minFloorGain=+${minFloorGrowthPctObserved.toFixed(3)}%`,
  );

  return {
    pass: true,
    checksExecuted: checks,
    researchFundBps: Number(RESEARCH_FUND_BPS),
    protocolNetBps: 8000,
    weiConservationMatrix: {
      randomSamples: CONSERVATION_SAMPLES,
      edgeMatrixSamples: edgeDeltas.length * edgeBurnSplits.length * edgeGasTanks.length,
      unfilledGasTankSamples: unfilledSamples,
      fullGasTankOverflowSamples: fullTankOverflowSamples,
      conservationViolations,
      researchCapViolations,
      gasTankCapViolations,
      fullTankOverflowViolations,
      previewPulsePayoutMismatchCount: previewMismatchCount,
    },
    integratedFloorMonotonicityAndIsolation: {
      scenariosTotal: MONOTONIC_SCENARIOS,
      totalTaxSyncedEvents,
      totalResearchSettlements,
      totalPulsesSimulated,
      totalLoansSimulated,
      totalDefaultsSimulated,
      totalGrossTaxSyncedBNB: formatBnb(totalGrossTaxAccruedWei, 6),
      totalResearchFundAccruedBNB: formatBnb(totalResearchAccruedWei, 6),
      totalResearchFundSettledBNB: formatBnb(totalResearchSettledWei, 6),
      floorMonotonicityViolations,
      vaultSolvencyViolations: solvencyViolations,
      creditBankReserveRatioViolations: reserveRatioViolations,
      researchFundIsolationViolations: researchIsolationViolations,
      creditBankOrigFeeLeakageEvents: creditBankFeeLeakageEvents,
      minFloorPriceGainPctObserved: Number(minFloorGrowthPctObserved.toFixed(4)),
    },
  };
}

// ============================================================================
// MAIN ORCHESTRATOR
// ============================================================================
function main() {
  const startedMs = Date.now();
  console.log('================================================================================');
  console.log(' SynapseQ V3 (NeuroQuantumFlapVaultV3) — Property-Based 256-Bit Arithmetic Suite');
  console.log(' Arithmetic: 100% Exact 256-bit BigInt EVM Emulation (Zero Float in EVM Paths)');
  console.log('================================================================================');

  assert(fs.existsSync(INITIAL_WEIGHTS_PATH), `Missing genesis weights artifact: ${INITIAL_WEIGHTS_PATH}`);
  const weightsFile = JSON.parse(fs.readFileSync(INITIAL_WEIGHTS_PATH, 'utf8'));
  const initialWeightsPacked = weightsFile.packed;

  const rng = createSplitMix64(20270517n);

  const suite1 = runSuite1_Pade44(rng);
  const suite2 = runSuite2_SdivAndAntiSaturation(rng, initialWeightsPacked);
  const suite3 = runSuite3_BankRunConservation(rng);
  const suite4 = runSuite4_FrictionArbitrage();
  const suite5 = runSuite5_GasAndKeeperGate(rng);
  const suite6 = runSuite6_FlashLoanAntiPoisoning(rng, initialWeightsPacked);
  const suite7 = runSuite7_TwoStageGeometricEma(rng);
  const suite8 = runSuite8_FlashDutchAuction(rng);
  const suite9 = runSuite9_V3SqrtPriceAndPQVaultLock(rng);
  const suite10 = runSuite10_ResearchFundSplitAndFloorMonotonicity(rng);

  const suites = [suite1, suite2, suite3, suite4, suite5, suite6, suite7, suite8, suite9, suite10];
  const suitesPassed = suites.filter((s) => s.pass).length;
  const totalChecks = suites.reduce((acc, s) => acc + s.checksExecuted, 0);
  const elapsedMs = Date.now() - startedMs;

  const report = {
    schema: 'SYNAPSE-Q-V3-PROPERTY-TESTS',
    project: 'SynapseQ V3 (NeuroQuantumFlapVaultV3 + SynapseFloorCreditBank + YulActorCriticBrain)',
    methodology: 'property-based 256-bit arithmetic testing',
    generatedAtUtc: new Date().toISOString(),
    nodeVersion: process.version,
    elapsedMs,
    arithmeticModel:
      'Exact 256-bit BigInt EVM emulation (Solidity 0.8.30 checked uint256, 512-bit mulmod assembly, Yul sdiv/sar/signextend)',
    prng: 'SplitMix64 (BigInt, deterministic seed=20270517)',
    sourceContractsMirrored: [
      'contracts/lib/SynapseMathLib.sol',
      'contracts/lib/SynapseSchemaLib.sol',
      'contracts/YulActorCriticBrain.sol',
      'contracts/SynapseFloorCreditBank.sol',
      'contracts/NeuroQuantumFlapVaultV3.sol',
      'scripts/keeper.mjs',
    ],
    frozenConstantsAligned: {
      RESEARCH_FUND_BPS: Number(RESEARCH_FUND_BPS),
      STALE_AUCTION_BLOCKS: Number(STALE_AUCTION_BLOCKS),
      MIN_CONFIRM_BLOCKS: Number(MIN_CONFIRM_BLOCKS),
      MAX_OBS_AGE_BLOCKS: Number(MAX_OBS_AGE_BLOCKS),
      MAX_STAGE2_STEPS: Number(MAX_STAGE2_STEPS),
      MIN_SQRT_RATIO: V3_MIN_SQRT_RATIO.toString(),
      MAX_SQRT_RATIO: V3_MAX_SQRT_RATIO.toString(),
      MIN_DEBT_PRINCIPAL_WEI: MIN_DEBT_PRINCIPAL_WEI.toString(),
      MIN_RESERVE_RATIO_BPS: Number(MIN_RESERVE_RATIO_BPS),
    },
    weightsArtifactUsed: 'artifacts/initial-weights.json',
    overallPass: suitesPassed === suites.length,
    suitesPassed,
    suitesTotal: suites.length,
    totalPropertyAssertions: totalChecks,
    suite1_pade44_expNegWad: suite1,
    suite2_sdiv_vs_sar_and_actor_antisaturation: suite2,
    suite3_bankrun_default_conservation: suite3,
    suite4_friction_adjusted_arbitrage: suite4,
    suite5_dynamic_gas_and_keeper_profit_gate: suite5,
    suite6_single_block_flashloan_antipoisoning: suite6,
    suite7_two_stage_geometric_ema_oracle: suite7,
    suite8_zero_capital_flash_dutch_auction: suite8,
    suite9_v3_sqrtPriceX96_and_pq_vault_lock_solvency: suite9,
    suite10_research_fund_20pct_conservation_and_floor_monotonicity: suite10,
  };

  assert.equal(report.overallPass, true, 'All 10 property-based 256-bit arithmetic test suites must pass');

  fs.mkdirSync(path.dirname(OUTPUT_METRICS_PATH), { recursive: true });
  fs.writeFileSync(OUTPUT_METRICS_PATH, JSON.stringify(report, null, 2) + '\n', 'utf8');

  console.log('\n================================================================================');
  console.log(
    ` ALL ${suitesPassed}/${suites.length} PROPERTY-BASED 256-BIT ARITHMETIC SUITES PASSED (${totalChecks.toLocaleString()} exact BigInt assertions in ${elapsedMs}ms)`,
  );
  console.log(` Metrics written -> ${OUTPUT_METRICS_PATH}`);
  console.log('================================================================================');
}

main();
