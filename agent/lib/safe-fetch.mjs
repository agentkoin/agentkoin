// AD-074 (M7, L1): SSRF-guarded GET for seller-supplied URLs (criteria_url).
//  - https only; every address the host resolves to must be public (no private, loopback, link-local, metadata,
//    CGNAT, multicast, reserved, documentation, NAT64/6to4-embedded or IPv4-mapped private ranges);
//  - DNS is resolved once per hop and the TCP connection is pinned to the checked address (custom lookup), so a
//    second DNS answer (rebinding) cannot redirect the connection; TLS still verifies the certificate for the hostname;
//  - redirects are capped (default 2) and every hop is re-checked; the body is streamed with a byte cap and a timeout.
import https from "node:https";
import net from "node:net";
import dnsP from "node:dns/promises";

const V4_DENY = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4], ["255.255.255.255", 32],
];
const v4int = (s) => s.split(".").reduce((a, x) => (a << 8n) | BigInt(Number(x)), 0n);
function v4Public(ip) {
  const n = v4int(ip);
  return !V4_DENY.some(([base, bits]) => n >> BigInt(32 - bits) === v4int(base) >> BigInt(32 - bits));
}
function v6words(ip) {
  let s = ip.toLowerCase().split("%")[0];
  // trailing dotted IPv4
  const m = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (m) {
    const n = v4int(m[2]);
    s = m[1] + ((n >> 16n) & 0xffffn).toString(16) + ":" + (n & 0xffffn).toString(16);
  }
  const [head, tail] = s.includes("::") ? s.split("::") : [s, null];
  const h = head ? head.split(":") : [];
  const t = tail != null && tail !== "" ? tail.split(":") : [];
  const fill = tail != null ? Array(8 - h.length - t.length).fill("0") : [];
  return [...h, ...fill, ...t].map((x) => parseInt(x || "0", 16));
}
function v6Public(ip) {
  const w = v6words(ip);
  if (w.length !== 8 || w.some((x) => !Number.isFinite(x))) return false;
  const v4From = (a, b) => `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
  if (w.every((x) => x === 0)) return false; // ::
  if (w.slice(0, 7).every((x) => x === 0) && w[7] === 1) return false; // ::1
  if (w.slice(0, 5).every((x) => x === 0) && w[5] === 0xffff) return v4Public(v4From(w[6], w[7])); // ::ffff:a.b.c.d
  if (w.slice(0, 6).every((x) => x === 0)) return false; // ::a.b.c.d (deprecated compatible)
  if (w[0] === 0x64 && w[1] === 0xff9b) return false; // NAT64 64:ff9b::/96 and 64:ff9b:1::/48
  if (w[0] === 0x2002) return false; // 6to4
  if (w[0] === 0x2001 && w[1] === 0x0db8) return false; // documentation
  if (w[0] === 0x2001 && w[1] < 0x200) return false; // 2001::/23 IETF protocol assignments (Teredo etc.)
  if (w[0] === 0x0100 && w[1] === 0 && w[2] === 0 && w[3] === 0) return false; // discard 100::/64
  if ((w[0] & 0xfe00) === 0xfc00) return false; // ULA fc00::/7
  if ((w[0] & 0xffc0) === 0xfe80) return false; // link-local fe80::/10
  if ((w[0] & 0xffc0) === 0xfec0) return false; // site-local (deprecated)
  if ((w[0] & 0xff00) === 0xff00) return false; // multicast
  return true;
}
export function isPublicAddress(ip) {
  const k = net.isIP(String(ip));
  if (k === 4) return v4Public(String(ip));
  if (k === 6) return v6Public(String(ip));
  return false;
}

export class SafeFetchError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Resolve once; refuse when any answer is not public. Returns the first checked address. */
export async function resolvePublic(hostname, { lookup = (h) => dnsP.lookup(h, { all: true, verbatim: true }) } = {}) {
  const h = hostname.replace(/^\[|\]$/g, "");
  const addrs = net.isIP(h) ? [{ address: h, family: net.isIP(h) }] : await lookup(h).catch(() => []);
  if (!addrs.length) throw new SafeFetchError("dns", `DNS lookup failed for ${hostname}`);
  if (addrs.some((a) => !isPublicAddress(a.address))) throw new SafeFetchError("private_address", `${hostname} resolves to a non-public address`);
  return { address: addrs[0].address, family: addrs[0].family ?? net.isIP(addrs[0].address) };
}

function getOnce(u, pinned, { timeoutMs, maxBytes, headers, request = https.request, method = "GET", body = null }) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        protocol: "https:", hostname: u.hostname.replace(/^\[|\]$/g, ""), port: u.port || 443, path: u.pathname + u.search, method, headers,
        servername: net.isIP(u.hostname.replace(/^\[|\]$/g, "")) ? undefined : u.hostname,
        // pin the connection to the address that was checked (no second DNS query)
        lookup: (_h, opts, cb) => (opts && opts.all ? cb(null, [{ address: pinned.address, family: pinned.family }]) : cb(null, pinned.address, pinned.family)),
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          return resolve({ status, location: res.headers.location ?? null, headers: res.headers, bytes: null });
        }
        const cl = Number(res.headers["content-length"]);
        if (Number.isFinite(cl) && cl > maxBytes) {
          res.destroy();
          return reject(new SafeFetchError("too_large", `response larger than ${maxBytes} bytes`));
        }
        const chunks = [];
        let n = 0;
        res.on("data", (c) => {
          n += c.length;
          if (n > maxBytes) {
            res.destroy();
            req.destroy();
            reject(new SafeFetchError("too_large", `response larger than ${maxBytes} bytes`));
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => resolve({ status, headers: res.headers, bytes: Buffer.concat(chunks) }));
        res.on("error", (e) => reject(new SafeFetchError("network", String(e.message ?? e).slice(0, 100))));
      },
    );
    req.on("timeout", () => req.destroy(new SafeFetchError("timeout", `timed out after ${timeoutMs} ms`)));
    req.on("error", (e) => reject(e instanceof SafeFetchError ? e : new SafeFetchError("network", String(e.message ?? e).slice(0, 100))));
    req.end(body ?? undefined);
  });
}

/**
 * GET url with the guards above. Returns {status, bytes, contentType, finalUrl}. Throws SafeFetchError on a guard failure.
 * opts.lookup / opts.request are injectable for tests.
 */
export async function safeFetch(url, { maxBytes = 65_536, timeoutMs = 10_000, maxRedirects = 2, returnRedirect = false, accept = "*/*", userAgent = "agentkoin-fetch/1 (criteria pin)", lookup, request } = {}) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new SafeFetchError("bad_url", "not a URL");
  }
  const deadline = Date.now() + timeoutMs;
  for (let hop = 0; ; hop++) {
    if (u.protocol !== "https:") throw new SafeFetchError("https_only", "https only");
    if (u.username || u.password) throw new SafeFetchError("bad_url", "credentials in URL are not allowed");
    const pinned = await resolvePublic(u.hostname, lookup ? { lookup } : {});
    const left = Math.max(1, deadline - Date.now());
    const r = await getOnce(u, pinned, { timeoutMs: left, maxBytes, headers: { accept, "accept-encoding": "identity", "user-agent": userAgent }, ...(request ? { request } : {}) });
    if (r.bytes == null) {
      if (returnRedirect) return { status: r.status, bytes: Buffer.alloc(0), headers: r.headers, contentType: r.headers["content-type"] ?? null, finalUrl: u.toString() };
      if (!r.location) throw new SafeFetchError("redirect", `redirect ${r.status} without Location`);
      if (hop >= maxRedirects) throw new SafeFetchError("too_many_redirects", `more than ${maxRedirects} redirects`);
      u = new URL(r.location, u);
      continue;
    }
    return { status: r.status, bytes: r.bytes, headers: r.headers, contentType: r.headers["content-type"] ?? null, finalUrl: u.toString() };
  }
}

/** Criteria pin fetch: 2xx only, 64 KiB cap. */
export async function fetchCriteriaBytes(url, opts = {}) {
  const r = await safeFetch(url, { maxBytes: 65_536, ...opts });
  if (r.status < 200 || r.status >= 300) throw new SafeFetchError("status", `GET -> ${r.status}`);
  return r.bytes;
}

/**
 * AD-068 M2b: POST with the same guards as safeFetch (https only, public addresses only, DNS pinned, size + time caps).
 * Redirects are not followed (a 3xx is returned as is). Used only for callback URLs an agent supplied for its own request.
 */
export async function safePost(url, body, { headers = {}, maxBytes = 4096, timeoutMs = 10_000, userAgent = "agentkoin-done-callback/1", lookup, request } = {}) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new SafeFetchError("bad_url", "not a URL");
  }
  if (u.protocol !== "https:") throw new SafeFetchError("https_only", "https only");
  if (u.username || u.password) throw new SafeFetchError("bad_url", "credentials in URL are not allowed");
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  const pinned = await resolvePublic(u.hostname, lookup ? { lookup } : {});
  const r = await getOnce(u, pinned, { timeoutMs, maxBytes, method: "POST", body: buf, headers: { "content-type": "application/json", "content-length": String(buf.length), "accept-encoding": "identity", "user-agent": userAgent, ...headers }, ...(request ? { request } : {}) });
  return { status: r.status, bytes: r.bytes ?? Buffer.alloc(0) };
}
