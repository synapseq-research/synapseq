# SynapseQ V3 (`NeuroQuantumFlapVaultV3`): Modular On-Chain Actor-Critic Control, Flash Dutch Burn Auctions, Post-Quantum Asset Custody, and Non-Recourse Floor Credit on BNB Smart Chain

**Research Group:** SynapseQ Research  
**Repository:** `https://github.com/synapseq-research/synapseq`  
**Version:** 2.1 (Modular V3 Architecture with Immutable 20% Protocol Research Fund, Live & Dual-Verified on BSC Mainnet) | **Target Network:** BNB Smart Chain (`chainId = 56`)  
**Compiler:** Solidity `0.8.30` (`v0.8.30+commit.73712a01`, `viaIR: false`, optimizer `runs: 200`, `evmVersion: cancun`)

---

## Abstract

Automated tax vaults deployed alongside bonding-curve token launchpads face four recurring structural defects. Public AMM buybacks leak capital to sandwich searchers, static split heuristics and slow single-stage price oracles lag sudden regime shifts, ECDSA keys expose both protocol governance and individual holder custody to centralization and long-horizon quantum risk, and monolithic vaults without endogenous liquidity backing or self-funded maintenance hit bytecode ceilings and stall when trading slows or gas rises. We specify **SynapseQ V3 (`NeuroQuantumFlapVaultV3`)**, a non-pausable five-contract treasury protocol for BNB Smart Chain (`chainId = 56`) Flap Tax V6 tokens with no protocol `owner`, no pause switch, and no arbitrary withdrawal backdoor. At the gross tax boundary, the vault partitions incoming Flap trading taxes into an immutable, compile-time hard-capped **`20.00%` Protocol Research Fund** (`RESEARCH_FUND_BPS = 2000`, dedicated to post-quantum cryptography research, formal verification, and protocol infrastructure maintenance) and a physically isolated **`80.00%` (`protocolNet`)** autonomous treasury coordinated alongside a zero-owner floor credit bank (`SynapseFloorCreditBank`, `owner = 0x0000000000000000000000000000000000000000`).

SynapseQ V3 separates execution and custody across five immutable contracts: `NeuroQuantumFlapVaultV3` (segregated Protocol Research Fund accounting plus `protocolNet` routing across Chambers 1, 2, and 4), companion `SynapseFloorCreditBank` (Chamber 3 segregated native BNB floor reserve, zero-liquidation loans whose `0.5%` origination fees are `100%` exempt from the Research Fund allocation, and user-level `ML-DSA-65` Post-Quantum Vault Locks), `YulActorCriticBrain` (a 15-slot packed `int16` Actor-Critic controller with 5-regime classification and an 8-epoch packed experience replay ring), `DualPQHookeVerifier` (NIST FIPS-204 `ML-DSA-65` and FIPS-205 `SLH-DSA-SHA2-128s` verification with automatic BSC BEP-736 precompile cutover and stateless external user checks), and `SynapseUISchema` (stateless UI schema, venue pricing lens, oracle math, and keeper telemetry companion). Chamber 1 runs continuous gradual Dutch burn auctions with wei-monotone Padé `[4/4]` decay, zero-capital flash fills (`flashFillBurnAuction`), and incentivized `400`-block stale recycling (`recycleStaleAuction`). Chamber 2 routes recursive buy-and-burn cycles across the Flap bonding curve, PancakeSwap V2, and PancakeSwap V3 (factory-verified pool quotes, `sqrtPriceX96` fixed-point pricing, `exactInputSingle`, and post-swap WBNB cleanup) under a two-stage cross-block geometric EMA oracle with bounded `pokeOracle()` gas reimbursement. Chamber 3 extends post-quantum security from governance to any token holder through `repayBNBPQ`, including zero-debt perpetual `ML-DSA-65` custody with no minimum threshold while keeping expired debt positions permissionlessly settleable.

We prove protocol-level properties across all five contracts: bounded neural state evolution and single-block flash-loan resistance (Theorem 1), two-stage cross-block EMA manipulation bounds and overflow-free PancakeSwap V3 `sqrtPriceX96` pricing (Propositions 3.1 and 3.2), exact wei-by-wei gross-tax conservation and bidirectional Protocol Research Fund isolation (Section 3.3), user-level post-quantum custody isolation (Proposition 5.1), flash-burn CEI conservation and cross-contract burn integrity (Proposition 6.1), credit-bank solvency with zero bad debt across debt-bearing and zero-debt positions (Theorem 2 and Proposition 2.1), monotonic non-decrease of the BNB-denominated floor backing ratio $P_{\text{floor}}$ across all transitions—including under the immutable `20.00%` Protocol Research Fund allocation, Research Fund settlements, and burn-taxed tokens (Theorem 3)—and incentive-compatible keeper liveness across pulses, stale recycles, and Stage 2 oracle confirmations (Theorem 4). These results apply strictly to vault and credit-bank BNB accounting, not to secondary-market token prices. We complement the proofs with BSC Mainnet fork benchmarks at Block `#142,740,990` (`13/13` suites passing, `20/20` security invariants), `658,426` property-based 256-bit arithmetic assertions across `10` suites (`10/10` passing), deterministic Solidity `0.8.30` build artifacts (`deterministicManifestSha256 = 0xe3ad21285de12119217895f76abe67730859985715c6e27dd881cb783263de98`), and a live 5/5 dual-verified BSC Mainnet deployment (BscScan V2 + Sourcify v2 `exact_match`, Blocks `#142,741,437`–`#142,741,479`).

---

## Preliminaries and Notation

Table 1 summarizes the notation used in Sections 1 through 11. Neural weights and activations use signed Q12 fixed-point scaling ($Q_{12} = 2^{12} = 4096$, representing $1.0$). Continuous auction decay uses unsigned WAD scaling ($\mathrm{WAD} = 10^{18}$). Fractional splits and rates use basis points ($\mathrm{bps}$, where $10{,}000\text{ bps} = 1$).

| Symbol | Domain / Scale | Definition |
| :--- | :--- | :--- |
| $S_{\text{total}}$ | $\mathbb{Z}_{>0}$ | Total supply of the bound Flap Tax V6 token (standard ERC-20, taxed token, or BEP-702 `CAS20`). |
| $S_{\text{dead}}$ | $[0, S_{\text{total}})$ | Combined token balance held at `0x000000000000000000000000000000000000dEaD` and `0x0000000000000000000000000000000000000000`. |
| $S_{\text{circ}}$ | $[S_{\min}, S_{\text{total}}]$ | Effective circulating supply, $S_{\text{circ}} \triangleq S_{\text{total}} - S_{\text{dead}}$, guarded by `MIN_CIRCULATING_GUARD` ($S_{\min} = 10^{18}$). |
| $\Delta,\; \Delta_{\text{net}}$ | $\mathbb{Z}_{\ge 0}$ (wei) | Gross synced Flap trading tax inflow $\Delta$ (`deltaWei`) and autonomous protocol net share $\Delta_{\text{net}} = \Delta - \Delta B_{\text{rf}}$ (`protocolNet`, `80.00%` of $\Delta$). |
| $r_{\text{rf}}$ | `2000` bps (`20.00%`) | Compile-time immutable Protocol Research Fund share (`RESEARCH_FUND_BPS = 2000`, hard-capped on gross Flap tax $\Delta$). |
| $B_{\text{rf}}$ | $\mathbb{Z}_{\ge 0}$ (wei) | Segregated Protocol Research Fund reserve on `NeuroQuantumFlapVaultV3` (`researchFundReserveWei`), settleable exclusively to `researchTreasury` (via `settleResearchFund()`) or a treasury-chosen recipient (via `claimResearchFund(to)`). |
| $B_{\text{auction}}$ | $\mathbb{Z}_{\ge 0}$ (wei) | Chamber 1 CGDA reserve on `NeuroQuantumFlapVaultV3`: `auctionFreeWei + activeAuction.bnbPayout`. |
| $B_{\text{gatling}}$ | $\mathbb{Z}_{\ge 0}$ (wei) | Chamber 2 recursive buyback reserve on `NeuroQuantumFlapVaultV3` (`gatlingReserveWei`). |
| $B_{\text{free}}$ | $\mathbb{Z}_{\ge 0}$ (wei) | Chamber 3 liquid floor reserve held physically on `SynapseFloorCreditBank` (`floorReserveBNB`). |
| $B_{\text{gas}}$ | $[0, B_{\text{gas}}^{\max}]$ | Chamber 4 gas tank on `NeuroQuantumFlapVaultV3` (`gasTankWei`), receiving `5.00%` of `protocolNet` (`4.00%` of gross $\Delta$) up to `MAX_GAS_TANK_WEI = 0.05 BNB`, with `0%` draw and `100%` overflow to `creditBank.depositFloorReserve()` once full. |
| $D = \sum_{i \in \mathcal{I}} d_i$ | $\mathbb{Z}_{\ge 0}$ (wei) | Aggregate active loan principal (`totalActiveDebtBNB`) on `SynapseFloorCreditBank` across open positions $\mathcal{I}$ ($d_i = 0$ for Mode A zero-debt PQ Vault Locks; $d_i \ge 0.001\text{ BNB}$ for Modes B and C). |
| $C_{\text{total}} = \sum_{i \in \mathcal{I}} c_i$ | $[0, S_{\text{circ}} - S_{\min}]$ | Aggregate token collateral custodied in `SynapseFloorCreditBank` (`totalLockedCollateral`), spanning both debt-bearing loans and zero-debt PQ Vault Locks. |
| $B_{\text{total}}$ | $\mathbb{Z}_{\ge 0}$ (wei) | Total floor accounting equity (`creditBank.totalFloorBacking()`), $B_{\text{total}} \triangleq B_{\text{free}} + D$. |
| $P_{\text{floor}}$ | $\mathbb{R}_{\ge 0}$ | Vault floor backing ratio in BNB per circulating token, $P_{\text{floor}} \triangleq B_{\text{total}} / S_{\text{circ}}$. |
| $\theta, \theta_{\text{eff}}, \tau_{\text{burn}}$ | $(0, 1)$ | Nominal LTV cap ($\theta = 0.95$), token burn-transfer tax rate $\tau_{\text{burn}} \in [0, 1)$, and tightened LTV ceiling $\theta_{\text{eff}} \le \theta(1 - \tau_{\text{burn}})$. |
| $\phi, \psi_f, \beta_{\text{def}}$ | $(0, 1)$ | Origination fee ($\phi = 0.005$), floor retention share ($\psi_f \ge 0.80$), and default-surplus bounty share ($\beta_{\text{def}} = 0.10$, capped at `0.01 BNB`). |
| $E_t, P_{\text{obs}}, b_{\text{obs}}$ | $\mathbb{Z}_{\ge 0}$ | Two-stage oracle state: current `emaPriceWei`, staged cross-block observation `emaObsSpotWei`, and observation block `emaObsBlock` (`MIN_CONFIRM_BLOCKS = 6`, `MAX_OBS_AGE_BLOCKS = 32`, `MAX_STAGE2_STEPS = 4`). |
| $x_t, \tilde{x}_t$ | $[-32768, 32767]^8$ | Raw and EMA-filtered 8-D market observation vectors (Q12, filtered into $[-4096, 4096]^8$). |
| $h_{t-1}, h_t$ | $[-16384, 16384]^{16}$ | Pre-transition and post-transition 16-D recurrent hidden states (Q12). |
| $\Theta_t, \Theta^{\text{anchor}}$ | $[-8192, 8192]^{229}$ | Live and Dual-PQ anchor bit-packed `int16` neural parameter tensors (15 storage slots). |
| $\pi(s_t), V(s_t)$ | $\mathcal{C} \times [-16384, 16384]$ | 4-D bounded Actor policy output and 1-D Critic state-value estimate. |
| $R_t, \delta_t, \tilde{\delta}_t$ | $\mathbb{Z}$ (Q12) | On-chain reward ($[-4096, 4096]$), TD(0) error ($\gamma = 7/8$), and Huber-clipped error ($|\tilde{\delta}_t| \le 1024$). |
| $Q(b), \lambda_t$ | $\mathbb{Z}_{>0}, \mathbb{R}_{>0}$ | CGDA required token burn quantity at elapsed blocks $\Delta b = b - b_0$ and decay rate (`auctionDecayLambdaBps`). |
| $p_{\text{cap}}, p_{\text{eff}}, \rho_{\text{bounty}}$ | wei / ratio | Basefee-anchored gas reimbursement cap, effective price $\min(\texttt{tx.gasprice}, p_{\text{cap}})$, and pulse keeper margin ($\rho_{\text{bounty}} = 0.25$). |

---

## 1. Introduction and Failure Modes of Launchpad Tax Vaults

On high-throughput EVM networks such as BNB Smart Chain (nominal block interval $\Delta t_{\text{block}} \approx 0.45\text{ s}$), bonding-curve launchpads such as Flap Tax V6 forward native BNB trading taxes into modular vault contracts (`VaultBaseV3`). First-generation buyback vaults convert only a fraction of cumulative tax inflow into durable backing because of four structural defects.

### 1.1 Sandwich Extraction and LVR Leakage on Public Buybacks

Suppose a vault accumulates native BNB and executes a public atomic swap of size $\Delta B$ against a constant-product pool $(x, y)$ with invariant $xy = k$ (or a bonding curve $P(q)$ or concentrated-liquidity pool) and proportional fee $f \in [0, 1)$. Because the buyback transaction is deterministic and visible to block builders prior to inclusion [Daian et al., 2020], any slippage tolerance $\sigma > 0$ creates a predictable sandwich target.

An adversarial searcher inserts a front-run purchase $\Delta B_a$ that shifts reserves to $(x_1, y_1) = (xy / (y + (1-f)\Delta B_a),\, y + \Delta B_a)$, pushes vault execution down to its minimum output constraint $q_{\min} = (1 - \sigma)\, q_{\text{spot}}(\Delta B)$, and back-runs by selling tokens back to the pool. Neglecting fixed gas $g$ and $O(f^2)$ terms, extractable MEV grows with order size relative to pool depth $y$ and with exposed slippage slack:

$$\Pi_{\text{sandwich}}(\Delta B, \sigma) \;\approx\; \Delta B \cdot \min\left(\sigma,\; \frac{\Delta B}{y + \Delta B}\right) - 2 f \Delta B_a - g.$$

On early-stage pools ($y \in [10, 200]\text{ BNB}$), static vaults often set $\sigma \in [0.02, 0.10]$ to prevent reverts during volatility, losing $2\%$ to $10\%$ of buyback capital per cycle in a recurring analog of Loss-Versus-Rebalancing (LVR) [Milionis et al., 2022].

### 1.2 Static Heuristics, Single-Stage Oracle Lag, and Venue Rigidity

Hardcoded tax splits, fixed execution cadences, and static slippage ceilings perform poorly when launchpad orderflow transitions across distinct regimes. Organic upward trends favor higher burn allocation; sudden $-20\%$ to $-40\%$ drawdowns require concentrated liquidity support while preserving floor backing; sandwich-heavy blocks require tight slippage ceilings and auction clearing; low-volume sideways markets require faster auction decay to avoid capital stalls.

Similarly, single-stage clamped price oracles that cap EMA updates at $\pm 5\%$ per block resist single-block flash loans, but lag badly during genuine sustained repricings, leaving Dutch auctions priced below spot until dozens of unincentivized oracle updates occur. Launchpads on BSC also graduate tokens into either PancakeSwap V2 constant-product pairs or PancakeSwap V3 concentrated-liquidity pools; vaults hardcoded to V2 lose routing and price discovery upon V3 graduation.

### 1.3 ECDSA Governance Keys, Holder Custody Risk, and Quantum Exposure

Most treasury vaults rely on an EOA `owner`, an ECDSA multisig, or an ECDSA timelock, creating immediate custody asymmetry. Over longer horizons, `secp256k1` ECDSA reduces to the Elliptic Curve Discrete Logarithm Problem (ECDLP) over a 256-bit prime field $\mathbb{F}_p$, which Shor's algorithm [Shor, 1997] solves in $O((\log p)^3)$ quantum operations using $O(\log p)$ logical qubits.

Even protocols that adopt post-quantum governance leave individual token holders exposed if end-user token custody and loan repayment remain bound strictly to ECDSA keys. Extending post-quantum unlocking directly to token holders without compromising protocol solvency or governance state isolation requires a dedicated, stateless user verification path.

### 1.4 Bytecode Ceilings, Floor Backing, and Keeper Liveness

Pure buyback-and-burn tokens provide no balance-sheet floor once BNB is spent on market swaps. Conversely, embedding auctions, multi-venue routing, neural control, post-quantum verification, and floor credit inside one contract approaches EIP-170's `24,576`-byte runtime ceiling, leaving no room for flash-auction callbacks, PancakeSwap V3 routing, or user-level post-quantum custody, while mixing floor reserves and operating balances inside one account. Meanwhile, vaults that depend on an operator wallet to pay gas lose liveness during fee spikes or when maintenance functions such as oracle confirmations and stale auction recycles carry zero caller reimbursement.

---

## 2. System Model and Adversarial Threat Model

### 2.1 Execution Environment

SynapseQ V3 (`NeuroQuantumFlapVaultV3` and its four companion contracts) targets BNB Smart Chain Mainnet (`chainId = 56`), where blocks arrive approximately every $\Delta t_{\text{block}} \approx 0.45\text{ s}$. All analytical bounds in Sections 3 through 7 are parameterized explicitly by block count $\Delta b$ and $\Delta t_{\text{block}} > 0$, so they remain valid if block intervals change.

`NeuroQuantumFlapVaultV3` inherits `VaultBaseV3` (`contracts/flap/FlapVaultBase.sol`) and binds immutably to canonical BSC Mainnet infrastructure:
- Flap Portal (`IPortal`): `0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0`
- Flap Guardian (`VaultBase`): `0x9e27098dcD8844bcc6287a557E0b4D09C86B8a4b`
- PancakeSwap V2 Router: `0x10ED43C718714eb63d5aA57B78B54704E256024E`
- PancakeSwap V2 Factory: `0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73`
- PancakeSwap V3 SmartRouter: `0x13f4EA83D0bd40E75C8222255bc855a974568Dd4`
- PancakeSwap V3 Factory: `0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865`
- Wrapped BNB (`WBNB`): `0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c`
- BEP-702 `CAS20` Factory: `0xCA5f000000000000000000000000000000000000`

Venue resolution automatically distinguishes Flap bonding-curve execution (`DexVenue.FLAP_CURVE`) from graduated PancakeSwap V2 (`DexVenue.PANCAKE_V2`) and graduated PancakeSwap V3 (`DexVenue.PANCAKE_V3`) execution using Flap Portal metadata and factory-verified pool matching, without administrative intervention. Through `BscPqcAndCas20Lib` (`contracts/lib/BscPqcAndCas20Lib.sol`), all ERC-20 interactions use fixed 32-byte Yul return buffers and omit `token.code.length > 0` preconditions, supporting standard ERC-20 tokens, fee-on-transfer tokens, and zero-bytecode BEP-702 `CAS20` assets.

For post-quantum verification, BSC BEP-736 (the Hooke hard fork) specifies native verification precompiles at `0x0000000000000000000000000000000000000071` (`ML-DSA-65`) and `0x0000000000000000000000000000000000000072` (`SLH-DSA-SHA2-128s`). Before Hooke activates, `STATICCALL` to either address returns empty bytes `0x`. Once active, both return a canonical 32-byte word (`1` for valid, `0` for invalid), and probing either precompile with `0x01020304` returns a canonical 32-byte `0`.

### 2.2 Threat Model

We consider five classes of adversaries $\mathcal{A}_1, \dots, \mathcal{A}_5$ that may collude subject to their resource bounds.

**$\mathcal{A}_1$ (Single-Block Flash-Loan and Callback Manipulator)** controls unbounded intra-block capital via flash loans, can distort spot AMM or V3 pool prices arbitrarily within one block $b$ (or across two consecutive blocks), can invoke permissionless vault entrypoints multiple times inside block $b$, and can deploy malicious `IFlashBurnReceiver` or reentrant `researchTreasury` contracts attempting to reenter `settleResearchFund()` / `claimResearchFund()`, siphon extra vault BNB, or trigger `creditBank.defaultAndBurn` inside a flash callback to spoof token burning.

**$\mathcal{A}_2$ (MEV Searcher and Block Builder)** observes public orderflow, reorders intra-block transactions, inserts front-run and back-run swaps across Flap Portal, PancakeSwap V2, or PancakeSwap V3, and competes against $N \ge 2$ rational solvers in BSC block auctions (including zero-capital flash solvers).

**$\mathcal{A}_3$ (Multi-Block RL Poisoning Adversary)** holds bounded capital $C_{\text{adv}} < \infty$ and executes multi-block wash trading (paying Flap tax $\tau_{\text{flap}}$, pool fees $f_{\text{amm}}$, and gas), spams dust loans to trigger brain signals, or exploits prolonged streaks of positive rewards to push Actor weights toward extreme outputs such as maximum slippage.

**$\mathcal{A}_4$ (Quantum, Key-Theft, and Replay Adversary)** holds a fault-tolerant quantum computer capable of breaking `secp256k1` ECDSA in polynomial time (or steals a holder's ECDSA private key), may additionally break at most one of the two post-quantum primitives (either Module-LWE/SIS underlying `ML-DSA-65` or SHA-2 underlying `SLH-DSA-SHA2-128s`) against governance, and attempts cross-action, cross-loan, or cross-recipient replay as well as precompile-downgrade attacks.

**$\mathcal{A}_5$ (Gas-Griefing and Liveness Adversary)** submits maintenance transactions (`pulseNeuralBurn`, `pokeOracle`, `recycleStaleAuction`) with inflated `tx.gasprice` (such as $1000\times$ base fee) to drain Chamber 4, attempts CEI pending-outflow double-counting, creates spoofed or zero-liquidity V3 pools, or tries to stall auctions during sharp price moves.

| Adversary | Attack Objective | Mechanism in SynapseQ V3 | Result |
| :--- | :--- | :--- | :--- |
| $\mathcal{A}_1$ | Spoof two-stage EMA, relax same-tx slippage, steal flash-burn credit via `defaultAndBurn`, reenter Research Fund payout, or exploit loans | `MIN_EVOLVE_BLOCKS = 3`, dual-path EMA + `±1024` clamp, 2-stage EMA (`MIN_CONFIRM_BLOCKS = 6`, `MAX_OBS_AGE_BLOCKS = 32`, `MAX_STAGE2_STEPS = 4`, post-Stage-2 obs clear, pre-tx `prevEma` lock), `defaultedDelta` subtraction and `vaultBalBefore - bnbPayout` check in `flashFillBurnAuction`, CEI zeroing + `nonReentrant` (`Reentrancy()`, `0xab143c06`) on `settleResearchFund`/`claimResearchFund`, oracle-free $P_{\text{floor}}$ | Prop. 3.1, Thm. 1(a), Sec. 3.3, Prop. 6.1, Thm. 2, 3 |
| $\mathcal{A}_2$ | Sandwich public buybacks across Flap/V2/V3 or extract excess CGDA rent | Inverse-MEV CGDA + zero-capital `flashFillBurnAuction`, exact `tokensBurnedDead >= req` on standard fills, monotone Padé `[4/4]`, panic floor boost (`+20%`), `min(prevEma, preSpot)` with V2/V3 fee accounting, post-swap WBNB zero-approval and unwrap refund | Lemma 6.1, Prop. 1, Sec. 3.5 |
| $\mathcal{A}_3$ | Drift Actor outputs via wash trading, dust-loan spam, rounding bias, or positive-reward saturation | Time-aligned $h_{t-1}$ TD(0), odd-symmetric `sdiv`, Huber clip (`±1024`), step clip (`±16`), Dual-PQ Actor anchor envelope (`\|w - w_anchor\| <= 256`) + L2 pull, `MIN_DEBT_PRINCIPAL_WEI = 0.001 BNB` and `MIN_BRAIN_SIGNAL_PRINCIPAL_WEI = 0.005 BNB` on debt loans, fixed output bounds $\Pi_{\mathcal{C}}$ | Theorem 1(b)-(d), Sec. 3.3 |
| $\mathcal{A}_4$ | Break ECDSA on governance or holder custody, replay signatures, downgrade precompiles, upload bad weights | Zero ECDSA `owner = 0x0000000000000000000000000000000000000000`, Dual-PQ governance hash chain, user-level `ML-DSA-65` PQ Vault Locks (`repayBNBPQ`), BEP-736 no-fallback enforcement, 5-rule on-chain benchmark | Thm. 5.1, Prop. 5.1, Sec. 5.3-5.4 |
| $\mathcal{A}_5$ | Drain Chamber 4 via `pokeOracle`/`recycleStaleAuction`/`pulseNeuralBurn`, spoof V3 pools, inflate CEI balances, stall auctions | Basefee-anchored cap `clamp(2*basefee + 0.05 gwei, 0.12, 20 gwei)`, `pokeOracle` pays `100%` actual bounded gas (`<= 0.0005 BNB`) only on Stage 2 confirm + `20`-block cooldown, `400`-block recycle (`<= 0.001 BNB`), factory `getPool` + `liquidity() > 0` + `[MIN_SQRT_RATIO, MAX_SQRT_RATIO]`, `try/catch` isolation on `onCreditBankEvent`, physical Chamber 3 isolation | Sec. 3.3-3.5, Sec. 6.3, Thm. 4 |

---

## 3. Modular Five-Contract Architecture and Cross-Contract Conservation

### 3.1 Five-Contract Decomposition and EIP-170 Rationale

Single-vault designs that bundle tax routing, auctions, DEX execution, neural scheduling, and floor credit inside one bytecode unit saturate EIP-170's `24,576`-byte runtime ceiling. SynapseQ V3 resolves this constraint while strengthening custody isolation by decomposing the protocol into five immutable contracts and two internal libraries (exact bytecode sizes from `artifacts/reproducibility-manifest.json`):

1. **`NeuroQuantumFlapVaultV3`** (`contracts/NeuroQuantumFlapVaultV3.sol`, `22,137 B` runtime, `90.08%` of EIP-170, `2,439 B` headroom): `VaultBaseV3` tax receiver and coordinator handling the compile-time hard-capped `20.00%` Protocol Research Fund allocation (`RESEARCH_FUND_BPS = 2000`, `researchFundReserveWei`, `settleResearchFund()`, `claimResearchFund(address payable to)`, `setResearchTreasury(address newTreasury)`), `80.00%` (`protocolNet`) routing across Chambers 1, 2, 3, and 4, two-stage EMA updates, Stage-2-gated `pokeOracle()`, CGDA auctions (`fillBurnAuction`, `flashFillBurnAuction`, `recycleStaleAuction`), and recursive buyback-and-burn across Flap Curve, PancakeSwap V2, and PancakeSwap V3.
2. **`SynapseFloorCreditBank`** (`contracts/SynapseFloorCreditBank.sol`, `11,714 B` runtime, `47.66%` of EIP-170, `12,862 B` headroom): Independent Chamber 3 central bank (`owner = 0x0000000000000000000000000000000000000000`) holding `floorReserveBNB` on its own balance sheet, executing dynamic-LTV zero-liquidation loans (`borrowBNB`, `repayBNB`, `defaultAndBurn`) with `0.001 BNB` debt principal minimum, `0.5%` origination fees `100%` exempt from the Protocol Research Fund allocation, `try/catch`-isolated companion signaling, and user-level `ML-DSA-65` Post-Quantum Vault Locks (`repayBNBPQ`) with zero minimum threshold in Mode A.
3. **`YulActorCriticBrain`** (`contracts/YulActorCriticBrain.sol`, `12,728 B` runtime, `51.79%` of EIP-170, `11,848 B` headroom): 15-slot packed `int16` Yul Actor-Critic engine, Dual-PQ anchor trust region, 5-rule anti-regression benchmark, 5-regime classifier (`currentRegimeTelemetry()`), and 8-epoch single-slot packed experience replay ring (`getReplayHistory()`, storing full `uint48 epoch`).
4. **`DualPQHookeVerifier`** (`contracts/DualPQHookeVerifier.sol`, `5,928 B` runtime, `24.12%` of EIP-170, `18,648 B` headroom): Immutable verifier for Dual-PQ hash-chain governance (`consumeDualPQHashChain`), single-PQ operational triggers (`consumeSingleMLDSA`), and stateless user signature verification (`verifyExternalMLDSA`), routing automatically to BSC BEP-736 precompiles `0x0000000000000000000000000000000000000071` and `0x0000000000000000000000000000000000000072`.
5. **`SynapseUISchema`** (`contracts/lib/SynapseSchemaLib.sol`, `16,639 B` runtime, `67.70%` of EIP-170, `7,937 B` headroom): Zero-storage immutable companion deployed in `NeuroQuantumFlapVaultV3`'s constructor that serves `buildUISchema()`, `computeRequiredAuctionTokens()`, `readPortalMeta()`, `resolveVenueAndPrice()` (Flap, PancakeSwap V2, and factory-verified PancakeSwap V3), `computeOracleStep()`, `computeMarketTensor()`, `computeBurnRewardAndFloorDelta()`, `computeNewAuctionParams()`, `buildPulsePreview()` (aligned to exact `80.00%` `protocolNet`), and `buildTelemetry()` (exposing `researchFundReserve` and `researchTreasury`) via `STATICCALL`.

Two internal Solidity libraries (`SynapseMathLib` and `BscPqcAndCas20Lib`) inline pure math and zero-extcodesize ERC-20 / BEP-702 `CAS20` calls without external delegatecall surfaces.

Separating `SynapseFloorCreditBank` into its own contract provides physical balance-sheet isolation: no swap, flash-burn callback, or gas-tank transfer on `NeuroQuantumFlapVaultV3` can spend or reenter Chamber 3's native BNB balance, because `floorReserveBNB` sits at `address(creditBank).balance` rather than `address(vault).balance`.

### 3.2 System Topology

```mermaid
flowchart TB
    TAX["Flap Tax V6 Gross Native BNB Stream Delta (NeuroQuantumFlapVaultV3 receive)"] --> SYNC["Gross Tax Partition (_syncTaxWithReservedOutflow)"]
    SYNC -->|"Fixed 20.00% of Gross Delta (RESEARCH_FUND_BPS = 2000)"| RFUND["Protocol Research Fund (Isolated researchFundReserveWei -> settleResearchFund / claimResearchFund -> researchTreasury)"]
    SYNC -->|"Isolated 80.00% protocolNet"| ROUTER["Dynamic 4-Chamber Protocol Router"]
    BRAIN["YulActorCriticBrain (15-Slot INT16 Actor-Critic + 5 Regimes + 8-Epoch Replay Ring)"] -->|"burnSplit (50%-75% of protocolNet), lambda, surgeMult, maxSlippage"| ROUTER
    BRAIN -->|"Decay lambda_t + Panic Boost"| CGDA["Chamber 1: CGDA + Flash Burn (fillBurnAuction / flashFillBurnAuction / recycleStaleAuction)"]
    BRAIN -->|"Hidden State h_t + Policy"| GATLING["Chamber 2: Recursive Buy-and-Burn (Flap Curve / PancakeV2 / PancakeV3)"]
    LENS["SynapseUISchema (Stateless View, Oracle, & V2/V3 Venue Lens)"] -.->|"STATICCALL: UI Schema, V2/V3 Price, EMA Step, CGDA Math, Telemetry"| SYNC

    ROUTER -->|"40% of burnShare (16%-24% gross; default 20.80%)"| CGDA
    ROUTER -->|"60% of burnShare (24%-36% gross; default 31.20%)"| GATLING
    ROUTER -->|"20%-45% of protocolNet + Gas Overflow (16%-36% gross; 20%-40% full tank) -> depositFloorReserve()"| BANK["Chamber 3: SynapseFloorCreditBank (Segregated floorReserveBNB + Loans + PQ Vault Lock; 0.5% Fee Exempt)"]
    ROUTER -->|"5% of protocolNet = 4.00% gross (Cap 0.05 BNB -> 0% when full)"| GASTANK["Chamber 4: gasTankWei (Basefee-Anchored Cap + Pulse/Recycle/Stage-2 Poke Rails)"]

    CGDA -->|"Native burn() or DEAD (-S_circ -> +P_floor)"| DEAD["Irreversible Supply Contraction (burn / DEAD)"]
    GATLING -->|"Flap Portal / PancakeV2 / PancakeV3 exactInputSingle (-S_circ -> +P_floor)"| DEAD
    BANK -->|"defaultAndBurn: 100% Collateral Burn (Debt Loans Only)"| DEAD

    BANK -->|"0.5% Origination Fee (Exempt from Research Fund): <=20% -> depositGasTank()"| GASTANK
    BANK -->|"try/catch onCreditBankEvent(3/4, rewardQ12, floorDeltaBps)"| BRAIN
    GASTANK -->|"Bounded Payouts (Pulse / Stale Recycle / Stage-2 Poke)"| KEEPERS["Permissionless Keepers & Flash Solvers"]
    KEEPERS -.->|"Zero-Capital Flash Fill / Stale Recycle (400 blks)"| CGDA
    KEEPERS -.->|"Trigger Pulse"| GATLING
    KEEPERS -.->|"Settle Expired Debt Loans"| BANK
    KEEPERS -.->|"Stage-2 Funded pokeOracle()"| ORACLE["Two-Stage Cross-Block Geometric EMA Oracle (6-32 blk window, <=4 steps)"]
    ORACLE --> BRAIN

    PQ["DualPQHookeVerifier (ML-DSA-65 + SLH-DSA-128s + BEP-736 0x0000000000000000000000000000000000000071 / 0x0000000000000000000000000000000000000072)"] -->|"consumeDualPQHashChain + 5-Rule Gate"| BRAIN
    PQ -->|"verifyExternalMLDSA (Stateless User Check)"| BANK
```

Plain-text ASCII summary of the five-contract capital and verification graph:

```text
  +-------------------------------------------------------------------------------------+
  | Flap Tax V6 Gross BNB Stream Delta -> NeuroQuantumFlapVaultV3._syncTaxWithReserved  |
  | [Stateless Lens: SynapseUISchema via STATICCALL for V2/V3, EMA, 80% preview & UI]   |
  +---------------------+---------------------------------------+-----------------------+
                        |                                       |
      Fixed 20.00% of   |                                       | Isolated 80.00%
      Gross Delta       |                                       | protocolNet
      (RESEARCH_FUND    v                                       v
       _BPS = 2000) +-------------------------+  +--------------------------------------+
                    | Protocol Research Fund  |  | Dynamic 4-Chamber Router             |
                    | researchFundReserveWei  |  | <--- pi(s_t) [YulActorCriticBrain]   |
                    | (Isolated; PQ research, |  +----+------------+-----------+--------+
                    |  formal verif. & infra) |       |            |           |
                    | settleResearchFund()    |  Ch.1 |       Ch.2 |      Ch.3 |      Ch.4
                    | claimResearchFund(to)   | 16-24%|     24-36% | 16-36% gr | 4.00% gr
                    | setResearchTreasury()   | gross |     gross  | (20-40%   | (5% net,
                    +-------------------------+ (def  |     (def   |  full tk) | cap 0.05)
                      (Zero access to 80%        20.8)|     31.2%) |           |
                       protocolNet or Bank)       v           v          v          v
                    +-----------------+ +-------------+ +------------------+ +---------------+
                    | CGDA + Flash    | | Recursive   | | SynapseFloor     | | gasTankWei    |
                    | fillBurnAuction | | Buy & Burn  | | CreditBank       | | Pulse <=0.006 |
                    | flashFillBurn.. | | Flap / V2 / | | (Own Balance     | | Recyc <=0.001 |
                    | recycle(400)    | | Pancake V3  | |  Sheet; owner=0) | | Poke  <=0.0005|
                    +--------+--------+ +------+------+ | Mode A: 0-Debt PQ| +-------+-------+
                             |                 |        | Mode B/C: >=0.001|         |
                             | burn() / DEAD   | burn() | 0.5% Fee Exempt  |         v
                             v                 v        +---+----------+---+  [Permissionless
                    +---------------------------------------+ <=20% fee|       Keepers &
                    | Irreversible Supply Contraction (-S)  |-> gasTank|       Flash Solvers]
                    | => Strict P_floor Accretion (+DeltaP) |          |
                    +--------------------+------------------+          |
                                         | try/catch onCreditBankEvent |
                                         v                             |
                              [YulActorCriticBrain] <-- [DualPQHookeVerifier]
                              (Slots 0..31 + Ring)       |   ^ verifyExternalMLDSA (view)
                                                         +---+---------+
```

### 3.3 Dual-Balance-Sheet Conservation, Protocol Research Fund Isolation, and Tax Split

Let the global protocol state at discrete transition index $k \ge 0$ be:

$$\mathcal{S}_k = \Big(B_{\text{pending}},\; B_{\text{rf}},\; B_{\text{auction}}^{\text{free}},\; B_{\text{auction}}^{\text{locked}},\; B_{\text{gatling}},\; B_{\text{gas}},\; B_{\text{free}},\; D,\; S_{\text{dead}},\; C_{\text{total}},\; \mathcal{I},\; E_t,\; P_{\text{obs}},\; b_{\text{obs}},\; h_t,\; \tilde{x}_t,\; \Theta_t,\; \Theta^{\text{anchor}},\; \mathcal{A}^{\text{CGDA}}_t,\; T_e\Big).$$

Accounting liabilities split cleanly across the two BNB-holding contracts:

$$\begin{aligned}
B_{\text{accounted}}^{\text{vault}} &\triangleq B_{\text{pending}} + B_{\text{rf}} + B_{\text{auction}}^{\text{free}} + B_{\text{auction}}^{\text{locked}} + B_{\text{gatling}} + B_{\text{gas}} \;\le\; \texttt{address(vault).balance}, \\
B_{\text{accounted}}^{\text{bank}} &\triangleq B_{\text{free}} = \texttt{floorReserveBNB} \;\le\; \texttt{address(creditBank).balance}.
\end{aligned}$$

Under Checks-Effects-Interactions (CEI), `fillBurnAuction` and `flashFillBurnAuction` clear `activeAuction.bnbPayout` before transferring `bnbPaid` externally. To avoid counting an in-flight `pendingOutflowWei` still sitting in `address(vault).balance` as forced tax inflow, `_syncTaxWithReservedOutflow(uint256 pendingOutflowWei)` (`NeuroQuantumFlapVaultV3.sol:966`) computes:

$$\begin{aligned}
B_{\text{avail}} &= \max\left(0,\; \texttt{address(vault).balance} - \texttt{pendingOutflowWei}\right), \\
\Delta B_{\text{forced}} &= \max\left(0,\; B_{\text{avail}} - B_{\text{accounted}}^{\text{vault}}\right), \\
\Delta &= B_{\text{pending}} + \Delta B_{\text{forced}}.
\end{aligned}$$

When gross Flap trading tax $\Delta > 0$ is synced under policy $\beta_{\text{burn}} = \texttt{burnSplitBps}/10{,}000 \in [0.50, 0.75]$, the vault first carves out the compile-time hard-capped **`20.00%` Protocol Research Fund** allocation (`RESEARCH_FUND_BPS = 2000`) into `researchFundReserveWei` and then routes the isolated **`80.00%` (`protocolNet`, $\Delta_{\text{net}}$)** across the four autonomous protocol chambers and two balance sheets:

$$\begin{aligned}
\texttt{researchFundAdded} &= \left\lfloor \frac{\texttt{RESEARCH\_FUND\_BPS}}{10{,}000} \Delta \right\rfloor = \left\lfloor \frac{2000}{10{,}000} \Delta \right\rfloor \quad (20.00\%\text{ of }\Delta), \\
\texttt{protocolNet} \;\; (\Delta_{\text{net}}) &= \Delta - \texttt{researchFundAdded} \quad (80.00\%\text{ of }\Delta), \\
\texttt{gasAdded} &= \min\left(\left\lfloor \frac{500}{10{,}000} \Delta_{\text{net}} \right\rfloor,\; \max\left(0,\; B_{\text{gas}}^{\max} - B_{\text{gas}}\right)\right) \quad (B_{\text{gas}}^{\max} = 0.05\text{ BNB}), \\
\texttt{burnShare} &= \left\lfloor \frac{\texttt{burnSplitBps}}{10{,}000} \Delta_{\text{net}} \right\rfloor \quad (\texttt{burnSplitBps} \in [5000, 7500]), \\
\texttt{auctionAdded} &= \left\lfloor \frac{4000}{10{,}000} \texttt{burnShare} \right\rfloor \quad (40.00\%\text{ of }\texttt{burnShare}\text{ to Chamber 1 CGDA}), \\
\texttt{gatlingAdded} &= \texttt{burnShare} - \texttt{auctionAdded} \quad (60.00\%\text{ of }\texttt{burnShare}\text{ to Chamber 2 buyback}), \\
\texttt{floorAdded} &= \texttt{protocolNet} - \texttt{gasAdded} - \texttt{burnShare} \quad (\text{forwarded via } \texttt{creditBank.depositFloorReserve()}).
\end{aligned}$$

Because every remainder is folded deterministically into `gatlingAdded` and `floorAdded`, exact wei-by-wei conservation holds with zero dust loss for every $\Delta \ge 0$:

$$\texttt{researchFundAdded} + \texttt{gasAdded} + \texttt{auctionAdded} + \texttt{gatlingAdded} + \texttt{floorAdded} = \Delta.$$

Furthermore, because `gasAdded <= floor(0.05 * protocolNet)` and `burnShare <= floor(0.75 * protocolNet)`, `floorAdded` always satisfies $\texttt{floorAdded} \ge 0.20\,\Delta_{\text{net}} = 0.16\,\Delta$ when Chamber 4 is unfilled, rising to $\texttt{floorAdded} \ge 0.25\,\Delta_{\text{net}} = 0.20\,\Delta$ once Chamber 4 hits its `0.05 BNB` cap (and strictly $\ge 1\text{ wei}$ for every $\Delta \ge 1\text{ wei}$ due to integer floor truncation).

**Table 1B: Exact Gross and `protocolNet` Allocation Schedule (`_syncTaxWithReservedOutflow`, `NeuroQuantumFlapVaultV3.sol:966`)**

| Destination | Share of `protocolNet` (`80.00%`) | Effective Share of Gross Tax $\Delta$ | Default (`burnSplitBps = 6500`) | Custody & Isolation Scope |
| :--- | :--- | :--- | :--- | :--- |
| **Protocol Research Fund** (`researchFundReserveWei`) | — *(carved first at gross layer)* | Fixed **`20.00%`** (`RESEARCH_FUND_BPS = 2000`, immutable) | **`20.00%`** of $\Delta$ | Dedicated to post-quantum cryptography research, formal verification, and protocol infrastructure maintenance; isolated on vault; settled via `settleResearchFund()` / `claimResearchFund(to)` |
| **Chamber 4 — Self-Funding Gas Tank** (`gasTankWei`) | `5.00%` until `0.05 BNB` cap; `0.00%` once full | **`4.00%`** unfilled; **`0.00%`** once `gasTankWei == 0.05 BNB` (`100%` overflows to Chamber 3) | **`4.00%`** unfilled / **`0.00%`** full | Bounded caller reimbursement for `pulseNeuralBurn`, `recycleStaleAuction`, and Stage 2 `pokeOracle` |
| **Chambers 1 & 2 — Yul Actor-Critic Neural Burn Engine** | `50.00%–75.00%` (`burnSplitBps ∈ [5000, 7500]`) | **`40.00%–60.00%`** of $\Delta$ | **`52.00%`** of $\Delta$ (`65.00%` of `protocolNet`) | Dynamically adjusted by `YulActorCriticBrain` across 40/60 CGDA and recursive buyback chambers |
| ↳ *Chamber 1 — CGDA Flash-Burn Auction* (`auctionFreeWei`) | `20.00%–30.00%` (`40.00%` of `burnShare`) | **`16.00%–24.00%`** of $\Delta$ | **`20.80%`** of $\Delta$ | Padé `[4/4]` Dutch burn auction + zero-capital `flashFillBurnAuction` |
| ↳ *Chamber 2 — Recursive Neural Gatling Buyback-Burn* (`gatlingReserveWei`) | `30.00%–45.00%` (`60.00%` of `burnShare`) | **`24.00%–36.00%`** of $\Delta$ | **`31.20%`** of $\Delta$ | Multi-round buyback-and-burn across Flap Curve, PancakeSwap V2, and PancakeSwap V3 |
| **Chamber 3 — Zero-Liquidation Monotonic Floor Credit Bank** (`floorReserveBNB`) | `20.00%–45.00%` unfilled; `25.00%–50.00%` full (`protocolNet - gasAdded - burnShare`) | **`16.00%–36.00%`** unfilled; **`20.00%–40.00%`** when Gas Tank is full (`0.05 BNB`) | **`24.00%`** unfilled / **`28.00%`** full | Physically segregated on `SynapseFloorCreditBank` (`owner = 0x0`); `0.5%` loan origination fees are `100%` exempt from the `20.00%` Research Fund allocation |

**Protocol Research Fund Settlement and Bidirectional Isolation (`NeuroQuantumFlapVaultV3.sol:467-497`):** The Protocol Research Fund exists solely to sustain ongoing post-quantum cryptography research, formal verification, and protocol infrastructure maintenance under a compile-time hard cap (`RESEARCH_FUND_BPS = 2000`) that cannot be raised after deployment. `VaultConfig.researchTreasury` is required to be non-zero in the constructor (`ZeroAddress()` otherwise), and accrued allocations accumulate in `researchFundReserveWei` (tracked cumulatively by `stats.totalResearchFundAccruedWei` and `stats.totalResearchFundSettledWei` and surfaced in `SynapseUISchema.buildTelemetry()`). Three narrow entrypoints manage settlement and beneficiary rotation:
- `settleResearchFund()` (`L467`, permissionless, `nonReentrant`, `onlyBound`): invokes `_syncTaxWithReservedOutflow(0)`, reverts `NothingToClaim()` if `researchFundReserveWei == 0`, sets `researchFundReserveWei = 0` prior to external transfer (CEI), increments `stats.totalResearchFundSettledWei`, sends exact `paid` BNB to `researchTreasury`, and emits `ResearchFundSettled(msg.sender, researchTreasury, paid)`.
- `claimResearchFund(address payable to)` (`L472`, `researchTreasury` only, `nonReentrant`, `onlyBound`): enforces `msg.sender == researchTreasury` (`OnlyResearchTreasury()`) and `to != address(0)` (`ZeroAddress()`), then runs the identical CEI settlement flow directly to `to`.
- `setResearchTreasury(address newTreasury)` (`L479`, `researchTreasury` only, `nonReentrant`): enforces `msg.sender == researchTreasury` and `newTreasury != address(0)`, updates `researchTreasury`, and emits `ResearchTreasuryUpdated(oldTreasury, newTreasury)`.

Isolation is bidirectional and enforced at the contract boundary: (i) `researchTreasury` has zero privilege to touch the `80.00%` `protocolNet` chambers (`auctionFreeWei`, `gatlingReserveWei`, `gasTankWei`), `YulActorCriticBrain`, `DualPQHookeVerifier`, or `SynapseFloorCreditBank` (`floorReserveBNB`, locked user collateral, and `0.5%` loan origination fees); (ii) conversely, `pulseNeuralBurn`, `fillBurnAuction`, `flashFillBurnAuction`, `recycleStaleAuction`, and `pokeOracle` never read or debit `researchFundReserveWei`; (iii) `SynapseFloorCreditBank` origination fees (`0.5%`) flow `80%+` into `floorReserveBNB` and up to `20%` into `gasTankWei` (overflowing back to `floorReserveBNB`) with zero Research Fund deduction; and (iv) CEI zeroing plus `_reentrancyLock == 2` blocks malicious reentrant `researchTreasury` contracts attempting to reenter `settleResearchFund()`, `claimResearchFund()`, or `setResearchTreasury()` (`Reentrancy()`, selector `0xab143c06`).

Cross-contract accounting conservation holds across all four Vault-CreditBank interfaces:
1. **Vault to CreditBank (`depositFloorReserve`, `SynapseFloorCreditBank.sol:187`):** Forwards $\Delta B_{\text{free}} \ge 0.20\,\Delta_{\text{net}} = 0.16\,\Delta > 0$ ($\ge 0.25\,\Delta_{\text{net}} = 0.20\,\Delta$ once Gas Tank is full) on tax sync and any `depositGasTank` overflow above `0.05 BNB`, increasing `address(creditBank).balance` and `floorReserveBNB` by the exact same wei amount.
2. **Vault to CreditBank (`ratchetObservedBurnTax`, `L192`, `onlyVault`):** Monotonically raises `creditBank.observedBurnTaxBps` whenever vault burns detect a higher effective burn tax.
3. **CreditBank to Vault (`gasTankRoom` / `depositGasTank`, `NeuroQuantumFlapVaultV3.sol:423-444`):** Routes up to $20\%$ of the $0.5\%$ origination fee (100% exempt from the Protocol Research Fund allocation) into `gasTankWei` up to `MAX_GAS_TANK_WEI`; any overflow routes directly back to `creditBank.depositFloorReserve()`.
4. **CreditBank to Vault (`onCreditBankEvent`, `L446-L459`, `onlyCreditBank`):** Feeds floor-accretion rewards (`sourceEngine = 3` on debt borrowing with principal `>= MIN_BRAIN_SIGNAL_PRINCIPAL_WEI = 0.005 BNB`; `sourceEngine = 4` on `defaultAndBurn`) and realized `floorDeltaBps` into `YulActorCriticBrain.evolveAndInferWithFloor`, and opens a waiting CGDA lot after a default if no auction is active and `auctionFreeWei >= MIN_AUCTION_LOT_WEI`. Both `_openDebtLoan` (`SynapseFloorCreditBank.sol:400`) and `defaultAndBurn` (`L531`) wrap `onCreditBankEvent` in `try/catch` so non-critical companion signaling can never block loan origination or permissionless default settlement.

Setup binding is strictly one-time: `bootstrapper` invokes `brain.bindVault(vault)` (`YulActorCriticBrain.sol:153`), `creditBank.bindVaultAndToken(vault, token)` (`SynapseFloorCreditBank.sol:164`), and `vault.bindToken(token)` (`NeuroQuantumFlapVaultV3.sol:395`) once each, after which `bootstrapper` holds zero permissions across all five contracts.

### 3.4 Two-Stage Cross-Block Geometric EMA Oracle and Stage-2 Maintenance

In `_updatePriceOracle(uint256 spot)` (`NeuroQuantumFlapVaultV3.sol:1031`, delegating pure arithmetic to `SynapseUISchema.computeOracleStep` at `contracts/lib/SynapseSchemaLib.sol:409`, `_stepEmaWithObs` at `L440`, and `_geometricCatchup` at `L474`), price updates are gated to at most once per block (`block.number > lastOracleBlock`). On each new block, the oracle first computes the conservative single-step EMA:

$$P_{\text{clamp}} = \mathrm{clip}_{[0.80\, E_t,\; 1.20\, E_t]}(P_{\text{spot}}), \qquad E^{\text{base}}_{t+1} = \left\lfloor \frac{3 E_t + P_{\text{clamp}}}{4} \right\rfloor \qquad \left(\left|\frac{E^{\text{base}}_{t+1} - E_t}{E_t}\right| \le 5\%\right).$$

To close oracle lag during genuine sustained repricings without creating a single-block or multi-block flash-loan bypass, V3 maintains a bounded cross-block confirmation window `(emaObsSpotWei, emaObsBlock)` parameterized by `MIN_CONFIRM_BLOCKS = 6`, `MAX_OBS_AGE_BLOCKS = 32`, and `MAX_STAGE2_STEPS = 4` whenever $|P_{\text{spot}} - E_t| \ge 0.10\, E_t$:

1. **Stage 1 (Observation Stamp and Staleness Reset):** Let $\mathrm{up} \triangleq (P_{\text{spot}} > E_t)$, $\mathrm{fresh} \triangleq (b_{\text{obs}} > 0) \wedge (\texttt{block.number} \le b_{\text{obs}} + 32)$, and $\mathrm{sameDir} \triangleq \mathrm{fresh} \wedge ((\mathrm{up} \wedge P_{\text{obs}} > E_t) \vee (\neg\mathrm{up} \wedge P_{\text{obs}} < E_t))$. If $\neg\mathrm{sameDir}$ (including when a prior observation has aged past `MAX_OBS_AGE_BLOCKS = 32` blocks), the oracle stamps $P_{\text{obs}} \leftarrow P_{\text{spot}}$ and $b_{\text{obs}} \leftarrow \texttt{block.number}$, keeping $E_{t+1} = E^{\text{base}}_{t+1}$ (at most a $\pm 5\%$ shift).
2. **Stage 2 (Cross-Block Geometric Catch-Up and Mandatory Anchor Clear):** If $\mathrm{sameDir}$ and $\texttt{block.number} \ge b_{\text{obs}} + 6$, the oracle forms the conservative two-block anchor:
   $$P_{\text{confirmed}} = \begin{cases} \min\left(P_{\text{spot}},\; P_{\text{obs}}\right), & \text{if } P_{\text{spot}} > E_t, \\ \max\left(P_{\text{spot}},\; P_{\text{obs}}\right), & \text{if } P_{\text{spot}} < E_t, \end{cases}$$
   applies at most `MAX_STAGE2_STEPS = 4` geometric $5\%$ compounding steps toward $P_{\text{confirmed}}$ (`* 10500 / 10000` upward, `* 9500 / 10000` downward, halting immediately upon reaching $P_{\text{confirmed}}$), **clears both `emaObsSpotWei = 0` and `emaObsBlock = 0`**, and returns `stage2Confirmed = true`. Clearing the observation anchor after Stage 2 prevents an attacker from chaining consecutive Stage 2 jumps without paying for a new 6-block confirmation window.
3. **Noise Reset and Pre-Tx `prevEma` Lock:** Whenever $|P_{\text{spot}} - E_t| < 0.10\, E_t$, both $b_{\text{obs}}$ and $P_{\text{obs}}$ clear to `0`. Additionally, `pulseNeuralBurn` (`NeuroQuantumFlapVaultV3.sol:678`), `openBurnAuction` (`L793`), and `recycleStaleAuction` (`L818`) all snapshot `prevEma = emaPriceWei` prior to calling `_updatePriceOracle(spot)` and compute same-transaction slippage floors and opening auction parameters from `prevEma`, preventing a same-tx oracle update from relaxing execution bounds.

**Proposition 3.1 (Single-Block Flash-Loan Immunity, Stale-Anchor Expiry, and Multi-Block Trend Convergence).** *Under `_updatePriceOracle` (`NeuroQuantumFlapVaultV3.sol:1031`, `SynapseSchemaLib.sol:409-491`):*
1. *(Single-Block and Sub-6-Block Manipulation Bound):* *For any distortion $P_{\text{spot}} \in (0, \infty)$ injected by $\mathcal{A}_1$ in block $b$ without a fresh same-direction observation stamped in $[b - 32,\; b - 6]$, the EMA moves by at most $\pm 5\%$ ($0.95\, E_t \le E_{t+1} \le 1.05\, E_t$). Even if an honest earlier observation $P_{\text{obs}}$ exists in $[b - 32,\; b - 6]$, an upward spike $P_{\text{spot}} \gg P_{\text{obs}}$ cannot pull $P_{\text{confirmed}} = \min(P_{\text{spot}}, P_{\text{obs}})$ above $P_{\text{obs}}$ (and symmetrically for downward spikes via $\max(P_{\text{spot}}, P_{\text{obs}})$). Observations older than `32` blocks expire automatically, and clearing `(emaObsSpotWei, emaObsBlock)` immediately after Stage 2 blocks chained jumps.*
2. *(Bounded Geometric Catch-Up Speed):* *Under a sustained spot shift, each 6-block Stage 2 confirmation advances $E_t$ by at most $1.05^4 \approx 1.215506\times$ upward (`+21.55%`) or $0.95^4 \approx 0.814506\times$ downward (`-18.55%`). A sustained `+54%` move converges exactly (`0 bps` residual) in `2` Stage 2 confirmation rounds (`4` total transactions over `14` blocks, versus `15` transactions to reach `1%` tolerance under single-stage $\pm 5\%$ clamping).*

*Proof.* (1) At most one update executes per block (`block.number <= lastOracleBlock` returns early). Stage 2 requires `obsBlk > 0`, `block.number <= obsBlk + 32`, `block.number >= obsBlk + 6`, and same direction; otherwise only the baseline $\pm 5\%$ step runs. When Stage 2 fires, upward monotonicity of $\min(P_{\text{spot}}, P_{\text{obs}}) \le P_{\text{obs}}$ and downward monotonicity of $\max(P_{\text{spot}}, P_{\text{obs}}) \ge P_{\text{obs}}$ prevent block-$b$ manipulation from exceeding the earlier block's price, and resetting `nextObsSpot = 0; nextObsBlk = 0` enforces a fresh 6-block delay before another Stage 2 step. (2) Four integer iterations of `* 10500 / 10000` (resp. `* 9500 / 10000`) yield factors $1.05^4 = 1.21550625$ and $0.95^4 = 0.81450625$, halting early at $P_{\text{confirmed}}$. Combining Stage 1's $1.05\times$ step and Stage 2's $1.215506\times$ step yields $1.276\times$ per round ($1.276^2 = 1.629 > 1.54$), closing a `+54%` move cleanly in two confirmation rounds. $\square$

To sustain oracle liveness without creating a self-poking profit vector, `pokeOracle()` (`NeuroQuantumFlapVaultV3.sol:509-536`) reimburses permissionless callers strictly from Chamber 4 (`gasTankWei`) at **`100%` of bounded actual gas** (`pctMult = 100`, `_reimburseFromGasTankOnly(gasStart, 45_000, MAX_POKE_REIMBURSE_WEI, 100)`, `L1148`), capped at `MAX_POKE_REIMBURSE_WEI = 0.0005 BNB`, only when all five gates hold: (i) $|P_{\text{spot}} - E_{\text{before}}| \ge 0.15\, E_{\text{before}}$, (ii) `block.number > lastOracleBlock`, (iii) `lastPaidPokeBlock == 0 || block.number >= lastPaidPokeBlock + 20` (`POKE_PAID_COOLDOWN_BLOCKS = 20`), (iv) `gasTankWei > 0`, and (v) `stage2Confirmed == true` with `newEmaPriceWei` strictly different from `emaBefore`.

### 3.5 Dual-Venue Graduation Routing: Flap Curve, PancakeSwap V2, and PancakeSwap V3

`NeuroQuantumFlapVaultV3` models execution venues via `enum DexVenue { FLAP_CURVE, PANCAKE_V2, PANCAKE_V3 }` (`L86-L90`) and delegates read-only venue discovery and pricing to `SynapseUISchema.resolveVenueAndPrice` (`contracts/lib/SynapseSchemaLib.sol:237-292`):

1. **Pre-Graduation (`status` not equal to `TokenStatus.DEX`):** Routes exclusively to `FLAP_CURVE` using Flap Portal (`0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0`) `getTokenV8` / `getTokenV5` prices and `swapExactInput`. Dust PancakeSwap pairs deployed prior to graduation are ignored.
2. **PancakeSwap V2 Graduation (`PANCAKE_V2`):** When Flap Portal reports `status == TokenStatus.DEX` and PancakeSwap V2 Factory (`0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73`) returns a non-empty pair matching `portalPool` (or `portalPool == 0x0000000000000000000000000000000000000000`), the vault latches `graduatedVenue = PANCAKE_V2` and routes via PancakeSwap V2 Router (`0x10ED43C718714eb63d5aA57B78B54704E256024E`). Non-Flap fallback requires `resWbnb >= MIN_FALLBACK_DEX_WBNB = 0.1 BNB`.
3. **PancakeSwap V3 Graduation (`PANCAKE_V3`):** When `status == TokenStatus.DEX` and `portalPool` is a deployed V3 pool contract, `_readPancakeV3Pool` (`SynapseSchemaLib.sol:362-407`) executes four return-bomb-safe Yul checks before accepting the pool:
   - Exact `(token0, token1)` match with `(token, WBNB)` or `(WBNB, token)` and non-zero `fee()` (`_readV3MatchAndFee`, `L334`).
   - Canonical factory check against PancakeSwap V3 Factory (`0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865`): `v3Factory.getPool(tok, wbnb, feeTier) == pool` (`0x1698ee82`), rejecting spoofed pool contracts.
   - Non-zero active liquidity check during unlatched graduation detection (`requireLiquidity == true`): `pool.liquidity() > 0` (`0x1a686502`).
   - Canonical V3 tick-range guard on `slot0()` (`0x3850c7bd`): `MIN_SQRT_RATIO <= sqrtPriceX96 <= MAX_SQRT_RATIO` (`4295128739` to `1461446703485210103287273052203988822378723970342`), rejecting out-of-range `sqrtPriceX96` values before calling `SynapseMathLib.priceFromSqrtPriceX96`.
   Upon first pulse, `_syncAndDetectVenue` (`NeuroQuantumFlapVaultV3.sol:1225`) latches `graduatedLatched = true`, `graduatedVenue = PANCAKE_V3`, `graduatedV3Pool = v3Pool`, and `graduatedV3Fee = v3Fee`.

During `PANCAKE_V3` buybacks (`_swapOnPancakeV3`, `NeuroQuantumFlapVaultV3.sol:1302-1354`), the vault snapshots `wbnbBefore`, wraps `bnbIn` via `WBNB.deposit()` (`0xd0e30db0`), approves PancakeSwap V3 SmartRouter (`0x13f4EA83D0bd40E75C8222255bc855a974568Dd4`), executes `exactInputSingle` (`0x04e45aaf`) with `(tokenIn = WBNB, tokenOut = token, fee = graduatedV3Fee, recipient = address(this), amountIn = bnbIn, amountOutMinimum = 1, sqrtPriceLimitX96 = 0)`, **clears router WBNB allowance back to `0`**, and if any residual WBNB remains (`wbnbAfter > wbnbBefore`), unwraps it via `WBNB.withdraw(residual)` (`0x2e1a7d4d`), restores `pendingTaxWei`, credits the refunded BNB directly back into `gatlingReserveWei`, and records exact `actualSpent`. Aggregate slippage enforcement checks output against `refPrice = min(prevEma, preSpot)` incorporating the V3 fee tier `(graduatedV3Fee + 99) / 100` bps alongside `_observedBuyTaxBps` and `antiMevMaxSlippageBps`, then burns 100% of acquired tokens via `_burnTokens`.

**Proposition 3.2 (Overflow-Free 256-Bit Fixed-Point V3 Price Conversion).** *For every `uint160` value $s = \texttt{sqrtPriceX96} \in [0, 2^{160} - 1]$ (and in particular every valid V3 pool value $s \in [\texttt{MIN\_SQRT\_RATIO}, \texttt{MAX\_SQRT\_RATIO}]$) and token ordering flag $\texttt{tokenIsToken0} \in \{\text{false}, \text{true}\}$, `SynapseMathLib.priceFromSqrtPriceX96(s, tokenIsToken0)` (`contracts/lib/SynapseMathLib.sol:68-96`) executes without 256-bit arithmetic overflow and computes the WBNB-per-token spot price scaled by $\mathrm{WAD} = 10^{18}$:*
- *If `tokenIsToken0 == true` (`token0 = token`, `token1 = WBNB`):*
  - *For $1 \le s \le 2^{128} - 1$, $s^2 < 2^{256}$ fits in one word; the 512-bit product $(p_1, p_0) = s^2 \cdot 10^{18}$ is formed via exact Chinese Remainder `mulmod` (`mm = mulmod(sq, 1e18, 2^256 - 1)`, $p_1 = \mathrm{mm} - p_0 - \mathbf{1}_{\mathrm{mm} < p_0}$), yielding exact $\lfloor s^2 \cdot 10^{18} / 2^{192} \rfloor = (p_1 \ll 64) \mid (p_0 \gg 192)$.*
  - *For $2^{128} \le s \le 2^{160} - 1$, the 512-bit square $(p_1, p_0) = s^2$ is shifted right by $128$ bits to $\mathrm{hi} = (p_1 \ll 128) \mid (p_0 \gg 128) = \lfloor s^2 / 2^{128} \rfloor < 2^{192}$. Since $\mathrm{hi} \cdot 10^{18} < 2^{192} \cdot 2^{60} = 2^{252} < 2^{256}$, `shr(64, mul(hi, 1e18))` never overflows and matches $\lfloor s^2 \cdot 10^{18} / 2^{192} \rfloor$ within $1$ wei.*
- *If `tokenIsToken0 == false` (`token0 = WBNB`, `token1 = token`):* *The constant $Q_{192} \cdot 10^{18} = 2^{192} \cdot 10^{18} < 2^{252} < 2^{256}$. For $s > 2^{128} - 1$, $s^2 \ge 2^{256} > 2^{192} \cdot 10^{18}$, so the exact integer quotient $\lfloor 2^{192} \cdot 10^{18} / s^2 \rfloor$ is identically `0` (returned directly); for $1 \le s \le 2^{128} - 1$, `s * s` fits in 256 bits and `Q192_WAD / (s * s)` is exact.* $\square$

---

## 4. In-EVM Bit-Packed `INT16` Yul Actor-Critic Engine, Regime Telemetry, and Experience Replay

`YulActorCriticBrain` (`contracts/YulActorCriticBrain.sol`) executes neural forward passes, bounded online TD(0) updates, 5-regime classification, and circular experience replay logging inside the EVM using inline Yul and signed Q12 fixed-point arithmetic ($Q_{12} = 4096$).

### 4.1 Eight-Dimensional Market Tensor and Dual-Path Input Filter

On each vault cycle, `NeuroQuantumFlapVaultV3._buildMarketTensor` (`NeuroQuantumFlapVaultV3.sol:1052`, delegating to `SynapseUISchema.computeMarketTensor` at `SynapseSchemaLib.sol:493`) constructs an 8-element `int16` observation vector $x_t \in [-4096, 4096]^8$:

| Index | Observable | On-Chain Computation (`SynapseSchemaLib.sol:493`) | Function in Policy |
| :--- | :--- | :--- | :--- |
| $x_{t,0}$ | `spotVsTwapDev` | `signedRelDevQ12(spot, emaPriceWei)` | Detects spot rallies versus drawdowns |
| $x_{t,1}$ | `realizedVol` | EWMA absolute deviation `_ewmaVolQ12` ($3/4\text{ old} + 1/4\text{ new}$) | Measures short-horizon volatility |
| $x_{t,2}$ | `sellShock` | Asymmetric downside shock accumulator `_sellShockEmaQ12` | Triggers up to $3\times$ buyback escalation |
| $x_{t,3}$ | `treasuryPressure` | $\min(4096,\; (B_{\text{gatling}} + B_{\text{auction}}^{\text{free}}) \cdot 4096 / 0.25\text{ BNB})$ | Tracks accumulated chamber reserves |
| $x_{t,4}$ | `burnProgress` | $\min(4096,\; (S_{\text{init}} - S_{\text{circ}}) \cdot 4096 / S_{\text{init}})$ | Tracks cumulative supply contraction |
| $x_{t,5}$ | `floorRatio` | $\min(4096,\; P_{\text{floor}} \cdot 4096 / P_{\text{spot}})$ | Measures spot proximity to vault floor |
| $x_{t,6}$ | `priceAccel` | `signedRelDevQ12(spot, _prevSpotPriceWei)` | Measures block-to-block acceleration |
| $x_{t,7}$ | `auctionFillLatency` | $\mathrm{clip}_{[-4096, 4096]}\big((\texttt{lastAuctionFillBlocks} - 15) \cdot 160\big)$ | Measures searcher fill speed |

On both the evolving path (`block.number >= lastBlk + MIN_EVOLVE_BLOCKS`) and the cooldown fast path (`block.number < lastBlk + MIN_EVOLVE_BLOCKS`), raw inputs $x_t$ pass through `_computeSmoothedFeaturesPure` (`YulActorCriticBrain.sol:750`) relative to persisted `_xEma` (writing back to storage only on the evolving path and running read-only on the cooldown path):

$$\begin{aligned}
\hat{x}_{t,i} &= \mathrm{clip}_{[-4096, 4096]}(x_{t,i}), \\
x^{\text{step}}_{t,i} &= \tilde{x}_{t-1,i} + \mathrm{clip}_{[-1024, 1024]}\left(\hat{x}_{t,i} - \tilde{x}_{t-1,i}\right), \\
\tilde{x}_{t,i} &= \mathrm{sdiv}\left(\tilde{x}_{t-1,i} + x^{\text{step}}_{t,i},\; 2\right).
\end{aligned}$$

Filtering both paths bounds intra-block flash-loan input displacement to $|\tilde{x}_{t,i} - \tilde{x}_{t-1,i}| \le 512$ ($0.125$ in Q12) even when weight updates are skipped.

### 4.2 Recurrent Network and Fixed Output Bounds

For each hidden unit $j \in \{0, \dots, 15\}$, Layer 1 computes an affine projection with LeakyReLU ($\kappa = 1/4$) followed by a GRU-lite exponential state update ($\alpha_h = 3/4$), preserving $h_{t-1}$ in memory for time-aligned TD(0) before writing $h_t$:

$$\begin{aligned}
z_{t,j} &= b_{1,j} + \mathrm{sdiv}\left(\sum_{i=0}^{7} W_{1,i,j}\, \tilde{x}_{t,i},\; 4096\right), \qquad \phi(z_{t,j}) = \begin{cases} z_{t,j}, & z_{t,j} \ge 0, \\ \mathrm{sdiv}(z_{t,j}, 4), & z_{t,j} < 0, \end{cases} \\
h_{t,j} &= \mathrm{clip}_{[-16384, 16384]}\left(\mathrm{sdiv}\left(3\,\phi(z_{t,j}) + h_{t-1,j},\; 4\right)\right).
\end{aligned}$$

Layer 2 evaluates five linear heads $k \in \{0, \dots, 4\}$:

$$y_{t,k} = b_{2,k} + \mathrm{sdiv}\left(\sum_{j=0}^{15} W_{2,k,j}\, h_{t,j},\; 4096\right).$$

Heads $k \in \{0, 1, 2, 3\}$ pass through immutable hard-bound projection $\Pi_{\mathcal{C}}$, clamping each logit to $[-4096, 4096]$ before affine scaling:

| Head ($k$) | Policy Parameter | Allowed Interval $[\underline{c}_k, \overline{c}_k]$ | Integer Projection |
| :--- | :--- | :--- | :--- |
| $k = 0$ | `burnSplitBps` | $[5000, 7500]$ ($50.0\%$ to $75.0\%$ of `protocolNet`; $40.0\%$ to $60.0\%$ of gross $\Delta$) | $5000 + \lfloor (y_0^{\text{clamped}} + 4096) \cdot 2500 / 8192 \rfloor$ |
| $k = 1$ | `auctionDecayLambdaBps` | $[15, 200]$ ($0.15\%$ to $2.00\%$/block) | $15 + \lfloor (y_1^{\text{clamped}} + 4096) \cdot 185 / 8192 \rfloor$ |
| $k = 2$ | `surgeAggressionBps` | $[10000, 30000]$ ($1.0\times$ to $3.0\times$) | $10000 + \lfloor (y_2^{\text{clamped}} + 4096) \cdot 20000 / 8192 \rfloor$ |
| $k = 3$ | `antiMevMaxSlippageBps` | $[100, 1200]$ ($1.0\%$ to $12.0\%$) | $100 + \lfloor (y_3^{\text{clamped}} + 4096) \cdot 1100 / 8192 \rfloor$ |

Head $k = 4$ produces the Critic estimate $V(s_t) = \mathrm{clip}_{[-16384, 16384]}(y_{t,4})$.

### 4.3 Bit-Packed `INT16` Storage Layout, Regime Telemetry, and 8-Epoch Replay Ring

Under EIP-2929, state reads and writes dominate gas cost. `YulActorCriticBrain` preserves its exact 23-slot core neural layout in slots `0..22` (packing 16 signed two's-complement `int16` lanes per 256-bit slot and addressing all Yul reads/writes via symbolic `.slot`), and appends V3 observability metadata and an 8-epoch circular experience replay ring in slots `23..31`:

```text
EVM Storage Layout of YulActorCriticBrain (Slots 0..31)
---------------------------------------------------------------------------------------------
Slot  0.. 7 : _w1[0..7]       | 8 slots x 16 int16 = 128 weights (W1[i][0..15])
Slot      8 : _b1             | 1 slot  x 16 int16 =  16 hidden biases (b1[0..15])
Slot  9..13 : _w2[0..4]       | 5 slots x 16 int16 =  80 output weights (4 Actor + 1 Critic)
Slot     14 : _b2             | bits[  0.. 79]: 5 int16 output biases b2[0..4]
                              | bits[ 80.. 95]: int16  lastVQ12      (V(s_{t-1}))
                              | bits[ 96..143]: uint48 lastEvolveBlk (block-gate cursor)
                              | bits[144..191]: uint48 epoch         (monotonic RL epoch)
Slot     15 : _hPrev          | 1 slot  x 16 int16 =  16 recurrent hidden states h_{t-1}
Slot     16 : _xEma           | bits[  0..127]: 8 int16 EMA features | bit[128]: initialized
Slot 17..21 : _w2Anchor[0..4] | 5 slots x 16 int16 =  Dual-PQ anchor weights
Slot     22 : _b2Anchor       | lower 80 bits      =  Dual-PQ anchor biases
Slot     23 : metadata        | address vault (160b) | bool vaultBound (8b)
                              | uint8 replayCursor (8b) | uint8 lastRegimeCode (8b)
Slot 24..31 : _replayRing[0..7]| 8 circular single-slot packed ReplayEntry words (208 bits used)
---------------------------------------------------------------------------------------------
synapseHash() commitment = keccak256(slots[0..13] || (slot[14] & (2^80 - 1)))  [480 bytes]
```

Each evolution call (`evolveAndInferWithFloor`, `YulActorCriticBrain.sol:308`) classifies the smoothed state and policy output via `_classifyRegime` (`L405-L433`) in strict precedence order, logs one packed `ReplayEntry` word (containing the full 48-bit `uint48 epoch`) into `_replayRing[replayCursor]` (`1 SSTORE`, advancing `(replayCursor + 1) & 7`), and emits `NeuralDecisionTelemetry`:

**On-Chain Regime Classifier (`YulActorCriticBrain._classifyRegime`, `L405-L433`):**

| Priority | Code | Label (`regimeLabelFor`) | Deterministic On-Chain Trigger Condition |
| :---: | :---: | :--- | :--- |
| 1 | `3` | `MEV_LOCKDOWN` | `antiMevMaxSlippageBps <= 300 && (x1 >= 1200 \|\| x6 >= 1200)` |
| 2 | `2` | `ANTI_DUMP_SURGE` | `surgeAggressionBps >= 15000 && (x2 >= 800 \|\| x0 <= -400)` |
| 3 | `4` | `DRY_CONSERVE` | `auctionDecayLambdaBps >= 100 && (x7 >= 400 \|\| x3 <= 800)` |
| 4 | `1` | `BULL_OVERDRIVE` | `burnSplitBps >= 6600 && (x0 >= 400 \|\| x6 >= 400)` |
| 5 | `0` | `BALANCED` | Default equilibrium regime when conditions 1 to 4 do not fire |

**Single-Slot Bit Packing of `_replayRing[i]` (`YulActorCriticBrain._recordReplayAndEmitTelemetry`, `L370-L403`):**

| Bit Slice | Width | Field in `ReplayEntry` | Description |
| :--- | ---: | :--- | :--- |
| `[0..39]` | `40 b` | `uint40 blockNum` | BSC execution block number |
| `[40..87]` | `48 b` | `uint48 epoch` | Full 48-bit monotonic evolution epoch (zero wraparound) |
| `[88..95]` | `8 b` | `uint8 regimeCode` | Classified regime code (`0..4`) |
| `[96..111]` | `16 b` | `int16 rewardQ12` | Clamped Q12 evolution reward (`[-4096, 4096]`) |
| `[112..127]` | `16 b` | `int16 criticVQ12` | Critic state-value estimate $V(s_t)$ |
| `[128..143]` | `16 b` | `uint16 burnSplitBps` | Active burn split output (`[5000, 7500]`) |
| `[144..159]` | `16 b` | `uint16 surgeBps` | Active surge multiplier (`[10000, 30000]`) |
| `[160..175]` | `16 b` | `uint16 slipBps` | Active anti-MEV slippage ceiling (`[100, 1200]`) |
| `[176..191]` | `16 b` | `uint16 lambdaBps` | Active CGDA decay rate (`[15, 200]`) |
| `[192..207]` | `16 b` | `int16 floorDeltaBps` | Realized floor backing delta in basis points |

Block explorers and off-chain indexers inspect live state directly via two view functions without replaying historical logs: `currentRegimeTelemetry()` (`L209-L240`), returning `(regimeCode, regimeLabel, currentEpoch, lastCriticVQ12, lastPolicy, currentSynapseHash)`, and `getReplayHistory()` (`L243-L248`), returning all 8 unpacked `ReplayEntry` structs and the next write index `replayCursor`.

**Proposition 4.1 (Absence of Intermediate Overflow in 256-Bit Signed Yul Arithmetic).** *For all box-constrained weights $|w_{ij}| \le 8192 = 2^{13}$, arbitrary `int16` inputs $|x_{t,i}| \le 32768 = 2^{15}$ (or filtered $|\tilde{x}_{t,i}| \le 2^{12}$), and clamped hidden states $|h_{t,j}| \le 16384 = 2^{14}$, every intermediate product and sum in `YulActorCriticBrain` remains within $[-2^{32}, 2^{32}] \subset [-2^{255}, 2^{255} - 1]$.*

*Proof.* In Layer 1, $|W_{1,i,j} x_{t,i}| \le 2^{13} \cdot 2^{15} = 2^{28}$, so the 8-term inner product satisfies $|\mathrm{acc}| \le 2^{31}$. Dividing by $4096$ leaves magnitude $\le 2^{19}$, adding $|b_{1,j}| \le 2^{13}$ gives $|z_{t,j}| < 2^{20}$, and clamping restores $|h_{t,j}| \le 2^{14}$. In Layer 2, $|W_{2,k,j} h_{t,j}| \le 2^{13} \cdot 2^{14} = 2^{27}$, so the 16-term sum satisfies $|\mathrm{sum}| \le 2^{31}$ and $|y_{t,k}| < 2^{20}$. In TD(0) updates, $|\tilde{\delta}_t \cdot h_{t-1,j}| \le 2^{10} \cdot 2^{14} = 2^{24}$. Every intermediate fits in 33 signed bits. $\square$

### 4.4 Bounded Online TD(0) with Time-Aligned Eligibility and Trust-Region Control

The on-chain reward combines verifiable floor-price growth, burn yield, and slippage penalty (`SynapseUISchema.computeBurnRewardAndFloorDelta`, `SynapseSchemaLib.sol:520`):

$$R_t = \mathrm{clip}_{[-4096, 4096]}\left(\alpha \cdot \Delta P_{\text{floor}, t} + \beta \cdot \eta_{\text{burn}, t} - \gamma_{\text{slip}} \cdot L_{\text{slip}, t}\right),$$

producing the Huber-clipped one-step TD(0) error ($\gamma = 7/8 = 0.875$) [Sutton & Barto, 2018]:

$$\delta_t = R_t + \mathrm{sdiv}\left(7\, V(s_t),\; 8\right) - V(s_{t-1}), \qquad \tilde{\delta}_t = \mathrm{clip}_{[-1024, 1024]}(\delta_t).$$

Online updates rotate across output head $k^* = \text{epoch} \bmod 5$ (limiting each epoch to warm `SSTORE`s on `_xEma`, `_hPrev`, `_w2[k*]`, `_b2`, and one ring slot) with three numerical controls:
1. **Pre-transition eligibility:** The semi-gradient uses $h_{t-1}$ read prior to overwriting Slot 15: $g_{k^*, j}^{(t)} = \mathrm{sdiv}(\tilde{\delta}_t \cdot h_{t-1, j},\; 65536)$.
2. **Odd-symmetric `sdiv`:** All fixed-point divisions use EVM `sdiv(v, 2^p)` rather than `sar(p, v)`. Because `sar` rounds toward $-\infty$, any symmetric zero-mean variable $v$ satisfies $\mathrm{sar}(p, +m) + \mathrm{sar}(p, -m) = -1$ whenever $2^p \nmid m$, causing negative bias $-\frac{1}{2}\Pr(2^p \nmid v) < 0$. By contrast, `sdiv` truncates symmetrically toward zero ($\mathrm{sdiv}(-v, 2^p) = -\mathrm{sdiv}(v, 2^p)$), yielding $\mathbb{E}[\mathrm{sdiv}(v, 2^p)] = 0$.
3. **Critic-Actor trust-region separation:** The Critic head ($k^* = 4$) updates inside $[-8192, +8192]$, while the four Actor heads ($k^* \in \{0, 1, 2, 3\}$) remain bounded around their Dual-PQ anchor parameters ($\Delta_{\text{anchor}} = 256$ for weights, $\Delta_{\text{anchor}}^{\text{bias}} = 192$ for biases) with an L2 elastic pull ($\tau_{\text{L2}} = 16$) and sign inversion on slippage head $k = 3$:

$$\begin{aligned}
w_{4,j}^{(t+1)} &= \mathrm{clip}_{[-8192, 8192]}\left(w_{4,j}^{(t)} + \mathrm{clip}_{[-16, 16]}\left(g_{4,j}^{(t)}\right)\right), \\
\Delta w_{k^*, j}^{(t)} &= \mathrm{clip}_{[-16, 16]}\left(g_{k^*, j}^{(t)} - \mathrm{sdiv}\left(w_{k^*, j}^{(t)} - w_{k^*, j}^{\text{anchor}},\; 16\right)\right) \qquad (k^* \in \{0,1,2,3\}), \\
w_{k^*, j}^{(t+1)} &= \mathrm{clip}_{[\max(-8192,\, w_{k^*, j}^{\text{anchor}} - 256),\; \min(8192,\, w_{k^*, j}^{\text{anchor}} + 256)]}\left(w_{k^*, j}^{(t)} + \Delta w_{k^*, j}^{(t)}\right).
\end{aligned}$$

### 4.5 Theorem 1: Boundedness, Flash-Loan Resistance, and Anti-Saturation

**Theorem 1 (Finite-State Boundedness, Single-Block Flash-Loan Resistance, Anti-Saturation, and Solvency Decoupling).** *Consider `YulActorCriticBrain` with block gate $B_{\min} = 3$, dual-path EMA filter ($\Delta_{\text{obs}} = 1024$), time-aligned $h_{t-1}$ `sdiv` updates, Huber clip $\delta_{\max} = 1024$, step clip $\Delta_{\max} = 16$, Actor anchor radii $\Delta_{\text{anchor}} = 256$ and $\Delta_{\text{anchor}}^{\text{bias}} = 192$, parameter box $[-8192, 8192]$, and output projection $\Pi_{\mathcal{C}}$. Then:*

1. *(Single-Block Flash-Loan Bound):* *For any flash-loan adversary $\mathcal{A}_1$ acting within block $b$: (i) if $b < b_{\text{last}} + B_{\min}$, weight drift is identically zero ($\|\Theta_{b^+} - \Theta_{b^-}\|_\infty = 0$) and the read-only EMA filter bounds input displacement by $\|\tilde{x}_t^{\text{fast}} - \tilde{x}_{t-1}\|_\infty \le 512$; (ii) if $b \ge b_{\text{last}} + B_{\min}$, $\mathcal{A}_1$ triggers at most one update in block $b$ with $\|\Theta_{b^+} - \Theta_{b^-}\|_\infty \le 16$ and $\|\tilde{x}_t - \tilde{x}_{t-1}\|_\infty \le 512$, independent of flash-loan capital.*
2. *(Zero-Bias Noise Stability and Actor Anchor Bound):* *Under any symmetric zero-mean perturbation in TD error, odd-symmetric `sdiv` introduces zero directional drift ($\mathbb{E}[\mathrm{sdiv}(v, 2^p)] = 0$). Under arbitrary reward sequences (including $R_t = +4096$ for all $t \ge 0$), every Actor weight stays within $|w_{k,j}^{(t)} - w_{k,j}^{\text{anchor}}| \le 256$ and bias within $|b_{2,k}^{(t)} - b_{2,k}^{\text{anchor}}| \le 192$, bounding live policy logit deviation from the Dual-PQ anchor policy $\pi^{\text{anchor}}$ for any hidden state $h_t$ by:*
   $$\left|y_{t,k} - y_{t,k}^{\text{anchor}}(h_t)\right| \;\le\; \frac{1}{16}\|h_t\|_1 + 192.$$
3. *(Multi-Block Wash-Trade Cost Lower Bound):* *Displacing a Critic coordinate by $D_w \in (0, 2 W_{\max}]$ (or an Actor coordinate up to its anchor boundary $D_w \le 256$) requires at least $K(D_w) \ge \lceil D_w / 16 \rceil$ targeted epochs spanning at least $5(K - 1) B_{\min}$ blocks, with irrecoverable cost:*
   $$C_{\text{adv}}(D_w) \;\ge\; \left\lceil \frac{D_w}{16} \right\rceil \cdot \left(V_{\min}(\tau_{\text{flap}} + f_{\text{amm}}) + C_{\text{gas}}^{\text{epoch}}\right),$$
   *where the Flap tax component accrues directly to the vault and credit bank, lifting $P_{\text{floor}}$ (Theorem 3).*
4. *(Compact State Space and Solvency Decoupling):* *For all $t \ge 0$, $\|\tilde{x}_t\|_\infty \le 4096$, $\|h_t\|_\infty \le 16384$, $|V(s_t)| \le 16384$, $\|\Theta_t\|_\infty \le 8192$, and $\pi(s_t) \in \mathcal{C}$. Because Theorems 2 and 3 depend only on $\beta_{\text{burn}} \le 0.75$ of `protocolNet`, the compile-time immutable cap $\texttt{RESEARCH\_FUND\_BPS} = 2000$ ($20.00\%$), and physically segregated ledgers (`researchFundReserveWei`, `protocolNet` chambers, and `SynapseFloorCreditBank`), no parameter trajectory can impair credit solvency or floor monotonicity.*

*Proof.* (1) When $b < b_{\text{last}} + 3$, `_evolveAndInferEntry` performs zero `SSTORE`s and applies `_computeSmoothedFeaturesPure`, bounding coordinate change by $\mathrm{sdiv}(1024, 2) = 512$. When $b \ge b_{\text{last}} + 3$, the first call writes `lastEvolveBlk = b` into Slot 14, blocking a second evolution in block $b$, while clamping $|\Delta \tilde{x}_{t,i}| \le 512$ and $|\Delta w| \le 16$. (2) Odd symmetry $\mathrm{sdiv}(-v, 2^p) = -\mathrm{sdiv}(v, 2^p)$ implies $\mathbb{E}[\mathrm{sdiv}(v, 2^p)] = 0$. Applying the triangle inequality under $|w_{k,j}^{(t)} - w_{k,j}^{\text{anchor}}| \le 256$ and $|b_{2,k}^{(t)} - b_{2,k}^{\text{anchor}}| \le 192$ gives $|y_{t,k} - y_{t,k}^{\text{anchor}}(h_t)| \le 192 + \frac{256}{4096}\|h_t\|_1$. (3) Head rotation updates head $k$ once every $5$ epochs ($\ge 15$ blocks per step), requiring volume $V_{\min}$ per epoch. (4) Immediate from saturation clamps on Slots 0 through 16, Proposition 4.1, and projection $\Pi_{\mathcal{C}}$. $\square$

---

## 5. Post-Quantum Governance, User-Level PQ Vault Locks, BEP-736 Cutover, and Privilege Bounds

SynapseQ V3 eliminates ECDSA administrative ownership, pause controls, proxy upgradeability, and arbitrary treasury withdrawal backdoors across all five contracts (`SynapseFloorCreditBank.owner = 0x0000000000000000000000000000000000000000`; none of the five contracts inherit `Ownable` or `Pausable`). The sole designated beneficiary role in the protocol is `researchTreasury` on `NeuroQuantumFlapVaultV3`, whose access is strictly limited to claiming or rotating the compile-time hard-capped `20.00%` (`RESEARCH_FUND_BPS = 2000`) segregated **Protocol Research Fund** reserve (`researchFundReserveWei`); `researchTreasury` has zero access to the remaining `80.00%` (`protocolNet`) protocol chambers or to `SynapseFloorCreditBank`. Post-quantum verification governs two independent trust planes: Dual-PQ protocol weight governance on `YulActorCriticBrain` and optional user-level `ML-DSA-65` asset custody on `SynapseFloorCreditBank`.

### 5.1 Hybrid QROM Governance Security Model and Action-Bound Hash Chain

`DualPQHookeVerifier` (`contracts/DualPQHookeVerifier.sol`) fixes immutable `keccak256` commitments ($H_{\text{ML}}$, $H_{\text{SLH}}$) to two independent NIST standards: **FIPS-204 `ML-DSA-65`** [NIST FIPS 204, 2024] (Module-LWE / Module-SIS lattice hardness, Security Category 3, $|\text{pk}| = 1{,}952\text{ B}$, $|\text{sig}| = 3{,}309\text{ B}$) and **FIPS-205 `SLH-DSA-SHA2-128s`** [NIST FIPS 205, 2024] (stateless SHA-256 hash-based signatures, Security Category 1, $|\text{pk}| = 32\text{ B}$, $|\text{sig}| = 7{,}856\text{ B}$).

Both `consumeSingleMLDSA` (`DualPQHookeVerifier.sol:181`) and `consumeDualPQHashChain` (`L195`) bind an explicit `bytes32 action` domain separator and per-consumer rolling hash chain inside the signed digest:

$$\begin{aligned}
T_0(c) &= \mathrm{keccak256}\left(\texttt{"SYNAPSE\_PQ27\_CHAIN\_GENESIS"},\; \texttt{chainId},\; \texttt{verifier},\; c,\; H_{\text{ML}},\; H_{\text{SLH}}\right), \\
d_e^{\text{dual}} &= \mathrm{keccak256}\left(\texttt{"SYNAPSE\_PQ27\_DUAL\_GOV"},\; \texttt{chainId},\; \texttt{verifier},\; c,\; e,\; T_e,\; \texttt{action},\; H_{\text{payload}}\right), \\
T_{e+1} &= \mathrm{keccak256}\left(T_e,\; e + 1,\; \texttt{action},\; H_{\text{payload}},\; d_e^{\text{dual}}\right), \\
d_n^{\text{single}} &= \mathrm{keccak256}\left(\texttt{"SYNAPSE\_PQ27\_SINGLE\_OP"},\; \texttt{chainId},\; \texttt{verifier},\; c,\; n,\; \texttt{action},\; H_{\text{payload}}\right).
\end{aligned}$$

Every Dual-PQ call requires `expectedPrevTip == T_e`, preventing cross-chain, cross-consumer, cross-action, out-of-order, and reorganization replay.

**Theorem 5.1 (Hybrid QROM Unforgeability Bound).** *Model `keccak256` in the Quantum Random Oracle Model (QROM) as a quantum-accessible random oracle $H : \{0,1\}^* \to \{0,1\}^{256}$. For any quantum polynomial-time (QPT) adversary $\mathcal{A}_4$ making at most $q_H$ superposition oracle queries and $q_s$ classical signing queries against honest signers holding $(\text{sk}_{\text{ML}}, \text{sk}_{\text{SLH}})$, the advantage of forging an unqueried Dual-PQ transition $(T_e, \texttt{action}^*, H_{\text{payload}}^*, \text{sig}^*_{\text{ML}}, \text{sig}^*_{\text{SLH}})$ satisfies:*

$$\mathrm{Adv}_{\text{Dual-PQ}}^{\text{QROM-EUF-CMA}}(\mathcal{A}_4) \;\le\; \min\left(\mathrm{Adv}_{\text{ML-DSA-65}}^{\text{QROM-EUF-CMA}}(\mathcal{A}_4),\; \mathrm{Adv}_{\text{SLH-DSA-128s}}^{\text{QROM-EUF-CMA}}(\mathcal{A}_4)\right) + O\left(\frac{q_H^3}{2^{256}}\right).$$

*Proof.* Acceptance requires $\mathrm{keccak256}(\text{pk}_{\text{ML}}) = H_{\text{ML}}$, $\mathrm{keccak256}(\text{pk}_{\text{SLH}}) = H_{\text{SLH}}$, $\mathsf{Verify}_{\text{ML}}(\text{pk}_{\text{ML}}, d_e^{\text{dual}}, \text{sig}^*_{\text{ML}}) = 1$, and $\mathsf{Verify}_{\text{SLH}}(\text{pk}_{\text{SLH}}, d_e^{\text{dual}}, \text{sig}^*_{\text{SLH}}) = 1$. By Zhandry's quantum collision bound in the QROM [Zhandry, 2015], finding any `keccak256` collision on key commitments, chain tips, or action-bound digests succeeds with probability at most $O(q_H^3 / 2^{256})$. Conditioned on no hash collision, $d_e^{\text{dual}}$ is fresh across chains, consumers, epochs, and actions, so a forgery breaks both `ML-DSA-65` and `SLH-DSA-SHA2-128s` simultaneously. Since $\Pr[E_{\text{ML}} \cap E_{\text{SLH}}] \le \min(\Pr[E_{\text{ML}}], \Pr[E_{\text{SLH}}])$, unforgeability holds whenever at least one of the two assumptions holds. $\square$

**Assumption 5.1 (Offline Dual-Key Custody and Immutable Commitments).** Theorem 5.1 addresses cryptographic forgery only. Production security additionally assumes: (1) physically separated, air-gapped generation and custody of $\text{sk}_{\text{ML}}$ and $\text{sk}_{\text{SLH}}$ so a single host breach does not expose both keys; (2) recognition that `mlPubKeyHash` and `slhPubKeyHash` are `immutable` with no in-place key-rotation hook; and (3) offline verification of `(chainId, verifier, consumer, dualEpoch, currentHashChainTip, action, payloadHash)` and the 5-rule benchmark prior to signing.

### 5.2 User-Level Post-Quantum Asset Custody (`PQ Vault Lock` and `repayBNBPQ`)

A structural limitation of governance-only post-quantum designs is that individual token holders remain wholly dependent on `secp256k1` ECDSA wallets: a compromised ECDSA private key or a future quantum adversary can still transfer a user's tokens out of their address. SynapseQ V3 addresses this directly inside `SynapseFloorCreditBank` (`contracts/SynapseFloorCreditBank.sol`) by adding an optional user-supplied `bytes32 pqUnlockPubKeyHash` field to every `Loan` record (`L59-L67`) and exposing three distinct position modes in `borrowBNB(collateralAmount, durationSeconds, borrowLtvBps, pqUnlockPubKeyHash)` (`L273-L329`):

| Mode | Parameters Passed to `borrowBNB` | `debtBNB`, Minimum & Fee | Maturity & `defaultAndBurn` | Unlock Path |
| :--- | :--- | :--- | :--- | :--- |
| **Mode A: Zero-Debt PQ Vault Lock** | `borrowLtvBps == 0`, non-zero `pqUnlockPubKeyHash` | `0 BNB`, zero minimum threshold, `0` fee | `maturity = type(uint64).max`; `defaultAndBurn` permanently reverts (`ZeroDebtVaultCannotDefault`) | `repayBNBPQ` only (`ML-DSA-65` signature required; `repayBNB` reverts `PostQuantumLockActive`) |
| **Mode B: Standard Floor Loan** | `1 <= borrowLtvBps <= effectiveLtvBps()`, `pqUnlockPubKeyHash == 0` | Up to `95%` dynamic LTV, `>= 0.001 BNB` principal, `0.5%` orig fee | `1` to `365` days; permissionless `defaultAndBurn` after maturity | `repayBNB` by `borrower` with exact `debtBNB` before maturity |
| **Mode C: PQ-Locked Floor Loan** | `1 <= borrowLtvBps <= effectiveLtvBps()`, non-zero `pqUnlockPubKeyHash` | Up to `95%` dynamic LTV, `>= 0.001 BNB` principal, `0.5%` orig fee | `1` to `365` days; permissionless `defaultAndBurn` after maturity preserves bank solvency | `repayBNBPQ` only (exact `debtBNB` + `ML-DSA-65` signature before maturity; `repayBNB` reverts `PostQuantumLockActive`) |

To unlock a Mode A or Mode C position, any relayer or fresh ECDSA recovery address calls `repayBNBPQ(loanId, recipient, deadline, mlPubKey, mlSig)` (`SynapseFloorCreditBank.sol:444-477`), supplying exact `msg.value == l.debtBNB` (`0` for Mode A). The bank checks that `recipient` is non-zero (distinct from `0x0000000000000000000000000000000000000000`), `block.timestamp <= deadline`, `l.active == true`, `l.pqUnlockPubKeyHash` is non-zero, maturity for debt-bearing loans, and `keccak256(mlPubKey) == l.pqUnlockPubKeyHash`, then computes the domain-separated unlock digest (`computeUserPQUnlockDigest`, `L247-L264`):

$$d_{\text{unlock}} = \mathrm{keccak256}\left(\texttt{"SYNAPSE\_PQ3\_USER\_UNLOCK"},\; \texttt{chainId},\; \texttt{creditBank},\; \texttt{loanId},\; \texttt{borrower},\; \texttt{pqUnlockPubKeyHash},\; \texttt{recipient},\; \texttt{deadline}\right),$$

and calls `pqVerifier.verifyExternalMLDSA(digest, mlPubKey, mlSig)` (`DualPQHookeVerifier.sol:132-148`). Upon verification, `l.active` flips to `false`, debt and locked collateral decrement, `debtBNB` (if non-zero) credits `floorReserveBNB`, and `collateralTokens` transfer directly to `recipient`.

**Proposition 5.1 (User-Level Post-Quantum Custody Security and Solvency Compatibility).** *Consider any position $i$ created in `SynapseFloorCreditBank` with `pqUnlockPubKeyHash` $= H_u = \mathrm{keccak256}(\text{pk}_u)$ for a holder's personal FIPS-204 `ML-DSA-65` keypair $(\text{pk}_u, \text{sk}_u)$:*
1. *(ECDSA Compromise and Shor Immunity for Mode A Custody):* *If $d_i = 0$, neither `repayBNB` (reverts `PostQuantumLockActive`) nor `defaultAndBurn` (reverts `ZeroDebtVaultCannotDefault`) can touch position $i$, and Mode A imposes zero minimum principal requirement. An adversary $\mathcal{A}_4$ who steals the depositor's ECDSA private key or breaks `secp256k1` via Shor's algorithm cannot move $c_i$ without forging an `ML-DSA-65` signature under $\text{pk}_u$ (or finding a `keccak256` second preimage on $H_u$ or $d_{\text{unlock}}$). Conversely, the honest holder can submit `repayBNBPQ` from any newly generated ECDSA recovery wallet or relayer to sweep $c_i$ to a clean `recipient`.*
2. *(Non-Blocking Default on Mode C Debt Positions):* *If $d_i \ge 0.001\text{ BNB}$ and `block.timestamp > l.maturity`, `defaultAndBurn(i)` executes permissionlessly without requiring the borrower's `ML-DSA-65` key (with companion vault signaling isolated in `try/catch`), burning $c_i$ and raising $P_{\text{floor}}$. Loss or withholding of a user's `ML-DSA-65` key therefore cannot create bad debt or freeze bank solvency.*
3. *(Governance State Isolation and Single-Use Anti-Replay):* *`DualPQHookeVerifier.verifyExternalMLDSA` is a `view` entrypoint that never reads or writes `singleNonces`, `dualEpochs`, or `hashChainTips`. User unlocks cannot interfere with protocol governance nonces, and setting `loans[loanId].active = false` prior to token transfer prevents replay of any signed unlock.* $\square$

### 5.3 BEP-736 Hooke Precompile Cutover Semantics

`DualPQHookeVerifier` transitions automatically from `EXTCODEHASH`-pinned BSC Mainnet EVM verifiers to BEP-736 native Hooke precompiles on the exact activation block with zero administrative transactions. Table 2 specifies the exact wire formats and fallback contracts.

| Primitive | Native BEP-736 Precompile & Calldata | Pre-Hooke BSC Mainnet EVM Verifier (`EXTCODEHASH`-Pinned) & Calldata |
| :--- | :--- | :--- |
| **FIPS-204 `ML-DSA-65`** | `0x0000000000000000000000000000000000000071` (`5,293 B`): `pk[1952] \|\| digest[32] \|\| sig[3309]` | `MlDsa65OptV4` at `0xaf966D966D97883a8Bb52f57a8933AC36FB77126` (`5,293 B`): `pk[1952] \|\| sig[3309] \|\| digest[32]` |
| **FIPS-205 `SLH-DSA-SHA2-128s`** | `0x0000000000000000000000000000000000000072` (`7,920 B`): `pk[32] \|\| digest[32] \|\| sig[7856]` | `GlauxSlhVerifier` at `0xaA9B58FF401A68C546c6367549f37A8E91D45011`: `verifyPure(pk, "", digest, sig)` (`0x3187b2d4`) |

For governance paths (`_verifyPinnedMLDSA` at `DualPQHookeVerifier.sol:226` and `_verifyPinnedSLHDSA` at `L249`), `(bool nOk, bytes memory nRet) = P.staticcall(m)` evaluates four mutually exclusive cases:

| Case | `STATICCALL` Outcome `(nOk, nRet)` | Interpretation | Action |
| :--- | :--- | :--- | :--- |
| **1** | `nOk == false` | Precompile fault / OOG | Revert (`NativePrecompileError`) |
| **2** | `nOk == true && nRet.length == 32 && uint256(bytes32(nRet)) == 1` | Post-Hooke native valid | Accept (`usedNative = true`) |
| **3** | `nOk == true && nRet.length > 0` (incl. 32-byte canonical `0`) | Post-Hooke native invalid | Revert (`InvalidPQSignature`), no fallback |
| **4** | `nOk == true && nRet.length == 0` (empty `0x`) | Pre-Hooke unactivated address | Check `verifier.codehash == pinnedCodehash` (`VerifierCodeChanged` otherwise), then call EVM fallback; accept iff `ok && ret.length == 32 && uint256(bytes32(ret)) == 1`. Empty `0x` never passes. |

For user-level `verifyExternalMLDSA` (`DualPQHookeVerifier.sol:132-148`), `_isMlNativeActive()` (`L216`) probes `0x0000000000000000000000000000000000000071` with the 4-byte malformed vector `0x01020304`. Pre-Hooke returns empty `0x` (`mlNative = false`), routing to `EXTCODEHASH`-pinned `MlDsa65OptV4`; post-Hooke returns a canonical 32-byte `0` (`mlNative = true`), enforcing native `0x0000000000000000000000000000000000000071` verification exclusively with zero fallback to the EVM verifier.

### 5.4 Deep Weight Evolution and Five-Rule On-Chain Benchmark

Candidate weights $\Theta' = (W'_1, b'_1, W'_2, b'_2)$ submitted via `evolveDeepWeightsPQ` (`YulActorCriticBrain.sol:667`) must pass three checks before storage commitment:

1. All 229 signed `int16` coordinates satisfy $w \in [-8192, +8192]$ (`_validateAllWeights`, `L1023`).
2. Four pure-Yul forward passes execute on-chain across four synthetic stress tensors (`Bull`, `Crash`, `MEV Spike`, `Dry Chop`) spanning distinct deflation coordinates `x[4] ∈ {200, 1200, 2400, 3600}` (`_runOnChainAntiRegressionBenchmark`, `L1040`), enforcing five rules (`BenchmarkRegressionFailed(1..5)`):
   - **Rule 1 (`Crash` counter-strike):** `pCrash.surgeAggressionBps >= 18000` and `pCrash.surgeAggressionBps >= pDry.surgeAggressionBps + 2500`.
   - **Rule 2 (`Crash` floor retention and `Bull` burn bias):** `pCrash.burnSplitBps <= 7000` and `pBull.burnSplitBps >= 5500`.
   - **Rule 3 (`MEV` slippage tightening):** `pMev.antiMevMaxSlippageBps <= 500` and `pMev.antiMevMaxSlippageBps < pCrash.antiMevMaxSlippageBps`.
   - **Rule 4 (`Dry` clearing and ammo conservation):** `pDry.auctionDecayLambdaBps > pBull.auctionDecayLambdaBps` and `pDry.surgeAggressionBps <= 18000`.
   - **Rule 5 (Calm-regime slippage and Critic bounds):** `pBull.antiMevMaxSlippageBps <= 700`, `pDry.antiMevMaxSlippageBps <= 700`, `|pBull.criticValueQ12| <= 4096`, and `|pCrash.criticValueQ12| <= 4096`.
3. Upon Dual-PQ approval bound to `ACTION_DEEP_WEIGHTS_UPGRADE`, `evolveDeepWeightsPQ` writes $\Theta'$, refreshes the Actor anchor slots ($\Theta^{\text{anchor}} \leftarrow \Theta'_{\text{actor}}$), and resets both `_hPrev = 0` and `lastVQ12 = 0` in Slot 14 while preserving `lastEvolveBlk` and `epoch`.

### 5.5 Five-Contract Governance and Access-Control Privilege Matrix

Table 3 lists every external state-mutating entrypoint across all five SynapseQ V3 contracts, delineating the exact privilege boundary: no pause, proxy-upgrade, key-swap, or protocol-reserve withdrawal functions exist anywhere in the stack, and `researchTreasury` is confined strictly to the compile-time hard-capped `20.00%` (`RESEARCH_FUND_BPS = 2000`) Protocol Research Fund reserve (`researchFundReserveWei`).

| Contract | External State-Mutating Function | Caller Access | ECDSA Admin Privilege | Enforced On-Chain Bounds |
| :--- | :--- | :--- | :--- | :--- |
| `NeuroQuantumFlapVaultV3` | `receive()` (`L386`) | Permissionless | None | Warm $O(1)$ accumulator (`27,404 gas < 30k` Flap Rule 005); zero external calls |
| `NeuroQuantumFlapVaultV3` | `bindToken(address)` (`L395`) | `bootstrapper` (one-time) | None post-init (`tokenBound` locks) | Operational token check; preloads Portal `sellTaxRate`/`buyTaxRate`; irreversible |
| `NeuroQuantumFlapVaultV3` | `depositGasTank()` (`L429`) | Permissionless | None | Fills `gasTankWei` up to `0.05 BNB`; forwards overflow to `creditBank.depositFloorReserve()` |
| `NeuroQuantumFlapVaultV3` | `onCreditBankEvent(...)` (`L446`) | `creditBank` only | None | Feeds brain (`evolveAndInferWithFloor`) and auto-opens CGDA on `sourceEngine == 4` |
| `NeuroQuantumFlapVaultV3` | `settleResearchFund()` (`L467`) | Permissionless | None | `nonReentrant`; auto-syncs tax (`_syncTaxWithReservedOutflow(0)`), zeroes and sends `researchFundReserveWei` (`20.00%` immutable cap) strictly to `researchTreasury`; reverts `NothingToClaim()` if zero; emits `ResearchFundSettled` |
| `NeuroQuantumFlapVaultV3` | `claimResearchFund(address payable to)` (`L472`) | `researchTreasury` only | Scoped strictly to isolated `researchFundReserveWei` (`20.00%` cap) | `nonReentrant`; rejects non-treasury (`OnlyResearchTreasury`), `to == 0x0` (`ZeroAddress`), and zero balance (`NothingToClaim`); auto-syncs tax and transfers accrued `researchFundReserveWei` directly to `to`; zero access to `protocolNet` or `creditBank` |
| `NeuroQuantumFlapVaultV3` | `setResearchTreasury(address newTreasury)` (`L479`) | `researchTreasury` only (`nonReentrant`) | Rotates `researchTreasury` only | Rejects non-treasury (`OnlyResearchTreasury`) and `newTreasury == 0x0` (`ZeroAddress`); emits `ResearchTreasuryUpdated`; cannot alter `RESEARCH_FUND_BPS = 2000` or touch any chamber reserve |
| `NeuroQuantumFlapVaultV3` | `syncTax()` (`L503`) | Permissionless | None | `_syncTaxWithReservedOutflow(0)` + 2-stage EMA update; fixed `20.00%` to `researchFundReserveWei`, remaining `80.00%` (`protocolNet`) split across Chambers 1–4 with $\ge 16.00\%$ gross ($\ge 20.00\%$ gross when Gas Tank is full) forwarded to `creditBank` |
| `NeuroQuantumFlapVaultV3` | `pokeOracle()` (`L509`) | Permissionless | None | Advances 2-stage EMA (`6`-`32` blk confirm, `<= 4` steps); pays `100%` actual bounded gas (`<= 0.0005 BNB`) from `gasTankWei` only on Stage 2 confirm + `dev >= 15%` + `20`-block cooldown |
| `NeuroQuantumFlapVaultV3` | `pulseNeuralBurn(minOut, maxRounds)` (`L631`) | Permissionless | None | `1..4` rounds across Flap/V2/V3 from `gatlingReserveWei`; pre-tx `min(prevEma, preSpot)` floor; payout $\le \min(5\%\text{ avail } \texttt{protocolNet}\text{ tax}, 10\%\text{ strike}, 0.006\text{ BNB})$; never touches `researchFundReserveWei` or `creditBank` |
| `NeuroQuantumFlapVaultV3` | `pulseNeuralBurnPQ(...)` (`L649`) | Single-PQ (`ML-DSA-65`) | None | Bound to `ACTION_PULSE_BURN`, `singleNonces`, `deadline`; identical spend and slippage bounds |
| `NeuroQuantumFlapVaultV3` | `openBurnAuction()` (`L791`) | Permissionless | None | Chamber 1 `auctionFreeWei` only (`[0.005, 0.25]` BNB) priced at pre-tx `prevEma`; single active auction guard |
| `NeuroQuantumFlapVaultV3` | `recycleStaleAuction()` (`L801`) | Permissionless | None | After `STALE_AUCTION_BLOCKS = 400`; refunds `bnbPayout` to `auctionFreeWei`; reopens at `prevEma`; Chamber 4 payout `115%` (`<= 0.001 BNB`) |
| `NeuroQuantumFlapVaultV3` | `fillBurnAuction(maxIn, recipient)` (`L827`) | Permissionless | None | Monotone Padé `[4/4]` $Q(b)$ + panic boost; safe `_burnTokens` enforcing `tokensBurnedDead >= req`; `_syncTaxWithReservedOutflow(bnbPaid)` |
| `NeuroQuantumFlapVaultV3` | `flashFillBurnAuction(receiver, data)` (`L857`) | Permissionless | None | Zero-capital callback; enforces `(effDrop - defaultedDelta) >= requiredTokens` and `bal >= vaultBalBefore - bnbPayout` |
| `SynapseFloorCreditBank` | `bindVaultAndToken(vault, token)` (`L164`) | `bootstrapper` (one-time) | None post-init (`bound` locks) | Verifies vault bytecode and operational token; preloads Portal `sellTaxRate`; irreversible |
| `SynapseFloorCreditBank` | `receive()` (`L182`) / `depositFloorReserve()` (`L187`) | Permissionless | None | Monotonically increments `floorReserveBNB`; zero outflow |
| `SynapseFloorCreditBank` | `ratchetObservedBurnTax(taxBps)` (`L192`) | `vault` only | None | Monotonic upward-only ratchet capped at `10000 bps` |
| `SynapseFloorCreditBank` | `borrowBNB(collat, dur, ltv, pqHash)` (`L273`) | Permissionless | None | Mode A (`ltv == 0`, non-zero `pqHash`, `0` debt/min/fee, perpetual PQ lock); Modes B/C (`ltv <= effectiveLtvBps()`, `>= 0.001 BNB` principal, `0.5%` fee 80/20 completely exempt from Research Fund, `floorReserveBNB >= 5%` backing, brain signal only `>= 0.005 BNB` in `try/catch`) |
| `SynapseFloorCreditBank` | `repayBNB(loanId)` (`L422`) | `loan.borrower` (Mode B only) | None | Reverts if `pqUnlockPubKeyHash` is non-zero; requires exact `debtBNB` before maturity |
| `SynapseFloorCreditBank` | `repayBNBPQ(loanId, recipient, deadline, pk, sig)` (`L444`) | Any relayer with valid user `ML-DSA-65` sig | None | Modes A/C only; verifies `SYNAPSE_PQ3_USER_UNLOCK` via `verifyExternalMLDSA`; flips `active = false`; releases collateral to `recipient` |
| `SynapseFloorCreditBank` | `defaultAndBurn(loanId)` (`L482`) | Permissionless (expired Modes B/C) | None | Reverts for Mode A (`debtBNB == 0`); burns 100% collateral; bounty $\le \min(10\%\text{ surplus}, 0.01\text{ BNB})$; enforces `floorAfter >= floorBefore` and `>= 5%` reserve ratio; `try/catch` companion hook |
| `YulActorCriticBrain` | `bindVault(address)` (`L153`) | `bootstrapper` (one-time) | None post-init (`vaultBound` locks) | Irreversible binding to `NeuroQuantumFlapVaultV3`; zero privilege thereafter |
| `YulActorCriticBrain` | `evolveAndInfer` (`L300`) / `evolveAndInferWithFloor` (`L308`) | Bound `vault` only | None | `MIN_EVOLVE_BLOCKS = 3`; dual-path EMA `±1024`; `sdiv` TD(0) on $h_{t-1}$; Actor anchor `±256`/`±192`; logs full `uint48 epoch` into `_replayRing[8]` |
| `YulActorCriticBrain` | `evolveDeepWeightsPQ(...)` (`L667`) | Dual-PQ (`ML-DSA-65` $\wedge$ `SLH-DSA-128s`) | None | Box `[-8192, 8192]` + 5-rule benchmark + hash-chain tip + `ACTION_DEEP_WEIGHTS_UPGRADE`; resets `_hPrev = 0, lastV = 0` |
| `DualPQHookeVerifier` | `consumeSingleMLDSA(...)` (`L181`) | Consumer (`msg.sender`-isolated) | None | Pinned `ML-DSA-65` + monotonic `singleNonces[msg.sender]` + `action` domain |
| `DualPQHookeVerifier` | `consumeDualPQHashChain(...)` (`L195`) | Consumer (`msg.sender`-isolated) | None | Pinned `ML-DSA-65` $\wedge$ `SLH-DSA-128s` + `expectedPrevTip` ratchet + `action` domain |
| `SynapseUISchema` | *All functions (`buildUISchema`, `resolveVenueAndPrice`, `computeOracleStep`, `buildPulsePreview`, `buildTelemetry`, etc.)* | Pure / view only | None | Stateless immutable companion; zero storage slots |
| **All Five Contracts** | *Protocol-reserve withdraw / pause / proxy upgrade / key swap* | None (`0` functions) | None (`SynapseFloorCreditBank.owner = 0x0`; no `Ownable`/`Pausable`) | Immutable non-upgradeable bytecode; zero withdrawal path over `80.00%` `protocolNet` chambers, `floorReserveBNB`, or locked collateral; `researchTreasury` restricted exclusively to `20.00%` `researchFundReserveWei` |

---

## 6. Inverse-MEV CGDA, Zero-Capital Flash Dutch Burn Auctions, and Stale Recycling

To eliminate the $2\%$ to $10\%$ sandwich leakage of public AMM buybacks (Section 1.1) and remove solver inventory barriers, Chamber 1 pairs a wei-monotone Padé `[4/4]` Continuous Gradual Dutch Auction (CGDA) [Frankie, Robinson, & White, 2022] with zero-capital flash execution (`flashFillBurnAuction`) and incentivized `400`-block stale recycling (`recycleStaleAuction`).

### 6.1 Padé `[4/4]` Exponential Decay

When Chamber 1 opens a lot of $B_{\text{lot}} \in [0.005, 0.25]\text{ BNB}$ at block $b_0$, the required token burn quantity decays exponentially with elapsed blocks $\Delta b = b - b_0$ at rate $\lambda_t = \texttt{auctionDecayLambdaBps} / 10{,}000$ (evaluated via `SynapseUISchema.computeRequiredAuctionTokens`, `contracts/lib/SynapseSchemaLib.sol:175`):

$$Q(b) = \max\left(Q_{\min}^{\text{eff}},\; \left\lfloor Q_0 \cdot \widehat{\exp}_{[4/4]}(-\lambda_t \Delta b) \right\rfloor\right),$$

where $Q_0 = \mu_0 \cdot B_{\text{lot}} / P_{\text{ref}}$ ($\mu_0 \in \{1.15, 1.30, 1.45\}$ adapted from `lastAuctionFillBlocks`) and $Q_{\min}^{\text{eff}}$ applies Coupling D's panic floor boost (up to $+20\%$ when `surgeAggressionBps > 15000`).

`SynapseMathLib.expNegWad(xWad)` (`contracts/lib/SynapseMathLib.sol:20`) evaluates $e^{-x}$ using range reduction $x = k\ln 2 + r$ ($k = \lfloor x / \ln 2 \rfloor$, $r \in [0, \ln 2)$, returning `0` for $k \ge 60$) and the diagonal Padé `[4/4]` rational approximant:

$$\begin{aligned}
A(r) &= 1680 + 180 r^2 + r^4, \qquad B(r) = 840 r + 20 r^3, \\
R_{[4/4]}(r) &= \frac{A(r) - B(r)}{A(r) + B(r)} = \frac{1680 - 840 r + 180 r^2 - 20 r^3 + r^4}{1680 + 840 r + 180 r^2 + 20 r^3 + r^4}, \\
\widehat{\exp}_{[4/4]}(-x) &= \left\lfloor \mathrm{WAD} \cdot R_{[4/4]}(r) \right\rfloor \gg k.
\end{aligned}$$

Odd-degree diagonal approximants such as `[3/3]` approach $e^{-r}$ from below, introducing a $0.78\text{ ppm}$ upward jump across octave boundaries $x = k\ln 2$. Choosing even degree `[4/4]` flips the remainder sign and eliminates seam inversions.

**Lemma 6.1 (Accuracy and Global Wei-by-Wei Monotonicity of `expNegWad`).** *For all $x \in [0, 60\ln 2)$, `expNegWad(x)` satisfies:*
1. *(Precision):* $0 \le R_{[4/4]}(r) - e^{-r} \le 7.38 \times 10^{-10}$ on $[0, \ln 2)$, giving a maximum relative error of $1.475 \times 10^{-9} < 1.5 \times 10^{-9}$ across the non-underflowing domain.
2. *(Global Wei-by-Wei Monotonicity):* *For every pair of unsigned integers $0 \le x_1 \le x_2 < 2^{256}$, including every octave seam $x_1 = k\ln 2 - 1\text{ wei},\; x_2 = k\ln 2$ ($k = 1, \dots, 59$), $\texttt{expNegWad}(x_2) \le \texttt{expNegWad}(x_1)$ holds with zero seam inversions.*

*Proof.* On $r \in [0, \ln 2)$, $B(r) < 840(0.6932) + 20(0.6932)^3 < 589.0 < 1680 \le A(r)$, so $A(r) - B(r) > 0$ and $A(r) + B(r) > 0$. Differentiating $R_{[4/4]}(r) = (A - B)/(A + B)$ yields:

$$\frac{d}{dr} R_{[4/4]}(r) = \frac{2\big(A'(r)B(r) - A(r)B'(r)\big)}{(A(r) + B(r))^2} = \frac{-2{,}822{,}400 + 100{,}800 r^2 - 2{,}160 r^4 + 40 r^6}{\big(1680 + 840 r + 180 r^2 + 20 r^3 + r^4\big)^2}.$$

On $[0, \ln 2)$, $100{,}800 r^2 + 40 r^6 < 48{,}435 < 2{,}822{,}400$, so $\frac{d}{dr} R_{[4/4]}(r) < 0$ everywhere on each octave $[k\ln 2, (k+1)\ln 2)$. For the even-degree Padé `[4/4]` approximant of $e^{-r}$ ($r > 0$), the leading remainder has coefficient $24^2 / (40{,}320 \cdot 362{,}880) = 1 / 25{,}401{,}600$:

$$R_{[4/4]}(r) - e^{-r} \;=\; +\frac{r^9}{25{,}401{,}600} + O(r^{10}) \;>\; 0.$$

Because $R_{[4/4]}(r)$ approaches $e^{-r}$ strictly from above, evaluating at $r = \ln 2$ gives $R_{[4/4]}(\ln 2) \approx 0.5 + 7.3727 \times 10^{-10} > 0.5$, with maximum relative error $7.3727 \times 10^{-10} / 0.5 = 1.4745 \times 10^{-9} < 1.5 \times 10^{-9}$. At every octave seam $x = k\ln 2$ ($1 \le k \le 59$):

$$\texttt{expNegWad}(k\ln 2 - 1) \;=\; \left\lfloor \mathrm{WAD} \cdot R_{[4/4]}(\ln 2 - 1\text{ wei}) \right\rfloor \gg (k - 1) \;\ge\; \left(\frac{\mathrm{WAD}}{2}\right) \gg (k - 1) \;=\; \mathrm{WAD} \gg k \;=\; \texttt{expNegWad}(k\ln 2).$$

Combining strict interior decrease with non-increasing seam transitions and zero cutoff at $k \ge 60$ proves global monotonicity on $[0, 2^{256} - 1]$. $\square$

### 6.2 Standard Fill Alignment and Zero-Capital Flash Dutch Burn Auction (`flashFillBurnAuction`)

Standard `fillBurnAuction` (`NeuroQuantumFlapVaultV3.sol:827`) pulls tokens via `_pullAndBurnAuctionTokens` (`L942-L964`), handles fee-on-transfer gross-up inside `maxTokensIn`, burns the received tokens, and requires exact net circulating supply reduction `tokensBurnedDead >= req` (`L963`).

To remove solver token-inventory barriers entirely, `flashFillBurnAuction(address receiver, bytes calldata data)` (`L857-L911`) advances `activeAuction.bnbPayout` directly into `IFlashBurnReceiver(receiver).onFlashBurnAuction{value: bnbPayout}(token, requiredTokens, bnbPayout, data)` (`L36-L40`) within a single atomic transaction:

1. **Pre-Callback State Clearing:** Under `nonReentrant` and `onlyBound`, checks that `receiver` is non-zero (distinct from `0x0000000000000000000000000000000000000000`), `activeAuction.active == true`, and `requiredTokens = requiredAuctionTokens() > 0`; clears `activeAuction.active = false` and `activeAuction.bnbPayout = 0` before any external call.
2. **Reserved-Outflow Sync:** Calls `_syncTaxWithReservedOutflow(bnbPayout)` so pre-existing pending tax is accounted while excluding the outgoing `bnbPayout` from forced balance calculations.
3. **Pre-Callback Snapshots:** Records four baseline readings:
   - $S_{\text{eff}}^{(0)} = \texttt{effectiveCirculating()}$
   - $T_{\text{vault}}^{(0)} = \texttt{balanceOf(vault)}$
   - $V_{\text{bal}}^{(0)} = \texttt{address(vault).balance}$
   - $D_{\text{burn}}^{(0)} = \texttt{creditBank.totalDefaultedTokensBurned()}$
4. **Flash Callback Execution:** Transfers `bnbPayout` to `receiver` via `onFlashBurnAuction{value: bnbPayout}(token, requiredTokens, bnbPayout, data)`. Inside the callback, the solver buys tokens on any venue (Flap Portal, PancakeSwap V2/V3, aggregators, private RFQ), retains surplus BNB as profit, and either burns `>= requiredTokens` directly or transfers tokens back to `vault`.
5. **Post-Callback Burn and Invariant Enforcement:** If `balanceOf(vault) > T_vault^(0)`, the vault burns the returned tokens via `_burnTokens`. It then computes:
   $$\Delta S_{\text{raw}} = \max\left(0,\; S_{\text{eff}}^{(0)} - S_{\text{eff}}^{(1)}\right), \qquad \Delta D_{\text{burn}} = D_{\text{burn}}^{(1)} - D_{\text{burn}}^{(0)}, \qquad \Delta S_{\text{actual}} = \max\left(0,\; \Delta S_{\text{raw}} - \Delta D_{\text{burn}}\right),$$
   and requires both $\Delta S_{\text{actual}} \ge \texttt{requiredTokens}$ (reverts `InsufficientFlashBurn` otherwise) and $\texttt{address(vault).balance} \ge V_{\text{bal}}^{(0)} - \texttt{bnbPayout}$ (reverts `VaultBalanceInvariantViolation` otherwise).
6. **Coupling Finalization:** Increments `stats.totalFlashBurnAuctions`, invokes `_finalizeAuctionFill(startBlk, bnbPayout, actualBurned, floorBefore, 0)` (syncing any intra-tx tax generated by the solver's buyback, updating the EMA oracle, feeding reward into `YulActorCriticBrain`, and opening the next CGDA lot if reserves suffice), and emits `FlashBurnAuctionFilled`.

**Proposition 6.1 (CEI Balance Conservation and Cross-Contract Burn Integrity of `flashFillBurnAuction`).** *For any adversarial `IFlashBurnReceiver` controlled by $\mathcal{A}_1$:*
1. *(Zero Excess Vault Outflow):* *Net native BNB leaving `NeuroQuantumFlapVaultV3` during `flashFillBurnAuction` never exceeds the locked lot `bnbPayout`, preserving $\texttt{address(vault).balance} \ge B_{\text{accounted}}^{\text{vault}}$ across the transaction and leaving both `protocolNet` chambers and `researchFundReserveWei` intact.*
2. *(Anti-Credit-Stealing Supply Contraction):* *Because `defaultedDelta = creditBank.totalDefaultedTokensBurned() - defaultedBefore` is subtracted from `rawDrop`, a malicious callback that calls `creditBank.defaultAndBurn(expiredLoanId)` inside `onFlashBurnAuction` receives zero burn credit for third-party defaulted collateral. Every non-reverting flash fill guarantees at least `requiredTokens` of net new circulating supply destruction funded externally to Chamber 3, strictly lifting $P_{\text{floor}}$ whenever $B_{\text{total}} > 0$.*

*Proof.* (1) Reentrancy into any vault state mutator is blocked by `_reentrancyLock == 2`; `activeAuction.active` and `activeAuction.bnbPayout` are zeroed prior to the callback; `_syncTaxWithReservedOutflow(bnbPayout)` ensures $V_{\text{bal}}^{(0)} - \texttt{bnbPayout} \ge B_{\text{accounted}}^{\text{vault}}$ immediately before the callback; and the post-callback check reverts unless $\texttt{address(vault).balance} \ge V_{\text{bal}}^{(0)} - \texttt{bnbPayout}$. (2) `SynapseFloorCreditBank.defaultAndBurn` increments `totalDefaultedTokensBurned` by the exact `effectiveCirculating()` reduction produced by burning defaulted collateral (`SynapseFloorCreditBank.sol:502`). Subtracting `defaultedDelta` from `effBefore - effAfter` removes any collateral burn triggered inside the callback, leaving only net new supply contraction $\Delta S_{\text{actual}} \ge Q(b) > 0$. Since Chamber 3 `floorReserveBNB` is untouched, $P'_{\text{floor}} = B_{\text{total}} / (S_{\text{circ}} - \Delta S_{\text{actual}}) > P_{\text{floor}}$ whenever $B_{\text{total}} > 0$. $\square$

### 6.3 Incentivized Stale-Auction Recovery (`recycleStaleAuction`)

If a sharp upward rally renders an open auction unprofitable even at $Q_{\min}^{\text{eff}}$, `recycleStaleAuction()` (`NeuroQuantumFlapVaultV3.sol:801-L825`) allows any caller to reset the lot once `STALE_AUCTION_BLOCKS = 400` blocks have elapsed (`~3.0` minutes at `0.45 s`/block). It clears `activeAuction.active` and `bnbPayout`, returns `a.bnbPayout` to `auctionFreeWei`, sets `lastAuctionFillBlocks = 400`, syncs tax, snapshots `prevEma`, advances the two-stage EMA oracle, opens a fresh lot anchored at `prevEma`, and reimburses the caller strictly from Chamber 4 (`gasTankWei`) at `115%` of bounded gas up to `MAX_RECYCLE_REIMBURSE_WEI = 0.001 BNB` (`min(1.15 * (gasUsed + 55_000) * effGas, 0.001 BNB, gasTankWei)`). Because Chamber 3 is untouched, recycling never affects `floorReserveBNB` or $P_{\text{floor}}$.

### 6.4 Searcher Competition Equilibrium

Model $N \ge 2$ rational BSC solvers competing via `fillBurnAuction` or zero-capital `flashFillBurnAuction`. Solver $i$ sources $Q$ tokens at convex marginal BNB cost $c_i(Q)$ (via private inventory, PancakeSwap V2/V3/Infinity, Flap Portal, or CEX-DEX routing), paying gas $g_i$ and builder bid $u_i \ge 0$, with payoff $\Pi_i(b) = B_{\text{lot}} - c_i(Q(b)) - g_i - u_i$.

**Proposition 1 (Symmetric Bertrand Fill Equilibrium and Discretization Rent Bound).** *Under $N \ge 2$ symmetric rational solvers with convex acquisition cost $c^*(Q)$ and gas cost $g^*$, the unique symmetric subgame-perfect equilibrium clears in the earliest block $b^*$ where $c^*(Q(b^*)) + g^* \le B_{\text{lot}} < c^*(Q(b^* - 1)) + g^*$. Excess solver rent per lot is bounded by one block decay step:*

$$\Pi^*_{\text{solver}} \;\le\; B_{\text{lot}} \cdot \left(1 - e^{-\lambda_t}\right) \;\approx\; \lambda_t B_{\text{lot}} \qquad (\lambda_t = \texttt{auctionDecayLambdaBps} / 10{,}000 \in [0.15\%, 2.0\%]).$$

*Proof.* Waiting past $b^*$ invites profitable single-block undercutting with $u_i = 0$ by any rival solver, collapsing equilibrium execution by backward induction to $b^*$. By convexity $c^*(e^{-\lambda_t} Q) \ge e^{-\lambda_t} c^*(Q)$ and $c^*(Q(b^* - 1)) + g^* > B_{\text{lot}}$, we obtain $B_{\text{lot}} - c^*(Q(b^*)) - g^* < B_{\text{lot}}(1 - e^{-\lambda_t})$. $\square$

With BSC's $0.45\text{ s}$ block interval and typical decay settings ($\lambda_t \in [0.15\%, 0.50\%]$ per block), single-block discretization rent stays within $0.15\%$ to $0.50\%$, roughly an order of magnitude below $2\%$ to $10\%$ AMM sandwich leakage. Zero-capital `flashFillBurnAuction` expands the active solver set $N$ by allowing capital-constrained arbitrageurs to bid competitively using only transaction gas.

---

## 7. Solvency, Monotonic Floor, and Autonomous Liveness Proofs

To avoid circularity between Universal Solvency (Theorem 2) and Strict Monotonic Floor Invariance (Theorem 3), we prove both simultaneously by joint induction across all V3 state transitions on `NeuroQuantumFlapVaultV3` and `SynapseFloorCreditBank`, accounting explicitly for zero-debt PQ Vault Locks, burn-transfer taxes ($\tau_{\text{burn}} \ge 0$), flash-burn fills, and surplus-funded default bounties.

### 7.1 Dual-Contract Accounting Definitions and Burn-Tax LTV Adjustment

Recall $S_{\text{circ}} = S_{\text{total}} - S_{\text{dead}} \ge S_{\min} = 10^{18}$, $B_{\text{total}} = B_{\text{free}} + D$ on `SynapseFloorCreditBank`, and $P_{\text{floor}} = B_{\text{total}} / S_{\text{circ}}$.

When destroying tokens in `_burnTokens` (`NeuroQuantumFlapVaultV3.sol:1184` and `SynapseFloorCreditBank.sol:554`), both contracts attempt `tryBurnNoCodeCheck(token, amt)` first and measure actual `effectiveCirculating()` reduction. If `burn()` reduces `effectiveCirculating()` directly (by decrementing `totalSupply()` or transferring internally to `0x000000000000000000000000000000000000dEaD`), the contract records the net burned quantity and returns, avoiding double-deduction. If `burn()` leaves `effectiveCirculating()` unchanged, the contract checks its own balance delta before transferring only the unspent remainder to `0x000000000000000000000000000000000000dEaD`.

At one-time binding (`vault.bindToken` and `creditBank.bindVaultAndToken`), both contracts preload Flap Portal `sellTaxRate` into `observedBurnTaxBps`, and vault burns monotonically ratchet `creditBank.observedBurnTaxBps` upward via `ratchetObservedBurnTax` whenever higher effective burn tax is observed. `SynapseFloorCreditBank.effectiveLtvBps()` (`L234`) enforces:

$$\theta_{\text{eff}}^{\text{contract}} = \min\left(\theta,\; \max(0,\; 1 - \tau_{\text{burn}} - 0.05)\right) \;\le\; \theta_{\text{eff}} \;\triangleq\; \theta(1 - \tau_{\text{burn}}) \;=\; 0.95\,(1 - \tau_{\text{burn}}).$$

**Definition 7.1 (Joint Solvency-Floor Invariant $\mathcal{J}_k$).** *A state $\mathcal{S}_k$ satisfies $\mathcal{J}_k$ iff:*
1. *(Burn-Tax-Adjusted Collateralization across All Positions):* $\forall i \in \mathcal{I}_k,\; d_i \le \theta \cdot (1 - \tau_{\text{burn}}) \cdot c_i \cdot P_{\text{floor}}^{(k)}$ (satisfied identically with $d_i = 0$ for Mode A zero-debt PQ Vault Locks),
2. *(Custody and Supply Floor Guard):* $C_{\text{total}}^{(k)} = \sum_{i \in \mathcal{I}_k} c_i \le S_{\text{circ}}^{(k)} - S_{\min}$, and
3. *(Monotonicity):* for $k \ge 1$, $P_{\text{floor}}^{(k)} \ge P_{\text{floor}}^{(k-1)}$.

### 7.2 Joint Induction Proof of Theorems 2 and 3

**Lemma 7.1 (Solvency Consequence of $\mathcal{J}_k$).** *Whenever $\mathcal{S}_k$ satisfies Definition 7.1(1)-(2):*

$$D_k \;\le\; \theta(1 - \tau_{\text{burn}}) B_{\text{total}}^{(k)} \;\le\; \theta B_{\text{total}}^{(k)} \qquad \text{and} \qquad B_{\text{free}}^{(k)} \;\ge\; (1 - \theta) B_{\text{total}}^{(k)} = 0.05\, B_{\text{total}}^{(k)}.$$

*Proof.* Summing clause (1) over all active positions $i \in \mathcal{I}_k$ (both debt-bearing and zero-debt) and invoking $C_{\text{total}}^{(k)} \le S_{\text{circ}}^{(k)} - S_{\min} < S_{\text{circ}}^{(k)}$:

$$D_k = \sum_{i \in \mathcal{I}_k} d_i \;\le\; \theta(1 - \tau_{\text{burn}}) P_{\text{floor}}^{(k)} C_{\text{total}}^{(k)} \;<\; \theta(1 - \tau_{\text{burn}}) \cdot \frac{B_{\text{total}}^{(k)}}{S_{\text{circ}}^{(k)}} \cdot S_{\text{circ}}^{(k)} \;\le\; \theta B_{\text{total}}^{(k)}.$$

Substituting $B_{\text{free}}^{(k)} = B_{\text{total}}^{(k)} - D_k$ gives $B_{\text{free}}^{(k)} \ge (1 - \theta) B_{\text{total}}^{(k)} = 0.05\, B_{\text{total}}^{(k)}$. $\square$

**Theorem 2 (Universal Solvency) and Theorem 3 (Strict Monotonic Floor Invariant).** *Starting from genesis $\mathcal{S}_0$ ($\mathcal{I}_0 = \emptyset$, $D_0 = 0$, $B_{\text{free}}^{(0)} \ge 0$, $S_{\text{circ}}^{(0)} > S_{\min}$), across every valid V3 state transition $\mathcal{S}_k \to \mathcal{S}_{k+1}$: (T1) tax sync (`_syncTaxWithReservedOutflow` partitioning `20.00%` into `researchFundReserveWei` and forwarding Chamber 3's share of `80.00%` `protocolNet` to `creditBank.depositFloorReserve`) or direct `depositFloorReserve()`, (T2) `pulseNeuralBurn` (Flap Curve, PancakeSwap V2, or PancakeSwap V3), (T3) `fillBurnAuction`, `flashFillBurnAuction`, `recycleStaleAuction`, and `pokeOracle`, (T4a) `borrowBNB` Mode A (zero-debt PQ Vault Lock), (T4b) `borrowBNB` Modes B and C (debt-bearing standard or PQ-locked loan with `grossPrincipal >= 0.001 BNB` and `0.5%` origination fee exempt from the Research Fund allocation), (T5) `repayBNB` and `repayBNBPQ`, (T6) `defaultAndBurn`, and (T7) Protocol Research Fund operations (`settleResearchFund`, `claimResearchFund`, `setResearchTreasury`), the joint invariant $\mathcal{J}_{k+1}$ holds unconditionally, including under the immutable `RESEARCH_FUND_BPS = 2000` (`20.00%`) allocation, non-zero burn taxes $\tau_{\text{burn}} \in [0, 1)$, and surplus-funded default bounties. Consequently:*

- *(Theorem 2, Universal Solvency):* *For all $k \ge 0$, $B_{\text{free}}^{(k)} \ge 0.05\, B_{\text{total}}^{(k)}$ (strictly $> 0$ whenever $B_{\text{total}}^{(k)} > 0$). Even if holders of $100\%$ of borrowable circulating supply ($S_{\text{circ}} - S_{\min}$) borrow simultaneously at maximum LTV (or mix Mode A PQ locks with Mode B/C loans), `SynapseFloorCreditBank.floorReserveBNB` remains liquid and solvent.*
- *(Theorem 3, Monotonic Floor):* *For all $k \ge 0$, $P_{\text{floor}}^{(k+1)} \ge P_{\text{floor}}^{(k)}$. Whenever $B_{\text{total}}^{(k)} > 0$ (and unconditionally on T1), strict inequality $P_{\text{floor}}^{(k+1)} > P_{\text{floor}}^{(k)}$ holds on every tax sync (T1), buyback-burn (T2), CGDA standard or flash fill (T3), debt borrow origination (T4b), and expiry default-burn (T6), while Protocol Research Fund settlement and treasury rotation (T7) never decrease $P_{\text{floor}}$.*

*Proof (by induction on transition index $k$).*

**Base Case ($k = 0$).** $\mathcal{I}_0 = \emptyset \implies D_0 = 0$, $C_{\text{total}}^{(0)} = 0 \le S_{\text{circ}}^{(0)} - S_{\min}$, and $B_{\text{free}}^{(0)} = B_{\text{total}}^{(0)} \ge 0.05\, B_{\text{total}}^{(0)}$.

**Inductive Step ($k \to k+1$).** Assume $\mathcal{J}_k$ holds at $\mathcal{S}_k$. We check all eight transition classes:

1. **(T1) Tax Sync ($\Delta > 0$) or Direct Reserve Deposit ($\Delta B_f > 0$):** By Section 3.3, under compile-time immutable `RESEARCH_FUND_BPS = 2000`, `researchFundAdded = floor(0.20 * Δ)` and $\Delta_{\text{net}} = \Delta - \texttt{researchFundAdded}$ (`80.00%` of gross $\Delta$). With `gasAdded <= floor(0.05 * protocolNet)` and `burnShare <= floor(0.75 * protocolNet)`, the floor deposit forwarded into `creditBank.floorReserveBNB` satisfies $\Delta B_f = \Delta_{\text{net}} - \texttt{gasAdded} - \texttt{burnShare} \ge 0.20\,\Delta_{\text{net}} = 0.16\,\Delta$ (unfilled Gas Tank) and $\ge 0.25\,\Delta_{\text{net}} = 0.20\,\Delta$ (full `0.05 BNB` Gas Tank)—and strictly $\Delta B_f \ge 1\text{ wei} > 0$ for every $\Delta \ge 1\text{ wei}$ by integer floor rounding—with $D' = D$ and $S'_{\text{circ}} = S_{\text{circ}}$. Thus $P'_{\text{floor}} = P_{\text{floor}} + \Delta B_f / S_{\text{circ}} > P_{\text{floor}}$, preserving clauses (1) and (2).
2. **(T2) `pulseNeuralBurn` ($\Delta B_p > 0$ from vault Chamber 2 across Flap/V2/V3, burning $\Delta S > 0$ tokens):** Because Chamber 3 sits on `SynapseFloorCreditBank`, $B'_{\text{free}} = B_{\text{free}}$ and $B'_{\text{total}} = B_{\text{total}}$, while $S'_{\text{circ}} = S_{\text{circ}} - \Delta S < S_{\text{circ}}$. Whenever $B_{\text{total}} > 0$, $P'_{\text{floor}} = B_{\text{total}} / (S_{\text{circ}} - \Delta S) > P_{\text{floor}}$, preserving clauses (1) and (2).
3. **(T3) `fillBurnAuction`, `flashFillBurnAuction`, `recycleStaleAuction`, and `pokeOracle`:** `recycleStaleAuction` and `pokeOracle` draw optional maintenance payouts strictly from vault Chamber 4 (`gasTankWei`), leaving Chamber 3 untouched ($P'_{\text{floor}} = P_{\text{floor}}$). Both `fillBurnAuction` (`tokensBurnedDead >= req`) and `flashFillBurnAuction` (by Proposition 6.1) pay from vault Chamber 1 and destroy $\Delta S > 0$ net circulating tokens outside Chamber 3, giving $B'_{\text{total}} = B_{\text{total}}$ and $S'_{\text{circ}} = S_{\text{circ}} - \Delta S$, so $P'_{\text{floor}} > P_{\text{floor}}$ whenever $B_{\text{total}} > 0$.
4. **(T4a) `borrowBNB` Mode A (zero-debt PQ Vault Lock, $c_{\text{new}} > 0$, $d_{\text{new}} = 0$):** Collateral is measured by balance delta and bounded by $C'_{\text{total}} = C_{\text{total}} + c_{\text{new}} \le S_{\text{circ}} - S_{\min}$ (clause 2). Because $d_{\text{new}} = 0$ and zero BNB moves, $B'_{\text{free}} = B_{\text{free}}$, $D' = D$, $B'_{\text{total}} = B_{\text{total}}$, $P'_{\text{floor}} = P_{\text{floor}}$, and clause (1) holds trivially ($0 \le \theta(1 - \tau_{\text{burn}}) c_{\text{new}} P'_{\text{floor}}$).
5. **(T4b) `borrowBNB` Modes B and C (debt-bearing loan, $c_{\text{new}} > 0$, user-selected $\theta_u \le \theta_{\text{eff}}^{\text{contract}}$, $d_{\text{new}} = \theta_u c_{\text{new}} P_{\text{floor}} \ge 0.001\text{ BNB}$, origination fee $f = \phi d_{\text{new}}$):** Custody enforces $C'_{\text{total}} = C_{\text{total}} + c_{\text{new}} \le S_{\text{circ}} - S_{\min}$. Origination fee $f$ is **100% exempt** from the `20.00%` Protocol Research Fund allocation (`researchFundReserveWei` is untouched); splitting routes $f_{\text{gas}} = \min(0.20 f,\; \texttt{vault.gasTankRoom()})$ directly to vault Chamber 4 (`depositGasTank()`, which does not pass through `_syncTaxWithReservedOutflow`) and keeps $f_{\text{floor}} = f - f_{\text{gas}} \ge 0.80 f > 0$ inside `floorReserveBNB`, so net BNB leaving `floorReserveBNB` is $d_{\text{new}} - f_{\text{floor}}$. Therefore $B'_{\text{free}} = B_{\text{free}} - d_{\text{new}} + f_{\text{floor}}$, $D' = D + d_{\text{new}}$, $B'_{\text{total}} = B_{\text{total}} + f_{\text{floor}} > B_{\text{total}}$, and:
   $$P'_{\text{floor}} = P_{\text{floor}} + \frac{f_{\text{floor}}}{S_{\text{circ}}} \;>\; P_{\text{floor}} \quad (\text{strict}).$$
   For liquidity sufficiency, the inductive hypothesis and $d_{\text{new}} \le \theta(1 - \tau_{\text{burn}}) c_{\text{new}} P_{\text{floor}}$ give:
   $$D' = D + d_{\text{new}} \;\le\; \theta(1 - \tau_{\text{burn}}) P_{\text{floor}}(C_{\text{total}} + c_{\text{new}}) \;<\; \theta P_{\text{floor}} S_{\text{circ}} = \theta B_{\text{total}} \;<\; \theta B'_{\text{total}}.$$
   Thus $B'_{\text{free}} = B'_{\text{total}} - D' > 0.05\, B'_{\text{total}} > 0$, confirming both $B_{\text{free}} \ge d_{\text{new}} - f_{\text{floor}}$ and the explicit `MIN_RESERVE_RATIO_BPS = 500` check hold across all reachable states. Clause (1) holds for the new and existing positions since $P'_{\text{floor}} > P_{\text{floor}}$.
6. **(T5) `repayBNB` and `repayBNBPQ` (active position $i \in \mathcal{I}$):** Returning exact $d_i$ BNB (with $d_i = 0$ for Mode A unlocks) gives $B'_{\text{free}} = B_{\text{free}} + d_i$, $D' = D - d_i$, $B'_{\text{total}} = B_{\text{total}}$, $S'_{\text{circ}} = S_{\text{circ}}$, and $C'_{\text{total}} = C_{\text{total}} - c_i \le S'_{\text{circ}} - S_{\min}$, leaving $P'_{\text{floor}} = P_{\text{floor}}$ and preserving clauses (1) and (2).
7. **(T6) `defaultAndBurn` (expired debt-bearing loan $i \in \mathcal{I}$ with $d_i > 0$; Mode A reverts `ZeroDebtVaultCannotDefault`):** Burning $c_i$ via `_burnTokens` produces effective supply reduction $c_i^{\text{eff}} = (1 - \tau_{\text{burn}}) c_i > 0$ and $S'_{\text{circ}} = S_{\text{circ}} - c_i^{\text{eff}} \ge S_{\min} > 0$. Define $\mathrm{Surplus}_i \triangleq c_i^{\text{eff}} P_{\text{floor}} - d_i$. By inductive clause (1), $d_i \le \theta c_i^{\text{eff}} P_{\text{floor}}$ with $\theta = 0.95$, so:
   $$\mathrm{Surplus}_i \;\ge\; (1 - \theta)\, c_i^{\text{eff}} P_{\text{floor}} = 0.05\, c_i^{\text{eff}} P_{\text{floor}} \;>\; 0 \qquad (\forall B_{\text{total}} > 0).$$
   Caller bounty $b_{\text{def}}$ satisfies $b_{\text{def}} \le \min(0.10\,\mathrm{Surplus}_i,\; 0.01\text{ BNB},\; B_{\text{free}})$ together with explicit post-bounty checks on both `candFloor >= floorBefore` and `candReserve * 10000 >= candBacking * 500`, retaining net surplus $\ge 0.90\,\mathrm{Surplus}_i \ge 0.045\, c_i^{\text{eff}} P_{\text{floor}} > 0$. Setting $B'_{\text{free}} = B_{\text{free}} - b_{\text{def}}$, $D' = D - d_i$, $B'_{\text{total}} = B_{\text{total}} - d_i - b_{\text{def}}$, and $C'_{\text{total}} = C_{\text{total}} - c_i \le S'_{\text{circ}} - S_{\min}$ yields:
   $$P'_{\text{floor}} - P_{\text{floor}} = \frac{B_{\text{total}} - d_i - b_{\text{def}}}{S_{\text{circ}} - c_i^{\text{eff}}} - \frac{B_{\text{total}}}{S_{\text{circ}}} = \frac{c_i^{\text{eff}} P_{\text{floor}} - d_i - b_{\text{def}}}{S_{\text{circ}} - c_i^{\text{eff}}} \;\ge\; \frac{0.045\, c_i^{\text{eff}}}{S_{\text{circ}} - c_i^{\text{eff}}} P_{\text{floor}} \;>\; 0.$$
   Clause (1) holds strictly for all remaining positions $j \in \mathcal{I} \setminus \{i\}$ because $P'_{\text{floor}} > P_{\text{floor}}$, preserving $B'_{\text{free}} \ge 0.05\, B'_{\text{total}} > 0$ via Lemma 7.1.
8. **(T7) `settleResearchFund`, `claimResearchFund(to)`, and `setResearchTreasury(newTreasury)`:** Under `nonReentrant`, `settleResearchFund()` and `claimResearchFund(to)` first execute `_syncTaxWithReservedOutflow(0)` (Transition T1, raising $P_{\text{floor}}$ strictly whenever unsynced tax $\Delta > 0$ is present), then zero `researchFundReserveWei` before transferring exact `paid` BNB externally. Both `address(vault).balance` and `totalAccountedWei()` decrease by `paid`, while `SynapseFloorCreditBank` ($B_{\text{free}}$, $D$, $C_{\text{total}}$, $S_{\text{circ}}$) is untouched, preserving $P'_{\text{floor}} \ge P_{\text{floor}}$ and clauses (1)-(2). `setResearchTreasury(newTreasury)` updates only `researchTreasury`, leaving all balance sheets unchanged.

By induction, $\mathcal{J}_k$ holds for all $k \ge 0$, proving Theorems 2 and 3. $\square$

**Proposition 2.1 (Bank-Run Conservation Identity and Zero Bad Debt).** *Unlike exogenous-collateral lending pools (where collateral liquidation slippage creates unbacked debt), `SynapseFloorCreditBank.borrowBNB` is a self-collateralized, non-recourse cash exit against the bank's own reserve. Every collateralized token $c_i$ carries a proportional claim $c_i / S_{\text{circ}}$ on $B_{\text{total}}$ worth $c_i P_{\text{floor}}$, while borrowing advances at most $d_i \le 0.95\, c_i^{\text{eff}} P_{\text{floor}}$ in native BNB. On default, burning $c_i^{\text{eff}}$ extinguishes both the receivable $d_i$ in $D$ and the $c_i^{\text{eff}}$ supply claim in $S_{\text{circ}}$ simultaneously. Zero bad-debt shortfall can occur at any default fraction, and the pure liquid cash ratio $B_{\text{free}} / S_{\text{circ}}$ for surviving token holders strictly rises after settlement.*

To illustrate this identity concretely, consider an initial bank with $B_{\text{free}} = 10.0000\text{ BNB}$, $D = 0$, $S_{\text{circ}} = 100$ tokens ($P_{\text{floor}} = 0.1000\text{ BNB/token}$, $\tau_{\text{burn}} = 0$, $\theta = 0.95$, $\phi = 0.005$ split $80\%$ floor / $20\%$ gas tank, and uncapped $10\%$ default surplus bounty $\beta_{\text{def}} = 0.10$). Note that $P_{\text{floor}}$ measures the internal BNB reserve per circulating token, not a secondary-market trading price.

| Scenario & Accounting Step | $B_{\text{free}}$ (Liquid BNB) | $D$ (Active Debt) | $B_{\text{total}}$ ($B_{\text{free}}+D$) | $S_{\text{circ}}$ (Tokens) | Liquid Cash/Token ($B_{\text{free}}/S_{\text{circ}}$) | Floor Ratio $P_{\text{floor}}$ |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Initial State** | `10.000000` | `0.000000` | `10.000000` | `100` | `0.100000` | `0.100000` |
| **Case A.1 (10% Borrow)** ($c=10$, net out `0.94525`, floor fee `0.0038`) | `9.053800` | `0.950000` | `10.003800` | `100` | `0.090538` | `0.100038` (`+0.038%`) |
| **Case A.2 (10% Default & Burn)** (`defaultAndBurn`, bounty `0.005038`) | **`9.048762`** | **`0.000000`** | **`9.048762`** | **`90`** | **`0.100542`** | **`0.100542` (`+0.542%`)** |
| **Case B.1 (99% Simultaneous Run)** ($c=99$, net out `9.357975`) | **`0.632620`** | `9.405000` | `10.037620` | `100` | `0.006326` | `0.100376` (`+0.376%`) |
| **Case B.2 (All 99% Default & Burn)** (uncapped $10\%$ bounty `0.053224`) | **`0.579396`** | **`0.000000`** | **`0.579396`** | **`1`** | **`0.579396`** | **`0.579396` (`5.79×`)** |

In Case B.1, `SynapseFloorCreditBank` disburses `9.357975 BNB` in cash while holding `0.632620 BNB > 0.501881 BNB` (the 5% reserve bound). In Case B.2, burning the 99 defaulted tokens clears all debt ($D = 0$) and leaves the surviving token backed by `0.579396 BNB` of liquid cash (or `0.622620 BNB` if settled as a single loan hitting the `0.01 BNB` bounty cap). $\square$

### 7.3 Rounding Direction and Friction-Adjusted Cash Arbitrage

**Remark 7.1 (Integer Rounding Safety).** Computing `grossPrincipal` via floor division (`(actualCollateral * floorBefore * borrowLtvBps) / (10_000 * 1e18)`) rounds downward in the bank's favor, and computing `callerBountyWei` via floor division plus explicit post-bounty floor and reserve-ratio checks guarantees integer truncation cannot erode $P_{\text{floor}}$.

**Corollary 7.1 (Oracle-Free Zero-Liquidation Property).** Because loan solvency relies solely on endogenous non-decreasing $P_{\text{floor}}$ rather than DEX spot prices, spot crashes and flash loans ($\mathcal{A}_1$) cannot trigger margin calls or cascading liquidations.

**Corollary 7.2 (Friction-Adjusted Cash Arbitrage Inequality).** Floor arbitrage in SynapseQ V3 does not sell tokens into a DEX and does not depend on DEX sell-side liquidity. When secondary spot $P_{\text{spot}}$ trades below $P_{\text{floor}}$, an arbitrageur buys $q_{\text{net}}$ delivered tokens on Flap Portal or PancakeSwap V2/V3 at all-in execution price $P_{\text{exec,buy}}^{\text{all-in}}$ (including AMM price impact and LP fee), buy tax $\tau_{\text{buy}} \ge 0$, and gas $g_{\text{arb}}$, deposits $q_{\text{net}}$ into `creditBank.borrowBNB` at `borrowLtvBps = effectiveLtvBps()`, and receives $(1 - \phi_{\text{orig}}) \cdot \theta_{\text{eff}} \cdot P_{\text{floor}} \cdot q_{\text{net}}$ in native BNB directly from `floorReserveBNB`. Atomic execution yields positive net BNB cash surplus if and only if:

$$P_{\text{exec,buy}}^{\text{all-in}}(1 + \tau_{\text{buy}}) + \frac{g_{\text{arb}}}{q_{\text{net}}} \;<\; (1 - \phi_{\text{orig}}) \cdot \theta_{\text{eff}} \cdot P_{\text{floor}} \;\approx\; 0.94525\,(1 - \tau_{\text{burn}})\, P_{\text{floor}},$$

where for a multiplicative token-deduction buy tax ($q_{\text{net}} = (1 - \tau_{\text{buy}}) q_{\text{gross}}$), the exact left-hand multiplier is $(1 - \tau_{\text{buy}})^{-1} = 1 + \tau_{\text{buy}} + O(\tau_{\text{buy}}^2)$, and for an additive input surcharge it is exact $1 + \tau_{\text{buy}}$. Actual per-transaction arbitrage capacity remains bounded by ask-side AMM liquidity below that threshold (Section 9.2).

### 7.4 Theorem 4: Autonomous Keeper Liveness and Gas-Griefing Bounds

Chamber 4 on `NeuroQuantumFlapVaultV3` funds three permissionless maintenance rails under the shared basefee-anchored cap (`SynapseMathLib.dynamicReimburseGasCap`, `contracts/lib/SynapseMathLib.sol:39`):

$$p_{\text{cap}} = \mathrm{clamp}\left(2 \cdot \texttt{block.basefee} + 0.05\text{ gwei},\; 0.12\text{ gwei},\; 20\text{ gwei}\right), \qquad p_{\text{eff}} = \min\left(\texttt{tx.gasprice},\; p_{\text{cap}}\right).$$

| Maintenance Rail | Gas Overhead | Effective Multiplier / Bounty | Per-Call Hard Cap | Eligibility Gate & Funding Source |
| :--- | ---: | :--- | :--- | :--- |
| `pulseNeuralBurn` (`L631`) | `65,000` | $R_{\text{gas}} + \min(0.003,\; \max(0.005 B_{\text{strike}},\; 0.25 R_{\text{gas}}))$ | $\min(0.006\text{ BNB},\; 5\%\text{ avail } \texttt{protocolNet}\text{ tax},\; 10\% B_{\text{strike}})$ | `gatlingReserveWei >= 0.003 BNB`; draws `gasTankWei` first, bounded `gatlingReserveWei` holdback second; never touches `researchFundReserveWei` |
| `recycleStaleAuction` (`L801`) | `55,000` | $1.15 \cdot (G_{\text{used}} + 55{,}000) \cdot p_{\text{eff}}$ | `MAX_RECYCLE_REIMBURSE_WEI = 0.001 BNB` | `block.number >= startBlock + 400`; draws `gasTankWei` only |
| `pokeOracle` (`L509`) | `45,000` | $1.00 \cdot (G_{\text{used}} + 45{,}000) \cdot p_{\text{eff}}$ (`100%` actual cost) | `MAX_POKE_REIMBURSE_WEI = 0.0005 BNB` | Stage 2 confirmation fired (`6`-`32` blk window), `\|spot - ema\| >= 15%`, `20`-block paid cooldown, `ema` changed; draws `gasTankWei` only |

**Theorem 4 (Autonomous Liveness and Gas-Griefing Resistance).** *Under the basefee-anchored cap $p_{\text{cap}}$, `SynapseUISchema.buildPulsePreview` (`previewPulsePayout`), and the three Chamber 4 maintenance rails:*

1. *(Incentive-Compatible Liveness and Zero-Cost Stage 2 Confirmation):* *Whenever market gas price satisfies $p_{\text{mkt}} \le p_{\text{cap}}$ and Chamber 4 holds sufficient balance, permissionless callers earn expected net profit $\ge 0.25\, C_{\text{gas}}$ on `pulseNeuralBurn` (exceeding the $1.15\times$ `isProfitPositive` gate) and $\ge 0.15\, C_{\text{gas}}$ on `recycleStaleAuction()`, while Stage 2 `pokeOracle()` confirmations reimburse `100%` of bounded gas cost (eliminating caller gas outlay without creating a self-poking extraction margin).*
2. *(Gas-Price Griefing Unprofitability):* *If $\mathcal{A}_5$ submits `tx.gasprice` $= M \cdot p_{\text{cap}}$ ($M > 1$), its net profit on any rail satisfies $\Pi_{\mathcal{A}_5} \le G_{\text{exec}} p_{\text{cap}}(1 + \rho_{\text{eff}} - M) < 0$ for all $M > 1 + \rho_{\text{eff}}$ ($\rho_{\text{eff}} = 0$ for `pokeOracle`, $\rho_{\text{eff}} = 0.15$ for `recycleStaleAuction`, and hard caps `0.0005` / `0.001` / `0.006` BNB). Minimum-work, Stage-2-only + `15%`-deviation + `20`-block cooldown, and `400`-block staleness gates reject empty-work spam.*
3. *(Physical Floor & Research Fund Isolation and Self-Financing):* *Because `floorReserveBNB` resides on `SynapseFloorCreditBank` and `researchFundReserveWei` is segregated from `gasTankWei` and `gatlingReserveWei`, no maintenance payout on `NeuroQuantumFlapVaultV3` can touch Chamber 3 reserves (preserving Theorems 2 and 3) or `researchFundReserveWei`. Receiving `5.00%` of `protocolNet` (`4.00%` of gross Flap tax) plus up to `20%` of `SynapseFloorCreditBank`'s Research-Fund-exempt `0.5%` origination fee (`0.10%` of $D_{\text{flow}}$), steady-state Chamber 4 self-funding holds whenever $0.04\,\tau_{\text{flap}} V_{\text{trade}} + 0.001\, D_{\text{flow}} \ge \lambda_{\text{ops}} \cdot \mathbb{E}[\text{Payout}]$, with overflow above `0.05 BNB` (`0%` tax draw once full) routed automatically to `creditBank.depositFloorReserve()`.*

*Proof.* Under $p_{\text{mkt}} \le p_{\text{cap}}$, $p_{\text{eff}} = p_{\text{mkt}}$ yields $\text{Payout} \ge 1.25\, C_{\text{gas}}$ on funded pulses, $1.15\, C_{\text{gas}}$ on funded stale recycles, and $1.00\, C_{\text{gas}}$ on eligible Stage 2 oracle pokes. Under $\texttt{tx.gasprice} = M p_{\text{cap}}$, $p_{\text{eff}} = p_{\text{cap}}$ caps payout while validator fees cost $M G_{\text{exec}} p_{\text{cap}}$, giving strict loss for $M > 1 + \rho_{\text{eff}}$. Any failed native transfer rolls back `gasTankWei`, `gatlingReserveWei`, and stats identically (`_payoutReimbursement`, `NeuroQuantumFlapVaultV3.sol:1163`). $\square$

---

## 8. BSC Mainnet Fork Benchmarks, Property-Based Arithmetic Testing, and Deployment Analysis

This document specifies the live **SynapseQ V3 (Version 2.1)** deployment incorporating the immutable `20.00%` Protocol Research Fund (`RESEARCH_FUND_BPS = 2000`) on BNB Smart Chain Mainnet (`chainId = 56`, 5/5 contracts dual-verified on BscScan V2 and Sourcify v2 `exact_match`). All metrics below come directly from five synchronized V3 repository artifacts: live BSC Mainnet deployment and dual-verification records (Blocks `#142,741,437`–`#142,741,479`), live BSC Mainnet fork execution (`artifacts/bsc-fork-benchmark-report.json`, Fork Block `#142,740,990`, `13/13` suites PASS, `20/20` security invariants), property-based 256-bit arithmetic testing (`docs/formal-verification-metrics.json`, `658,426` individual assertions across `10` suites, `10/10` PASS), deterministic Solidity `0.8.30` build records (`artifacts/reproducibility-manifest.json`, `allWithinEip170: true`, `allBytecodesReproduced: true`, `deterministicManifestSha256 = 0xe3ad21285de12119217895f76abe67730859985715c6e27dd881cb783263de98`), and live RPC read-only deployment dry-run estimates (`runtime/deployment-v3-dry-run.json`).

### 8.1 EIP-170 Bytecode Profile and BSC Mainnet Fork Gas Benchmarks

All contracts compile with Solidity `v0.8.30+commit.73712a01` (`viaIR: false`, optimizer `enabled: true, runs: 200`, `evmVersion: cancun`) and are benchmarked on a local Anvil fork of BSC Mainnet (`chainId = 56`, Block `#142,740,990` via `https://bsc-dataseed1.binance.org`).

**Table 4A: SynapseQ V3 EIP-170 Bytecode Sizes (Limit: `24,576 B`, `artifacts/reproducibility-manifest.json`)**

| Contract / Library | Source File (Lines / Bytes) | Creation Bytes | Runtime Bytes | EIP-170 Usage | Headroom | Status |
| :--- | :--- | ---: | ---: | ---: | ---: | :--- |
| `NeuroQuantumFlapVaultV3` | `NeuroQuantumFlapVaultV3.sol` (`1,377 L` / `54,607 B`) | `40,187 B` | **`22,137 B`** | `90.08%` | `2,439 B` | PASS |
| `SynapseFloorCreditBank` | `SynapseFloorCreditBank.sol` (`621 L` / `24,896 B`) | `12,102 B` | **`11,714 B`** | `47.66%` | `12,862 B` | PASS |
| `YulActorCriticBrain` | `YulActorCriticBrain.sol` (`1,076 L` / `47,621 B`) | `15,144 B` | **`12,728 B`** | `51.79%` | `11,848 B` | PASS |
| `DualPQHookeVerifier` | `DualPQHookeVerifier.sol` (`274 L` / `11,858 B`) | `6,473 B` | **`5,928 B`** | `24.12%` | `18,648 B` | PASS |
| `SynapseUISchema` | `lib/SynapseSchemaLib.sol` (`698 L` / `30,613 B`) | `16,667 B` | **`16,639 B`** | `67.70%` | `7,937 B` | PASS |
| `SynapseMathLib` | `lib/SynapseMathLib.sol` (`98 L` / `4,251 B`) | `135 B` | **`85 B`** | `0.35%` | `24,491 B` | PASS |
| `BscPqcAndCas20Lib` | `lib/BscPqcAndCas20Lib.sol` (`147 L` / `5,348 B`) | `135 B` | **`85 B`** | `0.35%` | `24,491 B` | PASS |

Verified `YulActorCriticBrain` storage layout (`reproducibility-manifest.json`, `brainStorageLayout.ok = true`): `_w1 = 0..7`, `_b1 = 8`, `_w2 = 9..13`, `_b2 = 14`, `_hPrev = 15`, `_xEma = 16`, `_w2Anchor = 17..21`, `_b2Anchor = 22`, followed by appended metadata in slot `23` and `_replayRing[0..7]` in slots `24..31`.

**Table 4B: BSC Mainnet Fork Execution Gas Benchmarks (Block `#142,740,990`, `artifacts/bsc-fork-benchmark-report.json`)**

| Contract / Entrypoint | Measured Execution Path | Gas Used | Source Reference |
| :--- | :--- | ---: | :--- |
| `YulActorCriticBrain.inferPacked` | Pure Yul packed word forward pass (warm storage) | **`19,140`** | `YulActorCriticBrain.sol:289` |
| `YulActorCriticBrain.infer` | Pure Yul `int16[8]` forward pass (warm / cold) | **`20,326`** / **`54,825`** | `YulActorCriticBrain.sol:284` |
| `YulActorCriticBrain.evolveAndInfer` | Cooldown fast path (EMA clamp, 0 SSTOREs) | **`61,227`** | `YulActorCriticBrain.sol:300` |
| `YulActorCriticBrain.evolveAndInfer` | Full TD(0) evolve + regime classify + replay ring (warm / cold / first-tx) | **`83,907`** / **`120,406`** / **`181,017`** | `YulActorCriticBrain.sol:300` |
| `YulActorCriticBrain.evolveDeepWeightsPQ` | Pre-Hooke `MlDsa65OptV4` + `GlauxSlhVerifier` + 5-rule gate | **`5,049,714`** | `YulActorCriticBrain.sol:667` |
| `NeuroQuantumFlapVaultV3.receive()` | Flap Rule 005 warm tax receipt (`< 30,000` target) | **`27,404`** | `NeuroQuantumFlapVaultV3.sol:386` |
| `NeuroQuantumFlapVaultV3.settleResearchFund` | Permissionless tax sync + isolated `20.00%` Research Fund settlement to `researchTreasury` | **`150,597`** | `NeuroQuantumFlapVaultV3.sol:467` |
| `NeuroQuantumFlapVaultV3.claimResearchFund` | `researchTreasury`-gated tax sync + direct `20.00%` Research Fund withdrawal to `to` | **`144,038`** | `NeuroQuantumFlapVaultV3.sol:472` |
| `NeuroQuantumFlapVaultV3.pokeOracle` | Two-stage EMA Stage 1 stamp / Stage 2 catch-up + Chamber 4 reimbursement | **`80,831`** / **`100,199`** | `NeuroQuantumFlapVaultV3.sol:509` |
| `NeuroQuantumFlapVaultV3.pulseNeuralBurn` | Inner Flap bonding curve (3 rounds) buy-burn + evolve + payout | **`950,473`** | `NeuroQuantumFlapVaultV3.sol:631` |
| `NeuroQuantumFlapVaultV3.pulseNeuralBurn` | Graduated PancakeSwap V2 outer DEX buy-burn + payout | **`708,063`** | `NeuroQuantumFlapVaultV3.sol:631` |
| `NeuroQuantumFlapVaultV3.pulseNeuralBurn` | Graduated PancakeSwap V3 (`exactInputSingle` + WBNB unwrap) buy-burn | **`925,479`** | `NeuroQuantumFlapVaultV3.sol:631` |
| `NeuroQuantumFlapVaultV3.pulseNeuralBurnPQ` | Pre-Hooke `ML-DSA-65` verified strike + pulse | **`4,228,814`** | `NeuroQuantumFlapVaultV3.sol:649` |
| `NeuroQuantumFlapVaultV3.fillBurnAuction` | Padé `[4/4]` CGDA fill + reserved-outflow sync + atomic burn | **`410,322`** | `NeuroQuantumFlapVaultV3.sol:827` |
| `NeuroQuantumFlapVaultV3.flashFillBurnAuction` | Zero-capital flash callback + `defaultedDelta` check + burn | **`511,407`** | `NeuroQuantumFlapVaultV3.sol:857` |
| `NeuroQuantumFlapVaultV3.recycleStaleAuction` | `400`-block stale reset + fresh lot open + Chamber 4 payout | **`142,636`** | `NeuroQuantumFlapVaultV3.sol:801` |
| `SynapseFloorCreditBank.borrowBNB` | Dynamic burn-tax LTV loan (`>= 0.001 BNB`) + `0.5%` 80/20 fee split (Research-Fund exempt) | **`468,438`** | `SynapseFloorCreditBank.sol:273` |
| `SynapseFloorCreditBank.repayBNB` | Mode B standard principal repayment + collateral release | **`67,615`** | `SynapseFloorCreditBank.sol:422` |
| `SynapseFloorCreditBank.repayBNBPQ` | Pre-Hooke `ML-DSA-65` unlock (Mode A zero-debt / Mode C debt-bearing) | **`3,720,486`** / **`3,714,788`** | `SynapseFloorCreditBank.sol:444` |
| `SynapseFloorCreditBank.defaultAndBurn` | Expired Mode B/C burn + surplus bounty + floor monotonicity | **`307,924`** | `SynapseFloorCreditBank.sol:482` |

### 8.2 Mainnet Fork Integration, Multi-Engine Fuzzing, and Adversarial Regression Suite (`13/13` PASS)

All `13` BSC Mainnet fork integration suites and all `20` security invariant checks passed at Block `#142,740,990` (`artifacts/bsc-fork-benchmark-report.json`). We distinguish live pre-existing BSC Mainnet contracts from synthetic pools created strictly inside the local Anvil fork:

**Table 5A: BSC Mainnet Fork Integration Suite Summary (Block `#142,740,990`, `13/13` PASS)**

| # | Fork Suite (`scripts/test-bsc-fork.mjs`) | Measured Fork Outcome | Status |
| :---: | :--- | :--- | :--- |
| 1 | `test1_realBscPQ` | Live mainnet `MlDsa65OptV4` and `GlauxSlhVerifier` verified Dual-PQ + Single-PQ signatures; fork verifier deployed at `0x3a027AB7b78ABAb7560f43ab83e1Ef1AD7CA8fAa` (fork-only address) | PASS |
| 2 | `test2_hookeAutoUpgrade` | Automatic cutover to BEP-736 native `0x0000000000000000000000000000000000000071` and `0x0000000000000000000000000000000000000072` with zero admin action; canonical `0` return reverts with no fallback | PASS |
| 3 | `test3_yulBrain` | Packed Yul inference (`19,140` warm gas), TD(0) evolution, Dual-PQ 5-rule upgrade (`5,049,714 gas`), `currentRegimeTelemetry()`, and `getReplayHistory()` (`replayCursor = 2`, full `uint48 epoch`) | PASS |
| 4 | `test4_flapV2AndV3` | Inner curve buy-and-burn executed directly against existing live BSC Mainnet Flap token `0xF0aCe9fc82Ee1C6d792af01D064C0EE0DFc27777` (Portal spot **`36,674,793,197 wei`**). Outer graduation routing tested on local Anvil fork-created synthetic PancakeSwap V2 pair (`0x514B1ef92b14565090bf2f134491c6815178D03c`, `708,063 gas`) and fork-created synthetic PancakeSwap V3 pool (`0x2a7AF004eaD234B9820BaD736DdB51b87a990F55`, quoted spot `49,999,999,999 wei`, `925,479 gas`); neither synthetic pool exists on live BSC Mainnet | PASS |
| 5 | `test5_cgdaFlashAndRecycle` | Standard `fillBurnAuction` (`410,322 gas`), zero-capital `flashFillBurnAuction` (`511,407 gas`, arbitrageur net profit **`+0.0036001536 BNB`** with zero initial token inventory), and `400`-block `recycleStaleAuction` (`142,636 gas`, keeper net profit **`+0.000004492548 BNB`**) | PASS |
| 6 | `test6_creditBankAndPqLock` | Standalone `SynapseFloorCreditBank` Mode A zero-debt PQ Vault Lock (zero min threshold, ECDSA `repayBNB` and `defaultAndBurn` blocked, recovered via `repayBNBPQ`), Mode B standard loan, Mode C PQ-locked loan + permissionless expiry `defaultAndBurn` | PASS |
| 7 | `test7_twoStageEmaAndCoupling` | Single-block `+100%` sandwich blocked; sustained **`+62.71%`** rally tracked via Stage 1 (`80,831 gas`) and Stage 2 (`100,199 gas`) `pokeOracle()`; crash shock escalated `surgeAggressionBps` to **`21,887 bps`** (`2.19×`) | PASS |
| 8 | `test8_zeroNetCostKeeper` | Across 10 consecutive fork pulses, unprivileged keeper grew balance from `0.0020000000 BNB` to **`0.0069626222 BNB`** (**`+0.0049626222 BNB`** net profit after gas) with zero operator funding | PASS |
| 9 | `test9_fuzzInvariants` | 60-round 10-action randomized fuzz (`6` tax syncs, `7` pulses, `1` CGDA fill, `1` flash burn, `5` borrows, `6` PQ locks, `5` repays, `0` default-burns, `12` dump/pump shocks, `2` Research Fund settlements): **`0` violations**, $P_{\text{floor}}$ rose **`+15.23%`** (`2,794,180,534` to `3,219,644,143 wei`), `brainEpoch = 34`, **`132,334,515.97`** tokens burned | PASS |
| 10 | `test10_mathAndBounds` | 240-epoch Actor anti-saturation (`maxMevSlipBps = 193 bps << 1200`), Padé `[4/4]` `LN2` seam monotonicity, `sdiv` zero-bias, dust pair rejection, return-bomb and non-canonical bool guards, `type(uint256).max` overflow checks | PASS |
| 11 | `test11_taxLtvAndBurnToDead` | Cross-contract `ratchetObservedBurnTax` dynamic LTV tightening under burn tax and zero double-deduction on `burn()`-to-`DEAD` tokens without `totalSupply()` drop | PASS |
| 12 | `test12_flashBurnAdversarial` | Malicious `IFlashBurnReceiver` under-burn theft, vault BNB siphoning, and cross-contract `creditBank.defaultAndBurn` burn-credit stealing all reverted cleanly | PASS |
| 13 | `test13_researchFund20PctIsolationAndReentrancy` | Constructor rejects `researchTreasury == 0x0`; `RESEARCH_FUND_BPS == 2000`; exact 0-wei conservation under both unfilled and full (`0.05 BNB`) Gas Tank overflow (100% gas share routed to Chamber 3); `previewPulsePayout` aligned to `80.00%` `protocolNet`; `SynapseFloorCreditBank` `0.5%` origination fee `100%` exempt; `pulseNeuralBurn` / `fillBurnAuction` / `flashFillBurnAuction` never reduce `researchFundReserveWei`; permissionless `settleResearchFund()` (`150,597 gas`), restricted `claimResearchFund(to)` (`144,038 gas`), and `nonReentrant` `setResearchTreasury(newTreasury)` verified; 5-mode malicious reentrant treasury blocked across `settleResearchFund()`, `claimResearchFund()`, and `setResearchTreasury()` with `Reentrancy()` selector **`0xab143c06`** (exact single payout, `rawBalance == totalAccountedWei()` on Vault and CreditBank) | PASS |

### 8.3 Property-Based 256-Bit Arithmetic and Randomized Invariant Testing (`658,426` Checks)

To test the exact Solidity `0.8.30` and Yul fixed-point arithmetic over larger state spaces than an EVM fork executes in seconds, `scripts/verify-math-invariants.mjs` runs deterministic 256-bit `BigInt` property-based arithmetic testing (recorded in `docs/formal-verification-metrics.json`, Node `v23.11.1`, SplitMix64 seed `20270517`, elapsed `9,443 ms`). This suite is randomized and boundary property testing, not machine-checked verification in a proof assistant such as Coq or Lean. All `10` suites passed across **`658,426` individual assertions** with zero violations.

**Table 5B: V3 Property-Based 256-Bit Arithmetic Test Results (`658,426` Assertions, `10/10` PASS)**

| Suite & Property | Sample Space | Observed Results | Status |
| :--- | :--- | :--- | :--- |
| **Suite 1: Padé `[4/4]` Decay** (Lemma 6.1) | `24,129` checks: all `60` $k\ln 2$ seams + `12,000` random samples + `{0, 1, 2^255, 2^256-1}` | `0` seam inversions; `0` adjacent 1-wei inversions; `k=1` gap `+737,272,257 wei` (vs. odd-degree `[3/3]` inversion `-388,490,198,759 wei`); max relative error **`1.474545 × 10^-9`** ($< 1.5 \times 10^{-9}$) | PASS |
| **Suite 2: `sdiv` Bias & Anti-Saturation** (Theorem 1(b)) | `170,000` checks: `20,000`-round Monte Carlo (`÷65536`, `÷4096`, `÷128`) + 20k-round full-brain noise + `5,000`-epoch `+4096`/`-4096` stress | `0` odd-symmetry violations; `sar - sdiv = -0.50455/round` (**`z = -142.71σ`**); 20k-round mean $V$: `sar` `-676.94 Q12` vs. `sdiv` `+11.99 Q12` (fixed point `0`). Over `5,000` `+4096` epochs: `maxActorWeightDrift = 256`, `maxActorBiasDrift = 83 <= 192`, `0` bound violations, max positive-reward slippage `875 bps` (mixed final `285 bps`, MEV final `100 bps`) | PASS |
| **Suite 3: Bank-Run & Default Conservation** (Theorems 2-3, Prop. 2.1) | `102,604` checks on `SynapseFloorCreditBank`: `1,600` scenarios (`1,000` mult + `600` contract additive LTV), `tau_burn ∈ {0..1000}` bps, `22,229` loans, `14,326` defaults | `0` bad-debt events; `0` floor monotonicity violations; `0` `MIN_RESERVE_RATIO_BPS = 500` violations; min $B_{\text{free}}/B_{\text{total}}$ = **`5.189%`** (additive) / **`5.193%`** (multiplicative); min 100%-default residual **`5.001%`** / **`5.009%`** ($\ge 4.5\%$) | PASS |
| **Suite 4: Friction-Adjusted Arbitrage** (Corollary 7.2) | `414` checks: all `6` pairs $(\tau_{\text{buy}} \in \{3\%, 5\%\}) \times (\tau_{\text{burn}} \in \{0\%, 3\%, 5\%\})$, `0.50%` orig + `0.25%` AMM fee | Exact thresholds **`84.86%` to `91.46%`** of $P_{\text{floor}}$; `14` to `20` cycles/regime; **`0` DEX sell orders**; arbitrageur profit `0.0732` to `0.1429 BNB`; every cycle raised $P_{\text{floor}}$; unprofitability confirmed above threshold | PASS |
| **Suite 5: Dynamic Gas Cap & Keeper Gate** (Theorem 4) | `2,120` checks: `0.01` to `500 gwei` + `2^255` + `2^256-1`; `240k`-gas and `520k`-gas keeper sweeps | `0` overflows; `0` cap monotonicity violations; `45/45` profitable pulses in `0.05` to `20 gwei` (min ratio `125%`, `+0.03620525 BNB`); `0` black-swan executions in `50` to `500 gwei` (`0 wei` loss); `520k`-gas `115%` cutover **`10.0334 gwei`** | PASS |
| **Suite 6: Single-Block Flash Shield** (Theorem 1(a)) | `24,024` checks: `1,000` random initial states $\times$ `12,004` single-block shocks (`-99%` crash and `+1000x` pump) | `0` bound violations; fast-path max $|\Delta \tilde{x}| = 512$, `0` SSTOREs, `0` weight drift; evolve-path 1st call max $|\Delta w| = 16$, 2nd same-block call `0` evolutions; `-99%` surge spoofing `-84.4%`, slippage spoofing `-89.8%`; `+1000x` surge `-90.6%`, slippage `-84.7%` | PASS |
| **Suite 7: Two-Stage Geometric EMA Oracle** (Prop. 3.1) | `22,024` checks: `5,000` scenarios (`2,500` attack + `2,500` sustained trends) under `MIN_CONFIRM_BLOCKS = 6`, `MAX_OBS_AGE_BLOCKS = 32`, `MAX_STAGE2_STEPS = 4`, mandatory post-Stage-2 obs clear | Max single-step attack move **`5%`**; `0` excess above `min(spot, emaObsSpotWei)`; `0` sub-6-block, stale-35-block, 2-block front-run, or chained post-Stage-2 violations (`500` stale-expiry + `2,500` 2-block front-run + `500` post-Stage-2 chained tests); sustained `+54%` converged in **`2` confirmation rounds (`4` txs, `14` blocks, `0 bps` residual)** vs. `15` single-stage txs (`3.75x` speedup); `2,500/2,500` sustained trends beat single-stage (`6.73` vs. `15.11` avg txs to `1%` tol) | PASS |
| **Suite 8: Flash Dutch Auction & 400-Block Recycle** (Prop. 6.1, Sec. 6.3) | `12,144` checks: `2,000` rounds across `tau_buy, tau_burn ∈ {0, 300, 500}` bps and `0.2%` to `5.0%` slippage | **`1,472` profitable zero-capital fills** (`184.823699 BNB` paid, `2,069,377` tokens burned, `+0.956239 BNB` searcher profit) + **`528` `400`-block stale recycles**; `500` early unprofitable fills, `500` under-burn theft attempts, `500` cross-contract `creditBank.defaultAndBurn` double-count attempts, and `500` vault balance drain attempts blocked; **`0` leakage, theft, or balance violations** | PASS |
| **Suite 9: V3 `sqrtPriceX96` & PQ Vault Lock Solvency** (Prop. 3.2, Prop. 5.1) | `77,151` checks: `5,000` V3 prices (`1e-12` to `1e6` BNB/token) + `416` out-of-range `sqrtPriceX96` probes + `1,000` mixed PQ lock scenarios (`13,149` positions + `2,000` dust-debt probes) | V3 pricing: **`416/416`** out-of-range `sqrtPriceX96` rejected (`0` leaks), `0` overflows, max relative error `9.22 × 10^-7 < 10^-6`, monotonic `2^128` seam verified. PQ locks: **`2,000/2,000`** `< 0.001 BNB` dust-debt loans rejected; **`6,478`** Mode A zero-debt PQ locks (incl. `1,000` micro-dust locks) + `4,735` Mode C debt PQ locks (`2,340` at exact `9500 bps`) + `1,936` Mode B loans; `6,478` zero-debt default probes and `11,213` ECDSA bypass attempts blocked; `6,671` debt defaults settled and `6,478/6,478` Mode A locks recovered via `repayBNBPQ`; **`0` bad debt / `0` violations**, min cash ratio **`10.009%`**, min zero-debt holder floor gain **`+3.72%`** | PASS |
| **Suite 10: 20% Protocol Research Fund Conservation & Floor Monotonicity** (Sec. 3.3, Thms. 2–3) | `223,816` checks: `10,000` random + `456` edge-matrix wei splits (`6,666` unfilled + `3,334` full `0.05 BNB` Gas Tank overflow) + `1,000` integrated scenarios (`12,000` tax syncs, `6,000` Research Fund settlements, `11,998` pulses, `4,000` loans, `4,000` defaults) | Exact 0-wei conservation across `11,768.166259 BNB` gross tax (`2,353.633251 BNB` Research Fund accrued, `2,155.730375 BNB` settled); **`0` wei conservation, `RESEARCH_FUND_BPS` cap, Gas Tank cap, full-tank overflow, `previewPulsePayout`, floor monotonicity, vault solvency, CreditBank 5% reserve ratio, Research Fund isolation, or CreditBank origination-fee leakage violations**; min observed floor gain **`+3.113%`** | PASS |

### 8.4 Mainnet Deployment Cost, Keeper Footprint, and V3 Contract Registry

Live BSC Mainnet deployment of the full 5-contract core stack plus irreversible `brain.bindVault()` across Blocks `#142,741,437`–`#142,741,479` (`2027-01-01T11:13:12Z`) consumed **`16,058,341 gas`** (**`0.00192700092 BNB`** at `0.12 gwei`: `DualPQHookeVerifier` `1,344,334`, `YulActorCriticBrain` `3,475,550`, `SynapseFloorCreditBank` `2,615,768`, `NeuroQuantumFlapVaultV3` with constructor-deployed `SynapseUISchema` `8,574,761`, and `brain.bindVault` `47,928`), matching the read-only live dry-run simulation at Block `#142,740,990` (`runtime/deployment-v3-dry-run.json`, **`16,206,315 gas`** core / `16,456,315 gas` with optional one-time token binding, all four live `eth_estimateGas` / `eth_call` probes passing). Under steady-state `2.5 s` RPC polling with no headless browser (`Node v23.11.1`), the off-chain permissionless keeper process uses `~12.1 MB` V8 Heap, `~79-81 MB` Linux `VmRSS` (`VmHWM 89.21 MB`), and `0.63%` CPU.

Table 6 lists every canonical BSC Mainnet dependency and all five live, dual-verified SynapseQ V3.1 contracts (`BscScan V2 + Sourcify v2 exact_match`) using full 42-character EIP-55 checksummed addresses. No deprecated V2 vault or token addresses are included.

**Table 6: BSC Mainnet Infrastructure and Live Verified SynapseQ V3.1 Contract Registry (Full 42-Char EIP-55 Addresses)**

| Component | Network / Status | Full 42-Char EIP-55 Address | Verified `EXTCODEHASH` / Live Deployment Digest |
| :--- | :--- | :--- | :--- |
| BSC Flap Portal (`IPortal`) | BSC Mainnet (56), Live | `0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0` | Canonical BSC Flap Mainnet Portal |
| BSC Flap Guardian (`VaultBase`) | BSC Mainnet (56), Live | `0x9e27098dcD8844bcc6287a557E0b4D09C86B8a4b` | Canonical BSC Flap Mainnet Guardian |
| PancakeSwap V2 Router | BSC Mainnet (56), Live | `0x10ED43C718714eb63d5aA57B78B54704E256024E` | Canonical BSC PancakeSwap V2 Router |
| PancakeSwap V2 Factory | BSC Mainnet (56), Live | `0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73` | Canonical BSC PancakeSwap V2 Factory |
| PancakeSwap V3 SmartRouter | BSC Mainnet (56), Live | `0x13f4EA83D0bd40E75C8222255bc855a974568Dd4` | Canonical BSC PancakeSwap V3 SmartRouter |
| PancakeSwap V3 Factory | BSC Mainnet (56), Live | `0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865` | Canonical BSC PancakeSwap V3 Factory |
| Wrapped BNB (`WBNB`) | BSC Mainnet (56), Live | `0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c` | Canonical BSC WBNB |
| BEP-702 `CAS20` Factory | BSC Mainnet (56), Live | `0xCA5f000000000000000000000000000000000000` | Native BEP-702 Precompiled Factory |
| `MlDsa65OptV4` (FIPS-204 Fallback) | BSC Mainnet (56), Live | `0xaf966D966D97883a8Bb52f57a8933AC36FB77126` | `EXTCODEHASH`: `0x09e363e311b1564a9d96d288992b9c6e80e17b89dea8665e47f4fa9764fbe802` |
| `GlauxSlhVerifier` (FIPS-205 Fallback) | BSC Mainnet (56), Live | `0xaA9B58FF401A68C546c6367549f37A8E91D45011` | `EXTCODEHASH`: `0xe12f569992d5fe0c2c122e12f661ee1af45c14df882f3c4f37258f42b4207039` |
| BEP-736 Native `ML-DSA-65` | BSC Hooke (56), Protocol | `0x0000000000000000000000000000000000000071` | Native BSC Hooke Precompile |
| BEP-736 Native `SLH-DSA-128s` | BSC Hooke (56), Protocol | `0x0000000000000000000000000000000000000072` | Native BSC Hooke Precompile |
| Burn Address (`DEAD`) | BSC Mainnet (56), Protocol | `0x000000000000000000000000000000000000dEaD` | Irreversible Burn Sink |
| Zero Address | BSC Mainnet (56), Protocol | `0x0000000000000000000000000000000000000000` | Null Owner / Burn Sink |
| `DualPQHookeVerifier` | BSC Mainnet (56), Live · BscScan V2 + Sourcify `exact_match` *(a)* | `0x7C3A04439bd33b0C09Fc32e3D9a949Cd095772Cc` | Block `#142,741,437` · Runtime SHA-256: `0xd3d1a924b6778d6b85ed1c4f84d2cd96829b12cfda01e4ff3598a63cffd27bce` |
| `YulActorCriticBrain` | BSC Mainnet (56), Live · BscScan V2 + Sourcify `exact_match` *(a)* | `0x9a5eF4C9DC0c754A91E84cfcF8E71c0980F50124` | Block `#142,741,447` · Runtime SHA-256: `0x6e09846e36f6896a3d3d649d1be296a35c85542f01b957bba2ebf624017dd493` |
| `SynapseFloorCreditBank` | BSC Mainnet (56), Live · BscScan V2 + Sourcify `exact_match` *(a)* | `0xDc9a861Da46a851aa8C1bE059690355D9Da917b1` | Block `#142,741,458` · Runtime SHA-256: `0x79ff9a0ed7b00de50eee87053d2fe8ad9fb7e3405ebc5eb6146b1bd03930aa46` |
| `NeuroQuantumFlapVaultV3` | BSC Mainnet (56), Live · BscScan V2 + Sourcify `exact_match` *(a)* | `0xC57d4f8D67Dd47C886aB163738FEA9E76a020666` | Block `#142,741,469` · Runtime SHA-256: `0x43045f786ea17993f4389b29bd10be30ecaac7a6acb56b8acc6604a90bf5ef2b` |
| `SynapseUISchema` | BSC Mainnet (56), Live · BscScan V2 + Sourcify `exact_match` *(a)* | `0xb44EFefba8f6E5001C066922c4d944e8998Bc11b` | Block `#142,741,469` · Live `EXTCODEHASH`: `0xf5e1888fb083d6adf6974593a403b419f56e2e01dde58f967509913bb0b3db66` |

*(a) Live BSC Mainnet SynapseQ V3.1 deployment (`RESEARCH_FUND_BPS = 2000`, `researchTreasury = 0xA09F4bB2a7aA213af519EeFc5579751a08811aBB`, `deterministicManifestSha256 = 0xe3ad21285de12119217895f76abe67730859985715c6e27dd881cb783263de98`): all five contracts deployed across Blocks `#142,741,437`–`#142,741,479` (`DualPQHookeVerifier` tx `0x9ac5bf99...8c32`, `YulActorCriticBrain` tx `0x61f224e9...c54e`, `SynapseFloorCreditBank` tx `0x28ac0602...1194`, `NeuroQuantumFlapVaultV3` + `SynapseUISchema` tx `0xc9dc6f7f...e4f2`, irreversible `brain.bindVault` tx `0x1ed8ed75...43b2`) and 5/5 dual-verified on BscScan V2 (`https://bscscan.com/address/<addr>#code`) and Sourcify v2 (`https://repo.sourcify.dev/contracts/full_match/56/<addr>/`, `exact_match`). Live on-chain verification confirmed `RESEARCH_FUND_BPS() == 2000`, `brain.vaultBound() == true`, `SynapseUISchema` `EXTCODEHASH == 0xf5e1888f...b3db66`, and `tokenBound() == false` awaiting Flap token launch.*

---

## 9. Scope, Limitations, and Out-of-Scope Risks

### 9.1 Protocol-Level Invariants

Under standard BSC EVM execution semantics and the assumptions of Sections 2 through 7, SynapseQ V3 enforces six accounting, control, and custody properties:

1. **Dual-Balance-Sheet Solvency and Exact Tax Conservation (Sec. 3.3, Theorem 2, and Proposition 2.1):** `SynapseFloorCreditBank.floorReserveBNB` sits physically on the credit bank's own address and satisfies $B_{\text{free}} \ge 0.05\, B_{\text{total}}$ across all reachable states, even under 100% simultaneous borrowing of borrowable circulating supply mixed with Mode A PQ locks, with zero bad-debt deficit on default. Simultaneously, `NeuroQuantumFlapVaultV3` enforces exact wei-by-wei tax conservation (`researchFundAdded + gasAdded + auctionAdded + gatlingAdded + floorAdded = Δ`) and satisfies $\texttt{address(vault).balance} \ge B_{\text{accounted}}^{\text{vault}}$ across every CEI transition, including zero-capital flash-burn callbacks (Proposition 6.1) and `nonReentrant` Research Fund settlements (`settleResearchFund` / `claimResearchFund`).
2. **Monotonic Floor Backing Ratio (Theorem 3):** Even with the compile-time immutable `20.00%` Protocol Research Fund (`RESEARCH_FUND_BPS = 2000`), the endogenous BNB-per-token backing ratio $P_{\text{floor}} = (B_{\text{free}} + D) / S_{\text{circ}}$ never decreases across any transition on either contract (including Research Fund settlement and treasury rotation) and strictly increases on every tax sync ($\ge 16.00\%$ gross unfilled / $\ge 20.00\%$ gross full Gas Tank forwarded to Chamber 3), direct reserve deposit, buyback burn (Flap Curve, PancakeSwap V2, or PancakeSwap V3), standard or flash CGDA fill, debt borrow origination (`>= 0.001 BNB`, with `0.5%` origination fees `100%` exempt from Research Fund deduction), and expiry default-burn, including under burn-transfer taxes via dynamic LTV tightening.
3. **Bounded Neural Evolution and On-Chain Observability (Theorem 1):** Neural weights remain inside $[-8192, 8192]$, Actor heads stay inside their Dual-PQ anchor trust region (`±256` weights, `±192` biases), read-only and evolving input filters bound single-block shifts to `±512` Q12, fixed projection $\Pi_{\mathcal{C}}$ decouples neural outputs from solvency, and `currentRegimeTelemetry()` plus `getReplayHistory()` expose the latest 8 evolution epochs with full `uint48 epoch` numbers directly on-chain.
4. **Two-Stage EMA and V3 Pricing Integrity (Propositions 3.1 and 3.2):** Single-block and sub-6-block spot manipulation shifts `emaPriceWei` by at most $\pm 5\%$, stale observations expire after `32` blocks, Stage 2 caps catch-up at `4` geometric steps (`+21.55%` / `-18.55%`) and clears the observation anchor immediately afterward, same-tx slippage and auction opening anchor to pre-tx `prevEma`, and PancakeSwap V3 reads enforce factory `getPool` match, `liquidity() > 0` during discovery, `[MIN_SQRT_RATIO, MAX_SQRT_RATIO]` bounds, overflow-free `priceFromSqrtPriceX96`, and post-swap WBNB zero-approval and unwrap refund.
5. **Solver Competition and Keeper Liveness (Proposition 1 and Theorem 4):** Under $N \ge 2$ competing solvers (broadened by zero-capital `flashFillBurnAuction`), CGDA single-block discretization rent is bounded by $B_{\text{lot}}(1 - e^{-\lambda_t})$. Permissionless callers earn bounded positive margins on `pulseNeuralBurn` and `recycleStaleAuction()` (`400` blocks) and `100%` bounded gas reimbursement on Stage 2 `pokeOracle()` confirmations (`20`-block cooldown) whenever $p_{\text{mkt}} \le p_{\text{cap}}$ and Chamber 4 is funded, while inflated-gas griefing is strictly unprofitable.
6. **Governance Privilege Boundary, Dual-PQ Weights, and User-Level PQ Custody (Theorem 5.1 and Proposition 5.1):** No protocol `owner`, pause switch, proxy upgrade, or arbitrary withdrawal function exists across any of the five contracts (`SynapseFloorCreditBank.owner = 0x0000000000000000000000000000000000000000`). The sole beneficiary role (`researchTreasury`) is hard-capped at compile time to the isolated `20.00%` (`RESEARCH_FUND_BPS = 2000`) Protocol Research Fund reserve (`researchFundReserveWei`), with zero access to the remaining `80.00%` (`protocolNet`) chambers or `SynapseFloorCreditBank`. Deep weight upgrades require forging both `ML-DSA-65` and `SLH-DSA-SHA2-128s` over action-bound hash-chain digests while passing the 5-rule on-chain benchmark. Individual holders can additionally lock positions in `SynapseFloorCreditBank` under personal `ML-DSA-65` public key hashes (`repayBNBPQ`), protecting zero-debt positions indefinitely with zero minimum threshold against ECDSA key theft or Shor's algorithm without impairing bank solvency on expired debt positions.

### 9.2 Assumptions and Out-of-Scope Risks

Several economic, operational, and external-dependency risks lie outside the protocol's on-chain invariants.

First, Theorem 3 governs only the internal BNB-per-token reserve ratio $P_{\text{floor}}$, not the secondary-market trading price $P_{\text{spot}}$. Market participants who buy tokens on Flap Portal or PancakeSwap V2/V3 at a premium $P_{\text{spot}} \gg P_{\text{floor}}$ remain fully exposed to secondary-market drawdowns toward the friction-adjusted cash-exit band $(1 - \phi_{\text{orig}})\theta_{\text{eff}} P_{\text{floor}} / (1 + \tau_{\text{buy}})$ (and lower during transient dislocations). No secondary-market price level, BNB return, or fiat return is guaranteed.

Second, all vault and credit-bank reserves are denominated in native BNB. Any decline in the fiat exchange rate of BNB reduces the fiat value of $P_{\text{floor}}$ proportionally even while BNB-denominated $P_{\text{floor}}$ increases.

Third, while Corollary 7.2 gives the friction-adjusted profitability boundary for cash arbitrage through `borrowBNB`, single-transaction arbitrage volume remains bounded by available ask-side AMM liquidity below that threshold, token transfer taxes, and block inclusion competition; temporary trades below the cash-exit band can occur before arbitrage clears them.

Fourth, although $P_{\text{floor}}$ never decreases at zero trading volume, floor growth rate and Chamber 4 gas-tank replenishment depend on ongoing trading volume $V_{\text{trade}}$ or credit origination volume $D_{\text{flow}}$. If prolonged zero volume drains `gasTankWei` to zero, permissionless callers may still invoke `pulseNeuralBurn`, `pokeOracle()`, and `recycleStaleAuction()` at their own gas expense, while profit-motivated automated execution pauses until new inflows refill the tank.

Fifth, cryptographic custody responsibilities apply to governance keys, `researchTreasury`, and individual users. Protocol weight governance assumes physically isolated offline custody of $(\text{sk}_{\text{ML}}, \text{sk}_{\text{SLH}})$ (Assumption 5.1); even if both governance keys were compromised, an attacker still could not withdraw BNB, pause execution, or bypass the 5-rule benchmark or fixed policy bounds $\Pi_{\mathcal{C}}$. Similarly, if the `researchTreasury` address were compromised, exposure is strictly bounded to accrued and future `20.00%` `researchFundReserveWei` allocations (`setResearchTreasury` / `claimResearchFund`), while the remaining `80.00%` `protocolNet` chambers, `SynapseFloorCreditBank` floor reserve, locked user collateral, and neural parameters remain unreachable. For individual holders using Mode A (zero-debt `PQ Vault Lock`), losing the personal `ML-DSA-65` secret key makes the locked tokens permanently unrecoverable because there is no admin override and Mode A positions cannot default. For Mode C (debt-bearing PQ-locked loans), losing the personal `ML-DSA-65` secret key prevents repayment prior to maturity, after which permissionless `defaultAndBurn` burns the collateral.

Finally, live execution depends on the correctness and liveness of BSC L1 consensus, Flap Portal (`0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0`), PancakeSwap V2 (`0x10ED43C718714eb63d5aA57B78B54704E256024E`), PancakeSwap V3 (`0x13f4EA83D0bd40E75C8222255bc855a974568Dd4` and `0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865`), the pre-Hooke EVM verifiers (`0xaf966D966D97883a8Bb52f57a8933AC36FB77126` and `0xaA9B58FF401A68C546c6367549f37A8E91D45011`), and the bound token contract itself.

---

## 10. Open-Source Verification, Reproducibility, and Flap V6 Integration

### 10.1 Deterministic Compilation and Dual-Explorer Verification

All SynapseQ V3 contracts compile deterministically under Solidity `v0.8.30+commit.73712a01` with `viaIR: false`, `optimizer: { enabled: true, runs: 200 }`, and `evmVersion: "cancun"` (`allBytecodesReproduced: true` in `artifacts/reproducibility-manifest.json`). Keeping `viaIR: false` avoids IR-pipeline verification discrepancies across block explorers while retaining low-gas neural and pricing loops inside explicit inline Yul blocks.

- **All-production Standard-JSON input** (`artifacts/verify/all-production.standard-json.json`, `189,888 B`, 10 source files): SHA-256 `0xb28435aba2e931699be38c46977d9e44520662c01cccc7999ebdbdf7d85cccb7`
- **Reproducibility manifest** (`artifacts/reproducibility-manifest.json`): deterministic SHA-256 `0xe3ad21285de12119217895f76abe67730859985715c6e27dd881cb783263de98`

**Table 7: Production V3 Source File Integrity Digests (`artifacts/reproducibility-manifest.json`)**

| Production Source File | Size (`B` / Lines) | SHA-256 Digest |
| :--- | ---: | :--- |
| `NeuroQuantumFlapVaultV3.sol` | `54,607 B` / `1,377 L` | `0x245592fb0b65d6eb9fd94f474049047d637c2a50e27bfabf70fc2c6f06afe778` |
| `SynapseFloorCreditBank.sol` | `24,896 B` / `621 L` | `0xa2ffd28669d304d4ae8bcc2802352590c0134d6656833a27641250db72aa6cd9` |
| `YulActorCriticBrain.sol` | `47,621 B` / `1,076 L` | `0xea35d9ff020e77dab1cfd81370d66cd04425bfeadda0e4749b56c763f7f1844a` |
| `DualPQHookeVerifier.sol` | `11,858 B` / `274 L` | `0xc08fc1a33479caaf72b5068550cdd739d59a046990f6f80144b00a79d0cb530c` |
| `lib/SynapseSchemaLib.sol` | `30,613 B` / `698 L` | `0xc16257b72cd9f8ca8619f0a79363bd065c607401e909bdd20489d3541733ff30` |
| `lib/BscPqcAndCas20Lib.sol` | `5,348 B` / `147 L` | `0x329a3e50b4b681488e5639499bd804219c8eec57fbd0315e99bc48790d75f696` |
| `lib/SynapseMathLib.sol` | `4,251 B` / `98 L` | `0x10d6756d6dde6329b7396979dd4e5c061de97d011c0121b93265a7334b3843eb` |
| `flap/IPortal.sol` | `2,669 B` / `114 L` | `0xf07bc57f716f34d773b5a946c44a5481d0b50e9dad650eb9b022dafdb0e748b8` |
| `flap/FlapVaultBase.sol` | `1,637 B` / `48 L` | `0xbbda7363e0ce2daf48137d6875c9c1b4d80506f4b7a0c1c9c2448d80058fcc3d` |
| `flap/IVaultSchemasV1.sol` | `789 B` / `45 L` | `0x7700b5e9d012b246a3451cf3407d3c30063b08896865800aec12558a58f9c066` |

Auditors can reproduce compilation, fork benchmarks, property-based 256-bit arithmetic testing, and dual-explorer verification with:

```bash
npm run train       # Train and check 5-rule / 4-regime packed INT16 initial weights
npm run compile     # Deterministic solc 0.8.30 (viaIR: false) build + EIP-170 check
npm run manifest    # Generate BscScan V2 / Sourcify v2 Standard-JSON + SHA-256 manifest
npm run test:fork   # Run BSC Mainnet Anvil fork benchmark and adversarial regression suite
npm run test:math   # Run property-based 256-bit arithmetic test suite
npm run verify      # Submit Standard-JSON to BscScan V2 and exact-match metadata to Sourcify v2
```

For post-deployment on-chain verification across all five contracts (`DualPQHookeVerifier`, `YulActorCriticBrain`, `SynapseFloorCreditBank`, `NeuroQuantumFlapVaultV3`, `SynapseUISchema`), submit Standard-JSON input plus constructor arguments to BscScan V2 (`https://api.etherscan.io/v2/api?chainid=56&module=contract&action=verifysourcecode`) and exact source/metadata to Sourcify v2 (`https://sourcify.dev/server/v2/verify/56/<contractAddress>`), then verify that `mlVerifierCodehash` and `slhVerifierCodehash` match `eth_getCodeHash` of the two mainnet fallback verifiers, `vault.RESEARCH_FUND_BPS() == 2000`, `vault.researchTreasury() != 0x0`, `brain.vaultBound() == true`, `creditBank.bound() == true`, `vault.tokenBound() == true`, both `vault.solvencyInvariantCheck().ok == true` and `creditBank.solvencyInvariantCheck().ok == true`, and `brain.evaluateCurrentBenchmarks()` satisfies all five rules.

### 10.2 Flap Tax V6 (`VaultBaseV3`) and BEP-702 `CAS20` Integration

`NeuroQuantumFlapVaultV3` conforms to `VaultBaseV3` (`contracts/flap/FlapVaultBase.sol`), exposing `_getPortal()`, `_getGuardian()`, `vaultSpecVersion() == "v3"`, `vaultQuoteToken() == 0x0000000000000000000000000000000000000000`, and `description()`. Its constructor deploys immutable `SynapseUISchema` (`vaultType = "SYNAPSE-PQ3"`), offloading `vaultUISchema()`, `requiredAuctionTokens()`, venue/price resolution, oracle/tensor/reward math, `previewPulsePayout()`, and `vaultTelemetry()` via `STATICCALL` so the core vault stays well below EIP-170's `24,576`-byte limit (`22,137 B`, `90.08%`). Pre-seeding `_receiveNonce = 1` in the constructor keeps `receive()` (`L386`) at `27,404 gas` (`< 30,000` Flap Rule 005 ceiling) with zero external calls. On swaps, the vault executes inner curve trades through `IPortal.swapExactInput`, latches either PancakeSwap V2 or factory-verified PancakeSwap V3 upon `TokenStatus.DEX` and canonical pool validation, and uses `BscPqcAndCas20Lib` throughout for zero-bytecode BEP-702 `CAS20` compatibility.

---

## 11. References

1. **National Institute of Standards and Technology (NIST).** *Module-Lattice-Based Digital Signature Standard (ML-DSA).* FIPS PUB 204, August 2024.
2. **National Institute of Standards and Technology (NIST).** *Stateless Hash-Based Digital Signature Standard (SLH-DSA).* FIPS PUB 205, August 2024.
3. **P. W. Shor.** *Polynomial-Time Algorithms for Prime Factorization and Discrete Logarithms on a Quantum Computer.* SIAM Journal on Computing, 26(5):1484-1509, 1997.
4. **M. Zhandry.** *A Note on the Quantum Collision and Set Equality Problems.* Quantum Information & Computation, 15(7&8):557-567, 2015.
5. **P. Daian, S. Goldfeder, T. Kell, Y. Li, X. Zhao, I. Bentov, L. Breidenbach, and A. Juels.** *Flash Boys 2.0: Frontrunning in Decentralized Exchanges, Miner Extractable Value, and Consensus Instability.* IEEE S&P, pp. 910-927, 2020.
6. **H. Adams, N. Zinsmeister, M. Salem, R. Keefer, and D. Robinson.** *Uniswap v3 Core.* Technical Whitepaper, March 2021.
7. **J. Milionis, C. C. Moallemi, T. Roughgarden, and A. L. Zhang.** *Automated Market Making and Loss-Versus-Rebalancing.* arXiv:2208.06046, 2022.
8. **F. Frankie, D. Robinson, and A. White.** *Gradual Dutch Auctions.* Paradigm Research, April 2022.
9. **T. Roughgarden.** *Transaction Fee Mechanism Design.* ACM EC '21, p. 792, 2021.
10. **R. S. Sutton and A. G. Barto.** *Reinforcement Learning: An Introduction* (2nd ed.). MIT Press, 2018.
11. **BNB Chain Evolution Proposals.** *BEP-736: Native Post-Quantum Signature Verification Precompiles (`0x0000000000000000000000000000000000000071` ML-DSA-65 & `0x0000000000000000000000000000000000000072` SLH-DSA-SHA2-128s, Hooke Upgrade)* and *BEP-702: Native Precompiled `CAS20` Asset Standard*.
12. **Ethereum Improvement Proposals.** *EIP-170: Contract Code Size Limit (`24,576` bytes)* and *EIP-2929: Gas Cost Increases for State Access Opcodes*.
