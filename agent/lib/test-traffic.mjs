// AD-082: marker for AgentKoin's own deploy, soak, smoke and post-check traffic.
// A request counts as "test traffic" only when it carries the header x-agentkoin-test with the value stored in a private key file on the
// server (env AGENTCOIN_TEST_TRAFFIC_KEY_FILE). No file, an unreadable or short file, or a wrong value = ordinary traffic. The key is never
// a query parameter, is never logged or returned, and is compared as SHA-256 digests in constant time. Test traffic behaves exactly like
// any other request (caps, refusals and responses are unchanged); only the public statistics differ: it is counted in testCounts instead
// of counters, userAgents, referrers, endpoints, refs and payers.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

export const TEST_HEADER = "x-agentkoin-test";
export const MIN_KEY_LENGTH = 24;
const store = new AsyncLocalStorage();

/** Read the key file and return its SHA-256 digest (Buffer), or null when absent, unreadable or shorter than MIN_KEY_LENGTH. */
export function loadTestKeyDigest(file) {
  if (!file) return null;
  try {
    const k = readFileSync(file, "utf8").trim();
    return k.length >= MIN_KEY_LENGTH ? createHash("sha256").update(k).digest() : null;
  } catch {
    return null;
  }
}

/** True when the request header matches the key digest. */
export function isTestRequest(headers, keyDigest) {
  if (!keyDigest) return false;
  const v = headers?.[TEST_HEADER];
  if (typeof v !== "string" || v.length < MIN_KEY_LENGTH || v.length > 256) return false;
  return timingSafeEqual(createHash("sha256").update(v).digest(), keyDigest);
}

/** Run fn with the test-traffic flag set for everything it awaits. */
export const runAsTest = (fn) => store.run(true, fn);
export const inTestTraffic = () => store.getStore() === true;
