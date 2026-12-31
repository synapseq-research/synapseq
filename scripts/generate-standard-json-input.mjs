#!/usr/bin/env node
/**
 * Deterministic Standard-JSON-Input & Reproducibility Manifest Generator
 * for SynapseQ V3 (5 production contracts + 2 libraries) on BNB Smart Chain Mainnet (chainId = 56):
 *   - Contracts: DualPQHookeVerifier, YulActorCriticBrain, SynapseFloorCreditBank,
 *                NeuroQuantumFlapVaultV3, SynapseUISchema
 *   - Libraries: BscPqcAndCas20Lib, SynapseMathLib
 *
 * Outputs:
 *   1) `artifacts/verify/<ContractName>.standard-json.json` — minimal transitive-closure
 *      Solidity Standard-JSON-Input files strictly conforming to BscScan V2 & Sourcify v2.
 *   2) `artifacts/verify/all-production.standard-json.json` — full canonical production source tree.
 *   3) `artifacts/reproducibility-manifest.json` — cryptographic SHA-256 / Keccak-256 manifest
 *      of all sources, compiled creation/runtime bytecodes, EIP-170 24,576-byte checks,
 *      YulActorCriticBrain storage layout assertions (slots 0..22), and live recompile proofs.
 *
 * Hard Locks (Zero Drift Allowed):
 *   - solc version: 0.8.30
 *   - viaIR: false
 *   - optimizer: { enabled: true, runs: 200 }
 *   - evmVersion: "cancun"
 *   - EIP-170 runtime bytecode limit: <= 24,576 bytes
 *
 * Security: Strictly read-only on `contracts/**` and `artifacts/*.json`; NEVER accesses `runtime/`,
 * private keys, API keys, or environment secrets.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

function loadWorkspaceModule(name) {
  return require(name);
}

const solc = loadWorkspaceModule('solc');
const ethersPkg = loadWorkspaceModule('ethers');
const ethers = ethersPkg.ethers || ethersPkg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const CONTRACTS_DIR = path.join(ROOT, 'contracts');
const ARTIFACTS_DIR = path.join(ROOT, 'artifacts');
const VERIFY_DIR = path.join(ARTIFACTS_DIR, 'verify');
const MANIFEST_PATH = path.join(ARTIFACTS_DIR, 'reproducibility-manifest.json');

export const LOCKED_COMPILER = Object.freeze({
  requiredSemver: '0.8.30',
  viaIR: false,
  optimizer: Object.freeze({ enabled: true, runs: 200 }),
  evmVersion: 'cancun',
  eip170LimitBytes: 24_576,
});

export const REQUIRED_V3_CONTRACTS = Object.freeze([
  'DualPQHookeVerifier',
  'YulActorCriticBrain',
  'SynapseFloorCreditBank',
  'NeuroQuantumFlapVaultV3',
  'SynapseUISchema',
]);

export const REQUIRED_V3_LIBRARIES = Object.freeze([
  'BscPqcAndCas20Lib',
  'SynapseMathLib',
]);

const EXPECTED_BRAIN_STORAGE_SLOTS = Object.freeze({
  _w1: '0',
  _b1: '8',
  _w2: '9',
  _b2: '14',
  _hPrev: '15',
  _xEma: '16',
  _w2Anchor: '17',
  _b2Anchor: '22',
});

function sha256Hex(bufOrStr) {
  return '0x' + crypto.createHash('sha256').update(bufOrStr).digest('hex');
}

function sha256BytesHex(hexWithPrefix) {
  const clean = String(hexWithPrefix || '').replace(/^0x/i, '');
  return sha256Hex(Buffer.from(clean, 'hex'));
}

function keccak256Utf8(str) {
  return ethers.keccak256(ethers.toUtf8Bytes(str));
}

function keccak256HexBytes(hexWithPrefix) {
  const clean = String(hexWithPrefix || '').replace(/^0x/i, '');
  return ethers.keccak256('0x' + clean);
}

/**
 * Recursively collects production `.sol` files under `contracts/` (strictly excluding `test/`).
 * Keys are deterministic POSIX relative paths sorted lexicographically.
 */
function collectProductionSources(baseDir) {
  const raw = [];
  function walk(dir, prefix = '') {
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (rel === 'test' || rel.startsWith('test/')) continue;
        walk(full, rel);
      } else if (entry.isFile() && entry.name.endsWith('.sol')) {
        raw.push({ rel, full });
      }
    }
  }
  walk(baseDir);
  raw.sort((a, b) => a.rel.localeCompare(b.rel));

  const map = {};
  for (const { rel, full } of raw) {
    const content = fs.readFileSync(full, 'utf8');
    map[rel] = { content };
  }
  return map;
}

/**
 * Strips single-line and block comments so import resolution never matches commented-out imports.
 */
function stripSolidityComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ');
}

/**
 * Extracts direct Solidity import paths from a source file and resolves them against `allSources`.
 */
function resolveDirectImports(sourceRel, content, allSources) {
  const stripped = stripSolidityComments(content);
  const imports = [];
  const re = /\bimport\s+(?:[^;"']*?\bfrom\s+)?["']([^"']+)["']\s*;/g;
  let m;
  while ((m = re.exec(stripped)) !== null) {
    const rawTarget = m[1];
    const dir = path.posix.dirname(sourceRel);
    const resolved = path.posix.normalize(dir === '.' ? rawTarget : path.posix.join(dir, rawTarget));
    if (!allSources[resolved]) {
      throw new Error(`Unresolved Solidity import "${rawTarget}" (resolved "${resolved}") in ${sourceRel}`);
    }
    imports.push(resolved);
  }
  return imports;
}

/**
 * Computes deterministic, lexicographically sorted transitive source closure for an entry `.sol` file.
 */
function collectTransitiveClosure(entryRel, allSources) {
  const visited = new Set();
  const queue = [entryRel];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (visited.has(cur)) continue;
    if (!allSources[cur]) {
      throw new Error(`Source file not found in contracts/: ${cur}`);
    }
    visited.add(cur);
    const deps = resolveDirectImports(cur, allSources[cur].content, allSources);
    for (const d of deps) {
      if (!visited.has(d)) queue.push(d);
    }
  }
  const sortedKeys = [...visited].sort((a, b) => a.localeCompare(b));
  const closure = {};
  for (const k of sortedKeys) {
    closure[k] = { content: allSources[k].content };
  }
  return closure;
}

/**
 * Builds canonical Solidity Standard-JSON-Input locked to BscScan V2 + Sourcify v2 settings.
 */
function buildLockedStandardJsonInput(sourcesMap, { includeVerificationExtras = false } = {}) {
  const sortedSources = {};
  for (const k of Object.keys(sourcesMap).sort((a, b) => a.localeCompare(b))) {
    sortedSources[k] = { content: sourcesMap[k].content };
  }
  const selection = includeVerificationExtras
    ? ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object', 'evm.deployedBytecode.immutableReferences', 'metadata']
    : ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object', 'metadata'];

  return {
    language: 'Solidity',
    sources: sortedSources,
    settings: {
      optimizer: {
        enabled: LOCKED_COMPILER.optimizer.enabled,
        runs: LOCKED_COMPILER.optimizer.runs,
      },
      viaIR: LOCKED_COMPILER.viaIR,
      evmVersion: LOCKED_COMPILER.evmVersion,
      outputSelection: {
        '*': {
          '*': selection,
        },
      },
    },
  };
}

function compileStandardJsonStrict(stdInput, label) {
  const out = JSON.parse(solc.compile(JSON.stringify(stdInput)));
  const errors = (out.errors || []).filter((e) => e.severity === 'error');
  if (errors.length > 0) {
    throw new Error(
      `Solc compilation failed for ${label}:\n` + errors.map((e) => e.formattedMessage || e.message).join('\n'),
    );
  }
  return out;
}

/**
 * Extracts CBOR metadata hash tail (last 2 bytes = CBOR length) from compiled bytecode if present.
 */
function extractMetadataTail(hexWithoutPrefix) {
  if (!hexWithoutPrefix || hexWithoutPrefix.length < 4) return null;
  const buf = Buffer.from(hexWithoutPrefix, 'hex');
  if (buf.length < 2) return null;
  const cborLen = buf.readUInt16BE(buf.length - 2);
  if (cborLen === 0 || cborLen + 2 > buf.length) return null;
  const cborSlice = buf.subarray(buf.length - 2 - cborLen, buf.length - 2);
  return {
    cborBytes: cborLen,
    cborHex: '0x' + cborSlice.toString('hex'),
  };
}

function parseCompilerVersionInfo(rawVersion) {
  const v = String(rawVersion || '');
  const noEmscripten = v.replace(/\.Emscripten\.clang$/, '');
  const m = noEmscripten.match(/^(\d+\.\d+\.\d+)\+commit\.([0-9a-fA-F]+)$/);
  if (!m) {
    throw new Error(`Unexpected solc version string: ${v}`);
  }
  const [, semver, commit] = m;
  if (semver !== LOCKED_COMPILER.requiredSemver) {
    throw new Error(
      `Locked compiler violation: expected solc ${LOCKED_COMPILER.requiredSemver}, got ${semver} (${v})`,
    );
  }
  return {
    raw: v,
    semver,
    commit,
    sourcifyCompilerVersion: noEmscripten,
    bscscanCompilerVersion: `v${noEmscripten}`,
  };
}

function countImmutableReferences(immutableRefsObj) {
  if (!immutableRefsObj || typeof immutableRefsObj !== 'object') return 0;
  let total = 0;
  for (const arr of Object.values(immutableRefsObj)) {
    if (Array.isArray(arr)) total += arr.length;
  }
  return total;
}

function verifyArtifactSettingsLocked(artifact, compilerInfo) {
  const name = artifact.contractName || '<unknown>';
  if (artifact.viaIR !== LOCKED_COMPILER.viaIR) {
    throw new Error(`Artifact ${name} violates viaIR lock: got ${String(artifact.viaIR)} (must be false)`);
  }
  if (Number(artifact.optimizerRuns) !== LOCKED_COMPILER.optimizer.runs) {
    throw new Error(
      `Artifact ${name} violates optimizer.runs lock: got ${artifact.optimizerRuns} (must be ${LOCKED_COMPILER.optimizer.runs})`,
    );
  }
  if (String(artifact.evmVersion) !== LOCKED_COMPILER.evmVersion) {
    throw new Error(
      `Artifact ${name} violates evmVersion lock: got ${artifact.evmVersion} (must be ${LOCKED_COMPILER.evmVersion})`,
    );
  }
  if (String(artifact.compiler || '') !== compilerInfo.raw) {
    throw new Error(
      `Artifact ${name} compiler version mismatch: artifact=${artifact.compiler} vs active solc=${compilerInfo.raw}`,
    );
  }
}

function verifyBrainStorageLayoutIfPresent(artifact) {
  const storage = artifact?.storageLayout?.storage;
  if (!Array.isArray(storage)) {
    return { checked: false, ok: false, reason: 'storageLayout absent in artifact' };
  }
  const actual = {};
  for (const [label, expectedSlot] of Object.entries(EXPECTED_BRAIN_STORAGE_SLOTS)) {
    const row = storage.find((s) => s.label === label);
    if (!row || String(row.slot) !== expectedSlot) {
      throw new Error(
        `YulActorCriticBrain storageLayout mismatch for "${label}": expected slot ${expectedSlot}, got ${row?.slot}`,
      );
    }
    actual[label] = Number(row.slot);
  }
  return { checked: true, ok: true, slots: actual };
}

export function generateStandardJsonInputs() {
  const compilerInfo = parseCompilerVersionInfo(solc.version());
  const prodSources = collectProductionSources(CONTRACTS_DIR);
  const sourceNames = Object.keys(prodSources);
  if (sourceNames.length === 0) {
    throw new Error(`No production Solidity files found under ${CONTRACTS_DIR}`);
  }

  fs.mkdirSync(VERIFY_DIR, { recursive: true });

  // 1) Build & compile full canonical production Standard-JSON-Input
  const allProdStdJson = buildLockedStandardJsonInput(prodSources, { includeVerificationExtras: false });
  const allProdStdJsonStr = JSON.stringify(allProdStdJson, null, 2) + '\n';
  const allProdVerifyFile = path.join(VERIFY_DIR, 'all-production.standard-json.json');
  fs.writeFileSync(allProdVerifyFile, allProdStdJsonStr, 'utf8');

  const allProdCompiled = compileStandardJsonStrict(
    buildLockedStandardJsonInput(prodSources, { includeVerificationExtras: true }),
    'all-production.standard-json.json',
  );

  // 2) Compute deterministic source digests (SHA-256 + Keccak-256 matching Solidity metadata)
  const sourcesManifest = {};
  for (const rel of sourceNames) {
    const content = prodSources[rel].content;
    const buf = Buffer.from(content, 'utf8');
    sourcesManifest[rel] = {
      bytes: buf.length,
      lines: content.split('\n').length,
      sha256: sha256Hex(buf),
      keccak256: keccak256Utf8(content),
    };
  }

  // 3) Enumerate all compiled production contracts with non-empty bytecode
  const discoveredContracts = [];
  for (const [sourceFile, contractsInFile] of Object.entries(allProdCompiled.contracts || {})) {
    for (const [contractName, data] of Object.entries(contractsInFile || {})) {
      const creationObj = data?.evm?.bytecode?.object || '';
      const runtimeObj = data?.evm?.deployedBytecode?.object || '';
      if (!creationObj && !runtimeObj) continue;
      const isLibrary = sourceFile.startsWith('lib/') && runtimeObj.length / 2 <= 100 && contractName.endsWith('Lib');
      discoveredContracts.push({
        contractName,
        sourceFile,
        isLibrary,
        creationObj,
        runtimeObj,
        immutableRefs: data?.evm?.deployedBytecode?.immutableReferences || {},
        metadataRaw: data?.metadata || '',
      });
    }
  }
  discoveredContracts.sort((a, b) => a.contractName.localeCompare(b.contractName));

  // 4) Generate per-contract minimal-closure Standard-JSON-Input & prove byte-for-byte reproduction
  const contractsManifest = {};
  let brainStorageCheck = null;
  let allWithinEip170 = true;
  let allBytecodesReproduced = true;

  for (const item of discoveredContracts) {
    const { contractName, sourceFile, isLibrary } = item;
    const contractIdentifier = `${sourceFile}:${contractName}`;

    // Load compiled artifact from `artifacts/<ContractName>.json` and assert locked settings + match
    const artifactPath = path.join(ARTIFACTS_DIR, `${contractName}.json`);
    if (!fs.existsSync(artifactPath)) {
      throw new Error(
        `Missing compiled artifact ${artifactPath} for ${contractIdentifier} (run "npm run compile" first)`,
      );
    }
    const artifact = JSON.parse(fs.readFileSync(artifactPath, 'utf8'));
    verifyArtifactSettingsLocked(artifact, compilerInfo);

    if (contractName === 'YulActorCriticBrain') {
      brainStorageCheck = verifyBrainStorageLayoutIfPresent(artifact);
    }

    const closureSources = collectTransitiveClosure(sourceFile, prodSources);
    const perContractStdJson = buildLockedStandardJsonInput(closureSources, { includeVerificationExtras: false });
    const perContractStdJsonStr = JSON.stringify(perContractStdJson, null, 2) + '\n';

    const stdJsonRelPath = `artifacts/verify/${contractName}.standard-json.json`;
    const stdJsonAbsPath = path.join(ROOT, stdJsonRelPath);
    fs.writeFileSync(stdJsonAbsPath, perContractStdJsonStr, 'utf8');

    // Recompile the exact saved per-contract Standard-JSON-Input to prove 100% deterministic reproduction!
    const perCompiled = compileStandardJsonStrict(
      buildLockedStandardJsonInput(closureSources, { includeVerificationExtras: true }),
      `${contractName}.standard-json.json`,
    );
    const perData = perCompiled.contracts?.[sourceFile]?.[contractName];
    if (!perData) {
      throw new Error(`Recompile output missing ${contractIdentifier}`);
    }
    const reCreationHex = '0x' + (perData.evm?.bytecode?.object || '');
    const reRuntimeHex = '0x' + (perData.evm?.deployedBytecode?.object || '');
    const fullCreationHex = '0x' + item.creationObj;
    const fullRuntimeHex = '0x' + item.runtimeObj;

    const creationMatchesArtifact = reCreationHex.toLowerCase() === String(artifact.bytecode || '').toLowerCase();
    const runtimeMatchesArtifact = reRuntimeHex.toLowerCase() === String(artifact.deployedBytecode || '').toLowerCase();
    const creationMatchesAllProd = reCreationHex.toLowerCase() === fullCreationHex.toLowerCase();
    const runtimeMatchesAllProd = reRuntimeHex.toLowerCase() === fullRuntimeHex.toLowerCase();

    const reproduced =
      creationMatchesArtifact && runtimeMatchesArtifact && creationMatchesAllProd && runtimeMatchesAllProd;
    if (!reproduced) {
      allBytecodesReproduced = false;
      throw new Error(
        `Determinism failure for ${contractIdentifier}: per-contract Standard-JSON recompile does not match compiled artifact byte-for-byte!`,
      );
    }

    // Verify metadata.sources keccak256 hashes match our computed source hashes
    let metadataParsed = null;
    if (perData.metadata) {
      metadataParsed = JSON.parse(perData.metadata);
      for (const [mSrc, mInfo] of Object.entries(metadataParsed.sources || {})) {
        if (!sourcesManifest[mSrc] || mInfo.keccak256 !== sourcesManifest[mSrc].keccak256) {
          throw new Error(`Metadata keccak256 mismatch for source ${mSrc} in ${contractIdentifier}`);
        }
      }
    }

    const creationBytes = (reCreationHex.length - 2) / 2;
    const runtimeBytes = (reRuntimeHex.length - 2) / 2;
    const eip170Passed = runtimeBytes <= LOCKED_COMPILER.eip170LimitBytes;
    if (!eip170Passed) {
      allWithinEip170 = false;
    }

    const immutableRefsCount = countImmutableReferences(perData.evm?.deployedBytecode?.immutableReferences);
    const metadataTail = extractMetadataTail(perData.evm?.deployedBytecode?.object || '');

    contractsManifest[contractName] = {
      contractName,
      sourceFile,
      contractIdentifier,
      kind: isLibrary ? 'library' : 'deployable-contract',
      sourceClosureFiles: Object.keys(closureSources),
      standardJsonInput: {
        path: stdJsonRelPath,
        bytes: Buffer.byteLength(perContractStdJsonStr, 'utf8'),
        sha256: sha256Hex(perContractStdJsonStr),
      },
      bytecode: {
        creationBytes,
        runtimeBytes,
        eip170LimitBytes: LOCKED_COMPILER.eip170LimitBytes,
        eip170HeadroomBytes: LOCKED_COMPILER.eip170LimitBytes - runtimeBytes,
        eip170UtilizationPct: Number(((runtimeBytes / LOCKED_COMPILER.eip170LimitBytes) * 100).toFixed(2)),
        eip170Passed,
        creationBytecodeSha256: sha256BytesHex(reCreationHex),
        runtimeBytecodeSha256: sha256BytesHex(reRuntimeHex),
        compiledRuntimeKeccak256: keccak256HexBytes(reRuntimeHex),
        immutableSlotReferences: immutableRefsCount,
        noteOnImmutables:
          immutableRefsCount > 0
            ? 'Contract embeds Solidity immutables; on-chain runtime bytecode substitutes constructor immutable values at these offsets (handled natively by BscScan V2 & Sourcify v2).'
            : 'No constructor-patched immutables; compiledRuntimeKeccak256 matches on-chain EXTCODEHASH identically.',
        metadataCborTail: metadataTail,
      },
      reproducibility: {
        artifactBytecodeExactMatch: creationMatchesArtifact && runtimeMatchesArtifact,
        fullTreeBytecodeExactMatch: creationMatchesAllProd && runtimeMatchesAllProd,
        metadataSourceKeccakVerified: Boolean(metadataParsed),
        verified: reproduced,
      },
    };
  }

  if (!allWithinEip170) {
    throw new Error(`One or more production contracts exceed EIP-170 runtime limit (${LOCKED_COMPILER.eip170LimitBytes} B)`);
  }

  for (const reqContract of REQUIRED_V3_CONTRACTS) {
    if (!contractsManifest[reqContract] || contractsManifest[reqContract].kind !== 'deployable-contract') {
      throw new Error(`Missing required V3 deployable production contract in build: ${reqContract}`);
    }
  }
  for (const reqLib of REQUIRED_V3_LIBRARIES) {
    if (!contractsManifest[reqLib] || contractsManifest[reqLib].kind !== 'library') {
      throw new Error(`Missing required V3 production library in build: ${reqLib}`);
    }
  }
  if (!brainStorageCheck || !brainStorageCheck.ok) {
    throw new Error(
      `YulActorCriticBrain storageLayout slots 0..22 assertion failed: ${brainStorageCheck?.reason || 'not checked'}`,
    );
  }

  const deployableCount = Object.values(contractsManifest).filter((c) => c.kind === 'deployable-contract').length;
  const libraryCount = Object.values(contractsManifest).filter((c) => c.kind === 'library').length;

  const deterministicCore = {
    schema: 'SYNAPSE-Q-V3-REPRODUCIBILITY-MANIFEST-V3',
    project: 'bsc-neuroquantum-vault-2027',
    protocol: 'SynapseQ V3 (NeuroQuantumFlapVaultV3 + SynapseFloorCreditBank + YulActorCriticBrain + DualPQHookeVerifier + SynapseUISchema)',
    chain: {
      name: 'BNB Smart Chain Mainnet',
      chainId: 56,
    },
    compiler: {
      semver: compilerInfo.semver,
      commit: compilerInfo.commit,
      rawVersion: compilerInfo.raw,
      bscscanV2CompilerVersion: compilerInfo.bscscanCompilerVersion,
      sourcifyV2CompilerVersion: compilerInfo.sourcifyCompilerVersion,
      settings: {
        optimizer: { ...LOCKED_COMPILER.optimizer },
        viaIR: LOCKED_COMPILER.viaIR,
        evmVersion: LOCKED_COMPILER.evmVersion,
      },
    },
    verificationPlatforms: {
      bscscanV2: {
        endpoint: 'https://api.etherscan.io/v2/api?chainid=56',
        codeformat: 'solidity-standard-json-input',
        licenseType: '3 (MIT)',
      },
      sourcifyV2: {
        endpointTemplate: 'https://sourcify.dev/server/v2/verify/56/<contractAddress>',
        matchTarget: 'exact_match',
      },
    },
    allProductionStandardJson: {
      path: 'artifacts/verify/all-production.standard-json.json',
      bytes: Buffer.byteLength(allProdStdJsonStr, 'utf8'),
      sha256: sha256Hex(allProdStdJsonStr),
      sourceCount: sourceNames.length,
    },
    inventory: {
      requiredContracts: [...REQUIRED_V3_CONTRACTS],
      requiredLibraries: [...REQUIRED_V3_LIBRARIES],
      deployableContractCount: deployableCount,
      libraryCount,
    },
    checks: {
      eip170LimitBytes: LOCKED_COMPILER.eip170LimitBytes,
      allWithinEip170,
      allBytecodesReproduced,
      brainStorageLayout: brainStorageCheck,
    },
    sources: sourcesManifest,
    contracts: contractsManifest,
  };

  const deterministicManifestSha256 = sha256Hex(JSON.stringify(deterministicCore));
  const fullManifest = {
    ...deterministicCore,
    deterministicManifestSha256,
    generatedAt: new Date().toISOString(),
  };

  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(fullManifest, null, 2) + '\n', 'utf8');
  return fullManifest;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  try {
    const manifest = generateStandardJsonInputs();
    console.log(
      `SynapseQ V3 Reproducible Standard-JSON Build OK | solc ${manifest.compiler.bscscanV2CompilerVersion} | viaIR=${manifest.compiler.settings.viaIR} | optimizer=${manifest.compiler.settings.optimizer.enabled} (runs=${manifest.compiler.settings.optimizer.runs}) | evm=${manifest.compiler.settings.evmVersion}`,
    );
    console.log(`Deterministic Manifest SHA-256: ${manifest.deterministicManifestSha256}`);
    console.log(
      `Production Inventory:           ${manifest.inventory.deployableContractCount} contracts + ${manifest.inventory.libraryCount} libraries (${Object.keys(manifest.sources).length} source files)`,
    );
    console.log(
      `Brain Storage Layout (0..22):   OK (${Object.entries(manifest.checks.brainStorageLayout.slots)
        .map(([k, v]) => `${k}=${v}`)
        .join(', ')})`,
    );
    console.log('\nContract Reproducibility & EIP-170 Matrix:');
    for (const c of Object.values(manifest.contracts)) {
      const b = c.bytecode;
      console.log(
        `  [OK] ${c.contractName.padEnd(26)} (${c.kind === 'library' ? 'lib' : 'ctr'}) runtime=${String(b.runtimeBytes).padStart(5)}/${b.eip170LimitBytes} B (${String(b.eip170UtilizationPct).padStart(5)}%) | headroom=${String(b.eip170HeadroomBytes).padStart(5)} B | rtSHA256=${b.runtimeBytecodeSha256.slice(0, 14)}... | stdJson=${c.standardJsonInput.path}`,
      );
    }
    console.log(`\nWritten: ${path.relative(ROOT, VERIFY_DIR)}/*.standard-json.json`);
    console.log(`Written: ${path.relative(ROOT, MANIFEST_PATH)}`);
  } catch (err) {
    console.error('[generate-standard-json-input FATAL]', err?.message || err);
    process.exit(1);
  }
}
