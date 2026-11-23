# AgentKoin mainnet readiness: gap audit

- **Date:** Sun Nov 22, 2026. Branch `mainnet-prep` (local only).
- **Scope:** the 7-item list from `/workspace/ops/founder-actions/AGENTCOIN_MAINNET_PROPOSAL.md` (section 7) and Doodle's Nov 22 brief. **PREP ONLY:** no deploy (any network), no transactions, no spending, no re-signs without Carter's explicit "deploy".
- **Pace:** one item per session. Item 4 was done this session; the rest are open.

## Proposed mainnet set (proposal §1.2)

EvaluatorRegistry, JobEscrow, EscrowDepositRouteFactory (+RecoveryVault it creates), one notary EscrowDepositRoute, one arbitrator adapter (UMA preferred). Not in the set: ERC8183EvaluatorAdapter, CrossCurrencySettler, AGC*, AuthCaptureArbiter v0.1/V03, all mocks.

## Current state per core contract

| Contract | Pause / circuit breaker | Per-job cap | Global cap | Admin model (testnet holder) | Fee hooks |
|---|---|---|---|---|---|
| JobEscrow | **None** | **None** (only `amount != 0`); indirectly bounded by evaluator exposure (stake × multiplier) | **None** | `Ownable2Step`; owner can `setConfig` (new configVersion, jobs pin their version), `setTreasury`, `setArbitrator`. Testnet owner = deployer hot key `0x78e2…488e` | **Yes**: `feeBps` (protocol fee on provider payout → `treasury`; Defaults 100 = 1%; v0.6 deploy used 0) and `evaluatorFeeBps` (Defaults 50 = 0.5% → evaluator); failed-challenge bond remainder → treasury. `feeBps + evaluatorFeeBps <= 10000` enforced. |
| EvaluatorRegistry | **None** | n/a | Per-evaluator only: open exposure ≤ stake × `exposureMultiplier` (default 5) | `Ownable2Step`; `setConfig`; slashers added via timelocked `proposeSlasher`/`executeSlasher`. Testnet owner = `0x78e2…488e` | Slash remainder → `config.treasury` (no protocol fee) |
| EscrowDepositRouteFactory | **None** (keepers can freeze individual deposits; owner resolution is timelocked) | Route `amount` is fixed per offer (exact price), no max | **None** | `Ownable2Step`; keepers k-of-n with timelocked keeper/threshold changes; **k ≥ 2 enforced on production chains** (`ThresholdBelowTwoOnProductionChain`). Testnet: deployer is owner and sole keeper (k=1) | None |
| EscrowDepositRoute | None | Fixed `amount` per route | n/a | No owner (factory-only calls) | None |
| RecoveryVault | None | n/a | n/a | No owner; `treasury` immutable (testnet = `0x78e2…488e`) | Unclaimed funds → treasury after horizon |
| UMAArbitratorAdapter | None | n/a | n/a | **Immutable `owner`** (no transfer, no 2-step); never deployed | `tokenFee` per ruling (owner-withdrawable) |
| KlerosArbitratorAdapter (alt.) | None | n/a | n/a | Immutable `owner`; never deployed | `tokenFee` |

Security-scan hardening (item 4) is already applied to UMA/Kleros adapters and the route factory on this branch.

## The 7 items

| # | Item | State | What is left |
|---|---|---|---|
| 1 | Pause / circuit breaker | **Done for JobEscrow (Nov 23).** OZ `Pausable`; `pauser` (constructor param, intended Safe) or owner can pause/unpause; owner `setPauser`. Pause blocks `_create` and `_fund` only (createJob*, createAndFund*, createAndFundFor, fund); cancel, claimRefund, submit, verdict, challenge, rule, resolveStaleDispute, finalize and `postProviderBond` keep working. Routes call `createAndFundFor`, so x402 atomic settles revert (payer not charged) and attested deposits fall to the route's existing try/catch refund path. Tests: `test/PauseCaps.t.sol`. | Registry/Factory have no pause of their own (not needed: every USDC entry into a job goes through JobEscrow). Original plan text follows. | Add OZ `Pausable` (pauser role separate from owner, e.g. a guardian key that can only pause; unpause by Safe) to JobEscrow (block new `open/fund` and deposits; never block refunds, claims, finalize-after-deadline) and EscrowDepositRouteFactory (`settle`/`deploy`). Decide whether Registry `stake` needs pausing (probably not). Tests: paused blocks entry, exits still work. |
| 2 | Per-job + global caps | **Done for JobEscrow (Nov 23).** Constructor `maxPerJob_`, `maxTotalLocked_` (mainnet values `Defaults.MAINNET_MAX_PER_JOB` = 50e6, `MAINNET_MAX_TOTAL_LOCKED` = 500e6); owner lower-only setters with events; enforced in `_fund`; `totalLocked` += amount on fund, -= amount on refund (`_refundAll`) and settlement (`_closeOut`), saturating so a release can never revert. Instant jobs stay counted until finalize (conservative). Testnet/local scripts and existing tests pass `type(uint256).max` (unchanged behaviour). | Factory-level offer cap not added (redundant: fund reverts). Original plan text follows. | JobEscrow: `maxJobAmount` and `maxTotalOpen` (sum of open job amounts, decremented on settle/refund) in config or separate owner setter; proposal targets 1 USDC/job, 100 USDC total. Factory: reject offers with `amount > maxJobAmount`. Tests incl. invariant that open total ≤ cap. |
| 3 | Multisig ownership (Safe) | **Not started.** All roles are one hot key (`0x78e2…488e`); UMA/Kleros owner is immutable. | Write plan: 2-of-3 Base Safe (signers for Carter to choose; proposal says Carter's own keys), owner of JobEscrow/Registry/Factory via `transferOwnership` → Safe `acceptOwnership` (Ownable2Step); treasury = Safe; ≥2 independent keepers; UMA adapter owner = Safe at construction (immutable). Separate relayer hot key with small float only. |
| 4 | Automated security scan | **Done this session** (Slither 0.11.6; Aderyn unavailable). See `SECURITY_SCAN.md`. | Re-run after items 1–2 add code. Paid scan / audit still recommended by the proposal (needs Carter's budget approval). |
| 5 | Full tests + Sepolia dress rehearsal | **Script + fork rehearsal done (Nov 23).** `script/DeployMainnet.s.sol`; anvil fork of Base mainnet: deploy, cap edge, pause/unpause, refund while paused, ownership on Safe stand-ins all verified (RUNBOOK.md). **Sepolia rehearsal waits for the real Safe addresses (needs Carter).** Earlier state: **Partly.** `forge test` 336/0/2 skipped on this branch. No mainnet deploy script exists: `DeployTestnet.s.sol` refuses any chain except 84532/31337. | Write `DeployMainnet.s.sol` (8453 + 84532 rehearsal mode; real USDC `0x8335…2913`; UMA adapter instead of MockArbitrator; caps/pause set; ownership handed to Safe; k≥2). Run on local anvil fork of Base mainnet first (no tx). The Base Sepolia rehearsal **is an on-chain deploy and needs Carter's explicit go**. Also re-run Node service suite (Node 22 + `/workspace/nm-0531`). |
| 6 | Fee mechanism design | **Mechanism exists** in JobEscrow (`feeBps` → treasury, `evaluatorFeeBps` → evaluator), currently 0 on v0.6. | Decision doc for Carter: fee % (e.g. 0 / 1% / flat minimum), where treasury points (Safe), whether a minimum fee is needed given ~$0.01 gas per notary call (proposal §2.3 says price ≥ $0.05). Likely no contract change needed beyond config. |
| 7 | Runbook + cost + rollback | **Done (Nov 23): `docs/mainnet/RUNBOOK.md`**, fork cost ≈ 0.000075 ETH ≈ $0.13. Earlier state: **Cost estimate exists** in the proposal (§2, ~$0.21 deploy at Nov 13 gas, $27–$42 total budget). No runbook. | Step-by-step runbook (key handling, Safe creation, deploy order, verification on Sourcify/Basescan, ownership transfer, keeper set, evaluator stake, smoke test with 1 USDC), refresh cost at deploy time, rollback = pause + caps to 0 + point server back to testnet (contracts are non-upgradeable; no proxy). |

## Suggested order for later sessions

1 pause → 2 caps (same files; re-run Slither) → 3 Safe plan doc → 6 fee decision doc → 5 mainnet script + local fork rehearsal → 7 runbook. Then a single go/no-go summary to Doodle for Carter's approval queue.

## Status after Nov 23 (second session)
Done: 1 pause, 2 caps, 4 scan, 5 script + fork rehearsal, 7 runbook. Open, all Carter's: 3 Safe signers/addresses; 6 fee % (script defaults 1% protocol + 0.5% evaluator, override FEE_BPS/EVALUATOR_FEE_BPS); Sepolia rehearsal with real Safes; MIN_STAKE (default 100 USDC); UMA bond is 500 USDC on Base (challenges are expensive to resolve); paid scan/audit per proposal; the mainnet "deploy" itself.

## Carter's decisions (Nov 23, 8:43 AM ET) applied
Item 6 decided: escrow fees 0% (FEE_BPS 0, EVALUATOR_FEE_BPS 0); evaluator minimum stake 10 USDC; UMA disputes off at launch (escrow.arbitrator = 0, adapter deployed but not enabled; no contract change); Exchange fees to the fee Safe (`deploy/mainnet.env.example`). New open item: the service has no `base` mainnet network entry (config refuses mainnets). Remaining Carter items: Safe signers/addresses (3), Sepolia rehearsal with real Safes, audit/paid scan, the deploy.

## Service mainnet entry (Nov 23)
Branch `mainnet-service` @ `9eb5a4b` adds `AGENTCOIN_NETWORK=base` with a fee-recipient start guard; agent suite identical to baseline on local/testnet. Follow-up `41efae4` (Nov 23): copy pass via `netCopy`/`netHide` in `lib/network.mjs` (identity on testnet; 19 public outputs byte-identical on base-sepolia), generated x402 well-known on base, router filter / Dexter v1 name / Exchange EIP-712 chainId from network config, faucets hidden on base. Both branches merged to master.

Still open before a public mainnet service:
- Signed artifacts for base (`artifacts/base/agent-card.json` etc.) do not exist; they need a mainnet signing run (re-signs are on hold).
- Static docs (`QUICKSTART-AGENTS.md`, `EVALUATORS.md`) still carry Sepolia RPC/explorer URLs and testnet steps after the phrase pass, and the privacy page still describes the testnet; they need mainnet versions (privacy wording: legal review).
- `npx @agentkoin/judge-kit@testnet` is referenced in copy; publish a mainnet tag of judge-kit and switch the reference.
- Dexter v1 `"base"` name unconfirmed (see RUNBOOK step 5).
- Copy rewriting is limited to service-authored routes (text pages, 402s, discovery JSON, MCP catalog); data endpoints keep their stored strings.
