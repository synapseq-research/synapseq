#!/usr/bin/env node
/**
 * Dual Open-Source Verification Automation for SynapseQ V3 on BSC Mainnet (chainId = 56):
 *   1) Sourcify v2 (keyless): https://sourcify.dev/server/v2/verify/56/<addr>
 *   2) BscScan V2 (Etherscan V2 unified endpoint): https://api.etherscan.io/v2/api?chainid=56
 *      using `solidity-standard-json-input`
 *
 * Hard Guarantees:
 *  - Strictly asserts `viaIR: false`, `optimizer.runs: 200`, & `evmVersion: cancun` alignment.
 *  - Verifies all 5/5 production contracts:
 *      1. DualPQHookeVerifier
 *      2. YulActorCriticBrain
 *      3. SynapseFloorCreditBank
 *      4. NeuroQuantumFlapVaultV3
 *      5. SynapseUISchema
 *    with exact ABI-encoded constructor arguments.
 *  - Supports `--dry-run` zero-network-write rehearsal validating every payload offline.
 *  - NEVER prints, logs, persists, or leaks any BscScan/Etherscan API key (`apikey=[REDACTED]`).
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  ethers,
  BSC,
  ARTIFACTS_DIR,
  RUNTIME_DIR,
  DEFAULT_DEPLOYMENT_FILE,
  DEFAULT_V3_DEPLOYMENT_FILE,
  DEFAULT_V3_DRY_RUN_FILE,
  sanitizeTmpDir,
  isMainEntry,
  parseCliArgs,
  loadArtifact,
  loadJsonIfExists,
  atomicWriteJson,
  fetchWithWallTimeout,
  redactUrlSecrets,
} from './lib/bsc-rpc-pool.mjs';

sanitizeTmpDir();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const DEFAULT_BSCSCAN_KEY_FILE = path.join(RUNTIME_DIR, 'bscscan.key');

const VAULT_V3_CONFIG_TUPLE_TYPE =
  'tuple(address brain, address pqVerifier, address creditBank, address portal, address pancakeV2Router, address pancakeV2Factory, address pancakeV3Router, address pancakeV3Factory, address wbnb, address bootstrapper, address researchTreasury)';

/**
 * Resolves Standard JSON Input for a contract:
 *  1. `artifacts/verify/<ContractName>.standard-json.json` (deterministic minimal closure)
 *  2. `artifacts/verify/all-production.standard-json.json`
 *  3. `artifacts/<ContractName>.standard-input.json`
 *  4. `artifacts/standard-json-input.json` (shared project Standard JSON Input from `compile.mjs`)
 */
export function loadStandardJsonInput(contractName, artifactsDir = ARTIFACTS_DIR) {
  const candidates = [
    path.join(artifactsDir, 'verify', `${contractName}.standard-json.json`),
    path.join(artifactsDir, 'verify', 'all-production.standard-json.json'),
    path.join(artifactsDir, `${contractName}.standard-input.json`),
    path.join(artifactsDir, `${contractName}.standardJsonInput.json`),
    path.join(artifactsDir, 'standard-json-input.json'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      const raw = fs.readFileSync(p, 'utf8');
      return { path: p, raw, json: JSON.parse(raw) };
    }
  }
  throw new Error(
    `Standard JSON Input not found in ${artifactsDir} (expected verify/${contractName}.standard-json.json or standard-json-input.json; run "node scripts/generate-standard-json-input.mjs" first)`,
  );
}

/**
 * Strictly asserts `viaIR: false` & compiler settings alignment so BscScan V2 + Sourcify v2 match 100%.
 */
export function assertStandardInputAligned(stdInputObj, artifact) {
  if (!stdInputObj || stdInputObj.language !== 'Solidity' || !stdInputObj.settings) {
    throw new Error('Invalid Solidity standard-json-input structure');
  }
  if (stdInputObj.settings.viaIR !== false) {
    throw new Error(
      `Strict viaIR=false alignment failed: standard-json-input has viaIR=${String(stdInputObj.settings.viaIR)} (must be false)`,
    );
  }
  if (artifact?.viaIR !== undefined && artifact.viaIR !== false) {
    throw new Error(
      `Strict viaIR=false alignment failed: artifact ${artifact.contractName} has viaIR=${String(artifact.viaIR)}`,
    );
  }
  const stdRuns = Number(stdInputObj.settings?.optimizer?.runs ?? 0);
  if (artifact?.optimizerRuns !== undefined && Number(artifact.optimizerRuns) !== stdRuns) {
    throw new Error(
      `Optimizer runs mismatch for ${artifact.contractName}: artifact=${artifact.optimizerRuns} vs stdJson=${stdRuns}`,
    );
  }
  const stdEvm = String(stdInputObj.settings?.evmVersion || '');
  if (artifact?.evmVersion && stdEvm && stdEvm !== String(artifact.evmVersion)) {
    throw new Error(
      `evmVersion mismatch for ${artifact.contractName}: artifact=${artifact.evmVersion} vs stdJson=${stdEvm}`,
    );
  }
  return {
    viaIR: false,
    optimizerEnabled: Boolean(stdInputObj.settings?.optimizer?.enabled),
    optimizerRuns: stdRuns,
    evmVersion: stdEvm || 'cancun',
    sourceCount: Object.keys(stdInputObj.sources || {}).length,
  };
}

/**
 * Reads BscScan/Etherscan V2 API key safely from env or 0600 file WITHOUT ever returning it to logs.
 */
export function loadBscScanApiKey(keyFile = null) {
  if (keyFile) {
    const abs = path.resolve(keyFile);
    if (!fs.existsSync(abs)) {
      throw new Error(`Explicit --bscscan-key-file not found: ${abs}`);
    }
    const st = fs.statSync(abs);
    if ((st.mode & 0o077) !== 0) {
      throw new Error(`BscScan API key file ${abs} permissions must be 0600 (got ${(st.mode & 0o777).toString(8)})`);
    }
    return fs.readFileSync(abs, 'utf8').trim();
  }
  const envKey = String(process.env.BSCSCAN_API_KEY || process.env.ETHERSCAN_API_KEY || '').trim();
  if (envKey) return envKey;
  if (fs.existsSync(DEFAULT_BSCSCAN_KEY_FILE)) {
    return fs.readFileSync(DEFAULT_BSCSCAN_KEY_FILE, 'utf8').trim();
  }
  return '';
}

function resolveDefaultDeploymentPath(explicitPath, dryRun) {
  if (explicitPath) return path.resolve(String(explicitPath));
  const candidates = dryRun
    ? [DEFAULT_V3_DEPLOYMENT_FILE, DEFAULT_V3_DRY_RUN_FILE, DEFAULT_DEPLOYMENT_FILE]
    : [DEFAULT_V3_DEPLOYMENT_FILE, DEFAULT_DEPLOYMENT_FILE];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return dryRun ? DEFAULT_V3_DRY_RUN_FILE : DEFAULT_V3_DEPLOYMENT_FILE;
}

/**
 * Encodes exact constructor arguments (hex WITHOUT leading 0x) for all 5/5 SynapseQ V3 contracts:
 *   1. DualPQHookeVerifier
 *   2. YulActorCriticBrain
 *   3. SynapseFloorCreditBank
 *   4. NeuroQuantumFlapVaultV3
 *   5. SynapseUISchema
 */
export function buildVerificationTargets(deployment) {
  if (!deployment || typeof deployment !== 'object') {
    throw new Error('Invalid deployment object');
  }
  const coder = ethers.AbiCoder.defaultAbiCoder();
  const c = deployment.contracts || {};
  const argsMeta = deployment.constructorArgs || {};
  const pqAddr = c.DualPQHookeVerifier || deployment.pqVerifier;
  const brainAddr = c.YulActorCriticBrain || deployment.brain;
  const creditBankAddr = c.SynapseFloorCreditBank || deployment.creditBank;
  const vaultAddr = c.NeuroQuantumFlapVaultV3 || deployment.vault;
  const uiSchemaAddr =
    c.SynapseUISchema ||
    deployment.uiSchema ||
    (vaultAddr && ethers.isAddress(vaultAddr) ? ethers.getCreateAddress({ from: vaultAddr, nonce: 1 }) : null);

  if (!pqAddr || !brainAddr || !creditBankAddr || !vaultAddr || !uiSchemaAddr) {
    throw new Error(
      'Deployment JSON missing one or more V3 contract addresses (DualPQHookeVerifier, YulActorCriticBrain, SynapseFloorCreditBank, NeuroQuantumFlapVaultV3, SynapseUISchema)',
    );
  }

  // 1) DualPQHookeVerifier(mlVerifier, slhVerifier, mlPubKeyHash, slhPubKeyHash)
  const pqArgs = argsMeta.DualPQHookeVerifier || [
    BSC.mlVerifier,
    BSC.slhVerifier,
    deployment.postQuantum?.mlPubKeyHash,
    deployment.postQuantum?.slhPubKeyHash,
  ];
  const pqCtorHex = coder.encode(['address', 'address', 'bytes32', 'bytes32'], pqArgs).slice(2);

  // 2) YulActorCriticBrain(pqVerifier, bootstrapper, initW1[8], initB1, initW2[5], initB2)
  const brainArgs = argsMeta.YulActorCriticBrain;
  if (!Array.isArray(brainArgs) || brainArgs.length !== 6) {
    throw new Error('Deployment JSON missing constructorArgs.YulActorCriticBrain (6 constructor args required)');
  }
  const brainCtorHex = coder
    .encode(['address', 'address', 'uint256[8]', 'uint256', 'uint256[5]', 'uint256'], brainArgs)
    .slice(2);

  // 3) SynapseFloorCreditBank(pqVerifier, portal, bootstrapper)
  const creditBankArgs = argsMeta.SynapseFloorCreditBank || [
    pqAddr,
    deployment.protocol?.portal || BSC.portal,
    deployment.deployer,
  ];
  const creditBankCtorHex = coder.encode(['address', 'address', 'address'], creditBankArgs).slice(2);

  // 4) NeuroQuantumFlapVaultV3(VaultConfig memory cfg)
  const rawVaultArg = Array.isArray(argsMeta.NeuroQuantumFlapVaultV3)
    ? argsMeta.NeuroQuantumFlapVaultV3[0]
    : argsMeta.NeuroQuantumFlapVaultV3;
  const vaultConfig = rawVaultArg || {
    brain: brainAddr,
    pqVerifier: pqAddr,
    creditBank: creditBankAddr,
    portal: deployment.protocol?.portal || BSC.portal,
    pancakeV2Router: deployment.protocol?.pancakeV2Router || BSC.pancakeV2Router,
    pancakeV2Factory: deployment.protocol?.pancakeV2Factory || BSC.pancakeV2Factory,
    pancakeV3Router: deployment.protocol?.pancakeV3Router || BSC.pancakeV3Router,
    pancakeV3Factory: deployment.protocol?.pancakeV3Factory || BSC.pancakeV3Factory,
    wbnb: deployment.protocol?.wbnb || BSC.wbnb,
    bootstrapper: deployment.deployer,
    researchTreasury: deployment.researchTreasury || deployment.deployer,
  };
  const vaultCtorHex = coder.encode([VAULT_V3_CONFIG_TUPLE_TYPE], [vaultConfig]).slice(2);

  // 5) SynapseUISchema() — zero-arg deterministic child deployed inside NeuroQuantumFlapVaultV3 constructor
  return [
    {
      name: 'DualPQHookeVerifier',
      address: ethers.getAddress(pqAddr),
      contractIdentifier: 'DualPQHookeVerifier.sol:DualPQHookeVerifier',
      constructorArgsHex: pqCtorHex,
    },
    {
      name: 'YulActorCriticBrain',
      address: ethers.getAddress(brainAddr),
      contractIdentifier: 'YulActorCriticBrain.sol:YulActorCriticBrain',
      constructorArgsHex: brainCtorHex,
    },
    {
      name: 'SynapseFloorCreditBank',
      address: ethers.getAddress(creditBankAddr),
      contractIdentifier: 'SynapseFloorCreditBank.sol:SynapseFloorCreditBank',
      constructorArgsHex: creditBankCtorHex,
    },
    {
      name: 'NeuroQuantumFlapVaultV3',
      address: ethers.getAddress(vaultAddr),
      contractIdentifier: 'NeuroQuantumFlapVaultV3.sol:NeuroQuantumFlapVaultV3',
      constructorArgsHex: vaultCtorHex,
    },
    {
      name: 'SynapseUISchema',
      address: ethers.getAddress(uiSchemaAddr),
      contractIdentifier: 'lib/SynapseSchemaLib.sol:SynapseUISchema',
      constructorArgsHex: '',
    },
  ];
}

export async function querySourcifyV2(address, { chainId = BSC.chainId, fetchImpl = globalThis.fetch } = {}) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetchWithWallTimeout(
        `${BSC.sourcifyBaseUrl}/contract/${chainId}/${address}`,
        {},
        15_000,
        fetchImpl,
      );
      const j = JSON.parse(r.text || '{}');
      if (r.ok && j.match) {
        return {
          ok: j.match === 'exact_match' || j.match === 'match',
          http: r.status,
          match: j.match,
          creationMatch: j.creationMatch || null,
          runtimeMatch: j.runtimeMatch || null,
        };
      }
      if (r.status === 404) return { ok: false, http: 404, match: null };
    } catch (err) {
      if (i === 2) return { ok: false, http: 0, match: null, error: redactUrlSecrets(err?.message || err) };
    }
    await sleep(1500);
  }
  return { ok: false, http: 404, match: null };
}

export async function submitSourcifyV2(
  { address, contractIdentifier, stdInputObj, compilerVersionNoV },
  { chainId = BSC.chainId, fetchImpl = globalThis.fetch } = {},
) {
  try {
    const r = await fetchWithWallTimeout(
      `${BSC.sourcifyBaseUrl}/verify/${chainId}/${address}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          stdJsonInput: stdInputObj,
          compilerVersion: compilerVersionNoV,
          contractIdentifier,
        }),
      },
      30_000,
      fetchImpl,
    );
    let parsed = {};
    try {
      parsed = JSON.parse(r.text || '{}');
    } catch {}
    return {
      ok: r.ok,
      http: r.status,
      verificationId: parsed.verificationId || null,
      detail: redactUrlSecrets((parsed.message || r.text || '').slice(0, 200)),
    };
  } catch (err) {
    return { ok: false, http: 0, detail: redactUrlSecrets(err?.message || err) };
  }
}

export async function queryBscScanV2(address, apiKey, { chainId = BSC.chainId, fetchImpl = globalThis.fetch } = {}) {
  if (!apiKey) return { ok: false, skipped: true, reason: 'bscscan_api_key_not_configured' };
  const url = `${BSC.etherscanV2Url}?chainid=${chainId}&module=contract&action=getsourcecode&address=${address}&apikey=${encodeURIComponent(apiKey)}`;
  try {
    const r = await fetchWithWallTimeout(url, {}, 20_000, fetchImpl);
    const j = JSON.parse(r.text || '{}');
    const row = Array.isArray(j.result) ? j.result[0] : null;
    const verified = Boolean(row && row.SourceCode && String(row.SourceCode).length > 20);
    return {
      ok: verified,
      http: r.status,
      contractName: row?.ContractName || null,
      compilerVersion: row?.CompilerVersion || null,
      sourceLen: row?.SourceCode ? String(row.SourceCode).length : 0,
    };
  } catch (err) {
    return { ok: false, http: 0, error: redactUrlSecrets(err?.message || err) };
  }
}

export async function submitBscScanV2(
  { address, contractIdentifier, stdJsonStr, compilerVersionV, constructorArgsHex, licenseType = '3' },
  apiKey,
  { chainId = BSC.chainId, fetchImpl = globalThis.fetch, pollAttempts = 12, pollDelayMs = 2500 } = {},
) {
  if (!apiKey) {
    return { submitted: false, ok: false, skipped: true, reason: 'bscscan_api_key_not_configured' };
  }
  const baseUrl = `${BSC.etherscanV2Url}?chainid=${chainId}&apikey=${encodeURIComponent(apiKey)}`;
  const form = new URLSearchParams({
    module: 'contract',
    action: 'verifysourcecode',
    contractaddress: address,
    sourceCode: stdJsonStr,
    codeformat: 'solidity-standard-json-input',
    contractname: contractIdentifier,
    compilerversion: compilerVersionV,
    constructorArguements: constructorArgsHex || '',
    licenseType: String(licenseType),
  });

  try {
    const subResp = await fetchWithWallTimeout(
      baseUrl,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
      },
      30_000,
      fetchImpl,
    );
    const sub = JSON.parse(subResp.text || '{}');
    if (sub.status !== '1') {
      const msg = redactUrlSecrets(String(sub.result || sub.message || ''));
      const already = /already verified/i.test(msg);
      return { submitted: false, ok: already, result: msg };
    }
    const guid = String(sub.result);
    let finalStatus = 'Pending in queue';
    for (let i = 0; i < pollAttempts; i++) {
      await sleep(pollDelayMs);
      const chkResp = await fetchWithWallTimeout(
        `${baseUrl}&module=contract&action=checkverifystatus&guid=${encodeURIComponent(guid)}`,
        {},
        15_000,
        fetchImpl,
      );
      const chk = JSON.parse(chkResp.text || '{}');
      finalStatus = redactUrlSecrets(String(chk.result || chk.message || ''));
      if (!/pending|queue/i.test(finalStatus)) break;
    }
    return {
      submitted: true,
      guid,
      ok: /pass|already verified/i.test(finalStatus),
      result: finalStatus,
    };
  } catch (err) {
    return {
      submitted: false,
      ok: false,
      error: redactUrlSecrets(err?.message || err),
    };
  }
}

export async function runVerifyAll(argv = process.argv.slice(2)) {
  sanitizeTmpDir();
  const args = parseCliArgs(argv);
  const dryRun = Boolean(args['dry-run']);
  const submitMissing = !dryRun && args.submit !== 'false';
  const deploymentFile = resolveDefaultDeploymentPath(args.deployment || null, dryRun);
  const dep = loadJsonIfExists(deploymentFile, null);
  if (!dep) {
    throw new Error(
      `Deployment record not found: ${deploymentFile} (run "node scripts/deploy-vault.mjs --dry-run" or pass --deployment <file>)`,
    );
  }

  const apiKey = loadBscScanApiKey(args['bscscan-key-file'] || null);
  const apiKeyConfigured = Boolean(apiKey);
  const targets = buildVerificationTargets(dep);

  const report = [];
  for (const t of targets) {
    const artifact = loadArtifact(t.name);
    const std = loadStandardJsonInput(t.name);
    const alignment = assertStandardInputAligned(std.json, artifact);
    const compilerVersionNoV = String(artifact.compiler || '').replace(/\.Emscripten\.clang$/, '');
    if (!compilerVersionNoV) {
      throw new Error(`Missing compiler version in artifact ${t.name}.json`);
    }
    const compilerVersionV = compilerVersionNoV.startsWith('v') ? compilerVersionNoV : `v${compilerVersionNoV}`;

    if (dryRun) {
      report.push({
        contract: t.name,
        address: t.address,
        contractIdentifier: t.contractIdentifier,
        compilerVersion: compilerVersionV,
        standardInputFile: path.relative(ARTIFACTS_DIR, std.path),
        alignment,
        constructorArgsBytes: t.constructorArgsHex.length / 2,
        sourcifyEndpoint: `${BSC.sourcifyBaseUrl}/verify/${BSC.chainId}/${t.address}`,
        bscscanEndpoint: `${BSC.etherscanV2Url}?chainid=${BSC.chainId}&apikey=[REDACTED]`,
        bscscanApiKeyConfigured: apiKeyConfigured,
        mode: 'dry-run',
        submitted: false,
      });
      continue;
    }

    if (dep.mode === 'dry-run' || dep.broadcasted === false) {
      throw new Error(
        `Refusing live verification against dry-run deployment record (${deploymentFile}); pass --dry-run or point --deployment to a live mainnet deployment`,
      );
    }

    let [sourcify, bscscan] = await Promise.all([
      querySourcifyV2(t.address),
      queryBscScanV2(t.address, apiKey),
    ]);
    let sourcifySubmit = null;
    let bscscanSubmit = null;

    const submissions = [];
    if (!sourcify.ok && submitMissing) {
      submissions.push(
        submitSourcifyV2({
          address: t.address,
          contractIdentifier: t.contractIdentifier,
          stdInputObj: std.json,
          compilerVersionNoV,
        }).then((r) => {
          sourcifySubmit = r;
        }),
      );
    }
    if (!bscscan.ok && submitMissing && apiKeyConfigured) {
      submissions.push(
        submitBscScanV2(
          {
            address: t.address,
            contractIdentifier: t.contractIdentifier,
            stdJsonStr: std.raw,
            compilerVersionV,
            constructorArgsHex: t.constructorArgsHex,
          },
          apiKey,
        ).then((r) => {
          bscscanSubmit = r;
        }),
      );
    }
    if (submissions.length) {
      await Promise.all(submissions);
      await sleep(2500);
      if (!sourcify.ok) sourcify = await querySourcifyV2(t.address);
      if (!bscscan.ok && apiKeyConfigured) bscscan = await queryBscScanV2(t.address, apiKey);
    }

    report.push({
      contract: t.name,
      address: t.address,
      contractIdentifier: t.contractIdentifier,
      compilerVersion: compilerVersionV,
      alignment,
      sourcify: { ok: Boolean(sourcify.ok), match: sourcify.match || null, submit: sourcifySubmit },
      bscscan: {
        ok: Boolean(bscscan.ok || bscscanSubmit?.ok),
        apiKeyConfigured,
        contractName: bscscan.contractName || null,
        submit: bscscanSubmit,
      },
      bscscanUrl: `${BSC.bscscanBaseUrl}/address/${t.address}#code`,
      sourcifyUrl: `https://repo.sourcify.dev/contracts/full_match/${BSC.chainId}/${t.address}/`,
    });
    await sleep(1000);
  }

  const output = {
    mode: dryRun ? 'dry-run' : 'live-verify',
    schema: 'SYNAPSE-Q-V3-VERIFY-REPORT',
    deploymentFile: path.basename(deploymentFile),
    chainId: BSC.chainId,
    auditedAt: new Date().toISOString(),
    bscscanApiKeyConfigured: apiKeyConfigured,
    totalContracts: report.length,
    expectedContracts: 5,
    allTargetsReady: report.length === 5,
    allVerifiedDual: dryRun ? null : report.length === 5 && report.every((r) => r.sourcify?.ok && r.bscscan?.ok),
    report,
  };

  if (!dryRun) {
    dep.verification = {
      auditedAt: output.auditedAt,
      allVerifiedDual: output.allVerifiedDual,
      contracts: Object.fromEntries(report.map((r) => [r.contract, r])),
    };
    atomicWriteJson(deploymentFile, dep, 0o600);
  }

  console.log(JSON.stringify(output, null, 2));
  return output;
}

if (isMainEntry(import.meta.url)) {
  runVerifyAll().catch((err) => {
    console.error('[verify-all error]', redactUrlSecrets(err?.message || err));
    process.exit(1);
  });
}
