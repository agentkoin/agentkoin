// AD-073: client-IP spoofing. The free-request limit, the paid per-IP caps and the Exchange per-IP caps all key on clientIp().
// It used to prefer CF-Connecting-IP (client-controlled; the service is not behind Cloudflare), so rotating that header reset the
// limit. Now only the last X-Forwarded-For entry (the one the proxy sets) is read, and only with TRUST_PROXY.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp, clientIp, isOperatorCheck } from "../service/app.mjs";

const req = (headers = {}, remoteAddress = "172.18.0.1") => ({ headers, socket: { remoteAddress } });

test("AD-073: clientIp without TRUST_PROXY is always the socket address", () => {
  const h = { "x-forwarded-for": "1.1.1.1", "cf-connecting-ip": "2.2.2.2", "x-real-ip": "3.3.3.3", forwarded: "for=4.4.4.4" };
  assert.equal(clientIp(req(h), false), "172.18.0.1");
  assert.equal(clientIp(req(), false), "172.18.0.1");
  assert.equal(clientIp({ headers: {}, socket: {} }, false), "unknown");
});

test("AD-073: with TRUST_PROXY, CF-Connecting-IP, X-Real-IP and Forwarded are ignored entirely", () => {
  assert.equal(clientIp(req({ "cf-connecting-ip": "198.51.100.77" }), true), "172.18.0.1");
  assert.equal(clientIp(req({ "x-real-ip": "198.51.100.77" }), true), "172.18.0.1");
  assert.equal(clientIp(req({ forwarded: "for=198.51.100.77" }), true), "172.18.0.1");
  assert.equal(clientIp(req({ "cf-connecting-ip": "198.51.100.77", "x-real-ip": "198.51.100.78", forwarded: "for=198.51.100.79", "x-forwarded-for": "203.0.113.5" }), true), "203.0.113.5");
  // rotating the spoofed headers cannot change the key
  for (let i = 0; i < 20; i++) assert.equal(clientIp(req({ "cf-connecting-ip": `198.51.100.${i}`, "x-real-ip": `198.51.100.${i}`, "x-forwarded-for": "203.0.113.5" }), true), "203.0.113.5");
});

test("AD-073: with TRUST_PROXY, the proxy-set (last) X-Forwarded-For entry is used, never a client-controlled leftmost one", () => {
  assert.equal(clientIp(req({ "x-forwarded-for": "203.0.113.5" }), true), "203.0.113.5"); // Caddy overwrites: single entry
  assert.equal(clientIp(req({ "x-forwarded-for": "9.9.9.9, 203.0.113.5" }), true), "203.0.113.5"); // proxy appended
  assert.equal(clientIp(req({ "x-forwarded-for": "9.9.9.9,8.8.8.8 ,  203.0.113.5 " }), true), "203.0.113.5");
  assert.equal(clientIp(req({ "x-forwarded-for": "1.2.3.4, 5.6.7.8, 2001:db8::1" }), true), "2001:db8::1");
  assert.equal(clientIp(req({ "x-forwarded-for": ["9.9.9.9", "203.0.113.5"] }), true), "203.0.113.5"); // repeated header lines
});

test("AD-073: a non-IP last X-Forwarded-For entry falls back to the socket address (never a client-chosen string)", () => {
  for (const v of ["", " ", "unknown", "not-an-ip", "1.2.3.4:80", "1.2.3.4, evil", "1.2.3.4,", "<script>"]) assert.equal(clientIp(req({ "x-forwarded-for": v }), true), "172.18.0.1", JSON.stringify(v));
});

test("AD-073: isOperatorCheck (AD-069) still holds: loopback with no proxy headers only; any spoof header makes it public", () => {
  const loop = (headers) => isOperatorCheck(req(headers, "127.0.0.1"), { trustProxy: true, token: undefined });
  assert.equal(loop({}), true);
  for (const h of [{ "x-forwarded-for": "1.2.3.4" }, { "cf-connecting-ip": "1.2.3.4" }, { "x-real-ip": "1.2.3.4" }, { forwarded: "for=1.2.3.4" }]) assert.equal(loop(h), false, JSON.stringify(h));
  // loopback with TRUST_PROXY and no proxy headers keys on the socket address, as before
  assert.equal(clientIp(req({}, "127.0.0.1"), true), "127.0.0.1");
});

test("AD-073: clientIp reads no other client IP header in the service source", () => {
  const src = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../service/app.mjs"), "utf8");
  const fn = src.slice(src.indexOf("export function clientIp"), src.indexOf("AD-069: operator"));
  assert.doesNotMatch(fn, /cf-connecting-ip|x-real-ip|forwarded"\]/);
  assert.match(fn, /x-forwarded-for/);
});

test("AD-073: HTTP: rotating CF-Connecting-IP / X-Real-IP / Forwarded / leftmost XFF does not reset the free limit", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ad073-"));
  const app = createApp({ stateDir: dir, publicUrl: "http://127.0.0.1:0", trustProxy: true, caps: { freePerIpPerHour: 5 } });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const get = (headers) => fetch(base + "/healthz", { headers });
  try {
    const REAL = { "x-forwarded-for": "203.0.113.5", "cf-connecting-ip": "198.51.100.77" };
    for (let i = 0; i < 5; i++) assert.equal((await get(REAL)).status, 200, `request ${i + 1}`);
    assert.equal((await get(REAL)).status, 429, "6th request is limited");
    // same real address (XFF), new spoofed values: still limited
    for (const h of [
      { "x-forwarded-for": "203.0.113.5", "cf-connecting-ip": "198.51.100.78" },
      { "x-forwarded-for": "203.0.113.5", "x-real-ip": "198.51.100.79" },
      { "x-forwarded-for": "203.0.113.5", forwarded: "for=198.51.100.80" },
      { "x-forwarded-for": "198.51.100.81, 203.0.113.5" },
      { "x-forwarded-for": "198.51.100.82, 198.51.100.83, 203.0.113.5", "cf-connecting-ip": "198.51.100.84", "x-real-ip": "198.51.100.85" },
    ]) assert.equal((await get(h)).status, 429, JSON.stringify(h));
    // a different proxy-set address is a different client
    assert.equal((await get({ "x-forwarded-for": "203.0.113.6", "cf-connecting-ip": "198.51.100.77" })).status, 200);
    // CF-Connecting-IP alone never selects the bucket: it shares the socket-address bucket
    assert.equal((await get({ "cf-connecting-ip": "198.51.100.200" })).status, 200);
    const s = [];
    for (let i = 0; i < 6; i++) s.push((await get({ "cf-connecting-ip": `198.51.100.${150 + i}` })).status);
    assert.ok(s.includes(429), `rotating CF-Connecting-IP alone must hit the limit: ${s}`);
  } finally {
    await app.stop();
  }
});
