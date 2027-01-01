/**
 * Shared BSC Mainnet (chainId = 56) RPC pool & low-footprint infrastructure for SynapseQ V3
 * (`bsc-neuroquantum-vault-2027`).
 *
 * Operational design invariants:
 *  - BSC RPC priority order: Binance dataseeds, defibit, meowrpc first; publicnode last fallback.
 *  - RPC endpoint cooldown covering HTTP 401/403/429/5xx, forbidden, rate-limit, timeout, and trie errors.
 *  - Wall-clock bounded HTTP/1.1 fetch with full response body timeout & stream cancellation.
 *  - Monotonic block height tracking preventing failover onto lagging/regressed RPC heads.
 *  - Dynamic BSC gas price floor: max(eth_gasPrice * 1.2, 0.12 gwei), emergency 0.06 gwei.
 *  - Non-blocking short-circuit multi-RPC broadcaster separating `already_known` vs `nonce_too_low`.
 *  - Clean TMPDIR/TMP/TEMP handling & ESM `pm_exec_path` entrypoint guard.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

const ethersPkg = require('ethers');
export const ethers = ethersPkg.ethers || ethersPkg;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, '../..');
export const ARTIFACTS_DIR = path.join(PROJECT_ROOT, 'artifacts');
export const RUNTIME_DIR = path.join(PROJECT_ROOT, 'runtime');
export const DEFAULT_DEPLOYMENT_FILE = path.join(RUNTIME_DIR, 'deployment.json');
export const DEFAULT_V3_DEPLOYMENT_FILE = path.join(RUNTIME_DIR, 'deployment-v3.json');
export const DEFAULT_V3_DRY_RUN_FILE = path.join(RUNTIME_DIR, 'deployment-v3-dry-run.json');

// ---------------------------------------------------------------------------
// Verified BSC Mainnet (chainId = 56) Constants & Dynamic Gas Floors
// ---------------------------------------------------------------------------
export const BSC_DEFAULT_MIN_GAS_WEI = 120_000_000n; // 0.12 gwei BSC default floor
export const BSC_EMERGENCY_MIN_GAS_WEI = 60_000_000n; // 0.06 gwei emergency low-gas floor
export const BSC_REIMBURSE_MAX_GAS_CAP_WEI = 20_000_000_000n; // 20 gwei (matches SynapseMathLib)
export const BSC_BASEFEE_OFFSET_WEI = 50_000_000n; // +0.05 gwei priority headroom

export const BSC = Object.freeze({
  chainId: 56,
  name: 'BNB Smart Chain Mainnet',
  // Priority order: Binance dataseeds + defibit + meowrpc first; publicnode last fallback
  rpcUrls: [
    'https://bsc-dataseed1.binance.org',
    'https://bsc-dataseed2.binance.org',
    'https://bsc-dataseed.defibit.io',
    'https://bsc.meowrpc.com',
    'https://bsc-rpc.publicnode.com',
  ],
  stateOverrideRpcUrls: [
    'https://bsc-rpc.publicnode.com',
    'https://bsc-dataseed1.binance.org',
  ],
  portal: '0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0',
  guardian: '0x9e27098dcD8844bcc6287a557E0b4D09C86B8a4b',
  pancakeRouter: '0x10ED43C718714eb63d5aA57B78B54704E256024E',
  pancakeFactory: '0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73',
  pancakeV2Router: '0x10ED43C718714eb63d5aA57B78B54704E256024E',
  pancakeV2Factory: '0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73',
  pancakeV3Router: '0x13f4EA83D0bd40E75C8222255bc855a974568Dd4',
  pancakeV3Factory: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865',
  wbnb: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',
  dead: '0x000000000000000000000000000000000000dEaD',
  mlVerifier: '0xaf966d966d97883a8bb52f57a8933ac36fb77126',
  slhVerifier: '0xaa9b58ff401a68c546c6367549f37a8e91d45011',
  nativeMlPrecompile: '0x0000000000000000000000000000000000000071',
  nativeSlhPrecompile: '0x0000000000000000000000000000000000000072',
  cas20Factory: '0xCA5f000000000000000000000000000000000000',
  bscscanBaseUrl: 'https://bscscan.com',
  sourcifyBaseUrl: 'https://sourcify.dev/server/v2',
  etherscanV2Url: 'https://api.etherscan.io/v2/api',
});

// ---------------------------------------------------------------------------
// Minimal Verified ABIs (exact match to contracts/*.sol)
// ---------------------------------------------------------------------------
export const PORTAL_ABI = [
  'function quoteExactInput(tuple(address inputToken, address outputToken, uint256 inputAmount) params) returns (uint256 outputAmount)',
  'function getTokenV8(address token) view returns (tuple(uint8 status, uint256 reserve, uint256 circulatingSupply, uint256 price, uint8 tokenVersion, uint256 r, uint256 h, uint256 k, uint256 dexSupplyThresh, address quoteTokenAddress, bool nativeToQuoteSwapEnabled, bytes32 extensionID, uint256 buyTaxRate, uint256 sellTaxRate, address pool, uint256 progress, uint8 lpFeeProfile, uint8 dexId))',
  'function getTokenV5(address token) view returns (tuple(uint8 status, uint256 reserve, uint256 circulatingSupply, uint256 price, uint8 tokenVersion, uint256 r, uint256 h, uint256 k, uint256 dexSupplyThresh, address quoteTokenAddress, bool nativeToQuoteSwapEnabled, bytes32 extensionID))',
];

export const DEX_VENUE = Object.freeze({
  FLAP_CURVE: 0,
  PANCAKE_V2: 1,
  PANCAKE_V3: 2,
});

export const DEX_VENUE_NAMES = Object.freeze(['FLAP_CURVE', 'PANCAKE_V2', 'PANCAKE_V3']);

export const PANCAKE_ROUTER_ABI = [
  'function getAmountsOut(uint256 amountIn, address[] calldata path) view returns (uint256[] memory amounts)',
];

export const PANCAKE_V3_POOL_MIN_ABI = [
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function fee() view returns (uint24)',
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint32 feeProtocol, bool unlocked)',
];

export const ERC20_MIN_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function totalSupply() view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
];

export const PQ_VERIFIER_MIN_ABI = [
  'function mlVerifier() view returns (address)',
  'function slhVerifier() view returns (address)',
  'function mlVerifierCodehash() view returns (bytes32)',
  'function slhVerifierCodehash() view returns (bytes32)',
  'function mlPubKeyHash() view returns (bytes32)',
  'function slhPubKeyHash() view returns (bytes32)',
  'function singleNonces(address consumer) view returns (uint256)',
  'function dualEpochs(address consumer) view returns (uint256)',
  'function currentHashChainTip(address consumer) view returns (bytes32)',
  'function computeSinglePQDigest(address consumer, bytes32 action, bytes32 payloadHash) view returns (bytes32)',
  'function computeDualPQDigest(address consumer, bytes32 action, bytes32 payloadHash) view returns (bytes32)',
  'function verifyExternalMLDSA(bytes32 digest, bytes mlPubKey, bytes mlSig) view returns (bool ok, bool usedNative)',
  'function consumeSingleMLDSA(bytes32 action, bytes32 payloadHash, bytes mlPubKey, bytes mlSig) returns (uint256 consumedNonce, bool usedNativeMl)',
  'function consumeDualPQHashChain(bytes32 expectedPrevTip, bytes32 action, bytes32 payloadHash, tuple(bytes mlPubKey, bytes mlSig, bytes slhPubKey, bytes slhSig) proof) returns (bytes32 newTip, uint256 newEpoch, bool usedNativeMl, bool usedNativeSlh)',
  'function nativePrecompilesActive() view returns (bool mlNative, bool slhNative)',
];

export const BRAIN_MIN_ABI = [
  'function ACTION_DEEP_WEIGHTS_UPGRADE() view returns (bytes32)',
  'function pqVerifier() view returns (address)',
  'function bootstrapper() view returns (address)',
  'function vault() view returns (address)',
  'function vaultBound() view returns (bool)',
  'function epoch() view returns (uint256)',
  'function lastEvolveBlock() view returns (uint256)',
  'function lastRegimeCode() view returns (uint8)',
  'function synapseHash() view returns (bytes32)',
  'function brainSnapshot() view returns (uint48 ep, uint8 regime, bytes32 synHash)',
  'function currentRegimeTelemetry() view returns (uint8 regimeCode, string regimeLabel, uint48 currentEpoch, int16 lastCriticVQ12, tuple(uint16 burnSplitBps, uint16 auctionDecayLambdaBps, uint16 surgeAggressionBps, uint16 antiMevMaxSlippageBps, int32 criticValueQ12) lastPolicy, bytes32 currentSynapseHash)',
  'function inferSmoothed(int16[8] rawX) view returns (tuple(uint16 burnSplitBps, uint16 auctionDecayLambdaBps, uint16 surgeAggressionBps, uint16 antiMevMaxSlippageBps, int32 criticValueQ12))',
  'function bindVault(address vault_)',
];

export const CREDIT_BANK_MIN_ABI = [
  'function pqVerifier() view returns (address)',
  'function portal() view returns (address)',
  'function bootstrapper() view returns (address)',
  'function vault() view returns (address)',
  'function token() view returns (address)',
  'function bound() view returns (bool)',
  'function floorReserveBNB() view returns (uint256)',
  'function totalActiveDebtBNB() view returns (uint256)',
  'function totalLockedCollateral() view returns (uint256)',
  'function loanCount() view returns (uint256)',
  'function nextLoanId() view returns (uint256)',
  'function observedBurnTaxBps() view returns (uint16)',
  'function effectiveCirculating() view returns (uint256)',
  'function totalFloorBacking() view returns (uint256)',
  'function provableFloorPrice() view returns (uint256)',
  'function floorSnapshot() view returns (uint256 floorReserve, uint256 activeDebt, uint256 floorPrice)',
  'function effectiveLtvBps() view returns (uint16)',
  'function solvencyInvariantCheck() view returns (bool ok, uint256 rawBalance, uint256 accounted)',
  'function loans(uint256 loanId) view returns (address borrower, uint128 collateralTokens, uint128 debtBNB, uint64 openedAt, uint64 maturity, bool active, bytes32 pqUnlockPubKeyHash)',
  'function computeUserPQUnlockDigest(uint256 loanId, address recipient, uint64 deadline) view returns (bytes32)',
  'function bindVaultAndToken(address vault_, address token_)',
  'function depositFloorReserve() payable',
  'function borrowBNB(uint256 collateralAmount, uint64 durationSeconds, uint16 borrowLtvBps, bytes32 pqUnlockPubKeyHash) returns (uint256 loanId, uint256 netBnbSent)',
  'function repayBNB(uint256 loanId) payable',
  'function repayBNBPQ(uint256 loanId, address recipient, uint64 deadline, bytes mlPubKey, bytes mlSig) payable',
  'function defaultAndBurn(uint256 loanId) returns (uint256 burnedDead, uint256 callerBountyWei, uint256 floorAfter)',
  'event VaultAndTokenBound(address indexed vault, address indexed token, uint16 preloadedBurnTaxBps)',
  'event LoanOpened(uint256 indexed loanId, address indexed borrower, uint128 collateralTokens, uint128 debtBNB, uint256 netBnbSent, uint256 origFeeFloor, uint256 origFeeGasTank, uint64 maturity, bytes32 pqUnlockPubKeyHash, uint256 newFloorPriceWei)',
  'event LoanRepaid(uint256 indexed loanId, address indexed borrower, uint128 debtBNB, uint128 collateralReturned)',
  'event LoanRepaidPQ(uint256 indexed loanId, address indexed borrower, address indexed recipient, uint128 debtBNB, uint128 collateralReturned, bool usedNativeHooke71)',
  'event LoanDefaultedAndBurned(uint256 indexed loanId, address indexed caller, uint256 tokensBurnedDead, uint128 debtCancelled, uint256 callerBountyWei, uint256 floorBeforeWei, uint256 floorAfterWei, bool autoOpenedAuction)',
];

export const VAULT_V3_MIN_ABI = [
  'function bootstrapper() view returns (address)',
  'function RESEARCH_FUND_BPS() view returns (uint16)',
  'function researchTreasury() view returns (address)',
  'function researchFundReserveWei() view returns (uint256)',
  'function brain() view returns (address)',
  'function pqVerifier() view returns (address)',
  'function creditBank() view returns (address)',
  'function portal() view returns (address)',
  'function token() view returns (address)',
  'function tokenBound() view returns (bool)',
  'function isGraduated() view returns (bool)',
  'function graduatedLatched() view returns (bool)',
  'function currentVenue() view returns (uint8)',
  'function graduatedVenue() view returns (uint8)',
  'function graduatedV3Pool() view returns (address)',
  'function graduatedV3Fee() view returns (uint24)',
  'function activeAuction() view returns (uint64 id, uint64 startBlock, uint16 decayLambdaBps, uint16 panicFloorBoostBps, uint128 bnbPayout, uint128 startTokens, uint128 minTokensFloor, bool active)',
  'function lastOracleBlock() view returns (uint64)',
  'function emaObsBlock() view returns (uint64)',
  'function emaObsSpotWei() view returns (uint256)',
  'function lastPaidPokeBlock() view returns (uint64)',
  'function provableFloorPrice() view returns (uint256)',
  'function floorReserveBNB() view returns (uint256)',
  'function effectiveCirculating() view returns (uint256)',
  'function observedBurnTaxBps() view returns (uint16)',
  'function totalAccountedWei() view returns (uint256)',
  'function solvencyInvariantCheck() view returns (bool ok, uint256 rawBalance, uint256 accounted)',
  'function stats() view returns (uint256 totalTaxSyncedWei, uint256 totalGatlingBnbSpent, uint256 totalGatlingTokensBurned, uint256 totalAuctionBnbPaid, uint256 totalAuctionTokensBurned, uint256 totalFlashBurnAuctions, uint256 totalFloorForwardedWei, uint256 totalGasReimbursedWei, uint256 totalCallerBountyWei, uint256 pulseCount, uint256 totalResearchFundAccruedWei, uint256 totalResearchFundSettledWei)',
  'function vaultTelemetry() view returns (tuple(address tokenAddr, bool bound, bool graduated, uint8 venue, uint256 rawBalanceWei, uint256 pendingTax, uint256 auctionFree, uint256 auctionLocked, uint256 gatlingReserve, uint256 floorReserve, uint256 gasTank, uint256 totalActiveDebt, uint256 floorPriceWei, uint256 spotPriceWei, uint256 emaPrice, uint256 effectiveCirc, uint256 brainEpoch, uint8 brainRegimeCode, bytes32 brainSynapseHash, uint16 burnSplitBps, uint16 auctionDecayLambdaBps, uint16 surgeAggressionBps, uint16 antiMevMaxSlippageBps, bool auctionActive, uint256 auctionReqTokens, uint256 researchFundReserve, address researchTreasury))',
  'function previewPulsePayout(uint256 estGasUsed, uint256 gasPriceWei) view returns (tuple(bool canPulse, uint256 availableTaxWei, uint256 projectedStrikeBnb, uint256 expectedReimburseWei, uint256 expectedBountyWei, uint256 expectedTotalPayoutWei, uint256 estTxCostWei, bool isProfitPositive))',
  'function computePulsePQDigest(address caller, uint256 minTokensOut, uint8 maxRounds, uint64 deadline) view returns (bytes32)',
  'function pulseNeuralBurn(uint256 minTokensOut, uint8 maxRounds) returns (uint256 totalBurnedDead, uint256 totalSpentBnb, uint256 callerPayoutWei)',
  'function pulseNeuralBurnPQ(uint256 minTokensOut, uint8 maxRounds, uint64 deadline, bytes mlPubKey, bytes mlSig) returns (uint256 totalBurnedDead, uint256 totalSpentBnb, uint256 callerPayoutWei)',
  'function openBurnAuction() returns (uint64 auctionId)',
  'function recycleStaleAuction() returns (uint64 newAuctionId, uint256 reimburseWei)',
  'function fillBurnAuction(uint256 maxTokensIn, address recipient) returns (uint256 tokensBurnedDead, uint256 bnbPaid)',
  'function flashFillBurnAuction(address receiver, bytes data) returns (uint256 actualBurned, uint256 bnbPayout)',
  'function settleResearchFund() returns (uint256 paid)',
  'function claimResearchFund(address to) returns (uint256 paid)',
  'function setResearchTreasury(address newTreasury)',
  'function pokeOracle() returns (uint256 newEmaPriceWei)',
  'function syncTax()',
  'function bindToken(address token_)',
  'event TaxSynced(uint256 deltaWei, uint256 researchFundAdded, uint256 gasTankAdded, uint256 auctionAdded, uint256 gatlingAdded, uint256 floorForwarded, uint16 burnSplitBps)',
  'event ResearchFundSettled(address indexed caller, address indexed recipient, uint256 amountWei)',
  'event ResearchTreasuryUpdated(address indexed oldTreasury, address indexed newTreasury)',
  'event NeuralPulseExecuted(uint256 indexed pulseId, address indexed caller, uint8 venue, uint8 roundsRun, uint256 bnbSpent, uint256 tokensBurnedDead, uint256 payoutToCallerWei, uint256 newFloorPriceWei)',
  'event GasTankReimbursed(address indexed caller, uint256 gasUsed, uint256 effectiveGasPrice, uint256 reimburseWei, uint256 bountyWei, uint256 fromTankWei, uint256 fromTaxWei)',
  'event BurnAuctionOpened(uint64 indexed auctionId, uint128 bnbPayout, uint128 startTokens, uint128 minTokensFloor, uint16 decayLambdaBps, uint16 panicFloorBoostBps)',
  'event BurnAuctionFilled(uint64 indexed auctionId, address indexed filler, address indexed recipient, uint256 tokensBurnedDead, uint256 bnbPaid, uint32 fillLatencyBlocks, uint256 newFloorPriceWei)',
  'event FlashBurnAuctionFilled(uint64 indexed auctionId, address indexed caller, address indexed receiver, uint256 tokensBurnedDead, uint256 bnbPaid, uint32 fillLatencyBlocks, uint256 newFloorPriceWei)',
  'event OraclePoked(uint256 spotPriceWei, uint256 newEmaPriceWei, uint256 blockNumber, uint256 reimburseWei)',
  'event StaleAuctionRecycled(uint64 indexed oldAuctionId, uint128 refundedBnb, uint64 indexed newAuctionId, uint256 reimburseWei)',
];

export const VAULT_MIN_ABI = VAULT_V3_MIN_ABI;

export function priceWeiFromSqrtPriceX96(sqrtPriceX96, tokenIsToken0) {
  const s = BigInt(sqrtPriceX96 || 0n);
  if (s <= 0n) return 0n;
  const q192 = 1n << 192n;
  const s2 = s * s;
  if (tokenIsToken0) {
    return (s2 * 10n ** 18n) / q192;
  }
  if (s2 === 0n) return 0n;
  return (q192 * 10n ** 18n) / s2;
}

// ---------------------------------------------------------------------------
// Environment Hygiene & File Utilities
// ---------------------------------------------------------------------------
export function sanitizeTmpDir() {
  process.env.TMPDIR = '/tmp';
  process.env.TMP = '/tmp';
  process.env.TEMP = '/tmp';
}

export function isMainEntry(importMetaUrl) {
  const target = fileURLToPath(importMetaUrl);
  const candidates = [process.argv[1], process.env.pm_exec_path].filter(Boolean);
  for (const cand of candidates) {
    try {
      if (fs.realpathSync(path.resolve(cand)) === fs.realpathSync(target)) return true;
    } catch {
      if (path.resolve(cand) === target) return true;
    }
  }
  return false;
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    if (eq > 0) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
    } else {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !String(next).startsWith('--')) {
        out[k] = String(next);
        i++;
      } else {
        out[k] = true;
      }
    }
  }
  return out;
}

export function loadArtifact(name) {
  const p = path.join(ARTIFACTS_DIR, `${name}.json`);
  if (!fs.existsSync(p)) {
    throw new Error(`Compiled artifact missing: ${p} (run "node scripts/compile.mjs" first)`);
  }
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

export function loadArtifactOrFallbackAbi(name, fallbackAbi) {
  const p = path.join(ARTIFACTS_DIR, `${name}.json`);
  if (fs.existsSync(p)) {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  }
  return { contractName: name, abi: fallbackAbi, bytecode: '0x', fallback: true };
}

export function loadJsonIfExists(filePath, fallback = null) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function atomicWriteJson(filePath, data, mode = 0o600) {
  const abs = path.resolve(filePath);
  const dir = path.dirname(abs);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${abs}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'wx', mode);
  try {
    fs.writeFileSync(
      fd,
      JSON.stringify(data, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n',
      'utf8',
    );
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, abs);
  try {
    fs.chmodSync(abs, mode);
  } catch {}
  return abs;
}

const SECRET_KEY_RE =
  /^(?:.*(?:private[-_]?key|priv[-_]?key|secret[-_]?key|ml[-_]?dsa[-_]?sec[-_]?key|slh[-_]?dsa[-_]?sec[-_]?key|mnemonic|seed[-_]?phrase|master[-_]?seed(?:hex)?|password|passwd|api[-_]?key|access[-_]?token|auth[-_]?token|session[-_]?token|refresh[-_]?token|bearer|authorization).*|secret)$/i;

export function redactSecrets(obj) {
  return JSON.parse(
    JSON.stringify(obj, (k, v) => {
      if (k && SECRET_KEY_RE.test(k)) return '[REDACTED]';
      return typeof v === 'bigint' ? v.toString() : v;
    }),
  );
}

export function redactUrlSecrets(str) {
  return String(str || '').replace(/([?&](?:apikey|api_key|key|token)=)[^&\s'"]+/gi, '$1[REDACTED]');
}

export function loadEvmWallet({ keyFile = null, envVar = 'BSC_PRIVATE_KEY', provider = null } = {}) {
  let rawKey = '';
  if (keyFile) {
    const abs = path.resolve(keyFile);
    const st = fs.statSync(abs);
    if (!st.isFile()) throw new Error(`Key file is not a regular file: ${abs}`);
    if ((st.mode & 0o077) !== 0) {
      throw new Error(`Key file ${abs} permissions must be 0600 (got ${(st.mode & 0o777).toString(8)})`);
    }
    rawKey = fs.readFileSync(abs, 'utf8').trim();
  } else if (process.env[envVar]) {
    rawKey = String(process.env[envVar]).trim();
  }
  const normalized = rawKey && !rawKey.startsWith('0x') ? `0x${rawKey}` : rawKey;
  if (!/^0x[0-9a-fA-F]{64}$/.test(normalized)) {
    throw new Error(`Valid 0x-prefixed 64-hex private key required via --key-file or ${envVar}`);
  }
  return provider ? new ethers.Wallet(normalized, provider) : new ethers.Wallet(normalized);
}

// ---------------------------------------------------------------------------
// Wall-Clock Bounded HTTP/1.1 Fetch (Full Headers + Body Hard Timeout)
// ---------------------------------------------------------------------------
export async function fetchWithWallTimeout(url, options = {}, timeoutMs = 10_000, fetchImpl = globalThis.fetch) {
  const controller = new AbortController();
  let timedOut = false;
  let activeRes = null;

  const timer = setTimeout(() => {
    timedOut = true;
    try {
      controller.abort(new Error(`HTTP wall-clock timeout after ${timeoutMs}ms`));
    } catch {}
    try {
      activeRes?.body?.cancel?.();
    } catch {}
  }, timeoutMs);

  try {
    const res = await fetchImpl(url, {
      ...options,
      signal: controller.signal,
    });
    activeRes = res;
    const text = await res.text();
    return {
      ok: res.ok,
      status: res.status,
      headers: res.headers,
      text,
    };
  } catch (err) {
    if (timedOut) {
      const te = new Error(`HTTP wall-clock timeout after ${timeoutMs}ms for ${redactUrlSecrets(url)}`);
      te.code = 'ETIMEDOUT';
      throw te;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Multi-Endpoint BSC RPC Pool with Cooldown & Monotonic Block Tracking
// ---------------------------------------------------------------------------
export function isAlreadyKnownError(msg) {
  const s = String(msg || '').toLowerCase();
  return s.includes('already known') || s.includes('known transaction') || s.includes('already imported');
}

export function isNonceTooLowError(msg) {
  const s = String(msg || '').toLowerCase();
  if (isAlreadyKnownError(s)) return false;
  return s.includes('nonce too low') || s.includes('nonce has already been used');
}

export function shouldCooldownRpcError(statusCode, message) {
  const s = String(message || '').toLowerCase();
  if ([401, 403, 429, 500, 502, 503, 504].includes(Number(statusCode))) return true;
  if (Number(statusCode) >= 400) return true;
  return (
    s.includes('403') ||
    s.includes('429') ||
    s.includes('401') ||
    s.includes('forbidden') ||
    s.includes('rate limit') ||
    s.includes('too many requests') ||
    s.includes('limit exceeded') ||
    s.includes('timeout') ||
    s.includes('etimedout') ||
    s.includes('econnreset') ||
    s.includes('econnrefused') ||
    s.includes('missing trie node') ||
    s.includes('502') ||
    s.includes('503') ||
    s.includes('504')
  );
}

export function normalizeBscRpcOrder(rpcUrls = BSC.rpcUrls) {
  const cleaned = [...new Set((rpcUrls || []).map((u) => String(u || '').trim()).filter(Boolean))];
  if (!cleaned.length) throw new Error('At least one BSC RPC URL is required');
  // Keep bsc-rpc.publicnode.com at the tail unless it is the only configured endpoint
  const primary = [];
  const publicnode = [];
  for (const url of cleaned) {
    if (/bsc-rpc\.publicnode\.com/i.test(url)) publicnode.push(url);
    else primary.push(url);
  }
  return [...primary, ...publicnode];
}

export class BscRpcPool {
  constructor(
    rpcUrls = BSC.rpcUrls,
    {
      chainId = BSC.chainId,
      timeoutMs = 8_000,
      cooldownMs = 18_000,
      maxBlockLag = 2,
      fetchImpl = globalThis.fetch,
    } = {},
  ) {
    this.rpcUrls = normalizeBscRpcOrder(rpcUrls);
    this.chainId = chainId;
    this.timeoutMs = timeoutMs;
    this.cooldownMs = cooldownMs;
    this.maxBlockLag = Math.max(0, Number(maxBlockLag) || 0);
    this.fetchImpl = fetchImpl;
    this.cooldownUntil = new Map();
    this.providers = new Map();
    this.lastBlockByUrl = new Map();
    this.highestObservedBlock = 0;
    this.preferredUrl = this.rpcUrls[0];
  }

  markCooldown(url, durationMs = this.cooldownMs) {
    this.cooldownUntil.set(url, Date.now() + durationMs);
  }

  isCooling(url, now = Date.now()) {
    return (this.cooldownUntil.get(url) || 0) > now;
  }

  setPreferredUrl(url) {
    if (!url || !this.rpcUrls.includes(url)) return;
    // Never promote publicnode fallback over healthy primary dataseeds
    if (/bsc-rpc\.publicnode\.com/i.test(url) && this.rpcUrls.some((u) => !/bsc-rpc\.publicnode\.com/i.test(u))) {
      return;
    }
    this.preferredUrl = url;
  }

  recordObservedBlock(url, blockNumber) {
    const bn = Number(blockNumber || 0);
    if (!Number.isFinite(bn) || bn <= 0) return;
    this.lastBlockByUrl.set(url, bn);
    if (bn > this.highestObservedBlock) {
      this.highestObservedBlock = bn;
    }
  }

  isBlockMonotonic(blockNumber, minBlockNumber = 0) {
    const bn = Number(blockNumber || 0);
    if (!Number.isFinite(bn) || bn <= 0) return false;
    const hardFloor = Number(minBlockNumber || 0);
    if (hardFloor > 0 && bn < hardFloor) return false;
    if (this.highestObservedBlock > 0 && bn + this.maxBlockLag < this.highestObservedBlock) {
      return false;
    }
    return true;
  }

  orderedUrls(now = Date.now(), { preferUrl = null } = {}) {
    const base = [...this.rpcUrls];
    const pin = preferUrl && this.rpcUrls.includes(preferUrl) ? preferUrl : this.preferredUrl;
    if (pin && !/bsc-rpc\.publicnode\.com/i.test(pin)) {
      const idx = base.indexOf(pin);
      if (idx > 0) {
        base.splice(idx, 1);
        base.unshift(pin);
      }
    }
    const healthy = [];
    const cooling = [];
    for (const url of base) {
      if (this.isCooling(url, now)) cooling.push(url);
      else healthy.push(url);
    }
    return healthy.length ? [...healthy, ...cooling] : cooling;
  }

  urlsPreferring(url, now = Date.now()) {
    const ordered = this.orderedUrls(now, { preferUrl: url });
    if (url && !ordered.includes(url)) return [url, ...ordered];
    if (url && ordered[0] !== url) return [url, ...ordered.filter((u) => u !== url)];
    return ordered;
  }

  getProvider(url = null) {
    const targetUrl = url || this.orderedUrls()[0];
    if (!this.providers.has(targetUrl)) {
      this.providers.set(
        targetUrl,
        new ethers.JsonRpcProvider(targetUrl, this.chainId, {
          staticNetwork: true,
          batchMaxCount: 1,
        }),
      );
    }
    return this.providers.get(targetUrl);
  }

  async rawJsonRpc(url, method, params = [], timeoutMs = this.timeoutMs) {
    const resp = await fetchWithWallTimeout(
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      },
      timeoutMs,
      this.fetchImpl,
    );

    if (!resp.ok) {
      if (shouldCooldownRpcError(resp.status, resp.text)) {
        this.markCooldown(url, resp.status === 403 || resp.status === 429 ? this.cooldownMs : 8_000);
      }
      const err = new Error(`RPC ${url} HTTP ${resp.status}: ${resp.text.slice(0, 160)}`);
      err.httpStatus = resp.status;
      throw err;
    }

    let json;
    try {
      json = JSON.parse(resp.text);
    } catch {
      this.markCooldown(url, 8_000);
      throw new Error(`RPC ${url} returned non-JSON body`);
    }

    if (json.error) {
      const msg = json.error.message || JSON.stringify(json.error);
      if (shouldCooldownRpcError(0, msg)) {
        this.markCooldown(url, this.cooldownMs);
      }
      const rpcErr = new Error(msg);
      rpcErr.code = json.error.code;
      rpcErr.data = json.error.data;
      throw rpcErr;
    }
    return json.result;
  }

  async call(method, params = [], { timeoutMs = this.timeoutMs, urls = null, retryOnRevert = false } = {}) {
    const candidates = urls && urls.length ? [...urls] : this.orderedUrls();
    const errors = [];
    for (let i = 0; i < candidates.length; i++) {
      const url = candidates[i];
      try {
        const result = await this.rawJsonRpc(url, method, params, timeoutMs);
        if (method === 'eth_blockNumber' && typeof result === 'string') {
          this.recordObservedBlock(url, Number(BigInt(result)));
        } else if (method === 'eth_getBlockByNumber' && result && result.number) {
          this.recordObservedBlock(url, Number(BigInt(result.number)));
        }
        if (!urls) this.setPreferredUrl(url);
        return { result, url };
      } catch (err) {
        if (shouldCooldownRpcError(err.httpStatus, err.message)) {
          this.markCooldown(url);
        }
        errors.push({ url, message: err.message });
        const isRevert =
          err.code === 3 ||
          (err.data && String(err.message || '').toLowerCase().includes('revert')) ||
          String(err.message || '').toLowerCase().includes('execution reverted');
        if (isRevert && (!retryOnRevert || i === candidates.length - 1)) {
          throw err;
        }
      }
    }
    throw new Error(`All BSC RPCs failed for ${method}: ${JSON.stringify(errors)}`);
  }

  /**
   * Monotonic latest-block reader: rejects lagging RPCs whose blockNumber regressed behind
   * `max(minBlockNumber, highestObservedBlock - maxBlockLag)` and fails over cleanly.
   */
  async getLatestBlockMonotonic({ minBlockNumber = 0, timeoutMs = this.timeoutMs, urls = null } = {}) {
    const candidates = urls && urls.length ? [...urls] : this.orderedUrls();
    const errors = [];
    let bestFallback = null;

    for (const url of candidates) {
      try {
        const blk = await this.rawJsonRpc(url, 'eth_getBlockByNumber', ['latest', false], timeoutMs);
        if (!blk || !blk.number) {
          this.markCooldown(url, 8_000);
          errors.push({ url, message: 'empty latest block' });
          continue;
        }
        const bn = Number(BigInt(blk.number));
        const ts = blk.timestamp ? Number(BigInt(blk.timestamp)) : 0;
        const baseFeeWei = blk.baseFeePerGas ? BigInt(blk.baseFeePerGas) : 0n;
        const rec = { blockNumber: bn, blockTimestamp: ts, baseFeeWei, raw: blk, url };

        if (!bestFallback || bn > bestFallback.blockNumber) {
          bestFallback = rec;
        }
        if (this.isBlockMonotonic(bn, minBlockNumber)) {
          this.recordObservedBlock(url, bn);
          if (!urls) this.setPreferredUrl(url);
          return rec;
        }
        // Node is lagging behind monotonic floor: cool down briefly and check next RPC
        this.markCooldown(url, 10_000);
        errors.push({
          url,
          message: `stale block ${bn} < monotonic floor (min=${minBlockNumber}, highest=${this.highestObservedBlock})`,
        });
      } catch (err) {
        if (shouldCooldownRpcError(err.httpStatus, err.message)) {
          this.markCooldown(url);
        }
        errors.push({ url, message: err.message });
      }
    }

    if (bestFallback && minBlockNumber === 0) {
      this.recordObservedBlock(bestFallback.url, bestFallback.blockNumber);
      return bestFallback;
    }
    throw new Error(`Monotonic BSC latest block failed across all RPCs: ${JSON.stringify(errors)}`);
  }

  /**
   * Non-blocking short-circuit multi-RPC raw-tx broadcaster:
   *  - Resolves IMMEDIATELY on first node accepting txHash (`accepted`)
   *  - Resolves IMMEDIATELY on `already known` (`accepted_already_known`)
   *  - Resolves IMMEDIATELY on >=2 fast nodes confirming `nonce too low` (`nonce_too_low_quorum`)
   */
  broadcastRawTxShortCircuit(signedRawTx, { timeoutMs = 6_000, urls = null } = {}) {
    const targets = urls && urls.length ? [...urls] : this.orderedUrls();
    const computedTxHash = /^0x[0-9a-fA-F]+$/.test(String(signedRawTx || ''))
      ? ethers.keccak256(signedRawTx)
      : null;

    return new Promise((resolve, reject) => {
      let finished = false;
      let pending = targets.length;
      let nonceTooLowCount = 0;
      const errors = [];

      const done = (ok, payload) => {
        if (finished) return;
        finished = true;
        if (ok) resolve(payload);
        else reject(payload);
      };

      for (const url of targets) {
        this.rawJsonRpc(url, 'eth_sendRawTransaction', [signedRawTx], timeoutMs)
          .then((txHash) => {
            if (typeof txHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(txHash)) {
              done(true, { accepted: true, status: 'accepted', txHash, rpc: url });
              return;
            }
            pending -= 1;
            errors.push({ url, message: `Unexpected txHash response: ${String(txHash)}` });
            if (pending === 0) done(false, new Error(`Broadcast failed on all BSC RPCs: ${JSON.stringify(errors)}`));
          })
          .catch((err) => {
            const msg = err?.message || String(err);
            errors.push({ url, message: msg });
            if (isAlreadyKnownError(msg)) {
              done(true, {
                accepted: true,
                status: 'accepted_already_known',
                txHash: computedTxHash,
                rpc: url,
              });
              return;
            }
            if (isNonceTooLowError(msg)) {
              nonceTooLowCount += 1;
              if (nonceTooLowCount >= 2 || (targets.length === 1 && nonceTooLowCount === 1)) {
                done(true, {
                  accepted: false,
                  status: 'nonce_too_low_quorum',
                  nonceTooLowCount,
                  rpc: url,
                  errors,
                });
                return;
              }
            }
            pending -= 1;
            if (pending === 0) {
              done(false, new Error(`Broadcast failed on all BSC RPCs: ${JSON.stringify(errors)}`));
            }
          });
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Dynamic BSC Gas Price & Live Flap/Pancake Slippage Quote Engine
// ---------------------------------------------------------------------------
export function computeBscDynamicGasPriceWei(liveGasPriceWei, { emergency = false, multiplierBps = 12_000n } = {}) {
  const live = BigInt(liveGasPriceWei || 0n);
  const floor = emergency ? BSC_EMERGENCY_MIN_GAS_WEI : BSC_DEFAULT_MIN_GAS_WEI;
  const mult = emergency ? (multiplierBps < 10_500n ? multiplierBps : 10_500n) : BigInt(multiplierBps);
  const bumped = (live * mult) / 10_000n;
  return bumped > floor ? bumped : floor;
}

export function computeDynamicReimburseGasCapWei(baseFeeWei = 0n) {
  let cap = BigInt(baseFeeWei || 0n) * 2n + BSC_BASEFEE_OFFSET_WEI;
  if (cap < BSC_DEFAULT_MIN_GAS_WEI) cap = BSC_DEFAULT_MIN_GAS_WEI;
  if (cap > BSC_REIMBURSE_MAX_GAS_CAP_WEI) cap = BSC_REIMBURSE_MAX_GAS_CAP_WEI;
  return cap;
}

export async function getDynamicBscGasPrice(
  rpcPool,
  { emergency = false, multiplierBps = 12_000n, urls = null } = {},
) {
  const { result, url } = await rpcPool.call('eth_gasPrice', [], { urls });
  const liveGasPriceWei = BigInt(result || '0x0');
  const gasPriceWei = computeBscDynamicGasPriceWei(liveGasPriceWei, { emergency, multiplierBps });
  return { liveGasPriceWei, gasPriceWei, emergency, rpc: url };
}

export async function estimateGasWithBuffer(
  rpcPool,
  txObj,
  bufferBps = 12_500n,
  { urls = null, retryOnRevert = false } = {},
) {
  const { result, url } = await rpcPool.call('eth_estimateGas', [txObj], { urls, retryOnRevert });
  const rawGas = BigInt(result);
  return {
    rawGas,
    gasLimit: (rawGas * BigInt(bufferBps)) / 10_000n,
    rpc: url,
  };
}

/**
 * Computes non-trivial anti-MEV `minTokensOut` across all 3 SynapseQ V3 venues:
 *  - venue 0 (`FLAP_CURVE`): Flap Portal `quoteExactInput`
 *  - venue 1 (`PANCAKE_V2`): PancakeSwap V2 `getAmountsOut`
 *  - venue 2 (`PANCAKE_V3`): PancakeSwap V3 pool `slot0()` / on-chain spotPrice with fee-tier adjustment
 * Falls back cleanly to on-chain `emaPrice`/`spotPrice` if router/portal quote is unavailable.
 * Never returns a hardcoded 1-wei slippage placeholder when price data is available.
 */
export async function quoteBscBuyMinOut({
  rpcPool,
  tokenAddress,
  spendBnbWei,
  graduated = false,
  venue = null,
  v3PoolAddress = null,
  v3FeeTier = 2500,
  slippageBps = 500n,
  spotPriceWei = 0n,
  emaPriceWei = 0n,
  portalAddress = BSC.portal,
  pancakeRouterAddress = BSC.pancakeV2Router,
  wbnbAddress = BSC.wbnb,
  urls = null,
}) {
  const spend = BigInt(spendBnbWei || 0n);
  const slip = BigInt(slippageBps || 500n);
  if (spend <= 0n) throw new Error('spendBnbWei must be > 0');
  if (slip >= 5_000n) throw new Error('slippageBps must be < 5000');

  const resolvedVenue =
    venue !== null && venue !== undefined
      ? Number(venue)
      : graduated
        ? DEX_VENUE.PANCAKE_V2
        : DEX_VENUE.FLAP_CURVE;

  let expectedTokens = 0n;
  let rail =
    resolvedVenue === DEX_VENUE.PANCAKE_V3
      ? 'PANCAKE_V3_OUTER'
      : resolvedVenue === DEX_VENUE.PANCAKE_V2
        ? 'PANCAKE_V2_OUTER'
        : 'FLAP_PORTAL_INNER';
  let rpc = null;

  if (resolvedVenue === DEX_VENUE.FLAP_CURVE && rpcPool && tokenAddress && tokenAddress !== ethers.ZeroAddress) {
    try {
      const pIface = new ethers.Interface(PORTAL_ABI);
      const data = pIface.encodeFunctionData('quoteExactInput', [
        { inputToken: ethers.ZeroAddress, outputToken: ethers.getAddress(tokenAddress), inputAmount: spend },
      ]);
      const res = await rpcPool.call('eth_call', [{ to: ethers.getAddress(portalAddress), data }, 'latest'], { urls });
      const [out] = pIface.decodeFunctionResult('quoteExactInput', res.result);
      if (BigInt(out) > 0n) {
        expectedTokens = BigInt(out);
        rpc = res.url;
      }
    } catch {}
  } else if (resolvedVenue === DEX_VENUE.PANCAKE_V2 && rpcPool && tokenAddress && tokenAddress !== ethers.ZeroAddress) {
    try {
      const rIface = new ethers.Interface(PANCAKE_ROUTER_ABI);
      const data = rIface.encodeFunctionData('getAmountsOut', [
        spend,
        [ethers.getAddress(wbnbAddress), ethers.getAddress(tokenAddress)],
      ]);
      const res = await rpcPool.call('eth_call', [{ to: ethers.getAddress(pancakeRouterAddress), data }, 'latest'], { urls });
      const [amounts] = rIface.decodeFunctionResult('getAmountsOut', res.result);
      if (Array.isArray(amounts) && amounts.length >= 2 && BigInt(amounts[1]) > 0n) {
        expectedTokens = BigInt(amounts[1]);
        rpc = res.url;
      }
    } catch {}
  } else if (resolvedVenue === DEX_VENUE.PANCAKE_V3) {
    let v3PriceWei = 0n;
    let feeBps = BigInt(Math.ceil(Number(v3FeeTier || 2500) / 100));
    if (rpcPool && v3PoolAddress && v3PoolAddress !== ethers.ZeroAddress && tokenAddress && tokenAddress !== ethers.ZeroAddress) {
      try {
        const poolIface = new ethers.Interface(PANCAKE_V3_POOL_MIN_ABI);
        const poolAddr = ethers.getAddress(v3PoolAddress);
        const [t0Res, feeRes, slot0Res] = await Promise.all([
          rpcPool.call('eth_call', [{ to: poolAddr, data: poolIface.encodeFunctionData('token0', []) }, 'latest'], { urls }),
          rpcPool.call('eth_call', [{ to: poolAddr, data: poolIface.encodeFunctionData('fee', []) }, 'latest'], { urls }),
          rpcPool.call('eth_call', [{ to: poolAddr, data: poolIface.encodeFunctionData('slot0', []) }, 'latest'], { urls }),
        ]);
        const t0 = String(poolIface.decodeFunctionResult('token0', t0Res.result)[0] || '');
        const feeVal = Number(poolIface.decodeFunctionResult('fee', feeRes.result)[0] || v3FeeTier || 2500);
        const slot0 = poolIface.decodeFunctionResult('slot0', slot0Res.result);
        const sqrtPriceX96 = BigInt(slot0.sqrtPriceX96 ?? slot0[0] ?? 0n);
        feeBps = BigInt(Math.ceil(feeVal / 100));
        v3PriceWei = priceWeiFromSqrtPriceX96(sqrtPriceX96, t0.toLowerCase() === ethers.getAddress(tokenAddress).toLowerCase());
        if (v3PriceWei > 0n) rpc = slot0Res.url;
      } catch {}
    }
    const spotRef = v3PriceWei > 0n ? v3PriceWei : BigInt(spotPriceWei || 0n);
    const refPrice = spotRef > 0n ? spotRef : BigInt(emaPriceWei || 0n);
    if (refPrice > 0n) {
      const feeAdjBps = feeBps < 5_000n ? 10_000n - feeBps : 9_900n;
      expectedTokens = (spend * 10n ** 18n * feeAdjBps) / (refPrice * 10_000n);
      if (v3PriceWei === 0n) rail = 'PANCAKE_V3_OUTER_ORACLE_FALLBACK';
    }
  }

  // Fallback to on-chain telemetry price if router/portal quote unavailable
  if (expectedTokens === 0n) {
    const refPrice = BigInt(emaPriceWei || 0n) > 0n ? BigInt(emaPriceWei) : BigInt(spotPriceWei || 0n);
    if (refPrice > 0n) {
      expectedTokens = (spend * 10n ** 18n) / refPrice;
      rail = `${rail}_ORACLE_FALLBACK`;
    }
  }

  if (expectedTokens <= 0n) {
    throw new Error(`Unable to derive positive token quote for ${tokenAddress}`);
  }

  const minTokensOut = (expectedTokens * (10_000n - slip)) / 10_000n;
  if (minTokensOut <= 0n) {
    throw new Error('Computed anti-MEV minTokensOut is 0');
  }

  return {
    rail,
    venue: resolvedVenue,
    rpc,
    spendBnbWei: spend,
    slippageBps: slip,
    expectedTokens,
    minTokensOut,
  };
}
