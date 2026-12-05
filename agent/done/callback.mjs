// AD-068 M2b: outbound callbacks for approvals and sign-offs. Sent only to the callbackUrl the requesting agent supplied
// for its own request; no other outbound contact. Uses the AD-074 M7 guards (lib/safe-fetch.mjs safePost: https only,
// public addresses only, DNS pinned to the checked address, 10 s, 4 KB response cap, no redirects). At most 3 attempts.
// The body is signed by the revocation-list issuer key (EIP-191 over the exact body bytes): headers
// x-agentkoin-done-signer and x-agentkoin-done-signature. Without an issuer key nothing is sent.
import { safePost } from "../lib/safe-fetch.mjs";

export const CALLBACK_ATTEMPTS = 3;
export const CALLBACK_BACKOFF_MS = [0, 2000, 10000];

/** o: { issuer: () => {address, account} | null, post?: safePost-compatible, sleep?: (ms) => Promise, log? } */
export function makeCallbackSender(o) {
  const post = o.post ?? safePost;
  const sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms).unref?.()));
  return async function sendCallback(url, payload) {
    const issuer = o.issuer();
    if (!issuer) return { sent: false, reason: "no-issuer-key" };
    const body = JSON.stringify(payload);
    const signature = await issuer.account.signMessage({ message: body });
    const headers = { "x-agentkoin-done-signer": issuer.address, "x-agentkoin-done-signature": signature, "x-agentkoin-done-event": String(payload.event ?? "") };
    let last = null;
    for (let i = 0; i < CALLBACK_ATTEMPTS; i++) {
      if (CALLBACK_BACKOFF_MS[i]) await sleep(CALLBACK_BACKOFF_MS[i]);
      try {
        const r = await post(url, body, { headers });
        last = `status-${r.status}`;
        if (r.status >= 200 && r.status < 300) {
          o.log?.({ evt: "done-callback", event: payload.event, id: payload.id, attempt: i + 1, ok: true });
          return { sent: true, attempts: i + 1 };
        }
        if (r.status >= 400 && r.status < 500 && r.status !== 429) break;
      } catch (e) {
        last = String(e.code ?? "error");
        if (["https_only", "bad_url", "private_address"].includes(e.code)) break;
      }
    }
    o.log?.({ evt: "done-callback", event: payload.event, id: payload.id, ok: false, reason: last });
    return { sent: false, reason: last };
  };
}
