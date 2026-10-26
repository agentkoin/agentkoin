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
- **Route factory (v0.1.1):** its owner (Ownable2Step) controls only the keeper allowlist, and only through the 48h timelock (`proposeKeeper` → `executeKeeper`; `cancelKeeper`). `sweepDelay`, `sweepTo` and `keeperTimelock` are fixed at construction, and routes are immutable CREATE2 contracts that copy `sweepTo` at creation. A malicious owner can queue a malicious keeper, visible on-chain for 48h (`KeeperChangeProposed`) before it takes effect.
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

### Route keeper (A-1b, A-1e): TRUSTED ROLE since v0.1.1
- Only allowlisted keepers (`EscrowDepositRouteFactory.isKeeper`) can call `attestDeposit` and `route.startSweep`. The list is set at deploy (local: the deployer, Anvil #0, which is also `agent/scripts/keeper.mjs`'s default key) and changes only through the 48h keeper timelock, with events (`KeeperSet`, `KeeperChangeProposed`, `KeeperChangeCancelled`).
- **What the contract enforces:** keeper-only; each `(txHash, logIndex)` credited at most once (`AlreadyAttested`); credit <= route balance; the credit goes to the attested `from` (job with client = `from`, or a refund to `from`); attested credits during a pending sweep are deducted from its snapshot.
- **What only the keeper checks (trust assumption):** that the cited log exists, was emitted by the token, is a `Transfer` with `to = route` and the attested `from` and `value`, that the tx succeeded, and that it was not the atomic `settle` transfer (no `DepositSettled` from that route in the same tx). The EVM exposes neither logs nor tx hashes, so none of this can be checked on-chain without receipt proofs.
- **What a malicious or compromised keeper can do:** credit any route balance to any address it names (fabricated `txHash`/`logIndex`/`from`/`value`), i.e. steal everything currently sitting uncredited in routes (front-run deposits awaiting attestation, unattributable funds, funds in a pending sweep), and start sweeps early. It cannot touch escrowed job funds, funds credited atomically (they never rest in the route), the `sweepTo` destination, or the sweep delay. Exposure = total uncredited route balances.
- **What a lazy or offline keeper causes:** front-run deposits open no job and are not refunded until a keeper attests them; no sweep can start. If a keeper starts a sweep without attesting first and then stays offline for the whole 30-day delay, attributable deposits in that snapshot are swept to `sweepTo` (recoverable only off-chain from the treasury). Deposits that arrive after a snapshot are never swept by it.
- The x402 facilitator path (atomic `settle`) needs no keeper and no trust beyond the token.
- Mitigations not built: several independent keepers with a k-of-n attestation, receipt/log proofs, or per-payment commitment routes (no keeper at all; evaluated in `docs/A-1e-commitment-routes.md`).

### Slasher timelock
- Only addresses in the registry's slasher set (escrow and adapter) can call `slash`, `reimburse`, `lockExposure` and `releaseExposure`.
- Adding or removing a slasher takes `slasherTimelock` (48h, set in the constructor and immutable).
- The initial slashers are set at deploy, with no timelock.

## Known risks and limitations

- **Same-nonce double-sign (A-1e): FIXED in v0.1.1-local.** EIP-3009 only records that `(from, nonce)` was used, not which struct, so in v0.1 a payer could sign A (`to = route`) and B (`to = elsewhere`, 1 unit) with one nonce, execute B and present A to `route.refund` or the front-run `settle` to take other people's funds. Both paths are removed: `settle` credits only the authorization it executes itself (a used nonce reverts in the token), and everything else needs a keeper attestation of a specific Transfer log. Regression tests `test_Regression_SameNonceDoubleSign_*`; invariant `invariant_A1e_AttacksFail`. The fix moves the residual risk into the keeper trust assumption above.
- **Sweep vs. an unattested deposit (A-1c/A-1e, residual).** Only a keeper can start a sweep, and its policy is to attest every attributable Transfer first, so a snapshot holds only unattributable funds (mints, transfers the keeper declines). Attested credits during the delay are deducted from the snapshot, so deposits made after a snapshot can never be swept by it (invariant `invariant_A1c_AttributableFundsNeverSwept`). Residual: if the keeper misses a deposit that is in a snapshot and does not attest it during the whole 30-day delay, it is swept. There is no on-chain refund path any more; unattributable funds end in `sweepTo`.
- **Sweep destination (A-1d).** Fixed per route at creation (`route.sweepTo()`); the escrow owner's `setTreasury` cannot redirect sweeps. A wrong `sweepTo` at factory deploy cannot be fixed; a new factory gives new route addresses.
- **Kernel expiry race (E-1a, E-1c).** ERC-8183 `claimRefund` after `expiredAt` cannot be hooked.
  - The adapter refuses kernel jobs whose expiry does not cover eval + challenge + arbitrationTimeout + margin (781200 s by default), checked at both `assign` and `acceptAssignment` (which also requires the kernel job to be Funded/Submitted, E-1d).
  - E-1c: a submission first observed with less than that left is refused: no eval window, `ExpiryRisk`, exposure released, no slash; the kernel's own refund path applies. There is no flag-only path any more.
  - Residual: the bound covers the full chain only if each step uses its full window. Within it, a kernel refund cannot pre-empt the adapter. If a kernel ends a job by other means (its own `reject`), the adapter's later call ends in `KernelCallFailed` after bonds and slashes were settled on the verdict and ruling.
- **Proposed assignments on ended kernel jobs (E-1d).** Anyone can close them (`closeKernelEnded`), which frees the assignment slot; nothing was locked.
- **Lossy Partial mapping (adapter).** Below `completeThresholdBps` the provider gets nothing from the kernel, and at or above it everything.
- **Keeper indexing limits.** Since v0.1.1 the keeper reads token `Transfer` logs (not calldata), so nested payments (multicalls, smart wallets) are seen. It only handles offers it is configured with, does not handle reorgs (an attestation of a log that is later reorged out would credit funds that may not be there; the balance check limits this to what the route holds), and relies on the RPC it reads.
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
    - route jobs match settles + attestations;
    - A-1c/A-1e: route balance >= all uncredited attributable deposits (handler: `attestPending` by an honest keeper; `startSweep` either attests first or lags; `sweep` modelled as a keeper that attests only deposits that were in the snapshot, so later deposits rely on the contract alone);
    - A-1e: no credited amount exceeds the actual Transfer: per synthetic `(txHash, logIndex)` credited <= value, per route credited (atomic + attested) <= attributable Transfers in, and the route's `attestedTotal` agrees;
    - A-1e: attack actions (same-nonce double-sign via `settle`, settling an already-used authorization, duplicate attestation of a credited id, non-keeper `attestDeposit` / `startSweep`) never succeed;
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
  - removing the A-1c snapshot deduction (`_attributedOut`) makes `invariant_A1c_AttributableFundsNeverSwept` fail (`attributable funds swept: 0 < 3000000`, rerun on the v0.1.1 handler);
  - removing the A-1e `AlreadyAttested` check makes `invariant_A1e_CreditNeverExceedsTransfer` (`transfer id credited above its value: 1 != 0`) and `invariant_A1e_AttacksFail` (`duplicate attestation succeeded: 1 != 0`) fail;
  - disabling the E-1c refusal makes `invariant_E1c_NoEvalWindowBelowRequiredExpiry` fail.
- **Not covered:**
  - formal verification;
  - fuzzing against real USDC, real arbitrators or real ERC-8183 kernels;
  - multi-token setups;
  - griefing and gas-limit analysis beyond `docs/GAS.md`;
  - MEV and ordering attacks on public mempools;
  - the off-chain agent code (MCP/x402 server), beyond its unit tests and the demo.
