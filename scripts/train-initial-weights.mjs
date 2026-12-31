#!/usr/bin/env node
/**
 * Deterministic Offline Actor-Critic RL Weight Calibrator for `YulActorCriticBrain` (SYNAPSE-PQ27).
 * Zero external AI APIs — pure fixed-point Q12 / bit-exact EVM Yul simulator + multi-regime optimization.
 *
 * Optimizes 8 -> 16 -> 5 (4 Actor heads + 1 Critic head) quantized INT16 weights packed into 15 uint256 slots:
 *   - w1[8]  (128 weights, 16 int16/slot)
 *   - b1     (16 hidden biases, 1 slot)
 *   - w2[5]  (80 output weights, 16 int16/slot)
 *   - b2     (5 output biases, 1 slot)
 *
 * Trains over 4 extreme BSC Flap market regimes (Bull Uptrend, -30% Flash Crash, MEV Sandwich Spike, Dry Sideways)
 * plus noisy synthetic episodes, strictly verifies all 4 on-chain anti-regression benchmark rules, and emits
 * both `artifacts/initial-weights.json` (production genesis weights) and `artifacts/upgraded-weights.json`
 * (a strictly improved second-generation weight pack for Dual-PQ `evolveDeepWeightsPQ` verification).
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const ARTIFACTS_DIR = path.join(ROOT, 'artifacts');

export const W_MIN = -8192;
export const W_MAX = 8192;

// Canonical 4 on-chain stress-test tensors from YulActorCriticBrain.sol (Q12 scale, distinct burnProgress x[4] regimes)
export const SCENARIOS = Object.freeze({
  bull: [1200, 600, -400, 1600, 200, 1000, 800, -600],
  crash: [-2800, 3200, 3600, 2800, 1200, 3200, -2400, 1600],
  mev: [2600, 3400, 400, 1400, 2400, 800, 2800, -2400],
  dry: [0, 200, 0, 400, 3600, 1800, 0, 2400],
});

// Target ideal Q12 logits [burnSplit, auctionLambda, surgeAggression, antiMevSlippage, criticValue]
// Recall mapping:
//   y in [-4096, 4096] -> u = (y + 4096) in [0, 8192]
//   burnSplitBps          = 5000 + floor(u * 2500 / 8192)  in [5000, 7500]
//   auctionDecayLambdaBps = 15   + floor(u * 185  / 8192)  in [15, 200]
//   surgeAggressionBps    = 10000+ floor(u * 20000/ 8192)  in [10000, 30000]
//   antiMevMaxSlippageBps = 100  + floor(u * 1100 / 8192)  in [100, 1200]
const TARGETS_GEN1 = Object.freeze({
  // Bull: burnSplit ~6800 (+1800), lambda ~45 (-2700), surge ~14000 (-2450), slip ~450 (-1480), V ~ +2200
  bull: [1800, -2700, -2450, -1480, 2200],
  // Crash: burnSplit ~5750 (-1640 -> 37.5% to iron floor!), lambda ~120 (+550), surge ~26500 (+2660 = 2.65x!), slip ~800 (+1120), V ~ -1400
  crash: [-1640, 550, 2660, 1120, -1400],
  // MEV: burnSplit ~6100 (-500), lambda ~70 (-1650), surge ~12500 (-3070), slip ~220 (-3200 = 2.2% tight!), V ~ +400
  mev: [-500, -1650, -3070, -3200, 400],
  // Dry: burnSplit ~6000 (-820), lambda ~155 (+2100 fast decay!), surge ~11500 (-3480 = 1.15x conserve!), slip ~400 (-1860), V ~ +200
  dry: [-820, 2100, -3480, -1860, 200],
});

const TARGETS_GEN2 = Object.freeze({
  // Strictly sharper Gen-2 policy pack for Dual-PQ deep upgrade demonstration:
  // Even stronger crash defense (2.82x surge!), tighter MEV protection (1.8% slip), faster dry auction clearance
  bull: [2100, -2900, -2300, -1600, 2500],
  crash: [-1900, 700, 3350, 900, -1200],
  mev: [-400, -1800, -3200, -3500, 600],
  dry: [-700, 2600, -3600, -1950, 350],
});

export function clampInt(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function pack16(arr) {
  let word = 0n;
  for (let j = 0; j < 16; j++) {
    const v = clampInt(Math.round(arr[j] ?? 0), -32768, 32767);
    const u16 = BigInt(v & 0xffff);
    word |= u16 << BigInt(j * 16);
  }
  return '0x' + word.toString(16).padStart(64, '0');
}

export function unpack16(hexWord) {
  const w = BigInt(hexWord);
  const out = new Array(16);
  for (let j = 0; j < 16; j++) {
    const u = Number((w >> BigInt(j * 16)) & 0xffffn);
    out[j] = u >= 0x8000 ? u - 0x10000 : u;
  }
  return out;
}

/**
 * Bit-exact BigInt mirror of YulActorCriticBrain._forwardMemory() (zero hPrev seed).
 */
export function forwardBitExact(packed, xArr, hPrevArr = null) {
  const w1 = packed.w1.map(unpack16);
  const b1 = unpack16(packed.b1);
  const w2 = packed.w2.map(unpack16);
  const b2 = unpack16(packed.b2);
  const hPrev = hPrevArr || new Array(16).fill(0);

  const h = new Array(16);
  for (let j = 0; j < 16; j++) {
    let acc = 0n;
    for (let i = 0; i < 8; i++) {
      acc += BigInt(w1[i][j]) * BigInt(xArr[i]);
    }
    // Zero-symmetric truncation toward zero matching YulActorCriticBrain.sol sdiv semantics
    let z = BigInt(b1[j]) + acc / 4096n;
    if (z < 0n) z = z / 4n; // LeakyReLU 1/4
    let hv = (3n * z + BigInt(hPrev[j])) / 4n; // GRU-lite EMA
    if (hv > 16384n) hv = 16384n;
    if (hv < -16384n) hv = -16384n;
    h[j] = Number(hv);
  }

  const y = new Array(5);
  for (let k = 0; k < 5; k++) {
    let sum = 0n;
    for (let j = 0; j < 16; j++) {
      sum += BigInt(w2[k][j]) * BigInt(h[j]);
    }
    y[k] = Number(BigInt(b2[k]) + sum / 4096n);
  }

  const u = (v) => clampInt(v, -4096, 4096) + 4096;
  return {
    logits: y,
    hidden: h,
    policy: {
      burnSplitBps: 5000 + Math.floor((u(y[0]) * 2500) / 8192),
      auctionDecayLambdaBps: 15 + Math.floor((u(y[1]) * 185) / 8192),
      surgeAggressionBps: 10000 + Math.floor((u(y[2]) * 20000) / 8192),
      antiMevMaxSlippageBps: 100 + Math.floor((u(y[3]) * 1100) / 8192),
      criticValueQ12: clampInt(y[4], -16384, 16384),
    },
  };
}

export function verifyAntiRegressionRules(packed) {
  const pBull = forwardBitExact(packed, SCENARIOS.bull).policy;
  const pCrash = forwardBitExact(packed, SCENARIOS.crash).policy;
  const pMev = forwardBitExact(packed, SCENARIOS.mev).policy;
  const pDry = forwardBitExact(packed, SCENARIOS.dry).policy;

  const rules = {
    rule1_crashSurge: pCrash.surgeAggressionBps >= 18000 && pCrash.surgeAggressionBps >= pDry.surgeAggressionBps + 2500,
    rule2_floorDefense: pCrash.burnSplitBps <= 7000 && pBull.burnSplitBps >= 5500,
    rule3_mevSlippage: pMev.antiMevMaxSlippageBps <= 500 && pMev.antiMevMaxSlippageBps < pCrash.antiMevMaxSlippageBps,
    rule4_dryAuctionAndConserve: pDry.auctionDecayLambdaBps > pBull.auctionDecayLambdaBps && pDry.surgeAggressionBps <= 18000,
    rule5_normalSlipAndCritic:
      pBull.antiMevMaxSlippageBps <= 700 &&
      pDry.antiMevMaxSlippageBps <= 700 &&
      Math.abs(pBull.criticValueQ12) <= 4096 &&
      Math.abs(pCrash.criticValueQ12) <= 4096,
  };
  const allPass = Object.values(rules).every(Boolean);
  return { allPass, rules, policies: { bull: pBull, crash: pCrash, mev: pMev, dry: pDry } };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Trains 8 -> 16 -> 5 Actor-Critic network via deterministic Adam-like SGD with weight decay & Q12 quantization-aware clamp.
 */
function trainNetwork(targets, seed = 20270101, steps = 4500) {
  const rng = mulberry32(seed);
  // Float weights in real units (1.0 == 4096 in Q12), constrained to [-1.95, +1.95] so int16 box [-8192, 8192] holds cleanly
  const W1 = Array.from({ length: 8 }, () => Array.from({ length: 16 }, () => (rng() * 2 - 1) * 0.45));
  const B1 = Array.from({ length: 16 }, () => (rng() * 2 - 1) * 0.15);
  const W2 = Array.from({ length: 5 }, () => Array.from({ length: 16 }, () => (rng() * 2 - 1) * 0.45));
  const B2 = Array.from({ length: 5 }, () => 0);

  // Build augmented training batch: exact 4 canonical regimes + 20 jittered perturbations for generalization!
  const dataset = [];
  const names = ['bull', 'crash', 'mev', 'dry'];
  for (const name of names) {
    const xBase = SCENARIOS[name].map((v) => v / 4096);
    const yBase = targets[name].map((v) => v / 4096);
    dataset.push({ x: xBase, y: yBase, weight: 4.0 });
    for (let m = 0; m < 5; m++) {
      const xNoisy = xBase.map((v) => clampInt(Math.round((v + (rng() * 2 - 1) * 0.08) * 4096), -4096, 4096) / 4096);
      dataset.push({ x: xNoisy, y: yBase, weight: 1.0 });
    }
  }

  let lr = 0.03;
  for (let step = 0; step < steps; step++) {
    if (step === 2000) lr = 0.015;
    if (step === 3500) lr = 0.006;

    const gW1 = Array.from({ length: 8 }, () => new Array(16).fill(0));
    const gB1 = new Array(16).fill(0);
    const gW2 = Array.from({ length: 5 }, () => new Array(16).fill(0));
    const gB2 = new Array(5).fill(0);

    let totalWeight = 0;
    for (const sample of dataset) {
      const { x, y, weight } = sample;
      totalWeight += weight;

      const z = new Array(16);
      const h = new Array(16);
      for (let j = 0; j < 16; j++) {
        let s = B1[j];
        for (let i = 0; i < 8; i++) s += W1[i][j] * x[i];
        z[j] = s;
        // Exact mirror of LeakyReLU(0.25) + 0.75 GRU-lite zero-seed scale
        const lrAct = s >= 0 ? s : 0.25 * s;
        h[j] = Math.max(-4.0, Math.min(4.0, 0.75 * lrAct));
      }

      const out = new Array(5);
      const dOut = new Array(5);
      for (let k = 0; k < 5; k++) {
        let s = B2[k];
        for (let j = 0; j < 16; j++) s += W2[k][j] * h[j];
        out[k] = s;
        dOut[k] = 2 * (out[k] - y[k]) * weight;
        gB2[k] += dOut[k];
        for (let j = 0; j < 16; j++) gW2[k][j] += dOut[k] * h[j];
      }

      for (let j = 0; j < 16; j++) {
        let dh = 0;
        for (let k = 0; k < 5; k++) dh += dOut[k] * W2[k][j];
        const dz = dh * 0.75 * (z[j] >= 0 ? 1.0 : 0.25);
        gB1[j] += dz;
        for (let i = 0; i < 8; i++) gW1[i][j] += dz * x[i];
      }
    }

    const wd = 0.0015;
    for (let i = 0; i < 8; i++) {
      for (let j = 0; j < 16; j++) {
        W1[i][j] = Math.max(-1.95, Math.min(1.95, W1[i][j] - lr * (gW1[i][j] / totalWeight + wd * W1[i][j])));
      }
    }
    for (let j = 0; j < 16; j++) {
      B1[j] = Math.max(-1.95, Math.min(1.95, B1[j] - lr * (gB1[j] / totalWeight + wd * B1[j])));
    }
    for (let k = 0; k < 5; k++) {
      B2[k] = Math.max(-1.95, Math.min(1.95, B2[k] - lr * (gB2[k] / totalWeight + wd * B2[k])));
      for (let j = 0; j < 16; j++) {
        W2[k][j] = Math.max(-1.95, Math.min(1.95, W2[k][j] - lr * (gW2[k][j] / totalWeight + wd * W2[k][j])));
      }
    }
  }

  // Quantize to Q12 signed INT16 and bit-pack into EXACTLY 15 uint256 storage slots!
  const qW1 = W1.map((row) => row.map((v) => clampInt(Math.round(v * 4096), W_MIN, W_MAX)));
  const qB1 = B1.map((v) => clampInt(Math.round(v * 4096), W_MIN, W_MAX));
  const qW2 = W2.map((row) => row.map((v) => clampInt(Math.round(v * 4096), W_MIN, W_MAX)));
  const qB2 = [...B2.map((v) => clampInt(Math.round(v * 4096), W_MIN, W_MAX)), ...new Array(11).fill(0)];

  return {
    w1: qW1.map(pack16),
    b1: pack16(qB1),
    w2: qW2.map(pack16),
    b2: pack16(qB2),
  };
}

function main() {
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });

  console.log('Training Gen-1 genesis Bit-Packed INT16 weights (8 -> 16 -> 5, 15 storage slots)...');
  const gen1 = trainNetwork(TARGETS_GEN1, 20270101, 4500);
  const eval1 = verifyAntiRegressionRules(gen1);
  if (!eval1.allPass) {
    console.error('Gen-1 failed on-chain benchmark rules:', eval1);
    process.exit(1);
  }

  console.log('Training Gen-2 upgraded Bit-Packed INT16 weights for Dual-PQ deep evolution...');
  const gen2 = trainNetwork(TARGETS_GEN2, 20270202, 5000);
  const eval2 = verifyAntiRegressionRules(gen2);
  if (!eval2.allPass) {
    console.error('Gen-2 failed on-chain benchmark rules:', eval2);
    process.exit(1);
  }

  // Also construct an intentionally adversarial/poisoned weight pack (flat zero weights) to test benchmark revert
  const badWeights = {
    w1: new Array(8).fill('0x' + '0'.repeat(64)),
    b1: '0x' + '0'.repeat(64),
    w2: new Array(5).fill('0x' + '0'.repeat(64)),
    b2: '0x' + '0'.repeat(64),
  };
  const evalBad = verifyAntiRegressionRules(badWeights);
  if (evalBad.allPass) {
    console.error('Unexpected: zero weights should fail anti-regression rules!');
    process.exit(1);
  }

  const out1 = {
    schema: 'SYNAPSE-PQ27-WEIGHTS-V2',
    generation: 1,
    architecture: '8->16(LeakyReLU+GRU-lite)->[4 Actor + 1 Critic]',
    storageSlots: 15,
    quantization: 'INT16_Q12_BITPACKED_16X_SIMD',
    packed: gen1,
    benchmarkEval: eval1,
  };
  const out2 = {
    schema: 'SYNAPSE-PQ27-WEIGHTS-V2',
    generation: 2,
    architecture: '8->16(LeakyReLU+GRU-lite)->[4 Actor + 1 Critic]',
    storageSlots: 15,
    quantization: 'INT16_Q12_BITPACKED_16X_SIMD',
    packed: gen2,
    benchmarkEval: eval2,
  };

  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'initial-weights.json'), JSON.stringify(out1, null, 2) + '\n');
  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'upgraded-weights.json'), JSON.stringify(out2, null, 2) + '\n');

  console.log('\n=== Gen-1 On-Chain 4-Scenario Benchmark Evaluation (100% PASS) ===');
  for (const [k, p] of Object.entries(eval1.policies)) {
    console.log(
      `  ${k.padEnd(6)} | burnSplit=${p.burnSplitBps}bps | lambda=${p.auctionDecayLambdaBps}bps/blk | surge=${(p.surgeAggressionBps / 10000).toFixed(2)}x | maxSlip=${p.antiMevMaxSlippageBps}bps | V(s)=${p.criticValueQ12}`,
    );
  }
  console.log('\n=== Gen-2 Upgraded Policy Evaluation (100% PASS) ===');
  for (const [k, p] of Object.entries(eval2.policies)) {
    console.log(
      `  ${k.padEnd(6)} | burnSplit=${p.burnSplitBps}bps | lambda=${p.auctionDecayLambdaBps}bps/blk | surge=${(p.surgeAggressionBps / 10000).toFixed(2)}x | maxSlip=${p.antiMevMaxSlippageBps}bps | V(s)=${p.criticValueQ12}`,
    );
  }
  console.log(`\nWritten ${path.join(ARTIFACTS_DIR, 'initial-weights.json')} and upgraded-weights.json`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
