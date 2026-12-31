#!/usr/bin/env node
/**
 * One-Click Immutable Deployer for SYNAPSE-PQ27 (`bsc-neuroquantum-vault-2027`) on BSC Mainnet (56):
 *   1) DualPQHookeVerifier(mlVerifier, slhVerifier, mlPubKeyHash, slhPubKeyHash)
 *   2) YulActorCriticBrain(pqVerifier, bootstrapper, initW1[8], initB1, initW2[5], initB2)
 *   3) NeuroQuantumFlapVaultV2(brain, pqVerifier, portal, pancakeRouter, pancakeFactory, wbnb, bootstrapper)
 *   4) One-time irreversible `brain.bindVault(vault)` (plus optional `vault.bindToken(token)`)
 *
 * Deployment Safety Invariants:
 *  - DEFAULT IS STRICT ZERO-SPEND `--dry-run` (NEVER auto-broadcasts real mainnet tx!).
 *  - Live mainnet broadcast requires BOTH `--live` (or `--broadcast`) AND `--confirm-mainnet`
 *    plus a 0600 `--key-file` or `BSC_PRIVATE_KEY`.
 *  - Generates/loads 0600 Dual Post-Quantum identity (ML-DSA-65 + SLH-DSA-128s) and writes
 *    `runtime/deployment.json` (0600, ZERO secret keys persisted in deployment.json).
 *  - Uses dynamic BSC gas price `max(eth_gasPrice * 1.2, 0.12 gwei)` (avoids excessive fixed gas floors).
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  ethers,
  BSC,
  ARTIFACTS_DIR,
  DEFAULT_DEPLOYMENT_FILE,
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
    schema: parsed.schema || 'SYNAPSE-PQ27-WEIGHTS-V2',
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

export async function runDryRunSimulation({
  rpcPool,
  pqArt,
  brainArt,
  vaultArt,
  pqCtorArgs,
  brainCtorArgs,
  vaultCtorArgs,
  deployerAddr,
  offline = false,
}) {
  const pqIface = new ethers.Interface(pqArt.abi);
  const brainIface = new ethers.Interface(brainArt.abi);
  const vaultIface = new ethers.Interface(vaultArt.abi);

  const pqDeployData = pqArt.bytecode + pqIface.encodeDeploy(pqCtorArgs).slice(2);
  const brainDeployData = brainArt.bytecode + brainIface.encodeDeploy(brainCtorArgs).slice(2);
  const vaultDeployData = vaultArt.bytecode + vaultIface.encodeDeploy(vaultCtorArgs).slice(2);

  const sizes = {
    DualPQHookeVerifier: {
      creationBytes: (pqArt.bytecode.length - 2) / 2,
      runtimeBytes: (pqArt.deployedBytecode.length - 2) / 2,
      withinEip170: (pqArt.deployedBytecode.length - 2) / 2 <= EIP170_LIMIT_BYTES,
    },
    YulActorCriticBrain: {
      creationBytes: (brainArt.bytecode.length - 2) / 2,
      runtimeBytes: (brainArt.deployedBytecode.length - 2) / 2,
      withinEip170: (brainArt.deployedBytecode.length - 2) / 2 <= EIP170_LIMIT_BYTES,
    },
    NeuroQuantumFlapVaultV2: {
      creationBytes: (vaultArt.bytecode.length - 2) / 2,
      runtimeBytes: (vaultArt.deployedBytecode.length - 2) / 2,
      withinEip170: (vaultArt.deployedBytecode.length - 2) / 2 <= EIP170_LIMIT_BYTES,
    },
  };

  for (const [name, sz] of Object.entries(sizes)) {
    if (!sz.withinEip170) {
      throw new Error(`EIP-170 limit exceeded for ${name}: ${sz.runtimeBytes} B > ${EIP170_LIMIT_BYTES} B`);
    }
  }

  let rpcCheck = {
    reachable: false,
    offline,
    rpcUrl: null,
    blockNumber: null,
    gasPriceWei: '120000000',
    gasPriceGwei: 0.12,
    onChainDeps: null,
    estGas: {
      DualPQHookeVerifier: '1150000',
      YulActorCriticBrain: '1850000',
      NeuroQuantumFlapVaultV2: '4200000',
      bindVault: '65000',
      totalEstGas: '7265000',
    },
    estTotalCostBnb: ethers.formatEther(7_265_000n * 120_000_000n),
  };

  if (!offline && rpcPool) {
    try {
      const [blk, gasInfo, mlCode, slhCode, portalCode, routerCode] = await Promise.all([
        rpcPool.getLatestBlockMonotonic(),
        getDynamicBscGasPrice(rpcPool),
        rpcPool.call('eth_getCode', [pqCtorArgs[0], 'latest']),
        rpcPool.call('eth_getCode', [pqCtorArgs[1], 'latest']),
        rpcPool.call('eth_getCode', [vaultCtorArgs[2], 'latest']),
        rpcPool.call('eth_getCode', [vaultCtorArgs[3], 'latest']),
      ]);

      const onChainDeps = {
        mlVerifierHasCode: typeof mlCode.result === 'string' && mlCode.result.length > 2,
        slhVerifierHasCode: typeof slhCode.result === 'string' && slhCode.result.length > 2,
        portalHasCode: typeof portalCode.result === 'string' && portalCode.result.length > 2,
        pancakeRouterHasCode: typeof routerCode.result === 'string' && routerCode.result.length > 2,
      };

      let pqEstGas = 1_150_000n;
      let pqCallOk = false;
      try {
        const callRes = await rpcPool.call('eth_call', [
          { from: deployerAddr, data: pqDeployData, gas: ethers.toQuantity(6_000_000) },
          'latest',
        ]);
        pqCallOk = typeof callRes.result === 'string' && callRes.result.length > 2;
        const est = await rpcPool.call('eth_estimateGas', [{ from: deployerAddr, data: pqDeployData }]);
        pqEstGas = BigInt(est.result);
      } catch {}

      // Note: Brain & Vault depend on freshly deployed PQ/Brain addresses, so on non-fork mainnet
      // we combine live DualPQHookeVerifier eth_estimateGas with conservative calibrated bounds.
      const brainEstGas = 1_850_000n;
      const vaultEstGas = 4_200_000n;
      const bindGas = 65_000n;
      const totalEstGas = pqEstGas + brainEstGas + vaultEstGas + bindGas;

      rpcCheck = {
        reachable: true,
        offline: false,
        rpcUrl: blk.url,
        blockNumber: blk.blockNumber,
        liveGasPriceWei: gasInfo.liveGasPriceWei.toString(),
        gasPriceWei: gasInfo.gasPriceWei.toString(),
        gasPriceGwei: Number(gasInfo.gasPriceWei) / 1e9,
        onChainDeps,
        pqDeployEthCallOk: pqCallOk,
        estGas: {
          DualPQHookeVerifier: pqEstGas.toString(),
          YulActorCriticBrain: brainEstGas.toString(),
          NeuroQuantumFlapVaultV2: vaultEstGas.toString(),
          bindVault: bindGas.toString(),
          totalEstGas: totalEstGas.toString(),
        },
        estTotalCostBnb: ethers.formatEther(totalEstGas * gasInfo.gasPriceWei),
      };
    } catch (err) {
      rpcCheck.rpcWarning = `RPC unreachable during dry-run (${err?.message || err}); verified artifacts & calldata offline`;
    }
  }

  return {
    sizes,
    deployDataBytes: {
      DualPQHookeVerifier: (pqDeployData.length - 2) / 2,
      YulActorCriticBrain: (brainDeployData.length - 2) / 2,
      NeuroQuantumFlapVaultV2: (vaultDeployData.length - 2) / 2,
    },
    rpcCheck,
  };
}

export async function runDeployVault(argv = process.argv.slice(2)) {
  sanitizeTmpDir();
  const args = parseCliArgs(argv);
  const isLive = assertDeployBroadcastAuthorized(args);
  const offline = Boolean(args.offline);
  const outPath = path.resolve(String(args.out || DEFAULT_DEPLOYMENT_FILE));
  const pqFile = path.resolve(String(args['pq-file'] || process.env.PQ_IDENTITY_FILE || DEFAULT_DUAL_PQ_IDENTITY_FILE));
  const weightsFile = path.resolve(String(args.weights || DEFAULT_WEIGHTS_FILE));
  const rpcUrls = args.rpc
    ? String(args.rpc)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : BSC.rpcUrls;
  const rpcPool = offline ? null : new BscRpcPool(rpcUrls);

  const [pqArt, brainArt, vaultArt] = [
    loadArtifact('DualPQHookeVerifier'),
    loadArtifact('YulActorCriticBrain'),
    loadArtifact('NeuroQuantumFlapVaultV2'),
  ];
  const weights = loadInitialWeights(weightsFile);
  const pqIdentity = await loadOrCreateDualPqIdentity(pqFile);

  const mlVerifier = ethers.getAddress(String(args['ml-verifier'] || BSC.mlVerifier));
  const slhVerifier = ethers.getAddress(String(args['slh-verifier'] || BSC.slhVerifier));
  const portal = ethers.getAddress(String(args.portal || BSC.portal));
  const pancakeRouter = ethers.getAddress(String(args['pancake-router'] || BSC.pancakeRouter));
  const pancakeFactory = ethers.getAddress(String(args['pancake-factory'] || BSC.pancakeFactory));
  const wbnb = ethers.getAddress(String(args.wbnb || BSC.wbnb));
  const bindTokenAddr = args.token ? ethers.getAddress(String(args.token)) : null;

  if (!isLive) {
    const simDeployer = ethers.getAddress(String(args.deployer || '0x0000000000000000000000000000000000777701'));
    const baseNonce = Number(args.nonce ?? 0);
    const predPqAddr = ethers.getCreateAddress({ from: simDeployer, nonce: baseNonce });
    const predBrainAddr = ethers.getCreateAddress({ from: simDeployer, nonce: baseNonce + 1 });
    const predVaultAddr = ethers.getCreateAddress({ from: simDeployer, nonce: baseNonce + 2 });
    const predUiSchemaAddr = ethers.getCreateAddress({ from: predVaultAddr, nonce: 1 });

    const pqCtorArgs = [mlVerifier, slhVerifier, pqIdentity.mlPubKeyHash, pqIdentity.slhPubKeyHash];
    const brainCtorArgs = [
      predPqAddr,
      simDeployer,
      weights.packed.w1Hex,
      weights.packed.b1Hex,
      weights.packed.w2Hex,
      weights.packed.b2Hex,
    ];
    const vaultCtorArgs = [predBrainAddr, predPqAddr, portal, pancakeRouter, pancakeFactory, wbnb, simDeployer];

    const sim = await runDryRunSimulation({
      rpcPool,
      pqArt,
      brainArt,
      vaultArt,
      pqCtorArgs,
      brainCtorArgs,
      vaultCtorArgs,
      deployerAddr: simDeployer,
      offline,
    });

    const dryRecord = {
      schema: 'SYNAPSE-PQ27-DEPLOYMENT-V2',
      mode: 'dry-run',
      broadcasted: false,
      deployedAt: new Date().toISOString(),
      chainId: BSC.chainId,
      network: BSC.name,
      deployer: simDeployer,
      contracts: {
        DualPQHookeVerifier: predPqAddr,
        YulActorCriticBrain: predBrainAddr,
        NeuroQuantumFlapVaultV2: predVaultAddr,
        SynapseUISchema: predUiSchemaAddr,
      },
      pqVerifier: predPqAddr,
      brain: predBrainAddr,
      vault: predVaultAddr,
      uiSchema: predUiSchemaAddr,
      token: bindTokenAddr,
      protocol: {
        portal,
        pancakeRouter,
        pancakeFactory,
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
        NeuroQuantumFlapVaultV2: vaultCtorArgs,
      },
      simulation: sim,
    };

    atomicWriteJson(outPath, dryRecord, 0o600);
    console.log(JSON.stringify(dryRecord, null, 2));
    return dryRecord;
  }

  // LIVE BROADCAST PATH (explicit --live --confirm-mainnet required)
  const provider = rpcPool.getProvider();
  const wallet = loadEvmWallet({ keyFile: args['key-file'] || null, envVar: 'BSC_PRIVATE_KEY', provider });
  const net = await provider.getNetwork();
  if (net.chainId !== BigInt(BSC.chainId) && !args['allow-fork-chainid']) {
    throw new Error(`Expected BSC chainId ${BSC.chainId}, got ${net.chainId}`);
  }

  const balanceBefore = await provider.getBalance(wallet.address);
  const gasInfo = await getDynamicBscGasPrice(rpcPool);
  const gasPrice = gasInfo.gasPriceWei;

  // 1) Deploy DualPQHookeVerifier
  const pqCtorArgs = [mlVerifier, slhVerifier, pqIdentity.mlPubKeyHash, pqIdentity.slhPubKeyHash];
  const pqFactory = new ethers.ContractFactory(pqArt.abi, pqArt.bytecode, wallet);
  const pqReq = await pqFactory.getDeployTransaction(...pqCtorArgs);
  const { gasLimit: pqGasLimit } = await estimateGasWithBuffer(rpcPool, { from: wallet.address, data: pqReq.data });
  const pqContract = await pqFactory.deploy(...pqCtorArgs, { gasLimit: pqGasLimit, gasPrice });
  const pqTx = pqContract.deploymentTransaction();
  const pqReceipt = await pqTx.wait();
  const pqAddr = await pqContract.getAddress();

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

  // 3) Deploy NeuroQuantumFlapVaultV2
  const vaultCtorArgs = [brainAddr, pqAddr, portal, pancakeRouter, pancakeFactory, wbnb, wallet.address];
  const vaultFactory = new ethers.ContractFactory(vaultArt.abi, vaultArt.bytecode, wallet);
  const vaultReq = await vaultFactory.getDeployTransaction(...vaultCtorArgs);
  const { gasLimit: vaultGasLimit } = await estimateGasWithBuffer(rpcPool, { from: wallet.address, data: vaultReq.data });
  const vaultContract = await vaultFactory.deploy(...vaultCtorArgs, { gasLimit: vaultGasLimit, gasPrice });
  const vaultTx = vaultContract.deploymentTransaction();
  const vaultReceipt = await vaultTx.wait();
  const vaultAddr = await vaultContract.getAddress();
  const uiSchemaAddr = ethers.getCreateAddress({ from: vaultAddr, nonce: 1 });

  // 4) One-time irreversible brain.bindVault(vaultAddr)
  const bindVaultTx = await brainContract.bindVault(vaultAddr, { gasLimit: 120_000n, gasPrice });
  const bindVaultReceipt = await bindVaultTx.wait();

  let bindTokenTxHash = null;
  if (bindTokenAddr) {
    const bindTokenTx = await vaultContract.bindToken(bindTokenAddr, { gasLimit: 200_000n, gasPrice });
    await bindTokenTx.wait();
    bindTokenTxHash = bindTokenTx.hash;
  }

  // Post-deploy immutable invariant checks
  const [onChainBrainVault, onChainBrainBound, onChainBootstrapper, onChainMlHash, onChainSlhHash, balanceAfter] =
    await Promise.all([
      brainContract.vault(),
      brainContract.vaultBound(),
      vaultContract.bootstrapper(),
      pqContract.mlPubKeyHash(),
      pqContract.slhPubKeyHash(),
      provider.getBalance(wallet.address),
    ]);

  if (!onChainBrainBound || onChainBrainVault.toLowerCase() !== vaultAddr.toLowerCase()) {
    throw new Error('Post-deploy invariant check failed: brain.bindVault mismatch');
  }
  if (onChainBootstrapper.toLowerCase() !== wallet.address.toLowerCase()) {
    throw new Error('Post-deploy invariant check failed: vault.bootstrapper mismatch');
  }
  if (
    onChainMlHash.toLowerCase() !== pqIdentity.mlPubKeyHash.toLowerCase() ||
    onChainSlhHash.toLowerCase() !== pqIdentity.slhPubKeyHash.toLowerCase()
  ) {
    throw new Error('Post-deploy invariant check failed: DualPQHookeVerifier key hash mismatch');
  }

  const record = {
    schema: 'SYNAPSE-PQ27-DEPLOYMENT-V2',
    mode: 'live',
    broadcasted: true,
    deployedAt: new Date().toISOString(),
    chainId: Number(net.chainId),
    network: BSC.name,
    deployer: wallet.address,
    contracts: {
      DualPQHookeVerifier: pqAddr,
      YulActorCriticBrain: brainAddr,
      NeuroQuantumFlapVaultV2: vaultAddr,
      SynapseUISchema: uiSchemaAddr,
    },
    pqVerifier: pqAddr,
    brain: brainAddr,
    vault: vaultAddr,
    uiSchema: uiSchemaAddr,
    token: bindTokenAddr,
    txHashes: {
      DualPQHookeVerifier: pqTx.hash,
      YulActorCriticBrain: brainTx.hash,
      NeuroQuantumFlapVaultV2: vaultTx.hash,
      bindVault: bindVaultTx.hash,
      bindToken: bindTokenTxHash,
    },
    gasUsed: {
      DualPQHookeVerifier: pqReceipt.gasUsed.toString(),
      YulActorCriticBrain: brainReceipt.gasUsed.toString(),
      NeuroQuantumFlapVaultV2: vaultReceipt.gasUsed.toString(),
      bindVault: bindVaultReceipt.gasUsed.toString(),
    },
    gasPriceWei: gasPrice.toString(),
    gasSpentBnb: ethers.formatEther(balanceBefore - balanceAfter),
    protocol: {
      portal,
      pancakeRouter,
      pancakeFactory,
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
      NeuroQuantumFlapVaultV2: vaultCtorArgs,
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
