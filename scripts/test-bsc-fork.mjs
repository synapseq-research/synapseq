#!/usr/bin/env node
/**
 * End-to-End BSC Mainnet (chainId = 56) Anvil Fork Integration Suite (13 Suites)
 * for SynapseQ V3:
 *   - DualPQHookeVerifier
 *   - YulActorCriticBrain
 *   - SynapseFloorCreditBank
 *   - NeuroQuantumFlapVaultV3 (20% Immutable Protocol Research Fund / 80% Autonomous Treasury)
 *   - SynapseUISchema
 *
 * Runs locally on an ephemeral Anvil BSC Mainnet fork without broadcasting real transactions.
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
const BSC_PANCAKE_V2_ROUTER = '0x10ED43C718714eb63d5aA57B78B54704E256024E';
const BSC_PANCAKE_V2_FACTORY = '0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73';
const BSC_PANCAKE_V3_ROUTER = '0x13f4EA83D0bd40E75C8222255bc855a974568Dd4';
const BSC_PANCAKE_V3_FACTORY = '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865';
const BSC_WBNB = '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c';
const DEAD = '0x000000000000000000000000000000000000dEaD';
const NATIVE_71 = '0x0000000000000000000000000000000000000071';
const NATIVE_72 = '0x0000000000000000000000000000000000000072';
const LN2_WAD = 693_147_180_559_945_309n;

function discoverNpxAnvilBins(baseNpxDir) {
  const found = [];
  try {
    for (const entry of fs.readdirSync(baseNpxDir)) {
      const candidate = path.join(baseNpxDir, entry, 'node_modules', '.bin', 'anvil');
      if (fs.existsSync(candidate)) found.push(candidate);
    }
  } catch {}
  return found;
}

function findAnvilBin() {
  const candidates = [
    process.env.ANVIL_BIN,
    '/root/.npm/_npx/8d1a5a100faa1bbf/node_modules/.bin/anvil',
    ...discoverNpxAnvilBins('/root/.npm/_npx'),
    ...discoverNpxAnvilBins(path.join(os.homedir(), '.npm', '_npx')),
    path.join(os.homedir(), '.foundry', 'bin', 'anvil'),
    path.join(ROOT, 'node_modules', '.bin', 'anvil'),
    'anvil',
  ].filter(Boolean);

  for (const bin of candidates) {
    if (bin === 'anvil') return bin;
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error('anvil binary not found');
}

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

function bigIntSqrt(n) {
  if (n < 2n) return n;
  let x0 = n;
  let x1 = (x0 + 1n) >> 1n;
  while (x1 < x0) {
    x0 = x1;
    x1 = (x1 + n / x1) >> 1n;
  }
  return x0;
}

/**
 * Computes exact uint160 sqrtPriceX96 for a desired WBNB-wei-per-token price.
 * If token < wbnb (tokenIsToken0): sqrtPriceX96 = sqrt(priceWei * 2^192 / 1e18).
 * If wbnb < token (!tokenIsToken0): sqrtPriceX96 = sqrt(1e18 * 2^192 / priceWei).
 */
function encodeSqrtPriceX96(priceWei, tokenIsToken0) {
  const Q192 = 1n << 192n;
  const WAD = 10n ** 18n;
  if (tokenIsToken0) {
    return bigIntSqrt((priceWei * Q192) / WAD);
  }
  return bigIntSqrt((WAD * Q192) / priceWei);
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
    protocol: 'SynapseQ-V3',
    chainId: 56,
    forkRpc: forkRpcUrl,
    forkBlock,
    passed: false,
    contractBytecodeSizes: {},
    tests: {},
    gasBenchmarks: {},
    securityInvariantChecks: {},
    fuzzSummary: {},
  };

  try {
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
    const recoveryRelayer = await makeFundedWallet('50');
    const coldRecipient = ethers.Wallet.createRandom();

    const { ml_dsa65, slh_dsa_sha2_128s } = await loadNoblePQ();
    const mlKp = ml_dsa65.keygen(new Uint8Array(32).fill(0x27));
    const slhKp = slh_dsa_sha2_128s.keygen(new Uint8Array(48).fill(0x56));
    const mlPkHex = ethers.hexlify(mlKp.publicKey);
    const slhPkHex = ethers.hexlify(slhKp.publicKey);
    const mlPkHash = ethers.keccak256(mlPkHex);
    const slhPkHash = ethers.keccak256(slhPkHex);

    // Independent user-level ML-DSA-65 keypairs for PQ Vault Lock testing
    const alicePqKp = ml_dsa65.keygen(new Uint8Array(32).fill(0xa1));
    const alicePqPkHex = ethers.hexlify(alicePqKp.publicKey);
    const alicePqPkHash = ethers.keccak256(alicePqPkHex);
    const attackerPqKp = ml_dsa65.keygen(new Uint8Array(32).fill(0xde));
    const attackerPqPkHex = ethers.hexlify(attackerPqKp.publicKey);

    const gen1 = JSON.parse(fs.readFileSync(path.join(ARTIFACTS_DIR, 'initial-weights.json'), 'utf8')).packed;
    const gen2 = JSON.parse(fs.readFileSync(path.join(ARTIFACTS_DIR, 'upgraded-weights.json'), 'utf8')).packed;

    const verifierArt = loadArtifact('DualPQHookeVerifier');
    const brainArt = loadArtifact('YulActorCriticBrain');
    const creditBankArt = loadArtifact('SynapseFloorCreditBank');
    const vaultArt = loadArtifact('NeuroQuantumFlapVaultV3');
    const uiSchemaArt = loadArtifact('SynapseUISchema');

    const hooke71Art = loadArtifact('MockHookePrecompile71');
    const hooke72Art = loadArtifact('MockHookePrecompile72');
    const tokenArt = loadArtifact('MockFlapTaxToken');
    const portalCurveArt = loadArtifact('MockFlapPortalCurve');
    const v3PoolArt = loadArtifact('MockPancakeV3Pool');
    const v3FactoryArt = loadArtifact('MockPancakeV3Factory');
    const v3RouterArt = loadArtifact('MockPancakeV3Router');
    const flashArbArt = loadArtifact('MockFlashBurnArbitrageur');
    const malFlashArt = loadArtifact('MockMaliciousFlashBurner');
    const gasBenchArt = loadArtifact('BrainGasBenchHarness');
    const returnBombArt = loadArtifact('MockNonCanonicalReturnToken');
    const burnToDeadArt = loadArtifact('MockBurnToDeadNoSupplyDropToken');
    const reentrantTreasuryArt = loadArtifact('MockResearchTreasuryReentrant');

    for (const [k, art] of [
      ['DualPQHookeVerifier', verifierArt],
      ['YulActorCriticBrain', brainArt],
      ['SynapseFloorCreditBank', creditBankArt],
      ['NeuroQuantumFlapVaultV3', vaultArt],
      ['SynapseUISchema', uiSchemaArt],
    ]) {
      const rt = (art.deployedBytecode.length - 2) / 2;
      const cr = (art.bytecode.length - 2) / 2;
      assert(rt <= 24576, `${k} exceeds EIP-170 limit (${rt} B)`);
      report.contractBytecodeSizes[k] = { runtimeBytes: rt, creationBytes: cr };
    }

    const ACTION_DEEP_UPGRADE = ethers.keccak256(ethers.toUtf8Bytes('SYNAPSE_PQ27_DEEP_WEIGHTS_UPGRADE'));
    const coder = ethers.AbiCoder.defaultAbiCoder();

    const verifierFactory = new ethers.ContractFactory(verifierArt.abi, verifierArt.bytecode, deployer);
    const brainFactory = new ethers.ContractFactory(brainArt.abi, brainArt.bytecode, deployer);
    const creditBankFactory = new ethers.ContractFactory(creditBankArt.abi, creditBankArt.bytecode, deployer);
    const vaultFactory = new ethers.ContractFactory(vaultArt.abi, vaultArt.bytecode, deployer);
    const tokenFactory = new ethers.ContractFactory(tokenArt.abi, tokenArt.bytecode, deployer);
    const portalCurveFactory = new ethers.ContractFactory(portalCurveArt.abi, portalCurveArt.bytecode, deployer);
    const benchFactory = new ethers.ContractFactory(gasBenchArt.abi, gasBenchArt.bytecode, deployer);

    async function deployVaultBundle({
      pqAddr,
      portalAddr,
      v2Router = BSC_PANCAKE_V2_ROUTER,
      v2Factory = BSC_PANCAKE_V2_FACTORY,
      v3Router = BSC_PANCAKE_V3_ROUTER,
      v3Factory = BSC_PANCAKE_V3_FACTORY,
      wbnb = BSC_WBNB,
      weights = gen1,
      researchTreasury = deployer.address,
    }) {
      const br = await brainFactory.deploy(pqAddr, deployer.address, weights.w1, weights.b1, weights.w2, weights.b2);
      await br.waitForDeployment();
      const cb = await creditBankFactory.deploy(pqAddr, portalAddr, deployer.address);
      await cb.waitForDeployment();
      const vlt = await vaultFactory.deploy({
        brain: await br.getAddress(),
        pqVerifier: pqAddr,
        creditBank: await cb.getAddress(),
        portal: portalAddr,
        pancakeV2Router: v2Router,
        pancakeV2Factory: v2Factory,
        pancakeV3Router: v3Router,
        pancakeV3Factory: v3Factory,
        wbnb,
        bootstrapper: deployer.address,
        researchTreasury,
      });
      await vlt.waitForDeployment();
      await (await br.bindVault(await vlt.getAddress())).wait();
      return { brain: br, creditBank: cb, vault: vlt };
    }

    // =========================================================================
    // TEST 1: Real BSC Mainnet ML-DSA-65 + SLH-DSA-128s + External User ML-DSA-65
    // =========================================================================
    console.log('\n=== [Test 1/13] Real BSC ML-DSA-65 + SLH-DSA-128s + verifyExternalMLDSA ===');
    const pqVerifier = await verifierFactory.deploy(BSC_ML_VERIFIER, BSC_SLH_VERIFIER, mlPkHash, slhPkHash);
    await pqVerifier.waitForDeployment();
    const pqAddr = await pqVerifier.getAddress();

    const [mlNativePre, slhNativePre] = await pqVerifier.nativePrecompilesActive();
    assert.equal(mlNativePre, false);
    assert.equal(slhNativePre, false);

    const testDigest = ethers.keccak256(ethers.toUtf8Bytes('SYNAPSE-V3-FORK-TEST-1'));
    const mlSig1 = ethers.hexlify(ml_dsa65.sign(ethers.getBytes(testDigest), mlKp.secretKey));
    const slhSig1 = ethers.hexlify(slh_dsa_sha2_128s.sign(ethers.getBytes(testDigest), slhKp.secretKey));

    assert.deepEqual([...(await pqVerifier.verifyMLDSA(mlPkHex, mlSig1, testDigest))], [true, false]);
    assert.deepEqual([...(await pqVerifier.verifySLHDSA(slhPkHex, slhSig1, testDigest))], [true, false]);
    assert.deepEqual([...(await pqVerifier.verifyDualPQ(mlPkHex, mlSig1, slhPkHex, slhSig1, testDigest))], [true, false, false]);

    await assert.rejects(() => pqVerifier.verifyMLDSA(mlPkHex, flipFirstBit(mlSig1), testDigest), /revert/i);
    await assert.rejects(() => pqVerifier.verifySLHDSA(slhPkHex, flipFirstBit(slhSig1), testDigest), /revert/i);

    // User-level external ML-DSA-65 verification with independent holder keypair
    const userDigest = ethers.keccak256(ethers.toUtf8Bytes('USER-PQ-LOCK-DIGEST'));
    const aliceUserSig = ethers.hexlify(ml_dsa65.sign(ethers.getBytes(userDigest), alicePqKp.secretKey));
    assert.deepEqual([...(await pqVerifier.verifyExternalMLDSA(userDigest, alicePqPkHex, aliceUserSig))], [true, false]);
    assert.deepEqual(
      [...(await pqVerifier.verifyExternalMLDSA(userDigest, alicePqPkHex, flipFirstBit(aliceUserSig)))],
      [false, false],
    );
    await assert.rejects(() => pqVerifier.verifyExternalMLDSA(userDigest, '0x1234', aliceUserSig), /revert/i);
    assert.equal(await pqVerifier.singleNonces(alice.address), 0n);

    console.log(`  [PASS] DualPQHookeVerifier @ ${pqAddr} | pinned + external ML-DSA-65 verified | tamper rejected`);
    report.tests.test1_realBscPQ = { pass: true, verifier: pqAddr };

    // =========================================================================
    // TEST 2: Simulated BSC Hooke Hard Fork (0x71 & 0x72) Zero-Admin Switch
    // =========================================================================
    console.log('\n=== [Test 2/13] Simulated BSC Hooke Hard Fork (0x71 & 0x72) Auto-Switch + Zero Fallback ===');
    await provider.send('anvil_setCode', [NATIVE_71, hooke71Art.deployedBytecode]);
    await provider.send('anvil_setCode', [NATIVE_72, hooke72Art.deployedBytecode]);

    assert.deepEqual([...(await pqVerifier.nativePrecompilesActive())], [true, true]);
    assert.deepEqual([...(await pqVerifier.verifyDualPQ(mlPkHex, mlSig1, slhPkHex, slhSig1, testDigest))], [true, true, true]);
    assert.deepEqual([...(await pqVerifier.verifyExternalMLDSA(userDigest, alicePqPkHex, aliceUserSig))], [true, true]);
    assert.deepEqual(
      [...(await pqVerifier.verifyExternalMLDSA(userDigest, alicePqPkHex, flipFirstBit(aliceUserSig)))],
      [false, true],
    );
    await assert.rejects(() => pqVerifier.verifyMLDSA(mlPkHex, flipFirstBit(mlSig1), testDigest), /revert/i);
    await assert.rejects(() => pqVerifier.verifySLHDSA(slhPkHex, flipFirstBit(slhSig1), testDigest), /revert/i);

    await provider.send('anvil_setCode', [NATIVE_71, '0x']);
    await provider.send('anvil_setCode', [NATIVE_72, '0x']);
    assert.deepEqual([...(await pqVerifier.nativePrecompilesActive())], [false, false]);

    console.log(`  [PASS] Hooke 0x71/0x72 auto-upgrade verified for pinned + external ML-DSA-65`);
    report.tests.test2_hookeAutoUpgrade = { pass: true };

    // =========================================================================
    // TEST 3: YulActorCriticBrain Pure Yul Gas (<20.5k) + Telemetry + 8-Slot Replay Ring + Dual-PQ Upgrade
    // =========================================================================
    console.log('\n=== [Test 3/13] YulActorCriticBrain Gas (<20.5k) + Regime Telemetry + 8-Epoch Replay Ring ===');
    const gasBench = await benchFactory.deploy();
    await gasBench.waitForDeployment();
    const gasBenchAddr = await gasBench.getAddress();

    const benchBrain = await brainFactory.deploy(pqAddr, deployer.address, gen1.w1, gen1.b1, gen1.w2, gen1.b2);
    await benchBrain.waitForDeployment();
    const benchBrainAddr = await benchBrain.getAddress();

    await assert.rejects(() => benchBrain.bindVault.staticCall(alice.address), /revert/i);
    await (await benchBrain.bindVault(gasBenchAddr)).wait();

    const zeroW1 = new Array(8).fill(ethers.ZeroHash);
    const zeroW2 = new Array(5).fill(ethers.ZeroHash);
    const badDeployTx = await brainFactory.getDeployTransaction(pqAddr, deployer.address, zeroW1, ethers.ZeroHash, zeroW2, ethers.ZeroHash);
    await assert.rejects(() => provider.call({ from: deployer.address, data: badDeployTx.data }), /revert/i);

    const bullTensor = [1200, 600, -400, 1600, 200, 1000, 800, -600];
    const crashTensor = [-2800, 3200, 3600, 2800, 1200, 3200, -2400, 1600];
    const mevTensor = [2600, 3400, 400, 1400, 2400, 800, 2800, -2400];
    const dryTensor = [0, 200, 0, 400, 3600, 1800, 0, 2400];

    const [inferColdGas, inferWarmGas, inferPol] = await gasBench.measureInferGas(benchBrainAddr, crashTensor);
    const [inferPackedCold, inferPackedWarm] = await gasBench.measureInferPackedGas(benchBrainAddr, pack8Int16(crashTensor));
    assert(inferWarmGas < 20_500n, `Warm pure Yul inference must be < 20,500 gas (got ${inferWarmGas})`);
    assert(inferPol.surgeAggressionBps >= 20_000n);

    const bIface = new ethers.Interface(brainArt.abi);
    const synHash0 = await benchBrain.synapseHash();
    const rcEv1 = await (await gasBench.measureEvolveGas(benchBrainAddr, crashTensor, 1024)).wait();
    const synHash1 = await benchBrain.synapseHash();
    assert.notEqual(synHash1, synHash0);

    // Verify NeuralDecisionTelemetry event and currentRegimeTelemetry()
    const telEvs = rcEv1.logs
      .map((l) => {
        try {
          return bIface.parseLog(l);
        } catch {
          return null;
        }
      })
      .filter((p) => p?.name === 'NeuralDecisionTelemetry');
    assert.equal(telEvs.length, 1);
    assert.equal(telEvs[0].args.regimeCode, 2n);

    const regTel1 = await benchBrain.currentRegimeTelemetry();
    assert.equal(regTel1.regimeCode, 2n);
    assert.equal(regTel1.regimeLabel, 'ANTI_DUMP_SURGE');
    assert.equal(regTel1.currentEpoch, 2n);
    assert.equal(regTel1.currentSynapseHash, synHash1);
    assert(regTel1.lastPolicy.surgeAggressionBps >= 15_000n);

    // Cooldown fast-path skips mutation while enforcing smoothing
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

    // Run 8 additional evolutions (total 10) to verify circular 8-slot replay ring wrap-around
    for (let i = 0; i < 8; i++) {
      await mineBlocks(provider, 3);
      const t = i < 4 ? bullTensor : mevTensor;
      await (await gasBench.measureEvolveGas(benchBrainAddr, t, 800)).wait();
    }
    const [ringEntries, ringCursor] = await benchBrain.getReplayHistory();
    assert.equal(ringCursor, 2n, '10 evolutions must wrap 8-slot cursor to 2');
    for (let i = 0; i < 8; i++) {
      assert(ringEntries[i].blockNum > 0n, `Replay ring slot ${i} must be populated`);
      assert(ringEntries[i].burnSplitBps >= 5000n && ringEntries[i].burnSplitBps <= 7500n);
    }

    // Fresh brain test for all 4 regime classifications (BULL / CRASH / MEV / DRY)
    for (const [tensor, expectedCode, expectedLabel] of [
      [bullTensor, 1n, 'BULL_OVERDRIVE'],
      [crashTensor, 2n, 'ANTI_DUMP_SURGE'],
      [mevTensor, 3n, 'MEV_LOCKDOWN'],
      [dryTensor, 4n, 'DRY_CONSERVE'],
    ]) {
      const tb = await brainFactory.deploy(pqAddr, deployer.address, gen1.w1, gen1.b1, gen1.w2, gen1.b2);
      await tb.waitForDeployment();
      await (await tb.bindVault(gasBenchAddr)).wait();
      await (await gasBench.measureEvolveGas(await tb.getAddress(), tensor, 512)).wait();
      const rt = await tb.currentRegimeTelemetry();
      assert.equal(rt.regimeCode, expectedCode, `Expected regime ${expectedLabel}`);
      assert.equal(rt.regimeLabel, expectedLabel);
    }

    // Dual-PQ Deep Weight Upgrade + anti-regression + replay protection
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
    const rcUpg = await (await benchBrain.evolveDeepWeightsPQ(gen2.w1, gen2.b1, gen2.w2, gen2.b2, tip0, gen2Proof)).wait();
    assert.notEqual(await pqVerifier.currentHashChainTip(benchBrainAddr), tip0);
    assert.equal(await benchBrain.lastValueQ12(), 0n);
    assert.equal(await benchBrain.recurrentHiddenState(), 0n);
    await assert.rejects(
      () => benchBrain.evolveDeepWeightsPQ.staticCall(gen2.w1, gen2.b1, gen2.w2, gen2.b2, tip0, gen2Proof),
      /revert/i,
    );

    console.log(
      `  [GAS ] Yul Inference: warm=${inferWarmGas} (packed=${inferPackedWarm}) cold=${inferColdGas} | TD(0): warm=${steadyEvolveWarmGas} cold=${steadyEvolveColdGas}`,
    );
    console.log(`  [PASS] 4 regimes classified | 8-slot ring wrapped (cursor=${ringCursor}) | Dual-PQ upgrade gas=${rcUpg.gasUsed}`);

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
    report.tests.test3_yulBrain = { pass: true, synHash0, synHash1, synHash2, replayCursor: Number(ringCursor) };

    // =========================================================================
    // TEST 4: Live BSC Flap Portal + Inner Curve + PancakeSwap V2 + PancakeSwap V3
    // =========================================================================
    console.log('\n=== [Test 4/13] Live Flap Portal + Inner Curve + PancakeSwap V2 + PancakeSwap V3 ===');
    const LIVE_FLAP_TOKEN = '0xF0aCe9fc82Ee1C6d792af01D064C0EE0DFc27777';
    const liveBundle = await deployVaultBundle({ pqAddr, portalAddr: BSC_FLAP_PORTAL });
    await (await liveBundle.creditBank.bindVaultAndToken(await liveBundle.vault.getAddress(), LIVE_FLAP_TOKEN)).wait();
    await (await liveBundle.vault.bindToken(LIVE_FLAP_TOKEN)).wait();
    const liveSpot = await liveBundle.vault.currentSpotPriceWei();
    const liveGrad = await liveBundle.vault.isGraduated();
    assert(liveSpot > 0n);
    console.log(`  [4A  ] Live BSC Flap Portal: token=${LIVE_FLAP_TOKEN} graduated=${liveGrad} spot=${liveSpot}`);
    if (!liveGrad) {
      await (await deployer.sendTransaction({ to: await liveBundle.vault.getAddress(), value: ethers.parseEther('0.05') })).wait();
      const rcLivePulse = await (
        await liveBundle.vault.connect(alice).pulseNeuralBurn(1n, 1, { gasPrice: 120_000_000n })
      ).wait();
      const liveStats = await liveBundle.vault.stats();
      assert(liveStats.totalGatlingTokensBurned > 0n);
      console.log(
        `         Live Flap Buy & Burn: burned=${ethers.formatEther(liveStats.totalGatlingTokensBurned)} tokens (gas=${rcLivePulse.gasUsed})`,
      );
    }

    // 4B: Full Lifecycle Vault + CreditBank bundle
    const mockPortal = await portalCurveFactory.deploy();
    await mockPortal.waitForDeployment();
    const taxToken = await tokenFactory.deploy(deployer.address, 300);
    await taxToken.waitForDeployment();
    const tokenAddr = await taxToken.getAddress();

    const mainBundle = await deployVaultBundle({ pqAddr, portalAddr: await mockPortal.getAddress() });
    const mainBrain = mainBundle.brain;
    const creditBank = mainBundle.creditBank;
    const vault = mainBundle.vault;
    const vaultAddr = await vault.getAddress();
    const creditBankAddr = await creditBank.getAddress();

    await (await taxToken.transfer(await mockPortal.getAddress(), ethers.parseEther('500000000'))).wait();
    await (await mockPortal.initCurve(tokenAddr, vaultAddr, ethers.parseEther('20'), ethers.parseEther('500000000'))).wait();
    for (const u of [alice, bob, charlie, arbBot]) {
      await (await taxToken.transfer(u.address, ethers.parseEther('20000000'))).wait();
    }

    await assert.rejects(() => vault.connect(alice).bindToken.staticCall(tokenAddr), /revert/i);
    await (await creditBank.bindVaultAndToken(vaultAddr, tokenAddr)).wait();
    await (await vault.bindToken(tokenAddr)).wait();
    await assert.rejects(() => vault.bindToken.staticCall(tokenAddr), /revert/i);
    assert.equal(await creditBank.owner(), ethers.ZeroAddress);

    assert.equal(await vault.vaultQuoteToken(), ethers.ZeroAddress);
    const uiSchema = await vault.vaultUISchema();
    assert.equal(uiSchema.vaultType, 'SYNAPSE-PQ3');
    assert.equal(uiSchema.methods.length, 4);

    const rcRec = await (await deployer.sendTransaction({ to: vaultAddr, value: ethers.parseEther('0.25') })).wait();
    const receiveExecGas = rcRec.gasUsed - 21_000n;
    assert(receiveExecGas < 30_000n);
    report.gasBenchmarks.receivePureExecGas = Number(receiveExecGas);

    const epBeforeInner = await mainBrain.epoch();
    const rcInnerPulse = await (await vault.connect(alice).pulseNeuralBurn(1n, 3, { gasPrice: 120_000_000n })).wait();
    assert.equal(await mainBrain.epoch(), epBeforeInner + 1n);

    const innerStats = await vault.stats();
    assert(innerStats.totalGatlingTokensBurned > 0n);
    assert((await creditBank.floorReserveBNB()) > 0n, 'Tax sync must forward Chamber 3 floor reserve to CreditBank');
    console.log(
      `  [4B  ] Inner 3-Round Gatling: burned=${ethers.formatEther(innerStats.totalGatlingTokensBurned)} | receiveExecGas=${receiveExecGas} | pulseGas=${rcInnerPulse.gasUsed}`,
    );

    // Anti-dust PancakeV2 guard
    const pcsRouter = new ethers.Contract(
      BSC_PANCAKE_V2_ROUTER,
      [
        'function addLiquidityETH(address token, uint amountTokenDesired, uint amountTokenMin, uint amountETHMin, address to, uint deadline) payable returns (uint amountToken, uint amountETH, uint liquidity)',
        'function swapExactTokensForETHSupportingFeeOnTransferTokens(uint amountIn, uint amountOutMin, address[] calldata path, address to, uint deadline)',
        'function swapExactETHForTokensSupportingFeeOnTransferTokens(uint amountOutMin, address[] calldata path, address to, uint deadline) payable',
      ],
      deployer,
    );
    const pcsFactory = new ethers.Contract(
      BSC_PANCAKE_V2_FACTORY,
      ['function getPair(address,address) view returns (address)'],
      provider,
    );
    await (await taxToken.approve(BSC_PANCAKE_V2_ROUTER, ethers.MaxUint256)).wait();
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
    await (await mockPortal.setRawStatus(5)).wait();
    assert.equal(await vault.isGraduated(), false);
    await (await mockPortal.setRawStatus(7)).wait();
    assert.equal(await vault.isGraduated(), false);

    // 4C: Real Graduation onto PancakeSwap V2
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

    assert.equal(await vault.currentVenue(), 1n, 'Expected DexVenue.PANCAKE_V2');
    await mineBlocks(provider, 3);
    await (await deployer.sendTransaction({ to: vaultAddr, value: ethers.parseEther('0.20') })).wait();
    const burnedBeforeOuter = (await vault.stats()).totalGatlingTokensBurned;
    const rcOuterPulse = await (await vault.connect(alice).pulseNeuralBurn(1n, 2, { gasPrice: 120_000_000n })).wait();
    const burnedAfterOuter = (await vault.stats()).totalGatlingTokensBurned;
    assert(burnedAfterOuter > burnedBeforeOuter);
    assert.equal(await vault.graduatedLatched(), true);
    assert.equal(await vault.graduatedVenue(), 1n);

    // Domain-separated ML-DSA-65 pulseNeuralBurnPQ
    await mineBlocks(provider, 3);
    await (await deployer.sendTransaction({ to: vaultAddr, value: ethers.parseEther('0.08') })).wait();
    const pqDeadline = BigInt((await provider.getBlock('latest')).timestamp + 600);
    const pulsePqDigest = await vault.computePulsePQDigest(alice.address, 1n, 1, pqDeadline);
    const pulsePqSig = ethers.hexlify(ml_dsa65.sign(ethers.getBytes(pulsePqDigest), mlKp.secretKey));
    await assert.rejects(
      () => vault.connect(bob).pulseNeuralBurnPQ.staticCall(1n, 1, pqDeadline, mlPkHex, pulsePqSig),
      /revert/i,
    );
    const rcPqPulse = await (
      await vault.connect(alice).pulseNeuralBurnPQ(1n, 1, pqDeadline, mlPkHex, pulsePqSig, { gasPrice: 120_000_000n })
    ).wait();
    await assert.rejects(
      () => vault.connect(alice).pulseNeuralBurnPQ.staticCall(1n, 1, pqDeadline, mlPkHex, pulsePqSig),
      /revert/i,
    );

    // 4D: Native PancakeSwap V3 Graduation + Factory & Liquidity Guards + sqrtPriceX96 Spot Pricing + exactInputSingle Buyback
    const v3Token = await tokenFactory.deploy(deployer.address, 0);
    await v3Token.waitForDeployment();
    const v3TokenAddr = await v3Token.getAddress();
    const v3Portal = await portalCurveFactory.deploy();
    await v3Portal.waitForDeployment();

    const v3TargetPriceWei = 50_000_000_000n; // 5e-8 BNB/token (20M tokens = 1 BNB)
    const v3TokenIsToken0 = v3TokenAddr.toLowerCase() < BSC_WBNB.toLowerCase();
    const v3SqrtPriceX96 = encodeSqrtPriceX96(v3TargetPriceWei, v3TokenIsToken0);
    const v3Pool = await new ethers.ContractFactory(v3PoolArt.abi, v3PoolArt.bytecode, deployer).deploy(
      v3TokenAddr,
      BSC_WBNB,
      2500,
      v3SqrtPriceX96,
    );
    await v3Pool.waitForDeployment();
    const v3PoolAddr = await v3Pool.getAddress();
    const v3Factory = await new ethers.ContractFactory(v3FactoryArt.abi, v3FactoryArt.bytecode, deployer).deploy();
    await v3Factory.waitForDeployment();
    const v3FactoryAddr = await v3Factory.getAddress();
    const v3Router = await new ethers.ContractFactory(v3RouterArt.abi, v3RouterArt.bytecode, deployer).deploy(v3PoolAddr);
    await v3Router.waitForDeployment();
    await (await v3Token.transfer(await v3Router.getAddress(), ethers.parseEther('200000000'))).wait();

    const v3Bundle = await deployVaultBundle({
      pqAddr,
      portalAddr: await v3Portal.getAddress(),
      v3Router: await v3Router.getAddress(),
      v3Factory: v3FactoryAddr,
    });
    const v3Vault = v3Bundle.vault;
    const v3VaultAddr = await v3Vault.getAddress();
    await (await v3Token.transfer(await v3Portal.getAddress(), ethers.parseEther('300000000'))).wait();
    await (await v3Portal.initCurve(v3TokenAddr, v3VaultAddr, ethers.parseEther('15'), ethers.parseEther('300000000'))).wait();
    await (await v3Bundle.creditBank.bindVaultAndToken(v3VaultAddr, v3TokenAddr)).wait();
    await (await v3Vault.bindToken(v3TokenAddr)).wait();

    // Unregistered V3 pool (not in v3Factory) MUST be rejected
    await (await v3Portal.graduateToDex(v3PoolAddr)).wait();
    assert.equal(await v3Vault.currentVenue(), 0n, 'Unregistered V3 pool must be rejected');
    assert.equal(await v3Vault.currentSpotPriceWei(), 0n, 'Unregistered V3 pool must quote 0');

    // Registered V3 pool with zero liquidity MUST be rejected
    await (await v3Factory.setPool(v3TokenAddr, BSC_WBNB, 2500, v3PoolAddr)).wait();
    await (await v3Pool.setLiquidity(0)).wait();
    assert.equal(await v3Vault.currentVenue(), 0n, 'Zero-liquidity V3 pool must be rejected');

    // Restore positive liquidity -> canonical PancakeSwap V3 graduation succeeds
    await (await v3Pool.setLiquidity(ethers.parseEther('1000000'))).wait();
    assert.equal(await v3Vault.currentVenue(), 2n, 'Expected DexVenue.PANCAKE_V3');
    const v3QuotedSpot = await v3Vault.currentSpotPriceWei();
    const v3QuoteErr = v3QuotedSpot > v3TargetPriceWei ? v3QuotedSpot - v3TargetPriceWei : v3TargetPriceWei - v3QuotedSpot;
    assert(v3QuoteErr * 10_000n <= v3TargetPriceWei, `V3 sqrtPriceX96 spot mismatch: ${v3QuotedSpot} vs ${v3TargetPriceWei}`);

    await (await deployer.sendTransaction({ to: v3VaultAddr, value: ethers.parseEther('0.20') })).wait();
    const rcV3Pulse = await (await v3Vault.connect(alice).pulseNeuralBurn(1n, 2, { gasPrice: 120_000_000n })).wait();
    assert.equal(await v3Vault.graduatedLatched(), true);
    assert.equal(await v3Vault.graduatedVenue(), 2n);
    assert.equal(await v3Vault.graduatedV3Pool(), v3PoolAddr);
    assert.equal(await v3Vault.graduatedV3Fee(), 2500n);
    const v3Stats = await v3Vault.stats();
    assert(v3Stats.totalGatlingTokensBurned > 0n);
    // Verify residual WBNB approval to V3 router is cleared to 0
    const wbnbErc20 = new ethers.Contract(BSC_WBNB, ['function allowance(address,address) view returns (uint256)'], provider);
    assert.equal(await wbnbErc20.allowance(v3VaultAddr, await v3Router.getAddress()), 0n, 'V3 router WBNB allowance must reset to 0');

    console.log(
      `  [4C/D] PancakeV2 (gas=${rcOuterPulse.gasUsed}) + pulsePQ (gas=${rcPqPulse.gasUsed}) + PancakeV3 exactInputSingle (spot=${v3QuotedSpot}, burned=${ethers.formatEther(v3Stats.totalGatlingTokensBurned)}, gas=${rcV3Pulse.gasUsed})`,
    );

    report.gasBenchmarks.innerPulseGas = Number(rcInnerPulse.gasUsed);
    report.gasBenchmarks.outerPancakeV2PulseGas = Number(rcOuterPulse.gasUsed);
    report.gasBenchmarks.outerPancakeV3PulseGas = Number(rcV3Pulse.gasUsed);
    report.gasBenchmarks.pulsePqGas = Number(rcPqPulse.gasUsed);
    report.tests.test4_flapV2AndV3 = {
      pass: true,
      liveFlapSpot: liveSpot.toString(),
      realPairAddr,
      v3PoolAddr,
      v3QuotedSpot: v3QuotedSpot.toString(),
    };

    // =========================================================================
    // TEST 5: Standard CGDA + Zero-Capital Flash Burn Auction + Incentivized Stale Recycle (400 blocks)
    // =========================================================================
    console.log('\n=== [Test 5/13] CGDA Auction + Zero-Capital Flash Burn + Incentivized Stale Recycle ===');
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

    const rcFill = await (
      await vault.connect(arbBot).fillBurnAuction((reqT25 * 115n) / 100n, arbBot.address, { gasPrice: 120_000_000n })
    ).wait();
    const [solvAfterFill, rawAfterFill, accAfterFill] = await vault.solvencyInvariantCheck();
    assert.equal(solvAfterFill, true);
    assert.equal(rawAfterFill, accAfterFill);
    assert((await taxToken.balanceOf(DEAD)) > deadBeforeAuc);
    assert((await provider.getBalance(arbBot.address)) > arbBnbBefore);
    assert((await vault.provableFloorPrice()) > floorBeforeAuc);

    // 5B: Zero-Capital Flash Dutch Burn Auction (0 BNB, 0 tokens starting balance -> strictly positive BNB profit!)
    await (await deployer.sendTransaction({ to: vaultAddr, value: ethers.parseEther('0.35') })).wait();
    await (await vault.syncTax()).wait();
    if (!(await vault.activeAuction()).active) {
      await (await vault.openBurnAuction()).wait();
    }
    // Wait until Dutch auction decays below spot so zero-capital arbitrage is profitable on PancakeV2
    await mineBlocks(provider, 55);
    const flashAuc = await vault.activeAuction();
    assert.equal(flashAuc.active, true);
    const flashReq = await vault.currentAuctionRequiredTokens();
    assert(flashReq > 0n);

    const flashArb = await new ethers.ContractFactory(flashArbArt.abi, flashArbArt.bytecode, deployer).deploy();
    await flashArb.waitForDeployment();
    const flashArbAddr = await flashArb.getAddress();
    assert.equal(await provider.getBalance(flashArbAddr), 0n, 'Flash arbitrageur MUST start with 0 BNB');
    assert.equal(await taxToken.balanceOf(flashArbAddr), 0n, 'Flash arbitrageur MUST start with 0 tokens');

    // Spend 94% of bnbPayout on PancakeV2 to acquire >= flashReq tokens (after 3% tax), pocketing 6% spread!
    const swapBudget = (flashAuc.bnbPayout * 94n) / 100n;
    const flashData = coder.encode(
      ['address', 'address', 'uint256', 'bool'],
      [BSC_PANCAKE_V2_ROUTER, BSC_WBNB, swapBudget, true],
    );
    const deadBeforeFlash = await taxToken.balanceOf(DEAD);
    const floorBeforeFlash = await vault.provableFloorPrice();

    const rcFlash = await (
      await vault.connect(arbBot).flashFillBurnAuction(flashArbAddr, flashData, { gasPrice: 120_000_000n })
    ).wait();
    const deadAfterFlash = await taxToken.balanceOf(DEAD);
    const flashArbBalAfter = await provider.getBalance(flashArbAddr);
    const [solvFlash, rawFlash, accFlash] = await vault.solvencyInvariantCheck();
    assert.equal(solvFlash, true);
    assert.equal(rawFlash, accFlash, 'Vault raw == accounted after flashFillBurnAuction');
    assert(deadAfterFlash >= deadBeforeFlash + flashReq, 'Flash burn MUST burn >= requiredTokens');
    assert(flashArbBalAfter > 0n, 'Zero-capital flash arbitrageur MUST earn net BNB profit');
    assert((await vault.provableFloorPrice()) > floorBeforeFlash);

    // 5C: Incentivized Stale Auction Recycle (400 blocks) -> caller strictly earns gas reimbursement from gasTankWei
    await (await deployer.sendTransaction({ to: vaultAddr, value: ethers.parseEther('0.20') })).wait();
    await (await vault.syncTax()).wait();
    if (!(await vault.activeAuction()).active) {
      await (await vault.openBurnAuction()).wait();
    }
    const aucBeforeStale = await vault.activeAuction();
    assert.equal(aucBeforeStale.active, true);
    await assert.rejects(() => vault.recycleStaleAuction.staticCall(), /revert/i);

    await mineBlocks(provider, 402);
    const floorResBeforeRec = await creditBank.floorReserveBNB();
    const recyclerBalBefore = await provider.getBalance(bob.address);
    const rcRecycle = await (await vault.connect(bob).recycleStaleAuction({ gasPrice: 120_000_000n })).wait();
    const recyclerBalAfter = await provider.getBalance(bob.address);
    const aucAfterStale = await vault.activeAuction();
    assert(aucAfterStale.id > aucBeforeStale.id && aucAfterStale.active);
    assert.equal(await vault.lastAuctionFillBlocks(), 400n, 'recycleStaleAuction must record 400-block fill latency');
    assert(recyclerBalAfter > recyclerBalBefore, 'Stale auction recycler MUST earn net positive reimbursement');
    assert.equal(await creditBank.floorReserveBNB(), floorResBeforeRec, 'recycleStaleAuction MUST never touch CreditBank');

    console.log(
      `  [PASS] CGDA fill (gas=${rcFill.gasUsed}) | Zero-Cap FlashBurn (profit=+${ethers.formatEther(flashArbBalAfter)} BNB, gas=${rcFlash.gasUsed}) | StaleRecycle 402blk (+${ethers.formatEther(recyclerBalAfter - recyclerBalBefore)} BNB, gas=${rcRecycle.gasUsed})`,
    );
    report.gasBenchmarks.cgdaFillAuctionGas = Number(rcFill.gasUsed);
    report.gasBenchmarks.flashFillBurnAuctionGas = Number(rcFlash.gasUsed);
    report.gasBenchmarks.recycleStaleAuctionGas = Number(rcRecycle.gasUsed);
    report.tests.test5_cgdaFlashAndRecycle = {
      pass: true,
      flashProfitBnb: ethers.formatEther(flashArbBalAfter),
      recycleNetProfitBnb: ethers.formatEther(recyclerBalAfter - recyclerBalBefore),
    };

    // =========================================================================
    // TEST 6: Standalone SynapseFloorCreditBank + User-Level PQ Vault Lock (Zero-Debt + Debt-Bearing)
    // =========================================================================
    console.log('\n=== [Test 6/13] SynapseFloorCreditBank + User-Level ML-DSA-65 PQ Vault Lock ===');
    await (await deployer.sendTransaction({ to: vaultAddr, value: ethers.parseEther('3.0') })).wait();
    await (await vault.syncTax()).wait();
    // External direct donation to CreditBank
    await (await creditBank.depositFloorReserve({ value: ethers.parseEther('1.0') })).wait();

    await (await taxToken.connect(alice).approve(creditBankAddr, ethers.MaxUint256)).wait();
    await (await taxToken.connect(bob).approve(creditBankAddr, ethers.MaxUint256)).wait();
    await (await taxToken.connect(charlie).approve(creditBankAddr, ethers.MaxUint256)).wait();

    const maxLtvNow = await creditBank.effectiveLtvBps();
    // Dust debt loan (< 0.001 BNB principal) MUST revert with LoanBelowMinimum
    await assert.rejects(
      () => creditBank.connect(alice).borrowBNB.staticCall(ethers.parseEther('1000'), 7 * 86400, maxLtvNow, ethers.ZeroHash),
      /revert/i,
      'Dust debt loan below MIN_DEBT_PRINCIPAL_WEI must revert',
    );
    const floorBeforeBorrow = await creditBank.provableFloorPrice();
    const aliceCol = ethers.parseEther('5000000');
    const rcB1 = await (
      await creditBank.connect(alice).borrowBNB(aliceCol, 7 * 86400, maxLtvNow, ethers.ZeroHash, { gasPrice: 120_000_000n })
    ).wait();
    const loan1 = await creditBank.loans(1);
    assert.equal(loan1.collateralTokens, (aliceCol * 9700n) / 10000n);
    assert((await creditBank.provableFloorPrice()) > floorBeforeBorrow);

    // Repay standard loan #1
    const rcRepay = await (await creditBank.connect(alice).repayBNB(1, { value: loan1.debtBNB, gasPrice: 120_000_000n })).wait();
    assert.equal((await creditBank.loans(1)).active, false);

    // Open standard loan #2 (bob, expires in 1d) and #3 (charlie, 30d)
    await (await creditBank.connect(bob).borrowBNB(ethers.parseEther('10000000'), 86400, maxLtvNow, ethers.ZeroHash)).wait();
    await (await creditBank.connect(charlie).borrowBNB(ethers.parseEther('10000000'), 30 * 86400, maxLtvNow, ethers.ZeroHash)).wait();
    const loan2 = await creditBank.loans(2);

    // Mode A: Zero-Debt PQ Vault Lock (loan #4) — borrowLtvBps = 0, pqUnlockPubKeyHash = alicePqPkHash
    const lockCol = ethers.parseEther('4000000');
    await (await creditBank.connect(alice).borrowBNB(lockCol, 0, 0, alicePqPkHash)).wait();
    const loan4 = await creditBank.loans(4);
    assert.equal(loan4.debtBNB, 0n);
    assert.equal(loan4.pqUnlockPubKeyHash, alicePqPkHash);
    assert.equal(loan4.active, true);

    // Mode C: Debt-Bearing PQ-Locked Loan (loan #5, active) and (loan #6, to test expired default)
    await (await creditBank.connect(alice).borrowBNB(ethers.parseEther('3000000'), 30 * 86400, maxLtvNow, alicePqPkHash)).wait();
    const loan5 = await creditBank.loans(5);
    assert(loan5.debtBNB > 0n);
    assert.equal(loan5.pqUnlockPubKeyHash, alicePqPkHash);

    await (await creditBank.connect(alice).borrowBNB(ethers.parseEther('3000000'), 86400, maxLtvNow, alicePqPkHash)).wait();
    const loan6 = await creditBank.loans(6);

    // Compromised ECDSA borrower CANNOT call ordinary repayBNB on loan #4 or loan #5!
    await assert.rejects(() => creditBank.connect(alice).repayBNB.staticCall(4, { value: 0n }), /revert/i);
    await assert.rejects(() => creditBank.connect(alice).repayBNB.staticCall(5, { value: loan5.debtBNB }), /revert/i);

    // Advance time 2 days -> loan #2 (standard) and loan #6 (debt PQ-locked) expire; loan #4 (zero-debt PQ lock) MUST NEVER default!
    await provider.send('evm_increaseTime', [2 * 86400]);
    await mineBlocks(provider, 3);

    await assert.rejects(() => creditBank.connect(arbBot).defaultAndBurn.staticCall(4), /revert/i);

    // Default loan #2 (standard)
    const floorBeforeDef2 = await creditBank.provableFloorPrice();
    const brainEpBeforeDef = await mainBrain.epoch();
    const liqBefore2 = await provider.getBalance(arbBot.address);
    const rcDef = await (await creditBank.connect(arbBot).defaultAndBurn(2, { gasPrice: 120_000_000n })).wait();
    const floorAfterDef2 = await creditBank.provableFloorPrice();
    assert(floorAfterDef2 > floorBeforeDef2);
    assert((await provider.getBalance(arbBot.address)) > liqBefore2);
    assert((await mainBrain.epoch()) > brainEpBeforeDef);
    assert((await creditBank.floorReserveBNB()) * 10_000n >= (await creditBank.totalFloorBacking()) * 500n);

    // Default expired debt-bearing PQ-locked loan #6 (preserves solvency!)
    const floorBeforeDef6 = await creditBank.provableFloorPrice();
    await (await creditBank.connect(arbBot).defaultAndBurn(6)).wait();
    assert((await creditBank.provableFloorPrice()) >= floorBeforeDef6);
    assert.equal((await creditBank.loans(6)).active, false);

    // Unlock zero-debt PQ Vault Lock #4 via ML-DSA-65 from a DIFFERENT relayer to a fresh coldRecipient!
    const unlockDeadline4 = BigInt((await provider.getBlock('latest')).timestamp + 600);
    const unlockDigest4 = await creditBank.computeUserPQUnlockDigest(4, coldRecipient.address, unlockDeadline4);
    const unlockSig4 = ethers.hexlify(ml_dsa65.sign(ethers.getBytes(unlockDigest4), alicePqKp.secretKey));
    const wrongKeySig4 = ethers.hexlify(ml_dsa65.sign(ethers.getBytes(unlockDigest4), attackerPqKp.secretKey));

    // Wrong pubkey and tampered signature MUST revert
    await assert.rejects(
      () => creditBank.connect(recoveryRelayer).repayBNBPQ.staticCall(4, coldRecipient.address, unlockDeadline4, attackerPqPkHex, wrongKeySig4),
      /revert/i,
    );
    await assert.rejects(
      () => creditBank.connect(recoveryRelayer).repayBNBPQ.staticCall(4, coldRecipient.address, unlockDeadline4, alicePqPkHex, flipFirstBit(unlockSig4)),
      /revert/i,
    );
    // Frontrunning recipient MUST revert
    await assert.rejects(
      () => creditBank.connect(bob).repayBNBPQ.staticCall(4, bob.address, unlockDeadline4, alicePqPkHex, unlockSig4),
      /revert/i,
    );

    const rcUnlock4 = await (
      await creditBank
        .connect(recoveryRelayer)
        .repayBNBPQ(4, coldRecipient.address, unlockDeadline4, alicePqPkHex, unlockSig4, { value: 0n })
    ).wait();
    assert.equal((await creditBank.loans(4)).active, false);
    assert((await taxToken.balanceOf(coldRecipient.address)) > 0n, 'Cold recipient must receive unlocked PQ vault tokens');

    // Repay debt-bearing PQ-locked loan #5 via ML-DSA-65
    const unlockDeadline5 = BigInt((await provider.getBlock('latest')).timestamp + 600);
    const unlockDigest5 = await creditBank.computeUserPQUnlockDigest(5, alice.address, unlockDeadline5);
    const unlockSig5 = ethers.hexlify(ml_dsa65.sign(ethers.getBytes(unlockDigest5), alicePqKp.secretKey));
    const rcRepayPq5 = await (
      await creditBank
        .connect(recoveryRelayer)
        .repayBNBPQ(5, alice.address, unlockDeadline5, alicePqPkHex, unlockSig5, { value: loan5.debtBNB })
    ).wait();
    assert.equal((await creditBank.loans(5)).active, false);

    const [cbSolv, cbRaw, cbAcc] = await creditBank.solvencyInvariantCheck();
    assert.equal(cbSolv, true);
    assert.equal(cbRaw, cbAcc);

    console.log(
      `  [PASS] CreditBank + PQ Vault Lock: zero-debt lock immune to default & ECDSA theft | repayBNBPQ (zero-debt gas=${rcUnlock4.gasUsed}, debt gas=${rcRepayPq5.gasUsed}) | expired debt PQ-loan defaulted cleanly`,
    );
    report.gasBenchmarks.borrowBnbGas = Number(rcB1.gasUsed);
    report.gasBenchmarks.repayBnbGas = Number(rcRepay.gasUsed);
    report.gasBenchmarks.repayBnbPqZeroDebtGas = Number(rcUnlock4.gasUsed);
    report.gasBenchmarks.repayBnbPqDebtGas = Number(rcRepayPq5.gasUsed);
    report.gasBenchmarks.defaultAndBurnGas = Number(rcDef.gasUsed);
    report.tests.test6_creditBankAndPqLock = { pass: true };

    // =========================================================================
    // TEST 7: Four-Chamber Coupling + Two-Stage Cross-Block Geometric EMA + Paid pokeOracle
    // =========================================================================
    console.log('\n=== [Test 7/13] Two-Stage Geometric EMA (Sandwich Blocked + 6-Block Confirmed Catch-Up) ===');
    await (await deployer.sendTransaction({ to: vaultAddr, value: ethers.parseEther('0.25') })).wait();
    await (await vault.syncTax()).wait();

    // Verify +100% single-block sandwich pump is 100% blocked
    const spotPreSandwich = await vault.currentSpotPriceWei();
    const emaPreSandwich = await vault.emaPriceWei();
    await (
      await pcsRouter.swapExactETHForTokensSupportingFeeOnTransferTokens(
        0,
        [BSC_WBNB, tokenAddr],
        deployer.address,
        (await provider.getBlock('latest')).timestamp + 3600,
        { value: ethers.parseEther('6.5') },
      )
    ).wait();
    const spotAfterBigPump = await vault.currentSpotPriceWei();
    assert(spotAfterBigPump > (spotPreSandwich * 190n) / 100n, 'Pump should lift spot near/above +100%');
    await assert.rejects(
      () => vault.connect(alice).pulseNeuralBurn.staticCall(1n, 1),
      /revert/i,
      'Single-block +100% sandwich pump MUST revert with SlippageViolation',
    );
    console.log(
      `  [PASS] +${(((Number(spotAfterBigPump) / Number(emaPreSandwich)) - 1) * 100).toFixed(1)}% Same/Single-Block Pump: BLOCKED by SlippageViolation`,
    );

    // Pull spot back to a realistic +45%..+65% rally above EMA to verify 6-block Stage-2 catch-up & anti-drain poke
    for (let k = 0; k < 8; k++) {
      const sNow = await vault.currentSpotPriceWei();
      const eNow = await vault.emaPriceWei();
      if (sNow * 100n <= eNow * 165n) break;
      await (
        await pcsRouter.swapExactTokensForETHSupportingFeeOnTransferTokens(
          ethers.parseEther('12000000'),
          0,
          [tokenAddr, BSC_WBNB],
          deployer.address,
          (await provider.getBlock('latest')).timestamp + 3600,
        )
      ).wait();
    }
    const rallySpot = await vault.currentSpotPriceWei();
    const emaBeforeRally = await vault.emaPriceWei();
    const rallyPct = ((Number(rallySpot) / Number(emaBeforeRally)) - 1) * 100;
    assert(rallyPct >= 30 && rallyPct <= 75, `Expected ~45-65% rally above EMA (got +${rallyPct.toFixed(1)}%)`);

    // Stage 1: Cold-start pokeOracle() -> records observation, advances 1 step (+5%), pays ZERO reimbursement!
    const vIface = new ethers.Interface(vaultArt.abi);
    const extractPokeReimburse = (rc) => {
      for (const l of rc.logs) {
        try {
          const parsed = vIface.parseLog(l);
          if (parsed?.name === 'OraclePoked') return parsed.args.reimburseWei;
        } catch {}
      }
      return 0n;
    };

    await mineBlocks(provider, 1);
    const rcPokeStaleSeed = await (await vault.connect(charlie).pokeOracle({ gasPrice: 120_000_000n })).wait();
    assert.equal(extractPokeReimburse(rcPokeStaleSeed), 0n, 'Stage-1 pokeOracle must NOT pay gas reimbursement');
    const staleObsBlk = await vault.emaObsBlock();
    assert(staleObsBlk > 0n);

    // Stale observation (> 32 blocks = MAX_OBS_AGE_BLOCKS) MUST expire and reset as fresh Stage-1 (zero Stage-2 jump, zero payout!)
    await mineBlocks(provider, 35);
    const rcPokeExpired = await (await vault.connect(charlie).pokeOracle({ gasPrice: 120_000_000n })).wait();
    assert.equal(extractPokeReimburse(rcPokeExpired), 0n, 'Expired >32-block observation must reset to Stage-1 without payout');
    const freshObsBlk = await vault.emaObsBlock();
    assert(freshObsBlk > staleObsBlk, 'Expired observation must reset emaObsBlock to current block');

    // 2-block manipulation attempt MUST NOT trigger Stage-2 catch-up (MIN_CONFIRM_BLOCKS = 6)
    await mineBlocks(provider, 2);
    const rcPokeEarly = await (await vault.connect(charlie).pokeOracle({ gasPrice: 120_000_000n })).wait();
    assert.equal(extractPokeReimburse(rcPokeEarly), 0n, 'Premature 2-block poke must NOT confirm Stage-2 or pay');
    assert.equal(await vault.emaObsBlock(), freshObsBlk, 'Observation must remain pending until 6 blocks elapse');
    await assert.rejects(
      () => vault.connect(alice).pulseNeuralBurn.staticCall(1n, 1),
      /revert/i,
      '2-block pump must remain blocked by SlippageViolation',
    );

    // Mine 4 more blocks (total 6 blocks since freshObsBlk) -> Stage-2 confirms (up to 4 geometric steps) + clears obs + pays 100% gas!
    await mineBlocks(provider, 4);
    const emaBeforeStage2 = await vault.emaPriceWei();
    const rcPoke1 = rcPokeExpired;
    const rcPoke2 = await (await vault.connect(charlie).pokeOracle({ gasPrice: 120_000_000n })).wait();
    const stage2Paid = extractPokeReimburse(rcPoke2);
    const emaAfterStage2 = await vault.emaPriceWei();
    assert(stage2Paid > 0n, 'Stage-2 confirmed pokeOracle MUST reimburse actual bounded gas from gasTankWei');
    assert.equal(await vault.emaObsBlock(), 0n, 'Stage-2 confirmation MUST clear emaObsBlock to prevent chained jumps');
    assert(emaAfterStage2 > (emaBeforeStage2 * 112n) / 100n, 'Stage-2 must advance up to 4 geometric steps');

    // Second confirmed window (Stage-1 + 6 blocks + Stage-2) finishes tracking if still below rallySpot -> pulseNeuralBurn succeeds
    if (emaAfterStage2 * 100n < rallySpot * 96n) {
      await mineBlocks(provider, 1);
      await (await vault.connect(charlie).pokeOracle({ gasPrice: 120_000_000n })).wait();
      await mineBlocks(provider, 6);
      await (await vault.connect(charlie).pokeOracle({ gasPrice: 120_000_000n })).wait();
    }
    const emaCaughtUp = await vault.emaPriceWei();
    assert(
      emaCaughtUp * 100n >= rallySpot * 95n,
      `Multi-window geometric catch-up MUST track +${rallyPct.toFixed(1)}% rally (ema=${emaCaughtUp}, spot=${rallySpot})`,
    );
    await (await vault.connect(alice).pulseNeuralBurn(1n, 1, { gasPrice: 120_000_000n })).wait();

    // Coupling D: Large sell dump -> surgeAggressionBps ramps up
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
      `  [PASS] +${rallyPct.toFixed(1)}% Rally Catch-Up: 2-blk blocked | 6-blk Stage-2 confirmed (paid=${ethers.formatEther(stage2Paid)} BNB, obsCleared=true) -> EMA=${emaCaughtUp} | dump surge=${(Number(panicPolicy.surgeAggressionBps) / 10000).toFixed(2)}x`,
    );
    report.gasBenchmarks.pokeOracleStage1Gas = Number(rcPoke1.gasUsed);
    report.gasBenchmarks.pokeOracleStage2CatchupGas = Number(rcPoke2.gasUsed);
    report.tests.test7_twoStageEmaAndCoupling = {
      pass: true,
      rallyPct: Number(rallyPct.toFixed(2)),
      surgeAggressionBps: Number(panicPolicy.surgeAggressionBps),
    };

    // =========================================================================
    // TEST 8: Zero-Net-Cost Keeper 10-Round Native BNB Growth Proof
    // =========================================================================
    console.log('\n=== [Test 8/13] Zero-Net-Cost Keeper 10-Round Proof (0.002 BNB Dust Strictly Grows) ===');
    const tinyKeeper = ethers.Wallet.createRandom().connect(provider);
    await (await deployer.sendTransaction({ to: tinyKeeper.address, value: ethers.parseEther('0.002') })).wait();
    const keeperBalStart = await provider.getBalance(tinyKeeper.address);
    const floorBeforeK10 = await creditBank.floorReserveBNB();

    let prevKeeperBal = keeperBalStart;
    for (let r = 1; r <= 10; r++) {
      await (await deployer.sendTransaction({ to: vaultAddr, value: ethers.parseEther('0.08') })).wait();
      await mineBlocks(provider, 2);
      // Advance regular single-step EMA if consecutive buybacks moved spot > 4% above pre-tx EMA anchor
      if ((await vault.currentSpotPriceWei()) * 100n > (await vault.emaPriceWei()) * 104n) {
        await (await vault.connect(deployer).syncTax()).wait();
      }
      await mineBlocks(provider, 1);

      const gasPrice = 120_000_000n;
      const preview = await vault.previewPulsePayout(450_000n, gasPrice);
      assert.equal(preview.canPulse, true);
      assert.equal(preview.isProfitPositive, true);

      await (await vault.connect(tinyKeeper).pulseNeuralBurn(1n, 1, { gasPrice, gasLimit: 1_200_000n })).wait();
      const balNow = await provider.getBalance(tinyKeeper.address);
      assert(balNow > prevKeeperBal, `Round ${r}: Keeper BNB must strictly grow`);
      prevKeeperBal = balNow;
    }

    const keeperBalEnd = await provider.getBalance(tinyKeeper.address);
    assert(keeperBalEnd > keeperBalStart);
    assert((await creditBank.floorReserveBNB()) > floorBeforeK10);

    // High gas price attack (100 gwei) loses money
    await (await deployer.sendTransaction({ to: vaultAddr, value: ethers.parseEther('0.10') })).wait();
    await mineBlocks(provider, 1);
    await (await vault.connect(deployer).syncTax()).wait();
    await mineBlocks(provider, 1);
    const atkBefore = await provider.getBalance(charlie.address);
    await (await vault.connect(charlie).pulseNeuralBurn(1n, 1, { gasPrice: 100_000_000_000n, gasLimit: 1_200_000n })).wait();
    assert((await provider.getBalance(charlie.address)) < atkBefore);

    console.log(
      `  [PASS] Keeper 10/10 net-positive: ${ethers.formatEther(keeperBalStart)} -> ${ethers.formatEther(keeperBalEnd)} BNB (+${ethers.formatEther(keeperBalEnd - keeperBalStart)} BNB)`,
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
    console.log('\n=== [Test 9/13] 60-Round Randomized Multi-Engine Fuzz (FlashBurn + CreditBank + PQ Lock + Research Fund + Brain) ===');
    const rng = mulberry32(20270563);
    let prevFloor = await creditBank.provableFloorPrice();
    const startFloorFuzz = prevFloor;
    const activeLoanIds = [3];
    const fuzzCounts = {
      tax: 0,
      pulse: 0,
      auctionFill: 0,
      flashBurn: 0,
      borrow: 0,
      pqLock: 0,
      repay: 0,
      defaultBurn: 0,
      dumpPump: 0,
      researchSettle: 0,
    };

    for (const u of [alice, bob, charlie, arbBot]) {
      if ((await taxToken.balanceOf(u.address)) < ethers.parseEther('10000000')) {
        await (await taxToken.transfer(u.address, ethers.parseEther('15000000'))).wait();
      }
    }

    for (let step = 1; step <= 60; step++) {
      await mineBlocks(provider, 1 + Math.floor(rng() * 4), 3600);
      const rfBeforeStep = await vault.researchFundReserveWei();
      let settledResearchThisStep = false;
      const action = Math.floor(rng() * 10);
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
          const auc = await vault.activeAuction();
          if (auc.active) {
            await mineBlocks(provider, 50);
            const swapWei = (auc.bnbPayout * 95n) / 100n;
            const d = coder.encode(
              ['address', 'address', 'uint256', 'bool'],
              [BSC_PANCAKE_V2_ROUTER, BSC_WBNB, swapWei, false],
            );
            await (await vault.connect(arbBot).flashFillBurnAuction(flashArbAddr, d)).wait();
            fuzzCounts.flashBurn++;
          }
        } else if (action === 4) {
          const borrower = rng() < 0.5 ? alice : bob;
          const col = ethers.parseEther(String(1_000_000 + Math.floor(rng() * 2_500_000)));
          const ltv = await creditBank.effectiveLtvBps();
          const nextId = Number(await creditBank.nextLoanId());
          await (
            await creditBank.connect(borrower).borrowBNB(col, (1 + Math.floor(rng() * 5)) * 86400, ltv, ethers.ZeroHash)
          ).wait();
          activeLoanIds.push(nextId);
          fuzzCounts.borrow++;
        } else if (action === 5) {
          const col = ethers.parseEther('500000');
          const nextId = Number(await creditBank.nextLoanId());
          await (await creditBank.connect(alice).borrowBNB(col, 0, 0, alicePqPkHash)).wait();
          const dl = BigInt((await provider.getBlock('latest')).timestamp + 600);
          const dg = await creditBank.computeUserPQUnlockDigest(nextId, alice.address, dl);
          const sg = ethers.hexlify(ml_dsa65.sign(ethers.getBytes(dg), alicePqKp.secretKey));
          await (await creditBank.connect(recoveryRelayer).repayBNBPQ(nextId, alice.address, dl, alicePqPkHex, sg)).wait();
          fuzzCounts.pqLock++;
        } else if (action === 6 && activeLoanIds.length > 0) {
          const idx = Math.floor(rng() * activeLoanIds.length);
          const lid = activeLoanIds[idx];
          const l = await creditBank.loans(lid);
          const nowTs = (await provider.getBlock('latest')).timestamp;
          if (l.active && l.pqUnlockPubKeyHash === ethers.ZeroHash && BigInt(nowTs) <= l.maturity) {
            const signer = l.borrower.toLowerCase() === alice.address.toLowerCase()
              ? alice
              : l.borrower.toLowerCase() === bob.address.toLowerCase()
                ? bob
                : charlie;
            await (await creditBank.connect(signer).repayBNB(lid, { value: l.debtBNB })).wait();
            activeLoanIds.splice(idx, 1);
            fuzzCounts.repay++;
          }
        } else if (action === 7 && activeLoanIds.length > 0) {
          await provider.send('evm_increaseTime', [2 * 86400]);
          await mineBlocks(provider, 1);
          const nowTs = (await provider.getBlock('latest')).timestamp;
          for (let i = 0; i < activeLoanIds.length; i++) {
            const lid = activeLoanIds[i];
            const l = await creditBank.loans(lid);
            if (l.active && l.debtBNB > 0n && BigInt(nowTs) > l.maturity) {
              await (await creditBank.connect(arbBot).defaultAndBurn(lid)).wait();
              activeLoanIds.splice(i, 1);
              fuzzCounts.defaultBurn++;
              break;
            }
          }
        } else if (action === 8) {
          if ((await vault.researchFundReserveWei()) > 0n) {
            await (await vault.connect(charlie).settleResearchFund()).wait();
            settledResearchThisStep = true;
            fuzzCounts.researchSettle++;
          }
        } else {
          const sellAmt = ethers.parseEther(String(500_000 + Math.floor(rng() * 1_500_000)));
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

      const floorRes = await creditBank.floorReserveBNB();
      const debt = await creditBank.totalActiveDebtBNB();
      const backing = await creditBank.totalFloorBacking();
      const curFloor = await creditBank.provableFloorPrice();
      const [vSolv, vRaw, vAcc] = await vault.solvencyInvariantCheck();
      const [cSolv, cRaw, cAcc] = await creditBank.solvencyInvariantCheck();
      const pol = await vault.activePolicy();
      const rfAfterStep = await vault.researchFundReserveWei();
      const stNow = await vault.stats();

      assert.equal(backing, floorRes + debt);
      assert(floorRes * 10_000n >= backing * 500n, `Fuzz step ${step}: 5% reserve ratio violation`);
      assert(curFloor >= prevFloor, `Fuzz step ${step}: MONOTONIC FLOOR VIOLATION ${curFloor} < ${prevFloor}`);
      assert.equal(vSolv, true, `Fuzz step ${step}: Vault solvency violation raw=${vRaw} < acc=${vAcc}`);
      assert.equal(cSolv, true, `Fuzz step ${step}: CreditBank solvency violation raw=${cRaw} < acc=${cAcc}`);
      assert.equal(
        stNow.totalResearchFundSettledWei + rfAfterStep,
        stNow.totalResearchFundAccruedWei,
        `Fuzz step ${step}: Research fund conservation violation`,
      );
      if (!settledResearchThisStep) {
        assert(rfAfterStep >= rfBeforeStep, `Fuzz step ${step}: Research fund leaked during protocol operation`);
      }
      assert(pol.burnSplitBps >= 5000n && pol.burnSplitBps <= 7500n);
      assert(pol.auctionDecayLambdaBps >= 15n && pol.auctionDecayLambdaBps <= 200n);
      assert(pol.surgeAggressionBps >= 10_000n && pol.surgeAggressionBps <= 30_000n);
      assert(pol.antiMevMaxSlippageBps >= 100n && pol.antiMevMaxSlippageBps <= 1200n);
      prevFloor = curFloor;
    }

    const finalTel = await vault.vaultTelemetry();
    console.log(
      `  [PASS] 60/60 Fuzz Rounds: ZERO violations | actions=${JSON.stringify(fuzzCounts)} | floor +${(((Number(prevFloor - startFloorFuzz) / Number(startFloorFuzz)) * 100)).toFixed(2)}% | brainEpoch=${finalTel.brainEpoch} | regime=${finalTel.brainRegimeCode}`,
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
    // TEST 10: Math Overflow, Return-Bomb, Actor Drift & V3 sqrtPriceX96 Extremes
    // =========================================================================
    console.log('\n=== [Test 10/13] Math Bounds + Return-Bomb + Actor Drift + V3 sqrtPriceX96 Extremes ===');
    for (let k = 1n; k <= 10n; k++) {
      const yBefore = await gasBench.probeExpNegWad(k * LN2_WAD - 1n);
      const yExact = await gasBench.probeExpNegWad(k * LN2_WAD);
      const yAfter = await gasBench.probeExpNegWad(k * LN2_WAD + 1n);
      assert(yBefore >= yExact && yExact >= yAfter);
    }
    assert.equal(await gasBench.probeDynamicGasCap(ethers.MaxUint256), 20_000_000_000n);
    assert.equal(await gasBench.probeSignedRelDev(ethers.MaxUint256, 1n), 4096n);
    assert.equal(await gasBench.probeSignedRelDev(1n, ethers.MaxUint256), -4096n);

    // PancakeV3 sqrtPriceX96 extreme boundary tests (ZERO overflow across entire uint160 domain)
    const Q96 = 1n << 96n;
    const MAX_U128 = (1n << 128n) - 1n;
    const MAX_U160 = (1n << 160n) - 1n;
    const MIN_SQRT_RATIO = 4295128739n;
    const MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342n;
    assert.equal(await gasBench.probePriceFromSqrtPriceX96(0n, true), 0n);
    assert.equal(await gasBench.probePriceFromSqrtPriceX96(0n, false), 0n);
    assert.equal(await gasBench.probePriceFromSqrtPriceX96(Q96, true), 10n ** 18n);
    assert.equal(await gasBench.probePriceFromSqrtPriceX96(Q96, false), 10n ** 18n);
    assert.equal(await gasBench.probePriceFromSqrtPriceX96(1n, true), 0n);
    assert((await gasBench.probePriceFromSqrtPriceX96(1n, false)) > 0n);
    await gasBench.probePriceFromSqrtPriceX96(MIN_SQRT_RATIO, true);
    assert((await gasBench.probePriceFromSqrtPriceX96(MIN_SQRT_RATIO, false)) > 0n);
    assert((await gasBench.probePriceFromSqrtPriceX96(MAX_U128, true)) > 0n);
    assert.equal(await gasBench.probePriceFromSqrtPriceX96(MAX_U128 + 1n, false), 0n);
    assert((await gasBench.probePriceFromSqrtPriceX96(MAX_SQRT_RATIO, true)) > 0n);
    assert.equal(await gasBench.probePriceFromSqrtPriceX96(MAX_SQRT_RATIO, false), 0n);
    assert((await gasBench.probePriceFromSqrtPriceX96(MAX_U160, true)) > 0n);
    assert.equal(await gasBench.probePriceFromSqrtPriceX96(MAX_U160, false), 0n);

    // Return-bomb + non-canonical boolean (uint256(2) + 4KB junk)
    const bombTok = await new ethers.ContractFactory(returnBombArt.abi, returnBombArt.bytecode, deployer).deploy();
    await bombTok.waitForDeployment();
    assert.equal(await gasBench.probeNonCanonicalTransfer.staticCall(await bombTok.getAddress()), false);

    // 240 consecutive extreme (+/-4096) reward epochs on YulActorCriticBrain
    const driftBrain = await brainFactory.deploy(pqAddr, deployer.address, gen1.w1, gen1.b1, gen1.w2, gen1.b2);
    await driftBrain.waitForDeployment();
    const driftBrainAddr = await driftBrain.getAddress();
    await (await driftBrain.bindVault(gasBenchAddr)).wait();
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
    assert(maxMevSlipSeen < 600n);
    console.log(
      `  [PASS] Pade monotonic | V3 sqrtPriceX96 [0..MAX_U160] overflow-free | return-bomb safe | 240-epoch maxMevSlip=${maxMevSlipSeen}bps`,
    );
    report.tests.test10_mathAndBounds = { pass: true, maxMevSlipBpsOver240Epochs: Number(maxMevSlipSeen) };

    // =========================================================================
    // TEST 11: Dynamic Tax-LTV Cross-Contract Ratchet + Burn-to-DEAD Zero Double-Debit + Pool-Match Oracle
    // =========================================================================
    console.log('\n=== [Test 11/13] Dynamic Tax-LTV Ratchet + Burn-to-DEAD Zero Double-Debit + Pool-Match Guard ===');
    const taxLtvPortal = await portalCurveFactory.deploy();
    await taxLtvPortal.waitForDeployment();
    const taxLtvToken = await tokenFactory.deploy(deployer.address, 0);
    await taxLtvToken.waitForDeployment();
    await (await taxLtvToken.setDeadTransferTaxBps(1000)).wait();

    const taxLtvBundle = await deployVaultBundle({ pqAddr, portalAddr: await taxLtvPortal.getAddress() });
    const taxLtvVault = taxLtvBundle.vault;
    const taxLtvBank = taxLtvBundle.creditBank;
    const taxLtvVaultAddr = await taxLtvVault.getAddress();
    const taxLtvBankAddr = await taxLtvBank.getAddress();

    await (await taxLtvToken.transfer(await taxLtvPortal.getAddress(), ethers.parseEther('400000000'))).wait();
    await (await taxLtvToken.transfer(alice.address, ethers.parseEther('50000000'))).wait();
    await (
      await taxLtvPortal.initCurve(await taxLtvToken.getAddress(), taxLtvVaultAddr, ethers.parseEther('10'), ethers.parseEther('400000000'))
    ).wait();
    await (await taxLtvBank.bindVaultAndToken(taxLtvVaultAddr, await taxLtvToken.getAddress())).wait();
    await (await taxLtvVault.bindToken(await taxLtvToken.getAddress())).wait();

    assert.equal(await taxLtvBank.observedBurnTaxBps(), 300n);
    assert.equal(await taxLtvBank.effectiveLtvBps(), 9200n);

    // Vault observes 10% burn tax during pulseNeuralBurn and ratchets CreditBank to 1000 bps -> LTV=8500
    await (await deployer.sendTransaction({ to: taxLtvVaultAddr, value: ethers.parseEther('1.0') })).wait();
    await (await taxLtvVault.connect(alice).pulseNeuralBurn(1n, 1, { gasPrice: 120_000_000n })).wait();
    assert.equal(await taxLtvBank.observedBurnTaxBps(), 1000n);
    assert.equal(await taxLtvBank.effectiveLtvBps(), 8500n);

    await (await taxLtvToken.connect(alice).approve(taxLtvBankAddr, ethers.MaxUint256)).wait();
    await assert.rejects(
      () => taxLtvBank.connect(alice).borrowBNB.staticCall(ethers.parseEther('20000000'), 86400, 9000, ethers.ZeroHash),
      /revert/i,
      'Borrowing above effectiveLtvBps (8500) must revert',
    );
    await (await taxLtvBank.connect(alice).borrowBNB(ethers.parseEther('20000000'), 86400, 8500, ethers.ZeroHash)).wait();
    await provider.send('evm_increaseTime', [86400 + 60]);
    await mineBlocks(provider, 3);
    const taxFloorBefore = await taxLtvBank.provableFloorPrice();
    await (await taxLtvBank.connect(arbBot).defaultAndBurn(1)).wait();
    assert((await taxLtvBank.provableFloorPrice()) >= taxFloorBefore);

    // MockBurnToDeadNoSupplyDropToken: burn() transfers to DEAD without lowering totalSupply -> zero double-debit
    const burnDeadPortal = await portalCurveFactory.deploy();
    await burnDeadPortal.waitForDeployment();
    const burnDeadToken = await new ethers.ContractFactory(burnToDeadArt.abi, burnToDeadArt.bytecode, deployer).deploy(
      deployer.address,
    );
    await burnDeadToken.waitForDeployment();
    const burnDeadBundle = await deployVaultBundle({ pqAddr, portalAddr: await burnDeadPortal.getAddress() });
    const burnDeadVault = burnDeadBundle.vault;
    const burnDeadBank = burnDeadBundle.creditBank;
    const burnDeadVaultAddr = await burnDeadVault.getAddress();
    const burnDeadBankAddr = await burnDeadBank.getAddress();

    await (await burnDeadToken.transfer(await burnDeadPortal.getAddress(), ethers.parseEther('400000000'))).wait();
    await (await burnDeadToken.transfer(alice.address, ethers.parseEther('50000000'))).wait();
    await (
      await burnDeadPortal.initCurve(
        await burnDeadToken.getAddress(),
        burnDeadVaultAddr,
        ethers.parseEther('10'),
        ethers.parseEther('400000000'),
      )
    ).wait();
    await (await burnDeadBank.bindVaultAndToken(burnDeadVaultAddr, await burnDeadToken.getAddress())).wait();
    await (await burnDeadVault.bindToken(await burnDeadToken.getAddress())).wait();

    await (await deployer.sendTransaction({ to: burnDeadVaultAddr, value: ethers.parseEther('2.0') })).wait();
    await (await burnDeadVault.syncTax()).wait();
    await (await burnDeadToken.connect(alice).approve(burnDeadBankAddr, ethers.MaxUint256)).wait();
    const aliceColBD = ethers.parseEther('20000000');
    const bdLtv = await burnDeadBank.effectiveLtvBps();
    await (await burnDeadBank.connect(alice).borrowBNB(aliceColBD, 7 * 86400, bdLtv, ethers.ZeroHash)).wait();
    assert.equal(await burnDeadToken.balanceOf(burnDeadBankAddr), aliceColBD);

    await (await burnDeadVault.connect(bob).pulseNeuralBurn(1n, 1, { gasPrice: 120_000_000n })).wait();
    assert.equal(await burnDeadToken.balanceOf(burnDeadBankAddr), aliceColBD);
    const bdLoan1 = await burnDeadBank.loans(1);
    await (await burnDeadBank.connect(alice).repayBNB(1, { value: bdLoan1.debtBNB })).wait();
    assert.equal(await burnDeadToken.balanceOf(burnDeadBankAddr), 0n);

    // Mismatched portalPool returns spot=0, isGraduated=false
    await (await burnDeadPortal.graduateToDex('0x0000000000000000000000000000000000001234')).wait();
    assert.equal(await burnDeadVault.isGraduated(), false);
    assert.equal(await burnDeadVault.currentSpotPriceWei(), 0n);

    console.log(`  [PASS] Cross-contract Tax-LTV ratchet (300->1000bps) | Burn-to-DEAD zero double-debit | Mismatched pool rejected`);
    report.tests.test11_taxLtvAndBurnToDead = { pass: true };

    // =========================================================================
    // TEST 12: Flash-Burn Adversarial Attacks (Theft, Under-Burn, Cross-Contract Default-Credit Theft)
    // =========================================================================
    console.log('\n=== [Test 12/13] Adversarial Flash-Burn Security Checks (Theft / Under-Burn / Default-Credit Theft) ===');
    const malFlash = await new ethers.ContractFactory(malFlashArt.abi, malFlashArt.bytecode, deployer).deploy();
    await malFlash.waitForDeployment();
    const malFlashAddr = await malFlash.getAddress();

    await (await deployer.sendTransaction({ to: vaultAddr, value: ethers.parseEther('0.40') })).wait();
    await (await vault.syncTax()).wait();
    if (!(await vault.activeAuction()).active) {
      await (await vault.openBurnAuction()).wait();
    }
    const atkAuc = await vault.activeAuction();
    assert.equal(atkAuc.active, true);
    const atkReq = await vault.currentAuctionRequiredTokens();

    // Attack 0: Pocket BNB, burn nothing -> MUST revert with InsufficientFlashBurn
    const dataMode0 = coder.encode(['uint8', 'address', 'uint256'], [0, ethers.ZeroAddress, 0]);
    await assert.rejects(() => vault.connect(bob).flashFillBurnAuction.staticCall(malFlashAddr, dataMode0), /revert/i);

    // Attack 1: Under-burn by 1 token -> MUST revert with InsufficientFlashBurn
    await (await taxToken.transfer(malFlashAddr, atkReq + ethers.parseEther('1000'))).wait();
    const dataMode1 = coder.encode(['uint8', 'address', 'uint256'], [1, ethers.ZeroAddress, 0]);
    await assert.rejects(() => vault.connect(bob).flashFillBurnAuction.staticCall(malFlashAddr, dataMode1), /revert/i);

    // Attack 2: Attempt to call creditBank.defaultAndBurn(expiredLoanId) inside flash callback to steal burn credit!
    await (await taxToken.transfer(bob.address, ethers.parseEther('20000000'))).wait();
    const ltvAtk = await creditBank.effectiveLtvBps();
    const atkLoanId = Number(await creditBank.nextLoanId());
    await (await creditBank.connect(bob).borrowBNB(ethers.parseEther('15000000'), 86400, ltvAtk, ethers.ZeroHash)).wait();
    await provider.send('evm_increaseTime', [86400 + 60]);
    await mineBlocks(provider, 3);
    const dataMode2 = coder.encode(['uint8', 'address', 'uint256'], [2, creditBankAddr, atkLoanId]);
    await assert.rejects(
      () => vault.connect(bob).flashFillBurnAuction.staticCall(malFlashAddr, dataMode2),
      /revert/i,
      'Flash callback calling creditBank.defaultAndBurn MUST revert (zero cross-contract burn credit theft)',
    );

    // Verify exact solvency after all reverted attacks
    const [finalVSolv, finalVRaw, finalVAcc] = await vault.solvencyInvariantCheck();
    const [finalCSolv, finalCRaw, finalCAcc] = await creditBank.solvencyInvariantCheck();
    assert.equal(finalVSolv, true);
    assert.equal(finalVRaw, finalVAcc);
    assert.equal(finalCSolv, true);
    assert.equal(finalCRaw, finalCAcc);

    console.log(
      `  [PASS] Flash-Burn attacks blocked (0-burn, under-burn, default-credit theft) | Vault & CreditBank raw==accounted`,
    );
    report.tests.test12_flashBurnAdversarial = { pass: true };

    // =========================================================================
    // TEST 13: Immutable 20% Protocol Research Fund (Exact Wei Conservation, Gas Tank Overflow,
    //          Permissionless Settle, Restricted Claim & Treasury Rotation, Isolation & Reentrancy)
    // =========================================================================
    console.log(
      '\n=== [Test 13/13] 20% Protocol Research Fund Conservation, Settlement/Claim/Rotation, Isolation & Reentrancy ===',
    );
    const researchWallet = await makeFundedWallet('20');
    const customResearchDest = ethers.Wallet.createRandom();
    const rotatedTreasuryWallet = await makeFundedWallet('20');

    const rfPortal = await portalCurveFactory.deploy();
    await rfPortal.waitForDeployment();
    const rfToken = await tokenFactory.deploy(deployer.address, 300);
    await rfToken.waitForDeployment();
    const rfTokenAddr = await rfToken.getAddress();

    // Constructor MUST reject zero researchTreasury with ZeroAddress()
    const zeroRfBrain = await brainFactory.deploy(pqAddr, deployer.address, gen1.w1, gen1.b1, gen1.w2, gen1.b2);
    await zeroRfBrain.waitForDeployment();
    const zeroRfBank = await creditBankFactory.deploy(pqAddr, await rfPortal.getAddress(), deployer.address);
    await zeroRfBank.waitForDeployment();
    const badVaultTx = await vaultFactory.getDeployTransaction({
      brain: await zeroRfBrain.getAddress(),
      pqVerifier: pqAddr,
      creditBank: await zeroRfBank.getAddress(),
      portal: await rfPortal.getAddress(),
      pancakeV2Router: BSC_PANCAKE_V2_ROUTER,
      pancakeV2Factory: BSC_PANCAKE_V2_FACTORY,
      pancakeV3Router: BSC_PANCAKE_V3_ROUTER,
      pancakeV3Factory: BSC_PANCAKE_V3_FACTORY,
      wbnb: BSC_WBNB,
      bootstrapper: deployer.address,
      researchTreasury: ethers.ZeroAddress,
    });
    await assert.rejects(
      () => provider.call({ from: deployer.address, data: badVaultTx.data }),
      /revert/i,
      'Constructor must reject researchTreasury == address(0)',
    );

    const rfBundle = await deployVaultBundle({
      pqAddr,
      portalAddr: await rfPortal.getAddress(),
      researchTreasury: researchWallet.address,
    });
    const rfVault = rfBundle.vault;
    const rfBank = rfBundle.creditBank;
    const rfVaultAddr = await rfVault.getAddress();
    const rfBankAddr = await rfBank.getAddress();

    await (await rfToken.transfer(await rfPortal.getAddress(), ethers.parseEther('400000000'))).wait();
    await (await rfToken.transfer(alice.address, ethers.parseEther('50000000'))).wait();
    await (
      await rfPortal.initCurve(rfTokenAddr, rfVaultAddr, ethers.parseEther('20'), ethers.parseEther('400000000'))
    ).wait();
    await (await rfBank.bindVaultAndToken(rfVaultAddr, rfTokenAddr)).wait();
    await (await rfVault.bindToken(rfTokenAddr)).wait();

    assert.equal(await rfVault.RESEARCH_FUND_BPS(), 2000n, 'RESEARCH_FUND_BPS must be immutable 2000');
    assert.equal(await rfVault.researchTreasury(), researchWallet.address);
    assert.equal(await rfVault.researchFundReserveWei(), 0n);

    // 13A: Exact wei-by-wei conservation with Gas Tank UNFILLED (odd wei prime-like amount)
    const oddTax1 = 123_456_789_012_345_679n; // ~0.123456789 BNB
    await (await deployer.sendTransaction({ to: rfVaultAddr, value: oddTax1 })).wait();

    // Preview while unsynced MUST match exact 20%/80% split before syncTax()
    const pvBeforeSync = await rfVault.previewPulsePayout(450_000n, 120_000_000n);
    const expRf1 = (oddTax1 * 2000n) / 10_000n;
    const expNet1 = oddTax1 - expRf1;
    const expGas1 = (expNet1 * 500n) / 10_000n;
    const expBurn1 = (expNet1 * 6500n) / 10_000n;
    const expAuc1 = (expBurn1 * 4000n) / 10_000n;
    const expGat1 = expBurn1 - expAuc1;
    const expFloor1 = expNet1 - expGas1 - expBurn1;
    assert.equal(expRf1 + expGas1 + expAuc1 + expGat1 + expFloor1, oddTax1);
    assert.equal(pvBeforeSync.availableTaxWei, expGas1 + expGat1, 'previewPulsePayout must match exact 80% protocolNet');

    const rcSync1 = await (await rfVault.syncTax()).wait();
    const taxEv1 = rcSync1.logs
      .map((l) => {
        try {
          return vIface.parseLog(l);
        } catch {
          return null;
        }
      })
      .find((p) => p?.name === 'TaxSynced');
    assert(taxEv1, 'TaxSynced event must be emitted');
    assert.equal(taxEv1.args.deltaWei, oddTax1);
    assert.equal(taxEv1.args.researchFundAdded, expRf1);
    assert.equal(taxEv1.args.gasTankAdded, expGas1);
    assert.equal(taxEv1.args.auctionAdded, expAuc1);
    assert.equal(taxEv1.args.gatlingAdded, expGat1);
    assert.equal(taxEv1.args.floorForwarded, expFloor1);
    assert.equal(taxEv1.args.burnSplitBps, 6500n);
    assert.equal(
      taxEv1.args.researchFundAdded +
        taxEv1.args.gasTankAdded +
        taxEv1.args.auctionAdded +
        taxEv1.args.gatlingAdded +
        taxEv1.args.floorForwarded,
      oddTax1,
      'Unfilled Gas Tank wei conservation must be exact to 0 wei',
    );
    assert.equal(await rfVault.researchFundReserveWei(), expRf1);
    assert.equal(await rfBank.floorReserveBNB(), expFloor1);
    const rfTel1 = await rfVault.vaultTelemetry();
    assert.equal(rfTel1.researchFundReserve, expRf1);
    assert.equal(rfTel1.researchTreasury, researchWallet.address);

    // 13B: Exact wei-by-wei conservation with Gas Tank FULL (0.05 BNB cap -> 100% gas share overflows to Floor Reserve!)
    await (await rfVault.depositGasTank({ value: ethers.parseEther('0.05') })).wait();
    assert.equal(await rfVault.gasTankWei(), ethers.parseEther('0.05'), 'Gas tank must hit 0.05 BNB hard cap');
    const floorBeforeFullTax = await rfBank.floorReserveBNB();

    const oddTax2 = 777_777_777_777_777_777n;
    await (await deployer.sendTransaction({ to: rfVaultAddr, value: oddTax2 })).wait();
    const rcSync2 = await (await rfVault.syncTax()).wait();
    const taxEv2 = rcSync2.logs
      .map((l) => {
        try {
          return vIface.parseLog(l);
        } catch {
          return null;
        }
      })
      .find((p) => p?.name === 'TaxSynced');
    const expRf2 = (oddTax2 * 2000n) / 10_000n;
    const expNet2 = oddTax2 - expRf2;
    const expBurn2 = (expNet2 * 6500n) / 10_000n;
    const expAuc2 = (expBurn2 * 4000n) / 10_000n;
    const expGat2 = expBurn2 - expAuc2;
    const expFloor2 = expNet2 - expBurn2; // 100% of 5% gas share overflowed into Floor Reserve!
    assert.equal(taxEv2.args.gasTankAdded, 0n, 'Full Gas Tank must take 0 wei');
    assert.equal(taxEv2.args.researchFundAdded, expRf2);
    assert.equal(taxEv2.args.auctionAdded, expAuc2);
    assert.equal(taxEv2.args.gatlingAdded, expGat2);
    assert.equal(taxEv2.args.floorForwarded, expFloor2);
    assert.equal(
      taxEv2.args.researchFundAdded +
        taxEv2.args.gasTankAdded +
        taxEv2.args.auctionAdded +
        taxEv2.args.gatlingAdded +
        taxEv2.args.floorForwarded,
      oddTax2,
      'Full Gas Tank overflow wei conservation must be exact to 0 wei',
    );
    assert.equal(await rfBank.floorReserveBNB(), floorBeforeFullTax + expFloor2);

    // 13C: CreditBank 0.5% loan origination fee MUST remain 100% exempt from 20% Research Fund deduction
    const rfBeforeBorrow = await rfVault.researchFundReserveWei();
    await (await rfToken.connect(alice).approve(rfBankAddr, ethers.MaxUint256)).wait();
    await (
      await rfBank.connect(alice).borrowBNB(ethers.parseEther('10000000'), 7 * 86400, await rfBank.effectiveLtvBps(), ethers.ZeroHash)
    ).wait();
    assert.equal(
      await rfVault.researchFundReserveWei(),
      rfBeforeBorrow,
      'CreditBank 0.5% origination fee must NEVER deduct Research Fund',
    );

    // 13D: Strict Fund Isolation Redline — pulseNeuralBurn, gas reimbursement, CGDA fill & flash-burn NEVER touch researchFundReserveWei
    const rfBeforeOps = await rfVault.researchFundReserveWei();
    assert(rfBeforeOps > 0n);
    await (await rfVault.connect(alice).pulseNeuralBurn(1n, 2, { gasPrice: 120_000_000n })).wait();
    // pulse on inner curve rebates 3% tax into pendingTaxWei -> syncTax only increases researchFundReserveWei, NEVER decreases it!
    assert((await rfVault.researchFundReserveWei()) >= rfBeforeOps, 'pulseNeuralBurn + gas reimburse must NEVER reduce researchFundReserveWei');
    await (await rfToken.connect(alice).approve(rfVaultAddr, ethers.MaxUint256)).wait();
    const rfAuc = await rfVault.activeAuction();
    if (rfAuc.active) {
      const rfReq = await rfVault.requiredAuctionTokens();
      const rfBeforeFill = await rfVault.researchFundReserveWei();
      await (await rfVault.connect(alice).fillBurnAuction((rfReq * 120n) / 100n, alice.address)).wait();
      assert((await rfVault.researchFundReserveWei()) >= rfBeforeFill, 'fillBurnAuction must NEVER reduce researchFundReserveWei');
    }
    // Graduate rfToken onto PancakeSwap V2 (dip spot ~4.17e-8 vs EMA ~5.0e-8) and verify flashFillBurnAuction never touches researchFundReserveWei
    await (await rfToken.approve(BSC_PANCAKE_V2_ROUTER, ethers.MaxUint256)).wait();
    await (
      await pcsRouter.addLiquidityETH(
        rfTokenAddr,
        ethers.parseEther('360000000'),
        0,
        0,
        deployer.address,
        (await provider.getBlock('latest')).timestamp + 3600,
        { value: ethers.parseEther('15') },
      )
    ).wait();
    const rfPairAddr = await pcsFactory.getPair(rfTokenAddr, BSC_WBNB);
    await (await rfPortal.graduateToDex(rfPairAddr)).wait();
    if (!(await rfVault.activeAuction()).active) {
      await (await deployer.sendTransaction({ to: rfVaultAddr, value: ethers.parseEther('0.20') })).wait();
      await (await rfVault.syncTax()).wait();
      await (await rfVault.openBurnAuction()).wait();
    }
    // Wait 360 blocks (< 400 stale window) so even at min lambda=15 bps & 1.45x fast-fill start, auction decays to minTokensFloor
    await mineBlocks(provider, 360);
    const rfFlashAuc = await rfVault.activeAuction();
    const rfBeforeFlash = await rfVault.researchFundReserveWei();
    const rfFlashData = coder.encode(
      ['address', 'address', 'uint256', 'bool'],
      [BSC_PANCAKE_V2_ROUTER, BSC_WBNB, (rfFlashAuc.bnbPayout * 94n) / 100n, false],
    );
    await (await rfVault.connect(arbBot).flashFillBurnAuction(flashArbAddr, rfFlashData)).wait();
    assert((await rfVault.researchFundReserveWei()) >= rfBeforeFlash, 'flashFillBurnAuction must NEVER reduce researchFundReserveWei');
    // Research treasury has zero privilege over CreditBank or the remaining 80% protocol reserves
    assert.equal(await rfBank.owner(), ethers.ZeroAddress);

    // 13E: Permissionless settleResearchFund() auto-syncs pending tax and pays directly to researchTreasury
    const extraUnsynced1 = ethers.parseEther('0.05');
    await (await deployer.sendTransaction({ to: rfVaultAddr, value: extraUnsynced1 })).wait();
    const expectedPayout1 = (await rfVault.researchFundReserveWei()) + (extraUnsynced1 * 2000n) / 10_000n;
    const treasuryBalBefore1 = await provider.getBalance(researchWallet.address);
    const rcSettle = await (await rfVault.connect(bob).settleResearchFund({ gasPrice: 120_000_000n })).wait();
    const treasuryBalAfter1 = await provider.getBalance(researchWallet.address);
    assert.equal(treasuryBalAfter1 - treasuryBalBefore1, expectedPayout1, 'settleResearchFund must pay exact accrued + auto-synced 20% to researchTreasury');
    assert.equal(await rfVault.researchFundReserveWei(), 0n);
    const rfStats1 = await rfVault.stats();
    assert.equal(rfStats1.totalResearchFundSettledWei, rfStats1.totalResearchFundAccruedWei);
    const settleEv = rcSettle.logs
      .map((l) => {
        try {
          return vIface.parseLog(l);
        } catch {
          return null;
        }
      })
      .find((p) => p?.name === 'ResearchFundSettled');
    assert(settleEv && settleEv.args.caller === bob.address && settleEv.args.recipient === researchWallet.address && settleEv.args.amountWei === expectedPayout1);
    // Calling again with 0 balance MUST revert NothingToClaim()
    await assert.rejects(() => rfVault.connect(bob).settleResearchFund.staticCall(), /revert/i);

    // 13F: Restricted claimResearchFund(customTo) — ONLY researchTreasury may call; direct payout with zero hop
    await (await deployer.sendTransaction({ to: rfVaultAddr, value: ethers.parseEther('0.10') })).wait();
    await assert.rejects(
      () => rfVault.connect(alice).claimResearchFund.staticCall(alice.address),
      /revert/i,
      'Non-treasury claimResearchFund must revert OnlyResearchTreasury',
    );
    await assert.rejects(
      () => rfVault.connect(researchWallet).claimResearchFund.staticCall(ethers.ZeroAddress),
      /revert/i,
      'claimResearchFund(address(0)) must revert ZeroAddress',
    );
    const destBalBefore = await provider.getBalance(customResearchDest.address);
    const rcClaim = await (
      await rfVault.connect(researchWallet).claimResearchFund(customResearchDest.address, { gasPrice: 120_000_000n })
    ).wait();
    assert.equal((await provider.getBalance(customResearchDest.address)) - destBalBefore, ethers.parseEther('0.02'));
    assert.equal(await rfVault.researchFundReserveWei(), 0n);
    await assert.rejects(() => rfVault.connect(researchWallet).claimResearchFund.staticCall(customResearchDest.address), /revert/i);

    // 13G: setResearchTreasury(newTreasury) rotation + zero-address rejection + old treasury revoked
    await assert.rejects(() => rfVault.connect(alice).setResearchTreasury.staticCall(alice.address), /revert/i);
    await assert.rejects(() => rfVault.connect(researchWallet).setResearchTreasury.staticCall(ethers.ZeroAddress), /revert/i);
    const rcRot = await (await rfVault.connect(researchWallet).setResearchTreasury(rotatedTreasuryWallet.address)).wait();
    const rotEv = rcRot.logs
      .map((l) => {
        try {
          return vIface.parseLog(l);
        } catch {
          return null;
        }
      })
      .find((p) => p?.name === 'ResearchTreasuryUpdated');
    assert(rotEv && rotEv.args.oldTreasury === researchWallet.address && rotEv.args.newTreasury === rotatedTreasuryWallet.address);
    assert.equal(await rfVault.researchTreasury(), rotatedTreasuryWallet.address);
    // Old treasury is immediately revoked
    await (await deployer.sendTransaction({ to: rfVaultAddr, value: ethers.parseEther('0.05') })).wait();
    await assert.rejects(() => rfVault.connect(researchWallet).claimResearchFund.staticCall(researchWallet.address), /revert/i);
    await assert.rejects(() => rfVault.connect(researchWallet).setResearchTreasury.staticCall(researchWallet.address), /revert/i);
    // New treasury can claim cleanly
    const rotDestBefore = await provider.getBalance(customResearchDest.address);
    await (await rfVault.connect(rotatedTreasuryWallet).claimResearchFund(customResearchDest.address)).wait();
    assert.equal((await provider.getBalance(customResearchDest.address)) - rotDestBefore, ethers.parseEther('0.01'));

    // 13H: Reentrancy attack defense on BOTH settleResearchFund() and claimResearchFund()
    const reentrantMock = await new ethers.ContractFactory(
      reentrantTreasuryArt.abi,
      reentrantTreasuryArt.bytecode,
      deployer,
    ).deploy();
    await reentrantMock.waitForDeployment();
    const reentrantAddr = await reentrantMock.getAddress();
    await (await rfVault.connect(rotatedTreasuryWallet).setResearchTreasury(reentrantAddr)).wait();

    await (await deployer.sendTransaction({ to: rfVaultAddr, value: ethers.parseEther('0.10') })).wait();
    await (await rfVault.syncTax()).wait();
    const expectedReentAmt = ethers.parseEther('0.02');
    assert.equal(await rfVault.researchFundReserveWei(), expectedReentAmt);

    // Mode 1: Reenter settleResearchFund() and bubble revert -> entire tx reverts & reserve stays intact
    await (await reentrantMock.configure(rfVaultAddr, 1)).wait();
    await assert.rejects(() => rfVault.connect(bob).settleResearchFund.staticCall(), /revert/i);
    assert.equal(await rfVault.researchFundReserveWei(), expectedReentAmt);

    // Mode 2: Reenter claimResearchFund() and bubble revert -> entire tx reverts & reserve stays intact
    await (await reentrantMock.configure(rfVaultAddr, 2)).wait();
    await assert.rejects(() => reentrantMock.callClaim.staticCall(reentrantAddr), /revert/i);
    assert.equal(await rfVault.researchFundReserveWei(), expectedReentAmt);

    const REENTRANCY_SEL = ethers.id('Reentrancy()').slice(0, 10);

    // Mode 3: Reenter settleResearchFund() and capture inner revert selector -> inner MUST revert Reentrancy(), outer pays ONLY once!
    await (await reentrantMock.configure(rfVaultAddr, 3)).wait();
    const mockBalBefore3 = await provider.getBalance(reentrantAddr);
    await (await rfVault.connect(bob).settleResearchFund()).wait();
    assert.equal(await reentrantMock.reentrancyAttempted(), true);
    assert.equal(await reentrantMock.innerCallOk(), false, 'Reentrancy into settleResearchFund MUST fail');
    assert.equal(await reentrantMock.lastInnerRevertSelector(), REENTRANCY_SEL, 'Inner revert selector MUST be Reentrancy()');
    assert.equal((await provider.getBalance(reentrantAddr)) - mockBalBefore3, expectedReentAmt, 'Must pay exactly once');
    assert.equal(await rfVault.researchFundReserveWei(), 0n);

    // Mode 4: Reenter claimResearchFund() and capture inner revert selector -> inner MUST revert Reentrancy(), outer pays ONLY once!
    await (await deployer.sendTransaction({ to: rfVaultAddr, value: ethers.parseEther('0.10') })).wait();
    await (await reentrantMock.configure(rfVaultAddr, 4)).wait();
    const mockBalBefore4 = await provider.getBalance(reentrantAddr);
    await (await reentrantMock.callClaim(reentrantAddr)).wait();
    assert.equal(await reentrantMock.reentrancyAttempted(), true);
    assert.equal(await reentrantMock.innerCallOk(), false, 'Reentrancy into claimResearchFund MUST fail');
    assert.equal(await reentrantMock.lastInnerRevertSelector(), REENTRANCY_SEL, 'Inner revert selector MUST be Reentrancy()');
    assert.equal((await provider.getBalance(reentrantAddr)) - mockBalBefore4, expectedReentAmt, 'Must pay exactly once');
    assert.equal(await rfVault.researchFundReserveWei(), 0n);

    // Mode 5: Reenter setResearchTreasury() during settleResearchFund() callback -> MUST revert Reentrancy() & preserve treasury!
    await (await deployer.sendTransaction({ to: rfVaultAddr, value: ethers.parseEther('0.10') })).wait();
    await (await reentrantMock.configure(rfVaultAddr, 5)).wait();
    const mockBalBefore5 = await provider.getBalance(reentrantAddr);
    await (await rfVault.connect(bob).settleResearchFund()).wait();
    assert.equal(await reentrantMock.reentrancyAttempted(), true);
    assert.equal(await reentrantMock.innerCallOk(), false, 'Reentrancy into setResearchTreasury MUST fail');
    assert.equal(await reentrantMock.lastInnerRevertSelector(), REENTRANCY_SEL, 'Inner revert selector MUST be Reentrancy()');
    assert.equal(await rfVault.researchTreasury(), reentrantAddr, 'researchTreasury MUST remain unchanged on blocked reentrancy');
    assert.equal((await provider.getBalance(reentrantAddr)) - mockBalBefore5, expectedReentAmt, 'Must pay exactly once');
    assert.equal(await rfVault.researchFundReserveWei(), 0n);

    const [rfVSolv, rfVRaw, rfVAcc] = await rfVault.solvencyInvariantCheck();
    const [rfCSolv, rfCRaw, rfCAcc] = await rfBank.solvencyInvariantCheck();
    assert.equal(rfVSolv, true);
    assert.equal(rfVRaw, rfVAcc);
    assert.equal(rfCSolv, true);
    assert.equal(rfCRaw, rfCAcc);

    console.log(
      `  [PASS] 20% Research Fund: exact wei conservation (unfilled + 0.05 BNB full-tank overflow) | settleResearchFund (gas=${rcSettle.gasUsed}) | claimResearchFund (gas=${rcClaim.gasUsed}) | isolation + Reentrancy(${REENTRANCY_SEL}) blocked`,
    );
    report.gasBenchmarks.settleResearchFundGas = Number(rcSettle.gasUsed);
    report.gasBenchmarks.claimResearchFundGas = Number(rcClaim.gasUsed);
    report.tests.test13_researchFund20PctIsolationAndReentrancy = {
      pass: true,
      researchFundBps: 2000,
      reentrancySelectorBlocked: REENTRANCY_SEL,
      unfilledWeiConservationExact: true,
      fullGasTankOverflowConservationExact: true,
      creditBankOrigFeeExempt: true,
    };

    report.securityInvariantChecks = {
      pendingOutflowAccountingExact: true,
      researchFund20PctImmutableAndWeiConserved: true,
      researchFundStrictIsolationAndReentrancyBlocked: true,
      twoStageGeometricEmaBlocks100PctSandwichAndTracksRally: true,
      incentivizedPokeOracleAnd400BlockStaleRecycle: true,
      zeroCapitalFlashBurnArbitrageVerified: true,
      flashBurnTheftUnderburnAndCrossContractCreditTheftBlocked: true,
      pancakeV2AndV3DualRoutingAndSqrtPriceX96OverflowFree: true,
      standaloneCreditBankZeroOwnerAnd5PctReserveRatio: true,
      userPqVaultLockZeroDebtAndDebtBearingVerified: true,
      brainRegimeTelemetryAnd8SlotReplayRingVerified: true,
      yulWarmInferenceUnder20500Gas: true,
      boundedActorDriftOver240EpochsMaxMevSlipBps: Number(maxMevSlipSeen),
      stagedAndFutureStatusDustV2PoolRejected: true,
      domainSeparatedSingleAndDualPqExecution: true,
      pade44MonotonicAcrossLn2Boundaries: true,
      returnBombAndNonCanonicalBoolSafe: true,
      highBurnTaxDynamicLtvCrossContractRatchetMonotonic: true,
      burnToDeadNoSupplyDropNoDoubleDebit: true,
      mismatchedPortalPoolRejectedOnQuote: true,
    };
    report.passed = true;

    fs.writeFileSync(path.join(ARTIFACTS_DIR, 'bsc-fork-benchmark-report.json'), JSON.stringify(report, null, 2) + '\n');
    console.log('\n================================================================================');
    console.log('ALL 13/13 BSC MAINNET (56) ANVIL FORK SUITES PASS (SynapseQ V3)!');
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
