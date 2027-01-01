# Security Policy

**Protocol:** SynapseQ V3 (`Version 2.1: Modular V3 Architecture with Immutable 20% Protocol Research Fund`, Live & Dual-Verified on BSC Mainnet `chainId = 56`)  
**Scope:** `NeuroQuantumFlapVaultV3`, `SynapseFloorCreditBank`, `YulActorCriticBrain`, `DualPQHookeVerifier`, `SynapseUISchema`, `SynapseMathLib`, and `BscPqcAndCas20Lib` on BNB Smart Chain (`chainId = 56`).

All five deployable contracts are immutable and non-pausable. The `80%` autonomous protocol treasury (Chambers 1–4) and `SynapseFloorCreditBank` have no ECDSA `owner` (`0x0000000000000000000000000000000000000000`). `NeuroQuantumFlapVaultV3` enforces an immutable compile-time `20.00%` (`RESEARCH_FUND_BPS = 2000`) Protocol Research Fund allocation (for post-quantum cryptography research, formal verification, and protocol infrastructure) tracked in an isolated `researchFundReserveWei` bucket; `researchTreasury` can only withdraw or rotate the isolated `20%` Research Fund recipient and has zero privilege over the remaining `80%` protocol chambers, `floorReserveBNB`, or user collateral.

## Threat Model

The protocol assumes a public BSC execution environment (`~0.45 s` block interval, public mempool, PBS builders, unbounded flash liquidity, and long-horizon quantum adversaries) and defends against five adversary classes.

| Adversary | Vector | On-Chain Defense | Contracts |
| :--- | :--- | :--- | :--- |
| Flash-loan / callback manipulator | Distort spot price within one or two blocks to skew RL weights or EMA, relax same-tx slippage, trigger loan liquidations, or exploit `flashFillBurnAuction` callbacks by siphoning BNB or calling `defaultAndBurn` for burn credit. | `MIN_EVOLVE_BLOCKS = 3` gates weight updates; EMA + `±1024` input step clamp runs on both evolving and read-only paths (`max \|Δx̃_i\| <= 512` per block); two-stage cross-block EMA clamps single-block moves to `±5%`, requires `MIN_CONFIRM_BLOCKS = 6`, expires stale observations after `MAX_OBS_AGE_BLOCKS = 32`, caps Stage 2 at `MAX_STAGE2_STEPS = 4` (`1.2155x` / `0.8145x`), clears `(emaObsSpotWei, emaObsBlock)` immediately after Stage 2, and anchors `pulseNeuralBurn`, `openBurnAuction`, and `recycleStaleAuction` to pre-tx `prevEma`; `flashFillBurnAuction` zeroes active auction state pre-callback under `nonReentrant`, subtracts `creditBank.totalDefaultedTokensBurned()` delta from `effectiveCirculating()` drop, and enforces `address(vault).balance >= vaultBalBefore - bnbPayout`; Chamber 3 loans price solely from `provableFloorPrice()`. | `YulActorCriticBrain.sol`, `SynapseSchemaLib.sol`, `NeuroQuantumFlapVaultV3.sol`, `SynapseFloorCreditBank.sol` |
| MEV searcher / builder | Sandwich public buybacks across Flap Portal, PancakeSwap V2, or PancakeSwap V3, or extract excess discount from CGDA lots during drawdowns. | 40% of `burnSplit` routes through Chamber 1 CGDA (`fillBurnAuction` enforcing `tokensBurnedDead >= req` and zero-capital `flashFillBurnAuction`), converting swap slippage into Bertrand competition (`0.15%` to `0.50%` per-block decay step); Padé `[4/4]` `expNegWad` is globally non-increasing (`< 1.5e-9` relative error); Chamber 2 enforces pre-tx `min(prevEma, preSpot)` slippage floor including V2/V3 pool fee tier and `_observedBuyTaxBps`; PancakeSwap V3 checks `v3Factory.getPool(tok, wbnb, fee) == pool`, `liquidity() > 0` during discovery, `[MIN_SQRT_RATIO, MAX_SQRT_RATIO]`, overflow-free `priceFromSqrtPriceX96`, post-swap zero-approval, and residual WBNB `withdraw` refund; `computeRequiredAuctionTokens` adds up to `+20%` panic boost when `surgeAggressionBps > 15000`. | `SynapseMathLib.sol`, `SynapseSchemaLib.sol`, `NeuroQuantumFlapVaultV3.sol` |
| Multi-block RL wash trader / saturation attacker | Bias TD(0) updates via wash trading or dust loans, exploit negative rounding drift, or push slippage ceilings to `12%` via long positive-reward streaks. | TD(0) uses pre-transition `h_{t-1}` and odd-symmetric `sdiv` (`f(-x) == -f(x)`); Huber TD clip `±1024`, step clamp `±16`, 5-head rotation (`15` blocks per same-head step); Actor heads stay inside `\|w - wAnchor\| <= 256` and `\|b - bAnchor\| <= 192` with L2 elastic pull `sdiv(wAnc - wOld, 16)` and inverted sign on slippage head `k == 3`; debt loans require `>= 0.001 BNB` principal (`MIN_DEBT_PRINCIPAL_WEI`) and only signal the brain at `>= 0.005 BNB` (`MIN_BRAIN_SIGNAL_PRINCIPAL_WEI`) inside `try/catch`; immutable output clamps bound all policy values; `_replayRing[8]` logs full `uint48 epoch` telemetry on-chain. | `YulActorCriticBrain.sol`, `SynapseFloorCreditBank.sol` |
| Quantum / key-theft / replay / downgrade attacker | Break `secp256k1` via Shor's algorithm (against governance or individual holder accounts), steal a user's ECDSA private key, break one of lattices or SHA-2, replay signatures across actions/loans/recipients, bypass precompile rejection, or upload defective weights. | `owner = 0x0000000000000000000000000000000000000000`; `evolveDeepWeightsPQ` requires `ML-DSA-65` and `SLH-DSA-SHA2-128s` over an action-bound rolling hash-chain digest plus `[-8192, 8192]` bounds and the 5-rule on-chain benchmark; individual holders can lock tokens in `SynapseFloorCreditBank` under personal `ML-DSA-65` public key hashes (`borrowBNB` Mode A/C + `repayBNBPQ` over `SYNAPSE_PQ3_USER_UNLOCK` bound to `loanId`, `borrower`, `recipient`, and `deadline`); post-Hooke `0x0000000000000000000000000000000000000071` and `0x0000000000000000000000000000000000000072` never fall back to EVM verifiers once active; pre-Hooke fallbacks enforce immutable `EXTCODEHASH`. | `DualPQHookeVerifier.sol`, `SynapseFloorCreditBank.sol`, `YulActorCriticBrain.sol` |
| Gas griefer / accounting / liveness / reentrancy attacker | Inflate `tx.gasprice` on `pulseNeuralBurn`, `pokeOracle`, or `recycleStaleAuction`; trigger CEI balance double-counting or reenter Research Fund settlement/claim/rotation; deploy dust or spoofed V2/V3 pools pre-graduation; block default settlement via vault hook reverts; bind return-bomb or burn-tax tokens; stall auctions during rallies. | Shared basefee-anchored cap `clamp(2 * basefee + 0.05 gwei, 0.12 gwei, 20 gwei)`; strict per-call caps (`0.006 BNB` pulse, `0.001 BNB` recycle at `115%`, `0.0005 BNB` poke at `100%` actual gas strictly on Stage 2 confirm + `>= 15%` dev + `20`-block cooldown) and `400`-block stale recycle; `researchFundReserveWei` (`RESEARCH_FUND_BPS = 2000`) is accounted inside `totalAccountedWei()`, strictly untouched by Chambers 1–4 and gas reimbursements, and protected by CEI + `nonReentrant` across `settleResearchFund()`, `claimResearchFund(to)`, and `setResearchTreasury(newTreasury)`; `SynapseFloorCreditBank` `0.5%` loan origination fees remain `100%` exempt from Research Fund deduction; Chamber 3 `floorReserveBNB` is physically isolated on `SynapseFloorCreditBank`; `_syncTaxWithReservedOutflow(pendingOutflowWei)` deducts in-flight outflows with exact wei-by-wei conservation; graduation requires Flap Portal `status == 4` and canonical factory V2/V3 pool verification (`0.1 BNB` WBNB floor for non-Flap fallback); `ratchetObservedBurnTax` tightens `effectiveLtvBps()`; `defaultAndBurn` isolates `onCreditBankEvent` in `try/catch` and enforces `floorAfter >= floorBefore` and `>= 5%` reserve ratio; `BscPqcAndCas20Lib` uses fixed 32-byte Yul buffers. | `NeuroQuantumFlapVaultV3.sol`, `SynapseFloorCreditBank.sol`, `SynapseSchemaLib.sol`, `SynapseMathLib.sol`, `BscPqcAndCas20Lib.sol` |

## Contract Access Control

Every state-changing external entrypoint across all five V3 contracts is listed below. No address can pause execution, upgrade bytecode, or withdraw `floorReserveBNB` or locked user collateral.

| Contract | Function | Caller Requirement | State / Balance-Sheet Scope | Post-Setup Status |
| :--- | :--- | :--- | :--- | :--- |
| `NeuroQuantumFlapVaultV3` | `receive()` | Any | Increments `pendingTaxWei` (`27,404 gas < 30k` warm gas) | Immutable |
| `NeuroQuantumFlapVaultV3` | `bindToken(address)` | `bootstrapper` (once) | Sets `token`, `tokenBound = true`, preloads Portal tax rates, seeds `emaPriceWei` | Permanently locked after 1 call (`TokenAlreadyBound`) |
| `NeuroQuantumFlapVaultV3` | `depositGasTank()` | Any | Fills `gasTankWei` up to `0.05 BNB`; forwards overflow to `creditBank.depositFloorReserve()` | Immutable |
| `NeuroQuantumFlapVaultV3` | `onCreditBankEvent(...)` | `creditBank` only | Feeds `YulActorCriticBrain.evolveAndInferWithFloor`; auto-opens CGDA on `sourceEngine == 4` | Immutable |
| `NeuroQuantumFlapVaultV3` | `syncTax()` | Any | Allocates immutable `20%` (`RESEARCH_FUND_BPS = 2000`) of synced Flap tax to `researchFundReserveWei` and exact remaining `80%` across Chamber 4 (`5%` of net, `0.05 BNB` cap), Chambers 1–2 (`50%–75%` of net), and Chamber 3 `creditBank.depositFloorReserve()` (`20%–50%` of net); updates 2-stage EMA | Immutable |
| `NeuroQuantumFlapVaultV3` | `settleResearchFund()` | Any (`nonReentrant`, `onlyBound`) | Syncs latest Flap tax and transfers all accrued `researchFundReserveWei` to `researchTreasury` (CEI zeroed pre-transfer; cannot touch `80%` protocol chambers) | Immutable (`RESEARCH_FUND_BPS = 2000`) |
| `NeuroQuantumFlapVaultV3` | `claimResearchFund(to)` | `researchTreasury` only (`nonReentrant`, `onlyBound`) | Syncs latest Flap tax and transfers all accrued `researchFundReserveWei` directly to non-zero `to` (cannot touch `80%` protocol chambers or CreditBank) | Immutable (`RESEARCH_FUND_BPS = 2000`) |
| `NeuroQuantumFlapVaultV3` | `setResearchTreasury(newTreasury)` | `researchTreasury` only (`nonReentrant`) | Rotates `researchTreasury` to non-zero `newTreasury` and emits `ResearchTreasuryUpdated` | Cannot alter `RESEARCH_FUND_BPS` or touch protocol chambers |
| `NeuroQuantumFlapVaultV3` | `pokeOracle()` | Any | Advances 2-stage EMA (`6`-`32` blk confirm, `<= 4` steps); reimburses `100%` bounded gas (`<= 0.0005 BNB`) from `gasTankWei` strictly on Stage 2 confirm + `dev >= 15%` + `20`-block cooldown | Immutable |
| `NeuroQuantumFlapVaultV3` | `pulseNeuralBurn(minOut, rounds)` | Any | Spends Chamber 2 (`1..4` rounds across Flap/V2/V3 with pre-tx `prevEma` floor and V3 WBNB cleanup), burns tokens, pays bounded Chamber 4/2 cap | Immutable (cannot touch `SynapseFloorCreditBank`) |
| `NeuroQuantumFlapVaultV3` | `pulseNeuralBurnPQ(..., mlPk, mlSig)` | Single `ML-DSA-65` (`SYNAPSE_PQ27_PULSE_BURN`, deadline, caller-bound) | Identical spend and slippage caps as `pulseNeuralBurn`; increments `singleNonces[vault]` | Immutable |
| `NeuroQuantumFlapVaultV3` | `openBurnAuction()` | Any | Locks up to `0.25 BNB` from `auctionFreeWei` into `activeAuction` priced at pre-tx `prevEma` | Immutable |
| `NeuroQuantumFlapVaultV3` | `recycleStaleAuction()` | Any (after `400` blocks) | Returns unfilled `bnbPayout` to `auctionFreeWei`, opens fresh lot at `prevEma`, pays `115%` bounded gas (`<= 0.001 BNB`) from `gasTankWei` | Immutable |
| `NeuroQuantumFlapVaultV3` | `fillBurnAuction(maxIn, recipient)` | Any | Pulls and burns tokens enforcing `tokensBurnedDead >= req`, pays `activeAuction.bnbPayout` | Immutable |
| `NeuroQuantumFlapVaultV3` | `flashFillBurnAuction(receiver, data)` | Any | Zero-capital callback; requires `(effDrop - defaultedDelta) >= requiredTokens` and `bal >= vaultBalBefore - bnbPayout` | Immutable |
| `SynapseFloorCreditBank` | `bindVaultAndToken(vault, token)` | `bootstrapper` (once) | Sets `vault` (`code.length > 0`), `token`, `bound = true`, preloads Portal `sellTaxRate` | Permanently locked after 1 call (`AlreadyBound`) |
| `SynapseFloorCreditBank` | `receive()` / `depositFloorReserve()` | Any | Increments `floorReserveBNB` monotonically | Immutable |
| `SynapseFloorCreditBank` | `ratchetObservedBurnTax(taxBps)` | `vault` only | Monotonically raises `observedBurnTaxBps` (capped at `10000`) | Immutable |
| `SynapseFloorCreditBank` | `borrowBNB(collat, dur, ltv, pqHash)` | Any token holder | Mode A (`ltv == 0`, non-zero `pqHash`, `0` debt/min/fee, `maturity = max`); Modes B/C (`1 <= ltv <= effectiveLtvBps()`, `>= 0.001 BNB` principal, `0.5%` fee 80/20, `floorReserveBNB >= 5%` backing, brain hook only `>= 0.005 BNB` in `try/catch`) | Immutable |
| `SynapseFloorCreditBank` | `repayBNB(loanId)` | Loan `borrower` (Mode B only, before maturity) | Reverts if `pqUnlockPubKeyHash` is non-zero; credits exact `debtBNB` to `floorReserveBNB`; returns collateral | Immutable |
| `SynapseFloorCreditBank` | `repayBNBPQ(loanId, recipient, deadline, pk, sig)` | Any relayer with valid user `ML-DSA-65` sig | Modes A/C only; verifies `SYNAPSE_PQ3_USER_UNLOCK` via `verifyExternalMLDSA`; flips `active = false`; sends collateral to `recipient` | Immutable |
| `SynapseFloorCreditBank` | `defaultAndBurn(loanId)` | Any (after maturity, `debtBNB > 0` only) | Reverts on Mode A (`debtBNB == 0`); burns collateral; pays `<= 10%` of surplus (`<= 0.01 BNB`); checks `floorAfter >= floorBefore` and `>= 5%` reserve ratio; `try/catch` companion hook | Immutable |
| `YulActorCriticBrain` | `bindVault(address)` | `bootstrapper` (once) | Sets `vault` (`code.length > 0`) and `vaultBound = true` | Permanently locked after 1 call (`AlreadyBound`) |
| `YulActorCriticBrain` | `evolveAndInfer` / `evolveAndInferWithFloor` | Bound `vault` only | Updates `_xEma`, `_hPrev`, rotating `_w2[k]` (Actor within `±256` of anchor), classifies regime, writes 1 `_replayRing` slot with full `uint48 epoch` | Immutable |
| `YulActorCriticBrain` | `evolveDeepWeightsPQ(..., proof)` | `ML-DSA-65` + `SLH-DSA-128s` + `expectedPrevTip` | Replaces 15 weight slots, updates anchors, resets `_hPrev = 0` and `lastVQ12 = 0` iff box & 5-rule benchmark pass | Immutable; cannot touch BNB or loan state |
| `DualPQHookeVerifier` | `consumeSingleMLDSA(...)` | Caller-scoped + `ML-DSA-65` | Checks `mlPubKeyHash`, increments `singleNonces[msg.sender]` | Immutable |
| `DualPQHookeVerifier` | `consumeDualPQHashChain(...)` | Caller-scoped + `ML-DSA-65` + `SLH-DSA-128s` + `expectedPrevTip` | Checks both key hashes, increments `dualEpochs[msg.sender]`, updates `hashChainTips[msg.sender]` | Immutable |
| `SynapseUISchema` | All functions (`buildUISchema`, `resolveVenueAndPrice`, `computeOracleStep`, `buildPulsePreview`, `buildTelemetry`, etc.) | Pure / view only | Stateless Flap V3 schema and read lens | Immutable, zero storage |

## Cryptographic Assumptions & Key Custody

### 1. Protocol Governance Dual Post-Quantum Combiner

`DualPQHookeVerifier` requires an AND-combination of two independent NIST post-quantum schemes for deep neural weight upgrades (`evolveDeepWeightsPQ`):

- **NIST FIPS-204 `ML-DSA-65`** (Module-LWE / Module-SIS; `1,952 B` public key, `3,309 B` signature).
- **NIST FIPS-205 `SLH-DSA-SHA2-128s`** (stateless SHA-256 hash-based signature; `32 B` public key, `7,856 B` signature).

Governance digests bind `chainId`, `verifier`, `consumer`, `dualEpoch`, `currentHashChainTip`, `action`, and `payloadHash` under domain tag `"SYNAPSE_PQ27_DUAL_GOV"`. Single-PQ operational triggers use a separate tag (`"SYNAPSE_PQ27_SINGLE_OP"`) and separate nonce mapping (`singleNonces`). Public keys are verified against immutable `mlPubKeyHash` and `slhPubKeyHash` commitments prior to signature verification.

Pre-Hooke EVM fallback verifiers `MlDsa65OptV4` (`0xaf966D966D97883a8Bb52f57a8933AC36FB77126`) and `GlauxSlhVerifier` (`0xaA9B58FF401A68C546c6367549f37A8E91D45011`) are pinned by `EXTCODEHASH`. Once BSC BEP-736 activates native precompiles `0x0000000000000000000000000000000000000071` and `0x0000000000000000000000000000000000000072`, any non-empty return value other than `1` reverts directly without falling back to EVM contracts.

### 2. User-Level `ML-DSA-65` Post-Quantum Vault Locks

`SynapseFloorCreditBank` extends FIPS-204 `ML-DSA-65` verification directly to individual token holders through `borrowBNB` (Modes A and C) and `repayBNBPQ`, calling `DualPQHookeVerifier.verifyExternalMLDSA(digest, mlPubKey, mlSig)`.

- **Domain separation:** Unlock digests hash `("SYNAPSE_PQ3_USER_UNLOCK", chainId, creditBank, loanId, borrower, pqUnlockPubKeyHash, recipient, deadline)`, preventing replay across chains, banks, loans, borrowers, recipients, or expired signatures.
- **Governance nonce isolation:** `verifyExternalMLDSA` is a `view` check that never touches `singleNonces`, `dualEpochs`, or `hashChainTips`. Single-use anti-replay is enforced by clearing `loans[loanId].active = false` before transferring collateral.
- **BEP-736 cutover for users:** `verifyExternalMLDSA` probes `0x0000000000000000000000000000000000000071` with `0x01020304`; once Hooke returns a canonical 32-byte `0`, external user verification routes strictly to `0x0000000000000000000000000000000000000071` with zero fallback.
- **ECDSA recovery flow:** Because `repayBNBPQ` authorizes collateral release by the user's `ML-DSA-65` signature over `recipient` rather than `msg.sender == borrower`, a holder whose ECDSA key was compromised can submit `repayBNBPQ` from a brand-new ECDSA wallet or relayer to sweep locked tokens directly to a fresh `recipient`.

### 3. Key Custody & Compromise Handling

`mlPubKeyHash` and `slhPubKeyHash` are `immutable` in `DualPQHookeVerifier` with no on-chain key-rotation hook.

- **Protocol keys:** Keep the `SLH-DSA-128s` secret key offline on an air-gapped machine (`0600` permissions, split encrypted backups). Keep the governance `ML-DSA-65` secret key offline as well unless optional `pulseNeuralBurnPQ` signing is used; permissionless `pulseNeuralBurn` requires no PQ keys. Run `scripts/keeper.mjs` with a separate low-balance EOA distinct from `bootstrapper`.
- **Protocol compromise handling:**
  - `ML-DSA-65` only: disable `--pq` keeper signing and run permissionless `pulseNeuralBurn`. Governance upgrades still require the offline `SLH-DSA-128s` key.
  - Both governance PQ keys: the attacker still cannot withdraw BNB, pause execution, unlock user collateral, or break solvency or floor monotonicity; weight upgrades remain bounded by `[-8192, 8192]`, the 5-rule benchmark, and fixed policy clamps. Any new token deployment should generate fresh offline PQ keys and deploy a new five-contract stack.
  - Research Treasury key: `researchTreasury` controls solely `claimResearchFund(to)` and `setResearchTreasury(newTreasury)` over the isolated `20%` `researchFundReserveWei` bucket. It cannot alter `RESEARCH_FUND_BPS = 2000`, pause execution, modify RL policy or PQ keys, or touch any BNB or token collateral in the `80%` autonomous chambers or `SynapseFloorCreditBank`.
  - Keeper EOA: stop `scripts/keeper.mjs`, sweep its small BNB gas float, and restart with a new `0600` EOA.
- **User PQ key custody:** Holders who create a Mode A zero-debt PQ Vault Lock (`borrowLtvBps == 0`, zero minimum threshold) must back up their personal `ML-DSA-65` secret key securely offline. Because Mode A locks have no expiry (`maturity = type(uint64).max`), cannot default, and have no admin unlock path, losing the personal `ML-DSA-65` secret key permanently locks those tokens. For Mode C debt-bearing PQ locks (`>= 0.001 BNB` principal), losing the personal `ML-DSA-65` key prevents repayment prior to maturity, after which permissionless `defaultAndBurn` burns the collateral and preserves bank solvency.

## Scope & Non-Guarantees

### In Scope

- `contracts/NeuroQuantumFlapVaultV3.sol`
- `contracts/SynapseFloorCreditBank.sol`
- `contracts/YulActorCriticBrain.sol`
- `contracts/DualPQHookeVerifier.sol`
- `contracts/lib/SynapseSchemaLib.sol`
- `contracts/lib/SynapseMathLib.sol`
- `contracts/lib/BscPqcAndCas20Lib.sol`

### Out of Scope

- Test mocks and harnesses under `contracts/test/`
- External BSC infrastructure (`Flap Portal`, `PancakeSwap V2`, `PancakeSwap V3`, `MlDsa65OptV4`, `GlauxSlhVerifier`, node client bugs)
- Secondary-market token price volatility above `provableFloorPrice()`
- Gas fee variation within `clamp(2 * basefee + 0.05 gwei, 0.12 gwei, 20 gwei)`
- Loss of a holder's personal `ML-DSA-65` secret key for a Mode A or Mode C PQ Vault Lock
- Simultaneous cryptanalytic breaks of both NIST FIPS-204 and NIST FIPS-205, or `keccak256` collisions

### Non-Guarantees

There is no emergency pause or admin rescue path; deployments are irreversible once `bindVault`, `bindVaultAndToken`, and `bindToken` execute. Operational recovery during sharp market moves relies on permissionless `pokeOracle()`, `recycleStaleAuction()`, `syncTax()`, and `defaultAndBurn()`.

Non-decreasing `provableFloorPrice()` applies solely to the internal accounting ratio `(floorReserveBNB + totalActiveDebtBNB) / effectiveCirculating()`, not to secondary-market DEX price support above that ratio.

## Reporting Vulnerabilities

### Severity Tiers

| Severity | Impact |
| :--- | :--- |
| **Critical** | Breaking dual-balance-sheet solvency (`address(vault).balance < vault.totalAccountedWei()` or `address(creditBank).balance < creditBank.floorReserveBNB()` or inability to honor valid `borrowBNB`/`repayBNB`/`repayBNBPQ`); any valid transition decreasing `provableFloorPrice()`; theft, unauthorized cross-bucket leakage, or permanent lock of `researchFundReserveWei`, `80%` chamber BNB, or borrower collateral; bypassing `flashFillBurnAuction` burn-delta or balance invariants (including cross-contract credit stealing via `defaultAndBurn`) or `fillBurnAuction` `tokensBurnedDead >= req`; bypassing `repayBNBPQ` `ML-DSA-65` verification on Mode A/C locks; forging `consumeDualPQHashChain`; bypassing post-Hooke `0x0000000000000000000000000000000000000071` or `0x0000000000000000000000000000000000000072` invalid-signature rejection. |
| **High** | Single-block or sub-6-block manipulation bypassing `MIN_EVOLVE_BLOCKS`, fast-path EMA clamping, two-stage cross-block EMA guards (`MIN_CONFIRM_BLOCKS = 6`, `MAX_OBS_AGE_BLOCKS = 32`, `MAX_STAGE2_STEPS = 4`, post-Stage-2 obs clear, pre-tx `prevEma`), or pushing Actor weights outside `±256` of anchor; permanent DoS of `pulseNeuralBurn`, `fillBurnAuction`, `flashFillBurnAuction`, `borrowBNB`, `repayBNB`, `repayBNBPQ`, or `defaultAndBurn`; pre-graduation V2/V3 DEX routing hijack, bypassing V3 factory `getPool` / `liquidity()` / `[MIN_SQRT_RATIO, MAX_SQRT_RATIO]` checks, or `priceFromSqrtPriceX96` overflow; bypassing the 5-rule on-chain benchmark with defective weights. |
| **Medium** | Net-profitable gas-price griefing against `gasTankWei` via `pulseNeuralBurn`, `pokeOracle`, or `recycleStaleAuction`; non-monotonicity in `SynapseMathLib.expNegWad` for any `x1 < x2`; recoverable accounting drift without loss of funds; BEP-702 `CAS20` call failure. |
| **Low** | Gas inefficiencies, event or `_replayRing` telemetry metadata issues, `SynapseUISchema` formatting, or build/verification script bugs. |

### Submission Guidelines

1. Do not test exploits against mainnet deployments or live user funds.
2. Include a minimal reproduction script running against a local BSC Mainnet Anvil fork (following `scripts/test-bsc-fork.mjs`), citing the affected contract, function, and `deterministicManifestSha256` (`0xe3ad21285de12119217895f76abe67730859985715c6e27dd881cb783263de98`) from `artifacts/reproducibility-manifest.json`.
3. Never attach real private keys, API keys, or credentials to a vulnerability report.
