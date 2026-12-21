# SYNTHETIC verify-bundle fixture: FAIL path (AgentKoin escrow), chainId 31337

**Synthetic.** Every value here is made up and was produced on a throwaway local anvil chain (chainId 31337).
Nothing comes from Base Sepolia or Base mainnet: no real job, wallet, job id or transaction hash. The party
addresses are anvil's default development accounts, and the contract addresses are the deterministic addresses
from `script/DeployLocal.s.sol` on a fresh anvil. The token is `MockUSDC`, a local 6-decimal test stand-in for USDC.
The chain no longer exists, so the receipts and block headers saved under `chain/` are the record of the run.

This fixture shows the **FAIL path** of an AgentKoin escrow job in the bundle shape served by
`GET /v1/jobs/{id}/bundle` (schema `agentkoin-job-evidence-bundle/v1`, see the artifacts-dec18 worktree,
branch artifacts-dec18). The chain evidence sits under `syntheticEvidence`.

## What it contains

| Step | Evidence |
|---|---|
| Criteria committed before payment | `createJob(provider, evaluator, amount, deadline, specHash)` emits `JobCreated` with `specHash = sha256(artifacts/criteria.json)` in block 13. The buyer's `fund(jobId)` comes later, in block 16. |
| Confirmed payment | `fund` receipt status success; `JobFunded(jobId, buyer, 5000000)` plus a token `Transfer` buyer -> escrow of 5.00 mUSDC. |
| Deliverable | `submit(deliverableHash)`; `sha256(artifacts/deliverable.json)` equals `deliverableHash`. The deliverable lists `[2, 3, 5, 7, 13]`. |
| Evaluator verdict FAIL | The evaluator calls `verdict(jobId, Reject, 0, reasonHash)`. `reasonHash = sha256(artifacts/verdict-reason.json)`, and that file states `"verdict": "FAIL"` because criterion c2 failed. |
| Refund to buyer | After the 48 h challenge window, `finalize` emits `Refunded(jobId, buyer, 5000000)` and a token `Transfer` escrow -> buyer, then `Settled(jobId, 0)`. Final job state: Settled, outcome Reject. |

Balances (mUSDC base units): the buyer had 10000000 before, 5000000 after funding and 10000000 after finalize. The
escrow held 5000000 after funding and 0 after finalize. The provider received nothing. On a Reject the contract
refunds `job.amount` to the client. The protocol fee and the evaluator fee apply to the provider payout
(`_distribute`), and on this path the provider payout is zero, so no fee transfer happens in the finalize
transaction. The buyer ends with the same balance it had before funding.

Hashes:
- criteriaHash / specHash: `0x0d772fc9d71d9dd5ca1891e65afa2142e15674119f225f784a7c2f63263ae884`
- deliverableHash: `0xe069765ec2767d7538f5b395c01302f5aec183e1d6092d97413050f5c6a50100`
- reasonHash: `0xb46f2a8b1af1c3b45855e20d0c39ad49f1ba65607caee2ae319d46ac10a6b37b`

## Files

- `bundle.json`: the evidence bundle plus `syntheticEvidence` (decoded receipts, block numbers and timestamps, balances, final getJob)
- `artifacts/criteria.json`, `artifacts/deliverable.json`, `artifacts/verdict-reason.json`: exact bytes behind the three hashes
- `chain/`: raw receipts (`receipt-*.json`), block headers (`block-<n>.json`), `run-summary.json`, `config.txt`
- `generate-fixture.sh`: re-runs the whole job on a fresh ephemeral anvil (port 8561 by default; refuses 8545 and any port in use) and rewrites `chain/`
- `assemble-bundle.mjs`: rebuilds `bundle.json` from `chain/` and `artifacts/`
- `verify-fixture.mjs`: offline verifier
- `fixture.test.mjs`: node --test suite, including tamper cases

## Run the check

From the repository root (needs `agent/node_modules`, i.e. `npm ci` in `agent/`, for viem):

```
node fixtures/verify-bundle/synthetic-fail/verify-fixture.mjs
node --test fixtures/verify-bundle/synthetic-fail/fixture.test.mjs
```

The verifier recomputes the sha256 of each artifact and compares it with the bundle and with the final on-chain
getJob. It re-decodes the raw receipts rather than trusting the decoded fields. It checks that:
- `JobCreated` carries the criteria hash in an earlier block and at an earlier timestamp than `fund`;
- the payment succeeded;
- the verdict is Reject with payoutBps 0, sent by the job's evaluator;
- `Refunded` and the token transfer go to the buyer for the full amount;
- the buyer's final balance equals its balance before funding.

Exit code 0 means every check passed.

To regenerate, run `bash fixtures/verify-bundle/synthetic-fail/generate-fixture.sh && node fixtures/verify-bundle/synthetic-fail/assemble-bundle.mjs`.
This needs Foundry (anvil, forge, cast) and jq. Transaction hashes and timestamps change on every run because they
depend on the wall clock. The artifact hashes stay the same.
