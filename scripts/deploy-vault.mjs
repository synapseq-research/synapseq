#!/usr/bin/env node
/**
 * One-Click Immutable Deployer for SynapseQ V3 (`bsc-neuroquantum-vault-2027`) on BSC Mainnet (56):
 *   1) DualPQHookeVerifier(mlVerifier, slhVerifier, mlPubKeyHash, slhPubKeyHash) [or reuse via --reuse-pq-verifier]
 *   2) YulActorCriticBrain(pqVerifier, bootstrapper, initW1[8], initB1, initW2[5], initB2)
 *   3) SynapseFloorCreditBank(pqVerifier, portal, bootstrapper)
 *   4) NeuroQuantumFlapVaultV3(VaultConfig { ..., researchTreasury }) -> atomically deploys child SynapseUISchema at nonce 1
 *   5) One-time irreversible `brain.bindVault(vault)`
 *   6) Optional (when `--token` is passed): `creditBank.bindVaultAndToken(vault, token)` + `vault.bindToken(token)`
 *
 * Deployment Safety Invariants:
 *  - DEFAULT IS STRICT ZERO-SPEND `--dry-run` (NEVER auto-broadcasts real mainnet tx!).
 *  - Live mainnet broadcast requires BOTH `--live` (or `--broadcast`) AND `--confirm-mainnet`
 *    plus a 0600 `--key-file` or `BSC_PRIVATE_KEY`.
 *  - Dry-run writes `runtime/deployment-v3-dry-run.json` by default so prior live receipts are never clobbered;
 *    live deploy writes `runtime/deployment-v3.json` (0600, ZERO secret keys persisted).
 *  - Uses dynamic BSC gas price `max(eth_gasPrice * 1.2, 0.12 gwei)`.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  ethers,
  BSC,
  ARTIFACTS_DIR,
  DEFAULT_V3_DEPLOYMENT_FILE,
  DEFAULT_V3_DRY_RUN_FILE,
  sanitizeTmpDir,
  isMainEntry,
  parseCliArgs,
  loadArtifact,
  atomicWriteJson,
  BscRpcPool,
  getDynamicBscGasPrice,
  estimateGasWithBuffer,
  loadEvmWallet,
} from './lib/bsc-rpc-pool.mjs';
import {
  DEFAULT_DUAL_PQ_IDENTITY_FILE,
  loadOrCreateDualPqIdentity,
} from './lib/pq-dual-signer.mjs';

sanitizeTmpDir();

export const DEFAULT_WEIGHTS_FILE = path.join(ARTIFACTS_DIR, 'initial-weights.json');
export const EIP170_LIMIT_BYTES = 24_576;

export function assertDeployBroadcastAuthorized(args) {
  const dryRun = Boolean(args['dry-run']);
  const liveRequested = Boolean(args.live || args.broadcast);
  const confirmMainnet = Boolean(args['confirm-mainnet']);

  if (dryRun && liveRequested) {
    throw new Error('Conflicting flags: cannot combine --dry-run with --live / --broadcast');
  }
  if (liveRequested && !confirmMainnet) {
    throw new Error('Refusing live BSC mainnet deploy: BOTH --live (or --broadcast) AND --confirm-mainnet are required');
  }
  return liveRequested && confirmMainnet && !dryRun;
}

export function loadInitialWeights(weightsFile = DEFAULT_WEIGHTS_FILE) {
  const abs = path.resolve(weightsFile);
  if (!fs.existsSync(abs)) {
    throw new Error(`Initial weights file missing: ${abs} (run "node scripts/train-initial-weights.mjs" first)`);
  }
  const parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
  const packed = parsed?.packed || parsed;
  if (!Array.isArray(packed?.w1) || packed.w1.length !== 8 || !Array.isArray(packed?.w2) || packed.w2.length !== 5) {
    throw new Error(`Invalid packed neural weights in ${abs}`);
  }
  if (!packed.b1 || !packed.b2) {
    throw new Error(`Missing b1/b2 biases in ${abs}`);
  }
  return {
    schema: parsed.schema || 'SYNAPSE-Q-V3-WEIGHTS',
    generation: parsed.generation ?? 1,
    packed: {
      w1: packed.w1.map((x) => BigInt(x).toString()),
      w1Hex: packed.w1,
      b1: BigInt(packed.b1).toString(),
      b1Hex: packed.b1,
      w2: packed.w2.map((x) => BigInt(x).toString()),
      w2Hex: packed.w2,
      b2: BigInt(packed.b2).toString(),
      b2Hex: packed.b2,
    },
    benchmarkEval: parsed.benchmarkEval || null,
  };
}

function calibratedDeployGasFallback(runtimeBytes, deployDataBytes, initOverheadGas) {
  return 21_000n + BigInt(deployDataBytes) * 16n + BigInt(runtimeBytes) * 200n + BigInt(initOverheadGas);
}

async function probeDeployGasReadOnly(rpcPool, deployerAddr, deployData, fallbackGas, gasCap = 12_000_000) {
  try {
    const callRes = await rpcPool.call('eth_call', [
      { from: deployerAddr, data: deployData, gas: ethers.toQuantity(gasCap) },
      'latest',
    ]);
    const callOk = typeof callRes.result === 'string' && callRes.result.length > 2;
    const est = await rpcPool.call('eth_estimateGas', [{ from: deployerAddr, data: deployData }]);
    return { gas: BigInt(est.result), measuredLive: true, ethCallOk: callOk };
  } catch (err) {
    return { gas: BigInt(fallbackGas), measuredLive: false, ethCallOk: false, fallbackReason: err?.message || String(err) };
  }
}

export async function verifyReusedPqVerifierOnChain({
  rpcPool,
  pqVerifierAddr,
  pqAbi,
  expectedMlVerifier,
  expectedSlhVerifier,
  expectedMlPubKeyHash,
  expectedSlhPubKeyHash,
}) {
  const addr = ethers.getAddress(pqVerifierAddr);
  const { result: code } = await rpcPool.call('eth_getCode', [addr, 'latest']);
  if (!code || code.length <= 2) {
    throw new Error(`--reuse-pq-verifier ${addr} has no on-chain bytecode`);
  }
  const pqIface = new ethers.Interface(pqAbi);
  const [mlVerRes, slhVerRes, mlHashRes, slhHashRes] = await Promise.all([
    rpcPool.call('eth_call', [{ to: addr, data: pqIface.encodeFunctionData('mlVerifier', []) }, 'latest']),
    rpcPool.call('eth_call', [{ to: addr, data: pqIface.encodeFunctionData('slhVerifier', []) }, 'latest']),
    rpcPool.call('eth_call', [{ to: addr, data: pqIface.encodeFunctionData('mlPubKeyHash', []) }, 'latest']),
    rpcPool.call('eth_call', [{ to: addr, data: pqIface.encodeFunctionData('slhPubKeyHash', []) }, 'latest']),
  ]);
  const onChainMlVerifier = ethers.getAddress(String(pqIface.decodeFunctionResult('mlVerifier', mlVerRes.result)[0]));
  const onChainSlhVerifier = ethers.getAddress(String(pqIface.decodeFunctionResult('slhVerifier', slhVerRes.result)[0]));
  const onChainMlPubKeyHash = String(pqIface.decodeFunctionResult('mlPubKeyHash', mlHashRes.result)[0]).toLowerCase();
  const onChainSlhPubKeyHash = String(pqIface.decodeFunctionResult('slhPubKeyHash', slhHashRes.result)[0]).toLowerCase();

  if (onChainMlVerifier.toLowerCase() !== ethers.getAddress(expectedMlVerifier).toLowerCase()) {
    throw new Error(
      `--reuse-pq-verifier fail-fast: on-chain mlVerifier()=${onChainMlVerifier} != expected ${expectedMlVerifier}`,
    );
  }
  if (onChainSlhVerifier.toLowerCase() !== ethers.getAddress(expectedSlhVerifier).toLowerCase()) {
    throw new Error(
      `--reuse-pq-verifier fail-fast: on-chain slhVerifier()=${onChainSlhVerifier} != expected ${expectedSlhVerifier}`,
    );
  }
  if (onChainMlPubKeyHash !== String(expectedMlPubKeyHash).toLowerCase()) {
    throw new Error(
      `--reuse-pq-verifier fail-fast: on-chain mlPubKeyHash()=${onChainMlPubKeyHash} != --pq-file ${expectedMlPubKeyHash}`,
    );
  }
  if (onChainSlhPubKeyHash !== String(expectedSlhPubKeyHash).toLowerCase()) {
    throw new Error(
      `--reuse-pq-verifier fail-fast: on-chain slhPubKeyHash()=${onChainSlhPubKeyHash} != --pq-file ${expectedSlhPubKeyHash}`,
    );
  }
  return {
    verified: true,
    mlVerifier: onChainMlVerifier,
    slhVerifier: onChainSlhVerifier,
    mlPubKeyHash: onChainMlPubKeyHash,
    slhPubKeyHash: onChainSlhPubKeyHash,
  };
}

export async function runDryRunSimulation({
  rpcPool,
  pqArt,
  brainArt,
  creditBankArt,
  vaultArt,
  uiSchemaArt,
  pqCtorArgs,
  brainCtorArgs,
  creditBankCtorArgs,
  vaultConfigObj,
  deployerAddr,
  reusePqVerifierAddr = null,
  offline = false,
}) {
  const pqIface = new ethers.Interface(pqArt.abi);
  const brainIface = new ethers.Interface(brainArt.abi);
  const creditBankIface = new ethers.Interface(creditBankArt.abi);
  const vaultIface = new ethers.Interface(vaultArt.abi);

  const pqDeployData = pqArt.bytecode + pqIface.encodeDeploy(pqCtorArgs).slice(2);
  const brainDeployData = brainArt.bytecode + brainIface.encodeDeploy(brainCtorArgs).slice(2);
  const creditBankDeployData = creditBankArt.bytecode + creditBankIface.encodeDeploy(creditBankCtorArgs).slice(2);
  const vaultDeployData = vaultArt.bytecode + vaultIface.encodeDeploy([vaultConfigObj]).slice(2);

  // For read-only live gas estimation of SynapseFloorCreditBank (constructor asserts pqVerifier_.code.length > 0),
  // substitute a live code-bearing BSC verifier address ONLY for the read-only gas probe.
  const creditBankProbeArgs = [reusePqVerifierAddr || pqCtorArgs[0], creditBankCtorArgs[1], creditBankCtorArgs[2]];
  const creditBankProbeDeployData = creditBankArt.bytecode + creditBankIface.encodeDeploy(creditBankProbeArgs).slice(2);

  const sizes = {
    DualPQHookeVerifier: {
      creationBytes: (pqArt.bytecode.length - 2) / 2,
      runtimeBytes: (pqArt.deployedBytecode.length - 2) / 2,
      eip170HeadroomBytes: EIP170_LIMIT_BYTES - (pqArt.deployedBytecode.length - 2) / 2,
      withinEip170: (pqArt.deployedBytecode.length - 2) / 2 <= EIP170_LIMIT_BYTES,
    },
    YulActorCriticBrain: {
      creationBytes: (brainArt.bytecode.length - 2) / 2,
      runtimeBytes: (brainArt.deployedBytecode.length - 2) / 2,
      eip170HeadroomBytes: EIP170_LIMIT_BYTES - (brainArt.deployedBytecode.length - 2) / 2,
      withinEip170: (brainArt.deployedBytecode.length - 2) / 2 <= EIP170_LIMIT_BYTES,
    },
    SynapseFloorCreditBank: {
      creationBytes: (creditBankArt.bytecode.length - 2) / 2,
      runtimeBytes: (creditBankArt.deployedBytecode.length - 2) / 2,
      eip170HeadroomBytes: EIP170_LIMIT_BYTES - (creditBankArt.deployedBytecode.length - 2) / 2,
      withinEip170: (creditBankArt.deployedBytecode.length - 2) / 2 <= EIP170_LIMIT_BYTES,
    },
    NeuroQuantumFlapVaultV3: {
      creationBytes: (vaultArt.bytecode.length - 2) / 2,
      runtimeBytes: (vaultArt.deployedBytecode.length - 2) / 2,
      eip170HeadroomBytes: EIP170_LIMIT_BYTES - (vaultArt.deployedBytecode.length - 2) / 2,
      withinEip170: (vaultArt.deployedBytecode.length - 2) / 2 <= EIP170_LIMIT_BYTES,
    },
    SynapseUISchema: {
      creationBytes: (uiSchemaArt.bytecode.length - 2) / 2,
      runtimeBytes: (uiSchemaArt.deployedBytecode.length - 2) / 2,
      eip170HeadroomBytes: EIP170_LIMIT_BYTES - (uiSchemaArt.deployedBytecode.length - 2) / 2,
      withinEip170: (uiSchemaArt.deployedBytecode.length - 2) / 2 <= EIP170_LIMIT_BYTES,
    },
  };

  for (const [name, sz] of Object.entries(sizes)) {
    if (!sz.withinEip170) {
      throw new Error(`EIP-170 limit exceeded for ${name}: ${sz.runtimeBytes} B > ${EIP170_LIMIT_BYTES} B`);
    }
  }

  const deployDataBytes = {
    DualPQHookeVerifier: (pqDeployData.length - 2) / 2,
    YulActorCriticBrain: (brainDeployData.length - 2) / 2,
    SynapseFloorCreditBank: (creditBankDeployData.length - 2) / 2,
    NeuroQuantumFlapVaultV3: (vaultDeployData.length - 2) / 2,
    SynapseUISchema: sizes.SynapseUISchema.creationBytes,
  };

  const fallbackPqGas = reusePqVerifierAddr
    ? 0n
    : calibratedDeployGasFallback(sizes.DualPQHookeVerifier.runtimeBytes, deployDataBytes.DualPQHookeVerifier, 120_000);
  const fallbackBrainGas = calibratedDeployGasFallback(sizes.YulActorCriticBrain.runtimeBytes, deployDataBytes.YulActorCriticBrain, 620_000);
  const fallbackCreditGas = calibratedDeployGasFallback(sizes.SynapseFloorCreditBank.runtimeBytes, deployDataBytes.SynapseFloorCreditBank, 120_000);
  const fallbackVaultGas = calibratedDeployGasFallback(
    sizes.NeuroQuantumFlapVaultV3.runtimeBytes + sizes.SynapseUISchema.runtimeBytes,
    deployDataBytes.NeuroQuantumFlapVaultV3,
    250_000,
  );
  const bindVaultGas = 65_000n;
  const bindCreditBankGas = 95_000n;
  const bindVaultTokenGas = 155_000n;

  const fallbackCoreGas = fallbackPqGas + fallbackBrainGas + fallbackCreditGas + fallbackVaultGas + bindVaultGas;
  const fallbackFullGas = fallbackCoreGas + bindCreditBankGas + bindVaultTokenGas;

  let rpcCheck = {
    reachable: false,
    offline,
    rpcUrl: null,
    blockNumber: null,
    gasPriceWei: '120000000',
    gasPriceGwei: 0.12,
    onChainDeps: null,
    liveProbes: null,
    estGas: {
      DualPQHookeVerifier: fallbackPqGas.toString(),
      YulActorCriticBrain: fallbackBrainGas.toString(),
      SynapseFloorCreditBank: fallbackCreditGas.toString(),
      NeuroQuantumFlapVaultV3_withSynapseUISchema: fallbackVaultGas.toString(),
      bindVault: bindVaultGas.toString(),
      optionalBindVaultAndToken: bindCreditBankGas.toString(),
      optionalVaultBindToken: bindVaultTokenGas.toString(),
      totalCoreDeployGas: fallbackCoreGas.toString(),
      totalWithTokenBindGas: fallbackFullGas.toString(),
    },
    estCoreCostBnb: ethers.formatEther(fallbackCoreGas * 120_000_000n),
    estFullWithTokenBindCostBnb: ethers.formatEther(fallbackFullGas * 120_000_000n),
  };

  if (!offline && rpcPool) {
    try {
      const [blk, gasInfo, mlCode, slhCode, portalCode, v2RouterCode, v3RouterCode, v3FactoryCode, reusePqCode] = await Promise.all([
        rpcPool.getLatestBlockMonotonic(),
        getDynamicBscGasPrice(rpcPool),
        rpcPool.call('eth_getCode', [pqCtorArgs[0], 'latest']),
        rpcPool.call('eth_getCode', [pqCtorArgs[1], 'latest']),
        rpcPool.call('eth_getCode', [vaultConfigObj.portal, 'latest']),
        rpcPool.call('eth_getCode', [vaultConfigObj.pancakeV2Router, 'latest']),
        rpcPool.call('eth_getCode', [vaultConfigObj.pancakeV3Router, 'latest']),
        rpcPool.call('eth_getCode', [vaultConfigObj.pancakeV3Factory, 'latest']),
        reusePqVerifierAddr ? rpcPool.call('eth_getCode', [reusePqVerifierAddr, 'latest']) : Promise.resolve(null),
      ]);

      const onChainDeps = {
        mlVerifierHasCode: typeof mlCode.result === 'string' && mlCode.result.length > 2,
        slhVerifierHasCode: typeof slhCode.result === 'string' && slhCode.result.length > 2,
        portalHasCode: typeof portalCode.result === 'string' && portalCode.result.length > 2,
        pancakeV2RouterHasCode: typeof v2RouterCode.result === 'string' && v2RouterCode.result.length > 2,
        pancakeV3RouterHasCode: typeof v3RouterCode.result === 'string' && v3RouterCode.result.length > 2,
        pancakeV3FactoryHasCode: typeof v3FactoryCode.result === 'string' && v3FactoryCode.result.length > 2,
        ...(reusePqVerifierAddr
          ? { reusedPqVerifierHasCode: typeof reusePqCode?.result === 'string' && reusePqCode.result.length > 2 }
          : {}),
      };

      const [pqProbe, brainProbe, creditProbe, vaultProbe] = await Promise.all([
        reusePqVerifierAddr
          ? Promise.resolve({
              gas: 0n,
              measuredLive: true,
              ethCallOk: typeof reusePqCode?.result === 'string' && reusePqCode.result.length > 2,
              reused: true,
            })
          : probeDeployGasReadOnly(rpcPool, deployerAddr, pqDeployData, fallbackPqGas, 6_000_000),
        probeDeployGasReadOnly(rpcPool, deployerAddr, brainDeployData, fallbackBrainGas, 10_000_000),
        probeDeployGasReadOnly(rpcPool, deployerAddr, creditBankProbeDeployData, fallbackCreditGas, 8_000_000),
        probeDeployGasReadOnly(rpcPool, deployerAddr, vaultDeployData, fallbackVaultGas, 12_000_000),
      ]);

      const totalCoreDeployGas = pqProbe.gas + brainProbe.gas + creditProbe.gas + vaultProbe.gas + bindVaultGas;
      const totalWithTokenBindGas = totalCoreDeployGas + bindCreditBankGas + bindVaultTokenGas;

      rpcCheck = {
        reachable: true,
        offline: false,
        rpcUrl: blk.url,
        blockNumber: blk.blockNumber,
        liveGasPriceWei: gasInfo.liveGasPriceWei.toString(),
        gasPriceWei: gasInfo.gasPriceWei.toString(),
        gasPriceGwei: Number(gasInfo.gasPriceWei) / 1e9,
        onChainDeps,
        liveProbes: {
          DualPQHookeVerifier: {
            measuredLive: pqProbe.measuredLive,
            ethCallOk: pqProbe.ethCallOk,
            ...(pqProbe.reused ? { reused: true } : {}),
          },
          YulActorCriticBrain: { measuredLive: brainProbe.measuredLive, ethCallOk: brainProbe.ethCallOk },
          SynapseFloorCreditBank: { measuredLive: creditProbe.measuredLive, ethCallOk: creditProbe.ethCallOk },
          NeuroQuantumFlapVaultV3_withSynapseUISchema: {
            measuredLive: vaultProbe.measuredLive,
            ethCallOk: vaultProbe.ethCallOk,
          },
        },
        estGas: {
          DualPQHookeVerifier: pqProbe.gas.toString(),
          YulActorCriticBrain: brainProbe.gas.toString(),
          SynapseFloorCreditBank: creditProbe.gas.toString(),
          NeuroQuantumFlapVaultV3_withSynapseUISchema: vaultProbe.gas.toString(),
          bindVault: bindVaultGas.toString(),
          optionalBindVaultAndToken: bindCreditBankGas.toString(),
          optionalVaultBindToken: bindVaultTokenGas.toString(),
          totalCoreDeployGas: totalCoreDeployGas.toString(),
          totalWithTokenBindGas: totalWithTokenBindGas.toString(),
        },
        estCoreCostBnb: ethers.formatEther(totalCoreDeployGas * gasInfo.gasPriceWei),
        estFullWithTokenBindCostBnb: ethers.formatEther(totalWithTokenBindGas * gasInfo.gasPriceWei),
        estCoreCostAtLiveGasBnb: ethers.formatEther(totalCoreDeployGas * gasInfo.liveGasPriceWei),
        estFullAtLiveGasBnb: ethers.formatEther(totalWithTokenBindGas * gasInfo.liveGasPriceWei),
      };
    } catch (err) {
      rpcCheck.rpcWarning = `RPC unreachable during dry-run (${err?.message || err}); verified artifacts & calldata offline`;
    }
  }

  return {
    sizes,
    deployDataBytes,
    rpcCheck,
  };
}

export async function runDeployVault(argv = process.argv.slice(2)) {
  sanitizeTmpDir();
  const args = parseCliArgs(argv);
  const isLive = assertDeployBroadcastAuthorized(args);
  const offline = Boolean(args.offline);
  const defaultOutPath = isLive ? DEFAULT_V3_DEPLOYMENT_FILE : DEFAULT_V3_DRY_RUN_FILE;
  const outPath = path.resolve(String(args.out || defaultOutPath));
  const pqFile = path.resolve(String(args['pq-file'] || process.env.PQ_IDENTITY_FILE || DEFAULT_DUAL_PQ_IDENTITY_FILE));
  const weightsFile = path.resolve(String(args.weights || DEFAULT_WEIGHTS_FILE));
  const rpcUrls = args.rpc
    ? String(args.rpc)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : BSC.rpcUrls;
  const rpcPool = offline ? null : new BscRpcPool(rpcUrls);

  const [pqArt, brainArt, creditBankArt, vaultArt, uiSchemaArt] = [
    loadArtifact('DualPQHookeVerifier'),
    loadArtifact('YulActorCriticBrain'),
    loadArtifact('SynapseFloorCreditBank'),
    loadArtifact('NeuroQuantumFlapVaultV3'),
    loadArtifact('SynapseUISchema'),
  ];
  const weights = loadInitialWeights(weightsFile);
  const pqIdentity = await loadOrCreateDualPqIdentity(pqFile);

  const mlVerifier = ethers.getAddress(String(args['ml-verifier'] || BSC.mlVerifier));
  const slhVerifier = ethers.getAddress(String(args['slh-verifier'] || BSC.slhVerifier));
  const portal = ethers.getAddress(String(args.portal || BSC.portal));
  const pancakeV2Router = ethers.getAddress(String(args['pancake-v2-router'] || args['pancake-router'] || BSC.pancakeV2Router));
  const pancakeV2Factory = ethers.getAddress(String(args['pancake-v2-factory'] || args['pancake-factory'] || BSC.pancakeV2Factory));
  const pancakeV3Router = ethers.getAddress(String(args['pancake-v3-router'] || BSC.pancakeV3Router));
  const pancakeV3Factory = ethers.getAddress(String(args['pancake-v3-factory'] || BSC.pancakeV3Factory));
  const wbnb = ethers.getAddress(String(args.wbnb || BSC.wbnb));
  const bindTokenAddr = args.token ? ethers.getAddress(String(args.token)) : null;
  const reusePqVerifierAddr = args['reuse-pq-verifier'] ? ethers.getAddress(String(args['reuse-pq-verifier'])) : null;
  if (reusePqVerifierAddr === ethers.ZeroAddress) {
    throw new Error('--reuse-pq-verifier cannot be the zero address');
  }

  if (!isLive) {
    const simDeployer = ethers.getAddress(String(args.deployer || '0x0000000000000000000000000000000000777701'));
    const researchTreasury = ethers.getAddress(String(args['research-treasury'] || simDeployer));
    if (researchTreasury === ethers.ZeroAddress) {
      throw new Error('--research-treasury cannot be the zero address');
    }
    const baseNonce = Number(args.nonce ?? 0);
    const predPqAddr = reusePqVerifierAddr || ethers.getCreateAddress({ from: simDeployer, nonce: baseNonce });
    const nonceShift = reusePqVerifierAddr ? 0 : 1;
    const predBrainAddr = ethers.getCreateAddress({ from: simDeployer, nonce: baseNonce + nonceShift });
    const predCreditBankAddr = ethers.getCreateAddress({ from: simDeployer, nonce: baseNonce + nonceShift + 1 });
    const predVaultAddr = ethers.getCreateAddress({ from: simDeployer, nonce: baseNonce + nonceShift + 2 });
    const predUiSchemaAddr = ethers.getCreateAddress({ from: predVaultAddr, nonce: 1 });

    const pqCtorArgs = [mlVerifier, slhVerifier, pqIdentity.mlPubKeyHash, pqIdentity.slhPubKeyHash];
    if (reusePqVerifierAddr && !offline && rpcPool) {
      await verifyReusedPqVerifierOnChain({
        rpcPool,
        pqVerifierAddr: reusePqVerifierAddr,
        pqAbi: pqArt.abi,
        expectedMlVerifier: mlVerifier,
        expectedSlhVerifier: slhVerifier,
        expectedMlPubKeyHash: pqIdentity.mlPubKeyHash,
        expectedSlhPubKeyHash: pqIdentity.slhPubKeyHash,
      });
    }
    const brainCtorArgs = [
      predPqAddr,
      simDeployer,
      weights.packed.w1Hex,
      weights.packed.b1Hex,
      weights.packed.w2Hex,
      weights.packed.b2Hex,
    ];
    const creditBankCtorArgs = [predPqAddr, portal, simDeployer];
    const vaultConfigObj = {
      brain: predBrainAddr,
      pqVerifier: predPqAddr,
      creditBank: predCreditBankAddr,
      portal,
      pancakeV2Router,
      pancakeV2Factory,
      pancakeV3Router,
      pancakeV3Factory,
      wbnb,
      bootstrapper: simDeployer,
      researchTreasury,
    };

    const sim = await runDryRunSimulation({
      rpcPool,
      pqArt,
      brainArt,
      creditBankArt,
      vaultArt,
      uiSchemaArt,
      pqCtorArgs,
      brainCtorArgs,
      creditBankCtorArgs,
      vaultConfigObj,
      deployerAddr: simDeployer,
      reusePqVerifierAddr,
      offline,
    });

    const dryRecord = {
      schema: 'SYNAPSE-Q-V3-DEPLOYMENT-V3',
      mode: 'dry-run',
      broadcasted: false,
      deployedAt: new Date().toISOString(),
      chainId: BSC.chainId,
      network: BSC.name,
      deployer: simDeployer,
      researchTreasury,
      researchFundBps: 2000,
      reusedPqVerifier: Boolean(reusePqVerifierAddr),
      contracts: {
        DualPQHookeVerifier: predPqAddr,
        YulActorCriticBrain: predBrainAddr,
        SynapseFloorCreditBank: predCreditBankAddr,
        NeuroQuantumFlapVaultV3: predVaultAddr,
        SynapseUISchema: predUiSchemaAddr,
      },
      pqVerifier: predPqAddr,
      brain: predBrainAddr,
      creditBank: predCreditBankAddr,
      vault: predVaultAddr,
      uiSchema: predUiSchemaAddr,
      token: bindTokenAddr,
      protocol: {
        portal,
        pancakeV2Router,
        pancakeV2Factory,
        pancakeV3Router,
        pancakeV3Factory,
        wbnb,
      },
      postQuantum: {
        algorithms: pqIdentity.algorithms,
        mlPubKeyHash: pqIdentity.mlPubKeyHash,
        slhPubKeyHash: pqIdentity.slhPubKeyHash,
        identityFile: pqFile,
        identityFileMode: '0600',
      },
      neuralWeights: {
        schema: weights.schema,
        generation: weights.generation,
        weightsFile,
      },
      constructorArgs: {
        DualPQHookeVerifier: pqCtorArgs,
        YulActorCriticBrain: brainCtorArgs,
        SynapseFloorCreditBank: creditBankCtorArgs,
        NeuroQuantumFlapVaultV3: [vaultConfigObj],
        SynapseUISchema: [],
      },
      deploymentOrder: [
        reusePqVerifierAddr
          ? `1. Reuse existing DualPQHookeVerifier @ ${reusePqVerifierAddr}`
          : '1. DualPQHookeVerifier(mlVerifier, slhVerifier, mlPubKeyHash, slhPubKeyHash)',
        '2. YulActorCriticBrain(pqVerifier, bootstrapper, initW1, initB1, initW2, initB2)',
        '3. SynapseFloorCreditBank(pqVerifier, portal, bootstrapper)',
        '4. NeuroQuantumFlapVaultV3(VaultConfig { ..., researchTreasury }) -> deploys SynapseUISchema (nonce 1)',
        '5. brain.bindVault(vault)',
        '6. [optional --token] creditBank.bindVaultAndToken(vault, token) + vault.bindToken(token)',
      ],
      simulation: sim,
    };

    atomicWriteJson(outPath, dryRecord, 0o600);
    console.log(JSON.stringify(dryRecord, null, 2));
    return dryRecord;
  }

  // LIVE BROADCAST PATH (explicit --live --confirm-mainnet required)
  const provider = rpcPool.getProvider();
  const wallet = loadEvmWallet({ keyFile: args['key-file'] || null, envVar: 'BSC_PRIVATE_KEY', provider });
  const researchTreasury = ethers.getAddress(String(args['research-treasury'] || wallet.address));
  if (researchTreasury === ethers.ZeroAddress) {
    throw new Error('--research-treasury cannot be the zero address');
  }
  const net = await provider.getNetwork();
  if (net.chainId !== BigInt(BSC.chainId) && !args['allow-fork-chainid']) {
    throw new Error(`Expected BSC chainId ${BSC.chainId}, got ${net.chainId}`);
  }

  const balanceBefore = await provider.getBalance(wallet.address);
  const gasInfo = await getDynamicBscGasPrice(rpcPool);
  const gasPrice = gasInfo.gasPriceWei;

  // 1) Deploy or Reuse DualPQHookeVerifier
  const pqCtorArgs = [mlVerifier, slhVerifier, pqIdentity.mlPubKeyHash, pqIdentity.slhPubKeyHash];
  let pqContract;
  let pqAddr;
  let pqTxHash = null;
  let pqGasUsed = '0';
  if (reusePqVerifierAddr) {
    await verifyReusedPqVerifierOnChain({
      rpcPool,
      pqVerifierAddr: reusePqVerifierAddr,
      pqAbi: pqArt.abi,
      expectedMlVerifier: mlVerifier,
      expectedSlhVerifier: slhVerifier,
      expectedMlPubKeyHash: pqIdentity.mlPubKeyHash,
      expectedSlhPubKeyHash: pqIdentity.slhPubKeyHash,
    });
    pqAddr = reusePqVerifierAddr;
    pqContract = new ethers.Contract(pqAddr, pqArt.abi, wallet);
  } else {
    const pqFactory = new ethers.ContractFactory(pqArt.abi, pqArt.bytecode, wallet);
    const pqReq = await pqFactory.getDeployTransaction(...pqCtorArgs);
    const { gasLimit: pqGasLimit } = await estimateGasWithBuffer(rpcPool, { from: wallet.address, data: pqReq.data });
    pqContract = await pqFactory.deploy(...pqCtorArgs, { gasLimit: pqGasLimit, gasPrice });
    const pqTx = pqContract.deploymentTransaction();
    const pqReceipt = await pqTx.wait();
    pqAddr = await pqContract.getAddress();
    pqTxHash = pqTx.hash;
    pqGasUsed = pqReceipt.gasUsed.toString();
  }

  // 2) Deploy YulActorCriticBrain
  const brainCtorArgs = [
    pqAddr,
    wallet.address,
    weights.packed.w1Hex,
    weights.packed.b1Hex,
    weights.packed.w2Hex,
    weights.packed.b2Hex,
  ];
  const brainFactory = new ethers.ContractFactory(brainArt.abi, brainArt.bytecode, wallet);
  const brainReq = await brainFactory.getDeployTransaction(...brainCtorArgs);
  const { gasLimit: brainGasLimit } = await estimateGasWithBuffer(rpcPool, { from: wallet.address, data: brainReq.data });
  const brainContract = await brainFactory.deploy(...brainCtorArgs, { gasLimit: brainGasLimit, gasPrice });
  const brainTx = brainContract.deploymentTransaction();
  const brainReceipt = await brainTx.wait();
  const brainAddr = await brainContract.getAddress();

  // 3) Deploy SynapseFloorCreditBank
  const creditBankCtorArgs = [pqAddr, portal, wallet.address];
  const creditBankFactory = new ethers.ContractFactory(creditBankArt.abi, creditBankArt.bytecode, wallet);
  const creditBankReq = await creditBankFactory.getDeployTransaction(...creditBankCtorArgs);
  const { gasLimit: creditBankGasLimit } = await estimateGasWithBuffer(rpcPool, {
    from: wallet.address,
    data: creditBankReq.data,
  });
  const creditBankContract = await creditBankFactory.deploy(...creditBankCtorArgs, {
    gasLimit: creditBankGasLimit,
    gasPrice,
  });
  const creditBankTx = creditBankContract.deploymentTransaction();
  const creditBankReceipt = await creditBankTx.wait();
  const creditBankAddr = await creditBankContract.getAddress();

  // 4) Deploy NeuroQuantumFlapVaultV3 (constructs SynapseUISchema at nonce 1)
  const vaultConfigObj = {
    brain: brainAddr,
    pqVerifier: pqAddr,
    creditBank: creditBankAddr,
    portal,
    pancakeV2Router,
    pancakeV2Factory,
    pancakeV3Router,
    pancakeV3Factory,
    wbnb,
    bootstrapper: wallet.address,
    researchTreasury,
  };
  const vaultFactory = new ethers.ContractFactory(vaultArt.abi, vaultArt.bytecode, wallet);
  const vaultReq = await vaultFactory.getDeployTransaction(vaultConfigObj);
  const { gasLimit: vaultGasLimit } = await estimateGasWithBuffer(rpcPool, { from: wallet.address, data: vaultReq.data });
  const vaultContract = await vaultFactory.deploy(vaultConfigObj, { gasLimit: vaultGasLimit, gasPrice });
  const vaultTx = vaultContract.deploymentTransaction();
  const vaultReceipt = await vaultTx.wait();
  const vaultAddr = await vaultContract.getAddress();
  const uiSchemaAddr = ethers.getCreateAddress({ from: vaultAddr, nonce: 1 });

  // 5) One-time irreversible brain.bindVault(vaultAddr)
  const bindVaultTx = await brainContract.bindVault(vaultAddr, { gasLimit: 120_000n, gasPrice });
  const bindVaultReceipt = await bindVaultTx.wait();

  // 6) Optional token bindings: creditBank.bindVaultAndToken(vault, token) + vault.bindToken(token)
  let bindCreditBankTxHash = null;
  let bindCreditBankGasUsed = null;
  let bindTokenTxHash = null;
  let bindTokenGasUsed = null;
  if (bindTokenAddr) {
    const bindCbTx = await creditBankContract.bindVaultAndToken(vaultAddr, bindTokenAddr, { gasLimit: 200_000n, gasPrice });
    const bindCbRcpt = await bindCbTx.wait();
    bindCreditBankTxHash = bindCbTx.hash;
    bindCreditBankGasUsed = bindCbRcpt.gasUsed.toString();

    const bindTokenTx = await vaultContract.bindToken(bindTokenAddr, { gasLimit: 250_000n, gasPrice });
    const bindTokenRcpt = await bindTokenTx.wait();
    bindTokenTxHash = bindTokenTx.hash;
    bindTokenGasUsed = bindTokenRcpt.gasUsed.toString();
  }

  // Post-deploy immutable invariant checks across all 5 contracts
  const [
    onChainBrainVault,
    onChainBrainBound,
    onChainVaultBootstrapper,
    onChainVaultResearchTreasury,
    onChainVaultResearchFundBps,
    onChainVaultCreditBank,
    onChainCreditBankBootstrapper,
    onChainMlHash,
    onChainSlhHash,
    uiSchemaCode,
    balanceAfter,
  ] = await Promise.all([
    brainContract.vault(),
    brainContract.vaultBound(),
    vaultContract.bootstrapper(),
    vaultContract.researchTreasury(),
    vaultContract.RESEARCH_FUND_BPS(),
    vaultContract.creditBank(),
    creditBankContract.bootstrapper(),
    pqContract.mlPubKeyHash(),
    pqContract.slhPubKeyHash(),
    provider.getCode(uiSchemaAddr),
    provider.getBalance(wallet.address),
  ]);

  if (!onChainBrainBound || onChainBrainVault.toLowerCase() !== vaultAddr.toLowerCase()) {
    throw new Error('Post-deploy invariant check failed: brain.bindVault mismatch');
  }
  if (onChainVaultBootstrapper.toLowerCase() !== wallet.address.toLowerCase()) {
    throw new Error('Post-deploy invariant check failed: vault.bootstrapper mismatch');
  }
  if (onChainVaultResearchTreasury.toLowerCase() !== researchTreasury.toLowerCase()) {
    throw new Error('Post-deploy invariant check failed: vault.researchTreasury mismatch');
  }
  if (BigInt(onChainVaultResearchFundBps) !== 2000n) {
    throw new Error('Post-deploy invariant check failed: vault.RESEARCH_FUND_BPS != 2000');
  }
  if (onChainVaultCreditBank.toLowerCase() !== creditBankAddr.toLowerCase()) {
    throw new Error('Post-deploy invariant check failed: vault.creditBank mismatch');
  }
  if (onChainCreditBankBootstrapper.toLowerCase() !== wallet.address.toLowerCase()) {
    throw new Error('Post-deploy invariant check failed: creditBank.bootstrapper mismatch');
  }
  if (
    onChainMlHash.toLowerCase() !== pqIdentity.mlPubKeyHash.toLowerCase() ||
    onChainSlhHash.toLowerCase() !== pqIdentity.slhPubKeyHash.toLowerCase()
  ) {
    throw new Error('Post-deploy invariant check failed: DualPQHookeVerifier key hash mismatch');
  }
  if (!uiSchemaCode || uiSchemaCode.length <= 2) {
    throw new Error(`Post-deploy invariant check failed: SynapseUISchema missing code at ${uiSchemaAddr}`);
  }
  if (bindTokenAddr) {
    const [cbBound, cbVault, cbToken, vBound, vToken] = await Promise.all([
      creditBankContract.bound(),
      creditBankContract.vault(),
      creditBankContract.token(),
      vaultContract.tokenBound(),
      vaultContract.token(),
    ]);
    if (
      !cbBound ||
      cbVault.toLowerCase() !== vaultAddr.toLowerCase() ||
      cbToken.toLowerCase() !== bindTokenAddr.toLowerCase() ||
      !vBound ||
      vToken.toLowerCase() !== bindTokenAddr.toLowerCase()
    ) {
      throw new Error('Post-deploy invariant check failed: creditBank/vault token binding mismatch');
    }
  }

  const record = {
    schema: 'SYNAPSE-Q-V3-DEPLOYMENT-V3',
    mode: 'live',
    broadcasted: true,
    deployedAt: new Date().toISOString(),
    chainId: Number(net.chainId),
    network: BSC.name,
    deployer: wallet.address,
    researchTreasury,
    researchFundBps: 2000,
    reusedPqVerifier: Boolean(reusePqVerifierAddr),
    contracts: {
      DualPQHookeVerifier: pqAddr,
      YulActorCriticBrain: brainAddr,
      SynapseFloorCreditBank: creditBankAddr,
      NeuroQuantumFlapVaultV3: vaultAddr,
      SynapseUISchema: uiSchemaAddr,
    },
    pqVerifier: pqAddr,
    brain: brainAddr,
    creditBank: creditBankAddr,
    vault: vaultAddr,
    uiSchema: uiSchemaAddr,
    token: bindTokenAddr,
    txHashes: {
      DualPQHookeVerifier: pqTxHash,
      YulActorCriticBrain: brainTx.hash,
      SynapseFloorCreditBank: creditBankTx.hash,
      NeuroQuantumFlapVaultV3: vaultTx.hash,
      bindVault: bindVaultTx.hash,
      bindVaultAndToken: bindCreditBankTxHash,
      bindToken: bindTokenTxHash,
    },
    gasUsed: {
      DualPQHookeVerifier: pqGasUsed,
      YulActorCriticBrain: brainReceipt.gasUsed.toString(),
      SynapseFloorCreditBank: creditBankReceipt.gasUsed.toString(),
      NeuroQuantumFlapVaultV3: vaultReceipt.gasUsed.toString(),
      bindVault: bindVaultReceipt.gasUsed.toString(),
      bindVaultAndToken: bindCreditBankGasUsed,
      bindToken: bindTokenGasUsed,
    },
    gasPriceWei: gasPrice.toString(),
    gasSpentBnb: ethers.formatEther(balanceBefore - balanceAfter),
    protocol: {
      portal,
      pancakeV2Router,
      pancakeV2Factory,
      pancakeV3Router,
      pancakeV3Factory,
      wbnb,
    },
    postQuantum: {
      algorithms: pqIdentity.algorithms,
      mlPubKeyHash: pqIdentity.mlPubKeyHash,
      slhPubKeyHash: pqIdentity.slhPubKeyHash,
      identityFile: pqFile,
      identityFileMode: '0600',
    },
    neuralWeights: {
      schema: weights.schema,
      generation: weights.generation,
      weightsFile,
    },
    constructorArgs: {
      DualPQHookeVerifier: pqCtorArgs,
      YulActorCriticBrain: brainCtorArgs,
      SynapseFloorCreditBank: creditBankCtorArgs,
      NeuroQuantumFlapVaultV3: [vaultConfigObj],
      SynapseUISchema: [],
    },
  };

  atomicWriteJson(outPath, record, 0o600);
  console.log(JSON.stringify(record, null, 2));
  return record;
}

if (isMainEntry(import.meta.url)) {
  runDeployVault().catch((err) => {
    console.error('[deploy-vault fatal]', err?.shortMessage || err?.message || err);
    process.exit(1);
  });
}
