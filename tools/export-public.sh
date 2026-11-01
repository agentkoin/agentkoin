#!/usr/bin/env bash
# Export the public client side (plugins + client libraries) into a separate repo with its own history.
# Allowlist-based: only paths listed in ALLOW are copied, only git-tracked files, minus DENY patterns.
# Never adds remotes, pushes, or commits. Re-run to resync: tracked content in DEST is replaced.
# usage: tools/export-public.sh [dest]   (default /workspace/agentcoin-public)
set -euo pipefail
SRC="$(cd "$(dirname "$0")/.." && pwd)"
DEST="${1:-/workspace/agentcoin-public}"
TPL="$SRC/tools/public-export"
case "$DEST" in "$SRC"|"$SRC"/*) echo "refusing: dest inside private repo" >&2; exit 1;; esac

# Paths relative to integrations/ (copied to the repo root).
ALLOW=(
  package.json package-lock.json tsconfig.base.json
  core-ts agentkit x402-fetch x402-escrow-hint langchain-js openai-agents-js vercel-ai mcp
  examples scripts
  python/pytest.ini python/agentcoin-core python/crewai-agentcoin python/langchain-agentcoin python/openai-agents-agentcoin
)
DENY_RE='(^|/)(node_modules|\.venv|dist|out|__pycache__|\.pytest_cache|\.secrets)(/|$)|\.(key|pem|env|tsbuildinfo|pyc)$|\.local\.json$|(^|/)\.env'

mkdir -p "$DEST"
if [ -d "$DEST/.git" ]; then
  if [ -n "$(git -C "$DEST" remote)" ]; then echo "note: dest has a remote; this script never pushes" >&2; fi
  git -C "$DEST" ls-files -z | (cd "$DEST" && xargs -0 -r rm -f)
else
  git -C "$DEST" init -q -b main
fi

cd "$SRC/integrations"
n=0
while IFS= read -r -d '' f; do
  [[ "$f" =~ $DENY_RE ]] && continue
  [ -f "$f" ] || continue
  mkdir -p "$DEST/$(dirname "$f")"; cp -p "$f" "$DEST/$f"; n=$((n+1))
done < <(git ls-files -z -- "${ALLOW[@]}")
echo "copied $n files"

cp "$TPL/README.md" "$DEST/README.md"; cp "$TPL/LICENSE" "$DEST/LICENSE"; cp "$TPL/NOTICE" "$DEST/NOTICE"; cp "$TPL/gitignore" "$DEST/.gitignore"

# Public subset of the deployment record: addresses and parameters only (no deployer, keeper, tx or operator fields).
mkdir -p "$DEST/deployments"
node -e '
const d = require(process.argv[1]);
const o = { network: d.network, chainId: d.chainId, usdc: { address: d.usdc.address, kind: d.usdc.kind },
  params: d.params, contracts: Object.fromEntries(Object.entries(d.contracts).map(([k, v]) => [k, { address: v.address }])) };
process.stdout.write(JSON.stringify(o, null, 2) + "\n");' "$SRC/deployments/base-sepolia.json" > "$DEST/deployments/base-sepolia.json"

cd "$DEST"
# patch FILE OLD NEW: literal replace, fails if OLD is absent (detects upstream drift).
patch() { node -e '
const fs = require("fs"); const [f, a, b] = process.argv.slice(1); const s = fs.readFileSync(f, "utf8");
if (!s.includes(a)) { console.error("patch miss: " + f + " :: " + a); process.exit(3); }
fs.writeFileSync(f, s.split(a).join(b));' "$@"; }
patch x402-escrow-hint/test/hint.test.mjs 'path.resolve(here, "../../..")' 'path.resolve(here, "../..")'
patch x402-escrow-hint/test/hint.test.mjs '"integrations/python/.venv/bin/python"' '"python/.venv/bin/python"'
patch examples/run-live.sh 'examples/run-live.sh ../.secrets/testnet-buyer.key examples/langchain_py.py' 'examples/run-live.sh ~/my-base-sepolia-test-key.txt examples/langchain_py.py'
patch core-ts/src/constants.ts 'in the AgentCoin repo' 'in the AgentCoin router repo (deployments/base-sepolia.json here is a public subset)'
for f in $(git ls-files -o --exclude-standard -- '*README.md' ; git ls-files -- '*README.md'); do
  [ "$f" = README.md ] && continue
  node -e 'const fs=require("fs");const f=process.argv[1];let s=fs.readFileSync(f,"utf8");s=s.split("./integrations/").join("./").split("integrations/out/").join("out/ (git-ignored)");fs.writeFileSync(f,s)' "$f"
done
# License metadata: MIT placeholder -> draft PolyForm Shield (SPDX PolyForm-Shield-1.0.0).
node -e '
const fs = require("fs"), path = require("path");
const pk = process.argv.slice(1);
for (const f of pk) { const j = JSON.parse(fs.readFileSync(f, "utf8")); j.license = "PolyForm-Shield-1.0.0"; fs.writeFileSync(f, JSON.stringify(j, null, 2) + "\n"); }
const lf = "package-lock.json", l = JSON.parse(fs.readFileSync(lf, "utf8"));
for (const [k, v] of Object.entries(l.packages)) if (!k.startsWith("node_modules/") && k !== "" && v.license) v.license = "PolyForm-Shield-1.0.0";
fs.writeFileSync(lf, JSON.stringify(l, null, 2) + "\n");' */package.json
patch python/agentcoin-core/tests/test_escrow_hint.py 'resolve().parents[4]' 'resolve().parents[3]'
patch python/langchain-agentcoin/pyproject.toml 'classifiers = ["Private :: Do Not Upload"]' 'classifiers = ["Private :: Do Not Upload"]

[project.optional-dependencies]
test = ["langgraph>=0.2"]'
for f in python/*/pyproject.toml; do patch "$f" 'license = { text = "MIT" }' 'license = { text = "PolyForm-Shield-1.0.0" }'; done

# Guard: forbidden patterns. The droplet IP may appear only inside the public sslip router URL.
hits=$(rg -n --hidden -g '!.git' -g '!.gitignore' -g '!node_modules' -g '!.venv' -g '!package-lock.json' \
  -e 'PRIVATE KEY' -e 'BEGIN OPENSSH' -e 'ssh-(ed25519|rsa)' -e '143\.244\.167\.51' -e '\.secrets' -e '/etc/agentcoin' \
  -e 'testnet\.env' -e 'droplet' -e 'ai-agents-01' -e 'mnemonic' . || true)
other=$(rg -n --hidden -g '!.git' -g '!node_modules' -g '!.venv' -g '!package-lock.json' '143-244-167-51' . | rg -v 'https://agentcoin\.143-244-167-51\.sslip\.io' || true)
if [ -n "$hits$other" ]; then echo "FORBIDDEN PATTERN HITS:"; echo "$hits"; echo "$other"; exit 4; fi
echo "export ok: $DEST (not committed; review, then commit locally)"
