#!/usr/bin/env bash
# PREPARED, NOT RUN. Deploy agentcoin-testnet 0.5.27 (signed job proofs: GET /v1/jobs/{id}/proof) on the droplet.
# Needs Carter's explicit approval before anyone runs it. Run as root on the droplet from the directory holding the context tarball:
#   bash deploy-0.5.27.sh /root/agentcoin-context-0.5.27.tgz <expected-context-sha256>
# Build the context locally with: bash deploy/make-context.sh /tmp/agentcoin-context-0.5.27.tgz   (git-tracked files + ABIs only; no keys)
# Scope: docker objects named agentcoin-* only. Caddy, the firewall and every other container are never touched. AGC stays OFF.
set -euo pipefail
CTX=${1:?context tarball}; WANT=${2:?expected sha256 of the tarball}
NEW=0.5.27; PREV=0.5.26
IMG=agentcoin-testnet:$NEW
LIVE=agentcoin-testnet
ROLLBACK=agentcoin-testnet-$PREV            # rollback container (the current live one, renamed)
STATE=/var/lib/agentcoin; ENVF=/etc/agentcoin/testnet.env
TS=$(date -u +%Y%m%dT%H%M%SZ)

[ "$(sha256sum "$CTX" | cut -d' ' -f1)" = "$WANT" ] || { echo "context sha256 mismatch"; exit 1; }
[ -r "$ENVF" ] || { echo "missing $ENVF"; exit 1; }
# AGC must stay off: refuse if the env file turns anything AGC on.
if grep -Eiq '^(AGENTCOIN_)?AGC[A-Z_]*=(1|true|on|yes)' "$ENVF" || grep -Eq '^AGC_FIRST=' "$ENVF"; then echo "AGC flag set in $ENVF; refusing"; exit 1; fi
docker inspect "$LIVE" >/dev/null                          # the live container exists
docker image inspect "agentcoin-testnet:$PREV" >/dev/null || true
! docker inspect "$ROLLBACK" >/dev/null 2>&1 || { echo "$ROLLBACK already exists (previous rollback); rename or remove it deliberately first"; exit 1; }

echo "== before"; curl -fsS http://127.0.0.1:8402/ | head -c 300; echo
# 1. back up state + env (copies, nothing removed)
for f in router.sqlite jobcache.sqlite jobs.json stats.json optouts.json; do [ -e "$STATE/$f" ] && cp -p "$STATE/$f" "$STATE/$f.bak-pre-$NEW"; done
cp -p "$ENVF" "$ENVF.bak-pre-$NEW"

# 2. build the new image from the context (only touches the agentcoin-testnet:$NEW tag)
B=$(mktemp -d); tar xzf "$CTX" -C "$B"
docker build -t "$IMG" "$B"; rm -rf "$B"
docker image inspect "$IMG" --format 'image {{.Id}}'

# 3. swap: stop+rename live to the rollback name (kept, not removed), start the new one with the documented flags
docker stop "$LIVE"
docker rename "$LIVE" "$ROLLBACK"
if ! docker run -d --name "$LIVE" --restart unless-stopped --network host --memory 512m --cpus 1 \
     --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 \
     --env-file "$ENVF" -v "$STATE:/var/lib/agentcoin" "$IMG"; then
  echo "start failed; rolling back"; docker rm -f "$LIVE" 2>/dev/null || true
  docker rename "$ROLLBACK" "$LIVE"; docker start "$LIVE"; exit 1
fi

# 4. health gate (bounded ~60 s); roll back automatically if it does not come up as $NEW
ok=0
for i in $(seq 1 20); do
  sleep 3
  if curl -fsS http://127.0.0.1:8402/ 2>/dev/null | grep -q "\"$NEW\""; then ok=1; break; fi
done
if [ "$ok" != 1 ]; then
  echo "health gate failed; rolling back to $ROLLBACK"
  docker rm -f "$LIVE"; docker rename "$ROLLBACK" "$LIVE"; docker start "$LIVE"; exit 1
fi
echo "== after"
curl -fsS http://127.0.0.1:8402/v1/jobs/30/proof | head -c 400; echo
curl -fsS https://agentcoinhq.com/v1/jobs/30/proof | head -c 200; echo
echo "deployed $NEW at $TS. rollback: docker rm -f $LIVE && docker rename $ROLLBACK $LIVE && docker start $LIVE"
echo "next (locally, not here): npx @agentkoin/judge-kit@testnet verify 30  (after the judge-kit publish); re-sign artifacts is NOT needed (content unchanged)."
