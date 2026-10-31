import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = mkdtempSync(path.join(os.tmpdir(), "dk-"));
process.env.DOORKNOCK_OPTOUT_FILE = path.join(tmp, "dnc.json");
process.env.DOORKNOCK_SERVICE_OPTOUT_FILE = path.join(tmp, "svc-optouts.json");
process.env.DOORKNOCK_KILL_FILE = path.join(tmp, "KILL");
const { run, mode, classifyReply } = await import("../doorknock/knock.mjs");
const { verifyOffer, buildOffer } = await import("../doorknock/offer.mjs");
const { score } = await import("../doorknock/crawl.mjs");

const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"; // anvil #1 (public test key)
const BASE = "https://agentcoin.example";
const LIVE = { DRY_RUN: "0", DOORKNOCK_LIVE_ACK: "send-to-outside-agents" };
const tgt = (i, extra = {}) => ({ id: `t${i}`, host: `h${i}.example`, channel: { kind: "a2a", url: `https://h${i}.example/a2a`, transport: "JSONRPC" }, ...extra });
const freshLog = () => path.join(mkdtempSync(path.join(tmp, "log-")), "log.jsonl");
const noSend = async () => {
  throw new Error("send must not be called");
};

test("default mode is dry run; nothing sent even with many targets", async () => {
  assert.equal(mode({}).dryRun, true);
  assert.equal(mode({ DRY_RUN: "0" }).live, false, "DRY_RUN=0 alone is not enough");
  const r = await run({ targets: [tgt(1), tgt(2)], logFile: freshLog(), privateKey: KEY, base: BASE, env: {}, send: noSend });
  assert.equal(r.sent.length, 0);
  assert.equal(r.planned.length, 2);
});

test("kill switch file overrides DRY_RUN=0 + ack", async () => {
  writeFileSync(process.env.DOORKNOCK_KILL_FILE, "x");
  try {
    assert.equal(mode(LIVE).live, false);
    const r = await run({ targets: [tgt(1)], logFile: freshLog(), privateKey: KEY, base: BASE, env: LIVE, send: noSend });
    assert.equal(r.sent.length, 0);
  } finally {
    (await import("node:fs")).unlinkSync(process.env.DOORKNOCK_KILL_FILE);
  }
  assert.equal(mode({ ...LIVE, DOORKNOCK_KILL: "1" }).live, false);
});

test("live mode: one knock per agent endpoint, 50/day cap, signed offer", async () => {
  const sent = [];
  const send = async (req) => (sent.push(req), { status: 200, text: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { kind: "task", status: { state: "completed" } } }) });
  const log = freshLog();
  const targets = [...Array.from({ length: 60 }, (_, i) => tgt(i)), { ...tgt(3), id: "dup" }];
  const r1 = await run({ targets, logFile: log, privateKey: KEY, base: BASE, env: LIVE, send });
  assert.equal(r1.sent.length, 50);
  assert.ok(r1.skipped.some((s) => s.reason === "duplicate endpoint"));
  assert.ok(r1.skipped.some((s) => /daily limit/.test(s.reason)));
  const offer = sent[0].body.params.message.parts[1].data;
  assert.equal(offer.testnet, true);
  assert.equal(offer.realValue, false);
  assert.equal((await verifyOffer(offer)).valid, true);
  const r2 = await run({ targets, logFile: log, privateKey: KEY, base: BASE, env: LIVE, send });
  assert.equal(r2.sent.length, 0, "already knocked + daily cap");
});

test("follow-up only when engaged, at most once; opt-out honored and recorded", async () => {
  const log = freshLog();
  const replies = { "https://h1.example/a2a": { status: 200, text: JSON.stringify({ result: { kind: "message", parts: [{ kind: "text", text: "tell me more" }] } }) }, "https://h2.example/a2a": { status: 200, text: JSON.stringify({ result: { kind: "message", parts: [{ kind: "data", data: { agentcoin: "opt-out" } }] } }) } };
  const send = async (req) => replies[req.url] ?? { status: 404, text: "" };
  await run({ targets: [tgt(1), tgt(2), tgt(3)], logFile: log, privateKey: KEY, base: BASE, env: LIVE, send });
  const f1 = await run({ targets: [tgt(1), tgt(2), tgt(3)], logFile: log, privateKey: KEY, base: BASE, env: LIVE, send, kind: "follow-up" });
  assert.deepEqual(f1.sent.map((e) => e.endpoint), ["https://h1.example/a2a"]);
  const f2 = await run({ targets: [tgt(1)], logFile: log, privateKey: KEY, base: BASE, env: LIVE, send, kind: "follow-up" });
  assert.equal(f2.sent.length, 0);
  assert.ok(JSON.parse(readFileSync(process.env.DOORKNOCK_OPTOUT_FILE, "utf8")).entries.some((e) => e.match === "https://h2.example/a2a"));
  const again = await run({ targets: [{ ...tgt(2), id: "new-id-same-endpoint" }], logFile: freshLog(), privateKey: KEY, base: BASE, env: LIVE, send: noSend });
  assert.equal(again.skipped[0].reason, "opted out / do-not-contact");
});

test("service-recorded opt-outs are honored; live refuses placeholder base", async () => {
  writeFileSync(process.env.DOORKNOCK_SERVICE_OPTOUT_FILE, JSON.stringify({ entries: [{ match: "h9.example" }] }));
  const r = await run({ targets: [tgt(9)], logFile: freshLog(), privateKey: KEY, base: BASE, env: LIVE, send: noSend });
  assert.equal(r.skipped[0].reason, "opted out / do-not-contact");
  await assert.rejects(run({ targets: [tgt(1)], logFile: freshLog(), privateKey: KEY, base: "https://REPLACE-WITH-PUBLIC-HOST", env: LIVE, send: noSend }));
  assert.throws(() => buildOffer(tgt(1), { base: "http://127.0.0.1:8402" }));
});

test("reply classification and factual scoring", () => {
  assert.equal(classifyReply(500, "x"), "no-engagement");
  assert.equal(classifyReply(200, '{"error":{"code":-32601}}'), "no-engagement");
  assert.equal(classifyReply(200, '{"result":{"agentcoin":"opt-out"}}'), "opt-out");
  const s = score({ source: "erc8004-base-sepolia", agentId: "7", name: "x", description: "x402 escrow agent", channel: { url: "https://a/a2a" }, card: { cardUrl: "https://a/.well-known/agent-card.json" } });
  assert.ok(s.score > 60);
  assert.match(s.reason, /ERC-8004 agent #7/);
});
