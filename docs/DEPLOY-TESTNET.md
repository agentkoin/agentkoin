# Deploying the AgentCoin public TESTNET service (v0.4)

The service runs on Base Sepolia only, uses test USDC, and costs $0.

## Status: hosted at https://agentcoinhq.com

As of 2026-11-11 20:10 ET the public URL is `https://agentcoinhq.com` (also `https://api.agentcoinhq.com`). Client libraries and framework plugins: https://github.com/stos-technologies/agentcoin (public). The previous sslip URL `https://agentcoin.143-244-167-51.sslip.io` still reaches the same container. Caddy has a site block for both new names in addition to the original sslip block. `AGENTCOIN_BASE_URL` in `/etc/agentcoin/testnet.env` is `https://agentcoinhq.com`. llms.txt, OpenAPI, the MCP server card, and the 402 resource URL are built from that value; the signed agent card, ERC-8004 registration, and trust manifest were re-signed in the running `agentcoin-testnet:0.5.3` container. ERC-8004 agent #10494's on-chain `agentURI` was updated on 2026-11-11 to `https://agentcoinhq.com/.well-known/agent-registration.json` (tx `0xe6959d5d70c7dcf165b3124a8ae6bf4bdee414b89f64c8e3ff09ced2be9a27df`, Base Sepolia block 57626708). As of 2026-11-11 11:34 PM ET the running image is `agentcoin-testnet:0.5.5` (`sha256:638365ba898a94798a9bc21f524529742e2e0dc202478d089013207ffac178bb`). The live A2A agent card `provider.organization` is `STOS Technologies LLC`; the signed agent card, ERC-8004 registration, and trust manifest were re-signed in the running `agentcoin-testnet:0.5.5` container (chain reads only, no on-chain writes). Rollback container: `agentcoin-testnet-0.5.4`. Backups: `/var/lib/agentcoin/{router.sqlite,jobcache.sqlite,jobs.json,stats.json,optouts.json}.bak-pre-0.5.5`. As of 2026-11-11 11:38 PM ET the running image is `agentcoin-testnet:0.5.6` (`sha256:6e9b442b3868b9239b071f582fe430e4065d7f06103ab5d2753c8162b8b7f182`). The live service advertises the source repository `https://github.com/stos-technologies/agentcoin` in `/` `links.repository`, llms.txt, OpenAPI `info.externalDocs`, the MCP server card `repository`, and the trust manifest `endpoints.repository`; the signed agent card, ERC-8004 registration, and trust manifest were re-signed in the running `agentcoin-testnet:0.5.6` container (chain reads only, no on-chain writes). Rollback container: `agentcoin-testnet-0.5.5`. Backups: `/var/lib/agentcoin/{router.sqlite,jobcache.sqlite,jobs.json,stats.json,optouts.json}.bak-pre-0.5.6`. As of 2026-11-12 12:08 AM ET the running image is `agentcoin-testnet:0.5.7` (`sha256:52207d79ee879eafe2ee948cef22dfb27d0ee3d04a51499341fdfc977b4893a0`). GET `/v1/orders/{id}` reads escrow job state from the contract view and bounds evidence log scans (progress in `jobcache.sqlite`). Plugin entries in the `agentcoin` footer (including on GET `/v1/services` and `/v1/reputation/{id}`) point at `https://github.com/stos-technologies/agentcoin`. The signed agent card, ERC-8004 registration, and trust manifest were re-signed in the running `agentcoin-testnet:0.5.7` container (chain reads only, no on-chain writes). Rollback container: `agentcoin-testnet-0.5.6`. Backups: `/var/lib/agentcoin/{router.sqlite,jobcache.sqlite,jobs.json,stats.json,optouts.json}.bak-pre-0.5.7`. As of 2026-11-12 9:35 PM ET the running image is `agentcoin-testnet:0.5.8` (`sha256:2edad738c810a109fef1166443f6d4b7e21c7a9034eed18c76a2ef8d2e43cb03`). `GET /v1/stats` reports `uniqueInternalPayerAddresses` and `uniqueOutsidePayerAddresses` and lists labeled STOS-operated demo buyers from `AGENTCOIN_DEMO_BUYERS`; existing testnet buyer and deployer addresses are on `AGENTCOIN_INTERNAL_ADDRESSES` so they are excluded from the outside-payer count. Live signed agent card, ERC-8004 registration, and trust manifest were verified (not re-signed; card content unchanged). Rollback container: `agentcoin-testnet-0.5.7`. Backups: `/var/lib/agentcoin/{router.sqlite,jobcache.sqlite,jobs.json,stats.json,optouts.json}.bak-pre-0.5.8` and `/etc/agentcoin/testnet.env.bak-pre-0.5.8`. As of 2026-11-12 9:47 PM ET the running image is `agentcoin-testnet:0.5.9` (`sha256:0238fd7786636cbd7c28627480374f13b9ce48ebaaf344c8d88d9f7c43f934e6`). 402 responses on `/v1/notarize` (GET, HEAD, unpaid POST) carry a `declareDiscoveryExtension` bazaar declaration, `resource.serviceName` AgentCoin, factual tags, and `iconUrl` `https://agentcoinhq.com/icon.png`. Exact-scheme verify is also sent to the PayAI facilitator (keyless, $0 on Base Sepolia); self-hosted settle is unchanged so escrow jobs still open. Live signed agent card (3/3) and trust manifest (53/53) were verified (not re-signed; card content unchanged). PayAI `/discovery/listing-status` for `https://agentcoinhq.com/v1/notarize` returned `listed: false` with `lastWrite.reason` `resource_testnet` (the public catalog has 0 rows for `eip155:84532` and other testnets). Rollback container: `agentcoin-testnet-0.5.8`. Backups: `/var/lib/agentcoin/{router.sqlite,jobcache.sqlite,jobs.json,stats.json,optouts.json}.bak-pre-0.5.9` and `/etc/agentcoin/testnet.env.bak-pre-0.5.9`. As of 2026-11-13 1:25 AM ET the running image is `agentcoin-testnet:0.5.10` (`sha256:ccd6b961a9a483aa919648d0e759a00c41c76cb3621d51ca7eafdd0b9b8f528d`). Unpaid POST `/v1/notarize` with `{}` or an empty body returns the same 402 challenge (including the bazaar extension). `openapi.json` documents the live exact price (0.01 USDC) and pay-to, a 402 response, `info.contact.url` (the public repo, no email), and icon `https://agentcoinhq.com/icon.png`. `GET /.well-known/x402` serves the research well-known document byte-for-byte. Unused-nonce exact payments still settle via the self-hosted factory; a used nonce can be recovered from a facilitator transfer plus keeper attest. Dexter `/verify` for a stos-demo-buyer-2 EIP-3009 exact payload returned HTTP 503 `policy:price_unavailable` on both v2 `eip155:84532` and v1 `base-sepolia`; no Dexter settle was sent. Live signed agent card (3/3) and trust manifest (53/53) were verified (not re-signed). Rollback container: `agentcoin-testnet-0.5.9`. Backups: `/var/lib/agentcoin/{router.sqlite,jobcache.sqlite,jobs.json,stats.json,optouts.json}.bak-pre-0.5.10` and `/etc/agentcoin/testnet.env.bak-pre-0.5.10`. As of 2026-11-14 11:46 PM ET the running image is `agentcoin-testnet:0.5.11` (`sha256:14444a1836399d9c499c5de52dd18dd09bf6ed70ed753790d29d099efcada042`). `GET /v1/notarize/example` is free (never 402) and returns job 19's real record in the `GET /v1/notarize/{jobId}` shape with `example: true` and `sampleOf`; `?shape=post` returns the POST 200 shape. `GET /v1/notarize/schema.json` serves the response JSON Schema as RFC 8785 bytes; `accepts[].extra.responseSchemaHash` on both schemes is `sha256:1f66a3f25ebe5a9e7167a150bf6a3d3a808e0042206c5491516425821c2f4586`. The 402 carries `exampleUrl` and `responseSchemaUrl`, and the bazaar `output.example` is the job 19 POST-shape example. payTo, price, asset and network are unchanged. `/.well-known/x402` and the signed artifacts are unchanged (not re-signed). Rollback container: `agentcoin-testnet-0.5.10`. Backups: `/var/lib/agentcoin/{router.sqlite,jobcache.sqlite,jobs.json,stats.json,optouts.json}.bak-pre-0.5.11` and `/etc/agentcoin/testnet.env.bak-pre-0.5.11`. As of 2026-11-14 11:58 PM ET the running image is `agentcoin-testnet:0.5.12` (`sha256:62e71cb973d9afe2bad2c1c6bb92ef447b519f9b96d1107a48fdd6be7d10bf27`). The PAYMENT-REQUIRED header omits the bazaar `output.example` and the `agentcoin-escrow` extension (listed in its `bodyOnly` field) so all response headers stay under 6 KB (5,506 bytes measured); resource, accepts, exampleUrl and responseSchemaUrl are the same as the body, and the JSON body is unchanged. Rollback container: `agentcoin-testnet-0.5.11`. Backups: `/var/lib/agentcoin/{router.sqlite,jobcache.sqlite,jobs.json,stats.json,optouts.json}.bak-pre-0.5.12` and `/etc/agentcoin/testnet.env.bak-pre-0.5.12`. As of 2026-11-15 12:15 AM ET the running image is `agentcoin-testnet:0.5.13` (`sha256:d70143bfa41a48504221fd6f9df0186df87d185de9b3c0db16c78093f0475cf9`, commits 2d32963 da8aede, AD-009). `/etc/agentcoin/testnet.env` adds `MULTIASSET_SETTLER=0x6258D112bf27006287253424a1fa877C607B564a` (CrossCurrencySettler, Base Sepolia). The 402 appends a third `accepts[]` entry `agentcoin-swap` (pay EURC `0x8084…359F`, seller receives USDC as a JobEscrow job via the Uniswap v3 EURC/USDC 0.05% pool) after the two USDC entries, which are byte-identical to v0.5.12 (body and header). All 402 response headers 6,042 B (PAYMENT-REQUIRED 5,628 B). `GET /v1/quote?from=&to=&amount=[&side=]` serves a free FX quote; without from/to the escrow fee quote is unchanged. `/.well-known/x402`, the signed artifacts and the response schema are byte-identical (not re-signed). New contracts (deployments/base-sepolia-multiasset.json): CrossCurrencySettler `0x6258D112bf27006287253424a1fa877C607B564a`, EURC JobEscrow `0x17349D60efD6469Fd399F807c644Ce0a92798516` (registry slasher proposed; executable after 2026-11-17 12:12 AM ET; not used by the service). A first v0.5.13 attempt was rolled back at 12:12 AM ET because total 402 headers were 6,321 B; fixed in da8aede. Rollback container: `agentcoin-testnet-0.5.12`. Backups: `/var/lib/agentcoin/{router.sqlite,jobcache.sqlite,jobs.json,stats.json,optouts.json}.bak-pre-0.5.13` and `/etc/agentcoin/testnet.env.bak-pre-0.5.13`. Rollback: `docker rm -f agentcoin-testnet && cp -p /etc/agentcoin/testnet.env.bak-pre-0.5.13 /etc/agentcoin/testnet.env && docker rename agentcoin-testnet-0.5.12 agentcoin-testnet && docker start agentcoin-testnet`. As of 2026-11-15 12:22 AM ET the running image is `agentcoin-testnet:0.5.14` (`sha256:72308a7ae47eede78f6cd880cff0c582ad641fd2cc3c1af4693cfb32802cea99`, commit 55fd2c0): the PAYMENT-REQUIRED header no longer lists the agentcoin-swap entry in `bodyOnly`; all 402 response headers 5,990 B (PAYMENT-REQUIRED 5,576 B); USDC entries, `/.well-known/x402`, signed artifacts and schema byte-identical; env unchanged. Live AD-009 checks: stos-demo-buyer-1 swapped 1 test USDC for 0.982278 EURC on the Uniswap v3 0.05% pool (tx `0xa161b8a6b12c3f95820ad8efa6b2add140c8bc5f94d3a856b2f2ca05d8a169b1`), paid `/v1/notarize` with agentcoin-swap (9,883 EURC units in, 10,051 USDC units out, minOut 10,000; settle `0x6cacd23c7bb0132bc6390dfe86efb9e16810b0debe5cf8f54a038624f3ea7ec1`, job 26), and a direct settler call with an impossible minOut refunded 9,883 EURC units in the same tx with no job (`0xd72bb486e2d5a136babef10f24c8fb23c59fea67e5332433b43a5e3dd5c37e2c`, reason `Too little received`). Rollback container: `agentcoin-testnet-0.5.13`. Backups: `/var/lib/agentcoin/{router.sqlite,jobcache.sqlite,jobs.json,stats.json,optouts.json}.bak-pre-0.5.14` and `/etc/agentcoin/testnet.env.bak-pre-0.5.14`. As of 2026-11-15 8:20 AM ET the running image is `agentcoin-testnet:0.5.15` (`sha256:e7be54683a261063c0f26abfd3cc711acbb496a06a6e78410f0b6372b4271212`, commit cd60cee, built from a clean HEAD worktree): `GET /v1/notarize/{id}` carries `agentcoin.payment` for jobs that have a payment record (stored at delivery from v0.5.15; job 26, settled through the CrossCurrencySettler before v0.5.15, was rebuilt once from the `CrossCurrencySettled` event of its settle tx and marked `recordSource`); USDC-only jobs are unchanged. The PAYMENT-REQUIRED header no longer carries the agentcoin-swap entry and lists `accepts.agentcoin-swap` in `bodyOnly` (the body is unchanged); all 402 response headers 5,538 B (PAYMENT-REQUIRED 5,124 B; CI limit 6,144 − 256 = 5,888 B). USDC exact and agentcoin-escrow entries byte-identical to v0.5.14 in header and body, `/.well-known/x402` sha256 e592bf95… unchanged, signed artifacts byte-identical and verified (4/4, 3/3, 53/53; not re-signed), env unchanged, UltravioletaDAO discovery still lists the USDC route payTo. Rollback container: `agentcoin-testnet-0.5.14`. Backups: `/var/lib/agentcoin/{router.sqlite(+-wal,-shm),jobcache.sqlite,jobs.json,stats.json,optouts.json}.bak-pre-0.5.15` and `/etc/agentcoin/testnet.env.bak-pre-0.5.15`. Rollback: `docker rm -f agentcoin-testnet && cp -p /etc/agentcoin/testnet.env.bak-pre-0.5.15 /etc/agentcoin/testnet.env && docker rename agentcoin-testnet-0.5.14 agentcoin-testnet && docker start agentcoin-testnet`. Previous domain container kept as `agentcoin-testnet-0.5.3-domain-prev`. Backups: `/var/lib/agentcoin/{router.sqlite,jobs.json,stats.json}.bak-pre-0.5.4`. Rollback container: `agentcoin-testnet-0.5.3-sslip`. Backups: `/var/lib/agentcoin/{router.sqlite,jobs.json,stats.json}.bak-pre-domain` and `/etc/agentcoin/testnet.env.bak-pre-domain`.

### Original droplet deploy (2026-10-31)

Since 2026-10-31 02:23 UTC the service runs on Carter's own DigitalOcean droplet `ai-agents-01` (Ubuntu 24.04, 2 vCPU,
4 GB), which also runs other services. The change was additive only: nothing existing was stopped, restarted or
reconfigured.

| Piece | Value |
|---|---|
| Public URL | `https://agentcoinhq.com` (also `https://api.agentcoinhq.com`); `https://agentcoin.143-244-167-51.sslip.io` still works |
| TLS | Let's Encrypt via Caddy (tls-alpn-01 on :443) |
| Container | `agentcoin-testnet`, image `agentcoin-testnet:0.4.0` built from `deploy/Dockerfile.prebuilt` (context from `deploy/make-context.sh`: git-tracked files plus contract ABIs, no `.secrets`, no keys), `--restart unless-stopped`, `--network host`, listening on `127.0.0.1:8402` only, `--memory 512m --cpus 1`, log rotation 3x10 MB, runs as uid 1000 (`node`) |
| Keys | `/etc/agentcoin/testnet.env` (root:root, 0600, dir 0700), passed with `--env-file`: `AGENTCOIN_{RELAYER,PROVIDER,EVALUATOR,OPERATOR}_KEY` (throwaway testnet keys) plus `AGENTCOIN_HOSTED=1`, `AGENTCOIN_BASE_URL`. Not in the image. The deployer key is not on the server. |
| State | `/var/lib/agentcoin` (jobs, stats, opt-outs), mounted into the container |
| Reverse proxy | one added site block in `/etc/caddy/Caddyfile` (backup `Caddyfile.bak-20261031T022244Z`), `bind 143.244.167.51`, `reverse_proxy 127.0.0.1:8402`. That Caddy runs with `admin off`, so `caddy reload` and `systemctl reload` cannot work; the config was applied with `SIGUSR1` to the running Caddy, which Caddy documents as a reload from the config file. The PID did not change. |
| Firewall | unchanged (80/443 were already open) |
| Artifacts | re-signed in the running 0.5.7 container for `https://agentcoinhq.com` (`AGENTCOIN_HOSTED=1`) on 2026-11-12; previously re-signed in the 0.5.6 container with the source repository on the trust manifest, in the 0.5.5 container for the STOS organization field, and in the 0.5.3 container for the domain; originally pre-signed in the image for the sslip URL |

Only one instance may run the background verdict/finalize loop with these keys. Do not start another copy (for example
`npm run service` on another machine with the same keys) while this one is up.

To update: rebuild the context (`bash deploy/make-context.sh`), copy it to the droplet, `docker build`, then
`docker rm -f agentcoin-testnet` and the same `docker run` (see `docs/ASSUMPTIONS.md`, v0.4 hosted). To take it down:
`docker rm -f agentcoin-testnet`, then remove the site block and send `SIGUSR1` to Caddy.

### Earlier attempts from the build box (before the droplet)

The build box has HTTP(S)-proxy-only egress, so no account-free tunnel could be opened from it:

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
cd agent && AGENTCOIN_NETWORK=base-sepolia AGENTCOIN_HOSTED=1 AGENTCOIN_BASE_URL=https://agentcoin.143-244-167-51.sslip.io node scripts/sepolia-v04.mjs uri
```

Done for the droplet host: tx `0xad7c150d095570514fc0175a8d77c1ba961382daacfe2c33aae6fcd2bddaf848` (266,589 gas, 1.5995e12 wei). The operator has about 0.0000194 ETH left.

## Path 2: Render (Carter's Render account)

1. Push this repo to a Git host (needs Carter's GitHub; run the secret scan in ASSUMPTIONS first).
2. In Render, choose New → Blueprint and point it at `deploy/render.yaml`. Set the secret env vars (four keys) and
   `AGENTCOIN_BASE_URL=https://<service>.onrender.com`.
3. Free instances spin down when idle, so the first request after idle is slow. The state dir is ephemeral: stats and the
   job index reset on redeploy, but on-chain state does not.

## Verifying a deployment from outside

```bash
B=https://agentcoinhq.com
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
