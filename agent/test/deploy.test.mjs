// AD-053b: tag-triggered deploy (GitHub Actions -> forced-command script on the droplet). Local only: the remote script
// is exercised with fake docker/curl binaries; nothing here touches docker, the network or any host.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, chmodSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = join(ROOT, "deploy/remote/agentkoin-deploy.sh");
const WF = join(ROOT, ".github/workflows");
const sh = (cmd, opts = {}) => spawnSync("bash", ["-c", cmd], { encoding: "utf8", ...opts });

// ---------- static checks ----------
test("AD-053b: deploy script and test helpers pass bash -n", () => {
  for (const f of [SCRIPT, join(ROOT, "deploy/make-context.sh")]) {
    const r = spawnSync("bash", ["-n", f], { encoding: "utf8" });
    assert.equal(r.status, 0, `${f}: ${r.stderr}`);
  }
});

const hasShellcheck = spawnSync("bash", ["-c", "command -v shellcheck"]).status === 0;
test("AD-053b: shellcheck on the deploy script (skipped when shellcheck is not installed)", { skip: !hasShellcheck && "shellcheck not installed" }, () => {
  const r = spawnSync("shellcheck", ["-S", "warning", SCRIPT], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout);
});

const hasYaml = spawnSync("python3", ["-c", "import yaml"]).status === 0;
const loadYaml = (f) => {
  const r = spawnSync("python3", ["-c", "import sys,json,yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))", f], { encoding: "utf8" });
  assert.equal(r.status, 0, `${f}: ${r.stderr}`);
  return JSON.parse(r.stdout);
};

test("AD-053b: workflows parse; mainnet job needs testnet, uses the mainnet environment; pinned actions; no secrets in run scripts", { skip: !hasYaml && "PyYAML not available" }, () => {
  const dep = loadYaml(join(WF, "deploy.yml"));
  const rb = loadYaml(join(WF, "rollback.yml"));
  const on = dep.on ?? dep[true];
  assert.deepEqual(on.push.tags, ["deploy-*"]);
  assert.ok(on.workflow_dispatch.inputs.dry_run, "dry-run input");
  assert.equal(on.workflow_dispatch.inputs.dry_run.default, true, "dispatch defaults to dry run");
  const { preflight, "deploy-testnet": t, "deploy-mainnet": m } = dep.jobs;
  assert.ok(preflight && t && m);
  const needs = (j) => [].concat(j.needs ?? []);
  assert.ok(needs(t).includes("preflight"));
  assert.ok(needs(m).includes("deploy-testnet"), "mainnet needs testnet");
  assert.ok(needs(m).includes("preflight"));
  assert.equal(m.environment.name, "mainnet", "mainnet job uses the protected environment");
  assert.equal(t.environment.name, "testnet");
  assert.notEqual(t.environment.name, m.environment.name);
  assert.equal(dep.permissions.contents, "read");
  assert.equal(dep.concurrency["cancel-in-progress"], false);
  const rbEnv = rb.jobs.rollback.environment.name;
  assert.match(rbEnv, /inputs\.network/);
  assert.equal((rb.on ?? rb[true]).workflow_dispatch.inputs.dry_run.default, true);
  for (const wf of [dep, rb]) {
    for (const job of Object.values(wf.jobs)) {
      for (const st of job.steps) {
        if (st.uses) assert.match(st.uses, /^[\w.-]+\/[\w.-]+@(v\d+\.\d+\.\d+|[0-9a-f]{40})$/, `action must be pinned to an exact version or SHA: ${st.uses}`);
        if (st.run) {
          assert.doesNotMatch(st.run, /\$\{\{\s*secrets\./, "secrets only via env:, never interpolated into a run script");
          assert.doesNotMatch(st.run, /\$\{\{\s*(github\.ref_name|inputs\.)/, "no expression injection into run scripts");
          assert.doesNotMatch(st.run, /set -x|set -[a-z]*x|xtrace/, "no shell tracing");
          assert.doesNotMatch(st.run, /echo[^\n]*(DEPLOY_SSH_KEY|DEPLOY_KNOWN_HOSTS)/);
          assert.doesNotMatch(st.run, /(ssh-keyscan|StrictHostKeyChecking=(no|accept-new))/, "host key is pinned, never auto-trusted");
        }
      }
    }
  }
  const mainnetKeyUse = JSON.stringify(m);
  assert.match(mainnetKeyUse, /secrets\.DEPLOY_SSH_KEY/);
  assert.match(JSON.stringify(m.steps), /deploy mainnet/);
  assert.match(JSON.stringify(t.steps), /deploy testnet/);
  assert.match(JSON.stringify(m.steps.concat(t.steps)), /StrictHostKeyChecking=yes/);
  for (const j of [t, m, rb.jobs.rollback]) assert.ok(j.steps.some((st) => st.if === "always()" && /rm -rf .*\/ssh/.test(st.run)), "key material removed afterwards");
});

test("AD-053b: health-check files parse in the script's own format and cover both networks", () => {
  for (const net of ["testnet", "mainnet"]) {
    const f = join(ROOT, `deploy/health-checks.${net}.tsv`);
    const lines = readFileSync(f, "utf8").split("\n").filter((l) => l && !l.startsWith("#"));
    assert.ok(lines.length >= 8);
    for (const l of lines) {
      const c = l.split("\t");
      assert.match(c[0], /^(GET|POST)$/);
      assert.match(c[1], /^\/[A-Za-z0-9._~/%-]*$/);
      assert.match(c[2], /^[1-5]\d\d$/);
    }
    assert.ok(lines.some((l) => l.startsWith("GET\t/healthz\t200")));
    assert.ok(lines.some((l) => l.includes("serverdex.io/server/io-github-stos-technologies-agentkoin")), "badge check");
  }
  assert.ok(readFileSync(join(ROOT, "deploy/health-checks.mainnet.tsv"), "utf8").includes("POST\t/v1/notarize\t402"));
});

test("AD-053b: docs/DEPLOY.md lists the secrets, the authorized_keys line, rollback and revoke; public-copy wording", () => {
  const d = readFileSync(join(ROOT, "docs/DEPLOY.md"), "utf8");
  for (const needle of ["DEPLOY_SSH_KEY", "DEPLOY_KNOWN_HOSTS", "DEPLOY_HOST", "DEPLOY_USER", "command=", "restrict", "no-pty", "no-port-forwarding", "from=", "Required reviewers", "dry-run", "Revoke", "Roll back", "typed yes"]) {
    assert.ok(d.includes(needle), `DEPLOY.md mentions ${needle}`);
  }
  assert.doesNotMatch(d, /AgentCoin|\bAGK\b|escrow fee|formerly AgentCoin/);
});

// ---------- script behaviour with fake docker/curl ----------
const FAKE_DOCKER = `#!/bin/bash
echo "docker $*" >> "$FAKE_LOG"
case "$1" in
  ps)
    if [[ " $* " == *" -a "* ]]; then printf '%s' "\${FAKE_FALLBACKS:-}"; else [ -n "\${FAKE_OLD_IMAGE:-}" ] && echo "$FAKE_OLD_IMAGE"; fi; exit 0 ;;
  build) [ "\${FAKE_FAIL_BUILD:-0}" = 1 ] && exit 1; exit 0 ;;
  run) [ "\${FAKE_FAIL_RUN:-0}" = 1 ] && exit 1; exit 0 ;;
  logs) echo "log line key 0x$(printf 'ab%.0s' $(seq 1 32)) end"; exit 0 ;;
  *) exit 0 ;;
esac
`;
const FAKE_CURL = `#!/bin/bash
out=""; url=""; w=""
while [ $# -gt 0 ]; do case "$1" in -o) out=$2; shift 2;; -w) w=$2; shift 2;; -H|-d|-X|-m) shift 2;; -*) shift;; *) url=$1; shift;; esac; done
echo "curl $url" >> "$FAKE_LOG"
path="/\${url#*://*/}"; path="\${path%%\\?*}"
code=200
[ -n "\${FAKE_BAD_PATH:-}" ] && [ "$path" = "$FAKE_BAD_PATH" ] && code=500
[ "$path" = /v1/notarize ] && [[ "$url" == *8403* ]] && code=402
if [ -n "$out" ]; then
  case "$path" in
    /.well-known/agent-registration.json) echo '{"registrations":[{"agentId":1227468}]}' > "$out" ;;
    *) cat "$FAKE_BODY" > "$out" ;;
  esac
fi
[ -n "$w" ] && printf '%s' "$code"
exit 0
`;

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "agentkoin-deploy-test-"));
  mkdirSync(join(dir, "bin")); mkdirSync(join(dir, "env"));
  for (const [n, body] of [["docker", FAKE_DOCKER], ["curl", FAKE_CURL]]) { writeFileSync(join(dir, "bin", n), body); chmodSync(join(dir, "bin", n), 0o755); }
  for (const n of ["mainnet.env", "testnet.env"]) writeFileSync(join(dir, "env", n), "");
  writeFileSync(join(dir, "log"), "");
  // body that satisfies every "has" needle of both checks files
  const needles = ["testnet", "mainnet"].flatMap((n) => readFileSync(join(ROOT, `deploy/health-checks.${n}.tsv`), "utf8").split("\n").filter((l) => l.split("\t")[3] === "has").map((l) => l.split("\t")[4]));
  writeFileSync(join(dir, "body"), needles.join("\n") + "\n");
  return dir;
}

let ctxCount = 0;
function ctxTar(dir, net, { extra = [], omitChecks = false, omitDockerfile = false, tarArgs = [] } = {}) {
  const src = join(dir, "ctxsrc"); rmSync(src, { recursive: true, force: true });
  mkdirSync(join(src, "agent/service"), { recursive: true }); mkdirSync(join(src, "deploy"), { recursive: true });
  if (!omitDockerfile) writeFileSync(join(src, "Dockerfile"), "FROM scratch\n");
  writeFileSync(join(src, "agent/service/app.mjs"), "// app\n");
  if (!omitChecks) for (const n of ["testnet", "mainnet"]) writeFileSync(join(src, `deploy/health-checks.${n}.tsv`), readFileSync(join(ROOT, `deploy/health-checks.${n}.tsv`)));
  for (const [p, c] of extra) { mkdirSync(dirname(join(src, p)), { recursive: true }); writeFileSync(join(src, p), c); }
  const tgz = join(dir, `ctx-${net}-${++ctxCount}.tgz`);
  const r = sh(`tar czf '${tgz}' -C '${src}' ${tarArgs.join(" ")} .`);
  assert.equal(r.status, 0, r.stderr);
  return tgz;
}

function run(dir, { allow = "testnet,mainnet", cmd, tgz = null, env = {} }) {
  writeFileSync(join(dir, "log"), "");
  const e = {
    PATH: `${join(dir, "bin")}:${process.env.PATH}`, HOME: dir,
    AGENTKOIN_DEPLOY_TEST: "1", AGENTKOIN_WORKROOT: join(dir, "work"), AGENTKOIN_LOCKFILE: join(dir, "lock"), AGENTKOIN_ENVDIR: join(dir, "env"),
    AGENTKOIN_HEALTH_SECS: "2", AGENTKOIN_SETTLE_SECS: "0",
    FAKE_LOG: join(dir, "log"), FAKE_BODY: join(dir, "body"), SSH_ORIGINAL_COMMAND: cmd, ...env,
  };
  const r = spawnSync("bash", [SCRIPT, "--allow", allow], { encoding: "utf8", env: e, input: tgz ? readFileSync(tgz) : "", timeout: 60000 });
  return { status: r.status, out: r.stdout + r.stderr, log: readFileSync(join(dir, "log"), "utf8").split("\n").filter(Boolean) };
}
const dockerMutations = (log) => log.filter((l) => /^docker (build|tag|stop|rename|rm|run|update|start)\b/.test(l));

test("AD-053b: name guards reject anything that is not agentcoin-mainnet/testnet", () => {
  const call = (fn, v) => spawnSync("bash", ["-c", `AGENTKOIN_DEPLOY_SOURCE_ONLY=1 source '${SCRIPT}'; ${fn} "$1"`, "x", v], { encoding: "utf8" });
  for (const ok of ["agentcoin-mainnet", "agentcoin-testnet", "agentcoin-testnet-pre-0.5.41-ad054-20261202T140000Z", "agentcoin-mainnet-rolledback-20261202T140000Z"]) assert.equal(call("assert_container", ok).status, 0, ok);
  for (const bad of ["caddy", "nginx", "agentcoin", "agentcoin-", "agentcoin-other", "agentcoin-mainnet2", "agentcoin-mainnet; rm -rf /", "agentcoin-mainnet-extra", "xagentcoin-mainnet", "agentcoin-mainnet-pre-", "", "$(id)", "-agentcoin-mainnet", "agentcoin-mainnet-pre-a b"]) {
    const r = call("assert_container", bad); assert.equal(r.status, 2, `rejects container '${bad}'`);
  }
  for (const ok of ["agentcoin-mainnet:0.5.41-ad054", "agentcoin-testnet:pre-ad054-rollback"]) assert.equal(call("assert_image", ok).status, 0, ok);
  for (const bad of ["nginx:latest", "agentcoin-mainnet", "agentcoin-mainnet:", "agentcoin-other:1", "ghcr.io/x/agentcoin-mainnet:1", "agentcoin-mainnet:../x", "agentcoin-mainnet:a b", "node:20-slim"]) assert.equal(call("assert_image", bad).status, 2, `rejects image '${bad}'`);
});

test("AD-053b: bad commands, bad networks/tags and shell metacharacters are refused before any docker call", () => {
  const dir = sandbox();
  try {
    const tgz = ctxTar(dir, "testnet");
    for (const cmd of ["", "deploy", "deploy prod 1", "deploy testnet", "deploy testnet ../../etc", "deploy testnet 1; rm -rf /", "deploy testnet $(id)", "deploy testnet `id`", "deploy testnet a|b", "deploy testnet 1 extra", "deploy testnet 1 dry-run x", "docker rm -f caddy", "rm -rf /", "rollback", "rollback testnet now", "status", "bash", "deploy testnet -rf", "deploy mainnet 1"]) {
      const r = run(dir, { allow: "testnet", cmd, tgz, env: { FAKE_OLD_IMAGE: "agentcoin-testnet:old" } });
      assert.equal(r.status, 2, `'${cmd}' refused (got ${r.status}: ${r.out})`);
      assert.deepEqual(dockerMutations(r.log), [], `'${cmd}' made no docker change`);
    }
    // a key allowed only for testnet cannot touch mainnet, and vice versa
    assert.match(run(dir, { allow: "testnet", cmd: "rollback mainnet", tgz }).out, /not allowed to touch mainnet/);
    assert.match(run(dir, { allow: "mainnet", cmd: "deploy testnet 1", tgz }).out, /not allowed to touch testnet/);
    // forced command without --allow
    const r0 = spawnSync("bash", [SCRIPT], { encoding: "utf8", env: { PATH: process.env.PATH, AGENTKOIN_DEPLOY_TEST: "1", SSH_ORIGINAL_COMMAND: "status testnet" } });
    assert.equal(r0.status, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("AD-053b: dry-run validates the context and changes nothing (no build, stop, rename, run)", () => {
  const dir = sandbox();
  try {
    for (const net of ["testnet", "mainnet"]) {
      const tgz = ctxTar(dir, net);
      const r = run(dir, { cmd: `deploy ${net} 0.5.41-ad054 dry-run`, tgz, env: { FAKE_OLD_IMAGE: `agentcoin-${net}:0.5.40-old` } });
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /dry-run: nothing changed/);
      assert.deepEqual(dockerMutations(r.log), []);
    }
    const rb = run(dir, { cmd: "rollback testnet dry-run", env: { FAKE_FALLBACKS: "agentcoin-testnet-pre-a-20261201T100000Z\nagentcoin-testnet-pre-b-20261202T100000Z\n" } });
    assert.equal(rb.status, 0, rb.out); assert.match(rb.out, /rollback target: agentcoin-testnet-pre-b-20261202T100000Z/); assert.deepEqual(dockerMutations(rb.log), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("AD-053b: successful deploy: build before stop, rollback tag + stopped fallback, same run flags as ad052, only agentcoin-* names", () => {
  const dir = sandbox();
  try {
    for (const [net, port, envf] of [["testnet", "8402", "testnet.env"], ["mainnet", "8403", "mainnet.env"]]) {
      const tgz = ctxTar(dir, net);
      const r = run(dir, { cmd: `deploy ${net} 0.5.41-ad054`, tgz, env: { FAKE_OLD_IMAGE: `agentcoin-${net}:0.5.40-old` } });
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /DEPLOY_OK/);
      const m = dockerMutations(r.log);
      const idx = (re) => m.findIndex((l) => re.test(l));
      assert.ok(idx(/^docker build .*-t agentcoin-\w+:0\.5\.41-ad054 /) >= 0);
      assert.ok(idx(/^docker build/) < idx(/^docker stop/), "build happens before anything is stopped");
      assert.ok(m.includes(`docker tag agentcoin-${net}:0.5.40-old agentcoin-${net}:pre-0.5.41-ad054-rollback`));
      assert.ok(idx(/^docker rename agentcoin-\w+ agentcoin-\w+-pre-0\.5\.41-ad054-\d{8}T\d{6}Z$/) > idx(/^docker stop/));
      const runLine = m.find((l) => l.startsWith("docker run"));
      assert.match(runLine, new RegExp(`--name agentcoin-${net} --restart unless-stopped --network host --env-file \\S+/${envf}`));
      if (net === "mainnet") for (const f of ["AGENTCOIN_NETWORK=base", "SERVICE_PORT=8403", "SERVICE_HOST=127.0.0.1", "SERVICE_STATE_DIR=/var/lib/agentcoin-mainnet", "-v /var/lib/agentcoin-mainnet:/var/lib/agentcoin-mainnet"]) assert.ok(runLine.includes(f), f);
      else assert.ok(runLine.includes("-v /var/lib/agentcoin:/var/lib/agentcoin"));
      assert.ok(r.log.some((l) => l === `curl http://127.0.0.1:${port}/healthz`));
      assert.ok(r.log.some((l) => l.startsWith(`curl http://127.0.0.1:${port}/privacy`)));
      assert.ok(!m.some((l) => /^docker rm\b/.test(l)), "no container removed on success");
      // every mutating docker call names only agentcoin-* things (flags and fixed paths aside)
      for (const l of m) {
        const words = l.split(" ").slice(2).filter((w) => !w.startsWith("-") && !w.startsWith("/") && !w.includes("=") && !/^(unless-stopped|host|no)$/.test(w));
        const verb = l.split(" ")[1];
        const targets = verb === "run" ? words.filter((w) => w !== "host") : words.filter((w) => w !== "unless-stopped");
        for (const w of targets) assert.match(w, /^(agentcoin-(mainnet|testnet)\S*|.*ctx\.\w+\/src|no)$/, `docker ${verb} target '${w}' must be agentcoin-*`);
      }
      assert.ok(!r.log.some((l) => /docker (prune|system|volume|network|images|image rm|rmi)/.test(l)), "no host-wide docker commands");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("AD-053b: failure paths roll back automatically (container start fails, healthz fails, a content check fails) and redact hex secrets", () => {
  const dir = sandbox();
  try {
    const cases = [
      ["docker run fails", { FAKE_FAIL_RUN: "1" }],
      ["healthz fails", { FAKE_BAD_PATH: "/healthz" }],
      ["a content check fails", { FAKE_BAD_PATH: "/privacy" }],
    ];
    for (const net of ["testnet", "mainnet"]) {
      for (const [name, env] of cases) {
        const tgz = ctxTar(dir, net);
        const r = run(dir, { cmd: `deploy ${net} 0.5.41-ad054`, tgz, env: { FAKE_OLD_IMAGE: `agentcoin-${net}:0.5.40-old`, ...env } });
        assert.equal(r.status, 1, `${net} ${name}: ${r.out}`);
        assert.match(r.out, /FAILED .*restoring agentcoin-\w+-pre-0\.5\.41-ad054-\S+ as agentcoin-\w+/);
        const m = dockerMutations(r.log);
        const iRm = m.findIndex((l) => l === `docker rm -f agentcoin-${net}`);
        assert.ok(iRm >= 0, "failed container removed");
        const iBack = m.findIndex((l, i) => i > iRm && new RegExp(`^docker rename agentcoin-${net}-pre-\\S+ agentcoin-${net}$`).test(l));
        assert.ok(iBack > iRm, "fallback renamed back");
        assert.ok(m.slice(iBack).some((l) => l === `docker start agentcoin-${net}`), "fallback started");
        assert.doesNotMatch(r.out, /0x[0-9a-fA-F]{64}/, "no 32-byte hex in output");
      }
    }
    // docker build failure leaves production untouched
    const tgz = ctxTar(dir, "testnet");
    const rb = run(dir, { cmd: "deploy testnet 1", tgz, env: { FAKE_OLD_IMAGE: "agentcoin-testnet:old", FAKE_FAIL_BUILD: "1" } });
    assert.equal(rb.status, 1);
    assert.ok(!dockerMutations(rb.log).some((l) => /^docker (stop|rename|rm|run|tag)/.test(l)), "build failure: nothing stopped");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("AD-053b: unsafe or incomplete build contexts are refused before anything is built or stopped", () => {
  const dir = sandbox();
  try {
    const env = { FAKE_OLD_IMAGE: "agentcoin-testnet:old" };
    const cases = [
      ["secret-looking file", ctxTar(dir, "testnet", { extra: [[".secrets/key.json", "{}"]] }), /secret-looking/],
      ["agent/.keys", ctxTar(dir, "testnet", { extra: [["agent/.keys/relayer", "x"]] }), /secret-looking/],
      ["missing checks file", ctxTar(dir, "testnet", { omitChecks: true }), /health-checks/],
      ["missing Dockerfile", ctxTar(dir, "testnet", { omitDockerfile: true }), /Dockerfile/],
    ];
    for (const [name, tgz, re] of cases) {
      const r = run(dir, { cmd: "deploy testnet 1", tgz, env });
      assert.equal(r.status, 2, `${name}: ${r.out}`); assert.match(r.out, re, name);
      assert.deepEqual(dockerMutations(r.log), [], name);
    }
    // path traversal entry
    const src = join(dir, "trav"); mkdirSync(src, { recursive: true }); writeFileSync(join(src, "x"), "x");
    const bad = join(dir, "bad.tgz");
    assert.equal(sh(`tar czf '${bad}' -C '${src}' --transform 's,^x$,../evil,' x`).status, 0);
    const r = run(dir, { cmd: "deploy testnet 1", tgz: bad, env });
    assert.equal(r.status, 2); assert.match(r.out, /unsafe paths/);
    const notTar = join(dir, "n.tgz"); writeFileSync(notTar, "not a tarball");
    assert.equal(run(dir, { cmd: "deploy testnet 1", tgz: notTar, env }).status, 2);
    assert.equal(run(dir, { cmd: "deploy testnet 1", tgz: null, env }).status, 2, "empty stdin refused");
    // no running container: refuse (this script only swaps an existing agentcoin-* container)
    const ok = ctxTar(dir, "testnet");
    const none = run(dir, { cmd: "deploy testnet 1", tgz: ok, env: {} });
    assert.equal(none.status, 2); assert.match(none.out, /no running agentcoin-testnet/);
    // running container with an unexpected image
    const odd = run(dir, { cmd: "deploy testnet 1", tgz: ok, env: { FAKE_OLD_IMAGE: "nginx:latest" } });
    assert.equal(odd.status, 2); assert.deepEqual(dockerMutations(odd.log), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("AD-053b: rollback restores the newest agentcoin-<net>-pre-* container and sets the bad one aside", () => {
  const dir = sandbox();
  try {
    const fb = "agentcoin-mainnet-pre-0.5.40-20261201T142811Z\nagentcoin-mainnet-pre-0.5.41-ad054-20261202T150000Z\nagentcoin-mainnet-pre-0.5.39-20261130T100000Z\n";
    const r = run(dir, { cmd: "rollback mainnet", env: { FAKE_FALLBACKS: fb } });
    assert.equal(r.status, 0, r.out); assert.match(r.out, /ROLLBACK_OK/);
    const m = dockerMutations(r.log);
    assert.ok(m.some((l) => /^docker rename agentcoin-mainnet agentcoin-mainnet-rolledback-\d{8}T\d{6}Z$/.test(l)));
    assert.ok(m.includes("docker rename agentcoin-mainnet-pre-0.5.41-ad054-20261202T150000Z agentcoin-mainnet"));
    assert.ok(m.includes("docker start agentcoin-mainnet"));
    const none = run(dir, { cmd: "rollback testnet", env: {} });
    assert.equal(none.status, 3); assert.deepEqual(dockerMutations(none.log), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("AD-053b: status is read-only", () => {
  const dir = sandbox();
  try {
    const r = run(dir, { cmd: "status testnet", env: {} });
    assert.equal(r.status, 0, r.out); assert.deepEqual(dockerMutations(r.log), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("AD-053b: the script never uses host-wide docker commands, env dumps or inspect", () => {
  const s = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  assert.doesNotMatch(s, /docker (system|volume|network|image|container|images|rmi)\b|\bprune\b|docker inspect|\benv\b\s*(\||$)|printenv|set -x/);
  assert.doesNotMatch(s, /caddy|journald|rsyslog/i);
  assert.match(s, /assert_container/); assert.match(s, /assert_image/);
});
