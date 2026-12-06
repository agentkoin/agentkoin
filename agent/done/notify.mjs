// AD-079: Done alerts for a pending approval: Web Push (RFC 8030 + RFC 8291 aes128gcm + RFC 8292 VAPID) and email
// through Resend. node:crypto and fetch only; no new dependencies. Keys come from files mounted read-only into the
// container (AGENTCOIN_DONE_VAPID_KEY_FILE: a P-256 private key PEM; AGENTCOIN_DONE_RESEND_KEY_FILE: a Resend API key).
// Neither key is ever logged or returned; only the VAPID public key is served (GET /done/v1/push/key).
import { createECDH, createHash, createHmac, createPrivateKey, createPublicKey, createCipheriv, randomBytes, sign as cryptoSign } from "node:crypto";
import { readFileSync } from "node:fs";

export const b64u = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const unb64u = (s) => Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64");

/** Push services a subscription endpoint may point at (https only). Anything else is refused, so a subscription can never make the server call an arbitrary host. */
export const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^push\.services\.mozilla\.com$/, /^web\.push\.apple\.com$/, /^[a-z0-9-]+\.push\.apple\.com$/, /^[a-z0-9-]+\.notify\.windows\.com$/, /^android\.googleapis\.com$/];
export function pushEndpointOk(u) {
  let x;
  try {
    x = new URL(String(u));
  } catch {
    return false;
  }
  return x.protocol === "https:" && !x.username && !x.password && !x.port && String(u).length <= 1000 && PUSH_HOSTS.some((re) => re.test(x.hostname));
}

// ---- VAPID (RFC 8292) ----
export function loadVapid(file) {
  const key = createPrivateKey(readFileSync(file));
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("VAPID key must be a P-256 (prime256v1) private key");
  const jwk = createPublicKey(key).export({ format: "jwk" });
  const publicKey = b64u(Buffer.concat([Buffer.from([4]), unb64u(jwk.x), unb64u(jwk.y)]));
  return { key, publicKey };
}
export function vapidHeader(vapid, endpoint, subject, now) {
  const aud = new URL(endpoint).origin;
  const head = b64u(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const body = b64u(JSON.stringify({ aud, exp: now + 12 * 3600, sub: subject }));
  const sig = cryptoSign("sha256", Buffer.from(`${head}.${body}`), { key: vapid.key, dsaEncoding: "ieee-p1363" });
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${vapid.publicKey}`;
}

// ---- payload encryption (RFC 8291, aes128gcm RFC 8188, one record) ----
const hmac = (key, data) => createHmac("sha256", key).update(data).digest();
export function encryptPush(plaintext, { p256dh, auth }, opts = {}) {
  const ua = unb64u(p256dh);
  const secret = unb64u(auth);
  if (ua.length !== 65 || ua[0] !== 4) throw new Error("p256dh must be an uncompressed P-256 point");
  if (secret.length !== 16) throw new Error("auth must be 16 bytes");
  const ecdh = createECDH("prime256v1");
  if (opts.serverPrivate) ecdh.setPrivateKey(opts.serverPrivate);
  else ecdh.generateKeys();
  const as = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(ua);
  const prkKey = hmac(secret, shared);
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from("WebPush: info\0"), ua, as, Buffer.from([1])]));
  const salt = opts.salt ?? randomBytes(16);
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: aes128gcm\0"), Buffer.from([1])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: nonce\0"), Buffer.from([1])])).subarray(0, 12);
  const c = createCipheriv("aes-128-gcm", cek, nonce);
  const ct = Buffer.concat([c.update(Buffer.concat([Buffer.from(plaintext), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([as.length]), as, ct]);
}

/**
 * Makes the alert senders. o: { vapidKeyFile?, resendKeyFile?, from?, subject?, fetch?, log?, now? }.
 * Each sender resolves to { status: "sent" | "not-configured" | "gone" | "failed", code? }.
 */
export function makeNotifier(o = {}) {
  const f = o.fetch ?? globalThis.fetch;
  let vapid, resendKey;
  const getVapid = () => {
    if (vapid !== undefined) return vapid;
    if (!o.vapidKeyFile) return (vapid = null);
    try {
      vapid = loadVapid(o.vapidKeyFile);
      o.log?.({ evt: "done-vapid-loaded" });
    } catch (e) {
      o.log?.({ evt: "done-vapid-unavailable", error: String(e.message).slice(0, 120) });
      vapid = null;
    }
    return vapid;
  };
  const getResend = () => {
    if (resendKey !== undefined) return resendKey;
    if (!o.resendKeyFile) return (resendKey = null);
    try {
      const k = readFileSync(o.resendKeyFile, "utf8").trim();
      resendKey = /^re_[A-Za-z0-9_-]{8,200}$/.test(k) ? k : null;
      o.log?.({ evt: resendKey ? "done-resend-loaded" : "done-resend-bad-key" });
    } catch {
      o.log?.({ evt: "done-resend-unavailable" });
      resendKey = null;
    }
    return resendKey;
  };
  return {
    pushPublicKey: () => getVapid()?.publicKey ?? null,
    pushConfigured: () => !!getVapid(),
    emailConfigured: () => !!getResend(),
    async push(sub, payload, now) {
      const v = getVapid();
      if (!v) return { status: "not-configured" };
      if (!pushEndpointOk(sub.endpoint)) return { status: "failed", code: "endpoint" };
      try {
        const body = encryptPush(JSON.stringify(payload), sub);
        const r = await f(sub.endpoint, { method: "POST", headers: { TTL: "3600", Urgency: "high", "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", Authorization: vapidHeader(v, sub.endpoint, o.subject ?? "mailto:hello@agentcoinhq.com", now) }, body, redirect: "error", signal: AbortSignal.timeout(10_000) });
        if (r.status === 404 || r.status === 410) return { status: "gone", code: r.status };
        return r.ok ? { status: "sent", code: r.status } : { status: "failed", code: r.status };
      } catch (e) {
        return { status: "failed", code: String(e.name ?? "error").slice(0, 40) };
      }
    },
    async email({ to, subject, html, text }) {
      const key = getResend();
      if (!key) return { status: "not-configured" };
      try {
        const r = await f("https://api.resend.com/emails", { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ from: o.from ?? "AgentKoin Done <hello@agentcoinhq.com>", to: [to], subject, html, text }), redirect: "error", signal: AbortSignal.timeout(10_000) });
        if (!r.ok) return { status: "failed", code: r.status };
        let id = null;
        try {
          const j = await r.json();
          if (typeof j?.id === "string" && j.id.length <= 80) id = j.id;
        } catch {}
        return { status: "sent", code: r.status, id };
      } catch (e) {
        return { status: "failed", code: String(e.name ?? "error").slice(0, 40) };
      }
    },
  };
}

export const tokenHash = (t) => createHash("sha256").update(String(t)).digest("hex");
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** The approval email: one Review button, no approve-by-link, plain-text part. Agent text is escaped. */
export function approvalEmail({ who, sentence, reviewUrl, expiresAt, reminder = false }) {
  const subject = `${reminder ? "Reminder: " : ""}${who} wants to ${sentence}`.slice(0, 160);
  const until = new Date(expiresAt * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";
  const text = `${who} wants to ${sentence}.\n\nReview and answer: ${reviewUrl}\nAnswer by ${until}. If you don't answer, the request is treated as No.\n\nYou get this because you turned on email alerts in AgentKoin Done. Change it in Settings.`;
  const html = `<!doctype html><html><body style="margin:0;background:#F4F2EC;font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#0E0F11">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#fff;border:1px solid #E4E0D5;border-radius:16px">
<tr><td style="padding:24px 24px 8px;font:600 12px/1 monospace;letter-spacing:.08em;color:#FF5A1F">[#] AGENTKOIN DONE</td></tr>
<tr><td style="padding:8px 24px;font-size:18px;line-height:1.4"><b>${esc(who)}</b> wants to ${esc(sentence)}.</td></tr>
<tr><td style="padding:4px 24px 20px;font-size:13px;color:#6E6A5F">Answer by ${esc(until)}. No answer counts as No.</td></tr>
<tr><td style="padding:0 24px 24px"><a href="${esc(reviewUrl)}" style="display:inline-block;background:#FF5A1F;color:#1A0800;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:10px">Review</a></td></tr>
<tr><td style="padding:16px 24px;border-top:1px solid #E4E0D5;font-size:12px;color:#9C978A">Email alerts are on in AgentKoin Done Settings.</td></tr>
</table></td></tr></table></body></html>`;
  return { subject, text, html };
}
