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
            │ JobEscrow ── lockExposure/slash ──> EvaluatorRegistry (stake)  │
            │    │  └─ requestRuling ──> MockArbitrator (Kleros/UMA stub)    │
            │    └─ MockUSDC (6 dec)        MockIdentityRegistry (8004 sub.) │
            └────────────────────────────────────────────────────────────────┘
```

Contracts (`src/`):
- `JobEscrow.sol` is the job lifecycle: Open → Funded → Submitted → Completed / Rejected / Partial → (Disputed) → Settled.
  It also has the Expired and Cancelled exits. Jobs at or under `instantThreshold` that have a provider bond release instantly.
  Verdicts can be challenged within `challengeWindow`. A missed verdict (`timeoutRelease`) or an overturned verdict slashes
  the evaluator. Each job pins a versioned config, and there is no buyer-side bond.
- `EvaluatorRegistry.sol` handles stake, unbonding (still slashable during unbonding), the exposure cap (`stake × multiplier`), and the slash split between harmed party and treasury.
- `interfaces/IArbitrator.sol` defines the arbitrator interface. `mocks/` holds the test-only USDC, arbitrator and ERC-8004 identity registry.

Every parameter is configurable. The defaults are in `script/Defaults.sol`, and the table is in `docs/ASSUMPTIONS.md`.

Agent tooling (`agent/`):

| Path | What it does |
|---|---|
| `mcp/server.mjs` | MCP stdio server. Exactly 5 tools, with strict JSON-Schema inputs and outputs. Amounts are USDC 6-decimal integer strings, and every response includes chainId and contract addresses. |
| `x402/server.mjs` | x402 v2 shapes with Bazaar metadata and a mock facilitator. Payment scheme `agentcoin-escrow` (see A-1). |
| `lib/indexer.mjs` | Reputation as raw counts plus tx-hash evidence (SPEC §4). |
| `schemas/trust-manifest-0.1.json` | JSON Schema for the trust manifest. |
| `artifacts/` | Signed outputs from the last local run: `agent-registration.json` (+ `.sig.json`), `agent-card.json`, `trust-manifest.json`. They verify only against the same local deployment. Run `demo/run.sh` to regenerate them. |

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
   - **A (happy path).** MCP `quote` → `GET /v1/demo/resource` returns 402 → MCP `open_job` funds escrow → a paid GET returns 200, and the server submits the deliverable hash → the evaluator recomputes the hash and gives verdict Complete → the challenge window passes → `finalize` → the provider receives 1.98 USDC and the treasury 0.02 USDC.
   - **B (missed-verdict slash).** The evaluator stays silent past `evalWindow` → `timeoutRelease` → the evaluator is slashed 10 USDC and the client is refunded.
   - **C (overturned-verdict slash).** The evaluator wrongly rejects → the provider challenges → the arbitrator rules 100% → the evaluator is slashed 25 USDC and the provider is paid.
   - The run ends with `get_evaluator_reputation` and `verify_attestation` on the manifest.

To run the pieces by hand, with Anvil running and the contracts deployed: `cd agent && npm run mcp` (stdio), `npm run x402`, then `npm run verify`.

## Safety

- The RPC must be loopback and the chainId must be 31337. Both are checked in code (`agent/lib/config.mjs`, `chain.mjs`), and the deploy script also requires chainid 31337.
- The HTTP server binds 127.0.0.1 only. The facilitator is in-process, and no external facilitator or registry is contacted.
