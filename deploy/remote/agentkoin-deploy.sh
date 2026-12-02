#!/bin/bash
# agentkoin-deploy: the ONLY command the CI deploy key may run on the droplet (SSH forced command).
# Install (root-owned, not writable by the deploy user): /usr/local/sbin/agentkoin-deploy  mode 0755  owner root:root
# See docs/DEPLOY.md. It swaps ONLY the containers agentcoin-mainnet / agentcoin-testnet and the images/tags
# agentcoin-mainnet:* / agentcoin-testnet:*. It never touches any other container, image, volume or service
# (no prune, no host-wide docker commands, no Caddy, no logging config).
#
# authorized_keys:  command="/usr/local/sbin/agentkoin-deploy --allow testnet",restrict,no-pty,... ssh-ed25519 AAAA...
# Client command (SSH_ORIGINAL_COMMAND), validated word by word:
#   deploy <testnet|mainnet> <tag> [dry-run]   build context tarball (tgz) is read from stdin
#   rollback <testnet|mainnet> [dry-run]       restore the newest stopped agentcoin-<net>-pre-* container
#   status <testnet|mainnet>                   read-only: running image + /healthz status code
# Exit codes: 0 ok, 1 deploy failed and was rolled back, 2 refused (bad input / not allowed), 3 could not swap.
set -uo pipefail
umask 077

# ---- config (production values; overridable ONLY when AGENTKOIN_DEPLOY_TEST=1, used by the test suite) ----
TESTMODE=${AGENTKOIN_DEPLOY_TEST:-0}
if [ "$TESTMODE" = 1 ]; then
  WORKROOT=${AGENTKOIN_WORKROOT:-/tmp/agentkoin-deploy}
  LOCKFILE=${AGENTKOIN_LOCKFILE:-/tmp/agentkoin-deploy.lock}
  HEALTH_SECS=${AGENTKOIN_HEALTH_SECS:-3}
  SETTLE_SECS=${AGENTKOIN_SETTLE_SECS:-0}
  ENVDIR=${AGENTKOIN_ENVDIR:-/etc/agentcoin}
else
  PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; export PATH
  WORKROOT=/var/tmp/agentkoin-deploy
  LOCKFILE=/run/lock/agentkoin-deploy.lock
  HEALTH_SECS=90
  SETTLE_SECS=8
  ENVDIR=/etc/agentcoin
fi
MAX_CTX_BYTES=$((300 * 1024 * 1024))

die() { echo "agentkoin-deploy: $*" >&2; exit "${2:-2}"; }

# ---- name guards: every container/image this script touches must pass one of these ----
assert_container() {
  [[ "$1" =~ ^agentcoin-(mainnet|testnet)(-(pre|rolledback)-[A-Za-z0-9._-]+)?$ ]] || die "refusing container name '$1' (only agentcoin-mainnet/agentcoin-testnet and their agentcoin-<net>-pre-* / -rolledback-* fallbacks)"
}
assert_image() {
  [[ "$1" =~ ^agentcoin-(mainnet|testnet):[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ ]] || die "refusing image reference '$1' (only agentcoin-mainnet:<tag> / agentcoin-testnet:<tag>)"
}
valid_net() { [ "$1" = mainnet ] || [ "$1" = testnet ]; }
valid_tag() { [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]]; }

# Sourced by tests to exercise the guards without running anything.
if [ "${AGENTKOIN_DEPLOY_SOURCE_ONLY:-0}" = 1 ]; then return 0 2>/dev/null || exit 0; fi

# ---- arguments from authorized_keys (own options) and the client command ----
ALLOW=""
while [ $# -gt 0 ]; do
  case "$1" in
    --allow) [ $# -ge 2 ] || die "--allow needs a value"; ALLOW=$2; shift 2 ;;
    --) shift; break ;;
    *) break ;;
  esac
done
[ -n "$ALLOW" ] || die "no --allow <network[,network]> configured for this key"
[[ "$ALLOW" =~ ^(mainnet|testnet)(,(mainnet|testnet))?$ ]] || die "bad --allow value"

RAW=${SSH_ORIGINAL_COMMAND:-$*}
[[ "$RAW" =~ ^[A-Za-z0-9._\ -]{1,200}$ ]] || die "command contains characters that are not allowed"
read -r -a WORDS <<<"$RAW"
CMD=${WORDS[0]:-}
NET=${WORDS[1]:-}
valid_net "$NET" || die "usage: deploy <testnet|mainnet> <tag> [dry-run] | rollback <net> [dry-run] | status <net>"
case ",$ALLOW," in *",$NET,"*) ;; *) die "this key is not allowed to touch $NET" ;; esac

# Non-root deploy user: re-exec through sudo with the already validated words (root script re-validates everything).
if [ "$(id -u)" != 0 ] && [ "$TESTMODE" != 1 ]; then
  exec sudo -n /usr/local/sbin/agentkoin-deploy --allow "$ALLOW" -- "${WORDS[@]}"
fi

# Redact anything that looks like a private key / 32-byte hex secret from our own output.
if [ "$TESTMODE" != 1 ]; then exec > >(sed -u -E 's/0x[0-9a-fA-F]{64}/0x<redacted>/g') 2>&1; fi

exec 9>"$LOCKFILE" || die "cannot open lock file"
flock -n 9 || die "another agentkoin deploy is running"
mkdir -p "$WORKROOT" || die "cannot create work dir"
audit() { [ "$TESTMODE" = 1 ] || { command -v logger >/dev/null 2>&1 && logger -t agentkoin-deploy -- "$*"; }; return 0; }

if [ "$NET" = mainnet ]; then
  NAME=agentcoin-mainnet; BASE=${AGENTKOIN_BASE:-http://127.0.0.1:8403}
else
  NAME=agentcoin-testnet; BASE=${AGENTKOIN_BASE:-http://127.0.0.1:8402}
fi
[ "$TESTMODE" = 1 ] || BASE=$([ "$NET" = mainnet ] && echo http://127.0.0.1:8403 || echo http://127.0.0.1:8402)
assert_container "$NAME"

run_container() { # $1 = image
  assert_image "$1"
  if [ "$NET" = mainnet ]; then
    docker run -d --name "$NAME" --restart unless-stopped --network host --env-file "$ENVDIR/mainnet.env" \
      -e AGENTCOIN_NETWORK=base -e SERVICE_PORT=8403 -e SERVICE_HOST=127.0.0.1 -e SERVICE_STATE_DIR=/var/lib/agentcoin-mainnet \
      -v /var/lib/agentcoin-mainnet:/var/lib/agentcoin-mainnet "$1" >/dev/null
  else
    docker run -d --name "$NAME" --restart unless-stopped --network host --env-file "$ENVDIR/testnet.env" \
      -v /var/lib/agentcoin:/var/lib/agentcoin "$1" >/dev/null
  fi
}

wait_healthz() {
  local i
  for i in $(seq 1 "$HEALTH_SECS"); do
    [ "$(curl -s -o /dev/null -m 5 -w '%{http_code}' "$BASE/healthz")" = 200 ] && { echo "healthz 200 after ${i}s"; return 0; }
    sleep 1
  done
  return 1
}

# Health checks come from deploy/health-checks.<net>.tsv inside the release being deployed (data only, strictly parsed):
#   METHOD<TAB>PATH<TAB>STATUS[<TAB>KIND<TAB>NEEDLE[<TAB>ACCEPT]]    KIND = has | lacks | lacks-i | jsoneq
check_file_ok() {
  local f=$1 line n=0 m p s k nd a
  [ -r "$f" ] || return 1
  while IFS=$'\t' read -r m p s k nd a || [ -n "${m:-}" ]; do
    [ -z "${m:-}" ] && continue; [[ "$m" == \#* ]] && continue
    n=$((n + 1))
    [[ "$m" =~ ^(GET|POST)$ ]] || return 1
    [[ "$p" =~ ^/[A-Za-z0-9._~/%-]*$ ]] || return 1
    [[ "${s:-}" =~ ^[1-5][0-9][0-9]$ ]] || return 1
    if [ -n "${k:-}" ]; then
      [[ "$k" =~ ^(has|lacks|lacks-i|jsoneq)$ ]] || return 1
      [ -n "${nd:-}" ] || return 1
    fi
    [[ -z "${a:-}" || "$a" =~ ^[A-Za-z0-9/+.*-]+$ ]] || return 1
  done <"$f"
  [ "$n" -gt 0 ]
}
run_checks() { # $1 = tsv file; prints one line per check; non-zero on first failure
  local f=$1 m p s k nd a code body="$WORKROOT/body.$$" hdr
  while IFS=$'\t' read -r m p s k nd a || [ -n "${m:-}" ]; do
    [ -z "${m:-}" ] && continue; [[ "$m" == \#* ]] && continue
    local args=(-s -m 30 -o "$body" -w '%{http_code}' -X "$m")
    [ -n "${a:-}" ] && args+=(-H "accept: $a")
    [ "$m" = POST ] && args+=(-H 'content-type: application/json' -d '{}')
    code=$(curl "${args[@]}" "$BASE$p")
    echo "$m $p $code"
    [ "$code" = "$s" ] || { echo "  expected $s"; rm -f "$body"; return 1; }
    case "${k:-}" in
      has)     grep -qF -- "$nd" "$body" || { echo "  missing expected text"; rm -f "$body"; return 1; } ;;
      lacks)   grep -qF -- "$nd" "$body" && { echo "  contains forbidden text"; rm -f "$body"; return 1; } ;;
      lacks-i) grep -qiE -- "$nd" "$body" && { echo "  contains forbidden text"; rm -f "$body"; return 1; } ;;
      jsoneq)  python3 -c 'import json,sys
d=json.load(open(sys.argv[1])); path,want=sys.argv[2].split("=",1)
for part in path.split("."): d=d[int(part)] if isinstance(d,list) else d[part]
assert str(d)==want' "$body" "$nd" || { echo "  json check failed"; rm -f "$body"; return 1; } ;;
    esac
  done <"$f"
  rm -f "$body"
  return 0
}

# Put the stopped fallback container back as the live one. $1 = fallback container, $2 = reason.
restore_fallback() {
  local rb=$1 why=$2
  assert_container "$rb"
  echo "FAILED ($why): restoring $rb as $NAME"
  docker logs --tail 20 "$NAME" 2>&1 | sed -E 's/0x[0-9a-fA-F]{64}/0x<redacted>/g' || true
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker rename "$rb" "$NAME" || return 1
  docker update --restart unless-stopped "$NAME" >/dev/null
  docker start "$NAME" >/dev/null
  sleep "$SETTLE_SECS"
  echo "restored; healthz $(curl -s -o /dev/null -m 5 -w '%{http_code}' "$BASE/healthz")"
}

DRY=0
case "$CMD" in
status)
  [ "${#WORDS[@]}" -eq 2 ] || die "usage: status <net>"
  echo "container: $(docker ps -a --filter "name=^$NAME\$" --format '{{.Names}} {{.Image}} {{.Status}}')"
  echo "healthz: $(curl -s -o /dev/null -m 5 -w '%{http_code}' "$BASE/healthz")"
  exit 0 ;;

rollback)
  [ "${#WORDS[@]}" -le 3 ] || die "usage: rollback <net> [dry-run]"
  [ "${WORDS[2]:-}" = dry-run ] && DRY=1
  [ -z "${WORDS[2]:-}" ] || [ "$DRY" = 1 ] || die "usage: rollback <net> [dry-run]"
  RB=$(docker ps -a --filter "name=^$NAME-pre-" --format '{{.Names}}' | awk -F- '{print $NF" "$0}' | sort | tail -1 | cut -d' ' -f2)
  [ -n "$RB" ] || die "no $NAME-pre-* fallback container found" 3
  assert_container "$RB"
  echo "rollback target: $RB"
  [ "$DRY" = 1 ] && { echo "dry-run: nothing changed"; exit 0; }
  TS=$(date -u +%Y%m%dT%H%M%SZ); BAD="$NAME-rolledback-$TS"; assert_container "$BAD"
  audit "rollback $NET to $RB"
  docker stop "$NAME" >/dev/null && docker rename "$NAME" "$BAD" && docker update --restart no "$BAD" >/dev/null || { docker start "$NAME" >/dev/null 2>&1; die "could not set aside the live container" 3; }
  docker rename "$RB" "$NAME" && docker update --restart unless-stopped "$NAME" >/dev/null && docker start "$NAME" >/dev/null || { docker rename "$BAD" "$NAME" 2>/dev/null; docker start "$NAME" >/dev/null 2>&1; die "could not start the fallback" 3; }
  if wait_healthz; then echo "ROLLBACK_OK ($NAME is back on the previous container; set-aside container: $BAD)"; audit "rollback $NET ok"; exit 0; fi
  echo "healthz failed after rollback; putting the previous live container back"
  docker stop "$NAME" >/dev/null 2>&1; docker rename "$NAME" "$RB" 2>/dev/null; docker rename "$BAD" "$NAME" && docker update --restart unless-stopped "$NAME" >/dev/null && docker start "$NAME" >/dev/null
  exit 1 ;;

deploy)
  TAG=${WORDS[2]:-}
  valid_tag "$TAG" || die "usage: deploy <net> <tag> [dry-run] (tag: letters, digits, . _ -)"
  [ "${#WORDS[@]}" -le 4 ] || die "usage: deploy <net> <tag> [dry-run]"
  [ "${WORDS[3]:-}" = dry-run ] && DRY=1
  [ -z "${WORDS[3]:-}" ] || [ "$DRY" = 1 ] || die "usage: deploy <net> <tag> [dry-run]"
  IMG="$NAME:$TAG"; ROLLBACK_IMG="$NAME:pre-$TAG-rollback"
  assert_image "$IMG"; assert_image "$ROLLBACK_IMG"
  TS=$(date -u +%Y%m%dT%H%M%SZ); RB="$NAME-pre-$TAG-$TS"; assert_container "$RB"

  CTX=$(mktemp -d "$WORKROOT/ctx.XXXXXXXX") || die "cannot create context dir"
  trap 'rm -rf "$CTX" "$WORKROOT/body.$$"' EXIT
  head -c $((MAX_CTX_BYTES + 1)) >"$CTX/ctx.tgz"
  SZ=$(stat -c %s "$CTX/ctx.tgz")
  [ "$SZ" -gt 0 ] || die "empty build context on stdin"
  [ "$SZ" -le "$MAX_CTX_BYTES" ] || die "build context larger than $MAX_CTX_BYTES bytes"
  LIST=$(tar -tvzf "$CTX/ctx.tgz" 2>/dev/null) || die "build context is not a readable tar.gz"
  # no absolute paths, no .. components, no links leaving the tree, no secrets
  if tar -tzf "$CTX/ctx.tgz" | grep -E '(^|/)\.\.(/|$)|^/' >/dev/null; then die "build context has unsafe paths"; fi
  if printf '%s\n' "$LIST" | grep -E '^[lh]' | grep -E -- '(-> |link to )(/|.*\.\.)' >/dev/null; then die "build context has links leaving the tree"; fi
  if tar -tzf "$CTX/ctx.tgz" | grep -E '(^|/)(\.secrets|\.keys|\.env[^/]*|[^/]*\.pem|id_[a-z0-9]+)(/|$)' | grep -v '\.example$' >/dev/null; then die "build context contains secret-looking files"; fi
  mkdir "$CTX/src" && tar -xzf "$CTX/ctx.tgz" -C "$CTX/src" --no-same-owner --no-same-permissions || die "cannot extract build context"
  [ -f "$CTX/src/Dockerfile" ] || die "build context has no Dockerfile at its root"
  [ -f "$CTX/src/agent/service/app.mjs" ] || die "build context has no agent/service/app.mjs"
  CHECKS="$CTX/src/deploy/health-checks.$NET.tsv"
  check_file_ok "$CHECKS" || die "missing or malformed deploy/health-checks.$NET.tsv in the build context"
  [ -r "$ENVDIR/$NET.env" ] || die "$ENVDIR/$NET.env is not readable" 

  OLD=$(docker ps --filter "name=^$NAME\$" --format '{{.Image}}')
  echo "deploy $NET: tag $TAG, context ${SZ} bytes, old image ${OLD:-none}"
  [ -n "$OLD" ] || die "no running $NAME container to swap (this script only swaps an existing one)"
  [[ "$OLD" == "$NAME":* ]] || die "running $NAME uses unexpected image '$OLD'"
  echo "checks to run after the swap: $(grep -vcE '^(#|$)' "$CHECKS")"
  if [ "$DRY" = 1 ]; then
    echo "dry-run: would build $IMG, tag $OLD as $ROLLBACK_IMG, swap $NAME (fallback $RB), run checks, roll back on failure"
    echo "dry-run: nothing changed"; exit 0
  fi

  audit "deploy $NET $TAG start (old $OLD)"
  docker build -q -t "$IMG" "$CTX/src" >/dev/null || die "docker build failed; $NAME untouched" 1
  docker tag "$OLD" "$ROLLBACK_IMG" || die "could not tag rollback image; $NAME untouched" 3
  if ! { docker stop "$NAME" >/dev/null && docker rename "$NAME" "$RB" && docker update --restart no "$RB" >/dev/null; }; then
    docker rename "$RB" "$NAME" 2>/dev/null; docker update --restart unless-stopped "$NAME" >/dev/null 2>&1; docker start "$NAME" >/dev/null 2>&1
    die "could not swap the container; attempted to leave $NAME running" 3
  fi
  fail() { audit "deploy $NET $TAG FAILED ($1), rolled back"; restore_fallback "$RB" "$1"; exit 1; }
  run_container "$IMG" || fail "docker run"
  wait_healthz || fail healthz
  run_checks "$CHECKS" || fail checks
  echo "DEPLOY_OK $NAME ($IMG); fallback container $RB ($OLD); rollback image $ROLLBACK_IMG"
  audit "deploy $NET $TAG ok"
  exit 0 ;;

*) die "unknown command '$CMD'" ;;
esac
