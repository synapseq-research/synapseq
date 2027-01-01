# SynapseQ V3 (`NeuroQuantumFlapVaultV3`)

**Version 2.1 (Modular V3 Architecture with Immutable 20% Protocol Research Fund, Live & Dual-Verified on BSC Mainnet `chainId = 56`)**

Non-pausable, zero-owner autonomous treasury and monetary control protocol for BNB Smart Chain (`chainId = 56`) Flap Tax V6 (`VaultBaseV3`) tokens, combining a compile-time hard-capped **`20.00%` Protocol Research Fund** (`RESEARCH_FUND_BPS = 2000`, dedicated to post-quantum cryptography research, formal verification, and protocol infrastructure maintenance) with a physically isolated **`80.00%` (`protocolNet`)** autonomous treasury and zero-owner floor credit bank (`SynapseFloorCreditBank`, `owner = 0x0000000000000000000000000000000000000000`).

SynapseQ V3 decomposes vault execution and reserve custody across five immutable contracts: `NeuroQuantumFlapVaultV3` (segregated Protocol Research Fund accounting plus `protocolNet` routing across Chambers 1, 2, and 4), companion `SynapseFloorCreditBank` (Chamber 3 segregated native BNB floor reserve, zero-liquidation loans whose `0.5%` origination fees are `100%` exempt from the Research Fund allocation, and user-level `ML-DSA-65` Post-Quantum Vault Locks), `YulActorCriticBrain` (15-slot packed `int16` Yul Actor-Critic controller with 5-regime telemetry and an 8-epoch packed replay ring), `DualPQHookeVerifier` (NIST FIPS-204 `ML-DSA-65` and FIPS-205 `SLH-DSA-SHA2-128s` verification with automatic BSC BEP-736 precompile cutover and stateless external user checks), and `SynapseUISchema` (stateless UI schema, venue pricing lens, oracle math, `80.00%`-aligned pulse preview, and keeper telemetry companion).

Docs: [WHITEPAPER.md](./WHITEPAPER.md) | [SECURITY.md](./SECURITY.md)

## Architecture

```text
Flap Tax V6 Gross BNB Stream Δ (NeuroQuantumFlapVaultV3.receive -> _syncTaxWithReservedOutflow)
   |  [Stateless view, EMA, 80% preview & V2/V3 pricing lens: SynapseUISchema via STATICCALL]
   |
   +--> Fixed 20.00% Gross (RESEARCH_FUND_BPS = 2000) : Protocol Research Fund (researchFundReserveWei)
   |                                                    (Isolated reserve for post-quantum cryptography research,
   |                                                     formal verification, and protocol infrastructure maintenance;
   |                                                     settleResearchFund() / claimResearchFund(to) / setResearchTreasury())
   |
   +--> Isolated 80.00% protocolNet -> 4-Chamber Router (scheduled by YulActorCriticBrain: 5 Regimes + 8-Epoch Replay Ring)
         |
         +--> Chamber 1 (40% of burnShare; 16%–24% gross; default 20.80%) : CGDA Burn Auction + Zero-Capital Flash Burn
         |                                                                  (fillBurnAuction, flashFillBurnAuction, recycleStaleAuction @ 400 blks)
         +--> Chamber 2 (60% of burnShare; 24%–36% gross; default 31.20%) : Recursive Buy-and-Burn (1 to 4 rounds; Flap Curve, PancakeSwap V2,
         |                                                                  PancakeSwap V3 exactInputSingle + sqrtPriceX96; 2-stage EMA + pokeOracle)
         +--> Chamber 3 (20%–45% net unfilled / 25%–50% net full tank;    : SynapseFloorCreditBank (Segregated Contract Balance Sheet, owner = 0x0)
         |               16%–36% gross unfilled / 20%–40% gross full)       (Mode A 0-debt PQ Lock, Modes B/C >=0.001 BNB <=95% LTV, 0.5% fee exempt,
         |                                                                   repayBNBPQ, defaultAndBurn)
         +--> Chamber 4 (5% of net = 4.00% gross; cap 0.05 BNB -> 0%)     : Caller Gas Tank (basefee-anchored cap; overflow -> Chamber 3)
```

Exact wei-by-wei gross tax conservation holds on every sync:

```text
researchFundAdded + gasAdded + auctionAdded + gatlingAdded + floorAdded == deltaWei
```

| Allocation Destination | Share of `protocolNet` (`80.00%`) | Effective Share of Gross Tax `Δ` | Default (`burnSplitBps = 6500`) |
| :--- | :--- | :--- | :--- |
| **Protocol Research Fund** (`researchFundReserveWei`) | — *(carved first at gross layer)* | Fixed **`20.00%`** (`RESEARCH_FUND_BPS = 2000`, immutable) | **`20.00%`** of `Δ` |
| **Chamber 4 — Self-Funding Gas Tank** (`gasTankWei`) | `5.00%` until `0.05 BNB` cap (`0.00%` full) | **`4.00%`** unfilled; **`0.00%`** once full (`100%` overflows to Chamber 3) | **`4.00%`** unfilled / **`0.00%`** full |
| **Chambers 1 & 2 — Yul Actor-Critic Neural Burn Engine** | `50.00%–75.00%` (`burnSplitBps ∈ [5000, 7500]`) | **`40.00%–60.00%`** of `Δ` | **`52.00%`** (`20.80%` Ch. 1 CGDA + `31.20%` Ch. 2 Gatling) |
| **Chamber 3 — Zero-Liquidation Monotonic Floor Credit Bank** (`floorReserveBNB`) | `20.00%–45.00%` unfilled; `25.00%–50.00%` full | **`16.00%–36.00%`** unfilled; **`20.00%–40.00%`** full (`0.05 BNB` tank) | **`24.00%`** unfilled / **`28.00%`** full |

### Core Mechanics

None of the five contracts inherit `Ownable`, `Pausable`, or a proxy pattern (`SynapseFloorCreditBank.owner = 0x0000000000000000000000000000000000000000`). The `bootstrapper` address calls `YulActorCriticBrain.bindVault()`, `SynapseFloorCreditBank.bindVaultAndToken()`, and `NeuroQuantumFlapVaultV3.bindToken()` once each; after binding, `bootstrapper` retains zero permissions. The sole designated beneficiary role is `researchTreasury`, strictly confined to claiming or rotating the compile-time hard-capped `20.00%` (`RESEARCH_FUND_BPS = 2000`) segregated Protocol Research Fund reserve (`researchFundReserveWei`), with zero access to the remaining `80.00%` (`protocolNet`) protocol chambers or `SynapseFloorCreditBank`.

**Modular Isolation, Protocol Research Fund, and Tax Routing:** Extracting Chamber 3 into `SynapseFloorCreditBank` and stateless read/pricing/oracle math into `SynapseUISchema` keeps `NeuroQuantumFlapVaultV3` well below EIP-170's `24,576`-byte limit (`22,137 B` runtime, `2,439 B` headroom) while physically isolating `floorReserveBNB` on `SynapseFloorCreditBank`'s own balance sheet. Each tax sync (`_syncTaxWithReservedOutflow`) subtracts pending CEI outflows before accounting forced BNB inflows, allocating fixed `20.00%` (`RESEARCH_FUND_BPS = 2000`) into `researchFundReserveWei` (tracked by `totalResearchFundAccruedWei` / `totalResearchFundSettledWei` and settled via permissionless `settleResearchFund()` or treasury-gated `claimResearchFund(address payable to)` under `nonReentrant` CEI, with `nonReentrant` `setResearchTreasury(address newTreasury)` rotating the beneficiary and emitting `ResearchFundSettled` / `ResearchTreasuryUpdated`). The remaining `80.00%` (`protocolNet`) routes `5.00%` (`4.00%` gross) to `gasTankWei` (capped at `0.05 BNB`, `0%` draw and `100%` overflow to `creditBank.depositFloorReserve()` once full), `burnSplitBps` (`5000..7500` of `protocolNet`, `40.00%–60.00%` gross) split 40/60 between `auctionFreeWei` and `gatlingReserveWei`, and the remaining `20.00%–45.00%` of `protocolNet` (`16.00%–36.00%` gross unfilled; `20.00%–40.00%` gross full tank) directly to `creditBank.depositFloorReserve()`. `SynapseFloorCreditBank`'s `0.5%` loan origination fees are `100%` exempt from the `20.00%` Research Fund allocation, and no vault buyback, auction fill, or gas reimbursement can touch `researchFundReserveWei`.

**Two-Stage Cross-Block Geometric EMA and Stage-2 `pokeOracle()`:** `_updatePriceOracle` gates updates to once per block with a conservative `±20%` spot clamp (`±5%` EMA step). When spot deviates by at least `10%`, Stage 1 stamps `(emaObsSpotWei, emaObsBlock)` without jumping on single-block spikes. After `MIN_CONFIRM_BLOCKS = 6` blocks and before expiry at `MAX_OBS_AGE_BLOCKS = 32` blocks, Stage 2 anchors to `min(spot, emaObsSpotWei)` on upswings (`max(spot, emaObsSpotWei)` on downswings), executes up to `MAX_STAGE2_STEPS = 4` geometric `5%` compounding steps (up to `1.2155x` up or `0.8145x` down per confirmation), and clears `(emaObsSpotWei, emaObsBlock)` to zero. `pulseNeuralBurn`, `openBurnAuction`, and `recycleStaleAuction` all reference pre-tx `prevEma` before advancing the oracle. Permissionless `pokeOracle()` reimburses `100%` of bounded gas from Chamber 4 (`gasTankWei`, capped at `0.0005 BNB`) strictly when a Stage 2 confirmation fires with `>= 15%` deviation and after a `20`-block paid cooldown.

**Zero-Capital Flash Burn Auction and 400-Block Stale Recycle:** Chamber 1 runs a wei-monotone Padé `[4/4]` `expNegWad` Dutch burn auction (`fillBurnAuction`, enforcing `tokensBurnedDead >= req`) and adds zero-capital `flashFillBurnAuction(receiver, data)`, advancing `activeAuction.bnbPayout` directly to `IFlashBurnReceiver.onFlashBurnAuction` while enforcing `(effDrop - defaultedDelta) >= requiredTokens` (blocking cross-contract credit-stealing via `creditBank.defaultAndBurn`) and `address(vault).balance >= vaultBalBefore - bnbPayout`. Any auction open for `STALE_AUCTION_BLOCKS = 400` blocks can be reset permissionlessly via `recycleStaleAuction()`, reimbursing `115%` of bounded gas up to `0.001 BNB` strictly from Chamber 4 (`gasTankWei`).

**User-Level Post-Quantum Asset Custody (`PQ Vault Lock` and `repayBNBPQ`):** Any token holder can pass a personal `ML-DSA-65` public key hash (`pqUnlockPubKeyHash`) into `SynapseFloorCreditBank.borrowBNB(collateralAmount, durationSeconds, borrowLtvBps, pqUnlockPubKeyHash)`. Setting `borrowLtvBps == 0` opens a Mode A zero-debt PQ Vault Lock (`0` fee, zero minimum threshold, `maturity = type(uint64).max`, permanently exempt from `defaultAndBurn`), protecting tokens against ECDSA private-key theft and Shor's algorithm; unlocking requires `repayBNBPQ` verified by `DualPQHookeVerifier.verifyExternalMLDSA` (which never touches governance nonces and allows any clean recovery wallet or relayer to submit). Setting `borrowLtvBps` in `1..effectiveLtvBps()` opens a standard (Mode B) or PQ-locked (Mode C) zero-liquidation loan with a `0.001 BNB` minimum principal (`>= 0.005 BNB` triggers `try/catch`-isolated companion brain signals); expired debt positions remain permissionlessly settleable via `defaultAndBurn` (`try/catch`-isolated companion hook), preserving bank solvency and monotonic `provableFloorPrice()`.

**On-Chain AI Telemetry, 8-Epoch Replay Ring, and Dual PancakeSwap V2/V3 Routing:** `YulActorCriticBrain` packs 229 Q12 `int16` parameters in slots `0..14`, recurrent/EMA state in slots `15..16`, Dual-PQ anchor slots in `17..22`, metadata in slot `23`, and an 8-epoch single-slot packed circular replay ring in slots `24..31` (storing full `uint48 epoch`). Explorers read live state directly via `currentRegimeTelemetry()` (`BALANCED`, `BULL_OVERDRIVE`, `ANTI_DUMP_SURGE`, `MEV_LOCKDOWN`, `DRY_CONSERVE`) and `getReplayHistory()`. Deep weight upgrades (`evolveDeepWeightsPQ`) require dual `ML-DSA-65` and `SLH-DSA-SHA2-128s` signatures over an action-bound rolling hash chain plus passing `[-8192, 8192]` bounds and the 5-rule on-chain benchmark. Chamber 2 detects Flap Portal graduation (`status == 4`) and latches either PancakeSwap V2 or factory-verified PancakeSwap V3 (`v3Factory.getPool(tok, wbnb, fee) == pool`, `liquidity() > 0` during discovery, `[MIN_SQRT_RATIO, MAX_SQRT_RATIO]` guard, overflow-free `SynapseMathLib.priceFromSqrtPriceX96`, SmartRouter `exactInputSingle`, and post-swap zero-approval plus residual WBNB `withdraw` refund).

**Gas Tank and BEP-702 `CAS20` Support:** Chamber 4 caps gas pricing at `clamp(2 * basefee + 0.05 gwei, 0.12 gwei, 20 gwei)`, with per-call ceilings of `0.006 BNB` (`pulseNeuralBurn`, `MIN_ROUND_SPEND_WEI = 0.003 BNB`), `0.001 BNB` (`recycleStaleAuction`), and `0.0005 BNB` (`pokeOracle` Stage 2 confirmation, `100%` actual bounded gas). Token calls run through `BscPqcAndCas20Lib` with fixed 32-byte Yul buffers and zero `extcodesize > 0` assumptions for standard ERC-20, fee-on-transfer, and BEP-702 `CAS20` tokens.

## Contracts & Compiler Settings

Production artifacts compile with locked settings for deterministic BscScan V2 and Sourcify v2 verification (`deterministicManifestSha256 = 0xe3ad21285de12119217895f76abe67730859985715c6e27dd881cb783263de98`, live 5-contract BSC Mainnet deployment: `16,058,341 gas` / `0.001927 BNB` at `0.12 gwei`; dry-run estimate: `16,206,315 gas`):

- `solc`: `0.8.30` (`v0.8.30+commit.73712a01`)
- `optimizer`: `{ enabled: true, runs: 200 }`
- `viaIR`: `false`
- `evmVersion`: `cancun`

| Contract / Library | Source | Runtime Size | EIP-170 (`24,576 B`) | Role |
| :--- | :--- | ---: | ---: | :--- |
| `DualPQHookeVerifier` | `contracts/DualPQHookeVerifier.sol` | `5,928 B` | `24.12%` | `ML-DSA-65` + `SLH-DSA-128s` verifier, hash-chain ratchet, external user verifier, BEP-736 router |
| `YulActorCriticBrain` | `contracts/YulActorCriticBrain.sol` | `12,728 B` | `51.79%` | 15-slot packed `int16` Yul Actor-Critic, 5-regime classifier, 8-epoch replay ring (`uint48 epoch`), 5-rule gate |
| `SynapseFloorCreditBank` | `contracts/SynapseFloorCreditBank.sol` | `11,714 B` | `47.66%` | Chamber 3 segregated floor reserve (`owner = 0x0`), zero-liquidation dynamic-LTV loans (`>= 0.001 BNB`, `0.5%` fee Research-Fund exempt), user `ML-DSA-65` PQ Vault Locks |
| `NeuroQuantumFlapVaultV3` | `contracts/NeuroQuantumFlapVaultV3.sol` | `22,137 B` | `90.08%` | `VaultBaseV3` coordinator: immutable `20.00%` Protocol Research Fund (`RESEARCH_FUND_BPS = 2000`) + isolated `80.00%` `protocolNet` Chambers 1/2/4, flash CGDA, 2-stage EMA, Flap/V2/V3 buyback router |
| `SynapseUISchema` | `contracts/lib/SynapseSchemaLib.sol` | `16,639 B` | `67.70%` | Stateless Flap V3 UI schema, CGDA/oracle/tensor math, factory-verified V2/V3 venue lens, `80.00%`-aligned preview and telemetry companion |
| `SynapseMathLib` | `contracts/lib/SynapseMathLib.sol` | Internal library | n/a | Padé `[4/4]` `expNegWad`, basefee gas cap, Q12 helpers, overflow-free V3 `priceFromSqrtPriceX96` |
| `BscPqcAndCas20Lib` | `contracts/lib/BscPqcAndCas20Lib.sol` | Internal library | n/a | Fixed-buffer Yul ERC-20 & BEP-702 `CAS20` calls |

## Verification Summary (Live BSC Mainnet V3.1 Build)

- **BSC Mainnet Fork Integration (`artifacts/bsc-fork-benchmark-report.json`, Block `#142,740,990`):** `13/13` suites PASS, `20/20` security invariant checks PASS, 60-round 10-action fuzzing (`0` violations, floor `+15.23%`, `brainEpoch = 34`, `132,334,515.97` tokens burned), zero-capital flash burn `+0.0036001536 BNB` profit, 10-pulse permissionless keeper `+0.0049626222 BNB` net profit, `settleResearchFund()` (`150,597 gas`), `claimResearchFund()` (`144,038 gas`), and Test 13 exact 0-wei conservation, full Gas Tank overflow, CreditBank fee exemption, bidirectional isolation, and 5-mode `Reentrancy()` (`0xab143c06`) defense across `settleResearchFund()`, `claimResearchFund()`, and `setResearchTreasury()`.
- **Property-Based 256-Bit Arithmetic Testing (`docs/formal-verification-metrics.json`):** `10/10` suites PASS across `658,426` exact 256-bit `BigInt` assertions (`0` violations across Padé `[4/4]`, `sdiv` bias, credit-bank conservation, friction-adjusted arbitrage, dynamic gas caps, flash-loan shields, 6-to-32-block two-stage EMA, 2,000-round flash CGDA, `416/416` out-of-bounds V3 `sqrtPriceX96` rejections, `2,000/2,000` dust-debt rejections, `6,478` zero-debt PQ Vault Locks, and Suite 10's `223,816` Protocol Research Fund wei-conservation, `0.05 BNB` overflow, isolation, origination-fee exemption, and monotonic floor checks).

## BSC Mainnet V3 Deployment Registry (`chainId = 56`)

All five immutable SynapseQ V3.1 contracts (`RESEARCH_FUND_BPS = 2000`, `deterministicManifestSha256 = 0xe3ad21285de12119217895f76abe67730859985715c6e27dd881cb783263de98`) are live on BNB Smart Chain Mainnet (Blocks `#142,741,437`–`#142,741,479`, `2027-01-01T11:13:12Z`) and **5/5 dual-verified** on **BscScan V2** and **Sourcify v2 (`exact_match`)**. `YulActorCriticBrain.bindVault()` is permanently bound (`0x1ed8ed75614ccb3b6051b886b4b204b922e7026b171849142429712c1fdc43b2`), `researchTreasury` is initialized to `0xA09F4bB2a7aA213af519EeFc5579751a08811aBB`, and one-time Flap token binding awaits launch (`tokenBound = false`, `creditBank.bound = false`). No deprecated V2 vault or token addresses are included.

| Contract | BSC Mainnet Address (Full 42-Char EIP-55) | Open-Source Verification | Deploy Block / Verified Digest |
| :--- | :--- | :--- | :--- |
| `NeuroQuantumFlapVaultV3` | `0xC57d4f8D67Dd47C886aB163738FEA9E76a020666` | [BscScan V2](https://bscscan.com/address/0xC57d4f8D67Dd47C886aB163738FEA9E76a020666#code) · [Sourcify `exact_match`](https://repo.sourcify.dev/contracts/full_match/56/0xC57d4f8D67Dd47C886aB163738FEA9E76a020666/) | Block `#142,741,469` · Runtime SHA-256: `0x43045f786ea17993f4389b29bd10be30ecaac7a6acb56b8acc6604a90bf5ef2b` |
| `SynapseFloorCreditBank` | `0xDc9a861Da46a851aa8C1bE059690355D9Da917b1` | [BscScan V2](https://bscscan.com/address/0xDc9a861Da46a851aa8C1bE059690355D9Da917b1#code) · [Sourcify `exact_match`](https://repo.sourcify.dev/contracts/full_match/56/0xDc9a861Da46a851aa8C1bE059690355D9Da917b1/) | Block `#142,741,458` · Runtime SHA-256: `0x79ff9a0ed7b00de50eee87053d2fe8ad9fb7e3405ebc5eb6146b1bd03930aa46` |
| `YulActorCriticBrain` | `0x9a5eF4C9DC0c754A91E84cfcF8E71c0980F50124` | [BscScan V2](https://bscscan.com/address/0x9a5eF4C9DC0c754A91E84cfcF8E71c0980F50124#code) · [Sourcify `exact_match`](https://repo.sourcify.dev/contracts/full_match/56/0x9a5eF4C9DC0c754A91E84cfcF8E71c0980F50124/) | Block `#142,741,447` · Runtime SHA-256: `0x6e09846e36f6896a3d3d649d1be296a35c85542f01b957bba2ebf624017dd493` |
| `DualPQHookeVerifier` | `0x7C3A04439bd33b0C09Fc32e3D9a949Cd095772Cc` | [BscScan V2](https://bscscan.com/address/0x7C3A04439bd33b0C09Fc32e3D9a949Cd095772Cc#code) · [Sourcify `exact_match`](https://repo.sourcify.dev/contracts/full_match/56/0x7C3A04439bd33b0C09Fc32e3D9a949Cd095772Cc/) | Block `#142,741,437` · Runtime SHA-256: `0xd3d1a924b6778d6b85ed1c4f84d2cd96829b12cfda01e4ff3598a63cffd27bce` |
| `SynapseUISchema` | `0xb44EFefba8f6E5001C066922c4d944e8998Bc11b` | [BscScan V2](https://bscscan.com/address/0xb44EFefba8f6E5001C066922c4d944e8998Bc11b#code) · [Sourcify `exact_match`](https://repo.sourcify.dev/contracts/full_match/56/0xb44EFefba8f6E5001C066922c4d944e8998Bc11b/) | Block `#142,741,469` · Live `EXTCODEHASH`: `0xf5e1888fb083d6adf6974593a403b419f56e2e01dde58f967509913bb0b3db66` |

## BSC Mainnet Dependencies (`chainId = 56`)

The live V3 contracts reference the following canonical BSC Mainnet infrastructure addresses (full 42-character EIP-55):

| Dependency | Full 42-Char EIP-55 Address |
| :--- | :--- |
| Flap Portal (`IPortal`) | `0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0` |
| Flap Guardian (`VaultBase`) | `0x9e27098dcD8844bcc6287a557E0b4D09C86B8a4b` |
| PancakeSwap V2 Router | `0x10ED43C718714eb63d5aA57B78B54704E256024E` |
| PancakeSwap V2 Factory | `0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73` |
| PancakeSwap V3 SmartRouter | `0x13f4EA83D0bd40E75C8222255bc855a974568Dd4` |
| PancakeSwap V3 Factory | `0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865` |
| Wrapped BNB (`WBNB`) | `0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c` |
| BEP-702 `CAS20` Factory | `0xCA5f000000000000000000000000000000000000` |
| `MlDsa65OptV4` (Pre-Hooke FIPS-204) | `0xaf966D966D97883a8Bb52f57a8933AC36FB77126` |
| `GlauxSlhVerifier` (Pre-Hooke FIPS-205) | `0xaA9B58FF401A68C546c6367549f37A8E91D45011` |
| BEP-736 Native `ML-DSA-65` Precompile | `0x0000000000000000000000000000000000000071` |
| BEP-736 Native `SLH-DSA-128s` Precompile | `0x0000000000000000000000000000000000000072` |
| Burn Address (`DEAD`) | `0x000000000000000000000000000000000000dEaD` |
| Zero Address | `0x0000000000000000000000000000000000000000` |

## Local Build & Test

Requires Node.js `>= 20` and Foundry `anvil` (for BSC Mainnet fork tests).

```bash
npm install

# 1. Generate deterministic Gen-1 / Gen-2 packed INT16 weights
npm run train

# 2. Compile V3 contracts (solc 0.8.30, viaIR: false, runs: 200, cancun)
#    Checks EIP-170 size limits and YulActorCriticBrain storageLayout slots
npm run compile

# 3. Emit BscScan V2 / Sourcify v2 Standard-JSON-Input files and SHA-256 manifest
#    Outputs: artifacts/verify/*.standard-json.json, artifacts/reproducibility-manifest.json
npm run manifest

# 4. Run BSC Mainnet Anvil fork integration tests (zero mainnet spend)
npm run test:fork

# 5. Run property-based 256-bit arithmetic test suite
npm run test:math

# 6. Run read-only deployment dry-run (default mode, broadcasts no transactions)
npm run deploy:dry

# 7. Validate BscScan V2 + Sourcify v2 verification payloads offline
node scripts/verify-all.mjs --dry-run

# 8. Run a single read-only keeper cycle
npm run keeper:dry

# 9. Render WHITEPAPER.md to single-file HTML (KaTeX + Mermaid + A4 print stylesheet)
#    Output: docs/WHITEPAPER_PREVIEW.html
node scripts/render-whitepaper-html.mjs
```

## Mainnet Deployment & Explorer Verification

`scripts/deploy-vault.mjs` defaults to `--dry-run`. Broadcasting to BSC Mainnet requires passing both `--live` and `--confirm-mainnet`, plus a `0600`-permission key file (or `BSC_PRIVATE_KEY` in the environment):

```bash
node scripts/deploy-vault.mjs \
  --live --confirm-mainnet \
  --key-file <deployer-key-file> \
  --research-treasury <research-treasury-address> \
  --token <token-address>

# Dual verification on Sourcify v2 (keyless) and BscScan V2 (Etherscan V2 API)
BSCSCAN_API_KEY=<api-key> npm run verify
# Or with a 0600 API key file:
node scripts/verify-all.mjs --bscscan-key-file <bscscan-key-file>
```

## Repository Layout

```text
.
├── contracts/
│   ├── DualPQHookeVerifier.sol
│   ├── YulActorCriticBrain.sol
│   ├── SynapseFloorCreditBank.sol
│   ├── NeuroQuantumFlapVaultV3.sol
│   ├── lib/
│   │   ├── SynapseMathLib.sol
│   │   ├── BscPqcAndCas20Lib.sol
│   │   └── SynapseSchemaLib.sol
│   ├── flap/
│   └── test/
├── scripts/
│   ├── train-initial-weights.mjs
│   ├── compile.mjs
│   ├── generate-standard-json-input.mjs
│   ├── test-bsc-fork.mjs
│   ├── verify-math-invariants.mjs
│   ├── deploy-vault.mjs
│   ├── verify-all.mjs
│   ├── keeper.mjs
│   ├── render-whitepaper-html.mjs
│   └── lib/
├── artifacts/
│   ├── verify/*.standard-json.json
│   ├── reproducibility-manifest.json
│   └── *.json
├── docs/
│   ├── WHITEPAPER.md
│   └── WHITEPAPER_PREVIEW.html
├── WHITEPAPER.md
├── SECURITY.md
└── .gitignore
```

## Security Notes

- Keep private keys and runtime state out of Git. `.gitignore` excludes `runtime/`, `.env`, `.env.*`, `*.key`, `*.pem`, and `*.secret`.
- Keep the governance `SLH-DSA-128s` signing key offline, and run `scripts/keeper.mjs` with a separate low-balance EOA distinct from `bootstrapper` and `researchTreasury`. See [SECURITY.md](./SECURITY.md) for custody and threat details.
- `researchTreasury` can only withdraw or rotate the compile-time hard-capped `20.00%` (`RESEARCH_FUND_BPS = 2000`) Protocol Research Fund reserve (`researchFundReserveWei`); it has zero access to the isolated `80.00%` (`protocolNet`) protocol chambers or to `SynapseFloorCreditBank` (`floorReserveBNB`, locked collateral, and `0.5%` origination fees).
- Users who lock tokens in Mode A (`borrowLtvBps == 0` PQ Vault Lock on `SynapseFloorCreditBank`) bear full custody responsibility for their personal `ML-DSA-65` secret key; there is no admin recovery or default path for zero-debt PQ locks.
- Deployments are immutable once bound; there is no pause or protocol-reserve rescue function. Floor monotonicity applies to the accounting ratio `(floorReserveBNB + totalActiveDebtBNB) / effectiveCirculating()`, not to secondary-market token spot price.

## License

MIT
