# bbv-job2 staging (Base Sepolia only, $0, NOTHING SENT)

Prepared Tue Nov 17 2026, ~10:00 PM ET by Research. Local only: no on-chain txs, no posts, no POSTs, no pushes, no spend.
Every step below that touches the network needs **Carter's typed yes** (criteria POST, #2887 post, funding, /jobs/2/ deploy, submit, finalize).

## 0. Key facts (read first)

- **On-chain job id will be 1, not 2.** v0.6 `jobCount()` = 0 today, so our "job 2" is the first job on the v0.6 escrow. bbv will check `getSchedule(1)`. `live-fund.mjs` takes the id from the `JobCreated` event, not from a guess.
- Escrow v0.6 `0xd6E00d3419C16a3bEE1B8CC030A7062bf2014b2c`, registry `0x30576DE005df028D1947C56dEcc85a2a5612036a`, USDC `0x036CbD53842c5426634e7929541eC2318f3dCF7e`.
- Client (deployer) `0x78e2C0164A80F3e337AE17e3bA4b8EA2C0Fa488e`, provider `0x745528C4E0CBdA5759175A660da06d0aaA72db7F`, evaluator bbv `0xB87b0d6AD3B17A8a1795d6640317c7997140d140`.
- **Amount 500000 (0.5 test USDC)**, not job 29's 1 USDC. The AD-014 job 2 runbook and `deliverable.json` both say 500000, and the deployer has only 0.537 USDC.
- Deadline = funding block time + 604800 (7 days). evalWindow 3600 s after submit, challengeWindow 600 s after verdict, fees 0, evaluator fee 0 (v0.6 `currentConfig`, version 1).
- `executeSlasher` becomes executable at **Wed Nov 18 2026, 4:14:44 PM ET** (eta 1795036484). Funding before then reverts `NotSlasher()` (rehearsed).

## 1. Files and hashes (re-verified)

| file | bytes | sha256 | on-chain role |
|---|---|---|---|
| criteria.json | 887 | `a7ec237d3e26b98191fd481ec050965b3c04561468864a8be785a86f67c2e96c` | `specHash` |
| schedule.json | 1288 | `feeab6c9b0cbf75d1d1b6ecc88a935d237695c54da6e57eff659d06de5960b40` | `PayoutSchedule.docHash` |
| deliverable.json | 420 | `0ffe1e736a820be339047399a28f365eccec6b423024c1865ed13a3b7c302d74` | `submit` deliverableHash |
| criteria-commit-request.json | 900 | `78e71ea726858ffa33d4cd4e7efb0cc2248d16cd3d71eb2b8cd59c7b432a11b0` | POST body (JCS of `{"criteria": <criteria.json>}`, same shape as job 1) |

All three docs are RFC 8785 JCS with no trailing newline. `node --test schedule.required.test.mjs`: 7/7 pass. A `build-schedule.mjs` rebuild is byte-identical (no git diff). `forge test --match-path test/PayoutSchedule.t.sol`: 27/27 pass.

On-chain schedule args: `{docHash 0xfeeab6c9…0b40, requiredTotal 4, bpsTable 0x27101d4c138809c40000}` = `[0,2500,5000,7500,10000]` at bits `[16k,16k+16)`. Required ids (from criteria, in order): http-200, content-type-json, body-sha256, max-size. Expected record: max-size fails (body 420 > 256), so mask 7 and args (7, 4, 3) → 7500. The provider gets 375000 and the client is refunded 125000.

## 2. Fork rehearsal (done, all green)

Run: `bash jobs/bbv-job2/fork-rehearsal.sh` (an anvil fork of Base Sepolia on 127.0.0.1:8547, impersonation only). Results are in `fork-rehearsal.json` and `fork-fund.json`.

Before executeSlasher (real current state):
- `createAndFundScheduled` static call → `NotSlasher()`. `executeSlasher` → `TimelockNotElapsed`. `live-fund.mjs` refuses ("isSlasher false").

Warp to 4:25:00 PM ET, then `executeSlasher(v0.6)` → status 1, 46,153 gas. `isSlasher` is true and the pending entry is cleared.

Funding used the **same script** as live (`REHEARSAL=1 node live-fund.mjs`): approve 55,437 gas, createAndFundScheduled 390,930 gas, cost ≈ 0.0000027 ETH. Every read-back check is true: `getSchedule(1)` = `(0xfeeab6c9…0b40, 4, 0x27101d4c138809c40000)`, i.e. sha256(schedule.json), requiredTotal 4 and the packed table. `getJob(1).specHash` = criteria sha256. Evaluator, provider and amount match, and the state is Funded. Evaluator exposure goes 0 → 500000, openJobs 1.

`scheduledPayout`: mask 0 → (Reject, 0), mask 7 → (Partial, 7500), mask 15 → (Complete, 10000). `verdictScheduled` before submit → `WrongState`.

| mask | verdictScheduled args | gas | state after | finalize (after 601 s) | provider | client | escrow |
|---|---|---|---|---|---|---|---|
| 0b1111 | (1, 15, 4, 4, h) | 73,501 | Completed 10000 | 81,238 gas, Settled | +500000 | +0 | −500000 |
| 0b0111 | (1, 7, 4, 3, h) | 73,424 | Partial 7500 | 96,381 gas, Settled | +375000 | +125000 | −500000 |
| 0b0000 | (1, 0, 4, 0, h) | 72,974 | Rejected 0 | 75,716 gas, Settled | +0 | +500000 | −500000 |

In each case submit used 63,695 gas, and finalize inside the window → `ChallengeWindowOpen`. Exposure was released to 0, openJobs 0, no slash.

Invalid calls all revert as designed:
- mask 16 (bit 4 ≥ requiredTotal) → `InvalidPassMask`. Also sent as a **real tx** on the fork: status 0.
- mask 23 → `InvalidPassMask`.
- mask 7 with requiredPass 4 or 2 → `RequiredPassMismatch`.
- requiredTotal 5 or 3 → `RequiredTotalMismatch`.
- reasonHash 0 → `ZeroHash`.
- non-evaluator caller → `Unauthorized`.
- `verdict(1,Partial,7500)`, `complete`, `reject` → `ScheduledJob`.

`live-step.mjs` was also rehearsed (submit → verdict mask 7 → finalize): provider +375000, client +125000, which matches the table. Finalize inside the window is refused at simulation, so no tx goes out.

## 3. Ready artifacts (NOT sent)

### (a) Criteria POST (Carter yes; a free external submission, same as job 1)

```bash
cd /workspace/agentcoin
curl -sS -D jobs/bbv-job2/criteria-commit-response.headers \
  -o jobs/bbv-job2/criteria-commit-response.json \
  -X POST https://api.babyblueviper.com/work-acceptance/criteria \
  -H 'content-type: application/json' \
  --data-binary @jobs/bbv-job2/criteria-commit-request.json
jq -r .criteria_id jobs/bbv-job2/criteria-commit-response.json   # must be a7ec237d3e26b98191fd481ec050965b3c04561468864a8be785a86f67c2e96c
```
If `criteria_id` differs: stop, rebuild the schedule (its `criteria_sha256` changes, so docHash changes), and re-post. `live-fund.mjs` refuses on a mismatch. This POST does not depend on executeSlasher, so it can be done **now**, before 4:14 PM.

### (b) Funding (Carter yes; only after (d) says READY)

```bash
cd /workspace/agentcoin && CONFIRM=1 node jobs/bbv-job2/live-fund.mjs
```
This sends `approve(v0.6, 500000)` (skipped if the allowance is already ≥ 500000) and `createAndFundScheduled(0x7455…db7F, 0xB87b…d140, 500000, now+604800, 0xa7ec237d…2c96c, (0xfeeab6c9…0b40, 4, 0x27101d4c138809c40000))`.

The script refuses on:
- chainId ≠ 84532 or a loopback RPC;
- a missing or mismatched `criteria_id`;
- `isSlasher(v0.6)` false;
- an inactive evaluator, or exposure room < 500000;
- USDC < 500000, or ETH below the cap.

It re-derives every on-chain arg from schedule.json/criteria.json, reads back `getSchedule`/`getJob`, and writes `live-fund.json`. It never prints the key.

Later steps, each needing Carter's yes:
1. `CONFIRM=1 ACTION=submit node jobs/bbv-job2/live-step.mjs`. It checks the live deliverable bytes first and starts the 1 h window, so coordinate with bbv.
2. bbv calls `verdictScheduled(1, 7, 4, 3, receipt_sha256)`.
3. After 600 s, `CONFIRM=1 ACTION=finalize node jobs/bbv-job2/live-step.mjs`. It checks payouts against the table.

`ACTION=status node jobs/bbv-job2/live-step.mjs` is read-only.

Deliverable route: `deliverable-route.patch` adds `/jobs/2/deliverable.json` to `JOB_FILES` in `agent/service/landing.mjs` plus `agent/static/jobs/2/deliverable.json`. `git apply --check` passes; it is **not applied**. The deploy follows the job 1 v0.5.22 pattern (Developer, Carter yes). Today `https://agentcoinhq.com/jobs/2/deliverable.json` returns 404.

### (c) #2887 post text (Carter yes)

> @babyblueviper1 job 2 documents, before funding. Both are RFC 8785 JCS, UTF-8, no trailing newline; hash the exact bytes.
>
> **Criteria** (887 bytes, sha256 `a7ec237d3e26b98191fd481ec050965b3c04561468864a8be785a86f67c2e96c` = the job's `specHash`):
>
> ```json
> {"criteria":[{"id":"http-200","required":true,"requirement":"GET https://agentcoinhq.com/jobs/2/deliverable.json returns HTTP status 200.","title":"Deliverable is reachable"},{"id":"content-type-json","required":true,"requirement":"The Content-Type header of GET https://agentcoinhq.com/jobs/2/deliverable.json is application/json or starts with application/json.","title":"Deliverable is JSON"},{"id":"body-sha256","required":true,"requirement":"The SHA-256 digest of the exact response body bytes of GET https://agentcoinhq.com/jobs/2/deliverable.json is 0ffe1e736a820be339047399a28f365eccec6b423024c1865ed13a3b7c302d74.","title":"Deliverable digest"},{"id":"max-size","required":true,"requirement":"The exact response body of GET https://agentcoinhq.com/jobs/2/deliverable.json is at most 256 bytes.","title":"Deliverable max size"}],"criteria_set":"agentcoin-bbv-job2","version":"1"}
> ```
>
> **Payout schedule** (1,288 bytes, sha256 `feeab6c9b0cbf75d1d1b6ecc88a935d237695c54da6e57eff659d06de5960b40` = `PayoutSchedule.docHash`). Its `required` list is generated from the criteria document (`required_ids_rule`), and a test fails if they drift:
>
> ```json
> {"asset":"0x036CbD53842c5426634e7929541eC2318f3dCF7e","bps_by_pass_count":[0,2500,5000,7500,10000],"count_rule":"required_pass = number of ids in required whose result in the acceptance record is exactly \"pass\"; \"fail\", \"not-evaluated\", and \"error\" do not count; criteria not in required are ignored; the record's overall verdict is not used","criteria_set":"agentcoin-bbv-job2","criteria_sha256":"a7ec237d3e26b98191fd481ec050965b3c04561468864a8be785a86f67c2e96c","criteria_version":"1","escrow":"0xd6E00d3419C16a3bEE1B8CC030A7062bf2014b2c","network":"eip155:84532","onchain":{"bpsTable":"0x27101d4c138809c40000","requiredTotal":4},"outcome_rule":"10000 = Complete, 0 = Reject, otherwise Partial; derived by the escrow, not supplied","pass_mask":"bit i (value 2^i) is set iff required[i] has result exactly pass; bits at or above required_total must be 0","reason_hash":"receipt_sha256 of the acceptance record (sha256 of JCS(record.receipt))","required":["http-200","content-type-json","body-sha256","max-size"],"required_ids_rule":"required = the ids with required: true in the criteria document, in its order.","schema":"agentkoin.payout-schedule/1","verdict_call":"verdictScheduled(uint256 jobId, uint16 passMask, uint8 requiredTotal, uint8 requiredPass, bytes32 reasonHash)"}
> ```
>
> Funding call on v0.6 `0xd6E00d3419C16a3bEE1B8CC030A7062bf2014b2c`: `createAndFundScheduled(0x745528C4E0CBdA5759175A660da06d0aaA72db7F, 0xB87b0d6AD3B17A8a1795d6640317c7997140d140, 500000, now+7d, 0xa7ec237d3e26b98191fd481ec050965b3c04561468864a8be785a86f67c2e96c, (0xfeeab6c9b0cbf75d1d1b6ecc88a935d237695c54da6e57eff659d06de5960b40, 4, 0x27101d4c138809c40000))`. It will be **job id 1 on the v0.6 escrow** (its first job), so `getSchedule(1)`. We'll commit the criteria via `POST /work-acceptance/criteria` first, and fund only after the registry update executes (Nov 18, 4:14 PM ET). The deliverable will be served at https://agentcoinhq.com/jobs/2/deliverable.json (420 bytes, sha256 `0ffe1e736a820be339047399a28f365eccec6b423024c1865ed13a3b7c302d74`). We'll post here when it's live, before submit.

(Add the criteria and funding tx links in a follow-up comment after they happen.)

### (d) After 4:25 PM ET Wed Nov 18: verify executeSlasher ran (read-only)

```bash
bash /workspace/agentcoin/jobs/bbv-job2/verify-execute-slasher.sh   # exit 0 + "READY" = ok to fund
```
Checklist:
1. `isSlasher(v0.6)` = true and `pendingSlasher(v0.6)` = (false, 0).
2. The `SlasherSet(v0.6, true)` log is found and its tx has status 1. Note the tx hash, sender and time (ET). The script binary-searches for the eta block, then scans in 200-block chunks because the public RPC limits getLogs to 200 blocks.
3. bbv is still `isActive`, stake 2.00, `availableExposure` ≥ 500000.
4. v0.6 `jobCount` is still 0. If not, our job id is jobCount+1, and the post must say the real id.
5. Re-read deployer ETH/USDC (script (b) also does this before sending).
6. Then ask Carter for the funding yes (and for the post and POST if not done yet).

Tested: today it prints NOT READY (exit 2). On a fork after a simulated execute, it prints the SlasherSet tx and READY.

## 4. Balances (live, read-only, Tue Nov 17 ~9:50 PM ET, block 60241873)

| account | ETH | test USDC |
|---|---|---|
| deployer/client 0x78e2…488e | 0.000075646 | 0.537000 |
| provider 0x7455…db7F | 0.000031228 | 6.425051 |
| bbv evaluator 0xB87b…d140 | 0.000028836 | 0 (stake 2.00 in the registry, exposure room 10.0) |

What each step needs:
- Funding: ≈ 0.0000027 ETH plus 0.5 USDC from the client.
- submit ≈ 64k gas, finalize ≈ 96k gas, verdict ≈ 73k gas. Each is under 0.000002 ETH at today's ~0.005 gwei base fee.
- executeSlasher ≈ 46k gas if the deployer sends it.

**All balances are enough. No faucet needed.** The deployer keeps ~0.037 USDC after funding.

## 5. Blockers / open items

1. Carter's typed yes is needed for each of: the criteria POST, the #2887 post, funding, the /jobs/2/ deploy (+ version bump), submit, and finalize. Suggest asking for the POST and the post now, so only funding waits on 4:14 PM.
2. /jobs/2/deliverable.json returns 404 today. It must be deployed before submit (not before funding).
3. executeSlasher must actually run (Developer's routine, 4:25 PM ET). Verify with (d).
4. The client only has one job's worth of USDC (0.537). A redo would need the provider to send USDC back.
5. This is still not an outside payer (the deployer pays).

## 6. Done Tue Nov 17 2026 (Carter's yes, card t177s887, 10:00 PM ET)

- Site: `agentcoin-testnet:0.5.24-job2` (image `sha256:1260956a5ff1…`), built from `/root/agentcoin-build-0.5.24` + only `agent/service/landing.mjs` (route) and `agent/static/jobs/2/deliverable.json`. VERSION stays 0.5.24. Rollback: `docker rm -f agentcoin-testnet && docker rename agentcoin-testnet-0.5.24 agentcoin-testnet && docker start agentcoin-testnet`. Backups `*.bak-pre-0.5.24-job2`. `/jobs/2/deliverable.json` → 200, application/json, 420 B, sha256 0ffe1e73…2d74 (byte-identical). Signed files, llms, OpenAPI, MCP card, x402 well-known, `/jobs/1/` unchanged; the 402 PAYMENT-REQUIRED header is unchanged (its body carries a live EURC swap quote, so it differs per request).
- Criteria POST: HTTP 200, `criteria_id` = a7ec237d3e26b98191fd481ec050965b3c04561468864a8be785a86f67c2e96c (matches), RFC 3161 genTime 2026-11-18 03:06:40Z (10:06:40 PM ET), freetsa + digicert, OTS pending.
- #2887 post: https://github.com/x402-foundation/x402/issues/2887#issuecomment-6967798118 (10:07 PM ET). Text = §3(c), with two sentences updated to past tense (criteria committed, deliverable live). Exact text: `post-2887-docs.md`.
- Not done: funding, submit, finalize.
