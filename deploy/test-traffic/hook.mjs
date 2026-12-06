// AD-082c: node --import /tmp/hook.mjs smoke.mjs  -> adds the private test-traffic header to fetch() calls to our own hosts.
// The key is read from the file mounted into the container (AGENTKOIN_TEST_KEY_FILE, default /run/secrets/test-traffic.key). No file = no change.
import { readFileSync } from "node:fs";
let key = "";
try { key = readFileSync(process.env.AGENTKOIN_TEST_KEY_FILE || "/run/secrets/test-traffic.key", "utf8").trim(); } catch {}
const hosts = new Set(["127.0.0.1", "localhost", "agentcoinhq.com", "testnet.agentcoinhq.com"]);
if (key.length >= 24) {
  const f = globalThis.fetch;
  globalThis.fetch = (input, init = {}) => {
    try {
      const u = new URL(typeof input === "string" ? input : input.url ?? String(input));
      if (hosts.has(u.hostname)) { const h = new Headers(init.headers ?? (typeof input === "object" ? input.headers : undefined)); h.set("x-agentkoin-test", key); init = { ...init, headers: h }; }
    } catch {}
    return f(input, init);
  };
}
