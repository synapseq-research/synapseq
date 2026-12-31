# Security Policy

Scope: `NeuroQuantumFlapVaultV2`, `YulActorCriticBrain`, `DualPQHookeVerifier`, `SynapseUISchema`, `SynapseMathLib`, and `BscPqcAndCas20Lib` on BNB Smart Chain (`chainId = 56`).

All production contracts are immutable, non-pausable, and have no ECDSA `owner`.

## Threat Model

The protocol assumes a public BSC execution environment (`~0.45s` block time, public mempool, PBS builders, unbounded flash liquidity, and long-horizon quantum adversaries) and defends against five adversary classes.

| Adversary | Vector | On-Chain Defense | Contract |
| :--- | :--- | :--- | :--- |
| Flash-loan / intra-block manipulator | Distort spot price within one block to skew RL weights, spoof a single-block policy readout, or trigger loan liquidations. | `MIN_EVOLVE_BLOCKS = 3` gates weight updates; EMA + `±1024` input step clamp runs on both evolving and read-only paths (`max |Δx̃_i| <= 512` per block); price EMA updates at most once per block (`±20%` clamp); loans price collateral from `provableFloorPrice()` with no spot-price liquidation. | `YulActorCriticBrain.sol`, `NeuroQuantumFlapVaultV2.sol` |
| MEV searcher / builder | Sandwich public buybacks for LVR extraction, or snipe discounted CGDA lots during sharp drawdowns. | 40% of `burnSplit` routes through Chamber 1 CGDA (`fillBurnAuction`), replacing AMM swap slippage with Bertrand competition (`0.15%` to `0.50%` per-block decay step); Padé `[4/4]` `expNegWad` is globally non-increasing (`< 1.5e-9` error); Chamber 2 enforces `min(preSpot, 1.5x EMA)` and `antiMevMaxSlippageBps`; `requiredAuctionTokens()` adds up to `+20%` floor boost when `surgeAggressionBps > 15000`. | `SynapseMathLib.sol`, `NeuroQuantumFlapVaultV2.sol` |
| Multi-block RL wash trader / saturation attacker | Bias TD(0) updates via wash trading, exploit negative rounding drift, or push slippage ceilings to `12%` via long positive-reward streaks. | TD(0) uses pre-transition `h_{t-1}` and odd-symmetric `sdiv` (`f(-x) == -f(x)`); Huber TD clip `±1024`, step clamp `±16`, 5-head rotation (`15` blocks per same-head step); Actor heads stay inside `|w - wAnchor| <= 256` and `|b - bAnchor| <= 192` with L2 elastic pull `sdiv(wAnc - wOld, 16)` and inverted sign on slippage head `k == 3`; hard output clamps bound all policy values. | `YulActorCriticBrain.sol` |
| Quantum / replay / downgrade attacker | Break `secp256k1` via Shor's algorithm, break one of lattices or SHA-2, replay a signature across actions, bypass precompile rejection, or upload degenerate weights. | `owner = address(0)`; `evolveDeepWeightsPQ` requires both `ML-DSA-65` and `SLH-DSA-SHA2-128s` over an action-bound rolling hash-chain digest; post-Hooke `0x71`/`0x72` returns `!= 1` revert with no fallback; pre-Hooke fallbacks check immutable `EXTCODEHASH`; deep upgrades must pass `[-8192, 8192]` bounds and a 5-rule, 4-scenario on-chain benchmark. | `DualPQHookeVerifier.sol`, `YulActorCriticBrain.sol` |
| Gas griefer / accounting / liveness attacker | Inflate `tx.gasprice` or split calls to drain `gasTankWei`; trigger CEI balance double-counting; deploy dust V2 pairs pre-graduation; bind return-bomb or burn-tax tokens; stall auctions during rallies. | Gas payout cap `clamp(2 * basefee + 0.05 gwei, 0.12 gwei, 20 gwei)`, capped at `0.006 BNB`, 5% of available tax, and 10% of `strikeBnb` (`MIN_ROUND_SPEND_WEI = 0.003 BNB`); `_syncTaxWithReservedOutflow(pendingOutflowWei)` subtracts in-flight outflows; graduation requires Flap Portal `status == 4` and pool match (`0.1 BNB` WBNB floor for non-Flap fallback); native `burn()` prioritized, `observedBurnTaxBps` tightens `effectiveLtvBps()`, and `defaultAndBurn` reverts on `floorAfter < floorBefore`; `BscPqcAndCas20Lib` uses fixed 32-byte Yul return buffers; `pokeOracle()` and `recycleStaleAuction()` (`600` blocks) are permissionless. | `NeuroQuantumFlapVaultV2.sol`, `SynapseMathLib.sol`, `BscPqcAndCas20Lib.sol` |

## Contract Access Control

Every state-changing external entrypoint across the production contracts is listed below. No address can pause execution, upgrade code, or extract `floorReserveBNB`.

| Contract | Function | Caller Requirement | State / Bucket Scope | Post-Setup Status |
| :--- | :--- | :--- | :--- | :--- |
| `NeuroQuantumFlapVaultV2` | `receive()` | Any | Increments `pendingTaxWei` (`< 30k` warm gas) | Immutable |
| `NeuroQuantumFlapVaultV2` | `bindToken(address)` | `bootstrapper` (once) | Sets `token`, `tokenBound = true`, seeds `emaPriceWei` | Permanently locked after 1 call (`TokenAlreadyBound`) |
| `NeuroQuantumFlapVaultV2` | `syncTax()` | Any | Routes `pendingTaxWei` and forced BNB across 4 buckets; updates EMA | Immutable |
| `NeuroQuantumFlapVaultV2` | `pokeOracle()` | Any | Advances block-gated EMA price oracle (`±20%` per block) | Immutable |
| `NeuroQuantumFlapVaultV2` | `pulseNeuralBurn(minOut, rounds)` | Any | Spends Chamber 2 (`1..4` rounds), burns tokens, pays Chamber 4/2 gas cap | Immutable (`floorReserveBNB` untouched) |
| `NeuroQuantumFlapVaultV2` | `pulseNeuralBurnPQ(..., mlPk, mlSig)` | Single `ML-DSA-65` (`SYNAPSE_PQ27_PULSE_BURN`, deadline, caller-bound) | Same execution and caps as `pulseNeuralBurn`; increments `singleNonces[vault]` | Immutable |
| `NeuroQuantumFlapVaultV2` | `openBurnAuction()` | Any | Locks up to `0.25 BNB` from `auctionFreeWei` into `activeAuction` | Immutable |
| `NeuroQuantumFlapVaultV2` | `recycleStaleAuction()` | Any (after `600` blocks) | Returns unfilled `bnbPayout` to `auctionFreeWei` and opens a fresh lot | Immutable |
| `NeuroQuantumFlapVaultV2` | `fillBurnAuction(maxIn, recipient)` | Any | Burns `>= requiredAuctionTokens()`, pays `activeAuction.bnbPayout` | Immutable |
| `NeuroQuantumFlapVaultV2` | `borrowBNB(collateral, duration)` | Any token holder | Custodies collateral; lends up to 95% dynamic LTV from Chamber 3 (`0.5%` fee 80/20) | Immutable (`floorReserveBNB >= 5%` of total floor backing) |
| `NeuroQuantumFlapVaultV2` | `repayBNB(loanId)` | Loan `borrower` (before maturity) | Credits exact `debtBNB` to Chamber 3; returns collateral | Immutable |
| `NeuroQuantumFlapVaultV2` | `defaultAndBurn(loanId)` | Any (after maturity) | Burns collateral; pays `<= 10%` of surplus (`<= 0.01 BNB`); checks `floorAfter >= floorBefore` | Immutable |
| `YulActorCriticBrain` | `bindVault(address)` | `bootstrapper` (once) | Sets `vault` (`code.length > 0`) and `vaultBound = true` | Permanently locked after 1 call (`AlreadyBound`) |
| `YulActorCriticBrain` | `evolveAndInfer(rawX, reward)` | Bound `vault` only | Updates `_xEma`, `_hPrev`, rotating `_w2[k]` (Actor within `±256` of anchor) | Immutable |
| `YulActorCriticBrain` | `evolveDeepWeightsPQ(..., proof)` | `ML-DSA-65` + `SLH-DSA-128s` + `expectedPrevTip` | Replaces 15 weight slots, updates anchors, resets `_hPrev = 0` and `lastVQ12 = 0` iff box & 5-rule benchmark pass | Immutable; cannot touch BNB or loan state |
| `DualPQHookeVerifier` | `consumeSingleMLDSA(...)` | Caller-scoped + `ML-DSA-65` | Checks `mlPubKeyHash`, increments `singleNonces[msg.sender]` | Immutable |
| `DualPQHookeVerifier` | `consumeDualPQHashChain(...)` | Caller-scoped + `ML-DSA-65` + `SLH-DSA-128s` + `expectedPrevTip` | Checks both key hashes, increments `dualEpochs[msg.sender]`, updates `hashChainTips[msg.sender]` | Immutable |
| `SynapseUISchema` | `buildUISchema()` | Pure view | Stateless Flap V3 schema metadata | Immutable, zero storage |

## Cryptographic Assumptions & Key Custody

### Dual Post-Quantum Combiner

`DualPQHookeVerifier` requires an AND-combination of two independent NIST post-quantum schemes for governance upgrades:

- **NIST FIPS-204 `ML-DSA-65`** (Module-LWE / Module-SIS; `1,952 B` public key, `3,309 B` signature).
- **NIST FIPS-205 `SLH-DSA-SHA2-128s`** (stateless SHA-256 hash-based signature; `32 B` public key, `7,856 B` signature).

Governance digests bind `chainId`, `verifier`, `consumer`, `dualEpoch`, `currentHashChainTip`, `action`, and `payloadHash` under domain tag `"SYNAPSE_PQ27_DUAL_GOV"`. Single-PQ operational triggers use a separate tag (`"SYNAPSE_PQ27_SINGLE_OP"`) and separate nonce mapping (`singleNonces`). Public keys are checked against immutable `mlPubKeyHash` and `slhPubKeyHash` commitments before verification.

Under EUF-CMA security of both schemes and `keccak256` collision / second-preimage resistance, forging a governance transition requires breaking both `ML-DSA-65` and `SLH-DSA-128s` (or finding a `keccak256` collision/second preimage). Pre-Hooke fallback verifiers (`MlDsa65OptV4` and `GlauxSlhVerifier`) are pinned by `EXTCODEHASH`. Once BSC Hooke activates precompiles `0x0000000000000000000000000000000000000071` and `0x0000000000000000000000000000000000000072`, any non-empty return value other than `1` reverts directly without calling the fallback contract.

### Key Custody & Compromise Handling

`mlPubKeyHash` and `slhPubKeyHash` are `immutable` in `DualPQHookeVerifier`. There is no on-chain key-rotation setter on a live deployment.

Keep the `SLH-DSA-128s` secret key offline on an air-gapped machine (`0600` permissions, split encrypted backups). Keep `ML-DSA-65` offline as well unless optional `pulseNeuralBurnPQ` signing is used; standard `pulseNeuralBurn` requires no PQ keys. Run `scripts/keeper.mjs` with a separate low-balance EOA (`!= bootstrapper`).

To execute `evolveDeepWeightsPQ`, read `currentHashChainTip(brain)` and `dualEpochs(brain)` online, move the raw weight arrays and metadata to the air-gapped signer, recompute `payloadHash` and `digest` locally, generate and verify both signatures offline, and bring back only `{ expectedPrevTip, proof }` for submission.

Compromise handling depends on which key leaked:
- `ML-DSA-65` only: disable any `--pq` keeper flag and run permissionless `pulseNeuralBurn`. Governance upgrades still require the offline `SLH-DSA-128s` key, so no redeployment is needed.
- Both PQ keys: the attacker still cannot withdraw BNB, pause the vault, or break solvency or floor monotonicity; upgrades stay bounded by `[-8192, 8192]` weights, the 5-rule benchmark, and fixed policy clamps. Any new token deployment should generate fresh offline PQ keys and deploy a new contract triad.
- Keeper EOA: stop `scripts/keeper.mjs`, sweep its small BNB gas float, and restart with a new `0600` EOA.

## Scope & Non-Guarantees

### In Scope

- `contracts/NeuroQuantumFlapVaultV2.sol`
- `contracts/YulActorCriticBrain.sol`
- `contracts/DualPQHookeVerifier.sol`
- `contracts/lib/SynapseMathLib.sol`
- `contracts/lib/BscPqcAndCas20Lib.sol`
- `contracts/lib/SynapseSchemaLib.sol`

### Out of Scope

- Test mocks and harnesses under `contracts/test/`
- External BSC infrastructure (`Flap Portal`, `PancakeSwap V2`, `MlDsa65OptV4`, `GlauxSlhVerifier`, node client bugs)
- Secondary-market token price volatility above `provableFloorPrice()`
- Gas fee variation within `clamp(2 * basefee + 0.05 gwei, 0.12 gwei, 20 gwei)`
- Simultaneous cryptanalytic breaks of both NIST FIPS-204 and NIST FIPS-205, or `keccak256` collisions

### Non-Guarantees

There is no emergency pause or admin rescue path; deployments are irreversible once `bindVault` and `bindToken` execute. Operational recovery during sharp market moves relies on permissionless `pokeOracle()`, `recycleStaleAuction()`, `syncTax()`, and `defaultAndBurn()`.

Non-decreasing `provableFloorPrice()` applies only to the internal accounting ratio `(floorReserveBNB + totalActiveDebtBNB) / effectiveCirculating()`, not to secondary-market DEX price support above that ratio.

## Reporting Vulnerabilities

### Severity Tiers

| Severity | Impact |
| :--- | :--- |
| **Critical** | Breaking solvency (`address(this).balance < totalAccountedWei()` or `floorReserveBNB` unable to honor valid `borrowBNB`/`repayBNB`); any valid transition decreasing `provableFloorPrice()`; theft or permanent lock of chamber BNB or borrower collateral; forging `consumeDualPQHashChain`; bypassing post-Hooke `0x71`/`0x72` invalid-signature rejection. |
| **High** | Single-block flash-loan bypassing `MIN_EVOLVE_BLOCKS` or fast-path EMA clamping, or pushing Actor weights outside `±256` of anchor; permanent DoS of `pulseNeuralBurn`, `fillBurnAuction`, `borrowBNB`, `repayBNB`, or `defaultAndBurn`; pre-graduation DEX routing hijack; bypassing the 5-rule on-chain benchmark with degenerate weights. |
| **Medium** | Net-profitable gas-price griefing against `gasTankWei`; non-monotonicity in `SynapseMathLib.expNegWad` for any `x1 < x2`; recoverable accounting drift without loss of funds; BEP-702 `CAS20` call failure. |
| **Low** | Gas inefficiencies, event metadata issues, `SynapseUISchema` formatting, or build/verification script bugs. |

### Submission Guidelines

1. Do not test exploits against mainnet deployments or live user funds.
2. Include a minimal reproduction script running against a local BSC Mainnet Anvil fork (following `scripts/test-bsc-fork.mjs`), citing the affected contract, function, and `deterministicManifestSha256` from `artifacts/reproducibility-manifest.json`.
3. Never attach real private keys, API keys, or credentials to a vulnerability report.
