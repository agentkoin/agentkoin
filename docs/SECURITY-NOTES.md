# Security notes (v0 local prototype)

**Status: unaudited.** Nothing here has had an external review or a formal audit. The contracts have only run on a local Anvil
chain (chainId 31337). This file lists who is trusted with what, the known risks, and what testing covers and what it does not.
Design decisions and OPEN QUESTIONs are in `docs/ASSUMPTIONS.md`. Gas figures are in `docs/GAS.md`.

## Trust assumptions

### Owner / admin (one EOA in the local deploy)
`JobEscrow`, `EvaluatorRegistry` and `ERC8183EvaluatorAdapter` use OpenZeppelin `Ownable2Step`. The owner can:
- **Escrow:**
  - `setConfig`: creates a new config version. Existing jobs keep the version pinned at creation. The slash base is pinned at fund (E-22).
  - `setTreasury`: protocol fees and the slash treasury share go to whatever address is current when they are paid. Route sweeps do not: each route sweeps to its immutable `sweepTo`, fixed at creation (A-1d).
  - `setArbitrator`: affects future challenges only, because each dispute snapshots its arbitrator (E-16).
- **Registry:**
  - `setConfig`: minStake, unbondingPeriod, exposureMultiplier, harmed share and treasury.
    - A higher `minStake` can deactivate evaluators for new jobs.
    - Jobs already funded keep their pinned slash base.
  - Slasher changes go through `proposeSlasher` → `executeSlasher` after the immutable timelock (default 48h, R-5).
    - Within that window evaluators can see the change coming.
    - Unbonding takes 7 days, so an evaluator cannot fully exit before a malicious slasher becomes active. They can only stop taking new jobs.
- **Adapter:** `setConfig` (versioned and pinned per job), `setTreasury` (its share of failed challenge bonds) and `setArbitrator` (snapshotted per dispute).
- **Route factory:** has no owner. `sweepDelay` and `sweepTo` are fixed at construction, and routes are immutable CREATE2 contracts that copy `sweepTo` at creation.
- **Contracts are not upgradeable.** The owner cannot move escrowed job funds directly, but it controls where every fee and slash share ends up (not route sweeps, A-1d).
- **Key management is out of scope.** In production this should be a multisig behind a timelock.

### Arbitrator
- It is fully trusted for each dispute's outcome: `rule(jobId, payoutBps)` from the snapshotted arbitrator is final. Any ruling from 0 to 10000 bps is accepted.
- Under E-17a it is paid the held cost only when it rules.
- If it never rules, anyone can call `resolveStaleDispute` after `arbitrationTimeout` (escrow 30d, adapter 7d). That path:
  - executes the original verdict;
  - refunds the bond and the held fee to the challenger.
  - A ruling that arrives after that reverts.
- `MockArbitrator` is a test stub: the owner rules by hand and sets a flat fee.
- Arbitrators that need payment with the request (for example Kleros) do not fit this flow. E-17c: a pay-on-request wrapper is documented as future work and not built.

### Evaluators
- Evaluators are trusted to judge, within economic bounds:
  - Stake must be at least `minStake`.
  - Open exposure must be at most `stake × exposureMultiplier`.
  - A missed verdict is slashed 10% of the pinned slash base; an overturned verdict 25%, plus the arbitration fee reimbursement. Both are capped at remaining stake.
- **The slash is smaller than the job value at the exposure cap.** With defaults, an evaluator staking 100 can hold 500 of open jobs but loses at most 100. A colluding evaluator–provider pair can therefore profit on large jobs if nobody challenges.
- Challenges plus the arbitrator are the backstop.
- On the adapter path the evaluator must opt in (`acceptAssignment`). Before accepting, it should vet the kernel contract: the adapter calls whatever kernel the client named.

### External ERC-8183 kernel (adapter path)
- The kernel is untrusted code chosen by the client.
- Mitigations:
  - evaluator opt-in;
  - `nonReentrant` on every state-changing adapter function;
  - state is written before the kernel call;
  - `try/catch` around `complete`/`reject` (`KernelCallFailed`);
  - the evaluator fee is measured as the adapter's balance delta.
- A malicious kernel can still refuse to pay, lie in `getJob`, or end the job early. The evaluator's risk is limited to its exposure lock, which `closeKernelEnded`, `KernelCallFailed` and `finalize` release.
- Hooked kernels are not supported.

### Keeper (A-1b)
- `agent/scripts/keeper.mjs` is permissionless and needs no trust.
  - `settle`, `refund`, `startSweep` and `sweep` are callable by anyone.
  - A-1c refund first: within one pass it settles (or refunds, when settle is impossible or `--refund` is set) every front-run authorization it sees before any sweep step.
  - `settle` re-verifies the payer's EIP-712 signature on-chain.
- Its key only pays gas. The local default is the public Anvil deployer key; set `AGENTCOIN_KEEPER_KEY` to change it.
- Liveness matters: an unsettled direct-to-token payment opens no job until someone calls `settle` (see the sweep risk below).

### Slasher timelock
- Only addresses in the registry's slasher set (escrow and adapter) can call `slash`, `reimburse`, `lockExposure` and `releaseExposure`.
- Adding or removing a slasher takes `slasherTimelock` (48h, set in the constructor and immutable).
- The initial slashers are set at deploy, with no timelock.

## Known risks and limitations

- **Same-nonce double-sign on the route front-run paths (A-1e, OPEN, found this round, not fixed).** EIP-3009 only records that `(from, nonce)` was used, not which struct. An attacker signs authorization A (`to = route`, full amount) and B (`to = elsewhere`, 1 unit) with the same nonce, executes B, then presents A to `route.refund` (or to front-run `factory.settle`, then cancels the unaccepted job for a refund). Both pass the signature and `authorizationState` checks, so the attacker takes funds that belong to others in the route (strays, or another payer's unsettled deposit). This predates this round: it already existed in the A-1 front-run `settle` path. Tests: `test_KnownIssue_SameNonceDoubleSign_*` in `test/Decisions3.t.sol`. Exposure is bounded by what sits unsettled in a route; the facilitator path (`settle` pulling the authorization itself) is not affected. Mitigation options are in ASSUMPTIONS A-1e.
- **Sweep vs. an unpresented front-run payment (A-1c, residual).** Refund first: any attributable payment that is presented (`settle` or `refund`) is returned to the payer or opens their job, and attributable outflows during a pending sweep are deducted from its snapshot, so deposits made after a snapshot can never be swept by it (invariant `invariant_A1c_AttributableFundsNeverSwept`). Residual: a payment that is in the snapshot and is never presented during the whole 30-day delay is still swept, because the route cannot tell it apart from a stray without the signed struct. The keeper presents such payments before any sweep.
- **Sweep destination (A-1d).** Fixed per route at creation (`route.sweepTo()`); the escrow owner's `setTreasury` cannot redirect sweeps. A wrong `sweepTo` at factory deploy cannot be fixed; a new factory gives new route addresses.
- **Kernel expiry race (E-1a, E-1c).** ERC-8183 `claimRefund` after `expiredAt` cannot be hooked.
  - The adapter refuses kernel jobs whose expiry does not cover eval + challenge + arbitrationTimeout + margin (781200 s by default), checked at both `assign` and `acceptAssignment` (which also requires the kernel job to be Funded/Submitted, E-1d).
  - E-1c: a submission first observed with less than that left is refused: no eval window, `ExpiryRisk`, exposure released, no slash; the kernel's own refund path applies. There is no flag-only path any more.
  - Residual: the bound covers the full chain only if each step uses its full window. Within it, a kernel refund cannot pre-empt the adapter. If a kernel ends a job by other means (its own `reject`), the adapter's later call ends in `KernelCallFailed` after bonds and slashes were settled on the verdict and ruling.
- **Proposed assignments on ended kernel jobs (E-1d).** Anyone can close them (`closeKernelEnded`), which frees the assignment slot; nothing was locked.
- **Lossy Partial mapping (adapter).** Below `completeThresholdBps` the provider gets nothing from the kernel, and at or above it everything.
- **Keeper decode limits.** The keeper sees only authorizations whose top-level transaction is a direct `transferWithAuthorization` call on the token. Nested calls (multicalls, smart wallets, other contracts) are missed and need trace-based indexing or a facilitator hook. It also only handles offers it is configured with.
- **Reputation is computed off-chain** from events by rescanning on every call (A-8), and is not itself attested on-chain beyond the manifest snapshot.
- **The arbitration fee is fixed at challenge time.** A later fee change does not affect open disputes. Fees are assumed to be in the job token.
- **Mocks.** MockUSDC (EIP-3009, public `mint`), MockArbitrator, MockIdentityRegistry and MockERC8183Kernel are test fixtures. Real USDC differs: it has a blocklist and pause, `transferWithAuthorization` and fees behave differently, and it is an upgradeable proxy. None of this has been tested against real tokens or real kernels.
- **Exposure cap vs. slash size.** Covered above under Evaluators.
- **No ERC-2771 or ERC-2612**, no hooks, no upgradeability.

## Testing coverage

- Foundry unit and integration tests (`test/*.t.sol`) cover the lifecycles, slashes, the fee flow, routes and the adapter.
- **Invariant tests** (`test/invariant/`, `[invariant] runs = 256, depth = 200, fail_on_revert = true`):
  - `EscrowInvariant` (JobEscrow + EvaluatorRegistry + DepositRouteFactory/routes):
    - the escrow token balance equals the sum of held obligations (budgets, provider bonds, challenge bonds, held arbitration fees);
    - no job is paid out twice;
    - registry stake, exposure and openJobs accounting per evaluator;
    - route balances equal inflow minus outflow;
    - route jobs match settles;
    - A-1c: route balance >= all unsettled attributable deposits (handler: `refundPending`; `sweep` modelled as a refund-first keeper that refunds only deposits that were in the snapshot, so later deposits rely on the contract alone);
    - A-1d: every route's `sweepTo` stays the creation-time address while a handler action rotates the escrow treasury.
  - `AdapterInvariant` (adapter + registry + mock kernel):
    - the adapter balance equals held dispute funds;
    - the kernel balance equals open budgets;
    - no kernel job is executed twice, with at most one live assignment per kernel job;
    - stake and exposure accounting;
    - no assignment is accepted below the minimum expiry;
    - no stranded exposure (for every Active or Proposed job whose kernel job has ended unseen, `closeKernelEnded` succeeds, releases any exposure and clears the slot; E-1d);
    - E-1c: every started eval window has `expiredAt >= submittedAt + requiredExpiryDuration(version)`; `ExpiryRisk` is emitted iff the job is `ExpiryRefused`;
    - no slash on `ExpiryRefused` or `KernelEnded` jobs.
  - Handlers ghost-count successful calls and print coverage with `-vv`. Rare paths (giveRuling, resolveStaleDispute, sweep, closeKernelEnded) are reached at low counts; see the last run's log.
- **Bug found by the invariants (real, fixed):**
  - `invariant_NoStrandedExposure` found that an evaluator's exposure was locked forever when an accepted kernel job left Funded/Submitted (for example the client called kernel `claimRefund` after expiry) before the adapter observed a submission.
  - Shrunk counterexample: `assign → acceptAssignment → warp past expiry → kernel claimRefund`.
  - Fix: `closeKernelEnded(id)` (commit 020c947), plus regression tests in `test/Adapter.t.sol`.
- **Handler bug (not a protocol bug):** an arithmetic overflow in the handler's assignment picker, caught by `fail_on_revert`.
- **Mutation sanity checks** (each reverted afterwards):
  - removing the stale-dispute fee refund from `JobEscrow` makes `invariant_EscrowBalanceEqualsObligations` fail;
  - removing the A-1c snapshot deduction (`_attributedOut`) makes `invariant_A1c_AttributableFundsNeverSwept` fail (`attributable funds swept: 0 < 2000000`);
  - disabling the E-1c refusal makes `invariant_E1c_NoEvalWindowBelowRequiredExpiry` fail.
- **Not covered:**
  - formal verification;
  - fuzzing against real USDC, real arbitrators or real ERC-8183 kernels;
  - multi-token setups;
  - griefing and gas-limit analysis beyond `docs/GAS.md`;
  - MEV and ordering attacks on public mempools;
  - the off-chain agent code (MCP/x402 server), beyond its unit tests and the demo.
