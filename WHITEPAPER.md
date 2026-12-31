# SYNAPSE-PQ27 (`NeuroQuantumFlapVaultV2`): On-Chain Actor-Critic Treasury Control, Gradual Dutch Burn Auctions, Post-Quantum Governance, and Non-Recourse Floor Credit on BNB Smart Chain

**Authors:** SynapseQ Research  
**Repository:** `https://github.com/synapseq-research/synapseq`  
**Version:** 1.0 | **Target Network:** BNB Smart Chain (`chainId = 56`)  
**Compiler:** Solidity `0.8.30` (`v0.8.30+commit.73712a01`, `viaIR: false`, optimizer `runs: 200`, `evmVersion: cancun`)

---

## Abstract

Automated tax vaults deployed alongside bonding-curve token launchpads suffer from four recurring design flaws. Public AMM buybacks leak value to sandwich searchers, static allocation rules perform poorly across shifting liquidity regimes, ECDSA administrative keys introduce both centralization risk and long-term quantum exposure, and vaults without endogenous liquidity backing or self-funded maintenance lose liveness when trading slows or gas spikes. We specify **`NeuroQuantumFlapVaultV2` (`SYNAPSE-PQ27`)**, a zero-owner, non-pausable treasury protocol built for BNB Smart Chain (BSC) Flap Tax V6 tokens.

The protocol splits native BNB tax inflows across four accounting-isolated chambers: a continuous gradual Dutch auction (CGDA) burn chamber driven by a wei-monotone Padé `[4/4]` exponential decay curve, a recursive buyback-and-burn chamber that routes automatically across the Flap bonding curve and graduated PancakeSwap V2 pools, a zero-liquidation credit bank backed by a segregated BNB floor reserve, and a basefee-anchored gas reimbursement tank for permissionless keepers. Allocation splits, auction decay speed, buyback aggression, and slippage ceilings are adjusted on-chain by `YulActorCriticBrain`, a bit-packed `int16` Actor-Critic controller stored in 15 EVM parameter slots with odd-symmetric `sdiv` arithmetic, read-only input filtering, and trust-region bounds anchored to offline weights. Deep parameter upgrades require simultaneous NIST FIPS-204 (`ML-DSA-65`) and FIPS-205 (`SLH-DSA-SHA2-128s`) signatures bound to a rolling hash chain, with automatic cutover to BSC BEP-736 native precompiles upon activation.

We prove four protocol-level properties: bounded neural state evolution and flash-loan resistance (Theorem 1), credit-bank solvency under 100% simultaneous borrowing with zero bad debt on default (Theorem 2 and Proposition 2.1), monotonic non-decrease of the BNB-denominated floor backing ratio $P_{\text{floor}}$ across all state transitions including burn-taxed tokens (Theorem 3), and incentive-compatible keeper liveness with bounded gas-griefing exposure (Theorem 4). These guarantees apply strictly to vault accounting and BNB reserves, not to secondary-market token prices. We complement the proofs with BSC Mainnet fork benchmarks at Block `#142,582,112`, 286,736 property-based 256-bit arithmetic tests, and deterministic compilation artifacts.

---

## Preliminaries and Notation

Table 1 summarizes the notation used in Sections 1 through 11. Neural weights and activations use signed Q12 fixed-point scaling ($Q_{12} = 2^{12} = 4096$, representing $1.0$). Continuous auction decay uses unsigned WAD scaling ($\mathrm{WAD} = 10^{18}$). Fractional splits and rates use basis points ($\mathrm{bps}$, where $10{,}000\text{ bps} = 1$).

| Symbol | Domain / Scale | Definition |
| :--- | :--- | :--- |
| $S_{\text{total}}$ | $\mathbb{Z}_{>0}$ | Total supply of the bound Flap Tax V6 token (standard ERC-20, taxed token, or BEP-702 `CAS20`). |
| $S_{\text{dead}}$ | $[0, S_{\text{total}})$ | Combined token balance held at `0x000000000000000000000000000000000000dEaD` and `0x0000000000000000000000000000000000000000`. |
| $S_{\text{circ}}$ | $[S_{\min}, S_{\text{total}}]$ | Effective circulating supply, $S_{\text{circ}} \triangleq S_{\text{total}} - S_{\text{dead}}$, guarded by `MIN_CIRCULATING_GUARD` ($S_{\min} = 10^{18}$). |
| $B_{\text{auction}}$ | $\mathbb{Z}_{\ge 0}$ (wei) | Chamber 1 CGDA reserve: `auctionFreeWei + activeAuction.bnbPayout`. |
| $B_{\text{gatling}}$ | $\mathbb{Z}_{\ge 0}$ (wei) | Chamber 2 recursive buyback reserve (`gatlingReserveWei`). |
| $B_{\text{free}}$ | $\mathbb{Z}_{\ge 0}$ (wei) | Chamber 3 liquid floor reserve (`floorReserveBNB`), segregated from Chambers 1, 2, and 4. |
| $B_{\text{gas}}$ | $[0, B_{\text{gas}}^{\max}]$ | Chamber 4 gas tank (`gasTankWei`), capped at `MAX_GAS_TANK_WEI = 0.05 BNB` with overflow routed to $B_{\text{free}}$. |
| $D = \sum_{i \in \mathcal{I}} d_i$ | $\mathbb{Z}_{\ge 0}$ (wei) | Aggregate active loan principal (`totalActiveDebtBNB`) across open positions $\mathcal{I}$. |
| $C_{\text{total}} = \sum_{i \in \mathcal{I}} c_i$ | $[0, S_{\text{circ}} - S_{\min}]$ | Aggregate token collateral locked in the credit bank (`totalLockedCollateral`). |
| $B_{\text{total}}$ | $\mathbb{Z}_{\ge 0}$ (wei) | Total floor accounting equity (`totalFloorBacking()`), $B_{\text{total}} \triangleq B_{\text{free}} + D$. |
| $P_{\text{floor}}$ | $\mathbb{R}_{\ge 0}$ | Vault floor backing ratio in BNB per circulating token, $P_{\text{floor}} \triangleq B_{\text{total}} / S_{\text{circ}}$. |
| $\theta, \theta_{\text{eff}}, \tau_{\text{burn}}$ | $(0, 1)$ | Nominal LTV cap ($\theta = 0.95$), token burn-transfer tax rate $\tau_{\text{burn}} \in [0, 1)$, and tightened LTV $\theta_{\text{eff}} \le \theta(1 - \tau_{\text{burn}})$. |
| $\phi, \psi_f, \beta_{\text{def}}$ | $(0, 1)$ | Origination fee ($\phi = 0.005$), floor retention share ($\psi_f \ge 0.80$), and default-surplus bounty share ($\beta_{\text{def}} = 0.10$, capped at `0.01 BNB`). |
| $x_t, \tilde{x}_t$ | $[-32768, 32767]^8$ | Raw and EMA-filtered 8-D market observation vectors (Q12, filtered into $[-4096, 4096]^8$). |
| $h_{t-1}, h_t$ | $[-16384, 16384]^{16}$ | Pre-transition and post-transition 16-D recurrent hidden states (Q12). |
| $\Theta_t, \Theta^{\text{anchor}}$ | $[-8192, 8192]^{229}$ | Live and PQ-approved anchor bit-packed `int16` neural parameter tensors (15 storage slots). |
| $\pi(s_t), V(s_t)$ | $\mathcal{C} \times [-16384, 16384]$ | 4-D bounded Actor policy output and 1-D Critic state-value estimate. |
| $R_t, \delta_t, \tilde{\delta}_t$ | $\mathbb{Z}$ (Q12) | On-chain reward ($[-4096, 4096]$), TD(0) error ($\gamma = 7/8$), and Huber-clipped error ($|\tilde{\delta}_t| \le 1024$). |
| $Q(b), \lambda_t$ | $\mathbb{Z}_{>0}, \mathbb{R}_{>0}$ | CGDA required token burn quantity at elapsed blocks $\Delta b = b - b_0$ and decay rate (`auctionDecayLambdaBps`). |
| $p_{\text{cap}}, p_{\text{eff}}, \rho_{\text{bounty}}$ | wei / ratio | Basefee-anchored gas reimbursement cap, effective price $\min(\texttt{tx.gasprice}, p_{\text{cap}})$, and keeper margin ($\rho_{\text{bounty}} = 0.25$). |

---

## 1. Introduction and Failure Modes of Launchpad Tax Vaults

On high-throughput EVM chains such as BNB Smart Chain (nominal block interval $\Delta t_{\text{block}} \approx 0.45\text{ s}$), bonding-curve launchpads such as Flap Tax V6 forward native BNB trading taxes into modular vault contracts (`VaultBaseV3`). In practice, first-generation buyback vaults convert only a fraction of cumulative tax inflow into durable backing because of four structural defects.

### 1.1 Sandwich Extraction and LVR Leakage on Public Buybacks

Suppose a vault accumulates native BNB and executes a public atomic swap of size $\Delta B$ against a constant-product pool $(x, y)$ with invariant $xy = k$ (or a bonding curve $P(q)$) and proportional fee $f \in [0, 1)$. Because the buyback transaction is deterministic and visible to block builders prior to inclusion [Daian et al., 2020], any slippage tolerance $\sigma > 0$ exposes a predictable sandwich attack.

An adversarial searcher inserts a front-run purchase $\Delta B_a$ that shifts reserves to $(x_1, y_1) = (xy / (y + (1-f)\Delta B_a),\, y + \Delta B_a)$, forces the vault's execution down to its minimum output constraint $q_{\min} = (1 - \sigma)\, q_{\text{spot}}(\Delta B)$, and back-runs by selling the tokens back to the pool. Neglecting fixed gas $g$ and $O(f^2)$ terms, extractable MEV grows with order size relative to pool depth $y$ and with exposed slippage slack:

$$\Pi_{\text{sandwich}}(\Delta B, \sigma) \;\approx\; \Delta B \cdot \min\!\left(\sigma,\; \frac{\Delta B}{y + \Delta B}\right) - 2 f \Delta B_a - g.$$

On early-stage pools ($y \in [10, 200]\text{ BNB}$), static vaults frequently set $\sigma \in [0.02, 0.10]$ to avoid transaction reverts during volatility, losing $2\%\text{–}10\%$ of buyback capital per cycle in a recurring analog of Loss-Versus-Rebalancing (LVR) [Milionis et al., 2022].

### 1.2 Static Heuristics Under Shifting Market Regimes

Hardcoded tax splits, fixed execution cadences, and static slippage ceilings perform poorly when launchpad orderflow transitions across distinct regimes. Organic upward trends favor higher burn allocation; sudden $-20\%$ to $-40\%$ sell-offs require concentrated liquidity support while preserving floor backing; sandwich-heavy blocks require tight slippage bounds and auction clearing; low-volume sideways markets require faster auction decay to avoid capital stalls. Any fixed scalar policy $\pi_0 \in \mathcal{C}$ incurs linear regret relative to a state-dependent policy $\pi^*(s_t)$ across non-stationary trajectories.

### 1.3 ECDSA Admin Keys and Long-Term Quantum Exposure

Most deployed treasury vaults rely on an EOA `owner`, an ECDSA multisig, or an ECDSA timelock. This introduces immediate key-custody asymmetry, since a compromised or colluding signer can weaken slippage limits or redirect funds. Over longer horizons, `secp256k1` ECDSA reduces to the Elliptic Curve Discrete Logarithm Problem (ECDLP) over a 256-bit prime field $\mathbb{F}_p$. Shor's algorithm [Shor, 1997] solves ECDLP in $O((\log p)^3)$ quantum operations using $O(\log p)$ logical qubits, permitting key recovery from any public key previously exposed on-chain. Pure-EVM post-quantum verification is possible today, but without an automatic path to native precompiles it locks contracts into multi-million-gas verification costs permanently.

### 1.4 Absence of Floor Backing and Keeper Gas Exhaustion

Pure buyback-and-burn tokens offer no balance-sheet floor: once BNB is spent on market swaps, it cannot back remaining supply during synchronized holder exits. Meanwhile, vaults that depend on a centralized operator wallet to pay gas lose liveness whenever the operator stops refilling BNB or base fees surge during congestion.

---

## 2. System Model and Adversarial Threat Model

### 2.1 Execution Environment

`NeuroQuantumFlapVaultV2` targets BNB Smart Chain Mainnet (`chainId = 56`), where blocks arrive approximately every $\Delta t_{\text{block}} \approx 0.45\text{ s}$. All analytical bounds in Sections 4 through 7 are parameterized explicitly by block count $\Delta b$ and $\Delta t_{\text{block}} > 0$, so they remain valid if block times change.

The vault inherits `VaultBaseV3` (`contracts/flap/FlapVaultBase.sol`) and binds immutably to canonical BSC mainnet infrastructure: Flap Portal (`0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0`), PancakeSwap V2 Router (`0x10ED43C718714eb63d5aA57B78B54704E256024E`), PancakeSwap V2 Factory (`0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73`), and WBNB (`0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c`). It detects bonding-curve trading (`TokenStatus.Tradable`) versus graduated PancakeSwap V2 execution (`TokenStatus.DEX`) automatically without administrative input. Through `BscPqcAndCas20Lib` (`contracts/lib/BscPqcAndCas20Lib.sol`), all ERC-20 calls omit `token.code.length > 0` preconditions, supporting both standard/taxed EVM tokens and zero-bytecode BEP-702 `CAS20` precompiled tokens (factory `0xCA5f000000000000000000000000000000000000`).

For post-quantum governance, BSC BEP-736 (the Hooke hard fork) specifies native verification precompiles at `0x0000000000000000000000000000000000000071` (`ML-DSA-65`) and `0x0000000000000000000000000000000000000072` (`SLH-DSA-SHA2-128s`). Before Hooke activates, `STATICCALL` to either address returns empty bytes `0x`. Once active, both return a canonical 32-byte word (`1` for valid, `0` for invalid).

### 2.2 Threat Model

We consider five classes of adversaries $\mathcal{A}_1, \dots, \mathcal{A}_5$ that may collude subject to their resource constraints.

**$\mathcal{A}_1$ (Single-Block Flash-Loan Manipulator)** controls unbounded intra-block capital via flash loans, can distort spot AMM reserves arbitrarily within one block $b$, and can invoke permissionless vault functions multiple times inside block $b$ to attempt weight corruption, fast-path policy spoofing, or credit-bank exploitation.

**$\mathcal{A}_2$ (MEV Searcher and Block Builder)** observes public orderflow, reorders intra-block transactions, inserts arbitrary front-run and back-run swaps, and competes against $N \ge 2$ rational independent solvers in BSC block auctions.

**$\mathcal{A}_3$ (Multi-Block RL Poisoning Adversary)** holds bounded capital $C_{\text{adv}} < \infty$ and executes multi-block wash trading (paying mandatory Flap trading tax $\tau_{\text{flap}}$, pool fees $f_{\text{amm}}$, and gas) or exploits prolonged streaks of positive rewards to push Actor weights toward extreme outputs such as maximum slippage.

**$\mathcal{A}_4$ (Quantum and Replay Adversary)** holds a fault-tolerant quantum computer capable of breaking `secp256k1` ECDSA in polynomial time, may additionally break at most one of the two post-quantum primitives (either Module-LWE/SIS underlying `ML-DSA-65` or SHA-2 underlying `SLH-DSA-SHA2-128s`), and attempts cross-action signature replay or precompile-downgrade attacks.

**$\mathcal{A}_5$ (Gas-Griefing and Liveness Adversary)** submits maintenance transactions with inflated `tx.gasprice` (e.g., $1000\times$ base fee) to drain the gas tank, attempts to trigger double-counting of pending BNB outflows during Checks-Effects-Interactions (CEI) transitions, or attempts to stall auctions during sharp price rallies.

| Adversary | Attack Objective | Mechanism in `SYNAPSE-PQ27` | Result |
| :--- | :--- | :--- | :--- |
| $\mathcal{A}_1$ | Corrupt weights, spoof single-block policy, or exploit floor loans | `MIN_EVOLVE_BLOCKS = 3`, dual-path read-only EMA + `±1024` step clamp, 1-update-per-block EMA oracle (`±20%` clamp), oracle-free $P_{\text{floor}} = B_{\text{total}}/S_{\text{circ}}$ | Theorems 1(a), 2, 3 |
| $\mathcal{A}_2$ | Sandwich vault buybacks for $2\%\text{–}10\%$ LVR extraction | Inverse-MEV CGDA burn auction (monotone Padé `[4/4]`), panic floor boost (`+20%`), `min(emaPriceWei, preSpot)` slippage floor | Lemma 6.1, Prop. 1 |
| $\mathcal{A}_3$ | Drift Actor outputs via wash trading, rounding bias, or positive-reward saturation | Time-aligned $h_{t-1}$ TD(0), odd-symmetric `sdiv`, Huber clip (`±1024`), step clip (`±16`), PQ-anchored Actor trust envelope (`\|w - w_anchor\| <= 256`) + L2 pull, hard output bounds $\Pi_{\mathcal{C}}$ | Theorem 1(b)–(d) |
| $\mathcal{A}_4$ | Break ECDSA, replay signatures across actions, downgrade precompiles, or deploy bad weights | Zero ECDSA `owner = address(0)`, Dual-PQ (`ML-DSA-65` $\wedge$ `SLH-DSA-128s`), `bytes32 action` domain separation, rolling hash chain, BEP-736 no-fallback enforcement, 5-rule on-chain benchmark | Theorem 5.1, Sec. 5.2–5.3 |
| $\mathcal{A}_5$ | Drain gas tank, inflate accounting on CEI outflows, or stall auctions | Basefee-anchored cap `clamp(2*basefee + 0.05 gwei, 0.12, 20 gwei)`, `_syncTaxWithReservedOutflow(pendingOutflowWei)`, permissionless `pokeOracle()` and `recycleStaleAuction()` | Sec. 3.2, 6.1, Theorem 4 |

---

## 3. Coupled Four-Chamber Architecture

`NeuroQuantumFlapVaultV2` operates as a coupled treasury controller across four segregated native BNB chambers (`auction`, `gatling`, `floor`, `gasTank`), scheduled by `YulActorCriticBrain` and governed solely through `DualPQHookeVerifier`.

### 3.1 System Topology

```mermaid
flowchart TB
    TAX["Flap Tax V6 Native BNB Stream (receive + _syncTaxWithReservedOutflow)"] --> ROUTER["Dynamic 4-Chamber Router (Actor Policy)"]
    BRAIN["YulActorCriticBrain (15-Slot INT16 Actor-Critic + Anchor Envelope)"] -->|"burnSplit, lambda, surgeMult, maxSlippage"| ROUTER
    BRAIN -->|"Decay lambda_t + Panic Boost"| CGDA["Chamber 1: CGDA Burn Auction (fillBurnAuction / recycleStaleAuction)"]
    BRAIN -->|"Hidden State h_t + Policy"| GATLING["Chamber 2: 0.45s Recursive Buyback + 3x Surge (pulseNeuralBurn)"]

    ROUTER -->|"40% of burnSplit"| CGDA
    ROUTER -->|"60% of burnSplit"| GATLING
    ROUTER -->|"20%-45% + Gas Overflow"| FLOOR["Chamber 3: floorReserveBNB + Zero-Liq Credit Bank (borrowBNB / repayBNB / defaultAndBurn)"]
    ROUTER -->|"5% Capped at 0.05 BNB"| GASTANK["Chamber 4: gasTankWei (Basefee-Anchored Cap + >=1.15x Bounty Rail)"]

    CGDA -->|"Native burn() or Burn Address (-S_circ -> +P_floor)"| DEAD["Irreversible Supply Contraction (burn / DEAD)"]
    GATLING -->|"Chained Portal/PancakeV2 Buy-and-Burn (-S_circ -> +P_floor)"| DEAD
    FLOOR -->|"defaultAndBurn: 100% Collateral Burn + >=90% Surplus Retained"| DEAD

    FLOOR -->|"0.5% Origination Fee: 80% Floor / 20% GasTank"| GASTANK
    GASTANK -->|"Bounded Payout >= 1.15x Gas (Zero Operator Outlay)"| KEEPERS["Permissionless Keepers / Searchers"]
    KEEPERS -.->|"Trigger / Recycle"| CGDA
    KEEPERS -.->|"Trigger Pulse"| GATLING
    KEEPERS -.->|"Settle Expired Loans"| FLOOR
    KEEPERS -.->|"Advance EMA"| ORACLE["Permissionless EMA Price Oracle (pokeOracle)"]
    ORACLE --> BRAIN

    CGDA -->|"Coupling B: fillLatencyBlocks, burnEfficiency"| BRAIN
    GATLING -->|"Coupling A: realizedSlippage L_slip, burnYield"| BRAIN
    FLOOR -->|"Coupling C: +Delta P_floor Reward, Utilization"| BRAIN

    PQ["DualPQHookeVerifier (ML-DSA-65 + SLH-DSA-128s + Action Domain + BEP-736)"] -->|"5-Rule Anti-Regression Gate + Anchor Reset"| BRAIN
```

Plain-text ASCII overview of the same capital and telemetry graph:

```text
         +-----------------------------------------------------------------------+
         | Flap Tax V6 Native BNB Stream -> _syncTaxWithReservedOutflow(outflow) |
         +-----------------------------------+-----------------------------------+
                                             |
                                             v
         +-----------------------------------------------------------------------+
         | Dynamic 4-Chamber Router  <---  pi(s_t) [YulActorCriticBrain]         |
         | (burnSplit in [50%, 75%], gas=5% capped 0.05 BNB, floor=20%..45%+)    |
         +--------+-----------------+----------------------+---------------------+
                  |                 |                      |                     |
      Chamber 1   |    Chamber 2    |      Chamber 3       |      Chamber 4      |
    40% burnSplit |  60% burnSplit  |  20%-45% + overflow  |  5% cap 0.05 BNB    |
                  v                 v                      v                     v
      +------------------+ +-----------------+ +---------------------+ +-----------------+
      | Inverse-MEV CGDA | | 0.45s Recursive | | Monotonic Floor     | | Basefee-Anchored|
      | Pade [4/4] Decay | | Buyback Engine  | | Zero-Liq Credit Bank| | Gas Tank &      |
      | fillBurnAuction  | | + 3x Surge      | | borrow/repay/       | | >=1.15x Bounty  |
      | recycleStaleAuct | | pulseNeuralBurn | | defaultAndBurn      | | (Floor Isolated)|
      +---------+--------+ +--------+--------+ +----+----------+-----+ +--------+--------+
                |                   |               |          |                |
                | burn() / DEAD     | burn() / DEAD | 0.5% Fee | Default:       | Pays
                v                   v               | 20% Gas  | 100% Burn +    | Keepers
         +------------------------------------------+----+     | >=90% of 5%    v
         | Irreversible Supply Contraction (-S_circ)     |     | Surplus     [Permissionless
         | => Strict P_floor Accretion (+Delta P_floor)  |<----+ Kept         Keepers &
         +----------------------+------------------------+                    pokeOracle()]
                                |
          (Couplings A/B/C/D: +Delta P_floor, eta_burn, L_slip,
           fillLatencyBlocks, panicFloorBoost) ---> [YulActorCriticBrain]
                                                           ^
                                                           | Action-Bound Dual-PQ
                                                           | + 5-Rule Benchmark Gate
                                                    [DualPQHookeVerifier]
                                                    (ML-DSA-65 + SLH-DSA-128s + BEP-736)
```

### 3.2 State Vector, Reserved-Outflow Accounting, and Tax Split

Let the global protocol state at discrete transition index $k \ge 0$ be:

$$\mathcal{S}_k = \Big(B_{\text{pending}},\; B_{\text{auction}}^{\text{free}},\; B_{\text{auction}}^{\text{locked}},\; B_{\text{gatling}},\; B_{\text{free}},\; B_{\text{gas}},\; D,\; S_{\text{dead}},\; C_{\text{total}},\; \mathcal{I},\; h_t,\; \tilde{x}_t,\; \Theta_t,\; \Theta^{\text{anchor}},\; \mathcal{A}^{\text{CGDA}}_t,\; T_e\Big).$$

Total accounted native BNB liabilities equal:

$$B_{\text{accounted}} \;\triangleq\; B_{\text{pending}} + B_{\text{auction}}^{\text{free}} + B_{\text{auction}}^{\text{locked}} + B_{\text{gatling}} + B_{\text{free}} + B_{\text{gas}}.$$

Under Checks-Effects-Interactions (CEI), functions such as `fillBurnAuction`, `borrowBNB`, and `defaultAndBurn` decrement internal liabilities (`activeAuction.bnbPayout` or `floorReserveBNB`) before issuing the external native BNB transfer `.call{value: outflowWei}("")`. If a tax synchronization ran before the external transfer and computed `forcedExtra = address(this).balance - totalAccountedWei()` naively, the pending `outflowWei` still sitting in `address(this).balance` would be misclassified as newly arrived tax and double-counted. To prevent this, every sync calls `_syncTaxWithReservedOutflow(uint256 pendingOutflowWei)`:

$$\begin{aligned}
B_{\text{avail}} &= \max\!\left(0,\; \texttt{address(this).balance} - \texttt{pendingOutflowWei}\right), \\
\Delta B_{\text{forced}} &= \max\!\left(0,\; B_{\text{avail}} - B_{\text{accounted}}\right), \\
\Delta B_{\text{tax}} &= B_{\text{pending}} + \Delta B_{\text{forced}}.
\end{aligned}$$

This preserves $\texttt{address(this).balance} - \texttt{pendingOutflowWei} \ge B_{\text{accounted}}$ at every intermediate CEI step and exact wei conservation once the transfer completes.

When $\Delta B_{\text{tax}} > 0$ is synchronized under active policy $\beta_{\text{burn}} = \texttt{burnSplitBps}/10{,}000 \in [0.50, 0.75]$, inflows split deterministically across the four chambers:

$$\begin{aligned}
\Delta B_{\text{gas}} &= \min\!\left(\left\lfloor \frac{500}{10{,}000} \Delta B_{\text{tax}} \right\rfloor,\; \max\!\left(0,\; B_{\text{gas}}^{\max} - B_{\text{gas}}\right)\right), \qquad (B_{\text{gas}}^{\max} = 0.05\text{ BNB}), \\
\Delta B_{\text{burn}} &= \left\lfloor \frac{\texttt{burnSplitBps}}{10{,}000} \Delta B_{\text{tax}} \right\rfloor, \\
\Delta B_{\text{auction}} &= \left\lfloor \frac{4000}{10{,}000} \Delta B_{\text{burn}} \right\rfloor \quad (40\%\text{ to Chamber 1 CGDA}), \\
\Delta B_{\text{gatling}} &= \Delta B_{\text{burn}} - \Delta B_{\text{auction}} \quad (60\%\text{ to Chamber 2 buyback}), \\
\Delta B_{\text{free}} &= \Delta B_{\text{tax}} - \Delta B_{\text{gas}} - \Delta B_{\text{burn}} \;\ge\; 0.20\, \Delta B_{\text{tax}} \;>\; 0 \quad (20\%\text{–}45\%\text{ plus gas overflow to Chamber 3}).
\end{aligned}$$

Because `burnSplitBps <= 7500` and `GAS_TANK_TAX_BPS = 500`, at least $20\%$ of every synced tax wei (and $25\%\text{–}50\%$ once `gasTankWei` is at its cap) enters `floorReserveBNB` permanently.

Four feedback paths connect the chambers to the neural controller. In **Coupling A**, `pulseNeuralBurn` syncs tax, advances the block-gated EMA oracle, reads `surgeAggressionBps` and `antiMevMaxSlippageBps` to run $1\text{–}4$ recursive Portal or PancakeSwap V2 buy-and-burn rounds (immediately compounding intra-tx tax rebates), and feeds the realized burn reward into one post-swap TD(0) update. In **Coupling B**, `fillBurnAuction` destroys $Q(b)$ tokens, raises $P_{\text{floor}}$, records `fillLatencyBlocks` into feature `x[7]` (adapting the next lot's opening multiplier $\mu_0 \in \{1.15\times, 1.30\times, 1.45\times\}$), updates the controller, and opens the next lot if reserves allow. In **Coupling C**, `borrowBNB` splits its $0.5\%$ origination fee $80\%+$ to `floorReserveBNB` and up to $20\%$ to `gasTankWei`, while `defaultAndBurn` burns $100\%$ of collateral, retains at least $90\%$ of the default surplus in `floorReserveBNB`, feeds positive $\Delta P_{\text{floor}}$ reward to the Critic, and opens a waiting auction. In **Coupling D**, whenever `surgeAggressionBps > 15000` (dump defense mode), `requiredAuctionTokens()` raises the CGDA minimum token floor by up to $+20\%$ (`+2000 bps`) to limit panic-bottom auction extraction.

---

## 4. In-EVM Bit-Packed `INT16` Yul Actor-Critic Engine

`YulActorCriticBrain` (`contracts/YulActorCriticBrain.sol`) runs neural forward passes and bounded online TD(0) updates directly inside the EVM using inline Yul (`assembly`) and signed Q12 fixed-point arithmetic ($Q_{12} = 4096$).

### 4.1 Eight-Dimensional Market Tensor and Dual-Path Input Filter

On each vault cycle, `NeuroQuantumFlapVaultV2._buildMarketTensor` builds an 8-element `int16` observation vector $x_t \in [-4096, 4096]^8$:

| Index | Observable | On-Chain Computation (`NeuroQuantumFlapVaultV2.sol`) | Function in Policy |
| :--- | :--- | :--- | :--- |
| $x_{t,0}$ | `spotVsTwapDev` | `signedRelDevQ12(spot, emaPriceWei)` | Detects spot rallies versus drawdowns |
| $x_{t,1}$ | `realizedVol` | EWMA absolute deviation `_ewmaVolQ12` ($3/4\text{ old} + 1/4\text{ new}$) | Measures short-horizon volatility |
| $x_{t,2}$ | `sellShock` | Asymmetric downside shock accumulator `_sellShockEmaQ12` | Triggers up to $3\times$ buyback escalation |
| $x_{t,3}$ | `treasuryPressure` | $\min(4096,\; (B_{\text{gatling}} + B_{\text{auction}}^{\text{free}}) \cdot 4096 / 0.25\text{ BNB})$ | Tracks accumulated chamber reserves |
| $x_{t,4}$ | `burnProgress` | $\min(4096,\; S_{\text{dead}} \cdot 4096 / S_{\text{total}})$ | Tracks cumulative supply contraction |
| $x_{t,5}$ | `floorRatio` | $\min(4096,\; P_{\text{floor}} \cdot 4096 / P_{\text{spot}})$ | Measures spot proximity to vault floor |
| $x_{t,6}$ | `priceAccel` | `signedRelDevQ12(spot, _prevSpotPriceWei)` | Measures block-to-block acceleration |
| $x_{t,7}$ | `auctionFillLatency` | $\mathrm{clip}_{[-4096, 4096]}\!\big((\texttt{lastAuctionFillBlocks} - 15) \cdot 160\big)$ | Measures searcher fill speed |

On both the evolving path (`block.number >= lastBlk + MIN_EVOLVE_BLOCKS`) and the cooldown fast path (`block.number < lastBlk + MIN_EVOLVE_BLOCKS`), raw inputs $x_t$ pass through an identical step-clamped EMA filter relative to persisted `_xEma` (writing back to storage only on the evolving path and executing read-only on the cooldown path):

$$\begin{aligned}
\hat{x}_{t,i} &= \mathrm{clip}_{[-4096, 4096]}(x_{t,i}), \\
x^{\text{step}}_{t,i} &= \tilde{x}_{t-1,i} + \mathrm{clip}_{[-1024, 1024]}\!\left(\hat{x}_{t,i} - \tilde{x}_{t-1,i}\right), \\
\tilde{x}_{t,i} &= \mathrm{sdiv}\!\left(\tilde{x}_{t-1,i} + x^{\text{step}}_{t,i},\; 2\right).
\end{aligned}$$

Filtering the cooldown path prevents single-block policy spoofing: even when weight updates are skipped, an intra-block flash loan cannot displace any smoothed input coordinate by more than $|\tilde{x}_{t,i} - \tilde{x}_{t-1,i}| \le 512$ ($0.125$ in Q12).

### 4.2 Recurrent Network and Hard Output Bounds

For each hidden unit $j \in \{0, \dots, 15\}$, Layer 1 computes an affine projection with LeakyReLU ($\kappa = 1/4$) followed by a GRU-lite exponential state update ($\alpha_h = 3/4$), preserving $h_{t-1}$ in memory for time-aligned TD(0) before writing $h_t$:

$$\begin{aligned}
z_{t,j} &= b_{1,j} + \mathrm{sdiv}\!\left(\sum_{i=0}^{7} W_{1,i,j}\, \tilde{x}_{t,i},\; 4096\right), \qquad \phi(z_{t,j}) = \begin{cases} z_{t,j}, & z_{t,j} \ge 0, \\ \mathrm{sdiv}(z_{t,j}, 4), & z_{t,j} < 0, \end{cases} \\
h_{t,j} &= \mathrm{clip}_{[-16384, 16384]}\!\left(\mathrm{sdiv}\!\left(3\,\phi(z_{t,j}) + h_{t-1,j},\; 4\right)\right).
\end{aligned}$$

Layer 2 evaluates five linear heads $k \in \{0, \dots, 4\}$:

$$y_{t,k} = b_{2,k} + \mathrm{sdiv}\!\left(\sum_{j=0}^{15} W_{2,k,j}\, h_{t,j},\; 4096\right).$$

Heads $k \in \{0, 1, 2, 3\}$ pass through an immutable hard-bound projection $\Pi_{\mathcal{C}}$, clamping each logit to $[-4096, 4096]$ before mapping affinely onto its allowed range:

| Head ($k$) | Policy Parameter | Allowed Interval $[\underline{c}_k, \overline{c}_k]$ | Integer Projection |
| :--- | :--- | :--- | :--- |
| $k = 0$ | `burnSplitBps` | $[5000, 7500]$ ($50.0\%\text{–}75.0\%$) | $5000 + \lfloor (y_0^{\text{clamped}} + 4096) \cdot 2500 / 8192 \rfloor$ |
| $k = 1$ | `auctionDecayLambdaBps` | $[15, 200]$ ($0.15\%\text{–}2.00\%$/block) | $15 + \lfloor (y_1^{\text{clamped}} + 4096) \cdot 185 / 8192 \rfloor$ |
| $k = 2$ | `surgeAggressionBps` | $[10000, 30000]$ ($1.0\times\text{–}3.0\times$) | $10000 + \lfloor (y_2^{\text{clamped}} + 4096) \cdot 20000 / 8192 \rfloor$ |
| $k = 3$ | `antiMevMaxSlippageBps` | $[100, 1200]$ ($1.0\%\text{–}12.0\%$) | $100 + \lfloor (y_3^{\text{clamped}} + 4096) \cdot 1100 / 8192 \rfloor$ |

Head $k = 4$ produces the Critic estimate $V(s_t) = \mathrm{clip}_{[-16384, 16384]}(y_{t,4})$.

### 4.3 Bit-Packed `INT16` Storage Layout and Overflow Analysis

Under EIP-2929, state reads and writes dominate gas cost. `YulActorCriticBrain` packs 16 signed two's-complement `int16` lanes into each 256-bit slot (lane $j$ in bits $[16j, 16j+15]$), placing all 229 live parameters in 15 storage slots (`slots 0..14`), recurrent and EMA state in 2 slots (`slots 15..16`), and the PQ-approved Actor anchor manifold in slots `17..22` (written only at deployment and during `evolveDeepWeightsPQ`):

```text
EVM Storage Layout of YulActorCriticBrain (16 x int16 per 256-bit slot)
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
Slot 17..21 : _w2Anchor[0..4] | 5 slots x 16 int16 =  PQ-approved anchor weights
Slot     22 : _b2Anchor       | lower 80 bits      =  PQ-approved anchor biases
---------------------------------------------------------------------------------------------
synapseHash() commitment = keccak256(slots[0..13] || (slot[14] & (2^80 - 1)))  [480 bytes]
```

**Proposition 4.1 (Absence of Intermediate Overflow in 256-Bit Signed Yul Arithmetic).** *For all box-constrained weights $|w_{ij}| \le 8192 = 2^{13}$, arbitrary `int16` inputs $|x_{t,i}| \le 32768 = 2^{15}$ (or filtered $|\tilde{x}_{t,i}| \le 2^{12}$), and clamped hidden states $|h_{t,j}| \le 16384 = 2^{14}$, every intermediate product and sum in `YulActorCriticBrain` remains within $[-2^{32}, 2^{32}] \subset [-2^{255}, 2^{255} - 1]$.*

*Proof.* In Layer 1, $|W_{1,i,j} x_{t,i}| \le 2^{13} \cdot 2^{15} = 2^{28}$, so the 8-term inner product satisfies $|\mathrm{acc}| \le 2^{31}$. Dividing by $4096$ leaves magnitude $\le 2^{19}$, adding $|b_{1,j}| \le 2^{13}$ gives $|z_{t,j}| < 2^{20}$, and clamping restores $|h_{t,j}| \le 2^{14}$. In Layer 2, $|W_{2,k,j} h_{t,j}| \le 2^{13} \cdot 2^{14} = 2^{27}$, so the 16-term sum satisfies $|\mathrm{sum}| \le 2^{31}$ and $|y_{t,k}| < 2^{20}$. In TD(0) updates, $|\tilde{\delta}_t \cdot h_{t-1,j}| \le 2^{10} \cdot 2^{14} = 2^{24}$. Every intermediate fits in 33 signed bits. $\square$

### 4.4 Bounded Online TD(0) with Time-Aligned Eligibility and Trust-Region Control

The on-chain reward is computed from verifiable accounting deltas:

$$R_t = \mathrm{clip}_{[-4096, 4096]}\!\left(\alpha \cdot \Delta P_{\text{floor}, t} + \beta \cdot \eta_{\text{burn}, t} - \gamma_{\text{slip}} \cdot L_{\text{slip}, t}\right),$$

yielding the Huber-clipped one-step TD(0) error ($\gamma = 7/8 = 0.875$) [Sutton & Barto, 2018]:

$$\delta_t = R_t + \mathrm{sdiv}\!\left(7\, V(s_t),\; 8\right) - V(s_{t-1}), \qquad \tilde{\delta}_t = \mathrm{clip}_{[-1024, 1024]}(\delta_t).$$

Online updates rotate across output head $k^* = \text{epoch} \bmod 5$ (limiting each epoch to four warm `SSTORE`s) and incorporate three numerical controls.

First, because $\delta_t$ measures the prediction error of $V(s_{t-1})$ and the action taken at state $s_{t-1}$, the semi-gradient step uses the pre-transition hidden state $h_{t-1}$ read before updating Slot 15:

$$g_{k^*, j}^{(t)} = \mathrm{sdiv}\!\left(\tilde{\delta}_t \cdot h_{t-1, j},\; 65536\right) \qquad \left(\eta = \frac{256}{4096} = 2^{-4},\; \frac{\eta}{Q_{12}} = 2^{-16}\right).$$

Second, all fixed-point divisions use EVM signed division `sdiv(v, 2^p)` rather than arithmetic right shift `sar(p, v)`. Because `sar` rounds toward $-\infty$, any symmetric zero-mean variable $v$ ($\Pr(v = +m) = \Pr(v = -m)$) satisfies $\mathrm{sar}(p, +m) + \mathrm{sar}(p, -m) = -1$ whenever $2^p \nmid m$, introducing negative bias $\mathbb{E}[\mathrm{sar}(p, v)] = -\frac{1}{2}\Pr(2^p \nmid v) < 0$. By contrast, `sdiv` truncates symmetrically toward zero ($\mathrm{sdiv}(-v, 2^p) = -\mathrm{sdiv}(v, 2^p)$), yielding $\mathbb{E}[\mathrm{sdiv}(v, 2^p)] = 0$.

Third, the Critic head ($k^* = 4$) updates freely inside the global box $[-8192, +8192]$, while the four Actor policy heads ($k^* \in \{0, 1, 2, 3\}$) are restricted to a bounded trust region around their PQ-approved anchor parameters ($\Delta_{\text{anchor}} = 256$ for weights, $\Delta_{\text{anchor}}^{\text{bias}} = 192$ for biases) with an L2 elastic restoring term:

$$\begin{aligned}
w_{4,j}^{(t+1)} &= \mathrm{clip}_{[-8192, 8192]}\!\left(w_{4,j}^{(t)} + \mathrm{clip}_{[-16, 16]}\!\left(g_{4,j}^{(t)}\right)\right), \\
\Delta w_{k^*, j}^{(t)} &= \mathrm{clip}_{[-16, 16]}\!\left(g_{k^*, j}^{(t)} - \mathrm{sdiv}\!\left(w_{k^*, j}^{(t)} - w_{k^*, j}^{\text{anchor}},\; \tau_{\text{L2}}\right)\right) \qquad (k^* \in \{0,1,2,3\}), \\
w_{k^*, j}^{(t+1)} &= \mathrm{clip}_{[\max(-8192,\, w_{k^*, j}^{\text{anchor}} - 256),\; \min(8192,\, w_{k^*, j}^{\text{anchor}} + 256)]}\!\left(w_{k^*, j}^{(t)} + \Delta w_{k^*, j}^{(t)}\right).
\end{aligned}$$

Separating Critic adaptation from anchored Actor adaptation prevents long streaks of positive rewards from pushing `antiMevMaxSlippageBps` monotonically to its $12\%$ upper bound.

### 4.5 Theorem 1: Boundedness, Flash-Loan Resistance, and Anti-Saturation

**Theorem 1 (Finite-State Boundedness, Single-Block Flash-Loan Resistance, Anti-Saturation, and Solvency Decoupling).** *Consider `YulActorCriticBrain` with block gate $B_{\min} = 3$, dual-path EMA filter with step clamp $\Delta_{\text{obs}} = 1024$, time-aligned $h_{t-1}$ `sdiv` updates, Huber clip $\delta_{\max} = 1024$, per-step clamp $\Delta_{\max} = 16$, Actor anchor radii $\Delta_{\text{anchor}} = 256$ and $\Delta_{\text{anchor}}^{\text{bias}} = 192$, parameter box $[-8192, 8192]$, and output projection $\Pi_{\mathcal{C}}$. Then:*

1. *(Single-Block Flash-Loan Bound):* *For any flash-loan adversary $\mathcal{A}_1$ acting within a single block $b$: (i) if $b < b_{\text{last}} + B_{\min}$, weight drift is identically zero ($\|\Theta_{b^+} - \Theta_{b^-}\|_\infty = 0$) and the fast-path read-only EMA filter bounds input displacement by $\|\tilde{x}_t^{\text{fast}} - \tilde{x}_{t-1}\|_\infty \le 512$; (ii) if $b \ge b_{\text{last}} + B_{\min}$, $\mathcal{A}_1$ triggers at most one update in block $b$ with $\|\Theta_{b^+} - \Theta_{b^-}\|_\infty \le 16$ and $\|\tilde{x}_t - \tilde{x}_{t-1}\|_\infty \le 512$, independent of flash-loan capital.*
2. *(Zero-Bias Noise Stability and Actor Anchor Bound):* *Under any symmetric zero-mean perturbation in TD error, odd-symmetric `sdiv` introduces zero directional drift ($\mathbb{E}[\mathrm{sdiv}(v, 2^p)] = 0$). Under arbitrary reward sequences (including $R_t = +4096$ for all $t \ge 0$), every Actor weight stays within $|w_{k,j}^{(t)} - w_{k,j}^{\text{anchor}}| \le 256$ and bias within $|b_{2,k}^{(t)} - b_{2,k}^{\text{anchor}}| \le 192$, bounding live policy logit deviation from the PQ-approved anchor policy $\pi^{\text{anchor}}$ for any hidden state $h_t$ by:*
   $$\left|y_{t,k} - y_{t,k}^{\text{anchor}}(h_t)\right| \;\le\; \frac{1}{16}\|h_t\|_1 + 192.$$
3. *(Multi-Block Wash-Trade Cost Lower Bound):* *Displacing a Critic coordinate by $D_w \in (0, 2 W_{\max}]$ (or an Actor coordinate up to its anchor boundary $D_w \le 256$) requires at least $K(D_w) \ge \lceil D_w / 16 \rceil$ targeted epochs spanning at least $5(K - 1) B_{\min}$ blocks, with irrecoverable cost:*
   $$C_{\text{adv}}(D_w) \;\ge\; \left\lceil \frac{D_w}{16} \right\rceil \cdot \left(V_{\min}(\tau_{\text{flap}} + f_{\text{amm}}) + C_{\text{gas}}^{\text{epoch}}\right),$$
   *where the Flap tax portion $\lceil D_w / 16 \rceil V_{\min} \tau_{\text{flap}}$ accrues directly to the vault and raises $P_{\text{floor}}$ (Theorem 3).*
4. *(Compact State Space and Solvency Decoupling):* *For all $t \ge 0$, $\|\tilde{x}_t\|_\infty \le 4096$, $\|h_t\|_\infty \le 16384$, $|V(s_t)| \le 16384$, $\|\Theta_t\|_\infty \le 8192$, and $\pi(s_t) \in \mathcal{C}$. Because Theorems 2 and 3 depend only on $\beta_{\text{burn}} \le 0.75$ and segregated ledgers, no parameter trajectory can violate credit solvency or floor monotonicity.*

*Proof.* (1) When $b < b_{\text{last}} + 3$, `evolveAndInfer` performs zero `SSTORE`s and applies the read-only EMA filter, bounding every coordinate change relative to `_xEma` by $\mathrm{sdiv}(1024, 2) = 512$. When $b \ge b_{\text{last}} + 3$, the first call writes `lastEvolveBlk = b` into Slot 14, blocking a second evolution in block $b$, while clamping $|\Delta \tilde{x}_{t,i}| \le 512$ and $|\Delta w| \le 16$. (2) Odd symmetry $\mathrm{sdiv}(-v, 2^p) = -\mathrm{sdiv}(v, 2^p)$ implies $\mathbb{E}[\mathrm{sdiv}(v, 2^p)] = 0$ for symmetric zero-mean $v$. Applying the triangle inequality to the affine head output under $|w_{k,j}^{(t)} - w_{k,j}^{\text{anchor}}| \le 256$ and $|b_{2,k}^{(t)} - b_{2,k}^{\text{anchor}}| \le 192$ yields $|y_{t,k} - y_{t,k}^{\text{anchor}}(h_t)| \le 192 + \frac{256}{4096}\|h_t\|_1$. When $\tilde{\delta}_t$ subsides, the L2 restoring term contracts $w_{k,j}^{(t)}$ toward $w_{k,j}^{\text{anchor}}$. (3) Head rotation updates head $k$ once every $5$ epochs, requiring $\ge 5 B_{\min} = 15$ blocks between consecutive steps on the same head and paying tax and pool fees on volume $V_{\min}$ in each targeted epoch. (4) Immediate from explicit saturation clamps on Slots 0 through 16, Proposition 4.1, and post-inference projection $\Pi_{\mathcal{C}}$. $\square$

---

## 5. Post-Quantum Governance, BEP-736 Cutover, and Privilege Bounds

Deep weight updates (`evolveDeepWeightsPQ`, replacing $W_1, b_1$, live $W_2, b_2$, and the anchor slots $\Theta^{\text{anchor}}$) and optional signed strikes (`pulseNeuralBurnPQ`) authenticate solely through `DualPQHookeVerifier` (`contracts/DualPQHookeVerifier.sol`), with zero ECDSA administrative authority (`owner = 0x0000000000000000000000000000000000000000`).

### 5.1 Hybrid QROM Security Model and Action-Bound Hash Chain

`DualPQHookeVerifier` fixes immutable `keccak256` commitments ($H_{\text{ML}}$, $H_{\text{SLH}}$) to two independent NIST standards: **FIPS-204 `ML-DSA-65`** [NIST FIPS 204, 2024] (Module-LWE / Module-SIS lattice hardness, Security Category 3, $|\text{pk}| = 1{,}952\text{ B}$, $|\text{sig}| = 3{,}309\text{ B}$) and **FIPS-205 `SLH-DSA-SHA2-128s`** [NIST FIPS 205, 2024] (stateless hash-based signatures relying solely on SHA-256, Security Category 1, $|\text{pk}| = 32\text{ B}$, $|\text{sig}| = 7{,}856\text{ B}$).

Both `consumeSingleMLDSA` (`DualPQHookeVerifier.sol:167`) and `consumeDualPQHashChain` (`L181`) bind an explicit `bytes32 action` domain separator and per-consumer rolling hash chain inside the signed digest:

$$\begin{aligned}
T_0(c) &= \mathrm{keccak256}\!\left(\texttt{"SYNAPSE\_PQ27\_CHAIN\_GENESIS"},\; \texttt{chainId},\; \texttt{verifier},\; c,\; H_{\text{ML}},\; H_{\text{SLH}}\right), \\
d_e^{\text{dual}} &= \mathrm{keccak256}\!\left(\texttt{"SYNAPSE\_PQ27\_DUAL\_GOV"},\; \texttt{chainId},\; \texttt{verifier},\; c,\; e,\; T_e,\; \texttt{action},\; H_{\text{payload}}\right), \\
T_{e+1} &= \mathrm{keccak256}\!\left(T_e,\; e + 1,\; \texttt{action},\; H_{\text{payload}},\; d_e^{\text{dual}}\right), \\
d_n^{\text{single}} &= \mathrm{keccak256}\!\left(\texttt{"SYNAPSE\_PQ27\_SINGLE\_OP"},\; \texttt{chainId},\; \texttt{verifier},\; c,\; n,\; \texttt{action},\; H_{\text{payload}}\right).
\end{aligned}$$

Every Dual-PQ call must supply `expectedPrevTip == T_e`, preventing cross-chain, cross-consumer, cross-action, out-of-order, and reorganization replay.

**Theorem 5.1 (Hybrid QROM Unforgeability Bound).** *Model `keccak256` in the Quantum Random Oracle Model (QROM) as a quantum-accessible random oracle $H : \{0,1\}^* \to \{0,1\}^{256}$. For any quantum polynomial-time (QPT) adversary $\mathcal{A}_4$ making at most $q_H$ superposition oracle queries and $q_s$ classical signing queries against honest signers holding $(\text{sk}_{\text{ML}}, \text{sk}_{\text{SLH}})$, the advantage of forging an unqueried Dual-PQ transition $(T_e, \texttt{action}^*, H_{\text{payload}}^*, \text{sig}^*_{\text{ML}}, \text{sig}^*_{\text{SLH}})$ satisfies:*

$$\mathrm{Adv}_{\text{Dual-PQ}}^{\text{QROM-EUF-CMA}}(\mathcal{A}_4) \;\le\; \min\!\left(\mathrm{Adv}_{\text{ML-DSA-65}}^{\text{QROM-EUF-CMA}}(\mathcal{A}_4),\; \mathrm{Adv}_{\text{SLH-DSA-128s}}^{\text{QROM-EUF-CMA}}(\mathcal{A}_4)\right) + O\!\left(\frac{q_H^3}{2^{256}}\right).$$

*Proof.* Acceptance requires $\mathrm{keccak256}(\text{pk}_{\text{ML}}) = H_{\text{ML}}$, $\mathrm{keccak256}(\text{pk}_{\text{SLH}}) = H_{\text{SLH}}$, $\mathsf{Verify}_{\text{ML}}(\text{pk}_{\text{ML}}, d_e^{\text{dual}}, \text{sig}^*_{\text{ML}}) = 1$, and $\mathsf{Verify}_{\text{SLH}}(\text{pk}_{\text{SLH}}, d_e^{\text{dual}}, \text{sig}^*_{\text{SLH}}) = 1$. By Zhandry's quantum collision bound in the QROM [Zhandry, 2015], finding any `keccak256` collision on key commitments, chain tips, or action-bound digests takes probability at most $O(q_H^3 / 2^{256})$. Conditioned on no hash collision, $d_e^{\text{dual}}$ is fresh across all chains, consumers, epochs, and actions, so a valid forgery simultaneously breaks both `ML-DSA-65` and `SLH-DSA-SHA2-128s`. Since $\Pr[E_{\text{ML}} \cap E_{\text{SLH}}] \le \min(\Pr[E_{\text{ML}}], \Pr[E_{\text{SLH}}])$, unforgeability holds provided at least one of the two hardness assumptions holds. $\square$

**Assumption 5.1 (Offline Dual-Key Custody and Immutable Key Commitments).** Theorem 5.1 addresses cryptographic forgery only. Production security additionally assumes: (1) physically separated, air-gapped generation and custody of $\text{sk}_{\text{ML}}$ and $\text{sk}_{\text{SLH}}$ (e.g., separate HSMs or independent threshold ceremonies) so a single host compromise does not leak both keys; (2) recognition that `mlPubKeyHash` and `slhPubKeyHash` are `immutable` with no in-place key-rotation hook, meaning key replacement requires deploying a new verifier and vault stack; and (3) independent offline verification of `(chainId, verifier, consumer, dualEpoch, currentHashChainTip, action, payloadHash)` and the 5-rule on-chain benchmark before signing.

### 5.2 BEP-736 Hooke Precompile Cutover Semantics

`DualPQHookeVerifier` transitions from codehash-pinned BSC Mainnet EVM verifiers to BEP-736 native Hooke precompiles on the exact activation block without any administrative transaction. Table 2 specifies the exact wire layouts and fallback contracts.

| Primitive | Native BEP-736 Precompile & Calldata | Pre-Hooke BSC Mainnet EVM Verifier (`EXTCODEHASH`-Pinned) & Calldata |
| :--- | :--- | :--- |
| **FIPS-204 `ML-DSA-65`** | `0x0000000000000000000000000000000000000071` (`5,293 B`): `pk[1952] \|\| digest[32] \|\| sig[3309]` | `MlDsa65OptV4` at `0xaf966D966D97883a8Bb52f57a8933AC36FB77126` (`5,293 B`): `pk[1952] \|\| sig[3309] \|\| digest[32]` |
| **FIPS-205 `SLH-DSA-SHA2-128s`** | `0x0000000000000000000000000000000000000072` (`7,920 B`): `pk[32] \|\| digest[32] \|\| sig[7856]` | `GlauxSlhVerifier` at `0xaA9B58FF401A68C546c6367549f37A8E91D45011`: `verifyPure(pk, "", digest, sig)` (`0x3187b2d4`) |

For each precompile address $P$ and packed BEP-736 payload $m$, `(bool nOk, bytes memory nRet) = P.staticcall(m)` evaluates four mutually exclusive cases:

| Case | `STATICCALL` Outcome `(nOk, nRet)` | Interpretation | Action |
| :--- | :--- | :--- | :--- |
| **1** | `nOk == false` | Precompile fault / OOG | Revert (`NativePrecompileError`) |
| **2** | `nOk == true && nRet.length == 32 && uint256(bytes32(nRet)) == 1` | Post-Hooke native valid | Accept (`usedNative = true`) |
| **3** | `nOk == true && nRet.length > 0` (incl. 32-byte canonical `0`) | Post-Hooke native invalid | Revert (`InvalidPQSignature`), no fallback |
| **4** | `nOk == true && nRet.length == 0` (empty `0x`) | Pre-Hooke unactivated address | Check `verifier.codehash == pinnedCodehash` (`VerifierCodeChanged` otherwise), then call EVM fallback; accept iff `ok && ret.length == 32 && uint256(bytes32(ret)) == 1`. Empty `0x` never passes. |

Once Hooke activates at block $b_{\text{Hooke}}$, both precompiles return non-empty 32-byte words on all calls. Case 4 becomes permanently unreachable, and any canonical `0` return reverts immediately without touching the EVM fallback.

### 5.3 Deep Weight Evolution and Five-Rule On-Chain Benchmark

Candidate weights $\Theta' = (W'_1, b'_1, W'_2, b'_2)$ submitted via `evolveDeepWeightsPQ` (`YulActorCriticBrain.sol:501`) must pass three checks before storage commitment:

1. All 229 signed `int16` coordinates satisfy $w \in [-8192, +8192]$ (`_validateAllWeights`).
2. Four pure-Yul forward passes run on-chain across four synthetic stress tensors (`Bull`, `Crash`, `MEV Spike`, `Dry Chop`) spanning distinct deflation coordinates `x[4] ∈ {200, 1200, 2400, 3600}` (avoiding a rank-deficient blind spot along coordinate $4$). The outputs must satisfy five rules (`BenchmarkRegressionFailed(1..5)`):
   - **Rule 1 (`Crash` counter-strike):** `pCrash.surgeAggressionBps >= 18000` and `pCrash.surgeAggressionBps >= pDry.surgeAggressionBps + 2500`.
   - **Rule 2 (`Crash` floor retention and `Bull` burn bias):** `pCrash.burnSplitBps <= 7000` and `pBull.burnSplitBps >= 5500`.
   - **Rule 3 (`MEV` slippage tightening):** `pMev.antiMevMaxSlippageBps <= 500` and `pMev.antiMevMaxSlippageBps < pCrash.antiMevMaxSlippageBps`.
   - **Rule 4 (`Dry` clearing and ammo conservation):** `pDry.auctionDecayLambdaBps > pBull.auctionDecayLambdaBps` and `pDry.surgeAggressionBps <= 18000`.
   - **Rule 5 (Calm-regime slippage and Critic bounds):** `pBull.antiMevMaxSlippageBps <= 700`, `pDry.antiMevMaxSlippageBps <= 700`, `|pBull.criticValueQ12| <= 4096`, and `|pCrash.criticValueQ12| <= 4096`.
3. Upon Dual-PQ approval bound to `ACTION_DEEP_WEIGHTS_UPGRADE`, `evolveDeepWeightsPQ` writes $\Theta'$, refreshes the Actor anchor slots ($\Theta^{\text{anchor}} \leftarrow \Theta'_{\text{actor}}$), and resets both `_hPrev = 0` and `lastVQ12 = 0` in Slot 14 so the first post-upgrade epoch does not experience a bootstrap shock against an obsolete Critic baseline.

### 5.4 Governance and Access-Control Privilege Matrix

Table 3 lists every external state-mutating entrypoint across all three core contracts, confirming the absence of administrative withdrawal, pause, proxy-upgrade, or key-swap functions.

| Contract | External State-Mutating Function | Caller Authorization | ECDSA Admin Privilege | Enforced On-Chain Bounds |
| :--- | :--- | :--- | :--- | :--- |
| `NeuroQuantumFlapVaultV2` | `receive()` (`L476`) | Permissionless | None | Warm $O(1)$ accumulator (`27,404 gas` < `30k` Flap Rule 005); zero external calls |
| `NeuroQuantumFlapVaultV2` | `bindToken(address)` (`L485`) | `bootstrapper` (one-time) | None post-init (`tokenBound` locks) | Operational token check; preloads Portal `sellTaxRate`/`buyTaxRate` before Loan #1; irreversible |
| `NeuroQuantumFlapVaultV2` | `syncTax()` (`L511`) | Permissionless | None | `_syncTaxWithReservedOutflow(0)` + EMA update; $\ge 20\%$ routed to `floorReserveBNB` |
| `NeuroQuantumFlapVaultV2` | `pokeOracle()` (`L517`) | Permissionless | None | Block-gated (`1/block`), `±20%` spot clamp ($\le 5\%$ EMA move/block), `expectedPool == portalPool` check |
| `NeuroQuantumFlapVaultV2` | `pulseNeuralBurn(minOut, maxRounds)` (`L672`) | Permissionless | None | `1..4` rounds from `gatlingReserveWei`; `min(emaPriceWei, preSpot)` slippage floor; single post-swap TD(0) step; payout $\le \min(5\%\text{ tax}, 10\%\text{ strike}, 0.006\text{ BNB})$ |
| `NeuroQuantumFlapVaultV2` | `pulseNeuralBurnPQ(...)` (`L691`) | Single-PQ (`ML-DSA-65`) | None | Bound to `action`, `singleNonces`, `deadline`; same spend and slippage bounds as `pulseNeuralBurn` |
| `NeuroQuantumFlapVaultV2` | `openBurnAuction()` (`L824`) | Permissionless | None | Chamber 1 `auctionFreeWei` only (`[0.005, 0.25]` BNB); single active auction guard |
| `NeuroQuantumFlapVaultV2` | `recycleStaleAuction()` (`L833`) | Permissionless | None | Post-staleness window only; returns `bnbPayout` cleanly to `auctionFreeWei` |
| `NeuroQuantumFlapVaultV2` | `fillBurnAuction(maxIn, recipient)` (`L848`) | Permissionless | None | Monotone Padé `[4/4]` $Q(b)$ + panic boost; safe `_burnTokens`; `_syncTaxWithReservedOutflow(bnbPaid)` |
| `NeuroQuantumFlapVaultV2` | `borrowBNB(collat, duration)` (`L918`) | Permissionless | None | Measured received collateral; `MIN_CIRCULATING_GUARD`; dynamic LTV $\theta_{\text{eff}} \le 95\%(1-\tau_{\text{burn}})$; $0.5\%$ fee (`80%+` floor) |
| `NeuroQuantumFlapVaultV2` | `repayBNB(loanId)` (`L1002`) | Borrower (`loan.borrower`) | None | Exact `debtBNB` principal before maturity; unlocks exact `collateralTokens` |
| `NeuroQuantumFlapVaultV2` | `defaultAndBurn(loanId)` (`L1021`) | Permissionless | None | Post-maturity only; safe `_burnTokens` 100% collateral burn; bounty $\le \min(10\%\text{ surplus}, 0.01\text{ BNB})$ + `candidateFloor >= floorBefore` guard |
| `YulActorCriticBrain` | `bindVault(address)` (`L128`) | `bootstrapper` (one-time) | None post-init (`vaultBound` locks) | Irreversible binding to `NeuroQuantumFlapVaultV2`; zero privilege thereafter |
| `YulActorCriticBrain` | `evolveAndInfer(rawX, reward)` (`L219`) | Vault (`msg.sender == vault`) | None | `MIN_EVOLVE_BLOCKS = 3`; dual-path EMA `±1024`; `sdiv` TD(0) on $h_{t-1}$; Actor anchor bounds `±256`/`±192`; output projection $\Pi_{\mathcal{C}}$ |
| `YulActorCriticBrain` | `evolveDeepWeightsPQ(...)` (`L501`) | Dual-PQ (`ML-DSA-65` $\wedge$ `SLH-DSA-128s`) | None | Box `[-8192, 8192]` + 5-rule / 4-scenario benchmark + rolling hash-chain tip + `ACTION_DEEP_WEIGHTS_UPGRADE`; resets `_hPrev = 0, lastV = 0` |
| `DualPQHookeVerifier` | `consumeSingleMLDSA(...)` (`L167`) | Consumer (`msg.sender`-isolated) | None | Pinned `ML-DSA-65` (`0x0000000000000000000000000000000000000071` no-fallback / `EXTCODEHASH` fallback) + monotonic `singleNonces[msg.sender]` + `action` domain |
| `DualPQHookeVerifier` | `consumeDualPQHashChain(...)` (`L181`) | Consumer (`msg.sender`-isolated) | None | Pinned `ML-DSA-65` $\wedge$ `SLH-DSA-128s` (`0x0000000000000000000000000000000000000071` / `0x0000000000000000000000000000000000000072` no-fallback) + `expectedPrevTip` ratchet + `action` domain |
| **All Three Contracts** | *Admin withdraw / pause / proxy upgrade / key swap* | None (`0` functions) | None (`owner = address(0)`) | Immutable non-upgradeable bytecode; zero withdrawal path over `floorReserveBNB` or locked collateral |

---

## 6. Inverse-MEV CGDA Burn Auction Engine

To avoid the $2\%\text{–}10\%$ sandwich leakage of public AMM buybacks (Section 1.1), Chamber 1 deploys an Inverse-MEV Continuous Gradual Dutch Auction (CGDA) [Frankie, Robinson, & White, 2022] with wei-monotone Padé `[4/4]` decay and permissionless stale-auction recovery.

### 6.1 Padé `[4/4]` Exponential Decay and Stale-Auction Recovery

When Chamber 1 opens a lot of $B_{\text{lot}} \in [0.005, 0.25]\text{ BNB}$ at block $b_0$, the required token burn quantity decays exponentially with elapsed blocks $\Delta b = b - b_0$ at rate $\lambda_t = \texttt{auctionDecayLambdaBps} / 10{,}000$:

$$Q(b) = \max\!\left(Q_{\min}^{\text{eff}},\; \left\lfloor Q_0 \cdot \widehat{\exp}_{[4/4]}(-\lambda_t \Delta b) \right\rfloor\right),$$

where $Q_0 = \mu_0 \cdot B_{\text{lot}} / P_{\text{ref}}$ ($\mu_0 \in \{1.15, 1.30, 1.45\}$ adapted from `lastAuctionFillBlocks`) and $Q_{\min}^{\text{eff}}$ applies Coupling D's panic floor boost (up to $+20\%$ when `surgeAggressionBps > 15000`).

`SynapseMathLib.expNegWad(xWad)` (`contracts/lib/SynapseMathLib.sol:22`) evaluates $e^{-x}$ using range reduction $x = k\ln 2 + r$ ($k = \lfloor x / \ln 2 \rfloor$, $r \in [0, \ln 2)$, returning $0$ for $k \ge 60$) and the diagonal Padé `[4/4]` rational approximant:

$$\begin{aligned}
A(r) &= 1680 + 180 r^2 + r^4, \qquad B(r) = 840 r + 20 r^3, \\
R_{[4/4]}(r) &= \frac{A(r) - B(r)}{A(r) + B(r)} = \frac{1680 - 840 r + 180 r^2 - 20 r^3 + r^4}{1680 + 840 r + 180 r^2 + 20 r^3 + r^4}, \\
\widehat{\exp}_{[4/4]}(-x) &= \left\lfloor \mathrm{WAD} \cdot R_{[4/4]}(r) \right\rfloor \gg k.
\end{aligned}$$

Odd-degree diagonal approximants such as `[3/3]` approach $e^{-r}$ from below, causing a small ($0.78\text{ ppm}$) upward jump across octave boundaries $x = k\ln 2$. Choosing even degree `[4/4]` flips the remainder sign and eliminates seam inversions completely.

**Lemma 6.1 (Accuracy and Global Wei-by-Wei Monotonicity of `expNegWad`).** *For all $x \in [0, 60\ln 2)$, `expNegWad(x)` satisfies:*
1. *(Precision):* $0 \le R_{[4/4]}(r) - e^{-r} \le 7.38 \times 10^{-10}$ on $[0, \ln 2)$, giving a maximum relative error of $1.475 \times 10^{-9} < 1.5 \times 10^{-9}$ across the non-underflowing domain.
2. *(Global Wei-by-Wei Monotonicity):* *For every pair of unsigned integers $0 \le x_1 \le x_2 < 2^{256}$, including every octave seam $x_1 = k\ln 2 - 1\text{ wei},\; x_2 = k\ln 2$ ($k = 1, \dots, 59$), $\texttt{expNegWad}(x_2) \le \texttt{expNegWad}(x_1)$ holds with zero seam inversions.*

*Proof.* On $r \in [0, \ln 2)$, $B(r) < 840(0.6932) + 20(0.6932)^3 < 589.0 < 1680 \le A(r)$, so $A(r) - B(r) > 0$ and $A(r) + B(r) > 0$. Differentiating $R_{[4/4]}(r) = (A - B)/(A + B)$ gives:

$$\frac{d}{dr} R_{[4/4]}(r) = \frac{2\big(A'(r)B(r) - A(r)B'(r)\big)}{(A(r) + B(r))^2} = \frac{-2{,}822{,}400 + 100{,}800 r^2 - 2{,}160 r^4 + 40 r^6}{\big(1680 + 840 r + 180 r^2 + 20 r^3 + r^4\big)^2}.$$

On $[0, \ln 2)$, $100{,}800 r^2 + 40 r^6 < 48{,}435 < 2{,}822{,}400$, so $\frac{d}{dr} R_{[4/4]}(r) < 0$ everywhere on each octave $[k\ln 2, (k+1)\ln 2)$. From Padé theory for $e^z$, the leading remainder of the diagonal $[m/m]$ approximant is $e^z - R_{[m/m]}(z) = (-1)^m \frac{(m!)^2}{(2m)!(2m+1)!} z^{2m+1} + O(z^{2m+2})$. Setting even degree $m = 4$ and $z = -r$ ($r > 0$) yields:

$$R_{[4/4]}(r) - e^{-r} \;=\; +\frac{(4!)^2}{8!\,9!}\, r^9 + O(r^{10}) \;=\; +\frac{r^9}{25{,}401{,}600} + O(r^{10}) \;>\; 0.$$

Because $R_{[4/4]}(r)$ approaches $e^{-r}$ strictly from above, evaluating at $r = \ln 2$ gives $R_{[4/4]}(\ln 2) \approx 0.5 + 7.3727 \times 10^{-10} > 0.5$, with maximum relative error $7.3727 \times 10^{-10} / 0.5 = 1.4745 \times 10^{-9} < 1.5 \times 10^{-9}$. At every octave seam $x = k\ln 2$ ($1 \le k \le 59$):

$$\texttt{expNegWad}(k\ln 2 - 1) \;=\; \left\lfloor \mathrm{WAD} \cdot R_{[4/4]}(\ln 2 - 1\text{ wei}) \right\rfloor \gg (k - 1) \;\ge\; \left(\frac{\mathrm{WAD}}{2}\right) \gg (k - 1) \;=\; \mathrm{WAD} \gg k \;=\; \texttt{expNegWad}(k\ln 2).$$

Combining strict interior decrease with non-increasing seam transitions and zero cutoff at $k \ge 60$ proves global monotonicity on $[0, 2^{256} - 1]$. $\square$

If a sharp upward rally pushes spot price well above the pre-rally `emaPriceWei`, an open auction can hit $Q_{\min}^{\text{eff}}$ while remaining unprofitable to fill. Two permissionless functions resolve this without administrative intervention: `pokeOracle()` (`NeuroQuantumFlapVaultV2.sol:517`) advances the block-gated EMA oracle ($\pm 20\%$ spot clamp per block, i.e., $\le 5\%$ EMA change per block) independently of buybacks, and `recycleStaleAuction()` (`L833`) cancels any auction past its staleness horizon and returns `activeAuction.bnbPayout` cleanly to `auctionFreeWei` so a fresh lot can open at updated `emaPriceWei`.

### 6.2 Searcher Competition Equilibrium

Model $N \ge 2$ rational BSC searchers competing to invoke `fillBurnAuction`. Searcher $i$ sources $Q$ tokens at convex marginal BNB cost $c_i(Q)$ (via private inventory, PancakeSwap V2/V3/Infinity, Flap Portal, or CEX-DEX routing), paying gas $g_i$ and builder bid $u_i \ge 0$, with payoff $\Pi_i(b) = B_{\text{lot}} - c_i(Q(b)) - g_i - u_i$.

**Proposition 1 (Symmetric Bertrand Fill Equilibrium and Discretization Rent Bound).** *Under $N \ge 2$ symmetric rational searchers with convex efficient acquisition cost $c^*(Q)$ and gas cost $g^*$, the unique symmetric subgame-perfect equilibrium clears in the earliest block $b^*$ where $c^*(Q(b^*)) + g^* \le B_{\text{lot}} < c^*(Q(b^* - 1)) + g^*$. Excess searcher rent per lot is bounded by one block decay step:*

$$\Pi^*_{\text{searcher}} \;\le\; B_{\text{lot}} \cdot \left(1 - e^{-\lambda_t}\right) \;\approx\; \lambda_t B_{\text{lot}} \qquad (\lambda_t = \texttt{auctionDecayLambdaBps} / 10{,}000 \in [0.15\%, 2.0\%]).$$

*Proof.* Waiting past $b^*$ invites profitable single-block undercutting with $u_i = 0$ by any rival solver, collapsing equilibrium execution by backward induction to $b^*$. By convexity $c^*(e^{-\lambda_t} Q) \ge e^{-\lambda_t} c^*(Q)$ and $c^*(Q(b^* - 1)) + g^* > B_{\text{lot}}$, we obtain $B_{\text{lot}} - c^*(Q(b^*)) - g^* < B_{\text{lot}}(1 - e^{-\lambda_t})$. $\square$

With BSC's $0.45\text{ s}$ block cadence and typical decay settings ($\lambda_t \in [0.15\%, 0.50\%]$ per block), single-block discretization rent stays within $0.15\%\text{–}0.50\%$, roughly an order of magnitude below $2\%\text{–}10\%$ AMM sandwich leakage, while shifting execution routing onto competing solvers and burning $100\%$ of delivered tokens atomically.

---

## 7. Solvency, Monotonic Floor, and Autonomous Liveness Proofs

To avoid circularity between Universal Solvency (Theorem 2) and Strict Monotonic Floor Invariance (Theorem 3), we prove both simultaneously by joint mathematical induction across all state transitions, accounting explicitly for native `burn()` priority, burn-transfer taxes ($\tau_{\text{burn}} \ge 0$), and surplus-funded default bounties.

### 7.1 Accounting Definitions and Burn-Tax LTV Adjustment

Recall $S_{\text{circ}} = S_{\text{total}} - S_{\text{dead}} \ge S_{\min} = 10^{18}$, $B_{\text{total}} = B_{\text{free}} + D$, and $P_{\text{floor}} = B_{\text{total}} / S_{\text{circ}}$.

When destroying tokens in `_burnTokens` (`NeuroQuantumFlapVaultV2.sol:385`), the vault first attempts `tryBurnNoCodeCheck(token, amt)` and measures actual `effectiveCirculating()` reduction. If `burn()` reduces `effectiveCirculating()` directly (whether by decrementing `totalSupply()` or transferring internally to `0x000000000000000000000000000000000000dEaD`), the vault records the net burned quantity and returns, avoiding double-deduction on tokens whose `burn()` transfers to the burn address without reducing `totalSupply()`. If `burn()` leaves `effectiveCirculating()` unchanged, the vault verifies its own balance delta before transferring only the unspent remainder to `0x000000000000000000000000000000000000dEaD`.

At token binding (`bindToken`, `L485`), the vault preloads Flap Portal `sellTaxRate` and `buyTaxRate` into `observedBurnTaxBps` and `_observedBuyTaxBps` so Loan #1 enforces burn-tax-adjusted LTV immediately from genesis (and subsequent burns monotonically ratchet `observedBurnTaxBps` upward if a higher effective burn tax is observed). For both the multiplicative bound $\theta_{\text{eff}} = \theta(1 - \tau_{\text{burn}})$ and the stricter additive contract formula $\theta_{\text{eff}}^{\text{contract}} = \max(0, \theta - \tau_{\text{burn}}) \le \theta(1 - \tau_{\text{burn}})$:

$$\theta_{\text{eff}}^{\text{contract}} \;\le\; \theta_{\text{eff}} \;\triangleq\; \min\!\left(\theta,\; \theta \cdot (1 - \tau_{\text{burn}})\right) \;\le\; 0.95\,(1 - \tau_{\text{burn}}).$$

For buyback slippage protection inside `pulseNeuralBurn` (`L771–L787`), the reference price is pinned to `refPrice = min(emaPriceWei, preSpot)`, rejecting single-block front-run pumps with `SlippageViolation`. In `_quoteSpotPriceWei` (`L1422`) and `_detectGraduated` (`L1408`), graduated DEX queries enforce `pair == portalPool` whenever Flap Portal reports an official pool, and require `resWbnb >= MIN_FALLBACK_DEX_WBNB` on fallback reads to prevent dust pair spoofing.

**Definition 7.1 (Joint Solvency-Floor Invariant $\mathcal{J}_k$).** *A state $\mathcal{S}_k$ satisfies $\mathcal{J}_k$ iff:*
1. *(Burn-Tax-Adjusted Collateralization):* $\forall i \in \mathcal{I}_k,\; d_i \le \theta \cdot (1 - \tau_{\text{burn}}) \cdot c_i \cdot P_{\text{floor}}^{(k)}$,
2. *(Custody and Supply Floor Guard):* $C_{\text{total}}^{(k)} = \sum_{i \in \mathcal{I}_k} c_i \le S_{\text{circ}}^{(k)} - S_{\min}$, and
3. *(Monotonicity):* for $k \ge 1$, $P_{\text{floor}}^{(k)} \ge P_{\text{floor}}^{(k-1)}$.

### 7.2 Joint Induction Proof of Theorems 2 and 3

**Lemma 7.1 (Solvency Consequence of $\mathcal{J}_k$).** *Whenever $\mathcal{S}_k$ satisfies Definition 7.1(1)–(2):*

$$D_k \;\le\; \theta(1 - \tau_{\text{burn}}) B_{\text{total}}^{(k)} \;\le\; \theta B_{\text{total}}^{(k)} \qquad \text{and} \qquad B_{\text{free}}^{(k)} \;\ge\; (1 - \theta) B_{\text{total}}^{(k)} = 0.05\, B_{\text{total}}^{(k)}.$$

*Proof.* Summing clause (1) over $i \in \mathcal{I}_k$ and invoking $C_{\text{total}}^{(k)} \le S_{\text{circ}}^{(k)} - S_{\min} < S_{\text{circ}}^{(k)}$:

$$D_k = \sum_{i \in \mathcal{I}_k} d_i \;\le\; \theta(1 - \tau_{\text{burn}}) P_{\text{floor}}^{(k)} C_{\text{total}}^{(k)} \;<\; \theta(1 - \tau_{\text{burn}}) \cdot \frac{B_{\text{total}}^{(k)}}{S_{\text{circ}}^{(k)}} \cdot S_{\text{circ}}^{(k)} \;\le\; \theta B_{\text{total}}^{(k)}.$$

Substituting $B_{\text{free}}^{(k)} = B_{\text{total}}^{(k)} - D_k$ gives $B_{\text{free}}^{(k)} \ge (1 - \theta) B_{\text{total}}^{(k)} = 0.05\, B_{\text{total}}^{(k)}$. $\square$

**Theorem 2 (Universal Solvency) and Theorem 3 (Strict Monotonic Floor Invariant).** *Starting from genesis $\mathcal{S}_0$ ($\mathcal{I}_0 = \emptyset$, $D_0 = 0$, $B_{\text{free}}^{(0)} \ge 0$, $S_{\text{circ}}^{(0)} > S_{\min}$), across every valid state transition $\mathcal{S}_k \to \mathcal{S}_{k+1}$: (T1) tax sync (`_syncTaxWithReservedOutflow`), (T2) `pulseNeuralBurn`, (T3) `fillBurnAuction` (and `recycleStaleAuction` / `pokeOracle`), (T4) `borrowBNB`, (T5) `repayBNB`, and (T6) `defaultAndBurn`, the joint invariant $\mathcal{J}_{k+1}$ holds unconditionally, including under non-zero burn taxes $\tau_{\text{burn}} \in [0, 1)$ and surplus-funded default bounties. Consequently:*

- *(Theorem 2, Universal Solvency):* *For all $k \ge 0$, $B_{\text{free}}^{(k)} \ge 0.05\, B_{\text{total}}^{(k)}$ (strictly $> 0$ whenever $B_{\text{total}}^{(k)} > 0$). Even if holders of $100\%$ of borrowable circulating supply ($S_{\text{circ}} - S_{\min}$) borrow simultaneously at maximum LTV, `floorReserveBNB` remains liquid and solvent.*
- *(Theorem 3, Monotonic Floor):* *For all $k \ge 0$, $P_{\text{floor}}^{(k+1)} \ge P_{\text{floor}}^{(k)}$. Whenever $B_{\text{total}}^{(k)} > 0$ (and unconditionally on T1), strict inequality $P_{\text{floor}}^{(k+1)} > P_{\text{floor}}^{(k)}$ holds on every tax sync (T1), buyback-burn (T2), CGDA auction fill (T3), borrow origination (T4), and expiry default-burn (T6).*

*Proof (by induction on transition index $k$).*

**Base Case ($k = 0$).** $\mathcal{I}_0 = \emptyset \implies D_0 = 0$, $C_{\text{total}}^{(0)} = 0 \le S_{\text{circ}}^{(0)} - S_{\min}$, and $B_{\text{free}}^{(0)} = B_{\text{total}}^{(0)} \ge 0.05\, B_{\text{total}}^{(0)}$.

**Inductive Step ($k \to k+1$).** Assume $\mathcal{J}_k$ holds at $\mathcal{S}_k$. We check all six transitions:

1. **(T1) Tax Sync ($\Delta B_{\text{tax}} > 0$):** By Section 3.2, $\Delta B_f = \Delta B_{\text{tax}} - \Delta B_{\text{gas}} - \Delta B_{\text{burn}} \ge 0.20\,\Delta B_{\text{tax}} > 0$ enters `floorReserveBNB`, with $D' = D$ and $S'_{\text{circ}} = S_{\text{circ}}$. Thus $P'_{\text{floor}} = P_{\text{floor}} + \Delta B_f / S_{\text{circ}} > P_{\text{floor}}$, preserving clauses (1) and (2).
2. **(T2) `pulseNeuralBurn` ($\Delta B_p > 0$ from Chamber 2, burning $\Delta S > 0$ circulating tokens):** Chambers 2 and 4 are disjoint from `floorReserveBNB`, so $B'_{\text{free}} = B_{\text{free}}$ and $B'_{\text{total}} = B_{\text{total}}$, while $S'_{\text{circ}} = S_{\text{circ}} - \Delta S < S_{\text{circ}}$. Whenever $B_{\text{total}} > 0$, $P'_{\text{floor}} = B_{\text{total}} / (S_{\text{circ}} - \Delta S) > P_{\text{floor}}$, preserving clauses (1) and (2).
3. **(T3) `fillBurnAuction` (and `recycleStaleAuction` / `pokeOracle`):** `recycleStaleAuction` moves `activeAuction.bnbPayout` to `auctionFreeWei` and `pokeOracle` updates `emaPriceWei` only ($P'_{\text{floor}} = P_{\text{floor}}$). `fillBurnAuction` pays $B_{\text{lot}}$ from Chamber 1 (guarded by `_syncTaxWithReservedOutflow(bnbPaid)`) and destroys $\Delta S > 0$ tokens, giving $B'_{\text{total}} = B_{\text{total}}$ and $S'_{\text{circ}} = S_{\text{circ}} - \Delta S$, so $P'_{\text{floor}} > P_{\text{floor}}$ whenever $B_{\text{total}} > 0$.
4. **(T4) `borrowBNB` (actual received collateral $c_{\text{new}} > 0$, gross principal $d_{\text{new}} = \theta_{\text{eff}} c_{\text{new}} P_{\text{floor}} > 0$, origination fee $f = \phi d_{\text{new}}$):** Actual collateral is measured via balance delta, and custody checks enforce $C'_{\text{total}} = C_{\text{total}} + c_{\text{new}} \le S_{\text{circ}} - S_{\min}$ (clause 2). Fee split routes $f_{\text{gas}} = \min(0.20 f, B_{\text{gas}}^{\max} - B_{\text{gas}})$ to `gasTankWei` and retains $f_{\text{floor}} = f - f_{\text{gas}} \ge 0.80 f > 0$ in `floorReserveBNB`, so net BNB leaving `floorReserveBNB` is $d_{\text{new}} - f_{\text{floor}}$. Therefore $B'_{\text{free}} = B_{\text{free}} - d_{\text{new}} + f_{\text{floor}}$, $D' = D + d_{\text{new}}$, $B'_{\text{total}} = B_{\text{total}} + f_{\text{floor}} > B_{\text{total}}$, and:
   $$P'_{\text{floor}} = P_{\text{floor}} + \frac{f_{\text{floor}}}{S_{\text{circ}}} \;>\; P_{\text{floor}} \quad (\text{strict}).$$
   For liquidity sufficiency under simultaneous borrowing, the inductive hypothesis and $d_{\text{new}} \le \theta(1 - \tau_{\text{burn}}) c_{\text{new}} P_{\text{floor}}$ give:
   $$D' = D + d_{\text{new}} \;\le\; \theta(1 - \tau_{\text{burn}}) P_{\text{floor}}(C_{\text{total}} + c_{\text{new}}) \;<\; \theta P_{\text{floor}} S_{\text{circ}} = \theta B_{\text{total}} \;<\; \theta B'_{\text{total}}.$$
   Thus $B'_{\text{free}} = B'_{\text{total}} - D' > 0.05\, B'_{\text{total}} > 0$, confirming $B_{\text{free}} \ge d_{\text{new}} - f_{\text{floor}}$ holds across all reachable states. Clause (1) holds for the new and existing loans since $P'_{\text{floor}} > P_{\text{floor}}$.
5. **(T5) `repayBNB` (active loan $i \in \mathcal{I}$):** Repaying exact $d_i$ BNB gives $B'_{\text{free}} = B_{\text{free}} + d_i$, $D' = D - d_i$, $B'_{\text{total}} = B_{\text{total}}$, $S'_{\text{circ}} = S_{\text{circ}}$, and $C'_{\text{total}} = C_{\text{total}} - c_i \le S'_{\text{circ}} - S_{\min}$, leaving $P'_{\text{floor}} = P_{\text{floor}}$ and preserving clauses (1) and (2).
6. **(T6) `defaultAndBurn` (expired loan $i \in \mathcal{I}$):** Destroying $c_i$ via `_burnTokens` yields effective supply reduction $c_i^{\text{eff}} = (1 - \tau_{\text{burn}}) c_i > 0$ and $S'_{\text{circ}} = S_{\text{circ}} - c_i^{\text{eff}} \ge S_{\min} > 0$. Define $\mathrm{Surplus}_i \triangleq c_i^{\text{eff}} P_{\text{floor}} - d_i$. By inductive clause (1), $d_i \le \theta c_i^{\text{eff}} P_{\text{floor}}$ with $\theta = 0.95$, so:
   $$\mathrm{Surplus}_i \;\ge\; (1 - \theta)\, c_i^{\text{eff}} P_{\text{floor}} = 0.05\, c_i^{\text{eff}} P_{\text{floor}} \;>\; 0 \qquad (\forall B_{\text{total}} > 0).$$
   Caller bounty $b_{\text{def}}$ satisfies $b_{\text{def}} \le \min(0.10\,\mathrm{Surplus}_i,\; 0.01\text{ BNB},\; B_{\text{free}})$ alongside an explicit floor non-decrease check, leaving retained net surplus $\ge 0.90\,\mathrm{Surplus}_i \ge 0.045\, c_i^{\text{eff}} P_{\text{floor}} > 0$. Setting $B'_{\text{free}} = B_{\text{free}} - b_{\text{def}}$, $D' = D - d_i$, $B'_{\text{total}} = B_{\text{total}} - d_i - b_{\text{def}}$, and $C'_{\text{total}} = C_{\text{total}} - c_i \le S'_{\text{circ}} - S_{\min}$ yields:
   $$P'_{\text{floor}} - P_{\text{floor}} = \frac{B_{\text{total}} - d_i - b_{\text{def}}}{S_{\text{circ}} - c_i^{\text{eff}}} - \frac{B_{\text{total}}}{S_{\text{circ}}} = \frac{c_i^{\text{eff}} P_{\text{floor}} - d_i - b_{\text{def}}}{S_{\text{circ}} - c_i^{\text{eff}}} \;\ge\; \frac{0.045\, c_i^{\text{eff}}}{S_{\text{circ}} - c_i^{\text{eff}}} P_{\text{floor}} \;>\; 0.$$
   Clause (1) holds strictly for all remaining loans $j \in \mathcal{I} \setminus \{i\}$ because $P'_{\text{floor}} > P_{\text{floor}}$, which via Lemma 7.1 preserves $B'_{\text{free}} \ge 0.05\, B'_{\text{total}} > 0$ after paying $b_{\text{def}}$.

By induction, $\mathcal{J}_k$ holds for all $k \ge 0$, establishing Theorems 2 and 3. $\square$

**Proposition 2.1 (Bank-Run Conservation Identity and Zero Bad Debt).** *Unlike exogenous-collateral money markets (where collateral liquidation slippage creates unbacked debt), `borrowBNB` is a self-collateralized, non-recourse cash exit against the vault's own reserve. Every collateralized token $c_i$ carries a proportional claim $c_i / S_{\text{circ}}$ on $B_{\text{total}}$ worth $c_i P_{\text{floor}}$, while borrowing advances at most $d_i \le 0.95\, c_i^{\text{eff}} P_{\text{floor}}$ in native BNB. On default, burning $c_i^{\text{eff}}$ cancels both the receivable $d_i$ in $D$ and the $c_i^{\text{eff}}$ supply claim in $S_{\text{circ}}$ simultaneously. Consequently, no bad-debt shortfall occurs at any default fraction, and the pure liquid cash ratio $B_{\text{free}} / S_{\text{circ}}$ for surviving token holders strictly rises after settlement.*

To make this balance-sheet identity concrete, consider an initial vault with $B_{\text{free}} = 10.0000\text{ BNB}$, $D = 0$, $S_{\text{circ}} = 100$ tokens ($P_{\text{floor}} = 0.1000\text{ BNB/token}$, $\tau_{\text{burn}} = 0$, $\theta = 0.95$, $\phi = 0.005$ split $80\%$ floor / $20\%$ gas tank, and uncapped $10\%$ default surplus bounty $\beta_{\text{def}} = 0.10$). Note that $P_{\text{floor}}$ measures the vault's internal BNB reserve per circulating token, not a secondary-market trading price.

| Scenario & Accounting Step | $B_{\text{free}}$ (Liquid BNB) | $D$ (Active Debt) | $B_{\text{total}}$ ($B_{\text{free}}+D$) | $S_{\text{circ}}$ (Tokens) | Liquid Cash/Token ($B_{\text{free}}/S_{\text{circ}}$) | Floor Ratio $P_{\text{floor}}$ |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Initial State** | `10.000000` | `0.000000` | `10.000000` | `100` | `0.100000` | `0.100000` |
| **Case A.1 (10% Borrow)** ($c=10$, net out `0.94525`, floor fee `0.0038`) | `9.053800` | `0.950000` | `10.003800` | `100` | `0.090538` | `0.100038` (`+0.038%`) |
| **Case A.2 (10% Default & Burn)** (`defaultAndBurn`, bounty `0.005038`) | **`9.048762`** | **`0.000000`** | **`9.048762`** | **`90`** | **`0.100542`** | **`0.100542` (`+0.542%`)** |
| **Case B.1 (99% Simultaneous Run)** ($c=99$, net out `9.357975`) | **`0.632620`** | `9.405000` | `10.037620` | `100` | `0.006326` | `0.100376` (`+0.376%`) |
| **Case B.2 (All 99% Default & Burn)** (uncapped $10\%$ bounty `0.053224`) | **`0.579396`** | **`0.000000`** | **`0.579396`** | **`1`** | **`0.579396`** | **`0.579396` (`5.79×`)** |

In Case B.1 (99% simultaneous borrowing), the vault disburses `9.357975 BNB` in cash while retaining `0.632620 BNB > 0.501881 BNB` (the 5% reserve bound). In Case B.2, burning the 99 defaulted tokens extinguishes all debt ($D = 0$) and leaves the lone surviving token backed by `0.579396 BNB` of liquid reserve (or `0.622620 BNB` if settled as a single loan hitting the `0.01 BNB` bounty cap). In the theoretical 100% limit ($S'_{\text{circ}} \to 0$), zero token claims remain while $\ge 0.50\text{ BNB}$ stays in the vault. $\square$

### 7.3 Rounding Direction and Friction-Adjusted Cash Arbitrage

**Remark 7.1 (Integer Rounding Safety).** Computing `grossPrincipal` via floor division (`(actualCollateral * floorBefore * effLtvBps) / (10_000 * 1e18)`) rounds downward in the vault's favor ($d_{\text{new}} \le \theta_{\text{eff}} c_{\text{new}} P_{\text{floor}}$), and computing `callerBountyWei` via floor division plus an explicit post-bounty floor check ensures integer truncation cannot erode $P_{\text{floor}}$.

**Corollary 7.1 (Oracle-Free Zero-Liquidation Property).** Because loan solvency relies solely on endogenous non-decreasing $P_{\text{floor}}$ rather than DEX spot prices, spot crashes and flash loans ($\mathcal{A}_1$) cannot trigger margin calls or cascading liquidations.

**Corollary 7.2 (Friction-Adjusted Cash Arbitrage Inequality).** Floor arbitrage in `SYNAPSE-PQ27` does not sell tokens into a DEX and does not depend on DEX sell-side liquidity. The cash-exit cycle proceeds in four steps: (1) secondary spot price $P_{\text{spot}}$ trades below $P_{\text{floor}}$; (2) an arbitrageur buys $q_{\text{net}}$ delivered tokens on the DEX or Flap curve (creating upward buy pressure only) at all-in execution price $P_{\text{exec,buy}}^{\text{all-in}}$ (including AMM price impact and LP fees), buy tax $\tau_{\text{buy}} \ge 0$, and gas $g_{\text{arb}}$; (3) the arbitrageur locks $q_{\text{net}}$ in `borrowBNB` and receives $(1 - \phi_{\text{orig}}) \cdot \theta_{\text{eff}} \cdot P_{\text{floor}} \cdot q_{\text{net}}$ in real native BNB directly from `floorReserveBNB` (priced solely from endogenous $P_{\text{floor}}$); (4) the borrower either calls `repayBNB` if spot rises above $P_{\text{floor}}$ or allows maturity to lapse so `defaultAndBurn` burns $q_{\text{net}}$ and lifts $P_{\text{floor}}$.

Incorporating AMM slippage inside $P_{\text{exec,buy}}^{\text{all-in}}$, buy tax $\tau_{\text{buy}}$, burn-transfer tax $\tau_{\text{burn}}$, origination fee $\phi_{\text{orig}} = 0.005$, and gas $g_{\text{arb}}$, atomic execution yields a positive net BNB cash surplus if and only if:

$$P_{\text{exec,buy}}^{\text{all-in}}(1 + \tau_{\text{buy}}) + \frac{g_{\text{arb}}}{q_{\text{net}}} \;<\; (1 - \phi_{\text{orig}}) \cdot \theta_{\text{eff}} \cdot P_{\text{floor}} \;\approx\; 0.94525\,(1 - \tau_{\text{burn}})\, P_{\text{floor}},$$

where for a multiplicative token-deduction buy tax ($q_{\text{net}} = (1 - \tau_{\text{buy}}) q_{\text{gross}}$), the exact left-hand multiplier is $(1 - \tau_{\text{buy}})^{-1} = 1 + \tau_{\text{buy}} + O(\tau_{\text{buy}}^2)$, and for an additive input surcharge it is exact $1 + \tau_{\text{buy}}$. Actual per-transaction arbitrage volume remains bounded by available AMM ask-side depth below that threshold (Section 9.2).

### 7.4 Theorem 4: Autonomous Keeper Liveness and Gas-Griefing Bounds

On `pulseNeuralBurn`, `_settleGasReimbursement` meters execution gas $G_{\text{exec}} = G_{\text{start}} - \texttt{gasleft()} + 65{,}000$ and settles reimbursement plus keeper bounty under the basefee-anchored cap (`SynapseMathLib.dynamicReimburseGasCap`, `contracts/lib/SynapseMathLib.sol:43`):

$$\begin{aligned}
p_{\text{cap}} &= \mathrm{clamp}\!\left(2 \cdot \texttt{block.basefee} + 0.05\text{ gwei},\; 0.12\text{ gwei},\; 20\text{ gwei}\right), \\
p_{\text{eff}} &= \min\!\left(\texttt{tx.gasprice},\; p_{\text{cap}}\right), \\
R_{\text{gas}} &= G_{\text{exec}} \cdot p_{\text{eff}}, \qquad B_{\text{bounty}} = \min\!\left(0.003\text{ BNB},\; \max\!\left(0.005 \cdot B_{\text{strike}},\; 0.25 \cdot R_{\text{gas}}\right)\right), \\
\text{Payout} &= \min\!\left(B_{\text{gas}} + B_{\text{gatling}}^{\text{holdback}},\; 0.006\text{ BNB},\; 0.05\,(B_{\text{gatling}} + B_{\text{gas}}),\; 0.10\, B_{\text{strike}},\; R_{\text{gas}} + B_{\text{bounty}}\right).
\end{aligned}$$

**Theorem 4 (Autonomous Liveness and Gas-Griefing Resistance).** *Under the basefee-anchored reimbursement cap, `previewPulsePayout` profit check, and minimum trigger `MIN_GATLING_TRIGGER_WEI = 0.003 BNB`:*

1. *(Incentive-Compatible Liveness):* *Whenever market gas price satisfies $p_{\text{mkt}} \le p_{\text{cap}}$ and the pulse budget covers $1.25\, R_{\text{gas}}$, any permissionless keeper executing `pulseNeuralBurn` earns expected net profit $\mathbb{E}[\Pi_{\text{keeper}}] = \text{Payout} - C_{\text{gas}} \ge 0.25\, C_{\text{gas}} > 0.15\, C_{\text{gas}} > 0$, sustaining autonomous operation without operator gas funding.*
2. *(Gas-Price Griefing Unprofitability):* *If $\mathcal{A}_5$ submits `tx.gasprice` $= M \cdot p_{\text{cap}}$ ($M > 1$), its net profit satisfies $\Pi_{\mathcal{A}_5} \le G_{\text{exec}} p_{\text{cap}}(1 + \rho_{\text{eff}} - M) < 0$ for all $M > 1 + \rho_{\text{eff}}$ (where $\rho_{\text{eff}} = B_{\text{bounty}}/R_{\text{gas}}$ and total payout is capped at `0.006 BNB`). Minimum-work gating (`InsufficientGatlingAmmo`) rejects empty-work spam.*
3. *(Reserve Isolation and Self-Financing):* *Payouts draw from `gasTankWei` first and bounded `gatlingReserveWei` holdback second, never decrementing `floorReserveBNB` (preserving Theorems 2 and 3). Steady-state Chamber 4 self-funding holds whenever $0.05\,\tau_{\text{flap}} V_{\text{trade}} + 0.001\, D_{\text{flow}} \ge \lambda_{\text{ops}} \cdot \mathbb{E}[\text{Payout}]$, with overflow above `0.05 BNB` flowing into `floorReserveBNB`.*

*Proof.* Under $p_{\text{mkt}} \le p_{\text{cap}}$, $p_{\text{eff}} = p_{\text{mkt}}$ and $B_{\text{bounty}} \ge 0.25\, R_{\text{gas}}$ give $\text{Payout} \ge 1.25\, C_{\text{gas}} \ge 1.15\, C_{\text{gas}}$ (the `isProfitPositive` condition in `previewPulsePayout`). Under $\texttt{tx.gasprice} = M p_{\text{cap}}$, $p_{\text{eff}} = p_{\text{cap}}$ caps payout at $(1 + \rho_{\text{eff}}) G_{\text{exec}} p_{\text{cap}}$ while validator fees cost $M G_{\text{exec}} p_{\text{cap}}$, yielding strict loss for $M > 1 + \rho_{\text{eff}}$. Reserve isolation follows from `_settleGasReimbursement` touching only `gasTankWei` and `gatlingReserveWei`, with full accounting rollback if the recipient rejects BNB. $\square$

---

## 8. BSC Mainnet Fork Benchmarks, Property-Based Arithmetic Testing, and Deployment Analysis

All metrics in this section come directly from three repository artifacts: live BSC Mainnet fork execution (`artifacts/bsc-fork-benchmark-report.json`, Fork Block `#142,582,112`), property-based 256-bit EVM arithmetic testing (`docs/formal-verification-metrics.json`, `286,736` randomized and boundary checks across 6 suites), and deterministic compilation records (`artifacts/reproducibility-manifest.json`), supplemented by live BSC Mainnet dependency checks at Block `#142,578,306` and steady-state keeper resource profiling.

### 8.1 BSC Mainnet Fork Gas and EIP-170 Bytecode Profile

All contracts are compiled with Solidity `v0.8.30+commit.73712a01` (`viaIR: false`, optimizer `enabled: true, runs: 200`, `evmVersion: cancun`) and benchmarked on an Anvil fork of BSC Mainnet (`chainId = 56`, Block `#142,582,112` via `https://bsc-dataseed1.binance.org`).

**Table 4A: EIP-170 Bytecode Sizes (Limit: `24,576 B`)**

| Contract / Library | Source File (Lines / Bytes) | Creation Bytes | Runtime Bytes | EIP-170 Usage | Headroom | Status |
| :--- | :--- | ---: | ---: | ---: | ---: | :--- |
| `NeuroQuantumFlapVaultV2` | `NeuroQuantumFlapVaultV2.sol` (`1,466 L` / `61,346 B`) | `29,777 B` | **`24,498 B`** | `99.68%` | `78 B` | PASS |
| `YulActorCriticBrain` | `YulActorCriticBrain.sol` (`911 L` / `42,649 B`) | `12,371 B` | **`9,955 B`** | `40.51%` | `14,621 B` | PASS |
| `DualPQHookeVerifier` | `DualPQHookeVerifier.sol` (`250 L` / `10,964 B`) | `5,816 B` | **`5,292 B`** | `21.53%` | `19,284 B` | PASS |
| `SynapseUISchema` | `lib/SynapseSchemaLib.sol` (`46 L` / `2,442 B`) | `4,427 B` | **`4,399 B`** | `17.90%` | `20,177 B` | PASS |
| `SynapseMathLib` | `lib/SynapseMathLib.sol` (`78 L` / `3,761 B`) | `135 B` | **`85 B`** | `0.35%` | `24,491 B` | PASS |
| `BscPqcAndCas20Lib` | `lib/BscPqcAndCas20Lib.sol` (`161 L` / `6,657 B`) | `135 B` | **`85 B`** | `0.35%` | `24,491 B` | PASS |

Verified `YulActorCriticBrain` storage layout (`reproducibility-manifest.json`): `_w1 = 0..7`, `_b1 = 8`, `_w2 = 9..13`, `_b2 = 14`, `_hPrev = 15`, `_xEma = 16`, `_w2Anchor = 17..21`, `_b2Anchor = 22` (`brainStorageLayout.ok = true`).

**Table 4B: BSC Mainnet Fork Execution Gas Benchmarks (Block `#142,582,112`)**

| Contract / Entrypoint | Measured Execution Path | Gas Used | Source Reference |
| :--- | :--- | ---: | :--- |
| `YulActorCriticBrain.inferPacked` | Pure Yul packed word forward pass (warm storage) | **`19,096`** | `YulActorCriticBrain.sol:208` |
| `YulActorCriticBrain.infer` | Pure Yul `int16[8]` forward pass (warm / cold) | **`20,326`** / **`54,825`** | `YulActorCriticBrain.sol:203` |
| `YulActorCriticBrain.evolveAndInfer` | Cooldown read-only fast path (EMA clamp, 0 SSTOREs) | **`60,899`** | `YulActorCriticBrain.sol:219` |
| `YulActorCriticBrain.evolveAndInfer` | Full TD(0) evolve (warm in-tx / cold / first-tx init) | **`53,964`** / **`90,463`** / **`151,074`** | `YulActorCriticBrain.sol:219` |
| `YulActorCriticBrain.evolveDeepWeightsPQ` | Pre-Hooke BSC `MlDsa65OptV4` + `GlauxSlhVerifier` + 5-rule gate | **`4,976,539`** | `YulActorCriticBrain.sol:501` |
| `NeuroQuantumFlapVaultV2.receive()` | Flap Rule 005 warm tax receipt (`< 30,000` target) | **`27,404`** | `NeuroQuantumFlapVaultV2.sol:476` |
| `NeuroQuantumFlapVaultV2.pulseNeuralBurn` | Inner BSC Flap bonding curve buy-burn + evolve + payout | **`782,708`** | `NeuroQuantumFlapVaultV2.sol:672` |
| `NeuroQuantumFlapVaultV2.pulseNeuralBurn` | Graduated PancakeSwap V2 outer DEX buy-burn + payout | **`591,934`** | `NeuroQuantumFlapVaultV2.sol:672` |
| `NeuroQuantumFlapVaultV2.pulseNeuralBurnPQ` | Pre-Hooke `ML-DSA-65` verified strike + inner pulse | **`4,168,139`** | `NeuroQuantumFlapVaultV2.sol:691` |
| `NeuroQuantumFlapVaultV2.fillBurnAuction` | Padé `[4/4]` CGDA fill + reserved-outflow sync + atomic burn | **`367,879`** | `NeuroQuantumFlapVaultV2.sol:848` |
| `NeuroQuantumFlapVaultV2.borrowBNB` | Dynamic burn-tax LTV credit + `0.5%` 80/20 fee split | **`392,921`** | `NeuroQuantumFlapVaultV2.sol:918` |
| `NeuroQuantumFlapVaultV2.repayBNB` | Exact principal repayment + collateral release | **`65,984`** | `NeuroQuantumFlapVaultV2.sol:1002` |
| `NeuroQuantumFlapVaultV2.defaultAndBurn` | Safe `_burnTokens` + bounded surplus bounty + floor jump | **`300,112`** | `NeuroQuantumFlapVaultV2.sol:1021` |

When BSC BEP-736 activates native precompiles `0x0000000000000000000000000000000000000071` and `0x0000000000000000000000000000000000000072`, `test2_hookeAutoUpgrade` verifies automatic cutover without admin action and immediate reversion on canonical `0` returns.

### 8.2 Mainnet Fork Integration, Multi-Engine Fuzzing, and Adversarial Regression Suite

All 10 BSC Mainnet fork integration suites passed (`artifacts/bsc-fork-benchmark-report.json`). We separate tests executed against pre-existing BSC Mainnet contracts from synthetic pairs created inside the local Anvil fork:

1. **Existing Mainnet Flap Token vs. Fork-Created Synthetic PancakeSwap V2 Pair:** Inner bonding-curve buyback-and-burn (`test4_flapAndPancake`) executed directly against an existing live BSC Mainnet Flap token at `0xF0aCe9fc82Ee1C6d792af01D064C0EE0DFc27777` (observed Portal spot price `37,553,126,869 wei`). To test post-graduation outer DEX routing end-to-end, the same fork harness invoked `createPair` on the forked mainnet `PancakeFactory` (`0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73`) to deploy a synthetic test pair (`0xD1cBd7358aa7C516a782C9276640F8ABFc5D2AeA`) for a mock graduated token inside the local Anvil fork (`0xD1cBd7358aa7C516a782C9276640F8ABFc5D2AeA` does not exist on live BSC Mainnet). Under simulated crash shock (`test7_closedLoopCoupling`), the neural controller raised `surgeAggressionBps` dynamically to `22,797 bps` (`2.28×`).
2. **Permissionless Keeper Net Return (`test8_zeroNetCostKeeper`):** Across 10 consecutive fork pulses, an unprivileged keeper seeded with `0.0020000000 BNB` finished at `0.0076199938 BNB`, earning `+0.0056199938 BNB` net of gas without operator funding.
3. **60-Round Randomized Multi-Engine Fuzzing (`test9_fuzzInvariants`):** Across 60 randomized mixed actions (`6` tax syncs, `6` pulses, `2` CGDA fills, `7` borrows, `4` repays, `2` default-burns, and `23` dump/pump shocks), zero solvency or floor-monotonicity violations occurred; $P_{\text{floor}}$ increased `+22.34%` (`1,880,869,054` to `2,301,012,109 wei`), `YulActorCriticBrain` reached `epoch = 37`, and `122,529,994.083018` tokens were burned.

**Table 5: Adversarial Edge-Case and Regression Verification on BSC Mainnet Fork (18/18 PASS)**

| # | Adversarial Scenario Tested on BSC Mainnet Fork | Observed Fork Result | Status |
| :--- | :--- | :--- | :--- |
| 1 | CEI in-flight BNB outflow double-counting during `_syncTaxWithReservedOutflow` | `0 wei` accounting inflation | PASS |
| 2 | Rapid upward price trend oracle staleness (`pokeOracle`) and stale auction recycle (`recycleStaleAuction`) | Oracle converged; locked lot returned cleanly to `auctionFreeWei` | PASS |
| 3 | Post-swap TD(0) evolution cadence fed strictly with realized burn reward | Exactly one evolution step per strike | PASS |
| 4 | 240 consecutive extreme-reward online epochs (Actor anti-saturation test) | Peak MEV slippage **`193 bps`** ($\ll 1200\text{ bps}$ ceiling) | PASS |
| 5 | Dust PancakeSwap V2 pair creation attempting spoofed early graduation | Spoofed pair ignored; bonding-curve routing preserved | PASS |
| 6 | Cooldown fast-path single-block flash-loan spike (`inferSmoothed` / fast path) | Read-only EMA + `±1024` step clamp enforced | PASS |
| 7 | Odd-symmetric `sdiv` zero-bias check ($f(-v) = -f(v)$) | Zero asymmetric negative drift | PASS |
| 8 | Full-rank 5-rule / 4-scenario anti-regression gate spanning distinct `x[4]` | Defective weight candidate rejected (`BenchmarkRegressionFailed`) | PASS |
| 9 | Cross-action single-PQ signature replay attempt on `consumeSingleMLDSA` | Rejected via `SYNAPSE_PQ27_SINGLE_OP` action domain | PASS |
| 10 | Padé `[4/4]` monotonicity across `LN2 - 1` / `LN2` octave seam | Monotone non-increasing (`500000000737272257 >= 5e17`) | PASS |
| 11 | ERC-20 return-bomb and non-canonical `bool = 2` return value handling | Safely bounded and rejected in `BscPqcAndCas20Lib` | PASS |
| 12 | `10%` burn-tax token dynamic LTV tightening (`8500 bps`) and default-burn | Floor strictly monotonic under `10%` burn tax | PASS |
| 13 | Deep weight upgrade (`evolveDeepWeightsPQ`) stale Critic `lastV` reset | `_hPrev = 0` and `lastVQ12 = 0` atomically reset | PASS |
| 14 | `type(uint256).max` overflow fuzz on `expNegWad` and `dynamicReimburseGasCap` | `0` overflows; clean saturation to `0` and `20 gwei` | PASS |
| 15 | Token whose `burn()` transfers to `DEAD` without decrementing `totalSupply()` | `_burnTokens` measures `effectiveCirculating()`; zero double-deduct | PASS |
| 16 | Single-block `+45%` front-run sandwich pump before `pulseNeuralBurn` | Reverted `SlippageViolation` via `min(emaPriceWei, preSpot)` | PASS |
| 17 | `bindToken` preloading Flap Portal `sellTaxRate` prior to Loan #1 | Safe burn-tax LTV enforced immediately on Loan #1 | PASS |
| 18 | Spoofed non-canonical pair vs. Flap Portal `expectedPool` in `_quoteSpotPriceWei` | Non-matching pair rejected (`price = 0`) | PASS |

### 8.3 Property-Based 256-Bit Arithmetic and Randomized Invariant Testing (`286,736` Checks)

To stress-test the exact Solidity `0.8.30` and Yul fixed-point arithmetic over larger state spaces than an EVM fork allows in seconds, we executed an independent 256-bit `BigInt` property-based test suite (`scripts/verify-math-invariants.mjs`, recorded in `docs/formal-verification-metrics.json`, Node `v23.11.1`, deterministic SplitMix64 seed `20270517`, elapsed `7,742 ms`). This suite is randomized and boundary property testing, not machine-checked formal verification in a proof assistant such as Coq or Lean. All 6 suites passed across **`286,736` individual assertions** with zero violations.

**Table 6: Property-Based 256-Bit Arithmetic and Stress Testing Results (`286,736` Assertions, 6/6 PASS)**

| Suite & Property | Sample Space | Observed Results | Status |
| :--- | :--- | :--- | :--- |
| **Suite 1: Padé `[4/4]` Decay** (Lemma 6.1) | `24,129` checks: all `59` $k\ln 2$ seams + $k=60$ + `12,000` random points + `{0, 1, 2^255, 2^256-1}` | `0` seam inversions; `0` adjacent 1-wei inversions; `k=1` gap `+737,272,257 wei` (vs. odd-degree `[3/3]` inversion `-388,490,198,759 wei`); max relative error **`1.474545 × 10^-9`** ($< 1.5 \times 10^{-9}$) | PASS |
| **Suite 2: `sdiv` Bias & Anti-Saturation** (Theorem 1(b)) | `170,000` checks: `20,000`-round Monte Carlo (`÷65536`, `÷4096`, `÷128`) + 20k-round full-brain noise + `5,000`-epoch `+4096`/`-4096` stress | `0` odd-symmetry violations; `sar - sdiv = -0.50455/round` (**`z = -142.71σ`**); 20k-round full-brain mean $V$: `sar` drifts to **`-676.94 Q12`** vs. `sdiv` **`+11.99 Q12`** (fixed point `0`). Over `5,000` epochs of `+4096` max reward: `maxActorWeightDrift = 256`, `maxActorBiasDrift = 83 <= 192`, `0` bound violations, max positive-reward slippage `875 bps` (mixed final `285 bps`, MEV final `100 bps`; never reaches `1200 bps`) | PASS |
| **Suite 3: Bank-Run & Default Conservation** (Theorems 2–3, Prop. 2.1) | `66,049` checks: **`1,600` scenarios** (`1,000` multiplicative + `600` contract additive LTV), `tau_burn ∈ {0..1000} bps`, defaults `{10, 50, 99, 100}%`, `22,229` loans, `14,326` defaults | `0` bad-debt events; `0` floor monotonicity violations; `0` strict $B_{\text{free}}/S_{\text{circ}}$ rise violations; min $B_{\text{free}}/B_{\text{total}}$ = **`5.189%`** (contract additive) / **`5.193%`** (multiplicative); min 100%-default residual **`5.001%`** / **`5.009%`** ($\ge 4.5\%$; uncapped 50-chunk ODE diagnostic yields `3.284%`, illustrating why the `0.01 BNB` bounty cap holds $\ge 4.5\%$ under heavy fragmentation) | PASS |
| **Suite 4: Friction-Adjusted Arbitrage** (Corollary 7.2) | `414` checks: all `6` pairs $(\tau_{\text{buy}} \in \{3\%, 5\%\}) \times (\tau_{\text{burn}} \in \{0\%, 3\%, 5\%\})$, `0.50%` orig fee + `0.25%` PancakeV2 fee | Exact thresholds **`84.86%–91.46%`** of $P_{\text{floor}}$; `14–20` closed-loop cycles/regime; **`0` DEX sell orders**; net arbitrageur profit `0.0732–0.1429 BNB`; spot lifted from `70%` to **`84.65%–91.34%`** of floor while every cycle raised $P_{\text{floor}}$; unprofitability confirmed above threshold | PASS |
| **Suite 5: Dynamic Gas Cap & Keeper Gate** (Theorem 4) | `2,120` checks: `0.01–500 gwei` + `2^255` + `2^256-1`; `240k`-gas and `520k`-gas keeper sweeps | `0` overflows; `0` cap monotonicity violations. `240k`-gas keeper in `0.05–20 gwei`: `45/45` pulses profitable (min ratio **`125%`**, `0.1000 -> 0.13620525 BNB`, `+0.03620525 BNB`). Extreme `50–500 gwei`: `0` pulses executed (`SLEEP_ZERO_LOSS`, `0 wei` loss; griefing attacker loses `-0.0060` to `-0.1140 BNB`/tx). `520k`-gas exact `115%` cutover **`10.0334 gwei`** | PASS |
| **Suite 6: Single-Block Flash-Loan Shield** (Theorem 1(a)) | `24,024` checks: `1,000` random initial states $\times$ **`12,004` single-block shocks** (`-99%` crash & `+1000×` pump) | `0` bound violations; fast-path max $|\Delta \tilde{x}| = 512$, `0` SSTOREs, `0` weight drift; evolve-path 1st call max $|\Delta w| = 16$, 2nd same-block call `0` evolutions; EMA oracle move $\le 5\%$/block. Canonical `-99%` crash spoofing reduced: surge delta `11,584 -> 1,806 bps` (**`-84.4%`**), slippage delta `342 -> 35 bps` (**`-89.8%`**); `+1000×` pump surge delta `4,319 -> 408 bps` (**`-90.6%`**), slippage delta `183 -> 28 bps` (**`-84.7%`**) | PASS |

### 8.4 Mainnet Dependency Checks, Deployment Cost, and Keeper Footprint

At BSC Mainnet Block `#142,578,306`, locally generated `ML-DSA-65` (`1,952 B` pk / `3,309 B` sig, signing latency `12–28 ms`) and `SLH-DSA-128s` (`32 B` pk / `7,856 B` sig, signing latency `2.5–2.8 s`) signatures both passed live `eth_call` verification (`true`) against mainnet `MlDsa65OptV4` and `GlauxSlhVerifier`. Full 4-contract deployment (`DualPQHookeVerifier`, `YulActorCriticBrain`, `NeuroQuantumFlapVaultV2`, `SynapseUISchema`) plus Flap Tax V6 token launch consumes **`16,299,052 gas`** total (approximately `0.0008 BNB` at `0.05 gwei`, or `0.0020 BNB` at `0.12 gwei`).

Under steady-state `2.5 s` RPC polling with no headless browser (`Node v23.11.1`), the off-chain permissionless keeper process uses `~12.1 MB` V8 Heap, `~79–81 MB` Linux `VmRSS` (`VmHWM 89.21 MB`), and `0.63%` CPU.

**Table 7: BSC Mainnet Infrastructure and Protocol Contract Registry (Full 42-Char EIP-55 Addresses)**

| Component | Network / Status | Full EIP-55 Address | Verified `EXTCODEHASH` / Compiled Runtime Digest |
| :--- | :--- | :--- | :--- |
| BSC Flap Portal (`IPortal`) | BSC Mainnet (56), Live | `0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0` | Canonical BSC Flap Mainnet Portal |
| BSC Flap Guardian (`VaultBase`) | BSC Mainnet (56), Live | `0x9e27098dcD8844bcc6287a557E0b4D09C86B8a4b` | Canonical BSC Flap Mainnet Guardian |
| PancakeSwap V2 Router | BSC Mainnet (56), Live | `0x10ED43C718714eb63d5aA57B78B54704E256024E` | Canonical BSC PancakeSwap V2 Router |
| PancakeSwap V2 Factory | BSC Mainnet (56), Live | `0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73` | Canonical BSC PancakeSwap V2 Factory |
| Wrapped BNB (`WBNB`) | BSC Mainnet (56), Live | `0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c` | Canonical BSC WBNB |
| BEP-702 `CAS20` Factory | BSC Mainnet (56), Live | `0xCA5f000000000000000000000000000000000000` | Native BEP-702 Precompiled Factory |
| `MlDsa65OptV4` (FIPS-204 Fallback) | BSC Mainnet (56), Live | `0xaf966D966D97883a8Bb52f57a8933AC36FB77126` | `EXTCODEHASH`: `0x09e363e311b1564a9d96d288992b9c6e80e17b89dea8665e47f4fa9764fbe802` |
| `GlauxSlhVerifier` (FIPS-205 Fallback) | BSC Mainnet (56), Live | `0xaA9B58FF401A68C546c6367549f37A8E91D45011` | `EXTCODEHASH`: `0xe12f569992d5fe0c2c122e12f661ee1af45c14df882f3c4f37258f42b4207039` |
| BEP-736 Native `ML-DSA-65` | BSC Hooke (56), Protocol | `0x0000000000000000000000000000000000000071` | Native BSC Hooke Precompile |
| BEP-736 Native `SLH-DSA-128s` | BSC Hooke (56), Protocol | `0x0000000000000000000000000000000000000072` | Native BSC Hooke Precompile |
| Burn Address (`DEAD`) | BSC Mainnet (56), Protocol | `0x000000000000000000000000000000000000dEaD` | Irreversible Burn Sink |
| `DualPQHookeVerifier` | Pre-deployment build *(a)* | Published upon mainnet broadcast *(a)* | Runtime SHA-256: `0x60a2a2f8a8bc9a7781daf71020dc3bd10ba9620e997fb6689df81790e43bea05` |
| `YulActorCriticBrain` | Pre-deployment build *(a)* | Published upon mainnet broadcast *(a)* | Runtime SHA-256: `0xb2b7938810b7cc4f258e534a27e7c8f7dc16f70f448dc6015548a3905d83bd03` |
| `NeuroQuantumFlapVaultV2` | Pre-deployment build *(a)* | Published upon mainnet broadcast *(a)* | Runtime SHA-256: `0x8dd14f2887cc67d692ff06d9d2396f3fb918c1a8516d2268c5fda4fb37690b20` |
| `SynapseUISchema` | Pre-deployment build *(a)* | Published upon mainnet broadcast *(a)* | `EXTCODEHASH` (0 immutables): `0x3bfc9194ebd67593a36086ce26803348a3e46a5d434bf21a1fca94823f1afc59` |

*(a) Pre-deployment build: deterministic compilation, Standard-JSON digests, and mainnet fork tests are complete; live BSC Mainnet addresses and immutable-patched on-chain `EXTCODEHASH` values are recorded upon broadcast.*

---

## 9. Scope, Limitations, and Out-of-Scope Risks

### 9.1 Protocol-Level Invariants

Under standard BSC EVM execution semantics and the assumptions of Sections 2 through 7, `NeuroQuantumFlapVaultV2` enforces five internal accounting and control properties. First, `floorReserveBNB` satisfies $B_{\text{free}} \ge 0.05\, B_{\text{total}}$ across all states, even under 100% simultaneous borrowing of borrowable circulating supply, with zero bad-debt deficit on default (Theorem 2 and Proposition 2.1). Second, the endogenous BNB-per-token reserve ratio $P_{\text{floor}} = (B_{\text{free}} + D) / S_{\text{circ}}$ never decreases across any transition and strictly increases on every tax sync, buyback burn, CGDA fill, borrow origination, and expiry default-burn, including under burn-transfer taxes via dynamic LTV tightening (Theorem 3). Third, neural weights remain inside $[-8192, 8192]$, Actor heads stay inside their Dual-PQ anchor trust region (`±256` weights, `±192` biases), input filtering bounds single-block shifts to `±512` Q12 on both evolve and cooldown paths, and hard bounds $\Pi_{\mathcal{C}}$ decouple neural states from credit solvency (Theorem 1). Fourth, under $N \ge 2$ competing solvers, CGDA single-block discretization rent is bounded by $B_{\text{lot}}(1 - e^{-\lambda_t})$ (Proposition 1), while permissionless keepers earn expected payout $\ge 1.15\, C_{\text{gas}}$ whenever $p_{\text{mkt}} \le p_{\text{cap}}$ and Chamber 4 is funded, with inflated-gas griefing strictly unprofitable (Theorem 4). Fifth, no ECDSA admin entrypoints exist, and deep weight upgrades require forging both `ML-DSA-65` and `SLH-DSA-SHA2-128s` over action-bound hash-chain digests while passing the 5-rule on-chain benchmark (Theorem 5.1 and Table 3).

### 9.2 Assumptions and Out-of-Scope Risks

Several economic and operational risks lie outside the protocol's formal invariants.

First, Theorem 3 governs only the vault's internal BNB backing ratio $P_{\text{floor}}$, not the secondary-market trading price $P_{\text{spot}}$. Buyers who acquire tokens on the Flap curve or PancakeSwap at a speculative premium $P_{\text{spot}} \gg P_{\text{floor}}$ remain fully exposed to secondary-market drawdowns toward the friction-adjusted cash-exit band $(1-\phi_{\text{orig}})\theta_{\text{eff}} P_{\text{floor}} / (1+\tau_{\text{buy}})$ (and lower during transient dislocations). Neither positive BNB returns nor positive fiat returns for secondary-market buyers are guaranteed.

Second, all reserves and floor metrics are denominated in native BNB. Any drop in the fiat exchange rate of BNB reduces the fiat value of $P_{\text{floor}}$ proportionally even while BNB-denominated $P_{\text{floor}}$ rises.

Third, while Corollary 7.2 specifies the friction-adjusted condition for cash arbitrage via `borrowBNB`, single-transaction arbitrage capacity is still limited by ask-side AMM liquidity below that threshold, trading taxes, and block inclusion dynamics; temporary spot trades below the cash-exit band can occur before arbitrage clears them.

Fourth, although $P_{\text{floor}}$ never decreases at zero trading volume, floor growth rate and Chamber 4 replenishment depend on ongoing trading volume $V_{\text{trade}}$ or credit origination flow $D_{\text{flow}}$. If prolonged zero volume drains `gasTankWei` to zero, permissionless callers may still invoke maintenance functions at their own gas cost, but profit-motivated automated execution pauses until new inflows refill the tank.

Fifth, Theorem 5.1 relies on isolated offline custody of $(\text{sk}_{\text{ML}}, \text{sk}_{\text{SLH}})$ (Assumption 5.1). Physical compromise of both offline keys would allow an attacker to submit valid `evolveDeepWeightsPQ` calls (though the attacker would remain constrained by the 5-rule benchmark, hard parameter bounds $\Pi_{\mathcal{C}}$, and the lack of any reserve-withdrawal function). Finally, live operation depends on the liveness and correctness of BSC L1 consensus, Flap Portal, PancakeSwap V2, and the bound token contract itself.

---

## 10. Open-Source Verification, Reproducibility, and Flap V6 Integration

### 10.1 Deterministic Compilation and Dual-Explorer Verification

All `SYNAPSE-PQ27` contracts compile deterministically under Solidity `v0.8.30+commit.73712a01` with `viaIR: false`, `optimizer: { enabled: true, runs: 200 }`, and `evmVersion: "cancun"` (`allBytecodesReproduced: true` in `artifacts/reproducibility-manifest.json`). Keeping `viaIR: false` avoids IR-pipeline verification discrepancies across explorers while preserving low-gas neural loops inside explicit inline Yul blocks.

- **All-production Standard-JSON input** (`artifacts/verify/all-production.standard-json.json`, `137,056 B`, 9 source files): SHA-256 `0x932c0d58128d573ee5c371f9b0a0f4b541873b23aa44daea9e5618a9c5e15259`
- **Reproducibility manifest** (`artifacts/reproducibility-manifest.json`): deterministic SHA-256 `0xb4b4eda128d3929fb98b0285eafbc8fe615a4d18104dc3fd5f8ed9fb9d72a91c`

**Table 8: Production Source File Integrity Digests (`artifacts/reproducibility-manifest.json`)**

| Production Source File | Size (`B` / Lines) | SHA-256 Digest |
| :--- | ---: | :--- |
| `NeuroQuantumFlapVaultV2.sol` | `61,346 B` / `1,466 L` | `0xcec5a58223ad6207805f5c475eb3599c1b4b55526351c47ae680dd7de6616052` |
| `YulActorCriticBrain.sol` | `42,649 B` / `911 L` | `0x907777e642a1f45c44f3d6f2d725d548b0f0a61701a0b7d2388dba2d966d8a0a` |
| `DualPQHookeVerifier.sol` | `10,964 B` / `250 L` | `0x75e1595950c4bc314f40b895aecc84e174764dea1f54005e31654ae56968d502` |
| `lib/BscPqcAndCas20Lib.sol` | `6,657 B` / `161 L` | `0x5fca8f97aef784f58aabd1b8e7c26740027816bba9a26493cd475651f205e028` |
| `lib/SynapseMathLib.sol` | `3,761 B` / `78 L` | `0x11529b2b5527efb7349236a9fe4a70370b0171ca837ccae705c14c3bb6926e34` |
| `lib/SynapseSchemaLib.sol` | `2,442 B` / `46 L` | `0x21bda6c1cf80839b8efa64eb4ddbf5d092e6a1f9ba8dbd9280e4c53d1e2e5029` |
| `flap/IPortal.sol` | `2,669 B` / `114 L` | `0xf07bc57f716f34d773b5a946c44a5481d0b50e9dad650eb9b022dafdb0e748b8` |
| `flap/FlapVaultBase.sol` | `1,637 B` / `48 L` | `0xbbda7363e0ce2daf48137d6875c9c1b4d80506f4b7a0c1c9c2448d80058fcc3d` |
| `flap/IVaultSchemasV1.sol` | `789 B` / `45 L` | `0x7700b5e9d012b246a3451cf3407d3c30063b08896865800aec12558a58f9c066` |

Auditors can reproduce compilation, fork testing, property-based arithmetic checks, and dual-explorer verification with:

```bash
npm run train       # Train and verify 5-rule / 4-regime packed INT16 initial weights
npm run compile     # Deterministic solc 0.8.30 (viaIR: false) build + Standard-JSON output
npm run test:fork   # Run BSC Mainnet fork benchmark and adversarial regression suite
npm run verify      # Submit Standard-JSON to BscScan V2 and exact-match metadata to Sourcify v2
```

For post-deployment on-chain verification, submit Standard-JSON input plus constructor arguments to BscScan V2 (`https://api.etherscan.io/v2/api?chainid=56&module=contract&action=verifysourcecode`) and exact source/metadata to Sourcify v2 (`https://sourcify.dev/server/v2/verify/56/<contractAddress>`), then verify that `mlVerifierCodehash` and `slhVerifierCodehash` match `eth_getCodeHash` of the two mainnet fallback verifiers, `brain.vaultBound() == true`, `vault.tokenBound() == true`, `vault.solvencyInvariantCheck().ok == true`, and `brain.evaluateCurrentBenchmarks()` satisfies all five rules.

### 10.2 Flap Tax V6 (`VaultBaseV3`) and BEP-702 `CAS20` Integration

`NeuroQuantumFlapVaultV2` conforms to `VaultBaseV3` (`contracts/flap/FlapVaultBase.sol`), exposing `_getPortal()`, `_getGuardian()`, `vaultSpecVersion() == "v3"`, `vaultQuoteToken() == address(0)`, and `description()`, while delegating `vaultUISchema()` via raw `STATICCALL` to immutable `SynapseUISchema` so the main vault stays below EIP-170's `24,576`-byte limit (`24,498 B`). Pre-seeding `_receiveNonce = 1` in the constructor keeps `receive()` (`L476`) at `27,404 gas` with zero external calls, satisfying Flap Rule 005. On swaps, the vault routes inner curve trades via `IPortal.swapExactInput` and latches graduated outer PancakeSwap V2 execution upon `TokenStatus.DEX` and canonical pair confirmation, using `BscPqcAndCas20Lib` throughout for zero-bytecode BEP-702 `CAS20` token compatibility.

---

## 11. References

1. **National Institute of Standards and Technology (NIST).** *Module-Lattice-Based Digital Signature Standard (ML-DSA).* FIPS PUB 204, August 2024.
2. **National Institute of Standards and Technology (NIST).** *Stateless Hash-Based Digital Signature Standard (SLH-DSA).* FIPS PUB 205, August 2024.
3. **P. W. Shor.** *Polynomial-Time Algorithms for Prime Factorization and Discrete Logarithms on a Quantum Computer.* SIAM Journal on Computing, 26(5):1484–1509, 1997.
4. **M. Zhandry.** *A Note on the Quantum Collision and Set Equality Problems.* Quantum Information & Computation, 15(7&8):557–567, 2015.
5. **P. Daian, S. Goldfeder, T. Kell, Y. Li, X. Zhao, I. Bentov, L. Breidenbach, and A. Juels.** *Flash Boys 2.0: Frontrunning in Decentralized Exchanges, Miner Extractable Value, and Consensus Instability.* IEEE S&P, pp. 910–927, 2020.
6. **J. Milionis, C. C. Moallemi, T. Roughgarden, and A. L. Zhang.** *Automated Market Making and Loss-Versus-Rebalancing.* arXiv:2208.06046, 2022.
7. **F. Frankie, D. Robinson, and A. White.** *Gradual Dutch Auctions.* Paradigm Research, April 2022.
8. **T. Roughgarden.** *Transaction Fee Mechanism Design.* ACM EC '21, p. 792, 2021.
9. **R. S. Sutton and A. G. Barto.** *Reinforcement Learning: An Introduction* (2nd ed.). MIT Press, 2018.
10. **BNB Chain Evolution Proposals.** *BEP-736: Native Post-Quantum Signature Verification Precompiles (`0x0000000000000000000000000000000000000071` ML-DSA-65 & `0x0000000000000000000000000000000000000072` SLH-DSA-SHA2-128s, Hooke Upgrade)* and *BEP-702: Native Precompiled `CAS20` Asset Standard*.
11. **Ethereum Improvement Proposals.** *EIP-170: Contract Code Size Limit (`24,576` bytes)* and *EIP-2929: Gas Cost Increases for State Access Opcodes*.
