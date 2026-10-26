# AgentCoin: local prototype

This is a trust layer for AI-agent work. It provides USDC escrow, a staked evaluator (the ERC-8183 evaluator role), challenge and slashing,
event-derived reputation, and machine-readable agent interfaces (MCP, x402, A2A card, ERC-8004 registration,
trust manifest).

**Status:** local Anvil (chainId 31337) prototype, unaudited. Nothing here is deployed to, registered on,
or published to any public network. The keys are public Anvil dev keys plus one generated throwaway operator key.

The authoritative spec is `specs/SPEC-v0.md`. Design choices and OPEN QUESTIONs are in `docs/ASSUMPTIONS.md`.
The machine-readable contract interface is `docs/interface.json`.

## Architecture

```
                 ┌──────────── agent/ (Node ESM, viem) ────────────┐
 client agent ── │ MCP server (stdio, 5 tools)                     │
   (MCP / HTTP)  │   quote · open_job · get_job_status ·           │
                 │   get_evaluator_reputation · verify_attestation │
                 │ x402 server 127.0.0.1:4020                      │
                 │   GET /v1/quote · GET /v1/demo/resource (402)   │
                 │   /discovery/resources (Bazaar) · mock facilit. │
                 │   POST /a2a/v1/message:send · /.well-known/*    │
                 │ indexer (events -> counts + tx hashes)          │
                 │ signer/verifier (EIP-191, JWS ES256K, RFC 8785) │
                 └──────────────────────┬──────────────────────────┘
                                        │ JSON-RPC (loopback only, enforced)
            ┌───────────────────────────┴─────────── Anvil 31337 ───────────┐
            │ JobEscrow ── lockExposure/slash/reimburse ──> EvaluatorRegistry│
            │   ▲  │  └─ fee + requestRuling ──> MockArbitrator (stub)       │
            │   │  └─ MockUSDC (6 dec, EIP-3009)  MockIdentityRegistry (8004)│
            │   └─ createAndFundFor ── EscrowDepositRoute(Factory) (x402)    │
            │ ERC8183EvaluatorAdapter ── slash/reimburse ──> Registry        │
            │   └─ complete/reject ──> external ERC-8183 kernel (mock)       │
            └────────────────────────────────────────────────────────────────┘
```

Contracts (`src/`):
- `JobEscrow.sol` is the job lifecycle: Open → Funded → Submitted → Completed / Rejected / Partial → (Disputed) → Settled.
  It also has the Expired and Cancelled exits. Jobs at or under `instantThreshold` that have a provider bond release instantly.
  Verdicts can be challenged within `challengeWindow`. A missed verdict (`timeoutRelease`) or an overturned verdict slashes
  the evaluator. Each job pins a versioned config, and there is no buyer-side bond.
  Fees: protocol `feeBps` (1%) and evaluator `evaluatorFeeBps` (0.5%) on the provider's gross when the verdict stands.
  Challenges prepay the arbitrator's fee; the losing side reimburses it on a material ruling. Slash amounts use the
  `minStake` pinned at fund.
- `ERC8183EvaluatorAdapter.sol` is a staked evaluator for **external** ERC-8183 kernels. The kernel names the adapter as
  `evaluator`, the client assigns a staked evaluator, who opts in. The verdict is held through the challenge window, then
  the adapter calls `complete` or `reject` (payoutBps ≥ `completeThresholdBps`, default 5000, completes; Partial is lossy).
- `EscrowDepositRoute.sol`: per-offer CREATE2 deposit addresses used as x402 `exact` `payTo`. `settle` pulls an EIP-3009
  authorization and opens an escrow job with the payer as client.
- `EvaluatorRegistry.sol` handles stake, unbonding (still slashable during unbonding), the exposure cap (`stake × multiplier`), and the slash split between harmed party and treasury.
  Slashers are fixed at deploy; changes need a 48h timelock (`proposeSlasher` → `executeSlasher`).
- `interfaces/IArbitrator.sol` defines the arbitrator interface (`arbitrationFee`, `requestRuling`); `interfaces/IERC8183.sol` the
  kernel subset the adapter uses. `mocks/` holds the test-only USDC (with EIP-3009), arbitrator, ERC-8004 identity registry and a
  reference-style ERC-8183 kernel.

Every parameter is configurable. The defaults are in `script/Defaults.sol`, and the table is in `docs/ASSUMPTIONS.md`.

Agent tooling (`agent/`):

| Path | What it does |
|---|---|
| `mcp/server.mjs` | MCP stdio server. Exactly 5 tools, with strict JSON-Schema inputs and outputs. Amounts are USDC 6-decimal integer strings, and every response includes chainId and contract addresses. |
| `mcp/tools.mjs` | `open_job` returns unsigned EIP-1559 txs (approve + createAndFund) for the caller to sign. Server signing only with `AGENTCOIN_DEMO_SIGN=1` and `demoSign: true` (A-6). |
| `x402/server.mjs` | x402 v2 shapes with Bazaar metadata and a mock facilitator. `accepts[]` = standard `exact` (EIP-3009, payTo = deposit route) and the alternative `agentcoin-escrow` scheme (A-1). Serves `/.well-known/jwks.json` for the card's `jku` (A-4). |
| `lib/indexer.mjs` | Reputation as raw counts plus tx-hash evidence (SPEC §4). |
| `schemas/trust-manifest-0.1.json` | JSON Schema for the trust manifest. |
| `artifacts/` | Signed outputs from the last local run: `agent-registration.json` (+ `.sig.json`), `agent-card.json`, `jwks.json`, `trust-manifest.json`. They verify only against the same local deployment. Run `demo/run.sh` to regenerate them. |

## Run

Requirements: Foundry (forge/anvil 1.x) and Node ≥ 20.

```bash
git submodule update --init --recursive
forge build && forge test            # contract tests
cd agent && npm install && npm test   # offline JS tests (signing, schema, MCP metadata)
bash demo/run.sh                      # fresh anvil -> deploy -> seed -> sign -> verify -> x402 -> e2e demo
```

`demo/run.sh` refuses to run if port 8545 is already in use. It then runs these steps:
1. Start Anvil on 127.0.0.1:8545 and run `script/DeployLocal.s.sol`, which reverts unless the chainid is 31337 and writes `deployments/local.json`.
2. `scripts/gen-keys.mjs`: create the throwaway operator key at `agent/.keys/`, which is gitignored.
3. `scripts/seed-local.mjs`: mint MockUSDC and stake 200 for the demo evaluator.
4. `scripts/sign-artifacts.mjs`: register agentId in the local identity registry, then sign the registration, card and manifest.
5. `scripts/verify-artifacts.mjs --tamper`: verify every artifact against signatures and chain state, and confirm that a modified copy fails.
6. Start `x402/server.mjs`.
7. `demo/run-demo.mjs` runs the scenarios and exits non-zero on any failed expectation:
   - **A (x402 `exact`).** MCP `quote` → `GET /v1/demo/resource` returns 402 with `accepts[] = exact, agentcoin-escrow` → the client
     recomputes `payTo` from the offer and signs an EIP-3009 `TransferWithAuthorization` → the mock facilitator verifies and
     settles through the deposit route (escrow job opened, client = payer) → 200 and the server submits the deliverable hash →
     altered and replayed payments get 402 → verdict Complete → challenge window → `finalize` → provider 1.97, treasury 0.02,
     evaluator fee 0.01 USDC.
   - **A2 (unsigned `open_job`).** `demoSign` is refused without the flag; `open_job` returns unsigned txs that the client wallet
     signs → paid via the `agentcoin-escrow` scheme.
   - **B (missed-verdict slash).** The evaluator stays silent past `evalWindow` → `timeoutRelease` → the evaluator is slashed 10 USDC and the client is refunded.
   - **C (overturned verdict, loser pays).** The evaluator wrongly rejects → the provider challenges, paying bond 1 + arbitration fee
     0.5 USDC → the arbitrator rules 100% → the evaluator is slashed 25 USDC and reimburses the 0.5 USDC fee to the provider.
   - **D (ERC-8183 adapter).** The client creates a job on the external kernel mock with the adapter as evaluator, funds 50 USDC,
     assigns the staked evaluator, who accepts → provider submits on the kernel → verdict 8000 bps (→ complete) is held →
     `finalize` before the window reverts → after 48h `finalize` → kernel job Completed, provider 49.25 USDC from the kernel,
     kernel evaluator fee 0.25 forwarded to the staked evaluator.
   - The run ends with `get_evaluator_reputation` (escrow + adapter counts) and `verify_attestation` on the manifest and on the
     agent card (inline JWK and `jku` JWKS).

To run the pieces by hand, with Anvil running and the contracts deployed: `cd agent && npm run mcp` (stdio), `npm run x402`, then `npm run verify`.

## Safety

- The RPC must be loopback and the chainId must be 31337. Both are checked in code (`agent/lib/config.mjs`, `chain.mjs`), and the deploy script also requires chainid 31337.
- The HTTP server binds 127.0.0.1 only. The facilitator is in-process, and no external facilitator or registry is contacted.
