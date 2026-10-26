# Design assumptions (v0 prototype)

Sources: `specs/SPEC-v0.md` (authoritative), the research Page, ERC-8183 (Agentic Commerce, draft) and
ERC-8004 (Trustless Agents, draft), read 2026-10-26.

Every numeric parameter is configurable at runtime by the contract owner (`setConfig`); defaults live
in `script/Defaults.sol`. `JobEscrow` configs are **versioned**: a job pins the config version current at
creation, so later changes never alter an open job.

Entries marked **OPEN QUESTION** are choices the spec does not settle; they need a decision from Research.

## Parameters (v0 defaults, all settable)

| Param | Contract | Default | Source |
|---|---|---|---|
| minStake | Registry | 100 USDC | spec |
| unbondingPeriod | Registry | 7 days | spec |
| exposureMultiplier | Registry | 5 | spec |
| slashHarmedShareBps | Registry | 5000 (50% harmed / 50% treasury) | spec |
| instantThreshold | Escrow | 1 USDC | spec |
| evalWindow | Escrow | 24h | spec |
| challengeWindow | Escrow | 48h | spec |
| challengeBondBps / minChallengeBond | Escrow | 500 / 1 USDC (bond = max) | spec |
| missedVerdictSlashBps | Escrow | 1000 of minStake | spec |
| wrongVerdictSlashBps | Escrow | 2500 of minStake | spec |
| materialDiffBps | Escrow | 2000 | spec |
| feeBps | Escrow | 100 | spec |
| arbitrationTimeout | Escrow | 30 days | **not in spec** (E-15) |
| failedChallengeEvaluatorShareBps | Escrow | 5000 | **not in spec** (E-10) |
| instantBondCoverBps | Escrow | 10000 | **not in spec** (E-6) |

## ERC-8183 relationship

- **E-1 OPEN QUESTION: kernel vs. evaluator contract.** The research strategy says "ship a permissionless
  ERC-8183 *evaluator* contract that any ACP v2 / APEX job can name". The spec instead defines our own
  `JobEscrow` (a kernel) with Partial verdicts and a challenge window. Plain ERC-8183 cannot express either:
  `complete`/`reject` are terminal and binary, and the kernel has no dispute path. v0 builds the spec's
  `JobEscrow`, using ERC-8183 names where they overlap (`createJob`, `fund`, `submit`, `complete`, `reject`,
  `claimRefund`; events `JobCreated`, `JobFunded`, `JobSubmitted`, `JobExpired`, `PaymentReleased`,
  `Refunded`). It is ERC-8183-*shaped*, not ERC-8183-*compliant*. Plugging into external ERC-8183 kernels
  would need a separate adapter contract named as `evaluator` that holds the verdict for the challenge window
  and then calls `complete`/`reject`. Partial cannot be represented there (it would have to be rounded to
  complete or reject). Not built in v0.
- **E-2** Our `createJob` signature follows the spec (`provider, evaluator, amount, deadline, specHash`), not
  ERC-8183 (`provider, evaluator, expiredAt, description, hook`). No `setBudget`/`setProvider`/hooks:
  price is fixed at creation and the provider must be non-zero.
- **E-3** ERC-8183 lets the evaluator `reject` while Funded (before submission). v0 only allows verdicts after
  `submit`. The client exits a Funded job through `cancel`/`claimRefund`.
- **E-4** ERC-8183 allows `claimRefund` in Submitted after expiry. v0 does not: once submitted, the evalWindow
  governs, and `timeoutRelease` is the only exit when there is no verdict. This stops a client from racing the
  deadline against a slow verdict.
- **E-5 OPEN QUESTION** We forbid `evaluator == client`, `evaluator == provider` and `provider == client`.
  ERC-8183 explicitly allows `evaluator = client`. We forbid it because the evaluator must be a staked third
  party for slashing to mean anything.

## Escrow lifecycle

- **E-6 OPEN QUESTION: instant path eligibility.** The spec says amount <= instantThreshold auto-releases on
  submit, "challengeable via provider bond only". If there is no bond, a challenge has nothing to pay from.
  v0 requires `providerBond >= amount * instantBondCoverBps / 10000` (default: 100% cover) for the instant
  path; otherwise the job uses the normal verdict path. Set `instantBondCoverBps = 0` to get the spec's literal
  behaviour (instant release with no bond).
- **E-7** The instant path records `outcome=Complete, payoutBps=10000` as the implicit verdict, so the
  challenge-window and materiality logic is shared. Only the **client** may challenge an instant release.
  The protocol fee is taken at release and is not refunded if a later challenge succeeds.
- **E-8 OPEN QUESTION: instant-path dispute compensation.** The client receives
  `min(providerBond, amount * (10000 - rulingBps) / 10000)` from the provider bond, whether or not the
  ruling is "material". No evaluator is slashed (there was no verdict).
- **E-9** "Provider has not accepted": the spec mentions acceptance but defines no function. v0 adds
  `accept(jobId)` (provider). `submit` also sets accepted. The client may cancel a Funded job with a full
  refund while `!accepted`. After acceptance, the client can exit only after the deadline, with no submission.
- **E-10 OPEN QUESTION: failed challenge bond split.** The spec says the bond "goes to evaluator + protocol"
  without giving shares. v0: `failedChallengeEvaluatorShareBps = 5000` to the evaluator, rest to the treasury.
  On instant jobs (no evaluator verdict), the evaluator share goes to the provider instead.
- **E-11 Ruling is always applied.** After a dispute, funds are distributed per the arbitrator's
  `payoutBps`, even when the difference is not "material". Materiality (`> materialDiffBps`) only decides who
  is penalised: evaluator slash + challenge bond refund (material), or challenge bond forfeited (not material).
- **E-12 OPEN QUESTION: harmed party for a missed verdict.** The spec routes 50% of each slash to "the harmed
  party" without naming it for missed verdicts. Because the fallback refunds the client in full, v0 treats
  the **provider** (who delivered and was not paid) as harmed.
- **E-13 OPEN QUESTION: provider bond slashing.** The spec says the provider bond is "slashable on a lost
  dispute" without giving an amount. v0 slashes it only when a dispute is **material** and the ruling lowers
  the provider's payout below the verdict: `providerBond * (verdictBps - rulingBps) / 10000`, all of it to the
  client. A provider who challenges and loses forfeits its challenge bond only, not its provider bond. A plain
  evaluator Reject with no challenge never touches the bond.
- **E-14** Overturned-verdict slash: harmed party = the challenger (it receives 50%).
- **E-15 OPEN QUESTION: arbitrator liveness.** The spec has no rule for an arbitrator that never rules.
  v0: after `arbitrationTimeout` (default 30d), anyone may call `resolveStaleDispute`. This settles per the
  original verdict and returns the challenge bond in full. A ruling that arrives later reverts.
- **E-16** The arbitrator address is snapshotted per dispute. Changing it affects only future challenges.
- **E-17** No arbitration fee is modelled (Kleros/UMA both charge one). The `IArbitrator` stub has no
  fee function. **OPEN QUESTION**: who pays the arbitration fee, and when?
- **E-18** No evaluator fee. The spec does not mention evaluator compensation. ERC-8183's reference
  implementation and Virtuals ACP have one (`evaluatorFeeBP`). **OPEN QUESTION**: without one, evaluators
  earn only from failed-challenge bonds.
- **E-19** The fee applies to the provider's gross on Complete/Partial (ERC-8183: fee only on completion, never
  on refunds).
- **E-20** `deadline` is the submission deadline. The evalWindow may extend past it.
- **E-21** Rounding: all bps maths floors. Dust goes to the client refund (refund = amount - gross).
- **E-22** A config change bumps `currentConfigVersion`. Jobs use their pinned version for windows, bond sizing,
  slash bps and fee. Slash *amounts* use the registry's `minStake` at slash time (not pinned).
  **OPEN QUESTION** if pinning is wanted there too.
- **E-23** Single payment token per escrow (ERC-8183 minimum). Same token for evaluator stake.

## Evaluator registry

- **R-1 OPEN QUESTION: unstake vs. open jobs.** The spec says "cannot unstake with open jobs" and that unbonding
  stake is "still slashable". v0 reads this as: `requestUnstake` is allowed at any time. It removes the
  evaluator from new assignments immediately (and `fund` reverts for jobs naming it). `withdraw` needs both
  the unbonding period to have passed **and** zero open jobs. Open jobs stay slashable throughout.
- **R-2** Exposure = sum of `amount` over jobs from `fund` until settlement (including the challenge window
  and disputes). Cap = `stake * exposureMultiplier`, checked at `fund`. After a slash, exposure may exceed the
  new cap. New jobs then revert, but existing jobs continue.
- **R-3** Slash amount = `minStake * bps / 10000`, capped at the remaining stake. A slash can push stake
  below `minStake`, and the evaluator then becomes inactive until it tops up.
- **R-4** Withdraw is all-or-nothing (no partial unstake). No cancelUnstake in v0.
- **R-5** Trust: the registry owner chooses which escrow contracts may slash (`setSlasher`). This is a
  centralised control point. **OPEN QUESTION**: whether to make slashers immutable or governance-controlled.
- **R-6** Quorum: one evaluator per job (spec). `IEvaluatorQuorum` exists only as an interface placeholder.
  An N-of-M panel contract can later be staked and named as the evaluator without changing `JobEscrow`.

## Reputation

- **P-1** No on-chain score. Events are the data model (spec §4). The off-chain indexer derives counts and
  returns tx hashes as evidence. `avgTimeToVerdict` = `Verdict.timestamp - JobSubmitted.timestamp`.
- **P-2** No ERC-8004 Reputation Registry writes in v0 (the ERC-8183 extension recommends them). This is
  deferred because it needs a deployed 8004 registry. It is local-only and stubbable later.

## Agent-facing interface (milestone 2)

Agent-side parameters are all set through environment variables. The defaults are in `agent/lib/config.mjs` and `agent/x402/server.mjs`:

| Variable | Default | Meaning |
|---|---|---|
| `RPC_URL` | `http://127.0.0.1:8545` | must be a loopback address (enforced); chainId must be 31337 (enforced) |
| `AGENTCOIN_BASE_URL` | `http://127.0.0.1:4020` | base URL written into the artifacts and served by the x402 server |
| `X402_PORT` | port of the base URL | HTTP listen port, bound to 127.0.0.1 |
| `DEMO_PRICE` | `2000000` (2 USDC) | price of the paid demo resource; above instantThreshold, so it takes the evaluator path |
| `DEMO_DEADLINE_SECONDS` | `3600` | submission deadline the 402 response advertises |
| `AGENTCOIN_CLIENT_KEY` | Anvil key #1 | key MCP `open_job` signs with |
| `AGENTCOIN_PROVIDER_KEY` | Anvil key #2 | key the x402 server uses to `submit` deliverables |
| `AGENTCOIN_EVALUATOR` | Anvil account #3 | evaluator named in 402 responses |

- **A-1 OPEN QUESTION: x402 payment scheme.** x402 `exact` on EVM needs EIP-3009
  `transferWithAuthorization`. That pays `payTo` directly, so it bypasses escrow. MockUSDC does not implement EIP-3009.
  The prototype uses a non-standard scheme, `agentcoin-escrow`: the buyer funds an escrow job
  (provider = `payTo`) and sends `{jobId, txHash}` in `PAYMENT-SIGNATURE`. A mock in-process facilitator checks
  the job on chain: Funded, provider, evaluator, amount and specHash. It also rejects replay. Still to decide: register a
  real x402 scheme, or use `exact` plus a payTo that is a per-job escrow-deposit contract (the ERC-8183
  "x402 compatibility" route via ERC-2771/permit). The x402 message shapes (v2 `PaymentRequired`, `accepts[]`,
  `PAYMENT-REQUIRED`/`PAYMENT-SIGNATURE`/`PAYMENT-RESPONSE` headers, `extensions.bazaar`, `/discovery/resources`)
  follow x402 v2.
- **A-2** The SPEC §5 402 fields `price, escrowContract, evaluator, evaluatorStake, instantThreshold, feeBps,
  trustManifestUrl` sit in `accepts[0].extra`, the x402 slot for scheme-specific data. `asset` and `payTo`
  are core fields. `price` duplicates `amount` so that the spec field name exists.
- **A-3 OPEN QUESTION: trust-manifest signature.** SPEC allows EIP-191 or EIP-712. We chose EIP-191 `personal_sign` over
  `keccak256(RFC 8785 JSON without "signature")`. EIP-712 would need a typed schema for nested arrays. Each entry
  in `attestations[]` is its own EIP-191-signed claim (`evaluator-stake` at a block, `contract-code` hash). There is no EAS dependency.
- **A-4** A2A card signing follows A2A v1.0 §8.4: JWS over the RFC 8785 card with `signatures` excluded. We use alg `ES256K`
  (RFC 8812, secp256k1), so the same throwaway key signs every artifact. The public JWK is carried
  in the unprotected `header.jwk`. `kid` = `did:pkh:eip155:31337:<address>#secp256k1`. The verifier checks that the JWK hashes
  to that address. **OPEN QUESTION**: publish a JWKS (`jku`) instead of an inline JWK, and decide whether A2A consumers
  that only implement ES256/RS256 need to be supported.
- **A-5 OPEN QUESTION: signing the ERC-8004 registration.** ERC-8004 defines no signature on the registration file. Its binding
  is the on-chain `tokenURI` owned by the agent. We add a sidecar `agent-registration.sig.json` (EIP-191, same
  scheme as the manifest). The verifier also checks `ownerOf(agentId) == signer` on the local
  `MockIdentityRegistry`, a minimal ERC-8004 subset (`register`, `setAgentURI`, `tokenURI`) that is not the 8004 singleton.
- **A-6** The MCP server uses stdio transport. `outputSchema` is strict (no extra properties), and the SDK client validates
  `structuredContent` against it. `open_job` is the only tool that writes. It signs with the server's configured
  client key, which is a local-demo simplification. **OPEN QUESTION**: whether production should return unsigned calldata for
  the caller's wallet to sign instead.
- **A-7** The A2A HTTP+JSON endpoint (`POST /a2a/v1/message:send`) accepts one data part `{skill, input}`
  and answers with a `ROLE_AGENT` message holding a data part. Only the 4 read skills are offered there,
  and `open_job` is MCP-only. Tasks, streaming and push are not implemented, and the card says
  `streaming:false, pushNotifications:false`.
- **A-8** The reputation indexer rescans escrow and registry logs from `deployBlock` on every call. There is no cache. That is fine
  for Anvil but needs a persistent index for real chains.
- **A-9** `sla.quoteP95Ms` is `null` (not measured) rather than an estimate.

## Out of scope / not built
- ERC-2771 meta-transactions and ERC-2612 permit (ERC-8183 recommends them for x402 compatibility).
- Hooks (ERC-8183 optional).
- Upgradeability: contracts are immutable. Config is the only mutable surface.
