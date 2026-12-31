# SynapseQ (`SYNAPSE-PQ27` / `NeuroQuantumFlapVaultV2`)

Ownerless treasury and monetary control contracts for BNB Smart Chain (`chainId = 56`) Flap Tax V6 (`VaultBaseV3`) tokens.

Incoming native BNB tax is accounted across four isolated buckets: a continuous Dutch burn auction (`fillBurnAuction`), a multi-round buyback-and-burn router (`pulseNeuralBurn`), an oracle-free floor credit bank (`borrowBNB`, `repayBNB`, `defaultAndBurn`), and a capped caller gas tank (`gasTankWei`). Split ratios and execution ceilings are adjusted on-chain by a 15-slot packed `int16` Yul Actor-Critic contract (`YulActorCriticBrain`). Deep weight updates require dual NIST post-quantum signatures (`ML-DSA-65` and `SLH-DSA-SHA2-128s`) verified by `DualPQHookeVerifier`.

Docs: [WHITEPAPER.md](./WHITEPAPER.md) | [SECURITY.md](./SECURITY.md)

## Architecture

```text
Flap Tax V6 BNB Stream (receive -> _syncTaxWithReservedOutflow)
   |
   v
4-Chamber Tax Router (controlled by YulActorCriticBrain policy)
   |
   +--> Chamber 1 (40% of burnSplit)     : CGDA Burn Auction (Pade [4/4] expNegWad, fillBurnAuction, recycleStaleAuction)
   +--> Chamber 2 (60% of burnSplit)     : Recursive Buy-and-Burn (1-4 rounds, Portal V8 -> PancakeSwap V2, pulseNeuralBurn)
   +--> Chamber 3 (20%-45% + gas ovfl)   : Floor Credit Bank (up to 95% dynamic LTV, borrowBNB, repayBNB, defaultAndBurn)
   +--> Chamber 4 (5%, cap 0.05 BNB)     : Caller Gas Tank (basefee-anchored cap, >=1.15x previewPulsePayout gate)
```

### Core Mechanics

None of the contracts inherit `Ownable`, `Pausable`, or a proxy pattern. The `bootstrapper` address can call `YulActorCriticBrain.bindVault()` and `NeuroQuantumFlapVaultV2.bindToken()` once each; after binding, it has no remaining privileges.

Each tax sync (`_syncTaxWithReservedOutflow`) deducts any pending CEI outflows before accounting forced BNB inflows, then splits the delta across four buckets: 5% to `gasTankWei` (capped at `0.05 BNB`, overflow routed to `floorReserveBNB`), `burnSplitBps` (`5000..7500`) divided 40/60 between `auctionFreeWei` and `gatlingReserveWei`, and the remaining 20% to 45% to `floorReserveBNB`.

`YulActorCriticBrain` packs 229 Q12 (`4096 = 1.0`) `int16` parameters into 15 storage slots (`16 x int16` per word). Inference and online TD(0) updates run in inline Yul using `sdiv` (zero-symmetric truncation), `h_{t-1}` pre-transition eligibility, a `MIN_EVOLVE_BLOCKS = 3` block gate, EMA input smoothing (`±1024` step clamp on both evolving and read-only paths), and PQ-anchored Actor drift bounds (`|w - wAnchor| <= 256`, `|b - bAnchor| <= 192`, plus an L2 pull back to the anchor). Output ranges are fixed in code: `burnSplitBps` in `[5000, 7500]`, `auctionDecayLambdaBps` in `[15, 200]`, `surgeAggressionBps` in `[10000, 30000]`, and `antiMevMaxSlippageBps` in `[100, 1200]`.

Deep weight upgrades (`evolveDeepWeightsPQ`) require valid `ML-DSA-65` (FIPS-204) and `SLH-DSA-SHA2-128s` (FIPS-205) signatures verified by `DualPQHookeVerifier` over an action-bound rolling hash-chain digest, plus passing `[-8192, 8192]` weight bounds and a 5-rule, 4-scenario on-chain benchmark. Verifications call BSC BEP-736 native precompiles `0x71` and `0x72` first; while those addresses return empty `0x` pre-Hooke, execution falls back to `EXTCODEHASH`-pinned BSC EVM verifiers. Once `0x71`/`0x72` return non-empty data, any result other than `1` reverts with no fallback.

Chamber 1 runs a continuous Dutch burn auction (`fillBurnAuction`) using a globally non-increasing Padé `[4/4]` `expNegWad` curve (`< 1.5e-9` relative error across all 59 `k * ln(2)` boundaries), with permissionless `pokeOracle()` and `recycleStaleAuction()` (`600` blocks). Chamber 2 checks Flap Portal `status == 4` (DEX) and pool match before routing swaps to PancakeSwap V2.

Chamber 3 lends BNB for 1 to 365 days at up to 95% LTV of `provableFloorPrice() = (floorReserveBNB + totalActiveDebtBNB) / effectiveCirculating()`, dynamically tightened via `effectiveLtvBps()` when burn-to-DEAD transfer tax is observed. Origination charges a 0.5% one-time fee (80% floor, 20% gas tank). `defaultAndBurn` burns collateral (native `burn()` first, `DEAD` fallback), pays a bounded surplus bounty (`<= 10%` of surplus, `<= 0.01 BNB`), and reverts if `floorAfter < floorBefore`. Liquid `floorReserveBNB` stays at or above 5% of total floor backing.

Chamber 4 reimburses permissionless `pulseNeuralBurn` callers under `clamp(2 * basefee + 0.05 gwei, 0.12 gwei, 20 gwei)`, capped at `0.006 BNB`, 5% of available tax, and 10% of `strikeBnb`, with `MIN_ROUND_SPEND_WEI = 0.003 BNB`. Token calls go through `BscPqcAndCas20Lib` using fixed 32-byte Yul return buffers without `extcodesize > 0` checks, supporting standard ERC-20, fee-on-transfer tokens, and BEP-702 `CAS20` assets.

## Contracts & Compiler Settings

Production artifacts are compiled with locked settings for deterministic BscScan V2 and Sourcify v2 verification:

- `solc`: `0.8.30` (`v0.8.30+commit.73712a01`)
- `optimizer`: `{ enabled: true, runs: 200 }`
- `viaIR`: `false`
- `evmVersion`: `cancun`

| Contract | Source | Runtime Size | EIP-170 (`24,576 B`) | Role |
| :--- | :--- | ---: | ---: | :--- |
| `DualPQHookeVerifier` | `contracts/DualPQHookeVerifier.sol` | `5,292 B` | `21.53%` | `ML-DSA-65` + `SLH-DSA-128s` verifier, hash-chain ratchet, BEP-736 router |
| `YulActorCriticBrain` | `contracts/YulActorCriticBrain.sol` | `9,955 B` | `40.51%` | 15-slot packed `int16` Yul Actor-Critic controller & upgrade benchmark |
| `NeuroQuantumFlapVaultV2` | `contracts/NeuroQuantumFlapVaultV2.sol` | `24,498 B` | `99.68%` | 4-chamber Flap Tax V6 `VaultBaseV3` vault |
| `SynapseUISchema` | `contracts/lib/SynapseSchemaLib.sol` | `4,399 B` | `17.90%` | Immutable Flap V3 UI schema contract (deployed in vault constructor) |
| `SynapseMathLib` | `contracts/lib/SynapseMathLib.sol` | Internal library | n/a | Padé `[4/4]` `expNegWad`, basefee gas cap, Q12 arithmetic |
| `BscPqcAndCas20Lib` | `contracts/lib/BscPqcAndCas20Lib.sol` | Internal library | n/a | Fixed-buffer Yul ERC-20 & BEP-702 `CAS20` calls |

## BSC Mainnet Dependencies (`chainId = 56`)

This repository contains source code and deployment tooling only; no live vault deployment addresses are hardcoded. The contracts reference the following canonical BSC Mainnet addresses:

| Dependency | Address |
| :--- | :--- |
| Flap Portal (`IPortal`) | `0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0` |
| Flap Guardian (`VaultBase`) | `0x9e27098dcD8844bcc6287a557E0b4D09C86B8a4b` |
| PancakeSwap V2 Router | `0x10ED43C718714eb63d5aA57B78B54704E256024E` |
| PancakeSwap V2 Factory | `0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73` |
| WBNB | `0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c` |
| BEP-702 `CAS20` Factory | `0xCA5f000000000000000000000000000000000000` |
| `MlDsa65OptV4` (Pre-Hooke FIPS-204) | `0xaf966D966D97883a8Bb52f57a8933AC36FB77126` |
| `GlauxSlhVerifier` (Pre-Hooke FIPS-205) | `0xaA9B58FF401A68C546c6367549f37A8E91D45011` |
| BEP-736 Native `ML-DSA-65` Precompile | `0x0000000000000000000000000000000000000071` |
| BEP-736 Native `SLH-DSA-128s` Precompile | `0x0000000000000000000000000000000000000072` |

## Local Build & Test

Requires Node.js `>= 20` and Foundry `anvil` (for BSC Mainnet fork tests).

```bash
npm install

# 1. Generate deterministic Gen-1 / Gen-2 packed INT16 weights
npm run train

# 2. Compile contracts (solc 0.8.30, viaIR: false, runs: 200, cancun)
#    Verifies EIP-170 size limits and YulActorCriticBrain storageLayout slots
npm run compile

# 3. Emit BscScan V2 / Sourcify v2 Standard-JSON-Input files and SHA-256 manifest
#    Outputs: artifacts/verify/*.standard-json.json, artifacts/reproducibility-manifest.json
node scripts/generate-standard-json-input.mjs

# 4. Run BSC Mainnet Anvil fork integration tests (zero mainnet spend)
npm run test:fork

# 5. Run property-based 256-bit arithmetic test suite (expNegWad, Yul RL, solvency, floor)
node scripts/verify-math-invariants.mjs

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
│   ├── NeuroQuantumFlapVaultV2.sol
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
│   └── WHITEPAPER_PREVIEW.html
├── WHITEPAPER.md
├── SECURITY.md
└── .gitignore
```

## Security Notes

- Keep private keys and runtime state out of Git. `.gitignore` excludes `runtime/`, `.env`, `.env.*`, `*.key`, `*.pem`, and `*.secret`.
- Keep the `SLH-DSA-128s` signing key offline, and use a separate EOA for `scripts/keeper.mjs` instead of the `bootstrapper` account. See [SECURITY.md](./SECURITY.md) for custody and threat details.
- Deployments are immutable once bound; there is no pause or rescue function. Floor monotonicity applies to the accounting ratio `(floorReserveBNB + totalActiveDebtBNB) / effectiveCirculating()`, not to secondary-market token spot price.

## License

MIT
