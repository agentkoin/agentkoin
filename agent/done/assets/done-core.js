// AgentKoin Done page helpers with no DOM and no network, so they run in the browser and in Node tests alike.

export function b64uToBytes(s) {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("not base64url");
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export function bytesToB64u(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  for (let i = 0; i < b.length; i++) bin += String.fromCharCode(b[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function hexToBytes(hex) {
  if (typeof hex !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(hex)) throw new Error("not hex");
  const out = new Uint8Array((hex.length - 2) / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 + i * 2, 4 + i * 2), 16);
  return out;
}
export function bytesToHex(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "0x";
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, "0");
  return s;
}

const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const DRAFT_ID = /^dr_[0-9a-f]{32}$/;
/** Reads /done/review?id=..#d=..&n=.. . The draft travels in the fragment, which browsers never send to a server. */
export function parseReviewLocation(search, hash) {
  const q = new URLSearchParams(String(search || "").replace(/^\?/, ""));
  const h = new URLSearchParams(String(hash || "").replace(/^#/, ""));
  const nonce = h.get("n");
  const d = h.get("d");
  const id = q.get("id");
  if (!nonce || !HEX32.test(nonce)) throw new Error("This link is missing its reply code. Ask your agent for a new link.");
  if (id !== null) {
    if (!DRAFT_ID.test(id)) throw new Error("This link has a broken draft id. Ask your agent for a new link.");
    return { nonce: nonce.toLowerCase(), draftId: id, fragment: null };
  }
  if (!d || d.length > 8192 || !/^[A-Za-z0-9_-]+$/.test(d)) throw new Error("This link has no readable draft. Ask your agent for a new link.");
  return { nonce: nonce.toLowerCase(), draftId: null, fragment: d };
}

/** Inflates the deflate-raw, base64url draft from the link. Refuses anything over 64 KB once inflated. */
export async function inflateDraft(fragment, max = 65536) {
  const bytes = b64uToBytes(fragment);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const parts = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) {
      await reader.cancel();
      throw new Error("draft too large");
    }
    parts.push(value);
  }
  const all = new Uint8Array(n);
  let o = 0;
  for (const p of parts) all.set(p, (o += p.length) - p.length);
  const draft = JSON.parse(new TextDecoder().decode(all));
  if (!draft || typeof draft !== "object" || draft.v !== "agentkoin-done-draft/v1" || typeof draft.body !== "object") throw new Error("not a Done draft");
  return draft;
}

/** 65-byte r,s,v signatures are plain wallet keys (eip712); anything else is a smart wallet (erc1271). */
export function schemeFor(value) {
  return /^0x[0-9a-fA-F]{130}$/.test(String(value)) ? "eip712" : "erc1271";
}
export function walletEnvelope({ id, signer, value }) {
  return { scheme: schemeFor(value), signer, digest: id, value };
}

/** webauthn-es256 envelope from a navigator.credentials.get() result over the object id (its EIP-712 digest). */
export function passkeyEnvelope({ id, passkey, response }) {
  return {
    scheme: "webauthn-es256",
    signer: passkey.principal,
    digest: id,
    value: bytesToHex(new Uint8Array(response.signature)),
    credentialId: passkey.credentialId,
    authenticatorData: bytesToB64u(new Uint8Array(response.authenticatorData)),
    clientDataJSON: bytesToB64u(new Uint8Array(response.clientDataJSON)),
    publicKey: passkey.publicKey,
  };
}

/** PublicKeyCredentialCreationOptions from the server's register options (base64url fields). */
export function creationOptions(o) {
  return {
    challenge: b64uToBytes(o.challenge),
    rp: { id: o.rp.id, name: o.rp.name },
    user: { id: b64uToBytes(o.user.id), name: o.user.name, displayName: o.user.displayName },
    pubKeyCredParams: o.pubKeyCredParams,
    authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
    attestation: "none",
    timeout: o.timeoutMs,
  };
}
export function requestOptions({ challengeBytes, rpId, credentialId, timeoutMs = 120000 }) {
  const o = { challenge: challengeBytes, rpId, userVerification: "required", timeout: timeoutMs };
  if (credentialId) o.allowCredentials = [{ type: "public-key", id: b64uToBytes(credentialId) }];
  return o;
}
export function registrationPayload(cred) {
  return { id: cred.id, clientDataJSON: bytesToB64u(new Uint8Array(cred.response.clientDataJSON)), attestationObject: bytesToB64u(new Uint8Array(cred.response.attestationObject)) };
}

export function formatUsdc(base) {
  if (base === null || base === undefined || !/^[0-9]+$/.test(String(base))) return "not stated";
  const b = BigInt(base);
  const frac = (b % 1000000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${b / 1000000n}${frac ? "." + frac : ""} USDC`;
}
export function formatTime(unix) {
  const t = Number(unix);
  if (!Number.isFinite(t) || t <= 0) return "not stated";
  return new Date(t * 1000).toISOString().replace(".000Z", "Z").replace("T", " ") + " (UTC)";
}
export function chainHex(chainId) {
  return "0x" + Number(chainId).toString(16);
}

/** The facts list shown next to the sentence, from server-computed facts only. */
export function factRows(f) {
  const rows = [
    ["Agent", f.agent + (f.agentErc8004Id ? ` (ERC-8004 id ${f.agentErc8004Id})` : "")],
    ["Most per order", formatUsdc(f.maxPerOrder)],
    ["Most in total", formatUsdc(f.maxTotal)],
    ["Open orders at once", String(f.maxOpenOrders)],
    ["Starts", formatTime(f.notBefore)],
    ["Ends", formatTime(f.expiresAt)],
    ["Time you get to sign off", `${Math.round(Number(f.signoffWindowSeconds) / 3600)} h`],
    ["Always asks you about", (f.alwaysAsk ?? []).join(", ") || "nothing"],
    ["Where it can pay", (f.rails ?? []).join(", ") || "nowhere"],
    ["Checklist", f.checklistHash ? f.checklistHash : "none"],
  ];
  return rows;
}
