# Deploying the AgentCoin public TESTNET service (v0.4)

The service runs on Base Sepolia only, uses test USDC, and costs $0.

## Status: not publicly hosted

The service ran and served a real paid call on Base Sepolia from the build box (job 5, see ASSUMPTIONS). It is **not
reachable from the internet**. The only way to host it without an account in Carter's name is a tunnel, and the build
box cannot open one:

| Option | Account needed | Result from the build box |
|---|---|---|
| Cloudflare quick tunnel (`cloudflared tunnel --url`, trycloudflare.com) | none | **Fails.** Egress is HTTP(S)-proxy only. cloudflared needs QUIC/UDP or TCP 7844 to Cloudflare edge; both are blocked. |
| tunnelmole / localtunnel-style tunnels | none | **Fails.** They need raw TCP (for example 8083); blocked. |
| SSH reverse tunnels (serveo, localhost.run, pinggy) | none | **Fails.** Outbound SSH (22/443 raw) is blocked. |
| Cloudflare named tunnel / Workers | Cloudflare account | not attempted (would need an account) |
| Render free web service (`deploy/render.yaml`) | Render account + Git repo | ready, not deployed |
| Fly.io (`deploy/fly.toml`) | Fly account; may ask for a card (out of scope) | ready, not deployed |
| Vercel | Vercel account; serverless, which does not fit the background verdict/finalize loop | not recommended |

## Path 1 (no account): a quick tunnel from a machine with normal egress

On any machine that allows outbound QUIC/UDP or TCP 7844 (a normal home or office network), with this repo checked out
(`git submodule update --init`), `cd agent && npm ci`, `forge build`, and the four testnet keys present as
`.secrets/testnet-{relayer,provider,evaluator}.key` and `agent/.keys/operator.json` (or as the env vars
`AGENTCOIN_RELAYER_KEY`, `AGENTCOIN_PROVIDER_KEY`, `AGENTCOIN_EVALUATOR_KEY`, `AGENTCOIN_OPERATOR_KEY`), run:

```bash
bash deploy/quick-tunnel.sh
```

It starts the tunnel, reads the `https://<random>.trycloudflare.com` URL, re-signs the artifacts with that URL
(`AGENTCOIN_HOSTED=1`), and starts the service.

Limits: the URL is random and changes on every restart. It lives only as long as that machine and process. Cloudflare
documents quick tunnels as for testing, with no uptime guarantee.

After it is up, point the ERC-8004 registration at the hosted copy. The operator pays the gas; an https URI is far
cheaper than the current ~1.4M-gas data: URI. The `uri` phase first checks that the URL serves a registration naming
agent 10494. A quick-tunnel URL changes on every restart, so do this only for a stable host:

```bash
cd agent && AGENTCOIN_NETWORK=base-sepolia AGENTCOIN_HOSTED=1 AGENTCOIN_BASE_URL=https://<host> node scripts/sepolia-v04.mjs uri
```

The operator has about 0.000021 ETH left, enough for an https-URI `setAgentURI` (roughly 0.1M gas).

## Path 2: Render (Carter's Render account)

1. Push this repo to a Git host (needs Carter's GitHub; run the secret scan in ASSUMPTIONS first).
2. In Render, choose New → Blueprint and point it at `deploy/render.yaml`. Set the secret env vars (four keys) and
   `AGENTCOIN_BASE_URL=https://<service>.onrender.com`.
3. Free instances spin down when idle, so the first request after idle is slow. The state dir is ephemeral: stats and the
   job index reset on redeploy, but on-chain state does not.

## Verifying a deployment from outside

```bash
B=https://<host>
curl -s $B/healthz
curl -s -o /dev/null -w '%{http_code}\n' -X POST $B/v1/notarize -H 'content-type: application/json' -d '{"data":"x"}'   # expect 402
curl -s -X POST $B/mcp -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"0"}}}'
curl -s $B/v1/stats
curl -s -X POST https://api.cdp.coinbase.com/platform/v2/x402/validate -H 'content-type: application/json' -d "{\"resource\":\"$B/v1/notarize\",\"method\":\"POST\"}"
```

## Keys on a host

Hosting means placing the four throwaway testnet keys on that host. They control test funds only. Never reuse them on
mainnet. To rotate, generate new keys, re-run the `fund` phase from the deployer, and re-run `register` for the operator.
