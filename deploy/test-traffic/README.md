# Test-traffic marker (AD-082c)

Our own deploy checks, smokes, soaks and post-checks send `x-agentkoin-test: <key>`. The key lives only in `/etc/agentcoin/test-traffic.key` on the droplet
(mode 0600, never in a repo, never in a log) and is mounted read-only into the service container (`AGENTCOIN_TEST_TRAFFIC_KEY_FILE=/run/secrets/test-traffic.key`).
The service compares SHA-256 digests in constant time. A request with the right key is counted in `/v1/stats` `testCounts` / `testEndpoints` and in none of
`counters`, `userAgents`, `referrers`, `endpoints`, `refs`, payers. It is handled exactly like any other request (caps, refusals, responses).

- Python checkers: `PYTHONPATH=/root/ad082c/pyhook python3 ...` (sitecustomize.py patches http.client for our own hosts only)
- Shell checks: `curl() { command curl -H "x-agentkoin-test: $(cat /etc/agentcoin/test-traffic.key)" "$@"; }` (own host only)
- Node smokes inside the container: `NODE_OPTIONS=--import=/tmp/hook.mjs`
