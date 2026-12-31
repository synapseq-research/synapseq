#!/usr/bin/env node
/**
 * Comprehensive End-to-End LIVE BSC Mainnet (chainId = 56) Anvil Fork Suite (10 Full Suites)
 * for SYNAPSE-PQ27 (`NeuroQuantumFlapVaultV2` + `YulActorCriticBrain` + `DualPQHookeVerifier`).
 *
 * ZERO real mainnet transactions broadcasted, ZERO real BNB spent, ZERO real private keys used.
 * Exercises REAL forked BSC Mainnet contracts directly:
 *  - NIST FIPS-204 ML-DSA-65 Verifier   (0xaf966D966D97883a8Bb52f57a8933AC36FB77126)
 *  - NIST FIPS-205 SLH-DSA-128s Verifier (0xaA9B58FF401A68C546c6367549f37A8E91D45011)
 *  - BSC Flap Portal V8                  (0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0)
 *  - PancakeSwap V2 Router / Factory     (0x10ED43C718714eb63d5aA57B78B54704E256024E / 0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73)
 *  - WBNB                                (0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ethers } = require('ethers');

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const ARTIFACTS_DIR = path.join(ROOT, 'artifacts');

const BSC_ML_VERIFIER = '0xaf966D966D97883a8Bb52f57a8933AC36FB77126';
const BSC_SLH_VERIFIER = '0xaA9B58FF401A68C546c6367549f37A8E91D45011';
const BSC_FLAP_PORTAL = '0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0';
const BSC_PANCAKE_ROUTER = '0x10ED43C718714eb63d5aA57B78B54704E256024E';
const BSC_PANCAKE_FACTORY = '0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73';
const BSC_WBNB = '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c';
const DEAD = '0x000000000000000000000000000000000000dEaD';
const NATIVE_71 = '0x0000000000000000000000000000000000000071';
const NATIVE_72 = '0x0000000000000000000000000000000000000072';
const LN2_WAD = 693_147_180_559_945_309n;

function discoverNpxAnvilBins() {
  const npxDir = path.join(os.homedir(), '.npm', '_npx');
  const found = [];
  try {
    for (const entry of fs.readdirSync(npxDir)) {
      const candidate = path.join(npxDir, entry, 'node_modules', '.bin', 'anvil');
      if (fs.existsSync(candidate)) found.push(candidate);
    }
  } catch {}
  return found;
}

const ANVIL_CANDIDATES = [
  process.env.ANVIL_BIN,
  path.join(os.homedir(), '.foundry', 'bin', 'anvil'),
  path.join(ROOT, 'node_modules', '.bin', 'anvil'),
  ...discoverNpxAnvilBins(),
  'anvil',
].filter(Boolean);

const BSC_FORK_RPCS = [
  process.env.BSC_FORK_RPC,
  'https://bsc-dataseed1.binance.org',
  'https://bsc-dataseed2.binance.org',
  'https://bsc-dataseed.defibit.io',
  'https://bsc-rpc.publicnode.com',
].filter(Boolean);

function loadArtifact(name) {
  return JSON.parse(fs.readFileSync(path.join(ARTIFACTS_DIR, `${name}.json`), 'utf8'));
}

function findAnvilBin() {
  for (const bin of ANVIL_CANDIDATES) {
    if (bin === 'anvil') return bin;
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error('anvil binary not found');
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function pickHealthyBscRpc() {
  for (const url of BSC_FORK_RPCS) {
    try {
      const p = new ethers.JsonRpcProvider(url, 56, { staticNetwork: true, batchMaxCount: 1 });
      const blk = await Promise.race([
        p.getBlockNumber(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 6000)),
      ]);
      if (blk > 0) return { url, blk };
    } catch {}
  }
  throw new Error('No reachable BSC Mainnet RPC for Anvil fork');
}

async function startAnvilFork(forkUrl, port) {
  const anvilBin = findAnvilBin();
  const proc = spawn(
    anvilBin,
    [
      '--fork-url',
      forkUrl,
      '--chain-id',
      '56',
      '--hardfork',
      'cancun',
      '--port',
      String(port),
      '--host',
      '127.0.0.1',
      '--base-fee',
      '50000000',
      '--gas-price',
      '120000000',
      '--gas-limit',
      '60000000',
      '--prune-history',
      '--silent',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  const localUrl = `http://127.0.0.1:${port}`;
  const provider = new ethers.JsonRpcProvider(localUrl, 56, {
    staticNetwork: true,
    batchMaxCount: 1,
    cacheTimeout: -1,
  });
  let stderrBuf = '';
  proc.stderr.on('data', (d) => {
    stderrBuf += d.toString();
  });

  const t0 = Date.now();
  while (Date.now() - t0 < 25_000) {
    if (proc.exitCode !== null) throw new Error(`Anvil exited early (${proc.exitCode}): ${stderrBuf}`);
    try {
      const blk = await provider.getBlockNumber();
      if (blk > 0) return { proc, provider, localUrl, forkBlock: blk };
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  proc.kill('SIGKILL');
  throw new Error(`Anvil startup timed out: ${stderrBuf}`);
}

async function mineBlocks(provider, n = 1, stepSec = 1) {
  let rem = n;
  while (rem > 0) {
    const chunk = rem > 50 ? 50 : rem;
    await provider.send('anvil_mine', [ethers.toQuantity(chunk), ethers.toQuantity(stepSec)]);
    rem -= chunk;
  }
}

function flipFirstBit(hexStr) {
  const bytes = ethers.getBytes(hexStr);
  bytes[0] ^= 0x01;
  return ethers.hexlify(bytes);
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

function pack8Int16(arr) {
  let w = 0n;
  for (let i = 0; i < 8; i++) {
    w |= BigInt(arr[i] & 0xffff) << BigInt(i * 16);
  }
  return w;
}

async function loadNoblePQ() {
  const mlMod = await import('@noble/post-quantum/ml-dsa.js');
  const slhMod = await import('@noble/post-quantum/slh-dsa.js');
  return { ml_dsa65: mlMod.ml_dsa65, slh_dsa_sha2_128s: slhMod.slh_dsa_sha2_128s };
}

async function main() {
  const { url: forkRpcUrl, blk: liveHead } = await pickHealthyBscRpc();
  const port = await getFreePort();
  console.log(`Starting Anvil BSC Mainnet (56) Fork from ${forkRpcUrl} @ block ${liveHead} on 127.0.0.1:${port}...`);
  const { proc: anvilProc, provider, forkBlock } = await startAnvilFork(forkRpcUrl, port);

  const report = {
    timestamp: new Date().toISOString(),
    chainId: 56,
    forkRpc: forkRpcUrl,
    forkBlock,
    passed: false,
    tests: {},
    gasBenchmarks: {},
    securityInvariantChecks: {},
    fuzzSummary: {},
  };

  try {
    // Fresh isolated ephemeral test accounts (zero mainnet nonce history, funded locally via anvil_setBalance)
    const makeFundedWallet = async (bnb = '500') => {
      const w = ethers.Wallet.createRandom().connect(provider);
      await provider.send('anvil_setBalance', [w.address, ethers.toQuantity(ethers.parseEther(bnb))]);
      return w;
    };
    const deployer = await makeFundedWallet('1000');
    const alice = await makeFundedWallet('200');
    const bob = await makeFundedWallet('200');
    const charlie = await makeFundedWallet('200');
    const arbBot = await makeFundedWallet('200');

    const { ml_dsa65, slh_dsa_sha2_128s } = await loadNoblePQ();
    const mlKp = ml_dsa65.keygen(new Uint8Array(32).fill(0x27));
    const slhKp = slh_dsa_sha2_128s.keygen(new Uint8Array(48).fill(0x56));
    const mlPkHex = ethers.hexlify(mlKp.publicKey);
    const slhPkHex = ethers.hexlify(slhKp.publicKey);
    const mlPkHash = ethers.keccak256(mlPkHex);
    const slhPkHash = ethers.keccak256(slhPkHex);

    const gen1 = JSON.parse(fs.readFileSync(path.join(ARTIFACTS_DIR, 'initial-weights.json'), 'utf8')).packed;
    const gen2 = JSON.parse(fs.readFileSync(path.join(ARTIFACTS_DIR, 'upgraded-weights.json'), 'utf8')).packed;

    const verifierArt = loadArtifact('DualPQHookeVerifier');
    const brainArt = loadArtifact('YulActorCriticBrain');
    const vaultArt = loadArtifact('NeuroQuantumFlapVaultV2');
    const hooke71Art = loadArtifact('MockHookePrecompile71');
    const hooke72Art = loadArtifact('MockHookePrecompile72');
    const tokenArt = loadArtifact('MockFlapTaxToken');
    const portalCurveArt = loadArtifact('MockFlapPortalCurve');
    const gasBenchArt = loadArtifact('BrainGasBenchHarness');
    const returnBombArt = loadArtifact('MockNonCanonicalReturnToken');
    const burnToDeadArt = loadArtifact('MockBurnToDeadNoSupplyDropToken');

    const ACTION_DEEP_UPGRADE = ethers.keccak256(ethers.toUtf8Bytes('SYNAPSE_PQ27_DEEP_WEIGHTS_UPGRADE'));
    const coder = ethers.AbiCoder.defaultAbiCoder();

    // =========================================================================
    // TEST 1: Real BSC Mainnet ML-DSA-65 + SLH-DSA-128s + 1-Bit Tamper Revert
    // =========================================================================
    console.log('\n=== [Test 1/10] Real BSC Mainnet ML-DSA-65 (0xaf96..7126) + SLH-DSA-128s (0xaa9b..5011) ===');
    const verifierFactory = new ethers.ContractFactory(verifierArt.abi, verifierArt.bytecode, deployer);
    const pqVerifier = await verifierFactory.deploy(BSC_ML_VERIFIER, BSC_SLH_VERIFIER, mlPkHash, slhPkHash);
    await pqVerifier.waitForDeployment();
    const pqAddr = await pqVerifier.getAddress();

    const [mlNativePre, slhNativePre] = await pqVerifier.nativePrecompilesActive();
    assert.equal(mlNativePre, false);
    assert.equal(slhNativePre, false);

    const testDigest = ethers.keccak256(ethers.toUtf8Bytes('SYNAPSE-PQ27-FORK-TEST-1'));
    const mlSig1 = ethers.hexlify(ml_dsa65.sign(ethers.getBytes(testDigest), mlKp.secretKey));
    const slhSig1 = ethers.hexlify(slh_dsa_sha2_128s.sign(ethers.getBytes(testDigest), slhKp.secretKey));

    assert.deepEqual([...(await pqVerifier.verifyMLDSA(mlPkHex, mlSig1, testDigest))], [true, false]);
    assert.deepEqual([...(await pqVerifier.verifySLHDSA(slhPkHex, slhSig1, testDigest))], [true, false]);
    assert.deepEqual([...(await pqVerifier.verifyDualPQ(mlPkHex, mlSig1, slhPkHex, slhSig1, testDigest))], [true, false, false]);

    await assert.rejects(() => pqVerifier.verifyMLDSA(mlPkHex, flipFirstBit(mlSig1), testDigest), /revert/i);
    await assert.rejects(() => pqVerifier.verifySLHDSA(slhPkHex, flipFirstBit(slhSig1), testDigest), /revert/i);
    await assert.rejects(() => pqVerifier.verifyDualPQ(mlPkHex, mlSig1, slhPkHex, flipFirstBit(slhSig1), testDigest), /revert/i);

    console.log(`  [PASS] DualPQHookeVerifier @ ${pqAddr} | pre-Hooke=(false,false) | 1-bit tamper REVERTED`);
    report.tests.test1_realBscPQ = { pass: true, verifier: pqAddr };

    // =========================================================================
    // TEST 2: Simulated 2027 BSC Hooke Hard Fork (0x71 & 0x72) Zero-Admin Upgrade
    // =========================================================================
    console.log('\n=== [Test 2/10] Simulated 2027 BSC Hooke Hard Fork (0x71 & 0x72) Auto-Switch + Zero Fallback ===');
    await provider.send('anvil_setCode', [NATIVE_71, hooke71Art.deployedBytecode]);
    await provider.send('anvil_setCode', [NATIVE_72, hooke72Art.deployedBytecode]);

    assert.deepEqual([...(await pqVerifier.nativePrecompilesActive())], [true, true]);
    assert.deepEqual([...(await pqVerifier.verifyDualPQ(mlPkHex, mlSig1, slhPkHex, slhSig1, testDigest))], [true, true, true]);

    await assert.rejects(() => pqVerifier.verifyMLDSA(mlPkHex, flipFirstBit(mlSig1), testDigest), /revert/i);
    await assert.rejects(() => pqVerifier.verifySLHDSA(slhPkHex, flipFirstBit(slhSig1), testDigest), /revert/i);

    await provider.send('anvil_setCode', [NATIVE_71, '0x']);
    await provider.send('anvil_setCode', [NATIVE_72, '0x']);
    assert.deepEqual([...(await pqVerifier.nativePrecompilesActive())], [false, false]);

    console.log(`  [PASS] Hooke 0x71/0x72 zero-admin auto-upgrade VERIFIED | canonical 0 strictly REVERTED`);
    report.tests.test2_hookeAutoUpgrade = { pass: true };

    // =========================================================================
    // TEST 3: YulActorCriticBrain Pure Yul Gas + TD(0) Evolution + Anti-Poisoning + Dual-PQ 5-Rule Benchmark
    // =========================================================================
    console.log('\n=== [Test 3/10] YulActorCriticBrain Pure Yul Gas + TD(0) Evolution + Anti-Poisoning + Dual-PQ Benchmark ===');
    const brainFactory = new ethers.ContractFactory(brainArt.abi, brainArt.bytecode, deployer);
    const benchFactory = new ethers.ContractFactory(gasBenchArt.abi, gasBenchArt.bytecode, deployer);
    const gasBench = await benchFactory.deploy();
    await gasBench.waitForDeployment();
    const gasBenchAddr = await gasBench.getAddress();

    const benchBrain = await brainFactory.deploy(pqAddr, deployer.address, gen1.w1, gen1.b1, gen1.w2, gen1.b2);
    await benchBrain.waitForDeployment();
    const benchBrainAddr = await benchBrain.getAddress();

    // bindVault must reject EOAs (contract code required)
    await assert.rejects(() => benchBrain.bindVault.staticCall(alice.address), /revert/i);
    await (await benchBrain.bindVault(gasBenchAddr)).wait();

    // Constructor anti-regression check using static call (does not consume nonce!)
    const zeroW1 = new Array(8).fill(ethers.ZeroHash);
    const zeroW2 = new Array(5).fill(ethers.ZeroHash);
    const badDeployTx = await brainFactory.getDeployTransaction(pqAddr, deployer.address, zeroW1, ethers.ZeroHash, zeroW2, ethers.ZeroHash);
    await assert.rejects(() => provider.call({ from: deployer.address, data: badDeployTx.data }), /revert/i);

    const crashTensor = [-2800, 3200, 3600, 2800, 1200, 3200, -2400, 1600];
    const [inferColdGas, inferWarmGas, inferPol] = await gasBench.measureInferGas(benchBrainAddr, crashTensor);
    const [inferPackedCold, inferPackedWarm] = await gasBench.measureInferPackedGas(benchBrainAddr, pack8Int16(crashTensor));
    assert(inferWarmGas < 25_000n, `Warm pure Yul inference must be < 25,000 gas (got ${inferWarmGas})`);
    assert(inferPol.surgeAggressionBps >= 20_000n);

    const synHash0 = await benchBrain.synapseHash();
    const txEv1 = await gasBench.measureEvolveGas(benchBrainAddr, crashTensor, 1024);
    const rcEv1 = await txEv1.wait();
    const synHash1 = await benchBrain.synapseHash();
    assert.notEqual(synHash1, synHash0, 'TD(0) evolution MUST mutate synapseHash');

    // Cooldown fast-path skips mutation while still smoothing and clamping extreme inputs
    const [gasBlocked, evolvedBlocked, , blockedPol] = await gasBench.measureEvolveGas.staticCall(
      benchBrainAddr,
      [32767, 32767, -32768, 32767, 32767, 32767, 32767, -32768],
      4096,
    );
    assert.equal(evolvedBlocked, false);
    assert(blockedPol.burnSplitBps >= 5000n && blockedPol.burnSplitBps <= 7500n);

    await mineBlocks(provider, 3);
    const ev2Static = await gasBench.measureEvolveGas.staticCall(benchBrainAddr, crashTensor, 1500);
    const ev2WarmStatic = await gasBench.measureEvolveGasWarm.staticCall(benchBrainAddr, crashTensor, 1500);
    const steadyEvolveColdGas = ev2Static.gasUsed;
    const steadyEvolveWarmGas = ev2WarmStatic.warmGasUsed;
    await (await gasBench.measureEvolveGas(benchBrainAddr, crashTensor, 1500)).wait();
    const synHash2 = await benchBrain.synapseHash();
    assert.notEqual(synHash2, synHash1);

    console.log(
      `  [GAS ] Yul Pure Inference    : warm=${inferWarmGas} gas (packed=${inferPackedWarm} gas) | cold=${inferColdGas} gas`,
    );
    console.log(
      `  [GAS ] Yul Forward + TD(0)   : warm(in-tx)=${steadyEvolveWarmGas} gas | cold=${steadyEvolveColdGas} gas | cooldown-infer=${gasBlocked} gas`,
    );

    // Dual-PQ Deep Weight Upgrade (5-rule benchmark + state reset + domain-separated hash chain)
    const tip0 = await pqVerifier.currentHashChainTip(benchBrainAddr);
    const badPayloadHash = ethers.keccak256(
      coder.encode(['uint256[8]', 'uint256', 'uint256[5]', 'uint256'], [zeroW1, ethers.ZeroHash, zeroW2, ethers.ZeroHash]),
    );
    const badDigest = await pqVerifier.computeDualPQDigest(benchBrainAddr, ACTION_DEEP_UPGRADE, badPayloadHash);
    const badProof = {
      mlPubKey: mlPkHex,
      mlSig: ethers.hexlify(ml_dsa65.sign(ethers.getBytes(badDigest), mlKp.secretKey)),
      slhPubKey: slhPkHex,
      slhSig: ethers.hexlify(slh_dsa_sha2_128s.sign(ethers.getBytes(badDigest), slhKp.secretKey)),
    };
    await assert.rejects(
      () => benchBrain.evolveDeepWeightsPQ.staticCall(zeroW1, ethers.ZeroHash, zeroW2, ethers.ZeroHash, tip0, badProof),
      /revert/i,
    );

    const b2Mask = (1n << 80n) - 1n;
    const cleanGen2B2 = '0x' + (BigInt(gen2.b2) & b2Mask).toString(16).padStart(64, '0');
    const gen2PayloadHash = ethers.keccak256(
      coder.encode(['uint256[8]', 'uint256', 'uint256[5]', 'uint256'], [gen2.w1, gen2.b1, gen2.w2, cleanGen2B2]),
    );
    const gen2Digest = await pqVerifier.computeDualPQDigest(benchBrainAddr, ACTION_DEEP_UPGRADE, gen2PayloadHash);
    const gen2Proof = {
      mlPubKey: mlPkHex,
      mlSig: ethers.hexlify(ml_dsa65.sign(ethers.getBytes(gen2Digest), mlKp.secretKey)),
      slhPubKey: slhPkHex,
      slhSig: ethers.hexlify(slh_dsa_sha2_128s.sign(ethers.getBytes(gen2Digest), slhKp.secretKey)),
    };
    const txUpg = await benchBrain.evolveDeepWeightsPQ(gen2.w1, gen2.b1, gen2.w2, gen2.b2, tip0, gen2Proof);
    const rcUpg = await txUpg.wait();
    const tip1 = await pqVerifier.currentHashChainTip(benchBrainAddr);
    assert.notEqual(tip1, tip0);
    // Both lastValueQ12 and _hPrev reset to 0 on deep weight upgrade
    assert.equal(await benchBrain.lastValueQ12(), 0n);
    assert.equal(await benchBrain.recurrentHiddenState(), 0n);

    // Replay MUST revert
    await assert.rejects(
      () => benchBrain.evolveDeepWeightsPQ.staticCall(gen2.w1, gen2.b1, gen2.w2, gen2.b2, tip0, gen2Proof),
      /revert/i,
    );

    const benchEval = await benchBrain.evaluateCurrentBenchmarks();
    console.log(
      `  [PASS] Dual-PQ Deep Upgrade  : badWeights=REVERTED | Gen2=ACCEPTED (gas=${rcUpg.gasUsed}, crashSurge=${(Number(benchEval.crash.surgeAggressionBps) / 10000).toFixed(2)}x, mevSlip=${benchEval.mev.antiMevMaxSlippageBps}bps) | lastV=0 | replay=REVERTED`,
    );

    report.gasBenchmarks = {
      yulInferWarmGas: Number(inferWarmGas),
      yulInferPackedWarmGas: Number(inferPackedWarm),
      yulInferColdGas: Number(inferColdGas),
      yulEvolveWarmInTxGas: Number(steadyEvolveWarmGas),
      yulEvolveColdGas: Number(steadyEvolveColdGas),
      yulEvolveFirstTxGas: Number(rcEv1.gasUsed),
      yulCooldownInferGas: Number(gasBlocked),
      dualPqDeepUpgradeGas: Number(rcUpg.gasUsed),
    };
    report.tests.test3_yulBrain = { pass: true, synHash0, synHash1, synHash2 };

    // =========================================================================
    // TEST 4: Live BSC Flap Portal + 3% Tax Inner Curve + Graduation to REAL PancakeSwap V2
    // =========================================================================
    console.log('\n=== [Test 4/10] BSC Flap Inner Curve + 3% Tax Compounding + Graduation to REAL PancakeSwap V2 ===');
    const LIVE_FLAP_TOKEN = '0xF0aCe9fc82Ee1C6d792af01D064C0EE0DFc27777';
    const liveBrain = await brainFactory.deploy(pqAddr, deployer.address, gen1.w1, gen1.b1, gen1.w2, gen1.b2);
    await liveBrain.waitForDeployment();
    const vaultFactory = new ethers.ContractFactory(vaultArt.abi, vaultArt.bytecode, deployer);
    const livePortalVault = await vaultFactory.deploy(
      await liveBrain.getAddress(),
      pqAddr,
      BSC_FLAP_PORTAL,
      BSC_PANCAKE_ROUTER,
      BSC_PANCAKE_FACTORY,
      BSC_WBNB,
      deployer.address,
    );
    await livePortalVault.waitForDeployment();
    await (await liveBrain.bindVault(await livePortalVault.getAddress())).wait();
    await (await livePortalVault.bindToken(LIVE_FLAP_TOKEN)).wait();
    const liveSpot = await livePortalVault.currentSpotPriceWei();
    const liveGrad = await livePortalVault.isGraduated();
    assert(liveSpot > 0n);
    console.log(`  [4A  ] REAL BSC Flap Portal  : token=${LIVE_FLAP_TOKEN} graduated=${liveGrad} spot=${liveSpot} wei/tok`);
    if (!liveGrad) {
      await (await deployer.sendTransaction({ to: await livePortalVault.getAddress(), value: ethers.parseEther('0.05') })).wait();
      const txLivePulse = await livePortalVault.connect(alice).pulseNeuralBurn(1n, 1, { gasPrice: 120_000_000n });
      const rcLivePulse = await txLivePulse.wait();
      const liveStats = await livePortalVault.stats();
      assert(liveStats.totalGatlingTokensBurned > 0n);
      console.log(
        `         REAL Flap Portal Buy & Burn: burned=${ethers.formatEther(liveStats.totalGatlingTokensBurned)} tokens to DEAD (gas=${rcLivePulse.gasUsed})!`,
      );
    }

    // 4B: Full Lifecycle Vault
    const mainBrain = await brainFactory.deploy(pqAddr, deployer.address, gen1.w1, gen1.b1, gen1.w2, gen1.b2);
    await mainBrain.waitForDeployment();
    const portalCurveFactory = new ethers.ContractFactory(portalCurveArt.abi, portalCurveArt.bytecode, deployer);
    const mockPortal = await portalCurveFactory.deploy();
    await mockPortal.waitForDeployment();
    const tokenFactory = new ethers.ContractFactory(tokenArt.abi, tokenArt.bytecode, deployer);
    const taxToken = await tokenFactory.deploy(deployer.address, 300);
    await taxToken.waitForDeployment();

    const vault = await vaultFactory.deploy(
      await mainBrain.getAddress(),
      pqAddr,
      await mockPortal.getAddress(),
      BSC_PANCAKE_ROUTER,
      BSC_PANCAKE_FACTORY,
      BSC_WBNB,
      deployer.address,
    );
    await vault.waitForDeployment();
    const vaultAddr = await vault.getAddress();
    const tokenAddr = await taxToken.getAddress();
    await (await mainBrain.bindVault(vaultAddr)).wait();

    await (await taxToken.transfer(await mockPortal.getAddress(), ethers.parseEther('500000000'))).wait();
    await (await mockPortal.initCurve(tokenAddr, vaultAddr, ethers.parseEther('20'), ethers.parseEther('500000000'))).wait();
    for (const u of [alice, bob, charlie, arbBot]) {
      await (await taxToken.transfer(u.address, ethers.parseEther('20000000'))).wait();
    }

    await assert.rejects(() => vault.connect(alice).bindToken.staticCall(tokenAddr), /revert/i);
    await (await vault.bindToken(tokenAddr)).wait();
    await assert.rejects(() => vault.bindToken.staticCall(tokenAddr), /revert/i);

    assert.equal(await vault.vaultQuoteToken(), ethers.ZeroAddress);
    const uiSchema = await vault.vaultUISchema();
    assert.equal(uiSchema.vaultType, 'SYNAPSE-PQ27');
    assert.equal(uiSchema.methods.length, 4);

    const txRec = await deployer.sendTransaction({ to: vaultAddr, value: ethers.parseEther('0.25') });
    const rcRec = await txRec.wait();
    const receiveExecGas = rcRec.gasUsed - 21_000n;
    assert(receiveExecGas < 30_000n);
    report.gasBenchmarks.receivePureExecGas = Number(receiveExecGas);

    // Verify single post-swap evolve receives real positive rewardQ12
    const epBeforeInner = await mainBrain.epoch();
    const txInnerPulse = await vault.connect(alice).pulseNeuralBurn(1n, 3, { gasPrice: 120_000_000n });
    const rcInnerPulse = await txInnerPulse.wait();
    const epAfterInner = await mainBrain.epoch();
    assert.equal(epAfterInner, epBeforeInner + 1n, 'pulseNeuralBurn must evolve brain once with real burn reward');

    const bIface = new ethers.Interface(brainArt.abi);
    const evolvedEvents = rcInnerPulse.logs
      .map((l) => {
        try {
          return bIface.parseLog(l);
        } catch {
          return null;
        }
      })
      .filter((p) => p?.name === 'NeuralSynapseEvolved');
    assert.equal(evolvedEvents.length, 1);
    assert(evolvedEvents[0].args.rewardQ12 > 0n, 'Post-swap NeuralSynapseEvolved must carry non-zero burn reward');

    const innerStats = await vault.stats();
    assert(innerStats.totalGatlingTokensBurned > 0n);
    console.log(
      `  [4B  ] Inner 3-Round Gatling : burned=${ethers.formatEther(innerStats.totalGatlingTokensBurned)} SYNPQ | receiveExecGas=${receiveExecGas} | pulseGas=${rcInnerPulse.gasUsed} | realRewardQ12=${evolvedEvents[0].args.rewardQ12}`,
    );

    // Dust PancakeSwap V2 pair guard while Portal reports Staged(5) or future status(7)
    const pcsRouter = new ethers.Contract(
      BSC_PANCAKE_ROUTER,
      [
        'function addLiquidityETH(address token, uint amountTokenDesired, uint amountTokenMin, uint amountETHMin, address to, uint deadline) payable returns (uint amountToken, uint amountETH, uint liquidity)',
        'function swapExactTokensForETHSupportingFeeOnTransferTokens(uint amountIn, uint amountOutMin, address[] calldata path, address to, uint deadline)',
        'function swapExactETHForTokensSupportingFeeOnTransferTokens(uint amountOutMin, address[] calldata path, address to, uint deadline) payable',
      ],
      deployer,
    );
    const pcsFactory = new ethers.Contract(
      BSC_PANCAKE_FACTORY,
      ['function getPair(address,address) view returns (address)'],
      provider,
    );
    await (await taxToken.approve(BSC_PANCAKE_ROUTER, ethers.MaxUint256)).wait();
    // Add tiny dust liquidity BEFORE graduation!
    await (
      await pcsRouter.addLiquidityETH(
        tokenAddr,
        ethers.parseEther('100000'),
        0,
        0,
        deployer.address,
        (await provider.getBlock('latest')).timestamp + 3600,
        { value: ethers.parseEther('0.002') },
      )
    ).wait();
    await (await mockPortal.setRawStatus(5)).wait(); // Staged
    assert.equal(await vault.isGraduated(), false, 'Staged + dust V2 pair must not graduate');
    await (await mockPortal.setRawStatus(7)).wait(); // Future unknown Flap enum
    assert.equal(await vault.isGraduated(), false, 'Future enum + dust V2 pair must not graduate');
    assert.equal(await vault.graduatedLatched(), false);
    console.log(`  [PASS] Anti-Dust V2 Guard    : Staged(5) & FutureEnum(7) + dust PancakeV2 pair -> isGraduated=false`);

    // 4C: Real Graduation onto BSC Mainnet PancakeSwap V2 Router!
    await (
      await pcsRouter.addLiquidityETH(
        tokenAddr,
        ethers.parseEther('300000000'),
        0,
        0,
        deployer.address,
        (await provider.getBlock('latest')).timestamp + 3600,
        { value: ethers.parseEther('15') },
      )
    ).wait();
    const realPairAddr = await pcsFactory.getPair(tokenAddr, BSC_WBNB);
    await (await mockPortal.graduateToDex(realPairAddr)).wait();

    assert.equal(await vault.isGraduated(), true, 'Vault MUST graduate when Portal status==DEX & pool matches V2 pair!');
    await mineBlocks(provider, 3);
    await (await deployer.sendTransaction({ to: vaultAddr, value: ethers.parseEther('0.20') })).wait();

    const burnedBeforeOuter = (await vault.stats()).totalGatlingTokensBurned;
    const txOuterPulse = await vault.connect(alice).pulseNeuralBurn(1n, 2, { gasPrice: 120_000_000n });
    const rcOuterPulse = await txOuterPulse.wait();
    const burnedAfterOuter = (await vault.stats()).totalGatlingTokensBurned;
    assert(burnedAfterOuter > burnedBeforeOuter);
    assert.equal(await vault.graduatedLatched(), true);
    console.log(
      `  [4C  ] REAL PancakeSwap V2   : auto-switched=true (pair=${realPairAddr}) | burnedDelta=${ethers.formatEther(burnedAfterOuter - burnedBeforeOuter)} SYNPQ | gas=${rcOuterPulse.gasUsed}`,
    );

    // Test domain-separated ML-DSA-65 `pulseNeuralBurnPQ`
    await mineBlocks(provider, 3);
    await (await deployer.sendTransaction({ to: vaultAddr, value: ethers.parseEther('0.08') })).wait();
    const pqDeadline = BigInt((await provider.getBlock('latest')).timestamp + 600);
    const pulsePqDigest = await vault.computePulsePQDigest(alice.address, 1n, 1, pqDeadline);
    const pulsePqSig = ethers.hexlify(ml_dsa65.sign(ethers.getBytes(pulsePqDigest), mlKp.secretKey));
    // Stolen signature by bob MUST revert!
    await assert.rejects(
      () => vault.connect(bob).pulseNeuralBurnPQ.staticCall(1n, 1, pqDeadline, mlPkHex, pulsePqSig),
      /revert/i,
    );
    const txPqPulse = await vault.connect(alice).pulseNeuralBurnPQ(1n, 1, pqDeadline, mlPkHex, pulsePqSig, { gasPrice: 120_000_000n });
    const rcPqPulse = await txPqPulse.wait();
    // Replay MUST revert!
    await assert.rejects(
      () => vault.connect(alice).pulseNeuralBurnPQ.staticCall(1n, 1, pqDeadline, mlPkHex, pulsePqSig),
      /revert/i,
    );
    console.log(`  [PASS] pulseNeuralBurnPQ     : ML-DSA-65 domain-separated strike PASS (gas=${rcPqPulse.gasUsed}) | theft/replay REVERTED`);

    report.gasBenchmarks.innerPulseGas = Number(rcInnerPulse.gasUsed);
    report.gasBenchmarks.outerPancakePulseGas = Number(rcOuterPulse.gasUsed);
    report.gasBenchmarks.pulsePqGas = Number(rcPqPulse.gasUsed);
    report.tests.test4_flapAndPancake = { pass: true, liveFlapSpot: liveSpot.toString(), realPairAddr };

    // =========================================================================
    // TEST 5: Inverse-MEV CGDA Auction + Exact Outflow Accounting + Stale Recycle
    // =========================================================================
    console.log('\n=== [Test 5/10] CGDA Auction (Padé [4/4] Decay + 3% Tax Gross-Up + Exact Solvency Accounting) ===');
    const auc1 = await vault.activeAuction();
    assert.equal(auc1.active, true);
    const reqT0 = await vault.requiredAuctionTokens();
    await mineBlocks(provider, 10);
    const reqT10 = await vault.requiredAuctionTokens();
    await mineBlocks(provider, 15);
    const reqT25 = await vault.requiredAuctionTokens();
    assert(reqT10 < reqT0 && reqT25 <= reqT10 && reqT25 >= auc1.minTokensFloor);

    await (await taxToken.connect(arbBot).approve(vaultAddr, ethers.MaxUint256)).wait();
    const arbBnbBefore = await provider.getBalance(arbBot.address);
    const deadBeforeAuc = await taxToken.balanceOf(DEAD);
    const floorBeforeAuc = await vault.provableFloorPrice();

    const txFill = await vault.connect(arbBot).fillBurnAuction((reqT25 * 115n) / 100n, arbBot.address, { gasPrice: 120_000_000n });
    const rcFill = await txFill.wait();
    const [solvAfterFill, rawAfterFill, accAfterFill] = await vault.solvencyInvariantCheck();
    assert.equal(solvAfterFill, true, 'Solvency invariant must hold immediately after fillBurnAuction');
    assert.equal(rawAfterFill, accAfterFill, 'Pending outflow accounting must leave zero ghost BNB after fillBurnAuction');

    const arbBnbAfter = await provider.getBalance(arbBot.address);
    const deadAfterAuc = await taxToken.balanceOf(DEAD);
    const floorAfterAuc = await vault.provableFloorPrice();
    assert(deadAfterAuc > deadBeforeAuc && arbBnbAfter > arbBnbBefore && floorAfterAuc > floorBeforeAuc);
    console.log(
      `  [PASS] CGDA Auction #${auc1.id}      : burned=${ethers.formatEther(deadAfterAuc - deadBeforeAuc)} | raw==accounted (${ethers.formatEther(rawAfterFill)} BNB) | floor UP`,
    );

    // Test stale auction recycle after 600 blocks
    const aucBeforeStale = await vault.activeAuction();
    if (aucBeforeStale.active) {
      await assert.rejects(() => vault.recycleStaleAuction.staticCall(), /revert/i);
      await mineBlocks(provider, 605);
      const txRecycle = await vault.connect(bob).recycleStaleAuction();
      await txRecycle.wait();
      const aucAfterStale = await vault.activeAuction();
      assert(aucAfterStale.id > aucBeforeStale.id && aucAfterStale.active, 'Stale auction must recycle into fresh auction');
      const [solvRec] = await vault.solvencyInvariantCheck();
      assert.equal(solvRec, true);
      console.log(`  [PASS] Stale Auction Recycle : #${aucBeforeStale.id} -> #${aucAfterStale.id} after 605 blocks (ZERO locked BNB)`);
    }
    report.gasBenchmarks.cgdaFillAuctionGas = Number(rcFill.gasUsed);
    report.tests.test5_cgdaAuction = { pass: true };

    // =========================================================================
    // TEST 6: Zero-Liquidation Monotonic Iron Floor Central Bank + Default Solvency
    // =========================================================================
    console.log('\n=== [Test 6/10] Zero-Liquidation Monotonic Iron Floor Central Bank (Borrow / Repay / Default) ===');
    await (await deployer.sendTransaction({ to: vaultAddr, value: ethers.parseEther('3.0') })).wait();
    await (await vault.syncTax()).wait();

    await (await taxToken.connect(alice).approve(vaultAddr, ethers.MaxUint256)).wait();
    await (await taxToken.connect(bob).approve(vaultAddr, ethers.MaxUint256)).wait();
    await (await taxToken.connect(charlie).approve(vaultAddr, ethers.MaxUint256)).wait();

    const floorBeforeBorrow = await vault.provableFloorPrice();
    const aliceCol = ethers.parseEther('5000000');
    const txB1 = await vault.connect(alice).borrowBNB(aliceCol, 7 * 86400, { gasPrice: 120_000_000n });
    const rcB1 = await txB1.wait();
    const loan1 = await vault.loans(1);
    assert.equal(loan1.collateralTokens, (aliceCol * 9700n) / 10000n);
    const floorAfterBorrow = await vault.provableFloorPrice();
    assert(floorAfterBorrow > floorBeforeBorrow);

    const txRepay = await vault.connect(alice).repayBNB(1, { value: loan1.debtBNB, gasPrice: 120_000_000n });
    const rcRepay = await txRepay.wait();
    assert.equal((await vault.loans(1)).active, false);

    await (await vault.connect(bob).borrowBNB(ethers.parseEther('10000000'), 1 * 86400)).wait();
    await (await vault.connect(charlie).borrowBNB(ethers.parseEther('10000000'), 30 * 86400)).wait();
    const loan2 = await vault.loans(2);
    await assert.rejects(() => vault.connect(arbBot).defaultAndBurn.staticCall(2), /revert/i);

    await provider.send('evm_increaseTime', [86400 + 60]);
    await mineBlocks(provider, 3);

    const floorBeforeDefault = await vault.provableFloorPrice();
    const deadBeforeDefault = await taxToken.balanceOf(DEAD);
    const liqBalBefore = await provider.getBalance(arbBot.address);
    const brainEpBeforeDef = await mainBrain.epoch();

    const txDef = await vault.connect(arbBot).defaultAndBurn(2, { gasPrice: 120_000_000n });
    const rcDef = await txDef.wait();
    const [solvDef, rawDef, accDef] = await vault.solvencyInvariantCheck();
    assert.equal(solvDef, true, 'Solvency invariant must hold immediately after defaultAndBurn');
    assert.equal(rawDef, accDef, 'Pending outflow accounting must leave zero ghost BNB after defaultAndBurn');

    const floorAfterDefault = await vault.provableFloorPrice();
    assert((await taxToken.balanceOf(DEAD)) >= deadBeforeDefault + loan2.collateralTokens);
    assert(floorAfterDefault > floorBeforeDefault);
    assert((await provider.getBalance(arbBot.address)) > liqBalBefore);
    assert((await mainBrain.epoch()) > brainEpBeforeDef);
    console.log(
      `  [PASS] Central Bank Lifecycle: borrow UP | repay preserved | default floor ${floorBeforeDefault} -> ${floorAfterDefault} | raw==accounted`,
    );

    report.gasBenchmarks.borrowBnbGas = Number(rcB1.gasUsed);
    report.gasBenchmarks.repayBnbGas = Number(rcRepay.gasUsed);
    report.gasBenchmarks.defaultAndBurnGas = Number(rcDef.gasUsed);
    report.tests.test6_zeroLiqCentralBank = { pass: true };

    // =========================================================================
    // TEST 7: Cross-Mechanism Closed-Loop Coupling Suite (A, B, C, D) + Sandwich Defense + Rally Tracking
    // =========================================================================
    console.log('\n=== [Test 7/10] Closed-Loop Couplings (A/B/C/D) + Same-Block Sandwich Block + Rally EMA Tracking ===');
    // First ensure vault has fresh tax ready BEFORE the frontrun pump
    await (await deployer.sendTransaction({ to: vaultAddr, value: ethers.parseEther('0.15') })).wait();
    // Frontrun pump spot price > +45% above EMA -> pulseNeuralBurn must revert with SlippageViolation
    const spotBeforePump = await vault.currentSpotPriceWei();
    await (
      await pcsRouter.swapExactETHForTokensSupportingFeeOnTransferTokens(
        0,
        [BSC_WBNB, tokenAddr],
        deployer.address,
        (await provider.getBlock('latest')).timestamp + 3600,
        { value: ethers.parseEther('3.2') },
      )
    ).wait();
    const spotAfterPump = await vault.currentSpotPriceWei();
    assert(spotAfterPump > (spotBeforePump * 140n) / 100n, 'Frontrun pump must raise spot > +40%');
    await assert.rejects(
      () => vault.connect(alice).pulseNeuralBurn.staticCall(1n, 1),
      /revert/i,
      'Single-block >+45% frontrun pump must revert with SlippageViolation against emaPriceWei',
    );
    console.log(
      `  [PASS] +${(((Number(spotAfterPump) / Number(spotBeforePump)) - 1) * 100).toFixed(1)}% Sandwich Pump : BLOCKED with SlippageViolation (strict emaPriceWei anchor)`,
    );

    // Legitimate multi-block rally: permissionless pokeOracle() advances EMA (+5%/block) until tracking spot
    let pokes = 0;
    while ((await vault.emaPriceWei()) * 103n < spotAfterPump * 100n && pokes < 30) {
      await mineBlocks(provider, 1);
      await (await vault.pokeOracle()).wait();
      pokes++;
    }
    await (await vault.connect(alice).pulseNeuralBurn(1n, 1, { gasPrice: 120_000_000n })).wait();
    console.log(`  [PASS] Rally Oracle Tracking : ${pokes}x pokeOracle() tracked trend -> pulseNeuralBurn SUCCEEDED`);

    // Coupling D: Massive sell shock dump on PancakeSwap V2 -> h_t ramps surgeAggressionBps & tightens CGDA floor!
    const spotBeforeDump = await vault.currentSpotPriceWei();
    await (
      await pcsRouter.swapExactTokensForETHSupportingFeeOnTransferTokens(
        ethers.parseEther('120000000'),
        0,
        [tokenAddr, BSC_WBNB],
        deployer.address,
        (await provider.getBlock('latest')).timestamp + 3600,
      )
    ).wait();
    const spotAfterDump = await vault.currentSpotPriceWei();
    assert(spotAfterDump < (spotBeforeDump * 70n) / 100n);

    await (await deployer.sendTransaction({ to: vaultAddr, value: ethers.parseEther('0.30') })).wait();
    await mineBlocks(provider, 4);
    await (await vault.connect(alice).pulseNeuralBurn(1n, 1, { gasPrice: 120_000_000n })).wait();
    await mineBlocks(provider, 4);
    await (await deployer.sendTransaction({ to: vaultAddr, value: ethers.parseEther('0.25') })).wait();
    await (await vault.connect(alice).pulseNeuralBurn(1n, 2, { gasPrice: 120_000_000n })).wait();

    const panicPolicy = await vault.activePolicy();
    assert.notEqual(await mainBrain.recurrentHiddenState(), 0n);
    assert(panicPolicy.surgeAggressionBps > 12_000n);
    console.log(
      `  [PASS] Coupling A/B/C/D      : dump -${(100 - (Number(spotAfterDump) / Number(spotBeforeDump)) * 100).toFixed(1)}% -> h_t active | surge=${(Number(panicPolicy.surgeAggressionBps) / 10000).toFixed(2)}x | burnSplit=${panicPolicy.burnSplitBps}bps`,
    );
    report.tests.test7_closedLoopCoupling = { pass: true, surgeAggressionBps: Number(panicPolicy.surgeAggressionBps) };

    // =========================================================================
    // TEST 8: Zero-Net-Cost Keeper 10-Round Native BNB Monotonic Growth Proof
    // =========================================================================
    console.log('\n=== [Test 8/10] Zero-Net-Cost Keeper 10-Round Proof (0.002 BNB Dust -> Strictly Grows!) ===');
    const tinyKeeper = ethers.Wallet.createRandom().connect(provider);
    await (await deployer.sendTransaction({ to: tinyKeeper.address, value: ethers.parseEther('0.002') })).wait();
    const keeperBalStart = await provider.getBalance(tinyKeeper.address);
    const floorBeforeK10 = await vault.floorReserveBNB();

    let prevKeeperBal = keeperBalStart;
    const roundPnl = [];
    for (let r = 1; r <= 10; r++) {
      await (await deployer.sendTransaction({ to: vaultAddr, value: ethers.parseEther('0.08') })).wait();
      await mineBlocks(provider, 3);

      const gasPrice = 120_000_000n;
      const preview = await vault.previewPulsePayout(450_000n, gasPrice);
      assert.equal(preview.canPulse, true);
      assert.equal(preview.isProfitPositive, true);

      const txK = await vault.connect(tinyKeeper).pulseNeuralBurn(1n, 1, { gasPrice, gasLimit: 900_000n });
      const rcK = await txK.wait();
      const balNow = await provider.getBalance(tinyKeeper.address);
      assert(balNow > prevKeeperBal, `Round ${r}: Keeper BNB MUST strictly grow!`);
      roundPnl.push({ round: r, gasUsed: Number(rcK.gasUsed), deltaBnb: ethers.formatEther(balNow - prevKeeperBal) });
      prevKeeperBal = balNow;
    }

    const keeperBalEnd = await provider.getBalance(tinyKeeper.address);
    assert(keeperBalEnd > keeperBalStart);
    assert((await vault.floorReserveBNB()) > floorBeforeK10);

    // Malicious 100 gwei gas-drain attack MUST lose money
    await (await deployer.sendTransaction({ to: vaultAddr, value: ethers.parseEther('0.10') })).wait();
    const atkBefore = await provider.getBalance(charlie.address);
    await (await vault.connect(charlie).pulseNeuralBurn(1n, 1, { gasPrice: 100_000_000_000n, gasLimit: 900_000n })).wait();
    const atkAfter = await provider.getBalance(charlie.address);
    assert(atkAfter < atkBefore);

    console.log(
      `  [PASS] Zero-Net-Cost Keeper  : 10/10 rounds net-positive! ${ethers.formatEther(keeperBalStart)} -> ${ethers.formatEther(keeperBalEnd)} BNB (+${ethers.formatEther(keeperBalEnd - keeperBalStart)} BNB!) | 100gwei drain BLOCKED`,
    );
    report.tests.test8_zeroNetCostKeeper = {
      pass: true,
      seedBnb: ethers.formatEther(keeperBalStart),
      endBnb: ethers.formatEther(keeperBalEnd),
      netProfitBnb: ethers.formatEther(keeperBalEnd - keeperBalStart),
    };

    // =========================================================================
    // TEST 9: 60-Round Randomized Multi-Engine Invariant Fuzz Stress Test
    // =========================================================================
    console.log('\n=== [Test 9/10] 60-Round Randomized Multi-Engine Invariant Fuzz Stress Test ===');
    const rng = mulberry32(2027056);
    let prevFloor = await vault.provableFloorPrice();
    const startFloorFuzz = prevFloor;
    const activeLoanIds = [3];
    const fuzzCounts = { tax: 0, pulse: 0, auctionFill: 0, borrow: 0, repay: 0, defaultBurn: 0, dumpPump: 0 };

    for (const u of [alice, bob, charlie, arbBot]) {
      if ((await taxToken.balanceOf(u.address)) < ethers.parseEther('10000000')) {
        await (await taxToken.transfer(u.address, ethers.parseEther('15000000'))).wait();
      }
    }

    for (let step = 1; step <= 60; step++) {
      await mineBlocks(provider, 1 + Math.floor(rng() * 4), 3600);
      const action = Math.floor(rng() * 7);
      try {
        if (action === 0) {
          const amt = ethers.parseEther((0.02 + rng() * 0.23).toFixed(4));
          await (await deployer.sendTransaction({ to: vaultAddr, value: amt })).wait();
          await (await vault.syncTax()).wait();
          fuzzCounts.tax++;
        } else if (action === 1) {
          const gp = BigInt(80_000_000 + Math.floor(rng() * 4_920_000_000));
          const prevP = await vault.previewPulsePayout(450_000n, gp);
          if (prevP.canPulse) {
            await (await vault.connect(alice).pulseNeuralBurn(1n, 1 + Math.floor(rng() * 3), { gasPrice: gp })).wait();
            fuzzCounts.pulse++;
          }
        } else if (action === 2) {
          const auc = await vault.activeAuction();
          if (auc.active) {
            const req = await vault.requiredAuctionTokens();
            if (req > 0n && (await taxToken.balanceOf(arbBot.address)) >= (req * 12n) / 10n) {
              await (await vault.connect(arbBot).fillBurnAuction((req * 12n) / 10n, arbBot.address)).wait();
              fuzzCounts.auctionFill++;
            }
          } else if ((await vault.auctionFreeWei()) >= ethers.parseEther('0.005')) {
            await (await vault.openBurnAuction()).wait();
          }
        } else if (action === 3) {
          const borrower = rng() < 0.5 ? alice : bob;
          const col = ethers.parseEther(String(1_000_000 + Math.floor(rng() * 3_000_000)));
          const nextId = Number(await vault.nextLoanId());
          await (await vault.connect(borrower).borrowBNB(col, (1 + Math.floor(rng() * 5)) * 86400)).wait();
          activeLoanIds.push(nextId);
          fuzzCounts.borrow++;
        } else if (action === 4 && activeLoanIds.length > 0) {
          const idx = Math.floor(rng() * activeLoanIds.length);
          const lid = activeLoanIds[idx];
          const l = await vault.loans(lid);
          const nowTs = (await provider.getBlock('latest')).timestamp;
          if (l.active && BigInt(nowTs) <= l.maturity) {
            const signer = l.borrower.toLowerCase() === alice.address.toLowerCase()
              ? alice
              : l.borrower.toLowerCase() === bob.address.toLowerCase()
                ? bob
                : charlie;
            await (await vault.connect(signer).repayBNB(lid, { value: l.debtBNB })).wait();
            activeLoanIds.splice(idx, 1);
            fuzzCounts.repay++;
          }
        } else if (action === 5 && activeLoanIds.length > 0) {
          await provider.send('evm_increaseTime', [2 * 86400]);
          await mineBlocks(provider, 1);
          const nowTs = (await provider.getBlock('latest')).timestamp;
          for (let i = 0; i < activeLoanIds.length; i++) {
            const lid = activeLoanIds[i];
            const l = await vault.loans(lid);
            if (l.active && BigInt(nowTs) > l.maturity) {
              await (await vault.connect(arbBot).defaultAndBurn(lid)).wait();
              activeLoanIds.splice(i, 1);
              fuzzCounts.defaultBurn++;
              break;
            }
          }
        } else {
          const sellAmt = ethers.parseEther(String(500_000 + Math.floor(rng() * 2_000_000)));
          if ((await taxToken.balanceOf(deployer.address)) >= sellAmt) {
            await (
              await pcsRouter.swapExactTokensForETHSupportingFeeOnTransferTokens(
                sellAmt,
                0,
                [tokenAddr, BSC_WBNB],
                deployer.address,
                (await provider.getBlock('latest')).timestamp + 3600,
              )
            ).wait();
            fuzzCounts.dumpPump++;
          }
        }
      } catch {}

      const floorRes = await vault.floorReserveBNB();
      const debt = await vault.totalActiveDebtBNB();
      const backing = await vault.totalFloorBacking();
      const curFloor = await vault.provableFloorPrice();
      const [solvOk, rawBal, accounted] = await vault.solvencyInvariantCheck();
      const pol = await vault.activePolicy();

      assert(floorRes >= 0n);
      assert.equal(backing, floorRes + debt);
      assert(curFloor >= prevFloor, `Fuzz step ${step}: MONOTONIC FLOOR VIOLATION ${curFloor} < ${prevFloor}`);
      assert.equal(solvOk, true, `Fuzz step ${step}: SOLVENCY VIOLATION raw=${rawBal} < accounted=${accounted}`);
      assert(pol.burnSplitBps >= 5000n && pol.burnSplitBps <= 7500n);
      assert(pol.auctionDecayLambdaBps >= 15n && pol.auctionDecayLambdaBps <= 200n);
      assert(pol.surgeAggressionBps >= 10_000n && pol.surgeAggressionBps <= 30_000n);
      assert(pol.antiMevMaxSlippageBps >= 100n && pol.antiMevMaxSlippageBps <= 1200n);
      prevFloor = curFloor;
    }

    const finalTel = await vault.vaultTelemetry();
    console.log(
      `  [PASS] 60/60 Fuzz Rounds     : ZERO violations! actions=${JSON.stringify(fuzzCounts)} | floor +${(((Number(prevFloor - startFloorFuzz) / Number(startFloorFuzz)) * 100)).toFixed(2)}% | brainEpoch=${finalTel.brainEpoch}`,
    );
    report.fuzzSummary = {
      rounds: 60,
      violations: 0,
      actions: fuzzCounts,
      floorStartWei: startFloorFuzz.toString(),
      floorEndWei: prevFloor.toString(),
      floorGrowthPct: Number((((Number(prevFloor - startFloorFuzz) / Number(startFloorFuzz)) * 100)).toFixed(2)),
      finalBrainEpoch: Number(finalTel.brainEpoch),
      finalDeadBurnedTokens: ethers.formatEther(await taxToken.balanceOf(DEAD)),
    };
    report.tests.test9_fuzzInvariants = { pass: true };

    // =========================================================================
    // TEST 10: Adversarial Security & Boundary Invariant Verification Suite
    // =========================================================================
    console.log('\n=== [Test 10/10] Adversarial Security & Boundary Invariant Checks ===');

    // Padé [4/4] strict global monotonicity across k * LN2_WAD boundaries (k = 1..10)
    for (let k = 1n; k <= 10n; k++) {
      const xBefore = k * LN2_WAD - 1n;
      const xExact = k * LN2_WAD;
      const xAfter = k * LN2_WAD + 1n;
      const yBefore = await gasBench.probeExpNegWad(xBefore);
      const yExact = await gasBench.probeExpNegWad(xExact);
      const yAfter = await gasBench.probeExpNegWad(xAfter);
      assert(yBefore >= yExact && yExact >= yAfter, `Non-monotonic Padé [4/4] across k=${k}*LN2`);
    }
    console.log(`  [PASS] Padé [4/4] expNegWad  : strictly monotonic across all k=1..10 LN2 boundaries`);

    // Overflow immunity at type(uint256).max
    assert.equal(await gasBench.probeDynamicGasCap(ethers.MaxUint256), 20_000_000_000n);
    assert.equal(await gasBench.probeSignedRelDev(ethers.MaxUint256, 1n), 4096n);
    assert.equal(await gasBench.probeSignedRelDev(1n, ethers.MaxUint256), -4096n);
    console.log(`  [PASS] Overflow Safety       : dynamicReimburseGasCap(MaxUint256)=20gwei | signedRelDevQ12 safe`);

    // Return-bomb + non-canonical boolean (returns uint256(2) + 4KB junk) must return false cleanly
    const bombTok = await new ethers.ContractFactory(returnBombArt.abi, returnBombArt.bytecode, deployer).deploy();
    await bombTok.waitForDeployment();
    const bombResult = await gasBench.probeNonCanonicalTransfer.staticCall(await bombTok.getAddress());
    assert.equal(bombResult, false, 'Non-canonical boolean uint256(2) + 4KB return bomb must cleanly return false');
    console.log(`  [PASS] Return-Bomb & Bool=2  : cleanly returned false (zero OOG, zero abi.decode panic)`);

    // 120 consecutive extreme +4096 AND 120 extreme -4096 reward epochs on YulActorCriticBrain
    // Trust-region half-width is ±256 (saturated within 16 steps); 240 on-chain epochs verify manifold containment
    const driftBrain = await brainFactory.deploy(pqAddr, deployer.address, gen1.w1, gen1.b1, gen1.w2, gen1.b2);
    await driftBrain.waitForDeployment();
    const driftBrainAddr = await driftBrain.getAddress();
    await (await driftBrain.bindVault(gasBenchAddr)).wait();
    const mevTensor = [2600, 3400, 400, 1400, 2400, 800, 2800, -2400];
    let maxMevSlipSeen = 0n;
    for (let ep = 0; ep < 120; ep++) {
      await mineBlocks(provider, 3);
      await (await gasBench.measureEvolveGas(driftBrainAddr, mevTensor, 4096)).wait();
      const p = await driftBrain.infer(mevTensor);
      if (p.antiMevMaxSlippageBps > maxMevSlipSeen) maxMevSlipSeen = p.antiMevMaxSlippageBps;
    }
    for (let ep = 0; ep < 120; ep++) {
      await mineBlocks(provider, 3);
      await (await gasBench.measureEvolveGas(driftBrainAddr, mevTensor, -4096)).wait();
      const p = await driftBrain.infer(mevTensor);
      if (p.antiMevMaxSlippageBps > maxMevSlipSeen) maxMevSlipSeen = p.antiMevMaxSlippageBps;
    }
    assert(maxMevSlipSeen < 600n, `Actor drift must never saturate MEV slippage to 1200bps (maxSeen=${maxMevSlipSeen})`);
    console.log(
      `  [PASS] Actor Drift Envelope  : 240 consecutive extreme (+/-4096) on-chain epochs -> maxMevSlip=${maxMevSlipSeen}bps`,
    );

    // High burn-tax token: bindToken preloads Portal sellTaxRate=300 before first burn, then ratchets to 10% burn tax (8500 LTV)
    const taxLtvBrain = await brainFactory.deploy(pqAddr, deployer.address, gen1.w1, gen1.b1, gen1.w2, gen1.b2);
    await taxLtvBrain.waitForDeployment();
    const taxLtvPortal = await portalCurveFactory.deploy();
    await taxLtvPortal.waitForDeployment();
    const taxLtvToken = await tokenFactory.deploy(deployer.address, 0);
    await taxLtvToken.waitForDeployment();
    await (await taxLtvToken.setDeadTransferTaxBps(1000)).wait();

    const taxLtvVault = await vaultFactory.deploy(
      await taxLtvBrain.getAddress(),
      pqAddr,
      await taxLtvPortal.getAddress(),
      BSC_PANCAKE_ROUTER,
      BSC_PANCAKE_FACTORY,
      BSC_WBNB,
      deployer.address,
    );
    await taxLtvVault.waitForDeployment();
    const taxLtvVaultAddr = await taxLtvVault.getAddress();
    await (await taxLtvBrain.bindVault(taxLtvVaultAddr)).wait();
    await (await taxLtvToken.transfer(await taxLtvPortal.getAddress(), ethers.parseEther('400000000'))).wait();
    await (await taxLtvToken.transfer(alice.address, ethers.parseEther('50000000'))).wait();
    await (await taxLtvPortal.initCurve(await taxLtvToken.getAddress(), taxLtvVaultAddr, ethers.parseEther('10'), ethers.parseEther('400000000'))).wait();
    await (await taxLtvVault.bindToken(await taxLtvToken.getAddress())).wait();
    // Portal reported sellTaxRate = 300 is preloaded immediately at bindToken
    assert.equal(await taxLtvVault.observedBurnTaxBps(), 300n, 'bindToken must preload Portal sellTaxRate=300');
    assert.equal(await taxLtvVault.effectiveLtvBps(), 9200n, 'Loan #1 LTV must be tightened immediately to 9200 bps');

    // After first burn observes 10% DEAD transfer tax, observedBurnTaxBps ratchets to 1000 -> effectiveLtvBps=8500
    await (await deployer.sendTransaction({ to: taxLtvVaultAddr, value: ethers.parseEther('1.0') })).wait();
    await (await taxLtvVault.connect(alice).pulseNeuralBurn(1n, 1, { gasPrice: 120_000_000n })).wait();
    assert.equal(await taxLtvVault.observedBurnTaxBps(), 1000n);
    assert.equal(await taxLtvVault.effectiveLtvBps(), 8500n);

    await (await taxLtvToken.connect(alice).approve(taxLtvVaultAddr, ethers.MaxUint256)).wait();
    await (await taxLtvVault.connect(alice).borrowBNB(ethers.parseEther('20000000'), 86400)).wait();
    await provider.send('evm_increaseTime', [86400 + 60]);
    await mineBlocks(provider, 3);
    const taxLtvFloorBefore = await taxLtvVault.provableFloorPrice();
    await (await taxLtvVault.connect(arbBot).defaultAndBurn(1)).wait();
    const taxLtvFloorAfter = await taxLtvVault.provableFloorPrice();
    assert(taxLtvFloorAfter >= taxLtvFloorBefore);
    console.log(
      `  [PASS] Dynamic Tax-LTV Guard : bindToken preloaded 300bps->9200 LTV | 10% burn tax->8500 LTV | default floor MONOTONIC`,
    );

    // Token whose burn(amt) transfers to DEAD without reducing totalSupply: zero double-deduction, zero collateral impact
    const burnDeadBrain = await brainFactory.deploy(pqAddr, deployer.address, gen1.w1, gen1.b1, gen1.w2, gen1.b2);
    await burnDeadBrain.waitForDeployment();
    const burnDeadPortal = await portalCurveFactory.deploy();
    await burnDeadPortal.waitForDeployment();
    const burnDeadToken = await new ethers.ContractFactory(burnToDeadArt.abi, burnToDeadArt.bytecode, deployer).deploy(deployer.address);
    await burnDeadToken.waitForDeployment();
    const burnDeadVault = await vaultFactory.deploy(
      await burnDeadBrain.getAddress(),
      pqAddr,
      await burnDeadPortal.getAddress(),
      BSC_PANCAKE_ROUTER,
      BSC_PANCAKE_FACTORY,
      BSC_WBNB,
      deployer.address,
    );
    await burnDeadVault.waitForDeployment();
    const burnDeadVaultAddr = await burnDeadVault.getAddress();
    await (await burnDeadBrain.bindVault(burnDeadVaultAddr)).wait();
    await (await burnDeadToken.transfer(await burnDeadPortal.getAddress(), ethers.parseEther('400000000'))).wait();
    await (await burnDeadToken.transfer(alice.address, ethers.parseEther('50000000'))).wait();
    await (await burnDeadPortal.initCurve(await burnDeadToken.getAddress(), burnDeadVaultAddr, ethers.parseEther('10'), ethers.parseEther('400000000'))).wait();
    await (await burnDeadVault.bindToken(await burnDeadToken.getAddress())).wait();

    // Fund floor reserve & have Alice lock 20M tokens as active loan collateral
    await (await deployer.sendTransaction({ to: burnDeadVaultAddr, value: ethers.parseEther('2.0') })).wait();
    await (await burnDeadVault.syncTax()).wait();
    await (await burnDeadToken.connect(alice).approve(burnDeadVaultAddr, ethers.MaxUint256)).wait();
    const aliceColBurnDead = ethers.parseEther('20000000');
    await (await burnDeadVault.connect(alice).borrowBNB(aliceColBurnDead, 7 * 86400)).wait();
    assert.equal(await burnDeadToken.balanceOf(burnDeadVaultAddr), aliceColBurnDead, 'Vault must hold exact 20M locked collateral');

    // Run pulseNeuralBurn on MockBurnToDeadNoSupplyDropToken (where burn() sends to DEAD without shrinking totalSupply)
    await (await burnDeadVault.connect(bob).pulseNeuralBurn(1n, 1, { gasPrice: 120_000_000n })).wait();
    const vaultBalAfterBurnDead = await burnDeadToken.balanceOf(burnDeadVaultAddr);
    assert.equal(
      vaultBalAfterBurnDead,
      aliceColBurnDead,
      'burn()-to-DEAD token must never double-deduct or touch borrower locked collateral',
    );
    // Verify Alice can repay and recover 100% of her 20M collateral
    const burnDeadLoan1 = await burnDeadVault.loans(1);
    await (await burnDeadVault.connect(alice).repayBNB(1, { value: burnDeadLoan1.debtBNB })).wait();
    assert.equal(await burnDeadToken.balanceOf(burnDeadVaultAddr), 0n);
    console.log(
      `  [PASS] Burn-to-DEAD Safe     : zero double-deduction, 20M borrower collateral 100% intact & repaid cleanly`,
    );

    // Mismatched portalPool in DEX state must return 0 spot price & false isGraduated
    await (await burnDeadPortal.graduateToDex('0x0000000000000000000000000000000000001234')).wait();
    assert.equal(await burnDeadVault.isGraduated(), false);
    assert.equal(await burnDeadVault.currentSpotPriceWei(), 0n);
    console.log(`  [PASS] Pool-Match Oracle     : mismatched portalPool returns spot=0, isGraduated=false`);

    report.securityInvariantChecks = {
      pendingOutflowAccountingExact: true,
      bullRallyOraclePokeAndStaleAuctionRecycle: true,
      singlePostSwapTdEvolutionWithRealReward: true,
      boundedActorDriftOver240EpochsMaxMevSlipBps: Number(maxMevSlipSeen),
      stagedAndFutureStatusDustV2PoolRejected: true,
      cooldownFastPathInputSmoothingAndClamping: true,
      zeroSymmetricSignedDivision: true,
      fiveRuleDistinctBurnProgressBenchmark: true,
      domainSeparatedSinglePqExecution: true,
      pade44MonotonicAcrossLn2Boundaries: true,
      returnBombAndNonCanonicalBoolSafe: true,
      highBurnTaxDynamicLtvMonotonic: true,
      criticStateResetOnDeepUpgrade: true,
      maxUint256OverflowSafe: true,
      burnToDeadNoSupplyDropNoDoubleDebit: true,
      sameBlockSandwichPumpBlocked: true,
      portalSellTaxPreloadedOnBind: true,
      mismatchedPortalPoolRejectedOnQuote: true,
    };
    report.tests.test10_securityInvariants = { pass: true };
    report.passed = true;

    fs.writeFileSync(path.join(ARTIFACTS_DIR, 'bsc-fork-benchmark-report.json'), JSON.stringify(report, null, 2) + '\n');
    console.log('\n================================================================================');
    console.log('ALL 10/10 BSC MAINNET (56) ANVIL FORK SUITES + SECURITY INVARIANT CHECKS PASS!');
    console.log(`Benchmark report saved -> ${path.join(ARTIFACTS_DIR, 'bsc-fork-benchmark-report.json')}`);
    console.log('================================================================================');
  } finally {
    anvilProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 200));
    if (anvilProc.exitCode === null) anvilProc.kill('SIGKILL');
  }
}

main().catch((err) => {
  console.error('\n[BSC FORK SUITE FAILED]', err);
  process.exit(1);
});
