#!/bin/bash
# AD-045b: babyblueviper1 second canary (request cr_ad045bbv2b87b0d6, evaluator 0xB87b...d140) on Base Sepolia only.
# Run by agentcoin-canary-ad045b.timer every 10 min until 2026-11-30T23:59Z. Each tick = ONE canary-one.mjs attempt:
# exit 2 (e.g. evaluator not yet isActive) -> wait for next tick; 0 -> done; 3 -> fatal. On done/fatal/expiry the timer
# disables itself and the client key is deleted. Touches only agentcoin-testnet (docker exec) and agentcoin-* paths.
# Usage: agentcoin-canary-ad045.sh [live|dry]
set -u
REQ=cr_ad045bbv2b87b0d6
MODE=${1:-live}
DIR=/var/lib/agentcoin-canary; LOG=/var/log/agentcoin-canary/ad045b.log
RES=$DIR/babyblueviper1-2.result.json; LAST=$DIR/babyblueviper1-2.last-attempt.json
KEY=/etc/agentcoin/testnet-canary-client.key; SRC=/root/agentcoin-ad045b/canary-one.mjs
SPEC=0x540f773e8d1dc5a30c571d1a62b3079fba40fd04ee0ed5e5f6d578598ec40a11
XFER=0x7f1869c7970ed2c7b39d2371e0fc3fa809bedb03693d6056c1210f20357f1961
STOP=$(date -u -d '2026-11-30T23:59:00Z' +%s)
mkdir -p "$DIR" /var/log/agentcoin-canary
log(){ echo "$(date -u +%FT%TZ) $*" >> "$LOG"; }
finish(){ # $1 = reason
  [ -f "$KEY" ] && { shred -u "$KEY" 2>/dev/null || rm -f "$KEY"; }
  systemctl disable --now agentcoin-canary-ad045b.timer >/dev/null 2>&1
  log "FINISH ($1): key removed=$([ -f "$KEY" ] && echo no || echo yes), timer disabled"
}
if [ "$MODE" = live ]; then
  if [ -f "$RES" ] && grep -q '"phase":"done"' "$RES" && grep -q '"ok":true' "$RES"; then log "already done"; finish already-done; exit 0; fi
  if [ "$(date -u +%s)" -ge "$STOP" ]; then log "EXPIRED: evaluator never became active before 2026-11-30T23:59Z"; finish expired; exit 0; fi
  [ -f "$KEY" ] || { log "no client key at $KEY; cannot run"; exit 1; }
fi
docker cp "$SRC" agentcoin-testnet:/app/agent/scripts/canary-one.mjs >/dev/null 2>&1 || log "docker cp failed"
if [ "$MODE" = live ]; then
  line=$(docker exec -i -w /app/agent agentcoin-testnet node scripts/canary-one.mjs --request "$REQ" --live --deadline-seconds 86400 < "$KEY" 2>&1); rc=$?
else
  line=$(docker exec -w /app/agent agentcoin-testnet node scripts/canary-one.mjs --request "$REQ" --deadline-seconds 86400 2>&1); rc=$?
fi
line=$(printf '%s\n' "$line" | tail -1)
log "mode=$MODE rc=$rc $line"
if [ "$MODE" != live ]; then echo "$line" > "$DIR/babyblueviper1-2.dryrun.json"; exit $rc; fi
echo "$line" > "$LAST"
if [ "$rc" = 0 ]; then
  python3 - "$line" "$RES" "$SPEC" "$XFER" <<'PY'
import json,sys
o=json.loads(sys.argv[1]); o["specHash"]=sys.argv[3]; o["prevJob43TimeoutReleaseTx"]=sys.argv[4]; o["specDigestNote"]="sha256(JCS(agentkoin-canary/v1 spec for cr_ad045bbv2b87b0d6))"
json.dump(o,open(sys.argv[2],"w"))
PY
  log "DONE"; finish done; exit 0
fi
if [ "$rc" = 3 ]; then cp "$LAST" "$RES"; log "FATAL; stopping"; finish fatal; exit 1; fi
exit 0   # rc 2 (retryable): next timer tick tries again
