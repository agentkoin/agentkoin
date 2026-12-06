// AgentKoin Done dashboard (AD-079): shell, routing, sheets, and the approval page. Loaded only on /done/app and
// /done/approval/{id}, from this origin (CSP script-src 'self'). Text from agents or the server is only ever set with
// textContent; no HTML is built from strings. Signing is unchanged: one EIP-712 object per action, by wallet or passkey.
import { b64uToBytes, chainHex, creationOptions, hexToBytes, passkeyEnvelope, registrationPayload, requestOptions, walletEnvelope } from "./done-core.js";
import { BETA, BUDGETS, HOURS, TOOL_CATALOG, builderToRule, fullAuthRule, isAddress, parseHoursOther, reasonText, ruleSummary, ruleToBuilder, sentenceParts, short, templateRules, toolLabel, usd } from "./done-rules.js";

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
// server-rendered times are UTC; show them in this device's zone
for (const t of document.querySelectorAll("time[data-local]")) {
  const d = new Date(t.getAttribute("datetime"));
  if (!Number.isNaN(d.getTime())) t.textContent = d.toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
}
const body = document.body;
const root = document.documentElement;
const CHAIN_ID = Number(body.dataset.chainId);
const RP_ID = body.dataset.rpId;
const PK_KEY = "agentkoin-done-passkey";
const SESSION_KEY = "agentkoin-done-session";
const THEME_KEY = "agentkoin-done-theme";
const TZ = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
})();
const nowS = () => Math.floor(Date.now() / 1000);

// ---------- small DOM helpers (textContent only) ----------
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
const SVGNS = "http://www.w3.org/2000/svg";
function icon(id, cls = "ico s") {
  const s = document.createElementNS(SVGNS, "svg");
  s.setAttribute("class", cls);
  s.setAttribute("aria-hidden", "true");
  const u = document.createElementNS(SVGNS, "use");
  u.setAttribute("href", `#${id}`);
  s.append(u);
  return s;
}
const initials = (name) => (String(name).replace(/^Agent\s+/, "").replace(/^0x/i, "").match(/[A-Za-z0-9]/g) ?? ["?"]).slice(0, 2).join("").toUpperCase();
function sentenceInto(el, parts) {
  el.replaceChildren(...parts.map((p) => (typeof p === "string" ? document.createTextNode(p) : p.t === "tag" ? h("span", { class: `tag ${p.cls}`, text: p.v }) : h(p.t, { text: p.v }))));
}
function ago(t) {
  const d = nowS() - Number(t);
  if (d < 60) return "now";
  if (d < 3600) return `${Math.floor(d / 60)}m`;
  if (d < 86400) return `${Math.floor(d / 3600)}h`;
  return new Date(t * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
const clock = (t) => new Date(t * 1000).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

// ---------- status, toast ----------
function say(msg) {
  const s = $("#status");
  if (s) s.textContent = msg;
  const e = $("#error");
  if (e) e.hidden = true;
}
function fail(err) {
  const e = $("#error");
  const msg = typeof err === "string" ? err : err?.body?.errors ? `${err.message}: ${err.body.errors.slice(0, 5).join("; ")}` : err?.message || "Something went wrong.";
  if (e) {
    e.textContent = msg;
    e.hidden = false;
    e.focus?.();
  }
  const s = $("#status");
  if (s) s.textContent = "";
}
let toastTimer;
function toast(text) {
  const el = $("[data-toast]");
  if (!el) return;
  $("[data-toast-t]", el).textContent = text;
  el.hidden = true;
  void el.offsetWidth;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 3800);
}
async function busy(btn, fn) {
  const b = btn instanceof Element ? btn : null;
  if (b) b.disabled = true;
  try {
    return await fn();
  } catch (e) {
    fail(e);
    return undefined;
  } finally {
    if (b) b.disabled = false;
  }
}

// ---------- API ----------
async function api(path, payload, token, method) {
  const headers = { accept: "application/json" };
  if (payload !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(path, { method: method ?? (payload === undefined ? "GET" : "POST"), headers, body: payload === undefined ? undefined : JSON.stringify(payload), credentials: "omit", cache: "no-store" });
  let j = null;
  try {
    j = await r.json();
  } catch {}
  if (!r.ok) {
    const err = new Error(j?.error || `request failed (${r.status})`);
    err.status = r.status;
    err.body = j;
    throw err;
  }
  return j;
}

// ---------- theme ----------
function setTheme(t, save = false) {
  root.dataset.theme = t;
  for (const l of $$("[data-logo]")) l.src = t === "dark" ? "/done/assets/symbol-on-dark.svg" : "/done/assets/symbol.svg";
  const u = $("[data-theme-toggle] use");
  if (u) u.setAttribute("href", t === "dark" ? "#i-sun" : "#i-moon");
  const m = $('meta[name="theme-color"]');
  if (m) m.content = t === "dark" ? "#0E0F11" : "#F4F2EC";
  if (save) try { localStorage.setItem(THEME_KEY, t); } catch {}
}
const q = new URLSearchParams(location.search);
setTheme(q.get("theme") || (() => { try { return localStorage.getItem(THEME_KEY); } catch { return null; } })() || (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark"));
$("[data-theme-toggle]")?.addEventListener("click", () => setTheme(root.dataset.theme === "dark" ? "light" : "dark", true));

// ---------- passkeys and wallet ----------
const remembered = () => {
  try {
    const p = JSON.parse(localStorage.getItem(PK_KEY) || "null");
    return p && typeof p.credentialId === "string" && typeof p.publicKey === "string" ? p : null;
  } catch {
    return null;
  }
};
const remember = (p) => {
  try {
    localStorage.setItem(PK_KEY, JSON.stringify({ credentialId: p.credentialId, publicKey: p.publicKey, principal: p.principal, passkeyId: p.passkeyId }));
  } catch {}
};
const b64 = (ab) => {
  let bin = "";
  for (const x of new Uint8Array(ab)) bin += String.fromCharCode(x);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const hexOf = (ab) => "0x" + [...new Uint8Array(ab)].map((x) => x.toString(16).padStart(2, "0")).join("");
function needPasskeys() {
  if (!window.PublicKeyCredential || !navigator.credentials) throw new Error("This browser cannot use passkeys. Use your wallet instead.");
}
async function createPasskey() {
  needPasskeys();
  const o = await api("/done/v1/webauthn/options", { purpose: "register" });
  say("Follow your device's prompt to create a passkey.");
  const cred = await navigator.credentials.create({ publicKey: creationOptions(o) });
  if (!cred) throw new Error("No passkey was created.");
  const p = await api("/done/v1/webauthn/register", { challengeId: o.challengeId, credential: registrationPayload(cred) });
  remember(p);
  return p;
}
async function passkeySignIn() {
  needPasskeys();
  const o = await api("/done/v1/webauthn/options", { purpose: "sign-in" });
  say("Follow your device's prompt to use your passkey.");
  const cred = await navigator.credentials.get({ publicKey: requestOptions({ challengeBytes: b64uToBytes(o.challenge), rpId: o.rpId }) });
  if (!cred) throw new Error("No passkey was used.");
  const s = await api("/done/v1/session", { challengeId: o.challengeId, passkey: { credentialId: cred.id, authenticatorData: b64(cred.response.authenticatorData), clientDataJSON: b64(cred.response.clientDataJSON), signature: hexOf(cred.response.signature) } });
  remember(s);
  return s;
}
async function signWithPasskey(passkey, id) {
  say("Follow your device's prompt to sign.");
  const cred = await navigator.credentials.get({ publicKey: requestOptions({ challengeBytes: hexToBytes(id), rpId: RP_ID, credentialId: passkey.credentialId }) });
  if (!cred) throw new Error("Nothing was signed.");
  return passkeyEnvelope({ id, passkey, response: cred.response });
}
function provider() {
  if (!window.ethereum?.request) throw new Error("No wallet found in this browser. Open this page in your wallet's browser, or use a passkey.");
  return window.ethereum;
}
async function walletAddress() {
  const eth = provider();
  const [addr] = await eth.request({ method: "eth_requestAccounts" });
  if (!addr) throw new Error("The wallet did not share an address.");
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: chainHex(CHAIN_ID) }] });
  } catch {}
  return addr;
}
async function signWithWallet(addr, prepared) {
  say("Check the request in your wallet and sign it.");
  const value = await provider().request({ method: "eth_signTypedData_v4", params: [addr, JSON.stringify(prepared.typedData)] });
  return walletEnvelope({ id: prepared.id, signer: prepared.body.principal, value });
}
/** Signs a prepared object as `principal`, with the passkey (when chosen and remembered) or the wallet. */
async function signAs(principal, prepared, use) {
  const pk = remembered();
  if (use === "passkey" || (use === undefined && session?.kind === "passkey")) {
    if (!pk || pk.principal.toLowerCase() !== principal.toLowerCase()) throw new Error("The passkey on this device is not the one this needs. Sign in with that passkey again, or use the wallet.");
    return signWithPasskey(pk, prepared.id);
  }
  const addr = await walletAddress();
  if (addr.toLowerCase() !== principal.toLowerCase()) throw new Error("Switch your wallet to the signed-in account.");
  return signWithWallet(addr, prepared);
}
async function postSigned(path, make, sig, extra = {}) {
  try {
    return await api(path, { ...make(sig), ...extra });
  } catch (e) {
    if (sig.scheme === "eip712" && (e.body?.reasons ?? []).includes("signature-invalid")) return api(path, { ...make({ ...sig, scheme: "erc1271" }), ...extra });
    throw e;
  }
}
async function decideApproval(a, decision, { alsoRule = null, use } = {}) {
  const principal = a.principal;
  const prepared = await api("/done/v1/prepare", { kind: "approval", approvalId: a.approvalId, decision, note: "", principal, ...(alsoRule ? { alsoRule } : {}) });
  const sig = await signAs(principal, prepared, use);
  return postSigned(`/done/v1/approvals/${a.approvalId}/decision`, (s) => ({ ...prepared.body, signature: s, ...(prepared.permissionSet ? { permissionSet: prepared.permissionSet } : {}) }), sig);
}

// ================= /done/approval/{id} =================
function approvalPage() {
  const id = body.dataset.approvalId;
  const signer = body.dataset.signer;
  const pk = remembered();
  const segEl = $('[data-k="signer"]');
  const pickSigner = (v) => segEl && $$("button", segEl).forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.v === v)));
  if (pk && pk.principal.toLowerCase() === signer.toLowerCase()) pickSigner("passkey");
  else if (!window.ethereum && window.PublicKeyCredential) pickSigner("passkey");
  segEl?.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (b) pickSigner(b.dataset.v);
  });
  const rem = $("[data-remember]");
  rem?.addEventListener("click", () => rem.setAttribute("aria-checked", String(rem.getAttribute("aria-checked") !== "true")));
  const t = $("[data-timer]");
  const exp = Number(body.dataset.expiresAt);
  if (t && exp) {
    const tick = () => {
      const left = Math.max(0, exp - nowS());
      t.textContent = `${String(Math.floor(left / 60)).padStart(2, "0")}:${String(left % 60).padStart(2, "0")}`;
      if (left === 0) t.textContent = "expired";
    };
    tick();
    setInterval(tick, 1000);
  }
  for (const b of $$("[data-decide]")) {
    if (b.tagName === "A") continue;
    b.addEventListener("click", () => busy(b, async () => {
      const decision = b.dataset.decide;
      const use = $('[data-k="signer"] [aria-pressed="true"]')?.dataset.v ?? "wallet";
      const view = await api(`/done/v1/approvals/${id}`);
      const alsoRule = decision === "approve" && rem?.getAttribute("aria-checked") === "true" ? view.suggestedRule : null;
      const out = await decideApproval(view, decision, { alsoRule, use });
      $("[data-approval-state]").textContent = out.decision === "approve" ? "Approved" : "Denied";
      for (const x of $$("[data-decide], [data-remember]")) x.closest(".remember, .pair")?.remove();
      $('[data-k="signer"]')?.closest(".field")?.remove();
      say(`${out.decision === "approve" ? "Approved" : "Denied"}${alsoRule ? ", and the rule is loaded" : ""}. Your agent sees it on its next check.`);
      toast(out.decision === "approve" ? "Approved" : "Denied");
    }));
  }
}

// ================= /done/app =================
let session = null;
let me = null;
let sellers = [];
let toolsSeen = [];
let notify = null;
const names = {};
const loadSession = () => {
  try {
    const s = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null");
    return s && s.expiresAt * 1000 > Date.now() ? s : null;
  } catch {
    return null;
  }
};
const saveSession = (s) => {
  try {
    if (s) sessionStorage.setItem(SESSION_KEY, JSON.stringify(s));
    else sessionStorage.removeItem(SESSION_KEY);
  } catch {}
};
const SCREENS = ["signin", "template", "confirm", "home", "rules", "activity", "settings"];
const SHEETS = { builder: "home", fullauth: "home", stop: "home" };
const BARE = new Set(["signin", "template", "confirm"]);
let lastBase = "home";

function route() {
  let hsh = (location.hash || "#home").slice(1);
  if (!session) hsh = "signin";
  else if (hsh === "signin") hsh = "home";
  const base = SHEETS[hsh] ? (SCREENS.includes(lastBase) && !BARE.has(lastBase) ? lastBase : SHEETS[hsh]) : SCREENS.includes(hsh) ? hsh : "home";
  if (!SHEETS[hsh]) lastBase = base;
  for (const s of $$("[data-screen]")) s.hidden = s.dataset.screen !== base;
  for (const s of $$("[data-sheet]")) s.hidden = s.dataset.sheet !== hsh;
  const bare = BARE.has(base);
  body.classList.toggle("bare", bare);
  for (const el of $$("[data-app]")) el.hidden = bare || !session;
  for (const a of $$("[data-nav]")) a.dataset.nav === base ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current");
  if (hsh === "builder" && !builderOpened) openBuilder(null);
  if (hsh !== "builder") builderOpened = false;
  if (hsh === "fullauth") openFullAuth();
  if (hsh === "stop") paintStop();
  if (base === "activity") loadActivity(true).catch(fail);
  if (base === "settings") loadNotify().catch(fail);
  if (base === "template") paintTemplate();
  if (SHEETS[hsh]) $(`[data-sheet="${hsh}"] .panel-b`)?.scrollTo?.(0, 0);
  else window.scrollTo(0, 0);
}
window.addEventListener("hashchange", route);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && SHEETS[(location.hash || "").slice(1)]) location.hash = `#${lastBase}`;
});
for (const s of $$("[data-sheet]")) s.addEventListener("click", (e) => {
  if (e.target === s) location.hash = `#${lastBase}`;
});
for (const a of $$("[data-close]")) a.addEventListener("click", (e) => {
  e.preventDefault();
  location.hash = `#${lastBase}`;
});

async function signedIn(s) {
  session = s;
  saveSession(s);
  await refresh();
  if (!me.permissions && !(me.approvalsWaiting ?? []).length) location.hash = "#template";
  else if (location.hash === "#signin" || !location.hash) location.hash = "#home";
  route();
}
$("#signin-wallet")?.addEventListener("click", (e) => busy(e.currentTarget, async () => {
  const addr = await walletAddress();
  const o = await api("/done/v1/webauthn/options", { purpose: "sign-in" });
  say("Check the sign-in message in your wallet.");
  const signature = await provider().request({ method: "personal_sign", params: [o.message, addr] });
  await signedIn(await api("/done/v1/session", { challengeId: o.challengeId, wallet: { address: addr, signature } }));
  say("");
}));
$("#signin-passkey")?.addEventListener("click", (e) => busy(e.currentTarget, async () => {
  await signedIn(await passkeySignIn());
  say("");
}));
$("#signout")?.addEventListener("click", async () => {
  try {
    await api("/done/v1/session/end", {}, session?.token);
  } catch {}
  saveSession(null);
  session = null;
  me = null;
  location.hash = "#signin";
  route();
  say("Signed out.");
});
$("#me-btn")?.addEventListener("click", () => (location.hash = "#settings"));

// ---------- data ----------
const liveRules = () => {
  const p = me?.permissions;
  if (!p || !p.active) return [];
  const off = new Set(p.disabled ?? []);
  return p.rules.filter((r) => !off.has(r.id));
};
const allRules = () => me?.permissions?.rules ?? [];
const agentName = (a) => names[a] ?? (a === "*" ? "All agents" : `Agent ${short(a)}`);
async function refresh() {
  try {
    me = await api("/done/v1/me", undefined, session.token);
  } catch (e) {
    if (e.status === 401) {
      saveSession(null);
      session = null;
      route();
    }
    throw e;
  }
  for (const a of me.agents ?? []) names[a.address] = a.label || `Agent ${short(a.address)}`;
  try {
    sellers = (await api("/done/v1/sellers")).sellers ?? [];
  } catch {
    sellers = [];
  }
  for (const s of sellers) names[s.address] = s.title || short(s.address);
  try {
    toolsSeen = (await api("/done/v1/tools", undefined, session.token)).tools ?? [];
  } catch {
    toolsSeen = [];
  }
  paint();
}
let refreshTimer = null;
function startPolling() {
  clearInterval(refreshTimer);
  refreshTimer = setInterval(() => {
    if (session && !document.hidden && !SHEETS[(location.hash || "").slice(1)]) refresh().catch(() => {});
  }, 15_000);
}

// ---------- paint ----------
function paint() {
  if (!me) return;
  const pending = (me.approvalsWaiting ?? []).length + (me.needsYou ?? []).length;
  for (const b of $$("[data-badge]")) {
    b.textContent = String(pending);
    b.hidden = pending === 0;
  }
  const meBtn = $("#me-btn");
  if (meBtn) meBtn.textContent = me.principal.slice(2, 4).toUpperCase();
  $("#side-who") && ($("#side-who").textContent = short(me.principal));
  $("[data-who]") && ($("[data-who]").textContent = me.principal);
  // sidebar agents
  const side = $("#side-agents");
  if (side) side.replaceChildren(...(me.agents ?? []).slice(0, 8).map((a, i) => h("div", { class: "agent-mini" }, h("span", { class: `av sm a${(i % 3) + 1}`, text: initials(agentName(a.address)) }), agentName(a.address), h("small", { text: nowS() - a.lastSeen < 900 ? "live" : ago(a.lastSeen) }))), ...(me.agents?.length ? [] : [h("div", { class: "agent-mini" }, h("small", { text: "None yet" }))]));
  paintHome(pending);
  paintRules();
  paintFullAuth();
}
function feedItem(x, { undo = true } = {}) {
  const a = x.action ?? {};
  const tool = a.type === "tool-call";
  const blocked = x.state === "denied" && (x.reasons ?? []).some((r) => r.startsWith("blocked-by-rule:"));
  const cls = blocked ? "block" : x.state === "approved" ? "allow" : x.auto ? "" : "you";
  const ic = blocked ? "i-ban" : x.state === "approved" ? (tool ? "i-check" : "i-card") : x.state === "revoked" ? "i-undo" : "i-x";
  const verb = blocked ? "Blocked" : x.state === "approved" ? (tool ? "Ran" : a.type === "pay-order" ? "Paid" : a.type === "publish" ? "Published" : "Opened order") : x.state === "revoked" ? "Undone:" : x.state === "expired" ? "No answer, counted as No:" : "Denied";
  const what = tool ? h("code", { text: `${a.tool}${a.subject ? ` ${a.subject.slice(0, 80)}` : ""}` }) : a.amount ? h("b", { class: "num", text: usd(a.amount) }) : a.type;
  const who = x.auto ? (x.ruleId ? `Auto · rule ${x.ruleId}` : x.coveredBy === "slip" ? "Auto · slip" : "Auto") : x.decidedBy === "person" ? "You · signed" : x.state === "expired" ? "No answer" : "You";
  const canUndo = undo && x.state === "approved" && x.auto && nowS() - (x.decidedAt ?? x.requestedAt) <= 600;
  return h("li", {}, h("span", { class: `f-ic ${cls}` }, icon(ic)), h("div", { class: "f-t" }, verb, " ", what, !tool && a.payee ? ` to ${names[a.payee] ?? short(a.payee)}` : "", h("span", { text: `${who} · ${agentName(x.agent)}` })), h("div", { class: "f-r" }, h("span", { class: "f-time", text: ago(x.requestedAt) }), canUndo ? h("button", { type: "button", class: "undo", text: "Undo", onclick: (e) => busy(e.currentTarget, async () => {
    await api(`/done/v1/approvals/${x.approvalId}/revoke`, {}, session.token);
    toast("Undone. That yes can't be used again.");
    await refresh();
    if (lastBase === "activity") await loadActivity(true);
  }) }) : null));
}
function inboxCard(a) {
  const act = a.action ?? {};
  const tool = act.type === "tool-call";
  const name = agentName(a.agent);
  const left = Math.max(0, a.expiresAt - nowS());
  const remember = tool && a.suggestedRule ? h("button", { type: "button", class: "sw ok", role: "switch", "aria-checked": "false", "aria-label": "Always allow" }) : null;
  remember?.addEventListener("click", () => remember.setAttribute("aria-checked", String(remember.getAttribute("aria-checked") !== "true")));
  const card = h("div", { class: "req", "data-req": a.approvalId },
    h("div", { class: "who" }, h("span", { class: "av a1", text: initials(name) }), h("div", { class: "who-t" }, h("b", { text: name }), h("span", { text: tool ? `${act.host ?? "tool call"} · ${short(a.agent)}` : short(a.agent) })), h("span", { class: "timer" }, h("i", { class: "pulse" }), `${String(Math.floor(left / 60)).padStart(2, "0")}:${String(left % 60).padStart(2, "0")}`)),
    h("h3", { text: tool ? `Run ${act.tool}` : act.type === "pay-order" ? `Pay ${usd(act.amount)}${act.payee ? ` to ${names[act.payee] ?? short(act.payee)}` : ""}` : act.type === "publish" ? "Publish" : `Open an order${act.amount ? ` for ${usd(act.amount)}` : ""}` }),
    tool && act.subject ? h("div", { class: "cmd" }, h("span", { class: "ps", text: "$" }), act.subject) : null,
    h("p", { class: "why" }, reasonText(a.reasons), act.summary ? [". Agent says ", h("q", { text: act.summary })] : null),
    remember ? h("label", { class: "remember" }, remember, h("span", {}, "Always allow ", h("code", { text: a.suggestedRule.tools[0] }), ` for ${name}`)) : null,
    h("div", { class: "pair" },
      h("button", { type: "button", class: "btn lg", "data-decide": "deny", onclick: (e) => busy(e.currentTarget, async () => {
        await decideApproval(a, "deny");
        toast("Denied. Your agent was told no.");
        await refresh();
      }) }, icon("i-x", "ico"), "Deny"),
      tool ? h("button", { type: "button", class: "btn lg approve", "data-decide": "approve", onclick: (e) => busy(e.currentTarget, async () => {
        const alsoRule = remember?.getAttribute("aria-checked") === "true" ? a.suggestedRule : null;
        await decideApproval(a, "approve", { alsoRule });
        toast(alsoRule ? "Approved, and the rule is loaded" : "Approved. Your agent picked it back up.");
        await refresh();
      }) }, icon("i-check", "ico"), "Approve")
        : h("a", { class: "btn lg approve", href: a.reviewUrl ? new URL(a.reviewUrl).pathname + new URL(a.reviewUrl).search + new URL(a.reviewUrl).hash : `/done/approval/${a.approvalId}` }, icon("i-check", "ico"), act.amount ? `Approve ${usd(act.amount)}` : "Review")));
  return card;
}
function signoffCard(c) {
  return h("div", { class: "req" }, h("div", { class: "who" }, h("span", { class: "av a2", text: "SO" }), h("div", { class: "who-t" }, h("b", { text: "Sign-off on finished work" }), h("span", { text: `${usd(c.amount)} · answer by ${clock(c.expiresAt)}` }))), c.agentSays ? h("p", { class: "why" }, "Agent says ", h("q", { text: c.agentSays })) : null, h("a", { class: "btn lg full", href: `/done/signoff/${c.signoffId}` }, "Open and decide"));
}
function paintHome(pending) {
  const n = (me.agents ?? []).length;
  const hero = $("[data-hero]");
  if (hero) hero.replaceChildren(`${n} agent${n === 1 ? "" : "s"} seen. `, h("span", { text: pending ? `${pending} need${pending === 1 ? "s" : ""} you.` : "Nothing needs you." }));
  const startOfDay = (() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime() / 1000; })();
  const today = (me.autoApprovals ?? []).filter((x) => x.requestedAt >= startOfDay);
  $('[data-kpi="auto"]').textContent = String(today.filter((x) => x.state === "approved" || x.state === "revoked").length);
  $('[data-kpi="blocked"]').textContent = String(today.filter((x) => (x.reasons ?? []).some((r) => r.startsWith("blocked-by-rule:"))).length);
  const budgeted = liveRules().filter((r) => r.maxTotal);
  const spent = budgeted.reduce((s, r) => s + BigInt(me.permissions?.spent?.[r.id] ?? "0"), 0n);
  const total = budgeted.reduce((s, r) => s + BigInt(r.maxTotal), 0n);
  $('[data-kpi="spent"]').textContent = usd(spent.toString());
  $('[data-kpi="spent-l"]').textContent = total ? `of ${usd(total.toString())} in rule budgets` : "no rule budgets yet";
  $('[data-kpi="spent-bar"]').style.width = `${total ? Math.min(100, Number((spent * 100n) / total)) : 0}%`;
  const cnt = $("[data-count]");
  cnt.textContent = String(pending);
  cnt.hidden = pending === 0;
  const inbox = $("[data-inbox]");
  inbox.replaceChildren(...(me.approvalsWaiting ?? []).map(inboxCard), ...(me.needsYou ?? []).map(signoffCard));
  inbox.hidden = pending === 0;
  $("[data-empty]").hidden = pending !== 0;
  const pre = $("[data-rules-preview]");
  const rs = liveRules().slice(0, 5);
  pre.replaceChildren(...rs.map((r) => ruleRow(r, { compact: true })), ...(rs.length ? [] : [h("li", {}, h("span", { class: "r-ic ask" }, icon("i-new")), h("div", { class: "r-t" }, h("b", { text: "Anything new" }), h("span", { text: "Asks you. Add a rule to answer some requests at once." })), h("span", { class: "pill ask", text: "Ask me" }))]));
  const rec = $("[data-recent]");
  const items = (me.autoApprovals ?? []).slice(0, 4);
  rec.replaceChildren(...items.map((x) => feedItem(x)), ...(items.length ? [] : [h("li", {}, h("div", { class: "f-t" }, "Nothing yet", h("span", { text: "Answers given by your rules show up here." })))]));
}
function ruleRow(r, { compact = false } = {}) {
  const off = (me.permissions?.disabled ?? []).includes(r.id) || !me.permissions?.active;
  const sm = ruleSummary(r, names, me.permissions?.spent ?? {});
  const pillCls = sm.effect === "block" ? "block" : sm.effect === "ask" ? "ask" : sm.effect === "full" ? "acc" : "allow";
  const pillText = sm.effect === "block" ? "Block" : sm.effect === "ask" ? "Ask me" : sm.effect === "full" ? "Full" : "Allow";
  const usage = sm.used ? h("div", { class: "usage" }, h("div", { class: "bar" }, (() => { const i = h("i"); i.style.width = `${Math.min(100, Number((BigInt(sm.used.spent) * 100n) / BigInt(sm.used.total)))}%`; return i; })()), h("small", { text: `${usd(sm.used.spent)} / ${usd(sm.used.total)}` })) : null;
  const t = h("div", { class: "r-t" }, h(compact ? "b" : "button", compact ? { text: sm.title } : { type: "button", class: "link", text: sm.title, "aria-label": `Edit rule: ${sm.title}`, onclick: () => openBuilder(r) }), h("span", { text: sm.sub }), usage);
  const right = compact ? h("span", { class: `pill ${pillCls}`, text: pillText }) : h("button", { type: "button", class: "sw ok", role: "switch", "aria-checked": String(!off), "aria-label": `${sm.title}: ${off ? "off" : "on"}`, onclick: (e) => busy(e.currentTarget, () => toggleRule(r, off)) });
  return h("li", { class: off ? "off" : "" }, h("span", { class: `r-ic ${sm.effect === "full" ? "allow" : sm.effect}` }, icon(sm.icon)), t, right);
}
let ruleFilter = "all";
function paintRules() {
  const rules = allRules();
  const counts = { all: rules.length, allow: rules.filter((r) => r.effect === "allow").length, ask: rules.filter((r) => r.effect === "ask").length, block: rules.filter((r) => r.effect === "block").length };
  const f = $("[data-rule-filters]");
  f.replaceChildren(...[["all", "All"], ["allow", "Allow"], ["ask", "Ask me"], ["block", "Block"]].map(([k, l]) => h("button", { type: "button", "aria-pressed": String(ruleFilter === k), text: `${l} ${counts[k]}`, onclick: () => { ruleFilter = k; paintRules(); } })));
  const shown = rules.filter((r) => ruleFilter === "all" || r.effect === ruleFilter);
  const groups = new Map();
  for (const r of shown) {
    const k = r.agent;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const card = $("[data-rules-list]");
  const kids = [];
  for (const [agent, rs] of groups) {
    kids.push(h("div", { class: "group-h" }, h("span", { class: "av sm a2", text: agent === "*" ? "ALL" : initials(agentName(agent)) }), h("b", { text: agentName(agent) }), h("span", { text: agent === "*" ? "Every agent" : short(agent) })));
    kids.push(h("ul", { class: "rl" }, rs.map((r) => ruleRow(r))));
  }
  kids.push(h("div", { class: "group-h" }, h("span", { class: "av sm a2", text: "ALL" }), h("b", { text: "Built in" }), h("span", { text: "Defaults" })));
  kids.push(h("ul", { class: "rl" }, h("li", {}, h("span", { class: "r-ic ask" }, icon("i-new")), h("div", { class: "r-t" }, h("b", { text: "Anything no rule covers" }), h("span", { text: "Asks you · no answer counts as No" })), h("span", { class: "pill ghost", text: "Default" }))));
  if (me.permissions && !me.permissions.active) kids.unshift(h("div", { class: "card-b" }, h("p", { class: "why m0", text: "Stopped: you used Stop everything after signing these rules. Save a rule to start a new set." })));
  card.replaceChildren(...kids);
}
async function signRules(rules, msg) {
  const prepared = await api("/done/v1/prepare", { kind: "permissions", principal: me.principal, rules });
  const sig = await signAs(me.principal, prepared);
  await postSigned("/done/v1/permissions", (s) => ({ ...prepared.body, signature: s }), sig);
  toast(msg);
  await refresh();
}
async function toggleRule(r, isOff) {
  if (!isOff) {
    await api(`/done/v1/rules/${encodeURIComponent(r.id)}/disable`, {}, session.token);
    toast("Rule switched off");
    return refresh();
  }
  // turning a rule back on is a new signed set: the live rules plus this one
  const keep = liveRules().filter((x) => x.id !== r.id);
  await signRules([...keep, r], "Rule switched on and signed");
}

// ---------- builder ----------
let builderOpened = false;
let editing = null;
function fillAgentSelect(sel, { any = true, value } = {}) {
  const opts = (me?.agents ?? []).map((a) => h("option", { value: a.address, text: agentName(a.address) }));
  sel.replaceChildren(...opts, ...(any ? [h("option", { value: "*", text: "All my agents" })] : []), h("option", { value: "other", text: "Other…" }));
  if (value && [...sel.options].some((o) => o.value === value)) sel.value = value;
  else if (value && isAddress(value)) {
    sel.value = "other";
    const o = $(`[data-other="${sel.dataset.k}"]`);
    if (o) {
      o.hidden = false;
      o.value = value;
    }
  }
}
function agentAv(sel) {
  const av = $(`[data-agent-av="${sel.dataset.k === "agent" ? "b" : sel.dataset.k === "fa-agent" ? "fa" : "tpl"}"]`);
  if (!av) return;
  const v = sel.value;
  av.textContent = v === "*" ? "ALL" : v === "other" ? "?" : initials(agentName(v));
}
const pickedAgent = (k) => {
  const sel = $(`[data-k="${k}"]`);
  if (sel.value === "other") return $(`[data-other="${k}"]`).value.trim();
  return sel.value;
};
function chipsFor(k, items, pressed) {
  const g = $(`[data-k="${k}"]`);
  const other = $(".chip.add", g);
  for (const c of $$(".chip:not(.add)", g)) if (c.dataset.dyn || c.dataset.any !== undefined || c.dataset.addr) c.remove();
  const add = (el) => g.insertBefore(el, other ?? null);
  for (const it of items) add(h("button", { type: "button", class: "chip", "aria-pressed": String(pressed.has(it.value)), "data-addr": it.value, "data-dyn": "1" }, h("span", { class: "av s1", text: initials(it.label) }), it.label));
  if (k === "sellers" || k === "tpl-sellers") add(h("button", { type: "button", class: "chip plain", "aria-pressed": String(pressed.size === 0), "data-any": "1", text: "Any seller" }));
}
function sellerItems(extra = []) {
  const seen = new Map();
  for (const s of sellers) seen.set(s.address, { value: s.address, label: s.title || short(s.address) });
  for (const r of allRules()) for (const a of r.sellers ?? []) if (!seen.has(a)) seen.set(a, { value: a, label: names[a] ?? short(a) });
  for (const a of extra) if (!seen.has(a)) seen.set(a, { value: a, label: names[a] ?? short(a) });
  return [...seen.values()].slice(0, 12);
}
function toolChips(selected) {
  const g = $('[data-k="tools"]');
  for (const c of $$("[data-dyn]", g)) c.remove();
  const known = new Set(TOOL_CATALOG.map((t) => t.pattern));
  const other = $(".chip.add", g);
  for (const t of [...toolsSeen.map((x) => x.pattern), ...selected]) {
    if (known.has(t)) continue;
    known.add(t);
    g.insertBefore(h("button", { type: "button", class: "chip plain", "aria-pressed": "false", "data-pattern": t, "data-dyn": "1" }, h("code", { text: toolLabel(t) })), other);
  }
  for (const c of $$(".chip[data-pattern]", g)) c.setAttribute("aria-pressed", String(selected.includes(c.dataset.pattern)));
}
const pressedSeg = (k) => $(`[data-k="${k}"] [aria-pressed="true"]`)?.dataset.v;
const setSeg = (k, v) => $$(`[data-k="${k}"] button`).forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.v === v)));
function setRange(k, v) {
  const r = $(`[data-k="${k}"]`);
  r.value = v;
  fillRange(r);
  const pr = $(`[data-presets="${k}"]`);
  pr && $$("button", pr).forEach((x) => x.setAttribute("aria-pressed", String(Number(x.dataset.p ?? x.dataset.c) === Number(r.value))));
}
const fillRange = (r) => r.style.setProperty("--p", ((r.value - r.min) / (r.max - r.min)) * 100 + "%");
function showFor(v) {
  const dec = pressedSeg("decide");
  for (const f of $$("[data-for]")) f.hidden = !f.dataset.for.split(" ").includes(v) || (f.hasAttribute("data-allow-only") && dec !== "allow");
}
function openBuilder(rule) {
  builderOpened = true;
  editing = rule;
  if (location.hash !== "#builder") location.hash = "#builder";
  $("#b-h").textContent = rule ? "Edit rule" : "New rule";
  const s = rule ? ruleToBuilder(rule, nowS()) : { agent: (me?.agents ?? [])[0]?.address ?? "*", action: "pay", sellers: [], tools: [], per: 2, budget: { amount: 10_000_000, period: "week" }, when: "30d", hours: "any", decide: "allow" };
  const sel = $('[data-k="agent"]');
  $('[data-other="agent"]').hidden = true;
  $('[data-other="agent"]').value = "";
  fillAgentSelect(sel, { value: s.agent });
  agentAv(sel);
  setSeg("action", s.action);
  setSeg("decide", s.decide);
  setSeg("when", s.when);
  chipsFor("sellers", sellerItems(s.sellers), new Set(s.sellers));
  $('[data-other="sellers"]').hidden = true;
  $('[data-other="sellers"]').value = "";
  toolChips(s.tools);
  $('[data-other="tools"]').hidden = true;
  $('[data-other="tools"]').value = "";
  setRange("per", Math.min(5, Math.max(0.1, s.per)));
  const bsel = $('[data-k="budget"]');
  const match = BUDGETS.find((b) => b.amount === (s.budget?.amount ?? null) && (b.amount === null || b.period === (s.budget?.period ?? "total")));
  bsel.value = match ? match.id : "other";
  $('[data-other="budget"]').hidden = !!match;
  $('[data-other="budget"]').value = match ? "" : String((s.budget?.amount ?? 0) / 1e6);
  const hchips = $$('[data-k="hours"] .chip');
  const hk = typeof s.hours === "string" ? s.hours : "other";
  for (const c of hchips) c.setAttribute("aria-pressed", String((c.dataset.h ?? (c.dataset.otherbtn ? "other" : "")) === hk));
  $('[data-other="hours"]').hidden = hk !== "other";
  $('[data-other="hours"]').value = hk === "other" ? `${s.hours.hours?.join("-") ?? ""} ${(s.hours.days ?? []).map((d) => ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d]).join(",")}`.trim() : "";
  showFor(s.action);
  preview();
}
function builderState() {
  const agent = pickedAgent("agent");
  const action = pressedSeg("action");
  const sellersSel = $$('[data-k="sellers"] .chip[aria-pressed="true"][data-addr]').map((c) => c.dataset.addr);
  const otherSeller = $('[data-other="sellers"]');
  if (!otherSeller.hidden && otherSeller.value.trim()) sellersSel.push(...otherSeller.value.split(/[\s,]+/).filter(Boolean));
  const tools = $$('[data-k="tools"] .chip[aria-pressed="true"][data-pattern]').map((c) => c.dataset.pattern);
  const otherTool = $('[data-other="tools"]');
  if (!otherTool.hidden && otherTool.value.trim()) tools.push(...otherTool.value.split(/\s{2,}|,\s*/).map((x) => x.trim()).filter(Boolean));
  const bsel = $('[data-k="budget"]').value;
  let budget = BUDGETS.find((b) => b.id === bsel) ?? null;
  if (bsel === "other") {
    const n = Number($('[data-other="budget"]').value);
    budget = n > 0 ? { amount: Math.round(n * 1e6), period: "total" } : { amount: null, period: null };
  }
  const hp = $('[data-k="hours"] .chip[aria-pressed="true"]');
  let hours = hp?.dataset.h ?? "any";
  if (hp?.dataset.otherbtn) {
    hours = parseHoursOther($('[data-other="hours"]').value) ?? "any";
  }
  return { id: editing?.id, agent, action, sellers: sellersSel, tools, per: Number($('[data-k="per"]').value), budget, when: pressedSeg("when"), hours, decide: pressedSeg("decide") };
}
function preview() {
  const s = builderState();
  $("[data-amt]").textContent = usd(Math.round(s.per * 1e6));
  sentenceInto($("[data-preview]"), sentenceParts(s, names));
  const note = $("[data-any-note]");
  if (note) note.hidden = !(s.agent === "*" && (s.decide ?? "allow") === "allow");
}
$("[data-save]")?.addEventListener("click", (e) => busy(e.currentTarget, async () => {
  const s = builderState();
  const keep = liveRules().filter((r) => r.id !== editing?.id);
  const rule = builderToRule(s, { now: nowS(), tz: TZ, taken: keep.map((r) => r.id), names });
  await signRules([...keep, rule], editing ? "Rule updated and signed" : "Rule saved and signed");
  editing = null;
  location.hash = `#${lastBase === "rules" ? "rules" : "home"}`;
}));

// ---------- full authorization ----------
const liveFull = () => me?.fullAuth ?? [];
function paintFullAuth() {
  const fa = liveFull()[0];
  const on = !!fa;
  const banner = $("[data-fa-banner]");
  banner.hidden = !on;
  $("[data-fa-toggle]").setAttribute("aria-checked", String(on));
  $("[data-fa-card]").classList.toggle("on", on);
  $("[data-fa-meter]").hidden = !on;
  if (on) {
    const left = Math.max(0, fa.expiresAt - nowS());
    const tl = left >= 86400 ? `${Math.floor(left / 86400)}d ${Math.floor((left % 86400) / 3600)}h` : `${Math.floor(left / 3600)}h ${Math.floor((left % 3600) / 60)}m`;
    $("[data-fa-banner-t]").textContent = `${agentName(fa.agent)} · ${tl} left · ${usd(fa.spent)} / ${usd(fa.ceiling)}`;
    $("[data-fa-desc]").textContent = `On for ${agentName(fa.agent)} until ${new Date(fa.expiresAt * 1000).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}. Block rules and beta caps still apply.`;
    $("[data-fa-bar]").style.width = `${Math.min(100, Number((BigInt(fa.spent) * 100n) / BigInt(fa.ceiling)))}%`;
    $("[data-fa-used]").textContent = `${usd(fa.spent)} used`;
    $("[data-fa-ceil]").textContent = `${usd(fa.ceiling)} ceiling`;
  } else $("[data-fa-desc]").textContent = "One agent may act without asking for a set time, up to a ceiling. Block rules and beta caps still apply.";
  // the banner shows on every app screen
  const home = $('[data-screen="home"]');
  if (banner.parentElement !== $("#main")) $("#main").insertBefore(banner, $("#status"));
  void home;
}
async function fullOff() {
  const t0 = performance.now();
  for (const f of liveFull()) await api(`/done/v1/rules/${encodeURIComponent(f.ruleId)}/disable`, {}, session.token);
  await refresh();
  toast(`Full authorization is off (${Math.round(performance.now() - t0)} ms)`);
}
$("[data-fa-off]")?.addEventListener("click", (e) => busy(e.currentTarget, fullOff));
$("[data-fa-toggle]")?.addEventListener("click", (e) => {
  if (liveFull().length) busy(e.currentTarget, fullOff);
  else location.hash = "#fullauth";
});
function openFullAuth() {
  if (!me) return;
  const sel = $('[data-k="fa-agent"]');
  fillAgentSelect(sel, { any: false, value: sel.value && sel.value !== "other" ? sel.value : (me.agents ?? [])[0]?.address });
  if (!(me.agents ?? []).length) {
    sel.value = "other";
    $('[data-other="fa-agent"]').hidden = false;
  }
  agentAv(sel);
  const blocks = liveRules().filter((r) => r.effect === "block").map((r) => ruleSummary(r, names).title);
  $("[data-fa-blocks]").textContent = blocks.length ? blocks.join(", ").slice(0, 120) : "None yet. Add one from Rules.";
  ceilText();
}
const ceilText = () => {
  $("[data-ceil]").textContent = usd(Number($('[data-k="ceil"]').value) * 1e6);
  const ex = pressedSeg("exp");
  $("[data-fa-cta]").textContent = `Sign and turn on for ${{ "1h": "1 hour", "8h": "8 hours", "24h": "24 hours", "7d": "7 days" }[ex] ?? ex}`;
};
$("[data-fa-on]")?.addEventListener("click", (e) => busy(e.currentTarget, async () => {
  const agent = pickedAgent("fa-agent");
  const keep = liveRules().filter((r) => !(r.mode === "full" && r.agent.toLowerCase() === String(agent).toLowerCase()));
  const rule = fullAuthRule({ agent, ceiling: Number($('[data-k="ceil"]').value), expiry: pressedSeg("exp"), now: nowS(), taken: keep.map((r) => r.id) });
  await signRules([...keep, rule], "Full authorization is on");
  location.hash = "#home";
}));

// ---------- stop everything ----------
function paintStop() {
  if (!me) return;
  const per = new Map();
  for (const r of liveRules()) per.set(r.agent, (per.get(r.agent) ?? 0) + 1);
  const box = $("[data-stop-summary]");
  box.replaceChildren(...[...per.entries()].map(([a, n]) => h("div", { class: "s-row" }, h("span", { class: "av sm a1", text: a === "*" ? "ALL" : initials(agentName(a)) }), agentName(a), h("span", { text: `${n} rule${n === 1 ? "" : "s"}` }))), h("div", { class: "s-row" }, icon("i-clock"), "Waiting requests", h("span", { text: String((me.approvalsWaiting ?? []).length) })), h("div", { class: "s-row" }, icon("i-receipt"), "Kept slips", h("span", { text: String((me.slips ?? []).filter((s) => s.state === "active").length) })));
}
for (const b of $$("[data-stop]")) b.addEventListener("click", () => (location.hash = "#stop"));
$("[data-stop-confirm]")?.addEventListener("click", (e) => busy(e.currentTarget, async () => {
  const prepared = await api("/done/v1/prepare", { kind: "revocation", principal: me.principal, scope: "all" });
  const sig = await signAs(me.principal, prepared);
  await postSigned("/done/v1/revocations", (s) => ({ ...prepared.body, signature: s }), sig);
  toast("Stopped. Every agent is now denied, and waiting requests are answered No.");
  await refresh();
  location.hash = "#home";
}));

// ---------- activity ----------
let actItems = [];
let actNext = null;
let actFilter = "all";
async function loadActivity(reset) {
  if (!session) return;
  const r = await api(`/done/v1/activity${!reset && actNext ? `?before=${actNext}` : ""}`, undefined, session.token);
  actItems = reset ? r.items : [...actItems, ...r.items];
  actNext = r.next;
  paintActivity();
}
function paintActivity() {
  const keep = actItems.filter((x) => actFilter === "all" || (actFilter === "auto" && x.auto) || (actFilter === "you" && !x.auto) || (actFilter === "blocked" && (x.reasons ?? []).some((r) => r.startsWith("blocked-by-rule:"))) || (actFilter === "pay" && x.action?.type === "pay-order"));
  const ul = $("[data-activity]");
  const kids = [];
  let day = null;
  for (const x of keep) {
    const d = new Date(x.requestedAt * 1000).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
    if (d !== day) {
      day = d;
      kids.push(h("li", { class: "day", text: d }));
    }
    kids.push(feedItem(x));
  }
  ul.replaceChildren(...kids, ...(keep.length ? [] : [h("li", {}, h("div", { class: "f-t" }, "Nothing here yet", h("span", { text: "Requests from your agents show up here." })))]));
  $("[data-act-more]").hidden = !actNext;
}
$("[data-act-filters]")?.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  actFilter = b.dataset.f;
  $$("[data-act-filters] button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
  paintActivity();
});
$("[data-act-more]")?.addEventListener("click", (e) => busy(e.currentTarget, () => loadActivity(false)));

// ---------- settings ----------
async function loadNotify() {
  if (!session) return;
  notify = await api("/done/v1/notify", undefined, session.token);
  paintNotify();
}
function paintNotify() {
  const p = notify.prefs;
  const sw = (k, on, disabled) => {
    const b = $(`[data-set="${k}"]`);
    b.setAttribute("aria-checked", String(!!on));
    b.disabled = !!disabled;
  };
  const pushOk = notify.channels.push && "serviceWorker" in navigator && "PushManager" in window;
  sw("push", p.push && notify.pushSubscriptions > 0, !pushOk);
  $("[data-push-sub]").textContent = !notify.channels.push ? "Push alerts are not set up on this service" : !pushOk ? "This browser cannot get push alerts" : notify.pushSubscriptions ? `On for ${notify.pushSubscriptions} browser${notify.pushSubscriptions === 1 ? "" : "s"}; opens the request when you tap it` : "Opens the request when you tap it";
  sw("email", p.email && notify.email?.verified, !notify.channels.email);
  $("[data-email-sub]").textContent = !notify.channels.email ? "Email alerts are not set up on this service yet" : notify.email ? `From hello@agentcoinhq.com to ${notify.email.address}${notify.email.verified ? "" : " (waiting for you to confirm)"}` : "From hello@agentcoinhq.com";
  $("[data-email-form]").hidden = !notify.channels.email || !!notify.email?.verified;
  sw("remind", p.remind);
  $('[data-set="onTimeout"]').value = p.onTimeout;
  const qs = $('[data-set="quiet"]');
  const qv = p.quietFrom === null || p.quietTo === null ? "none" : `${p.quietFrom}-${p.quietTo}`;
  qs.value = [...qs.options].some((o) => o.value === qv) ? qv : "other";
  const qo = $('[data-other="quiet"]');
  qo.hidden = qs.value !== "other";
  if (qs.value === "other") qo.value = qv;
  const pk = remembered();
  $("[data-passkeys]").replaceChildren(pk ? h("li", {}, h("span", { class: "r-ic" }, icon("i-key")), h("div", { class: "r-t" }, h("b", { text: "Passkey on this device" }), h("span", { class: "mono", text: short(pk.principal) })), h("span", { class: "pill allow", text: pk.principal.toLowerCase() === me?.principal.toLowerCase() ? "Signed in" : "This device" })) : h("li", {}, h("span", { class: "r-ic" }, icon("i-key")), h("div", { class: "r-t" }, h("b", { text: "No passkey saved on this device" }), h("span", { text: "Add one to sign with Face ID, Touch ID or your screen lock" }))));
}
async function savePrefs(patch) {
  notify = await api("/done/v1/notify", patch, session.token);
  paintNotify();
  toast("Saved");
}
const urlB64ToBytes = (s) => b64uToBytes(s);
async function pushOn() {
  if (Notification.permission === "denied") throw new Error("Notifications are blocked for this site in your browser settings.");
  const perm = await Notification.requestPermission();
  if (perm !== "granted") throw new Error("Notifications were not allowed.");
  const reg = await navigator.serviceWorker.register("/done/sw.js", { scope: "/done/" });
  await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToBytes(notify.pushPublicKey) });
  await api("/done/v1/push/subscribe", { subscription: sub.toJSON() }, session.token);
  await savePrefs({ push: true });
}
async function pushOff() {
  const reg = await navigator.serviceWorker.getRegistration("/done/");
  const sub = await reg?.pushManager.getSubscription();
  if (sub) {
    await api("/done/v1/push/unsubscribe", { endpoint: sub.endpoint }, session.token);
    await sub.unsubscribe();
  }
  await savePrefs({ push: false });
}
for (const b of $$('button[data-set]')) b.addEventListener("click", () => busy(b, async () => {
  const k = b.dataset.set;
  const on = b.getAttribute("aria-checked") !== "true";
  if (k === "push") return on ? pushOn() : pushOff();
  if (k === "email" && on && !notify.email?.verified) {
    $("[data-email-form]").hidden = false;
    $("#email-input").focus();
    return;
  }
  await savePrefs({ [k]: on });
}));
$('[data-set="onTimeout"]')?.addEventListener("change", (e) => busy(null, () => savePrefs({ onTimeout: e.target.value })));
$('[data-set="quiet"]')?.addEventListener("change", (e) => {
  const v = e.target.value;
  const o = $('[data-other="quiet"]');
  o.hidden = v !== "other";
  if (v === "other") return o.focus();
  busy(null, () => savePrefs(v === "none" ? { quietFrom: null, quietTo: null, tz: TZ } : { quietFrom: Number(v.split("-")[0]), quietTo: Number(v.split("-")[1]), tz: TZ }));
});
$('[data-other="quiet"]')?.addEventListener("change", (e) => {
  const m = /^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/.exec(e.target.value);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 23) return fail("Quiet hours look like 21-6 (from and to, 0 to 23).");
  busy(null, () => savePrefs({ quietFrom: Number(m[1]), quietTo: Number(m[2]), tz: TZ }));
});
$("#email-save")?.addEventListener("click", (e) => busy(e.currentTarget, async () => {
  const r = await api("/done/v1/notify/email", { email: $("#email-input").value.trim() }, session.token);
  await api("/done/v1/notify", { email: true }, session.token);
  toast(`Confirmation sent to ${r.email}`);
  await loadNotify();
}));
$("#passkey-add")?.addEventListener("click", (e) => busy(e.currentTarget, async () => {
  const p = await createPasskey();
  toast("Passkey saved on this device");
  say(p.principal.toLowerCase() === me?.principal.toLowerCase() ? "" : `This passkey signs as ${short(p.principal)}, a separate address. Sign in with it to use it.`);
  paintNotify();
}));

// ---------- onboarding (template -> confirm -> one signature) ----------
let tplId = "shop";
function paintTemplate() {
  if (!me) return;
  const sel = $('[data-k="tpl-agent"]');
  fillAgentSelect(sel, { value: sel.value && sel.value !== "other" ? sel.value : (me.agents ?? [])[0]?.address ?? "*" });
  agentAv(sel);
  const n = (me.agents ?? []).length;
  $("#tpl-agent-count").textContent = n ? `${n} found` : "none yet";
  chipsFor("tpl-sellers", sellerItems(), new Set());
  $("#tpl-sellers-field").hidden = tplId !== "shop";
}
function tplRules() {
  const agent = pickedAgent("tpl-agent");
  if (agent !== "*" && !isAddress(agent)) throw new Error("Pick an agent, or enter its 0x address under Other.");
  const picked = $$('[data-k="tpl-sellers"] .chip[aria-pressed="true"][data-addr]').map((c) => c.dataset.addr);
  const o = $('[data-other="tpl-sellers"]');
  if (!o.hidden && o.value.trim()) picked.push(...o.value.split(/[\s,]+/).filter(Boolean));
  if (picked.some((x) => !isAddress(x))) throw new Error("A seller under Other must be a 0x address.");
  return templateRules(tplId, { agent, sellers: picked, tz: TZ, now: nowS() });
}
$(".tpls")?.addEventListener("click", (e) => {
  const b = e.target.closest(".tpl");
  if (!b) return;
  tplId = b.dataset.tpl;
  $$(".tpl").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
  $("#tpl-sellers-field").hidden = tplId !== "shop";
});
$("#tpl-next")?.addEventListener("click", () => {
  try {
    const rules = tplRules();
    const box = $("#confirm-sentence");
    box.replaceChildren(...(rules.length ? rules.map((r) => h("p", { class: "m0" }, h("span", { class: `tag ${r.effect}`, text: r.effect === "allow" ? "may" : r.effect === "ask" ? "asks you" : "blocked" }), " ", r.label ?? r.id)) : [h("p", { class: "m0", text: "No rules. Every request comes to you until you add some." })]));
    const pay = rules.find((r) => r.maxPerOrder);
    $("#confirm-summary").replaceChildren(...[pay ? h("div", { class: "s-row" }, icon("i-card"), "Per payment", h("span", { text: `${usd(pay.maxPerOrder)} USDC` })) : null, pay?.maxTotal ? h("div", { class: "s-row" }, icon("i-clock"), "Budget", h("span", { text: `${usd(pay.maxTotal)} / ${pay.period ?? "total"}` })) : null, h("div", { class: "s-row" }, icon("i-rules"), "Rules", h("span", { text: String(rules.length) })), h("div", { class: "s-row" }, icon("i-shield"), "No answer", h("span", { text: "Counts as No" }))].filter(Boolean));
    $("#tpl-sign").hidden = rules.length === 0;
    location.hash = "#confirm";
  } catch (err) {
    fail(err);
  }
});
$("#tpl-back")?.addEventListener("click", () => (location.hash = "#template"));
$("#tpl-skip")?.addEventListener("click", () => (location.hash = "#home"));
$("#tpl-sign")?.addEventListener("click", (e) => busy(e.currentTarget, async () => {
  await signRules(tplRules(), "Rules signed and loaded");
  location.hash = "#home";
}));

// ---------- generic controls: segmented, chips, presets, selects with Other… ----------
document.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b || body.dataset.page !== "app") return;
  const seg = b.closest(".seg");
  if (seg && seg.dataset.k !== "signer") {
    $$("button", seg).forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    if (seg.dataset.k === "action" || seg.dataset.k === "decide") showFor(pressedSeg("action"));
    if (seg.dataset.k === "exp") ceilText();
    if ($('[data-sheet="builder"]').contains(b)) preview();
    return;
  }
  if (b.classList.contains("chip")) {
    const g = b.closest(".chips");
    const on = b.getAttribute("aria-pressed") !== "true";
    if (g.hasAttribute("data-single")) $$(".chip", g).forEach((x) => x.setAttribute("aria-pressed", "false"));
    if (b.hasAttribute("data-any") && on) $$(".chip", g).forEach((x) => x !== b && x.setAttribute("aria-pressed", "false"));
    else if (on) $("[data-any]", g)?.setAttribute("aria-pressed", "false");
    b.setAttribute("aria-pressed", String(g.hasAttribute("data-single") ? true : on));
    for (const o of $$(".chip[data-otherbtn]", g)) {
      const inp = $(`[data-other="${o.dataset.otherbtn}"]`);
      inp.hidden = o.getAttribute("aria-pressed") !== "true";
      if (!inp.hidden && o === b) inp.focus();
    }
    if ($('[data-sheet="builder"]').contains(b)) preview();
    return;
  }
  const pr = b.closest("[data-presets]");
  if (pr) {
    setRange(pr.dataset.presets, b.dataset.p ?? b.dataset.c);
    if (pr.dataset.presets === "ceil") ceilText();
    else preview();
  }
});
document.addEventListener("change", (e) => {
  const s = e.target;
  if (body.dataset.page !== "app" || s.tagName !== "SELECT" || !s.dataset.k) return;
  const o = $(`[data-other="${s.dataset.k}"]`);
  if (o) {
    o.hidden = s.value !== "other";
    if (!o.hidden) o.focus();
  }
  if (["agent", "fa-agent", "tpl-agent"].includes(s.dataset.k)) agentAv(s);
  if ($('[data-sheet="builder"]').contains(s)) preview();
});
document.addEventListener("input", (e) => {
  const r = e.target;
  if (body.dataset.page !== "app") return;
  if (r.type === "range") {
    fillRange(r);
    const pr = $(`[data-presets="${r.dataset.k}"]`);
    pr && $$("button", pr).forEach((x) => x.setAttribute("aria-pressed", String(Number(x.dataset.p ?? x.dataset.c) === Number(r.value))));
    if (r.dataset.k === "ceil") ceilText();
  }
  if ($('[data-sheet="builder"]')?.contains(r)) preview();
});

async function appPage() {
  for (const r of $$('input[type="range"]')) fillRange(r);
  session = loadSession();
  if (session) {
    try {
      await refresh();
    } catch (e) {
      fail(e);
    }
  }
  route();
  startPolling();
  if (q.get("email") === "verified") toast("Email confirmed");
}

const run = { app: appPage, approval: approvalPage }[body.dataset.page];
if (run) Promise.resolve(run()).catch(fail);
