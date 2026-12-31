/**
 * Dual-Heterogeneous Post-Quantum Signer & Identity Manager for SynapseQ V3 on BSC Mainnet (56):
 *  - NIST FIPS-204 ML-DSA-65 (lattice-based): pk = 1952 bytes, sig = 3309 bytes (BEP-736 `0x71`)
 *  - NIST FIPS-205 SLH-DSA-SHA2-128s (stateless hash-based): pk = 32 bytes, sig = 7856 bytes (BEP-736 `0x72`)
 *
 * Domain separation & key hygiene:
 *  - Exact byte-for-byte mirror of `DualPQHookeVerifier.computeSinglePQDigest(consumer, action, payloadHash)`
 *    and `DualPQHookeVerifier.computeDualPQDigest(consumer, action, payloadHash)` with explicit `bytes32 action`
 *    domain separation (`ACTION_PULSE_BURN` vs `ACTION_DEEP_WEIGHTS_UPGRADE`).
 *  - Exact mirror of `NeuroQuantumFlapVaultV3.computePulsePQDigest(caller, minTokensOut, maxRounds, deadline)`.
 *  - Exact mirror of `SynapseFloorCreditBank.computeUserPQUnlockDigest(loanId, recipient, deadline)` for
 *    user-level ML-DSA-65 vault unlock / `repayBNBPQ`.
 *  - Strictly enforces 0600 file permissions on identity files.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ethers, BSC, RUNTIME_DIR, atomicWriteJson } from './bsc-rpc-pool.mjs';

export const ML_PK_LEN = 1952;
export const ML_SIG_LEN = 3309;
export const SLH_PK_LEN = 32;
export const SLH_SIG_LEN = 7856;
export const DEFAULT_DUAL_PQ_IDENTITY_FILE = path.join(RUNTIME_DIR, 'pq-dual-identity.json');

// Explicit action & user-unlock domain separators matching DualPQHookeVerifier, VaultV3, and CreditBank
export const ACTION_PULSE_BURN = ethers.keccak256(ethers.toUtf8Bytes('SYNAPSE_PQ27_PULSE_BURN'));
export const ACTION_DEEP_WEIGHTS_UPGRADE = ethers.keccak256(ethers.toUtf8Bytes('SYNAPSE_PQ27_DEEP_WEIGHTS_UPGRADE'));
export const USER_PQ_UNLOCK_DOMAIN = 'SYNAPSE_PQ3_USER_UNLOCK';

let _mlDsa65 = null;
let _slhDsa128s = null;

async function resolveNobleModule(subpath) {
  if (process.env.NOBLE_PQ_DIR) {
    const custom = path.join(process.env.NOBLE_PQ_DIR, subpath);
    if (fs.existsSync(custom)) return import(custom);
  }
  return import(`@noble/post-quantum/${subpath}`);
}

export async function getMlDsa65Lib() {
  if (_mlDsa65) return _mlDsa65;
  const mod = await resolveNobleModule('ml-dsa.js');
  _mlDsa65 = mod.ml_dsa65;
  return _mlDsa65;
}

export async function getSlhDsa128sLib() {
  if (_slhDsa128s) return _slhDsa128s;
  const mod = await resolveNobleModule('slh-dsa.js');
  _slhDsa128s = mod.slh_dsa_sha2_128s;
  return _slhDsa128s;
}

export async function generateDualPqIdentity() {
  const [ml_dsa65, slh_dsa_sha2_128s] = await Promise.all([getMlDsa65Lib(), getSlhDsa128sLib()]);

  const mlSeed = crypto.randomBytes(32);
  const slhSeed = crypto.randomBytes(48);
  const mlKp = ml_dsa65.keygen(mlSeed);
  const slhKp = slh_dsa_sha2_128s.keygen(slhSeed);
  mlSeed.fill(0);
  slhSeed.fill(0);

  if (mlKp.publicKey.length !== ML_PK_LEN) {
    throw new Error(`Unexpected ML-DSA-65 pubKey len ${mlKp.publicKey.length} != ${ML_PK_LEN}`);
  }
  if (slhKp.publicKey.length !== SLH_PK_LEN) {
    throw new Error(`Unexpected SLH-DSA-128s pubKey len ${slhKp.publicKey.length} != ${SLH_PK_LEN}`);
  }

  return {
    schema: 'SYNAPSE-PQ27-DUAL-IDENTITY-V2',
    chainId: BSC.chainId,
    algorithms: {
      mlDsa: 'NIST-FIPS-204-ML-DSA-65',
      slhDsa: 'NIST-FIPS-205-SLH-DSA-SHA2-128s',
    },
    precompiles: {
      nativeMl: BSC.nativeMlPrecompile,
      nativeSlh: BSC.nativeSlhPrecompile,
      evmMlVerifier: BSC.mlVerifier,
      evmSlhVerifier: BSC.slhVerifier,
    },
    mlPubKeyHash: ethers.keccak256(mlKp.publicKey),
    mlPubKeyHex: ethers.hexlify(mlKp.publicKey),
    mlDsaSecKeyHex: ethers.hexlify(mlKp.secretKey),
    slhPubKeyHash: ethers.keccak256(slhKp.publicKey),
    slhPubKeyHex: ethers.hexlify(slhKp.publicKey),
    slhDsaSecKeyHex: ethers.hexlify(slhKp.secretKey),
    createdAt: new Date().toISOString(),
  };
}

export function loadDualPqIdentityStrict(filePath = DEFAULT_DUAL_PQ_IDENTITY_FILE) {
  const abs = path.resolve(filePath);
  const st = fs.statSync(abs);
  if (!st.isFile()) throw new Error(`PQ identity path is not a regular file: ${abs}`);
  if ((st.mode & 0o077) !== 0) {
    throw new Error(`PQ identity file ${abs} permissions must be 0600 (got ${(st.mode & 0o777).toString(8)})`);
  }
  const parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
  if (
    !parsed?.mlPubKeyHash ||
    !parsed?.mlPubKeyHex ||
    !parsed?.mlDsaSecKeyHex ||
    !parsed?.slhPubKeyHash ||
    !parsed?.slhPubKeyHex ||
    !parsed?.slhDsaSecKeyHex
  ) {
    throw new Error(`Invalid Dual-PQ identity JSON in ${abs}`);
  }
  return parsed;
}

export async function loadOrCreateDualPqIdentity(filePath = DEFAULT_DUAL_PQ_IDENTITY_FILE) {
  if (fs.existsSync(filePath)) {
    return loadDualPqIdentityStrict(filePath);
  }
  const id = await generateDualPqIdentity();
  atomicWriteJson(filePath, id, 0o600);
  return id;
}

/**
 * Exact byte-for-byte mirror of `DualPQHookeVerifier.computeSinglePQDigest(consumer, action, payloadHash)`.
 */
export function computeSinglePqDigest({
  chainId = BSC.chainId,
  pqVerifier,
  consumer,
  singleNonce,
  action,
  payloadHash,
}) {
  if (!pqVerifier || !ethers.isAddress(pqVerifier)) {
    throw new Error(`Valid pqVerifier address is required for computeSinglePqDigest (got ${pqVerifier})`);
  }
  if (!consumer || !ethers.isAddress(consumer)) {
    throw new Error(`Valid consumer address is required for computeSinglePqDigest (got ${consumer})`);
  }
  const coder = ethers.AbiCoder.defaultAbiCoder();
  return ethers.keccak256(
    coder.encode(
      ['string', 'uint256', 'address', 'address', 'uint256', 'bytes32', 'bytes32'],
      [
        'SYNAPSE_PQ27_SINGLE_OP',
        BigInt(chainId),
        ethers.getAddress(pqVerifier),
        ethers.getAddress(consumer),
        BigInt(singleNonce),
        action,
        payloadHash,
      ],
    ),
  );
}

/**
 * Exact byte-for-byte mirror of `DualPQHookeVerifier.computeDualPQDigest(consumer, action, payloadHash)`.
 */
export function computeDualPqDigest({
  chainId = BSC.chainId,
  pqVerifier,
  consumer,
  dualEpoch,
  hashChainTip,
  action = ACTION_DEEP_WEIGHTS_UPGRADE,
  payloadHash,
}) {
  if (!pqVerifier || !ethers.isAddress(pqVerifier)) {
    throw new Error(`Valid pqVerifier address is required for computeDualPqDigest (got ${pqVerifier})`);
  }
  if (!consumer || !ethers.isAddress(consumer)) {
    throw new Error(`Valid consumer address is required for computeDualPqDigest (got ${consumer})`);
  }
  const coder = ethers.AbiCoder.defaultAbiCoder();
  return ethers.keccak256(
    coder.encode(
      ['string', 'uint256', 'address', 'address', 'uint256', 'bytes32', 'bytes32', 'bytes32'],
      [
        'SYNAPSE_PQ27_DUAL_GOV',
        BigInt(chainId),
        ethers.getAddress(pqVerifier),
        ethers.getAddress(consumer),
        BigInt(dualEpoch),
        hashChainTip,
        action,
        payloadHash,
      ],
    ),
  );
}

/**
 * Exact byte-for-byte mirror of `NeuroQuantumFlapVaultV3.computePulsePQDigest(...)` payload hash + domain digest.
 */
export function computePulsePayloadHash({ token, executor, minTokensOut, maxRounds, deadline }) {
  if (!executor || !ethers.isAddress(executor)) {
    throw new Error(`Valid executor (msg.sender) address is required for pulseNeuralBurnPQ digest (got ${executor})`);
  }
  const coder = ethers.AbiCoder.defaultAbiCoder();
  return ethers.keccak256(
    coder.encode(
      ['address', 'address', 'uint256', 'uint8', 'uint64'],
      [ethers.getAddress(token), ethers.getAddress(executor), BigInt(minTokensOut), Number(maxRounds), BigInt(deadline)],
    ),
  );
}

export function computePulsePqDigest({
  chainId = BSC.chainId,
  pqVerifier,
  vault,
  token,
  executor,
  minTokensOut,
  maxRounds,
  singleNonce,
  deadline,
  action = ACTION_PULSE_BURN,
}) {
  const payloadHash = computePulsePayloadHash({ token, executor, minTokensOut, maxRounds, deadline });
  return computeSinglePqDigest({
    chainId,
    pqVerifier,
    consumer: vault,
    singleNonce,
    action,
    payloadHash,
  });
}

export async function signMlDsa65Digest(identity, digestHex) {
  const ml_dsa65 = await getMlDsa65Lib();
  const sig = ml_dsa65.sign(ethers.getBytes(digestHex), ethers.getBytes(identity.mlDsaSecKeyHex));
  if (sig.length !== ML_SIG_LEN) {
    throw new Error(`Unexpected ML-DSA-65 sig len ${sig.length} != ${ML_SIG_LEN}`);
  }
  return {
    mlPubKey: identity.mlPubKeyHex,
    mlSig: ethers.hexlify(sig),
  };
}

export async function verifyMlDsa65Local(mlPubKeyHex, digestHex, mlSigHex) {
  const ml_dsa65 = await getMlDsa65Lib();
  return ml_dsa65.verify(ethers.getBytes(mlSigHex), ethers.getBytes(digestHex), ethers.getBytes(mlPubKeyHex));
}

export async function signSlhDsa128sDigest(identity, digestHex) {
  const slh_dsa_sha2_128s = await getSlhDsa128sLib();
  const sig = slh_dsa_sha2_128s.sign(ethers.getBytes(digestHex), ethers.getBytes(identity.slhDsaSecKeyHex));
  if (sig.length !== SLH_SIG_LEN) {
    throw new Error(`Unexpected SLH-DSA-128s sig len ${sig.length} != ${SLH_SIG_LEN}`);
  }
  return {
    slhPubKey: identity.slhPubKeyHex,
    slhSig: ethers.hexlify(sig),
  };
}

export async function verifySlhDsa128sLocal(slhPubKeyHex, digestHex, slhSigHex) {
  const slh_dsa_sha2_128s = await getSlhDsa128sLib();
  return slh_dsa_sha2_128s.verify(ethers.getBytes(slhSigHex), ethers.getBytes(digestHex), ethers.getBytes(slhPubKeyHex));
}

/**
 * Exact byte-for-byte mirror of `SynapseFloorCreditBank.computeUserPQUnlockDigest(loanId, recipient, deadline)`.
 */
export function computeUserPqUnlockDigest({
  chainId = BSC.chainId,
  creditBank,
  loanId,
  borrower,
  pqUnlockPubKeyHash,
  recipient,
  deadline,
}) {
  if (!creditBank || !ethers.isAddress(creditBank)) {
    throw new Error(`Valid creditBank address is required for computeUserPqUnlockDigest (got ${creditBank})`);
  }
  if (!borrower || !ethers.isAddress(borrower)) {
    throw new Error(`Valid borrower address is required for computeUserPqUnlockDigest (got ${borrower})`);
  }
  if (!recipient || !ethers.isAddress(recipient) || ethers.getAddress(recipient) === ethers.ZeroAddress) {
    throw new Error(`Valid non-zero recipient address is required for computeUserPqUnlockDigest (got ${recipient})`);
  }
  if (!pqUnlockPubKeyHash || !/^0x[0-9a-fA-F]{64}$/.test(String(pqUnlockPubKeyHash)) || pqUnlockPubKeyHash === ethers.ZeroHash) {
    throw new Error(`Valid non-zero bytes32 pqUnlockPubKeyHash is required (got ${pqUnlockPubKeyHash})`);
  }
  const id = BigInt(loanId);
  if (id <= 0n) {
    throw new Error(`loanId must be >= 1 (got ${loanId})`);
  }
  const dl = BigInt(deadline);
  if (dl <= 0n) {
    throw new Error(`deadline must be > 0 (got ${deadline})`);
  }
  const coder = ethers.AbiCoder.defaultAbiCoder();
  return ethers.keccak256(
    coder.encode(
      ['string', 'uint256', 'address', 'uint256', 'address', 'bytes32', 'address', 'uint64'],
      [
        USER_PQ_UNLOCK_DOMAIN,
        BigInt(chainId),
        ethers.getAddress(creditBank),
        id,
        ethers.getAddress(borrower),
        pqUnlockPubKeyHash,
        ethers.getAddress(recipient),
        dl,
      ],
    ),
  );
}

/**
 * Signs a user-level ML-DSA-65 unlock authorization for `SynapseFloorCreditBank.repayBNBPQ(...)`.
 * Verifies the signature locally before returning calldata-ready `{ digest, mlPubKey, mlSig, ... }`.
 */
export async function signUserPqUnlock({
  identity,
  chainId = BSC.chainId,
  creditBank,
  loanId,
  borrower,
  pqUnlockPubKeyHash = null,
  recipient,
  deadline,
  verifyLocal = true,
  signFn = signMlDsa65Digest,
  verifyFn = verifyMlDsa65Local,
}) {
  if (!identity?.mlPubKeyHex || !identity?.mlDsaSecKeyHex) {
    throw new Error('Valid ML-DSA-65 identity is required for signUserPqUnlock');
  }
  const resolvedPubKeyHash = pqUnlockPubKeyHash || identity.mlPubKeyHash || ethers.keccak256(identity.mlPubKeyHex);
  if (identity.mlPubKeyHash && resolvedPubKeyHash.toLowerCase() !== String(identity.mlPubKeyHash).toLowerCase()) {
    throw new Error(
      `User PQ unlock key hash mismatch: loan pqUnlockPubKeyHash=${resolvedPubKeyHash} != identity.mlPubKeyHash=${identity.mlPubKeyHash}`,
    );
  }
  const digest = computeUserPqUnlockDigest({
    chainId,
    creditBank,
    loanId,
    borrower,
    pqUnlockPubKeyHash: resolvedPubKeyHash,
    recipient,
    deadline,
  });
  const { mlPubKey, mlSig } = await signFn(identity, digest);
  let localVerified = false;
  if (verifyLocal) {
    localVerified = await verifyFn(mlPubKey, digest, mlSig);
    if (!localVerified) {
      throw new Error('ML-DSA-65 local self-verification failed for SynapseFloorCreditBank.repayBNBPQ');
    }
  }
  return {
    domain: USER_PQ_UNLOCK_DOMAIN,
    chainId: Number(chainId),
    creditBank: ethers.getAddress(creditBank),
    loanId: BigInt(loanId),
    borrower: ethers.getAddress(borrower),
    recipient: ethers.getAddress(recipient),
    deadline: BigInt(deadline),
    pqUnlockPubKeyHash: resolvedPubKeyHash,
    digest,
    mlPubKey,
    mlSig,
    localVerified,
  };
}

/**
 * Signs a Dual-PQ governance digest with BOTH ML-DSA-65 and SLH-DSA-128s and returns the exact
 * `DualPQHookeVerifier.DualPQProof` struct ready for `consumeDualPQHashChain` / `evolveDeepWeightsPQ`.
 */
export async function buildDualPqProof(identity, digestHex) {
  const [{ mlPubKey, mlSig }, { slhPubKey, slhSig }] = await Promise.all([
    signMlDsa65Digest(identity, digestHex),
    signSlhDsa128sDigest(identity, digestHex),
  ]);
  return { mlPubKey, mlSig, slhPubKey, slhSig };
}
