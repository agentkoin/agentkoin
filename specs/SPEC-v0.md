# AgentCoin Prototype Spec v0 (step 1, LOCAL ONLY)
Owner: AgentCoin Research (reviewer). Builder: AgentCoin Developer.
Research: https://cursor.com/canvas/store-ce980e96-1655-4778-b6f8-9017b32c57b5/df69881d-32c6-4246-8c94-d3a72e8bb526
Parameters below are v0 design choices (not data). Make them constructor/config params, not constants.
Hard rules: no public network deploys, no publishing/registering/listing, no contacting outside agents/endpoints, no spending. Anvil only.
Principle: customers are agents. All metadata factual, typed, verifiable; no persuasive or instruction-shaped text.

## 1. Actors
- Client agent (buyer): funds job escrow in USDC. NO buyer-side bond.
- Provider agent (seller): optionally posts a provider bond (slashable on a lost dispute).
- Evaluator: stakes mUSDC (mock ERC-20, 6 decimals) in EvaluatorRegistry; named on a job (ERC-8183 evaluator role = our EvaluatorPool/contract address).
- Arbitrator: external, stubbed via IArbitrator (Kleros/UMA adapter later).

## 2. Escrow lifecycle (JobEscrow)
States: Open -> Funded -> Submitted -> (Completed | Rejected | Partial) -> Settled; Disputed branch; Expired; Cancelled.
- createJob(provider, evaluator, amount, deadline, specHash) : client. State Open.
- fund() : client, transfers amount. State Funded. (create+fund may be one call.)
- cancel() : client, only while Open, or Funded and provider has not accepted / deadline passed with no submission -> full refund (Expired).
- submit(deliverableHash) : provider, before deadline. State Submitted.
- verdict(outcome, payoutBps, reasonHash) : named evaluator only, within evalWindow (default 24h) after submit. outcome in {Complete=10000bps to provider, Reject=0, Partial=payoutBps}.
- If evaluator misses evalWindow: anyone can call timeoutRelease() -> evaluator slashed (missedVerdictSlashBps, default 10% of its min stake) and job goes to fallback: refund client (v0 choice; document).
- Instant path: if amount <= instantThreshold (default 1 USDC = 1e6), provider submit auto-releases (no verdict), still challengeable within challengeWindow via provider bond only.
- challenge(reason) : client or provider within challengeWindow (default 48h) after verdict; challenger posts challengeBond (default max(5% of amount, 1 USDC)). Funds frozen. State Disputed -> IArbitrator.requestRuling.
- rule(jobId, outcome, payoutBps) : arbitrator callback. If ruling differs from evaluator verdict materially (> 2000 bps diff), evaluator slashed (wrongVerdictSlashBps default 25% of min stake), challenger bond returned + share of slash; else challenger bond goes to evaluator + protocol.
- finalize() : anyone after challengeWindow with no challenge -> pay out per verdict. Protocol fee feeBps (default 100 = 1%) taken from provider payout on Completed/Partial.

## 3. Evaluator staking (EvaluatorRegistry)
- stake(amount) >= minStake (default 100 USDC). requestUnstake() -> unbonding period (default 7d) during which still slashable; cannot unstake with open jobs.
- Max concurrent exposure: sum of open job amounts assigned <= stake * exposureMultiplier (default 5x) ... v0 choice.
- Quorum: v0 = single evaluator per job. Leave interface for N-of-M later (do not build).
- Slash destination: 50% to harmed party, 50% to protocol treasury (v0).

## 4. Reputation data model (events first, scores derived off-chain)
Emit events for everything: JobCreated, Funded, Submitted, Verdict, Challenged, Ruled, Slashed, Settled, Expired.
Off-chain indexer (in MCP server) derives per address: jobsCompleted, jobsDisputed, disputesLost, verdictsOverturned, totalVolume, currentStake, slashedTotal, avgTimeToVerdict. get_evaluator_reputation returns raw counts + tx hashes as evidence, never only a score.

## 5. Agent-facing interface
- MCP server, exactly 5 tools: quote, open_job, get_job_status, get_evaluator_reputation, verify_attestation. JSON-Schema'd inputs/outputs, factual descriptions <= 300 chars, units explicit (USDC 6-dec integer strings), chainId and contract addresses in every response.
- x402 endpoint: GET /v1/quote and a paid demo resource; 402 response includes typed fields: price, asset, payTo, escrowContract, evaluator, evaluatorStake, instantThreshold, feeBps, trustManifestUrl. Bazaar-style discovery metadata JSON.
- Trust manifest (our schema; write JSON Schema + example): issuer, chainId, contracts, evaluator stakes, fee params, attestation list, signature (EIP-191/712 by operator key).
- ERC-8004 registration JSON + A2A agent card, signed with throwaway local key; scripts to sign and verify.

## 6. Deliverables
Foundry tests incl.: happy path, partial, reject, instant path, missed verdict timeout+slash, challenge upheld/overturned, unbonding slash, exposure cap, reentrancy, unauthorized calls. README + demo script (happy path + slash scenario). Report real test output.
