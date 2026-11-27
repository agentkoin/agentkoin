# AgentKoin judge kit

> Two builds, one code base. `@agentkoin/judge-kit@mainnet` defaults to **Base mainnet (eip155:8453), Circle USDC with real value**; the contracts are unaudited and capped (50 USDC per job, 500 USDC total). `@agentkoin/judge-kit@testnet` defaults to Base Sepolia (eip155:84532), test USDC, no real value. Either build takes `--network base|base-sepolia` (or env `JUDGE_NETWORK`).

Evaluator starter kit and evalWindow watcher for JobEscrow v0.6 (AD-014 `verdictScheduled`). Node >= 22.18, dependency: `viem`. Output: JSON lines on stdout.

| Network | Default escrow | Default registry | Default RPC |
|---|---|---|---|
| base (mainnet build) | `0xB647158dE59588e1070d616BDB31459d610CE885` | `0x180278C990d65a1301fE311623FEeC808d5768E0` | `https://mainnet.base.org` |
| base-sepolia (testnet build) | `0xd6E00d3419C16a3bEE1B8CC030A7062bf2014b2c` | `0x30576DE005df028D1947C56dEcc85a2a5612036a` | `https://sepolia.base.org` |

Risks of using AgentKoin on Base mainnet: https://agentcoinhq.com/risks

## Install (npm)
    npx @agentkoin/judge-kit@mainnet --help
    npx @agentkoin/judge-kit@mainnet profile --key ./my.key --name my-judge --dry-run
    npm install -g @agentkoin/judge-kit@mainnet   # then: agentkoin-judge-kit judge|watch|profile ...
    npx @agentkoin/judge-kit@testnet --help         # Base Sepolia build

Versions ending in `-mainnet` are published under the npm dist-tag `mainnet`, versions ending in `-testnet` under `testnet`; the installed command is `agentkoin-judge-kit`. The `agentkoin-judge-kit <command>` CLI takes the same options as `node src/<command>.ts` below.

## Verify a job (trustless)
    npx @agentkoin/judge-kit@testnet verify <jobId> [--escrow 0x..] [--rpc URL] [--json] [--no-sourcify]

Re-runs 9 checks (job on-chain, spec hash, deliverable hash, payment flow, submit tx, verdict signer, settlement, evaluator stake, escrow bytecode via Sourcify) against a Base Sepolia RPC. It talks only to the public RPC (publicnode, then sepolia.base.org), `https://agentcoinhq.com` (optional proof hints and the signing key; `--no-server` skips them) and Sourcify. Read-only, no key. Exit 0 = no check failed.

Canary jobs (since 0.1.5): `spec-hash` passes when `sha256(JCS(agentkoin-canary/v1 spec))` equals the job's specHash and `deliverable-hash` when `sha256("agentkoin-canary:<requestId>")` equals its deliverableHash. Request ids already published on x402#2887 are built in; pass `--canary <requestId>[,..]` for others. Example: `verify 42 --network base-sepolia --escrow 0x4EaF6d09F8C22980Bb16E719779ACe73A7b1CB3D`.

Since 0.1.2-testnet it also checks, when the proof carries them: `concordium-anchor` (the proof's hash, minus `signature`, `anchors` and `badges`, is anchored in a finalized Concordium testnet RegisterData tx; reads the public wallet-proxy and CCDScan, or `--ccd-grpc host:port`; `--no-concordium` skips) and `evaluator-badge` (the evaluator is backed by a Concordium Agent Registry badge whose Agent Card lists its address; the badge comes from the proof's `badges.concordium`, `--badge TOKEN` overrides). Both skip rather than fail when their data or a node is unavailable. `@concordium/web-sdk` is an optional dependency, used only for the gRPC path.

## Setup (from source)
    cd judge-kit && npm install

## Judge (`src/judge.ts`)
Scans jobs from `--from-job` to `jobCount`. For each job where `evaluator == you`, `state == Submitted`, a payout schedule exists, and the evalWindow is open:
1. match `job.specHash` to a `--criteria` file/URL by `sha256(bytes)`;
2. `required` = ids with `required: true` in the criteria document, in order; must equal on-chain `requiredTotal`;
3. fetch the deliverable (URL from the criteria text, or `--deliverable-url`), run the check registered for each criterion id (`CHECKS` in `src/lib.ts`; unknown id => `not-evaluated`, never counts as pass; built-in: `http-200`, `content-type-json`, `body-sha256`, `max-size`);
4. `passMask` bit i = `required[i]` result is exactly `pass`; `requiredPass` = popcount;
5. `reasonHash` = sha256 of the JCS (canonical JSON) acceptance receipt, which is printed in the output;
6. simulate `verdictScheduled(jobId, passMask, requiredTotal, requiredPass, reasonHash)` from your address.

Default is dry-run: nothing is signed or sent.

    node src/judge.ts --evaluator 0xYOU --criteria ../jobs/bbv-job2/criteria.json            # dry-run, all jobs
    node src/judge.ts --key-file ./my.key --criteria <file|url> --job 3 --send --allow-public # sign and send
    node src/judge.ts --criteria <file|url> --evaluator 0xYOU --loop --interval 30

Key: `--key-file` (hex private key in a file) or env `JUDGE_PRIVATE_KEY`. The key is never printed. `--send` requires a key; on a non-loopback RPC it also requires `--allow-public`.

Since 0.1.5: unscheduled jobs (no payout schedule, which includes every job on the v0.5 Sepolia escrow `0x4EaF6d09F8C22980Bb16E719779ACe73A7b1CB3D`) get a plain `verdict(jobId, outcome, payoutBps, reasonHash)` instead of a skip:
- canary jobs (`agentkoin-canary/v1`): pass `--canary <requestId>` (repeatable; ids already published on x402#2887 are built in). The kit rebuilds the canary spec from the request id and the job's evaluator and amount, and only acts if `sha256(JCS(spec)) == specHash`. Complete (10000) iff `deliverableHash == sha256("agentkoin-canary:<requestId>")`, else Reject (0);
- criteria jobs: Complete (10000) iff every required check passes, else Reject (0).

    node src/judge.ts --network base-sepolia --escrow 0x4EaF6d09F8C22980Bb16E719779ACe73A7b1CB3D --evaluator 0xYOU --canary cr_... --job 44   # dry-run

Output fields per job: `action` = `dry-run | sent | skip | simulation-failed | error`, `fn` (`verdictScheduled | verdict`), `scheduled`, `remainingSeconds`, `deadline`, `results`, `passMask`, `requiredPass`, `outcome`/`payoutBps` (verdict), `canary` (canary jobs), `reasonHash`, `receipt`; when sent: `txHash`, `status`, `withinWindow`.

## Watcher (`src/watch.ts`)
Read-only. For each `Submitted` job: `deadline = submittedAt + evalWindow` (window from the job's pinned config version); `remainingSeconds = deadline - latest block timestamp`.

    node src/watch.ts                                   # one pass, thresholds 1800,600,120 s
    node src/watch.ts --thresholds 3600,900,300 --evaluator 0xYOU --loop --interval 30
    node src/watch.ts --health-only --evaluator 0xYOU
    node src/watch.ts --config watch.config.json

Events: `alert` (`level: approaching` with `thresholdSeconds`, `severity: warning`; the tightest threshold is `critical`; `level: missed` when the deadline has passed, `timeoutRelease(jobId)` is then callable by anyone), `job` (`status: ok`), `evaluator-health`, `summary`. Each (job, threshold) alerts once per process.

Evaluator health (for evaluators holding Funded/Submitted jobs): `isActive`, `stakeOf` vs `minStake`, `availableExposure`, native balance. Problems: `not-active-in-registry`, `stake-below-minStake`, `zero-native-balance-cannot-pay-gas`.

Webhook: optional `--webhook URL` / `WATCH_WEBHOOK_URL` / config key `webhook`. Unset by default. When set, each alert and health problem is POSTed as JSON.

## Profile (`src/profile.ts`)
Signs an evaluator profile (`agentkoin-evaluator-profile/v1`) and POSTs it to `/v1/evaluators/profile`. Signature: EIP-191 `personal_sign` over the 32 raw bytes of `keccak256(JCS(profile without signature))`; signer = `address`; the service rejects `issuedAt` older than 600 s. Eligibility: registry status `active` or `below_min_stake`. Field rules and responses: `docs/EVALUATORS.md`.

    node src/profile.ts --key ./my.key --name my-judge --url https://judge.example --contact "x: @me" --criteria-kinds http-200,body-sha256 --dry-run
    node src/profile.ts --key ./my.key --name my-judge --service https://agentcoinhq.com

Options: `--key <file>` (or `--key-file`, env `JUDGE_PRIVATE_KEY`), `--name` (required), `--url`, `--contact`, `--verdict-endpoint`, `--criteria-kinds a,b`, `--registry` (default `0x30576DE005df028D1947C56dEcc85a2a5612036a`), `--chain-id` (default 84532), `--service` (default `https://agentcoinhq.com`, env `JUDGE_SERVICE_URL`), `--issued-at <unix s>`, `--dry-run`. Output: one JSON line, `action: dry-run` (with `payload`, `digest`, `endpoint`) or `action: sent` (with `httpStatus`, `response`). The key is never printed.

## Tests
    npm test
Needs `anvil` and `forge build` output in `../out`. Starts a local anvil (chain id 84532, 127.0.0.1:8611), deploys MockUSDC + EvaluatorRegistry + JobEscrow, and runs the kit and watcher against it. No public network is contacted. `JUDGE_KIT_NETWORK_TESTS=1 npm test` also runs read-only checks against Base Sepolia jobs 42 and 43 (verify via the public RPC, and a judge dry-run on a local anvil fork of the v0.5 escrow).

## Limits
- Built-in checks cover the job 2 criteria set only; other sets need entries in `CHECKS`.
- The watcher alerts; it does not send verdicts. Clock = latest block timestamp.
- Polling `getJob` per id; fine for hundreds of jobs, use an indexer beyond that.
