// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @title DualPQHookeVerifier
/// @notice Zero-admin, immutable post-quantum verifier combining NIST FIPS-204 (ML-DSA-65) and
///         NIST FIPS-205 (SLH-DSA-SHA2-128s) with automatic BEP-736 native precompile (`0x71` / `0x72`)
///         activation, domain-separated hash-chain anti-replay, and user-level external ML-DSA-65 verification.
contract DualPQHookeVerifier {
    address public constant BSC_MAINNET_ML_VERIFIER = 0xaf966D966D97883a8Bb52f57a8933AC36FB77126;
    address public constant BSC_MAINNET_SLH_VERIFIER = 0xaA9B58FF401A68C546c6367549f37A8E91D45011;

    // BEP-736 BSC Hooke native post-quantum verification precompiles
    address public constant NATIVE_ML = address(0x71);
    address public constant NATIVE_SLH = address(0x72);
    bytes4 private constant HOOKE_PROBE_VECTOR = 0x01020304;

    uint256 public constant ML_PK_LEN = 1952;
    uint256 public constant ML_SIG_LEN = 3309;
    uint256 public constant SLH_PK_LEN = 32;
    uint256 public constant SLH_SIG_LEN = 7856;

    // verifyPure(bytes,bytes,bytes,bytes) on SLH-DSA-SHA2-128s EVM verifier
    bytes4 private constant SLH_VERIFY_PURE_SELECTOR = 0x3187b2d4;

    address public immutable mlVerifier;
    address public immutable slhVerifier;
    bytes32 public immutable mlVerifierCodehash;
    bytes32 public immutable slhVerifierCodehash;
    bytes32 public immutable mlPubKeyHash;
    bytes32 public immutable slhPubKeyHash;

    struct DualPQProof {
        bytes mlPubKey;
        bytes mlSig;
        bytes slhPubKey;
        bytes slhSig;
    }

    mapping(address => uint256) public singleNonces;
    mapping(address => uint256) public dualEpochs;
    mapping(address => bytes32) public hashChainTips;

    event SinglePQConsumed(
        address indexed consumer,
        uint256 indexed nonce,
        bytes32 indexed action,
        bytes32 digest,
        bool usedNativeHooke71
    );
    event DualPQHashChainAdvanced(
        address indexed consumer,
        uint256 indexed dualEpoch,
        bytes32 indexed newHashChainTip,
        bytes32 action,
        bytes32 payloadHash,
        bool usedNativeHooke71,
        bool usedNativeHooke72
    );

    error InvalidVerifierAddress();
    error ZeroPubKeyHash();
    error VerifierCodeChanged();
    error InvalidKeyOrSigLength();
    error PubKeyHashMismatch();
    error NativePrecompileError();
    error InvalidPQSignature();
    error StaleHashChainTip(bytes32 expectedTip, bytes32 providedTip);

    constructor(address mlVerifier_, address slhVerifier_, bytes32 mlPubKeyHash_, bytes32 slhPubKeyHash_) {
        address resolvedMl = mlVerifier_ == address(0) ? BSC_MAINNET_ML_VERIFIER : mlVerifier_;
        address resolvedSlh = slhVerifier_ == address(0) ? BSC_MAINNET_SLH_VERIFIER : slhVerifier_;
        if (resolvedMl.code.length == 0 || resolvedSlh.code.length == 0) revert InvalidVerifierAddress();
        if (mlPubKeyHash_ == bytes32(0) || slhPubKeyHash_ == bytes32(0)) revert ZeroPubKeyHash();

        mlVerifier = resolvedMl;
        slhVerifier = resolvedSlh;
        mlVerifierCodehash = resolvedMl.codehash;
        slhVerifierCodehash = resolvedSlh.codehash;
        mlPubKeyHash = mlPubKeyHash_;
        slhPubKeyHash = slhPubKeyHash_;
    }

    /// @notice Probes BEP-736 native precompiles `0x71` (ML-DSA-65) and `0x72` (SLH-DSA-128s) using `0x01020304`.
    function nativePrecompilesActive() public view returns (bool mlNative, bool slhNative) {
        mlNative = _isMlNativeActive();
        slhNative = _isSlhNativeActive();
    }

    /// @notice Returns the deterministic current hash-chain tip for `consumer` (auto-seeded on first read).
    function currentHashChainTip(address consumer) public view returns (bytes32) {
        bytes32 tip = hashChainTips[consumer];
        if (tip != bytes32(0)) return tip;
        return keccak256(
            abi.encode("SYNAPSE_PQ27_CHAIN_GENESIS", block.chainid, address(this), consumer, mlPubKeyHash, slhPubKeyHash)
        );
    }

    /// @notice Domain-separated digest for single-PQ operational triggers.
    function computeSinglePQDigest(address consumer, bytes32 action, bytes32 payloadHash) public view returns (bytes32) {
        return keccak256(
            abi.encode(
                "SYNAPSE_PQ27_SINGLE_OP",
                block.chainid,
                address(this),
                consumer,
                singleNonces[consumer],
                action,
                payloadHash
            )
        );
    }

    /// @notice Domain-separated digest for Dual-PQ governance upgrades bound to action, epoch, tip, and payload.
    function computeDualPQDigest(address consumer, bytes32 action, bytes32 payloadHash) public view returns (bytes32) {
        return keccak256(
            abi.encode(
                "SYNAPSE_PQ27_DUAL_GOV",
                block.chainid,
                address(this),
                consumer,
                dualEpochs[consumer],
                currentHashChainTip(consumer),
                action,
                payloadHash
            )
        );
    }

    /// @notice Verifies an arbitrary holder's ML-DSA-65 signature without mutating protocol nonces or hash chains.
    /// @dev Enforces native `0x71` verification with zero fallback once BEP-736 precompile is active;
    ///      otherwise verifies via the codehash-pinned EVM verifier.
    function verifyExternalMLDSA(bytes32 digest, bytes calldata mlPubKey, bytes calldata mlSig)
        external
        view
        returns (bool ok, bool usedNative)
    {
        if (mlPubKey.length != ML_PK_LEN || mlSig.length != ML_SIG_LEN) revert InvalidKeyOrSigLength();

        if (_isMlNativeActive()) {
            (bool nOk, bytes memory nRet) = NATIVE_ML.staticcall(abi.encodePacked(mlPubKey, digest, mlSig));
            if (!nOk) revert NativePrecompileError();
            return (nRet.length == 32 && uint256(bytes32(nRet)) == 1, true);
        }

        if (mlVerifier.codehash != mlVerifierCodehash) revert VerifierCodeChanged();
        (bool callOk, bytes memory ret) = mlVerifier.staticcall(abi.encodePacked(mlPubKey, mlSig, digest));
        return (callOk && ret.length == 32 && uint256(bytes32(ret)) == 1, false);
    }

    function verifyMLDSA(bytes calldata pubKey, bytes calldata sig, bytes32 digest)
        external
        view
        returns (bool valid, bool usedNative)
    {
        usedNative = _verifyPinnedMLDSA(pubKey, sig, digest);
        valid = true;
    }

    function verifySLHDSA(bytes calldata pubKey, bytes calldata sig, bytes32 digest)
        external
        view
        returns (bool valid, bool usedNative)
    {
        usedNative = _verifyPinnedSLHDSA(pubKey, sig, digest);
        valid = true;
    }

    function verifyDualPQ(
        bytes calldata mlPubKey,
        bytes calldata mlSig,
        bytes calldata slhPubKey,
        bytes calldata slhSig,
        bytes32 digest
    ) external view returns (bool valid, bool usedNativeMl, bool usedNativeSlh) {
        usedNativeMl = _verifyPinnedMLDSA(mlPubKey, mlSig, digest);
        usedNativeSlh = _verifyPinnedSLHDSA(slhPubKey, slhSig, digest);
        valid = true;
    }

    /// @notice Domain-separated stateful single-PQ consumption for `msg.sender`.
    function consumeSingleMLDSA(bytes32 action, bytes32 payloadHash, bytes calldata mlPubKey, bytes calldata mlSig)
        external
        returns (uint256 consumedNonce, bool usedNativeMl)
    {
        bytes32 digest = computeSinglePQDigest(msg.sender, action, payloadHash);
        usedNativeMl = _verifyPinnedMLDSA(mlPubKey, mlSig, digest);
        consumedNonce = singleNonces[msg.sender];
        unchecked {
            singleNonces[msg.sender] = consumedNonce + 1;
        }
        emit SinglePQConsumed(msg.sender, consumedNonce, action, digest, usedNativeMl);
    }

    /// @notice Domain-separated stateful Dual-PQ hash-chain consumption for `msg.sender`.
    function consumeDualPQHashChain(
        bytes32 expectedPrevTip,
        bytes32 action,
        bytes32 payloadHash,
        DualPQProof calldata proof
    ) external returns (bytes32 newTip, uint256 newEpoch, bool usedNativeMl, bool usedNativeSlh) {
        bytes32 curTip = currentHashChainTip(msg.sender);
        if (expectedPrevTip != curTip) revert StaleHashChainTip(curTip, expectedPrevTip);

        bytes32 digest = computeDualPQDigest(msg.sender, action, payloadHash);
        usedNativeMl = _verifyPinnedMLDSA(proof.mlPubKey, proof.mlSig, digest);
        usedNativeSlh = _verifyPinnedSLHDSA(proof.slhPubKey, proof.slhSig, digest);

        newEpoch = dualEpochs[msg.sender] + 1;
        newTip = keccak256(abi.encode(curTip, newEpoch, action, payloadHash, digest));
        dualEpochs[msg.sender] = newEpoch;
        hashChainTips[msg.sender] = newTip;

        emit DualPQHashChainAdvanced(msg.sender, newEpoch, newTip, action, payloadHash, usedNativeMl, usedNativeSlh);
    }

    function _isMlNativeActive() internal view returns (bool mlNative) {
        (bool okMl, bytes memory retMl) = NATIVE_ML.staticcall(abi.encodePacked(HOOKE_PROBE_VECTOR));
        mlNative = okMl && retMl.length == 32 && uint256(bytes32(retMl)) == 0;
    }

    function _isSlhNativeActive() internal view returns (bool slhNative) {
        (bool okSlh, bytes memory retSlh) = NATIVE_SLH.staticcall(abi.encodePacked(HOOKE_PROBE_VECTOR));
        slhNative = okSlh && retSlh.length == 32 && uint256(bytes32(retSlh)) == 0;
    }

    function _verifyPinnedMLDSA(bytes calldata pubKey, bytes calldata sig, bytes32 digest)
        internal
        view
        returns (bool usedNative)
    {
        if (pubKey.length != ML_PK_LEN || sig.length != ML_SIG_LEN) revert InvalidKeyOrSigLength();
        if (keccak256(pubKey) != mlPubKeyHash) revert PubKeyHashMismatch();

        // 1) BEP-736 native precompile 0x71: pk[1952] || digest[32] || sig[3309]
        (bool nOk, bytes memory nRet) = NATIVE_ML.staticcall(abi.encodePacked(pubKey, digest, sig));
        if (!nOk) revert NativePrecompileError();
        if (nRet.length > 0) {
            if (nRet.length != 32 || uint256(bytes32(nRet)) != 1) revert InvalidPQSignature();
            return true;
        }

        // 2) Pre-Hooke fallback -> codehash-pinned EVM verifier (pk || sig || digest)
        if (mlVerifier.codehash != mlVerifierCodehash) revert VerifierCodeChanged();
        (bool ok, bytes memory ret) = mlVerifier.staticcall(abi.encodePacked(pubKey, sig, digest));
        if (!ok || ret.length != 32 || uint256(bytes32(ret)) != 1) revert InvalidPQSignature();
        return false;
    }

    function _verifyPinnedSLHDSA(bytes calldata pubKey, bytes calldata sig, bytes32 digest)
        internal
        view
        returns (bool usedNative)
    {
        if (pubKey.length != SLH_PK_LEN || sig.length != SLH_SIG_LEN) revert InvalidKeyOrSigLength();
        if (keccak256(pubKey) != slhPubKeyHash) revert PubKeyHashMismatch();

        // 1) BEP-736 native precompile 0x72: pk[32] || digest[32] || sig[7856]
        (bool nOk, bytes memory nRet) = NATIVE_SLH.staticcall(abi.encodePacked(pubKey, digest, sig));
        if (!nOk) revert NativePrecompileError();
        if (nRet.length > 0) {
            if (nRet.length != 32 || uint256(bytes32(nRet)) != 1) revert InvalidPQSignature();
            return true;
        }

        // 2) Pre-Hooke fallback -> codehash-pinned EVM verifier verifyPure(pk, "", digest, sig)
        if (slhVerifier.codehash != slhVerifierCodehash) revert VerifierCodeChanged();
        bytes memory data =
            abi.encodeWithSelector(SLH_VERIFY_PURE_SELECTOR, pubKey, bytes(""), abi.encodePacked(digest), sig);
        (bool ok, bytes memory ret) = slhVerifier.staticcall(data);
        if (!ok || ret.length != 32 || uint256(bytes32(ret)) != 1) revert InvalidPQSignature();
        return false;
    }
}
