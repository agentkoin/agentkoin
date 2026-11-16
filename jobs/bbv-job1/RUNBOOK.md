# bbv-job1 runbook (Base Sepolia only, $0 real money)

First job with independent evaluator babyblueviper1 (`0xB87b0d6AD3B17A8a1795d6640317c7997140d140`) on the USDC JobEscrow.

Do **not** push, do **not** post on GitHub, do **not** print keys, do **not** touch Caddy or non-`agentcoin-*` services. AGC stays off.

Required order: (1) POST criteria, (2) approve + createAndFund, (3) deploy deliverable, (4) Research tells them the URL (Developer does not post).

`submit(jobId, deliverableHash)` is **not** part of this run. The evaluator can only call `verdict` after the provider submits. `evalWindow` is 3600 seconds after submit, so submit must be coordinated with telling them; do not submit until that is planned.

## Addresses and amounts

| item | value |
|---|---|
| chain | Base Sepolia, 84532 |
| USDC JobEscrow | `0x4EaF6d09F8C22980Bb16E719779ACe73A7b1CB3D` |
| USDC | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` (6 decimals) |
| Registry | `0x30576DE005df028D1947C56dEcc85a2a5612036a` |
| Client (deployer) | `0x78e2C0164A80F3e337AE17e3bA4b8EA2C0Fa488e` |
| Provider | `0x745528C4E0CBdA5759175A660da06d0aaA72db7F` |
| Evaluator | `0xB87b0d6AD3B17A8a1795d6640317c7997140d140` |
| Amount | `1000000` (1 test USDC) |
| Deadline | live timestamp + 604800 (7 days) |
| Proposed specHash | `0xd2443e89c9b17a10111f68c6c649698bc41e65c67798e0de7d03cdc3502c4dec` (SHA-256 of `criteria.json` bytes, RFC 8785 JCS) |
| Deliverable URL | https://agentcoinhq.com/jobs/1/deliverable.json |
| Deliverable sha256 | `0786f6717ad3cd64b283f12cd04603955ed5045fd02bc1681719a5f6e6df244a` (308 bytes, no trailing newline) |

On-chain `specHash` is the 32-byte SHA-256 of the criteria document. OpenAPI: `POST /work-acceptance/criteria` returns `criteria_id` as that sha256. **Live funding must use the `criteria_id` returned by the POST if it differs from the proposed hash.**

`createAndFund(provider, evaluator, amount, deadline, specHash)` is used (one tx) instead of separate `createJob` + `fund` to save deployer ETH.

## 0. Fork dry-run (already done, no broadcast)

```bash
export PATH="$HOME/.foundry/bin:$PATH"
bash /workspace/agentcoin/jobs/bbv-job1/fork-dry-run.sh
# result: jobs/bbv-job1/fork-dry-run.json
```

Fork of block ~59552900: evaluator `isActive=true`, `jobCount=28`, job id **29**, both txs status 0x1. Gas used: approve 55437, createAndFund 301538 (total 356975). Live balances at dry-run: 0.000102317336482043 ETH, 1.537 USDC. Conservative gas cost at then-current gas price × 2: ~0.00000431 ETH. Enough ETH and USDC.

## 1. Commit criteria (free POST, before funding)

```bash
cd /workspace/agentcoin
curl -sS -D jobs/bbv-job1/criteria-commit-response.headers \
  -o jobs/bbv-job1/criteria-commit-response.json \
  -X POST https://api.babyblueviper.com/work-acceptance/criteria \
  -H 'content-type: application/json' \
  --data-binary @jobs/bbv-job1/criteria-commit-request.json
# confirm HTTP 200, save the full body, record criteria_id
python3 - <<'PY'
import json
from pathlib import Path
p=Path("jobs/bbv-job1/criteria-commit-response.json")
print(p.read_text()[:2000])
body=json.loads(p.read_text())
print("keys", list(body) if isinstance(body, dict) else type(body))
PY
```

Body schema (OpenAPI `CriteriaCommit`, GET-only docs): JSON object with `criteria` (the document `{criteria_set, version, criteria:[{id, requirement, required?, title?}]}` as I-JSON / RFC 7493) and optional `sha256` / `terms_ref`. We send the document, not sha256-only, so they can shape-check before timestamping.

If this POST fails, **stop**. Do not fund.

## 2. Broadcast approve + createAndFund (Base Sepolia only)

Re-check balances, gas, `isActive`, and `jobCount` immediately before sending. Use the POST's `criteria_id` as `specHash`.

```bash
cd /workspace/agentcoin/agent
CONFIRM=1 AGENTCOIN_NETWORK=base-sepolia node ../jobs/bbv-job1/live-fund.mjs
```

The script never prints the key. It writes `jobs/bbv-job1/live-fund.json` with job id and tx hashes. If ETH/USDC/gas looks short, or chainId is not 84532, it exits without sending.

Separate calldata form (for reference; live uses the script):

```bash
# deadline = now+604800; SPECHASH=0x + criteria_id
cast calldata "approve(address,uint256)" \
  0x4EaF6d09F8C22980Bb16E719779ACe73A7b1CB3D 1000000
cast calldata "createAndFund(address,address,uint256,uint64,bytes32)" \
  0x745528C4E0CBdA5759175A660da06d0aaA72db7F \
  0xB87b0d6AD3B17A8a1795d6640317c7997140d140 \
  1000000 "$DEADLINE" "$SPECHASH"
```

If the broadcast fails, **stop**. Do not deploy.

## 3. Deploy deliverable (v0.5.22, AGC off)

New path only: `GET/HEAD /jobs/1/deliverable.json`. VERSION becomes 0.5.22 (JSON index and MCP card version strings change). 402 headers, signed agent card, registration, jwks, and brand.json must stay byte-identical to the pre-deploy baseline in `jobs/bbv-job1/pre-deploy-baseline/`.

On the box (commit must already include the route and `agent/static/jobs/1/deliverable.json`; `make-context.sh` uses `git ls-files`):

```bash
cd /workspace/agentcoin
bash deploy/make-context.sh /tmp/agentcoin-context-0.5.22.tgz
node /workspace/sshtool/run.mjs put /tmp/agentcoin-context-0.5.22.tgz /root/agentcoin-context-0.5.22.tgz
```

On the droplet, **agentcoin-* only**, never Caddy, never host-wide prune:

```bash
set -euo pipefail
# backups
for f in router.sqlite jobcache.sqlite jobs.json stats.json optouts.json; do
  [ -f /var/lib/agentcoin/$f ] && cp -a /var/lib/agentcoin/$f /var/lib/agentcoin/$f.bak-pre-0.5.22
done
cp -a /etc/agentcoin/testnet.env /etc/agentcoin/testnet.env.bak-pre-0.5.22
# confirm AGC still off
if grep -E '^AGC_' /etc/agentcoin/testnet.env; then echo "AGC env present; refusing"; exit 1; fi
# build
rm -rf /root/agentcoin-build-0.5.22
mkdir /root/agentcoin-build-0.5.22
tar xzf /root/agentcoin-context-0.5.22.tgz -C /root/agentcoin-build-0.5.22
docker build -t agentcoin-testnet:0.5.22 /root/agentcoin-build-0.5.22
# swap: keep 0.5.21 as rollback
docker stop agentcoin-testnet
docker rename agentcoin-testnet agentcoin-testnet-0.5.21
docker run -d --name agentcoin-testnet --restart unless-stopped --network host \
  --env-file /etc/agentcoin/testnet.env \
  -v /var/lib/agentcoin:/var/lib/agentcoin \
  agentcoin-testnet:0.5.22
# wait for health
sleep 3
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8402/healthz
```

Do not add `AGC_*` to the env file or the `docker run`.

## 4. Verify (or roll back)

From the box:

```bash
B=https://agentcoinhq.com
curl -sS -D /tmp/deliv.h -o /tmp/deliv.json "$B/jobs/1/deliverable.json"
python3 - <<'PY'
import hashlib, pathlib
b=pathlib.Path("/tmp/deliv.json").read_bytes()
assert hashlib.sha256(b).hexdigest()=="0786f6717ad3cd64b283f12cd04603955ed5045fd02bc1681719a5f6e6df244a", hashlib.sha256(b).hexdigest()
print("deliverable sha256 ok", len(b))
PY
# 402 headers must stay 5554 B and match the baseline
curl -sS -D /tmp/402.h -o /tmp/402.body -X POST "$B/v1/notarize" -H 'content-type: application/json' -d '{"data":"x"}'
# compare body + selected signed files to jobs/bbv-job1/pre-deploy-baseline
```

Rollback (keeps 0.5.21 image and the renamed container):

```bash
docker rm -f agentcoin-testnet && docker rename agentcoin-testnet-0.5.21 agentcoin-testnet && docker start agentcoin-testnet
# restore env only if it was changed (it should not have been):
# cp -a /etc/agentcoin/testnet.env.bak-pre-0.5.22 /etc/agentcoin/testnet.env
```

## 5. Not in this run

- `JobEscrow.submit` from the provider (needed before they can `verdict`; 1-hour evalWindow).
- Any GitHub comment; send criteria response, job id, funding txs, and deliverable URL to AgentCoin Research.
- Re-signing, npm/PyPI, AGC on, Caddy, host-wide docker prune.


## Live results (Nov 16, 2026, ~7:39 AM ET)

- Criteria POST HTTP 200, `existing: false`, `document_given: true`.
  `criteria_id` = `d2443e89c9b17a10111f68c6c649698bc41e65c67798e0de7d03cdc3502c4dec` (matches `criteria.json` sha256).
  Committed at 7:37:19 AM ET. Fetch: https://api.babyblueviper.com/work-acceptance/criteria/d2443e89c9b17a10111f68c6c649698bc41e65c67798e0de7d03cdc3502c4dec
  Full body: `criteria-commit-response.json`.
- Job id **29** on USDC JobEscrow, state Funded, deadline 7:37:51 AM ET on Nov 23, 2026.
  Approve: https://sepolia.basescan.org/tx/0x386196d5ff057d3a85e33a79b4c5663a34cea8561935d327ea637c0ff6dc25b0 (block 59554014, gas 55437)
  createAndFund: https://sepolia.basescan.org/tx/0xe11fa7544fdba18c994f101c8f6a1527a9b34595a89909f1e96b6116a24e0360 (block 59554017, gas 301538)
  `specHash` = the criteria_id above.
- Deliverable live at https://agentcoinhq.com/jobs/1/deliverable.json (HTTP 200, content-type application/json, sha256 match).
- Version 0.5.22, image `sha256:5c81c91a86534923e115c73760d06f852838adb4683427664da3524dfc9da25f`.
  Rollback: `docker rm -f agentcoin-testnet && docker rename agentcoin-testnet-0.5.21 agentcoin-testnet && docker start agentcoin-testnet`.
- Deployer balances after funding: 0.000099740794118908 ETH, 0.537 USDC.
- `submit()` was not sent. Live fund runner: `agent/scripts/bbv-job1-live-fund.mjs` (needs `CONFIRM=1 AGENTCOIN_NETWORK=base-sepolia`).
