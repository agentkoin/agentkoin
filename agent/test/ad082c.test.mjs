// AD-082c: our own deploy/soak/smoke/post-check traffic is kept out of the public counters (private header + key file) and counted in testCounts;
// attempt outcomes on the attempt-counting POST routes. Offline (no Anvil).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TEST_HEADER, loadTestKeyDigest, isTestRequest, runAsTest, inTestTraffic } from "../lib/test-traffic.mjs";
import { Stats } from "../service/stats.mjs";

const KEY = "k".repeat(8) + "Test-Traffic-Key-0123456789";
const tmp = () => mkdtempSync(path.join(tmpdir(), "ac082c-"));
const keyFile = (v = KEY) => { const f = path.join(tmp(), "test-traffic.key"); writeFileSync(f, v + "\n", { mode: 0o600 }); return f; };

test("AD-082c lib: key file digest; header must match exactly; no file, short key or wrong value = not a test request", () => {
  const dg = loadTestKeyDigest(keyFile());
  assert.ok(Buffer.isBuffer(dg) && dg.length === 32);
  assert.equal(loadTestKeyDigest(null), null);
  assert.equal(loadTestKeyDigest("/nonexistent/key"), null);
  assert.equal(loadTestKeyDigest(keyFile("short")), null, "a key under 24 characters disables the marker");
  assert.equal(isTestRequest({ [TEST_HEADER]: KEY }, dg), true);
  assert.equal(isTestRequest({ [TEST_HEADER]: KEY + "x" }, dg), false);
  assert.equal(isTestRequest({ [TEST_HEADER]: KEY.toUpperCase() }, dg), false);
  assert.equal(isTestRequest({ [TEST_HEADER]: "1" }, dg), false);
  assert.equal(isTestRequest({ [TEST_HEADER]: ["a", KEY] }, dg), false);
  assert.equal(isTestRequest({}, dg), false);
  assert.equal(isTestRequest({ [TEST_HEADER]: KEY }, null), false);
  assert.equal(inTestTraffic(), false);
  assert.equal(runAsTest(() => inTestTraffic()), true);
});

test("AD-082c Stats: under the test flag counters, userAgents, referrers, endpoints, refs and payers are untouched; testCounts and testEndpoints grow", async () => {
  const st = new Stats();
  st.request({ userAgent: "curl/8", referer: "https://example.org/x", endpoint: "GET /healthz" });
  st.inc("facilitatorSettle");
  const before = JSON.stringify({ c: st.snapshot().counters, ua: st.snapshot().userAgents, rf: st.snapshot().referrers, ep: st.snapshot().endpoints, dk: st.snapshot().doorknock, p: st.snapshot().uniquePayerAddresses });
  await runAsTest(async () => {
    await Promise.resolve();
    st.request({ userAgent: "python-urllib", referer: "https://test.example/y", endpoint: "POST /facilitator/settle" });
    st.inc("facilitatorSettle"); st.inc("capRejections"); st.ref("a1a-1f2e3d4c", "requests");
    st.payer("0x000000000000000000000000000000000000dEaD");
    st.outcome("POST /facilitator/settle", 200);
  });
  const s = st.snapshot();
  assert.equal(JSON.stringify({ c: s.counters, ua: s.userAgents, rf: s.referrers, ep: s.endpoints, dk: s.doorknock, p: s.uniquePayerAddresses }), before);
  assert.deepEqual(s.testCounts, { requests: 1, facilitatorSettle: 1, capRejections: 1, payerEvents: 1 });
  assert.deepEqual(s.testEndpoints, { "POST /facilitator/settle": 1 });
  assert.deepEqual(s.outcomes, {}, "test outcomes are not public outcomes");
  assert.equal(s.counters.facilitatorSettle, 1);
  assert.match(s.testCountsNote, /not included in counters/);
  st.outcome("POST /facilitator/settle", "invalid"); st.outcome("POST /facilitator/settle", "inv alid/../x");
  assert.deepEqual(st.snapshot().outcomes, { "POST /facilitator/settle": { invalid: 1, "invalid..x": 1 } });
  assert.equal(st.snapshot().counters.requests, 1);
});

test("AD-082c Stats: testCounts persist across a restart; an old stats.json without them loads", () => {
  const f = path.join(tmp(), "stats.json");
  const a = new Stats({ file: f });
  runAsTest(() => { a.inc("exchangeOrders", 3); a.request({ endpoint: "POST /exchange/v1/orders" }); });
  a.flush();
  const b = new Stats({ file: f });
  assert.equal(b.snapshot().testCounts.exchangeOrders, 3);
  assert.equal(b.snapshot().counters.exchangeOrders ?? 0, 0);
  const old = path.join(tmp(), "old.json");
  writeFileSync(old, JSON.stringify({ since: "2026-11-23T16:43:39.201Z", counters: { requests: 5, facilitatorVerify: 35 }, payers: [], userAgents: {}, referrers: {}, endpoints: {}, refs: {} }));
  const c = new Stats({ file: old });
  assert.deepEqual(c.snapshot().testCounts, {});
  assert.equal(c.snapshot().counters.facilitatorVerify, 35);
});

async function withApp(extra, fn) {
  const { createApp } = await import("../service/app.mjs");
  const app = createApp({ stateDir: tmp(), publicUrl: "http://127.0.0.1:0", caps: { freePerIpPerHour: 100000 }, loopMs: 1e9, ...extra });
  await new Promise((ok) => app.server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = (p, b, h = {}) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json", "user-agent": "ac082-prober/1", ...h }, body: JSON.stringify(b) });
  try { await fn({ app, base, post, stats: async () => (await fetch(base + "/v1/stats")).json() }); } finally { await app.stop(); }
}
const BAD = { x402Version: 2, paymentPayload: {}, paymentRequirements: { scheme: "exact", network: "eip155:8453", extra: { agentcoin: { offer: {} } } } };

test("AD-082c HTTP: marked requests land in testCounts only; unmarked, wrong-key and query-param requests count as before; responses identical", async () => {
  await withApp({ testTrafficKeyFile: keyFile() }, async ({ post, stats, base }) => {
    const plain = await post("/facilitator/verify", BAD); const plainBody = await plain.text();
    const marked = await post("/facilitator/verify", BAD, { [TEST_HEADER]: KEY }); const markedBody = await marked.text();
    assert.equal(marked.status, plain.status);
    assert.equal(markedBody, plainBody, "the marker changes nothing in the response");
    await post("/facilitator/settle", BAD, { [TEST_HEADER]: KEY });
    await post("/facilitator/settle", BAD, { [TEST_HEADER]: KEY });
    await post("/facilitator/settle", BAD, { [TEST_HEADER]: "wrong-" + KEY });
    await fetch(base + "/healthz?x-agentkoin-test=" + KEY, { headers: { "user-agent": "ac082-param/1" } });
    await fetch(base + "/healthz", { headers: { "user-agent": "ac082-marked/1", [TEST_HEADER]: KEY } });
    const s = await stats();
    assert.equal(s.counters.facilitatorVerify, 1);
    assert.equal(s.counters.facilitatorSettle, 1, "only the wrong-key settle counts");
    assert.equal(s.testCounts.facilitatorVerify, 1);
    assert.equal(s.testCounts.facilitatorSettle, 2);
    assert.ok(s.testCounts.requests >= 4);
    assert.equal(s.testEndpoints["POST /facilitator/settle"], 2);
    assert.equal(s.testEndpoints["GET /healthz"], 1);
    assert.equal(s.userAgents["ac082-prober"], 2, "plain verify + wrong-key settle; marked ones are not in userAgents");
    assert.equal(s.userAgents["ac082-param"], 1);
    assert.equal(s.userAgents["ac082-marked"], undefined);
    assert.deepEqual(s.outcomes["POST /facilitator/verify"], { route_refused: 1 });
    assert.deepEqual(s.outcomes["POST /facilitator/settle"], { route_refused: 1 });
    assert.doesNotMatch(JSON.stringify(s), new RegExp(KEY));
    for (const k of ["since", "generatedAt", "counters", "uniquePayerAddresses", "userAgents", "referrers", "endpoints", "doorknock", "privacy", "caps", "deadlineTooFarRefusals", "exposureWatch", "realValue"]) assert.ok(k in s, k);
  });
});

test("AD-082c HTTP: without a key file (or with a short one) the header does nothing", async () => {
  for (const extra of [{}, { testTrafficKeyFile: keyFile("short") }, { testTrafficKeyFile: "/nonexistent/key" }]) {
    await withApp(extra, async ({ post, stats }) => {
      await post("/facilitator/verify", BAD, { [TEST_HEADER]: KEY });
      const s = await stats();
      assert.equal(s.counters.facilitatorVerify, 1);
      assert.deepEqual(s.testCounts, {});
    });
  }
});

test("AD-082c HTTP: outcomes are bucketed by status on the attempt-counting routes, bad JSON is not counted, test traffic is left out", async () => {
  await withApp({ testTrafficKeyFile: keyFile() }, async ({ post, stats, base }) => {
    await post("/v1/orders", { serviceId: "svc_none", mode: "direct", buyer: "0x000000000000000000000000000000000000dEaD" });
    await post("/v1/orders", { serviceId: "svc_none", mode: "direct", buyer: "0x000000000000000000000000000000000000dEaD" }, { [TEST_HEADER]: KEY });
    await post("/exchange/v1/jobs", { buyer: "0x000000000000000000000000000000000000dEaD", job: {} });
    await post("/v1/orders/%7Bid%7D/receipt", {});
    await fetch(base + "/facilitator/verify", { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
    const s = await stats();
    assert.equal(Object.values(s.outcomes["POST /v1/orders"]).reduce((a, b) => a + b, 0), 1);
    assert.equal(Object.values(s.outcomes["POST /exchange/v1/jobs"]).reduce((a, b) => a + b, 0), 1);
    assert.equal(Object.values(s.outcomes["POST /v1/orders/{id}/receipt"]).reduce((a, b) => a + b, 0), 1);
    assert.equal(s.counters.orders, 1);
    assert.equal(s.testCounts.orders, 1);
    assert.equal(s.counters.facilitatorVerify ?? 0, 0, "unparseable JSON is not counted as an attempt");
    assert.equal(s.outcomes["POST /facilitator/verify"]?.["400"], 1, "but its status is");
    for (const route of Object.keys(s.outcomes)) for (const k of Object.keys(s.outcomes[route])) assert.match(k, /^[A-Za-z0-9_.-]{1,24}$/);
  });
});

test("AD-082c checker hooks: the python (urllib/http.client) and node (fetch) hooks add the header for our own hosts only and only when the key file exists", async () => {
  const { spawn } = await import("node:child_process");
  const hooks = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "..", "deploy", "test-traffic");
  const run = (cmd, args, env) => new Promise((ok) => { const c = spawn(cmd, args, { env: { PATH: process.env.PATH, ...env } }); let o = ""; c.stdout.on("data", (d) => (o += d)); c.stderr.on("data", (d) => (o += d)); c.on("close", (code) => ok({ code, o })); });
  const kf = keyFile();
  await withApp({ testTrafficKeyFile: kf }, async ({ base, stats }) => {
    const py = `import urllib.request,http.client\nurllib.request.urlopen(urllib.request.Request("${base}/healthz?p=1", headers={"user-agent":"py-hook"})).read()\nc=http.client.HTTPConnection("127.0.0.1",${new URL(base).port}); c.request("GET","/healthz?p=2"); c.getresponse().read()\n`;
    assert.equal((await run("python3", ["-c", py], { PYTHONPATH: hooks, AGENTKOIN_TEST_KEY_FILE: kf })).code, 0);
    assert.equal((await stats()).testEndpoints["GET /healthz"], 2, "both python requests were marked");
    const py2 = `import urllib.request\nurllib.request.urlopen(urllib.request.Request("${base}/healthz?p=3", headers={"x-agentkoin-test": open("${kf}").read().strip()})).read()\n`;
    assert.equal((await run("python3", ["-c", py2], { PYTHONPATH: hooks, AGENTKOIN_TEST_KEY_FILE: kf })).code, 0);
    assert.equal((await stats()).testEndpoints["GET /healthz"], 3, "a script that sets the header itself is still marked once (no duplicate header)");
    assert.equal((await run("python3", ["-c", py], { PYTHONPATH: hooks, AGENTKOIN_TEST_KEY_FILE: "/nonexistent" })).code, 0);
    let s = await stats();
    assert.equal(s.testEndpoints["GET /healthz"], 3, "no key file: nothing is marked");
    assert.equal(s.endpoints["GET /healthz"], 2);
    const mjs = `const r1 = await fetch("${base}/healthz?n=1"); await r1.text();`;
    assert.equal((await run(process.execPath, ["--import", path.join(hooks, "hook.mjs"), "--input-type=module", "-e", mjs], { AGENTKOIN_TEST_KEY_FILE: kf })).code, 0);
    s = await stats();
    assert.equal(s.testEndpoints["GET /healthz"], 4, "the node hook marked its fetch");
    assert.equal(s.endpoints["GET /healthz"], 2);
    assert.doesNotMatch(JSON.stringify(s), new RegExp(KEY));
  });
});
