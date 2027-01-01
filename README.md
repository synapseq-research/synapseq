# SynapseQ V3 (`NeuroQuantumFlapVaultV3`)

**Version 2.0 (Modular V3 Architecture, Live on BSC Mainnet)**

Ownerless, non-pausable treasury and monetary control protocol for BNB Smart Chain (`chainId = 56`) Flap Tax V6 (`VaultBaseV3`) tokens.

SynapseQ V3 decomposes vault execution and reserve custody across five immutable contracts: `NeuroQuantumFlapVaultV3` (Chambers 1, 2, and 4 plus tax routing), companion `SynapseFloorCreditBank` (Chamber 3 segregated native BNB floor reserve, zero-liquidation loans, and user-level `ML-DSA-65` Post-Quantum Vault Locks), `YulActorCriticBrain` (15-slot packed `int16` Yul Actor-Critic controller with 5-regime telemetry and an 8-epoch packed replay ring), `DualPQHookeVerifier` (NIST FIPS-204 `ML-DSA-65` and FIPS-205 `SLH-DSA-SHA2-128s` verification with automatic BSC BEP-736 precompile cutover and stateless external user checks), and `SynapseUISchema` (stateless UI schema, venue pricing lens, oracle math, and keeper telemetry companion).

Docs: [WHITEPAPER.md](./WHITEPAPER.md) | [SECURITY.md](./SECURITY.md)

## Architecture

```text
Flap Tax V6 BNB Stream (NeuroQuantumFlapVaultV3.receive -> _syncTaxWithReservedOutflow)
   |  [Stateless view, EMA & V2/V3 pricing lens: SynapseUISchema via STATICCALL]
   v
4-Chamber Tax Router (scheduled by YulActorCriticBrain: 5 Regimes + 8-Epoch Replay Ring)
   |
   +--> Chamber 1 (40% of burnSplit)   : CGDA Burn Auction + Zero-Capital Flash Burn
   |                                     (fillBurnAuction, flashFillBurnAuction, recycleStaleAuction @ 400 blks)
   +--> Chamber 2 (60% of burnSplit)   : Recursive Buy-and-Burn (1 to 4 rounds; Flap Curve, PancakeSwap V2,
   |                                     PancakeSwap V3 exactInputSingle + sqrtPriceX96; 2-stage EMA + pokeOracle)
   +--> Chamber 3 (20%-45% + gas ovfl) : SynapseFloorCreditBank (Segregated Contract Balance Sheet)
   |                                     (Mode A 0-debt PQ Lock, Modes B/C >=0.001 BNB <=95% LTV, repayBNBPQ, defaultAndBurn)
   +--> Chamber 4 (5%, cap 0.05 BNB)   : Caller Gas Tank (basefee-anchored cap for pulses, recycles, and Stage-2 pokes)
```

### Core Mechanics

None of the five contracts inherit `Ownable`, `Pausable`, or a proxy pattern (`owner = 0x0000000000000000000000000000000000000000`). The `bootstrapper` address calls `YulActorCriticBrain.bindVault()`, `SynapseFloorCreditBank.bindVaultAndToken()`, and `NeuroQuantumFlapVaultV3.bindToken()` once each; after binding, `bootstrapper` retains zero permissions.

**Modular Isolation and Tax Routing:** Extracting Chamber 3 into `SynapseFloorCreditBank` and stateless read/pricing/oracle math into `SynapseUISchema` keeps `NeuroQuantumFlapVaultV3` well below EIP-170's `24,576`-byte limit (`21,228 B` runtime, `3,348 B` headroom) while physically isolating `floorReserveBNB` on `SynapseFloorCreditBank`'s own balance sheet. Each tax sync (`_syncTaxWithReservedOutflow`) subtracts pending CEI outflows before accounting forced BNB inflows, routing 5% to `gasTankWei` (capped at `0.05 BNB`, overflow forwarded to `creditBank.depositFloorReserve()`), `burnSplitBps` (`5000..7500`) split 40/60 between `auctionFreeWei` and `gatlingReserveWei`, and the remaining 20% to 45% directly to `creditBank.depositFloorReserve()`.

**Two-Stage Cross-Block Geometric EMA and Stage-2 `pokeOracle()`:** `_updatePriceOracle` gates updates to once per block with a conservative `±20%` spot clamp (`±5%` EMA step). When spot deviates by at least `10%`, Stage 1 stamps `(emaObsSpotWei, emaObsBlock)` without jumping on single-block spikes. After `MIN_CONFIRM_BLOCKS = 6` blocks and before expiry at `MAX_OBS_AGE_BLOCKS = 32` blocks, Stage 2 anchors to `min(spot, emaObsSpotWei)` on upswings (`max(spot, emaObsSpotWei)` on downswings), executes up to `MAX_STAGE2_STEPS = 4` geometric `5%` compounding steps (up to `1.2155x` up or `0.8145x` down per confirmation), and clears `(emaObsSpotWei, emaObsBlock)` to zero. `pulseNeuralBurn`, `openBurnAuction`, and `recycleStaleAuction` all reference pre-tx `prevEma` before advancing the oracle. Permissionless `pokeOracle()` reimburses `100%` of bounded gas from Chamber 4 (`gasTankWei`, capped at `0.0005 BNB`) strictly when a Stage 2 confirmation fires with `>= 15%` deviation and after a `20`-block paid cooldown.

**Zero-Capital Flash Burn Auction and 400-Block Stale Recycle:** Chamber 1 runs a wei-monotone Padé `[4/4]` `expNegWad` Dutch burn auction (`fillBurnAuction`, enforcing `tokensBurnedDead >= req`) and adds zero-capital `flashFillBurnAuction(receiver, data)`, advancing `activeAuction.bnbPayout` directly to `IFlashBurnReceiver.onFlashBurnAuction` while enforcing `(effDrop - defaultedDelta) >= requiredTokens` (blocking cross-contract credit-stealing via `creditBank.defaultAndBurn`) and `address(vault).balance >= vaultBalBefore - bnbPayout`. Any auction open for `STALE_AUCTION_BLOCKS = 400` blocks can be reset permissionlessly via `recycleStaleAuction()`, reimbursing `115%` of bounded gas up to `0.001 BNB` strictly from Chamber 4 (`gasTankWei`).

**User-Level Post-Quantum Asset Custody (`PQ Vault Lock` and `repayBNBPQ`):** Any token holder can pass a personal `ML-DSA-65` public key hash (`pqUnlockPubKeyHash`) into `SynapseFloorCreditBank.borrowBNB(collateralAmount, durationSeconds, borrowLtvBps, pqUnlockPubKeyHash)`. Setting `borrowLtvBps == 0` opens a Mode A zero-debt PQ Vault Lock (`0` fee, zero minimum threshold, `maturity = type(uint64).max`, permanently exempt from `defaultAndBurn`), protecting tokens against ECDSA private-key theft and Shor's algorithm; unlocking requires `repayBNBPQ` verified by `DualPQHookeVerifier.verifyExternalMLDSA` (which never touches governance nonces and allows any clean recovery wallet or relayer to submit). Setting `borrowLtvBps` in `1..effectiveLtvBps()` opens a standard (Mode B) or PQ-locked (Mode C) zero-liquidation loan with a `0.001 BNB` minimum principal (`>= 0.005 BNB` triggers `try/catch`-isolated companion brain signals); expired debt positions remain permissionlessly settleable via `defaultAndBurn` (`try/catch`-isolated companion hook), preserving bank solvency and monotonic `provableFloorPrice()`.

**On-Chain AI Telemetry, 8-Epoch Replay Ring, and Dual PancakeSwap V2/V3 Routing:** `YulActorCriticBrain` packs 229 Q12 `int16` parameters in slots `0..14`, recurrent/EMA state in slots `15..16`, Dual-PQ anchor slots in `17..22`, metadata in slot `23`, and an 8-epoch single-slot packed circular replay ring in slots `24..31` (storing full `uint48 epoch`). Explorers read live state directly via `currentRegimeTelemetry()` (`BALANCED`, `BULL_OVERDRIVE`, `ANTI_DUMP_SURGE`, `MEV_LOCKDOWN`, `DRY_CONSERVE`) and `getReplayHistory()`. Deep weight upgrades (`evolveDeepWeightsPQ`) require dual `ML-DSA-65` and `SLH-DSA-SHA2-128s` signatures over an action-bound rolling hash chain plus passing `[-8192, 8192]` bounds and the 5-rule on-chain benchmark. Chamber 2 detects Flap Portal graduation (`status == 4`) and latches either PancakeSwap V2 or factory-verified PancakeSwap V3 (`v3Factory.getPool(tok, wbnb, fee) == pool`, `liquidity() > 0` during discovery, `[MIN_SQRT_RATIO, MAX_SQRT_RATIO]` guard, overflow-free `SynapseMathLib.priceFromSqrtPriceX96`, SmartRouter `exactInputSingle`, and post-swap zero-approval plus residual WBNB `withdraw` refund).

**Gas Tank and BEP-702 `CAS20` Support:** Chamber 4 caps gas pricing at `clamp(2 * basefee + 0.05 gwei, 0.12 gwei, 20 gwei)`, with per-call ceilings of `0.006 BNB` (`pulseNeuralBurn`, `MIN_ROUND_SPEND_WEI = 0.003 BNB`), `0.001 BNB` (`recycleStaleAuction`), and `0.0005 BNB` (`pokeOracle` Stage 2 confirmation, `100%` actual bounded gas). Token calls run through `BscPqcAndCas20Lib` with fixed 32-byte Yul buffers and zero `extcodesize > 0` assumptions for standard ERC-20, fee-on-transfer, and BEP-702 `CAS20` tokens.

## Contracts & Compiler Settings

Production artifacts compile with locked settings for deterministic BscScan V2 and Sourcify v2 verification (`deterministicManifestSha256 = 0x40a72f75a31d8c93da3c75c4e399e95cb5eb4c97e8cfed9373c26e0e994f5e0f`, full 5-contract deployment dry-run: `15,889,790 gas`, approximately `0.00079 BNB` at `0.05 gwei` or `0.00191 BNB` at `0.12 gwei`):

- `solc`: `0.8.30` (`v0.8.30+commit.73712a01`)
- `optimizer`: `{ enabled: true, runs: 200 }`
- `viaIR`: `false`
- `evmVersion`: `cancun`

| Contract / Library | Source | Runtime Size | EIP-170 (`24,576 B`) | Role |
| :--- | :--- | ---: | ---: | :--- |
| `DualPQHookeVerifier` | `contracts/DualPQHookeVerifier.sol` | `5,928 B` | `24.12%` | `ML-DSA-65` + `SLH-DSA-128s` verifier, hash-chain ratchet, external user verifier, BEP-736 router |
| `YulActorCriticBrain` | `contracts/YulActorCriticBrain.sol` | `12,728 B` | `51.79%` | 15-slot packed `int16` Yul Actor-Critic, 5-regime classifier, 8-epoch replay ring (`uint48 epoch`), 5-rule gate |
| `SynapseFloorCreditBank` | `contracts/SynapseFloorCreditBank.sol` | `11,714 B` | `47.66%` | Chamber 3 segregated floor reserve, zero-liquidation dynamic-LTV loans (`>= 0.001 BNB`), user `ML-DSA-65` PQ Vault Locks |
| `NeuroQuantumFlapVaultV3` | `contracts/NeuroQuantumFlapVaultV3.sol` | `21,228 B` | `86.38%` | Chambers 1/2/4 `VaultBaseV3` coordinator, flash CGDA, 2-stage EMA, Flap/V2/V3 buyback router |
| `SynapseUISchema` | `contracts/lib/SynapseSchemaLib.sol` | `16,205 B` | `65.94%` | Stateless Flap V3 UI schema, CGDA/oracle/tensor math, factory-verified V2/V3 venue lens, preview and telemetry companion |
| `SynapseMathLib` | `contracts/lib/SynapseMathLib.sol` | Internal library | n/a | Padé `[4/4]` `expNegWad`, basefee gas cap, Q12 helpers, overflow-free V3 `priceFromSqrtPriceX96` |
| `BscPqcAndCas20Lib` | `contracts/lib/BscPqcAndCas20Lib.sol` | Internal library | n/a | Fixed-buffer Yul ERC-20 & BEP-702 `CAS20` calls |

## Verification Summary (Live BSC Mainnet V3 Deployment)

- **BSC Mainnet Fork Integration (`artifacts/bsc-fork-benchmark-report.json`, Block `#142,603,219`):** `12/12` suites PASS, `18/18` security invariant checks PASS, 60-round 9-engine fuzzing (`0` violations, floor `+17.09%`, `brainEpoch = 44`), zero-capital flash burn `+0.004510848 BNB` profit, 10-pulse permissionless keeper `+0.0049508956 BNB` net profit.
- **Property-Based 256-Bit Arithmetic Testing (`docs/formal-verification-metrics.json`):** `9/9` suites PASS across `434,610` exact 256-bit `BigInt` assertions (`0` violations across Padé `[4/4]`, `sdiv` bias, credit-bank conservation, friction-adjusted arbitrage, dynamic gas caps, flash-loan shields, 6-to-32-block two-stage EMA, 2,000-round flash CGDA, `416/416` out-of-bounds V3 `sqrtPriceX96` rejections, `2,000/2,000` dust-debt rejections, and `6,478` zero-debt PQ Vault Locks).

## Live BSC Mainnet V3 Deployment (`chainId = 56`)

All five V3 protocol contracts are deployed on BNB Smart Chain Mainnet (`2027-01-01`, total deployment cost `0.001889 BNB` at `0.12 gwei`) and dual-verified on both **BscScan V2** and **Sourcify v2 (`exact_match`)** from this repository's deterministic `solc 0.8.30` (`viaIR: false, runs: 200, evmVersion: cancun`) build. `YulActorCriticBrain.bindVault()` has been permanently sealed (`0x548b913fea28da65ed90e4c841c05b1c15961b8eda90ce5ae547bf5cea0a46f9`); one-time token bindings (`SynapseFloorCreditBank.bindVaultAndToken()` and `NeuroQuantumFlapVaultV3.bindToken()`) remain open pending Flap Tax V6 token launch.

| Contract | BSC Mainnet Address (Full 42-Char EIP-55) | Verification | Live On-Chain `EXTCODEHASH` |
| :--- | :--- | :--- | :--- |
| `NeuroQuantumFlapVaultV3` | `0xD80ea3229eE2FAB7F640713C88f52269f4A63b4C` | [BscScan](https://bscscan.com/address/0xD80ea3229eE2FAB7F640713C88f52269f4A63b4C#code) · [Sourcify](https://repo.sourcify.dev/contracts/full_match/56/0xD80ea3229eE2FAB7F640713C88f52269f4A63b4C/) | `0x6c5d41062501648ea2e79bdc226c204d71ef625bf8082823fd3b406731d55d1f` |
| `SynapseFloorCreditBank` | `0xeeF11586DbbCD2414b914C780ED33dE99A542F10` | [BscScan](https://bscscan.com/address/0xeeF11586DbbCD2414b914C780ED33dE99A542F10#code) · [Sourcify](https://repo.sourcify.dev/contracts/full_match/56/0xeeF11586DbbCD2414b914C780ED33dE99A542F10/) | `0xfb60ff3d8544fcc28b92661d2bba50312e9f35282f991487a1e646d2ea2d8ad7` |
| `YulActorCriticBrain` | `0x2192C01759dD7fD95a8BA286aBe7Ca5FE6e7158c` | [BscScan](https://bscscan.com/address/0x2192C01759dD7fD95a8BA286aBe7Ca5FE6e7158c#code) · [Sourcify](https://repo.sourcify.dev/contracts/full_match/56/0x2192C01759dD7fD95a8BA286aBe7Ca5FE6e7158c/) | `0x62ca6b594e31a4058602d60735684f6b074c2f56d2637145a26edca5fa0f2d44` |
| `DualPQHookeVerifier` | `0x36Ea987952A67Ff246132fAb7CB69Ca54dA57833` | [BscScan](https://bscscan.com/address/0x36Ea987952A67Ff246132fAb7CB69Ca54dA57833#code) · [Sourcify](https://repo.sourcify.dev/contracts/full_match/56/0x36Ea987952A67Ff246132fAb7CB69Ca54dA57833/) | `0x2ad1d7055736a2cbba60087556365c2471dd0ade05866048c25d66f2a46c11dd` |
| `SynapseUISchema` | `0x87cE017f6537a41C929eEebE43B3158106d7C767` | [BscScan](https://bscscan.com/address/0x87cE017f6537a41C929eEebE43B3158106d7C767#code) · [Sourcify](https://repo.sourcify.dev/contracts/full_match/56/0x87cE017f6537a41C929eEebE43B3158106d7C767/) | `0x3d474b7efd6644d52c1d195744060ebc6866c6a2478d75e4bc9be20fc80344cc` |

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
- Keep the governance `SLH-DSA-128s` signing key offline, and run `scripts/keeper.mjs` with a separate low-balance EOA distinct from `bootstrapper`. See [SECURITY.md](./SECURITY.md) for custody and threat details.
- Users who lock tokens in Mode A (`borrowLtvBps == 0` PQ Vault Lock on `SynapseFloorCreditBank`) bear full custody responsibility for their personal `ML-DSA-65` secret key; there is no admin recovery or default path for zero-debt PQ locks.
- Deployments are immutable once bound; there is no pause or rescue function. Floor monotonicity applies to the accounting ratio `(floorReserveBNB + totalActiveDebtBNB) / effectiveCirculating()`, not to secondary-market token spot price.

## License

MIT
