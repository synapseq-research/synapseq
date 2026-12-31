#!/usr/bin/env node
/**
 * Production Solidity compiler for SynapseQ V3.
 * Compiles with solc 0.8.30, viaIR: false, optimizer enabled (runs: 200), evmVersion: cancun
 * for deterministic verification on BscScan V2 and Sourcify v2.
 * Enforces EIP-170 runtime bytecode hard limit (<= 24,576 bytes) and verifies YulActorCriticBrain slots 0..22.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const solc = require('solc');

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const CONTRACTS_DIR = path.join(ROOT, 'contracts');
const ARTIFACTS_DIR = path.join(ROOT, 'artifacts');

function collectSolFiles(dir, prefix = '') {
  const sources = {};
  if (!fs.existsSync(dir)) return sources;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      Object.assign(sources, collectSolFiles(full, rel));
    } else if (entry.name.endsWith('.sol')) {
      sources[rel] = { content: fs.readFileSync(full, 'utf8') };
    }
  }
  return sources;
}

const t0 = Date.now();
const allSources = collectSolFiles(CONTRACTS_DIR);
const prodSources = Object.fromEntries(Object.entries(allSources).filter(([k]) => !k.startsWith('test/')));
const testFiles = Object.keys(allSources).filter((k) => k.startsWith('test/'));

const OPTIMIZER_RUNS = 200;

const prodStandardInput = {
  language: 'Solidity',
  sources: prodSources,
  settings: {
    optimizer: { enabled: true, runs: OPTIMIZER_RUNS },
    viaIR: false,
    evmVersion: 'cancun',
    outputSelection: {
      '*': {
        '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object', 'metadata', 'storageLayout'],
      },
    },
  },
};

console.log(
  `Compiling ${Object.keys(prodSources).length} production Solidity files (viaIR=false, optimizer=true, runs=${OPTIMIZER_RUNS}, evmVersion=cancun) with solc ${solc.version()}...`,
);
const prodT0 = Date.now();
const prodOutput = JSON.parse(solc.compile(JSON.stringify(prodStandardInput)));
const prodMs = Date.now() - prodT0;

let testOutput = { contracts: {}, errors: [] };
if (testFiles.length > 0) {
  const testInput = {
    language: 'Solidity',
    sources: allSources,
    settings: {
      optimizer: { enabled: true, runs: OPTIMIZER_RUNS },
      viaIR: false,
      evmVersion: 'cancun',
      outputSelection: Object.fromEntries(
        testFiles.map((f) => [f, { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'] }]),
      ),
    },
  };
  testOutput = JSON.parse(solc.compile(JSON.stringify(testInput)));
}

const allErrors = [...(prodOutput.errors || []), ...(testOutput.errors || [])];
const errors = allErrors.filter((e) => e.severity === 'error');
const warnings = allErrors.filter((e) => e.severity === 'warning');
for (const w of warnings) console.warn('[WARN]', w.formattedMessage.trim());
for (const e of errors) console.error('[ERR]', e.formattedMessage.trim());
if (errors.length > 0) {
  process.exit(1);
}

const output = {
  contracts: {
    ...(prodOutput.contracts || {}),
    ...(testOutput.contracts || {}),
  },
};

const savedStandardInput = {
  language: 'Solidity',
  sources: prodSources,
  settings: {
    optimizer: { enabled: true, runs: OPTIMIZER_RUNS },
    viaIR: false,
    evmVersion: 'cancun',
    outputSelection: {
      '*': {
        '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object', 'metadata'],
      },
    },
  },
};

fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
fs.writeFileSync(path.join(ARTIFACTS_DIR, 'standard-json-input.json'), JSON.stringify(savedStandardInput, null, 2) + '\n');

// Verify YulActorCriticBrain storage slots 0..22 remain exact
const brainStorage = prodOutput.contracts?.['YulActorCriticBrain.sol']?.YulActorCriticBrain?.storageLayout?.storage || [];
const expectedBrainSlots = {
  _w1: '0',
  _b1: '8',
  _w2: '9',
  _b2: '14',
  _hPrev: '15',
  _xEma: '16',
  _w2Anchor: '17',
  _b2Anchor: '22',
};
for (const [label, expectedSlot] of Object.entries(expectedBrainSlots)) {
  const row = brainStorage.find((s) => s.label === label);
  if (!row || String(row.slot) !== expectedSlot) {
    console.error(`FATAL: YulActorCriticBrain slot mismatch for ${label}: expected ${expectedSlot}, got ${row?.slot}`);
    process.exit(1);
  }
}
console.log(
  'Verified YulActorCriticBrain storageLayout slots 0..22: _w1=0..7, _b1=8, _w2=9..13, _b2=14, _hPrev=15, _xEma=16, _w2Anchor=17..21, _b2Anchor=22',
);

const REQUIRED_PROD_CONTRACTS = [
  'DualPQHookeVerifier',
  'YulActorCriticBrain',
  'SynapseFloorCreditBank',
  'NeuroQuantumFlapVaultV3',
  'SynapseUISchema',
];

const EIP170_LIMIT = 24576;
const summary = [];

for (const [file, contracts] of Object.entries(output.contracts || {})) {
  for (const [name, data] of Object.entries(contracts)) {
    const bytecode = data.evm?.bytecode?.object || '';
    const deployedBytecode = data.evm?.deployedBytecode?.object || '';
    const runtimeBytes = deployedBytecode.length / 2;
    const creationBytes = bytecode.length / 2;
    if (creationBytes === 0 && runtimeBytes === 0) continue;

    const isTest = file.startsWith('test/');
    const overLimit = !isTest && runtimeBytes > EIP170_LIMIT;
    summary.push({ file, name, creationBytes, runtimeBytes, overLimit, isTest });

    fs.writeFileSync(
      path.join(ARTIFACTS_DIR, `${name}.json`),
      JSON.stringify(
        {
          contractName: name,
          sourceName: file,
          compiler: solc.version(),
          optimizerRuns: OPTIMIZER_RUNS,
          viaIR: false,
          evmVersion: 'cancun',
          abi: data.abi,
          bytecode: bytecode ? `0x${bytecode}` : '0x',
          deployedBytecode: deployedBytecode ? `0x${deployedBytecode}` : '0x',
          storageLayout: data.storageLayout || null,
        },
        null,
        2,
      ) + '\n',
    );
  }
}

for (const reqName of REQUIRED_PROD_CONTRACTS) {
  if (!summary.some((s) => s.name === reqName && !s.isTest)) {
    console.error(`FATAL: Required V3 production contract missing from compile output: ${reqName}`);
    process.exit(1);
  }
}

console.log(`\nProduction compile time (viaIR=false, runs=${OPTIMIZER_RUNS}): ${prodMs}ms (total ${Date.now() - t0}ms)`);
console.log('Compiled contract sizes (EIP-170 runtime limit = 24,576 bytes):');
let failedLimit = false;
for (const row of summary) {
  const tag = row.overLimit ? 'FAIL (>24KB!)' : row.isTest ? 'TEST' : 'OK';
  if (row.overLimit) failedLimit = true;
  console.log(
    `  [${tag.padEnd(4)}] ${row.name.padEnd(32)} runtime=${String(row.runtimeBytes).padStart(6)} B  creation=${String(row.creationBytes).padStart(6)} B  (${row.file})`,
  );
}

if (failedLimit) {
  console.error('\nERROR: Production contract exceeds EIP-170 24,576-byte runtime limit!');
  process.exit(1);
}
console.log(`\nDone. Artifacts + standard-json-input.json written to ${ARTIFACTS_DIR}`);
