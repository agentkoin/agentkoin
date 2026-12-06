// AgentKoin Done pages: review a slip, sign off on work, see and stop slips. Loaded only on /done pages, from this
// origin. Text from agents or the server is only ever set with textContent; no HTML is built from strings.
import {
  b64uToBytes, chainHex, creationOptions, factRows, formatTime, formatUsdc, hexToBytes, inflateDraft, parseReviewLocation,
  passkeyEnvelope, registrationPayload, requestOptions, walletEnvelope,
} from "./done-core.js";

const $ = (id) => document.getElementById(id);
const body = document.body;
const CHAIN_ID = Number(body.dataset.chainId);
const RP_ID = body.dataset.rpId;
const PK_KEY = "agentkoin-done-passkey";
const SESSION_KEY = "agentkoin-done-session";

function say(msg) {
  const s = $("status");
  if (s) s.textContent = msg;
  const e = $("error");
  if (e) e.hidden = true;
}
function fail(err) {
  const e = $("error");
  const msg = typeof err === "string" ? err : err?.message || "Something went wrong.";
  if (e) {
    e.textContent = msg;
    e.hidden = false;
    e.focus?.();
  }
  const s = $("status");
  if (s) s.textContent = "";
}
function busy(form, on) {
  for (const b of (form ?? document).querySelectorAll("button")) b.disabled = on;
}

async function api(path, payload, token) {
  const headers = { accept: "application/json" };
  if (payload !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(path, { method: payload === undefined ? "GET" : "POST", headers, body: payload === undefined ? undefined : JSON.stringify(payload), credentials: "omit", cache: "no-store" });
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

// ---- passkeys (RP ID from the page; credentials are remembered on this device only as public data) ----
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
  const s = await api("/done/v1/session", {
    challengeId: o.challengeId,
    passkey: { credentialId: cred.id, authenticatorData: bytesB64(cred.response.authenticatorData), clientDataJSON: bytesB64(cred.response.clientDataJSON), signature: hexOf(cred.response.signature) },
  });
  remember(s);
  return s;
}
const bytesB64 = (ab) => {
  const b = new Uint8Array(ab);
  let bin = "";
  for (const x of b) bin += String.fromCharCode(x);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const hexOf = (ab) => "0x" + [...new Uint8Array(ab)].map((x) => x.toString(16).padStart(2, "0")).join("");

/** The passkey to sign with: the one remembered here, else ask to create one or pick an existing one. */
async function pickPasskey() {
  const p = remembered();
  if (p) return p;
  const reuse = window.confirm("No passkey is saved on this device for Done.\n\nOK: use a passkey you made here before.\nCancel: create a new passkey.");
  return reuse ? passkeySignIn() : createPasskey();
}
async function signWithPasskey(passkey, id) {
  say("Follow your device's prompt to sign with your passkey.");
  const cred = await navigator.credentials.get({ publicKey: requestOptions({ challengeBytes: hexToBytes(id), rpId: RP_ID, credentialId: passkey.credentialId }) });
  if (!cred) throw new Error("Nothing was signed.");
  return passkeyEnvelope({ id, passkey, response: cred.response });
}

// ---- wallet (EIP-1193 provider injected by the user's wallet) ----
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
/** Posts a signed object; if a 65-byte signature turns out to come from a smart wallet, retries it as erc1271. */
async function postSigned(path, make, sig, extra = {}) {
  try {
    return await api(path, { ...make(sig), ...extra });
  } catch (e) {
    const reasons = e.body?.reasons ?? [];
    if (sig.scheme === "eip712" && reasons.some((r) => r === "signature-invalid")) return api(path, { ...make({ ...sig, scheme: "erc1271" }), ...extra });
    throw e;
  }
}
const chosen = (form, name) => form.querySelector(`input[name="${name}"]:checked`)?.value;

// ---- /done/review ----
async function reviewPage() {
  let loc, draft;
  try {
    loc = parseReviewLocation(location.search, location.hash);
    draft = loc.draftId ? (await api(`/done/v1/drafts/${loc.draftId}`)).draft : await inflateDraft(loc.fragment);
  } catch (e) {
    $("loading").hidden = true;
    return fail(e.message === "draft too large" ? "This draft is too large to read." : e.message);
  }
  let preview;
  try {
    preview = await api("/done/v1/prepare", { kind: "mandate", draft });
  } catch (e) {
    $("loading").hidden = true;
    return fail(`This draft cannot become a slip: ${e.message}`);
  }
  $("loading").hidden = true;
  $("sentence").textContent = preview.sentence;
  const dl = $("facts");
  for (const [k, v] of factRows(preview.facts)) {
    const dt = document.createElement("dt");
    dt.textContent = k;
    const dd = document.createElement("dd");
    dd.textContent = v;
    dl.append(dt, dd);
  }
  $("intent").textContent = preview.facts.intent;
  $("slip").hidden = false;
  $("sign").hidden = false;
  const form = $("sign-form");
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    busy(form, true);
    try {
      let prepared, sig;
      if (chosen(form, "signer") === "passkey") {
        const pk = await pickPasskey();
        prepared = await api("/done/v1/prepare", { kind: "mandate", draft, principal: pk.principal, passkey: { credentialId: pk.credentialId } });
        sig = await signWithPasskey(pk, prepared.id);
      } else {
        const addr = await walletAddress();
        prepared = await api("/done/v1/prepare", { kind: "mandate", draft, principal: addr });
        sig = await signWithWallet(addr, prepared);
      }
      const keep = $("keep").checked;
      const r = await postSigned(`/done/v1/mailbox/${loc.nonce}`, (s) => ({ mandate: { ...prepared.body, signature: s } }), sig, { keep });
      $("sign").hidden = true;
      $("done").hidden = false;
      $("done-text").textContent = `Your agent can pick up the signed slip now (it waits up to 1 hour). ${r.kept ? "A copy is kept here; you can stop it any time." : "No copy was kept here."}`;
      say("Signed and sent.");
      history.replaceState(null, "", location.pathname);
    } catch (e) {
      fail(e);
    } finally {
      busy(form, false);
    }
  });
  $("decline").addEventListener("click", async () => {
    busy(form, true);
    try {
      await api(`/done/v1/mailbox/${loc.nonce}`, { declined: true });
      $("sign").hidden = true;
      $("done").hidden = false;
      $("done-text").textContent = "You declined. Your agent will be told to stop.";
      say("Declined.");
      history.replaceState(null, "", location.pathname);
    } catch (e) {
      fail(e);
    } finally {
      busy(form, false);
    }
  });
}

// ---- /done/signoff/{id} ----
function signoffPage() {
  const form = $("decide-form");
  if (!form) return;
  const id = body.dataset.signoffId;
  const signer = body.dataset.signer;
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    busy(form, true);
    try {
      const decision = chosen(form, "decision");
      const pct = Number($("percent").value);
      if (decision === "partial" && !(Number.isInteger(pct) && pct >= 1 && pct <= 99)) throw new Error("Enter a whole percent from 1 to 99.");
      const req = { kind: "signoff", signoffId: id, decision, note: $("note").value, payoutBps: decision === "partial" ? pct * 100 : undefined };
      let prepared, sig;
      if (chosen(form, "signer") === "passkey") {
        const pk = await pickPasskey();
        if (pk.principal.toLowerCase() !== signer.toLowerCase()) throw new Error("This passkey did not sign the slip. Use the wallet or passkey that signed it.");
        prepared = await api("/done/v1/prepare", { ...req, principal: pk.principal });
        sig = await signWithPasskey(pk, prepared.id);
      } else {
        const addr = await walletAddress();
        if (addr.toLowerCase() !== signer.toLowerCase()) throw new Error("This wallet did not sign the slip. Switch to the account that signed it.");
        prepared = await api("/done/v1/prepare", { ...req, principal: addr });
        sig = await signWithWallet(addr, prepared);
      }
      const card = await postSigned(`/done/v1/signoffs/${id}/decision`, (s) => ({ ...prepared.body, signature: s }), sig);
      $("card-state").textContent = card.state;
      $("decide").hidden = true;
      say(`Recorded: ${card.state}. Your agent sees it on its next check.`);
    } catch (e) {
      fail(e);
    } finally {
      busy(form, false);
    }
  });
}

// ---- /done/approval/{id} (AD-078) ----
function approvalPage() {
  const form = $("approval-form");
  if (!form) return;
  const id = body.dataset.approvalId;
  const signer = body.dataset.signer;
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    busy(form, true);
    try {
      const req = { kind: "approval", approvalId: id, decision: chosen(form, "decision"), note: $("note").value };
      let prepared, sig;
      if (chosen(form, "signer") === "passkey") {
        const pk = await pickPasskey();
        if (pk.principal.toLowerCase() !== signer.toLowerCase()) throw new Error("This passkey is not the one your agent asked. Use the wallet or passkey named in the request.");
        prepared = await api("/done/v1/prepare", { ...req, principal: pk.principal });
        sig = await signWithPasskey(pk, prepared.id);
      } else {
        const addr = await walletAddress();
        if (addr.toLowerCase() !== signer.toLowerCase()) throw new Error("This wallet is not the one your agent asked. Switch to the account named in the request.");
        prepared = await api("/done/v1/prepare", { ...req, principal: addr });
        sig = await signWithWallet(addr, prepared);
      }
      const a = await postSigned(`/done/v1/approvals/${id}/decision`, (s) => ({ ...prepared.body, signature: s }), sig);
      $("approval-state").textContent = a.state;
      $("decide").hidden = true;
      say(`Recorded: ${a.decision === "approve" ? "yes" : "no"}. Your agent sees it on its next check.`);
    } catch (e) {
      fail(e);
    } finally {
      busy(form, false);
    }
  });
}

// ---- /done/app ----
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
function li(lines, buttons = []) {
  const item = document.createElement("li");
  for (const [i, t] of lines.entries()) {
    const p = document.createElement(i === 0 ? "strong" : "p");
    p.textContent = t;
    item.append(p);
  }
  if (buttons.length) {
    const row = document.createElement("div");
    row.className = "actions";
    for (const b of buttons) row.append(b);
    item.append(row);
  }
  return item;
}
function button(text, cls, onClick) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = cls;
  b.textContent = text;
  b.addEventListener("click", onClick);
  return b;
}
function link(text, href) {
  const a = document.createElement("a");
  a.className = "button";
  a.href = href;
  a.textContent = text;
  return a;
}
async function appPage() {
  let session = loadSession();
  const signedIn = async (s) => {
    session = s;
    saveSession(s);
    await render();
  };
  $("signin-wallet").addEventListener("click", async () => {
    busy($("signin"), true);
    try {
      const addr = await walletAddress();
      const o = await api("/done/v1/webauthn/options", { purpose: "sign-in" });
      const message = o.message;
      say("Check the sign-in message in your wallet.");
      const signature = await provider().request({ method: "personal_sign", params: [message, addr] });
      await signedIn(await api("/done/v1/session", { challengeId: o.challengeId, wallet: { address: addr, signature } }));
    } catch (e) {
      fail(e);
    } finally {
      busy($("signin"), false);
    }
  });
  $("signin-passkey").addEventListener("click", async () => {
    busy($("signin"), true);
    try {
      await signedIn(await passkeySignIn());
    } catch (e) {
      fail(e);
    } finally {
      busy($("signin"), false);
    }
  });
  $("signout").addEventListener("click", async () => {
    try {
      await api("/done/v1/session/end", {}, session?.token);
    } catch {}
    saveSession(null);
    session = null;
    $("dash").hidden = true;
    $("signin").hidden = false;
    say("Signed out.");
  });
  const signRevocation = async (scope, mandateId) => {
    const prepared = await api("/done/v1/prepare", { kind: "revocation", principal: session.principal, scope, mandateId });
    let sig;
    if (session.kind === "passkey") {
      const pk = remembered();
      if (!pk || pk.principal !== session.principal) throw new Error("Sign in with your passkey again to stop slips.");
      sig = await signWithPasskey(pk, prepared.id);
    } else {
      const addr = await walletAddress();
      if (addr.toLowerCase() !== session.principal.toLowerCase()) throw new Error("Switch your wallet to the signed-in account.");
      sig = await signWithWallet(addr, prepared);
    }
    return postSigned("/done/v1/revocations", (s) => ({ ...prepared.body, signature: s }), sig);
  };
  $("stop-all").addEventListener("click", () => {
    $("stop-all").hidden = true;
    $("stop-all-confirm").hidden = false;
    $("stop-all-confirm").focus();
  });
  $("stop-all-confirm").addEventListener("click", async () => {
    busy($("dash"), true);
    try {
      await signRevocation("all");
      say("Everything you signed before now is stopped.");
      $("stop-all-confirm").hidden = true;
      $("stop-all").hidden = false;
      await render();
    } catch (e) {
      fail(e);
    } finally {
      busy($("dash"), false);
    }
  });
  $("rules-example").addEventListener("click", () => {
    const now = Math.floor(Date.now() / 1000);
    $("rules-json").value = JSON.stringify([
      { id: "groceries", effect: "allow", agent: "*", maxPerOrder: "3000000", maxTotal: "20000000", categories: ["groceries"], expiresAt: now + 30 * 86400 },
      { id: "reports", effect: "allow", agent: "*", maxPerOrder: "2000000", categories: ["report"], expiresAt: now + 30 * 86400 },
      { id: "no-big-orders", effect: "block", agent: "*", minAmount: "4000000" },
      { id: "git-read", effect: "allow", agent: "0xYourAgentAddress", actions: ["tool-call"], tools: ["Bash(git status*)", "Bash(git diff*)", "Bash(git log*)", "Read"], expiresAt: now + 30 * 86400 },
      { id: "no-rm", effect: "block", agent: "*", actions: ["tool-call"], tools: ["Bash(rm *)", "Bash(sudo *)"] },
    ], null, 2);
  });
  $("rules-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    busy($("rules-form"), true);
    try {
      let rules;
      try {
        rules = JSON.parse($("rules-json").value || "[]");
      } catch {
        throw new Error("The permissions are not valid JSON.");
      }
      const prepared = await api("/done/v1/prepare", { kind: "permissions", principal: session.principal, rules });
      let sig;
      if (session.kind === "passkey") {
        const pk = remembered();
        if (!pk || pk.principal !== session.principal) throw new Error("Sign in with your passkey again to load permissions.");
        sig = await signWithPasskey(pk, prepared.id);
      } else {
        const addr = await walletAddress();
        if (addr.toLowerCase() !== session.principal.toLowerCase()) throw new Error("Switch your wallet to the signed-in account.");
        sig = await signWithWallet(addr, prepared);
      }
      const r = await postSigned("/done/v1/permissions", (s) => ({ ...prepared.body, signature: s }), sig);
      say(`Loaded ${r.rules} permission(s).`);
      await render();
    } catch (e) {
      fail(e.body?.errors ? `${e.message}: ${e.body.errors.join("; ")}` : e);
    } finally {
      busy($("rules-form"), false);
    }
  });
  async function render() {
    if (!session) return;
    let me;
    try {
      me = await api("/done/v1/me", undefined, session.token);
    } catch (e) {
      if (e.status === 401) {
        saveSession(null);
        session = null;
        $("dash").hidden = true;
        $("signin").hidden = false;
      }
      return fail(e);
    }
    $("signin").hidden = true;
    $("dash").hidden = false;
    $("who").textContent = me.principal;
    const fill = (listId, emptyId, items) => {
      const ul = $(listId);
      ul.replaceChildren(...items);
      $(emptyId).hidden = items.length > 0;
    };
    fill("needs", "needs-empty", me.needsYou.map((c) => li([`Sign-off for ${formatUsdc(c.amount)}`, `Your agent says: ${c.agentSays || "(nothing)"}`, `Answer by ${formatTime(c.expiresAt)}`], [link("Open and decide", `/done/signoff/${c.signoffId}`)])));
    fill("slips", "slips-empty", me.slips.map((s) => li(
      [`${s.state === "active" ? "Active" : s.state === "stopped" ? "Stopped" : s.state === "expired" ? "Ended" : "Not started yet"}: ${s.intent}`, s.sentence, `Spent ${formatUsdc(s.spent)} of ${formatUsdc(s.maxTotal)}; ${s.openOrders} open order(s).`],
      [
        ...(s.state === "active" || s.state === "not-yet-valid" ? [button("Stop this slip", "danger-button", async (ev) => {
          busy($("dash"), true);
          try {
            await signRevocation("one", s.mandateId);
            say("Slip stopped.");
            await render();
          } catch (e) {
            fail(e);
          } finally {
            busy($("dash"), false);
          }
        })] : []),
        button("Delete my copy", "secondary", async () => {
          try {
            await api(`/done/v1/slips/${s.mandateId}/delete`, {}, session.token);
            say("Your copy is deleted. The slip itself still works until it ends or you stop it.");
            await render();
          } catch (e) {
            fail(e);
          }
        }),
      ],
    )));
    const what = (x) => x.action.type === "tool-call" ? `run ${x.action.tool}${x.action.host ? ` in ${x.action.host}` : ""}${x.action.subject ? `: ${x.action.subject.slice(0, 200)}` : ""}` : `${x.action.type}${x.action.amount ? ` of ${formatUsdc(x.action.amount)}` : ""}${x.action.payee ? ` to ${x.action.payee}` : ""}${x.action.skill ? ` (${x.action.skill})` : ""}`;
    fill("asks", "asks-empty", (me.approvalsWaiting ?? []).map((x) => li([`Agent ${x.agent} asks: ${what(x)}`, `Why it needs you: ${x.reasons.join(", ")}`, `Answer by ${formatTime(x.expiresAt)}`], x.reviewUrl ? [link("Review and answer", new URL(x.reviewUrl).pathname + new URL(x.reviewUrl).search + new URL(x.reviewUrl).hash)] : [])));
    const perms = me.permissions;
    const off = new Set(perms?.disabled ?? []);
    fill("rules", "rules-empty", (perms?.rules ?? []).map((r) => li(
      [`${r.effect === "block" ? "Block" : "Allow"} ${r.id}${off.has(r.id) ? " (switched off)" : ""}${perms.active ? "" : " (stopped)"}`, `${r.agent === "*" ? "Any agent with a slip from you" : `Agent ${r.agent}`}; ${(r.actions ?? ["open-order", "pay-order"]).join(", ")}${r.maxPerOrder ? `; up to ${formatUsdc(r.maxPerOrder)} per order` : ""}${r.maxTotal ? `; ${formatUsdc(perms.spent?.[r.id] ?? "0")} used of ${formatUsdc(r.maxTotal)}` : ""}${r.minAmount ? `; from ${formatUsdc(r.minAmount)}` : ""}${r.sellers?.length ? `; sellers ${r.sellers.join(", ")}` : ""}${r.categories?.length ? `; categories ${r.categories.join(", ")}` : ""}${r.tools?.length ? `; tools ${r.tools.join(", ")}` : ""}${r.hosts?.length ? `; apps ${r.hosts.join(", ")}` : ""}${r.expiresAt ? `; until ${formatTime(r.expiresAt)}` : ""}`],
      off.has(r.id) ? [] : [button("Switch off", "danger-button", async () => {
        try {
          await api(`/done/v1/rules/${encodeURIComponent(r.id)}/disable`, {}, session.token);
          say(`Rule ${r.id} is off.`);
          await render();
        } catch (e) {
          fail(e);
        }
      })],
    )));
    if (perms?.rules && !$("rules-json").value) $("rules-json").value = JSON.stringify(perms.rules, null, 2);
    fill("auto", "auto-empty", (me.autoApprovals ?? []).map((x) => li(
      [`${x.state === "revoked" ? "Undone" : x.decision === "approve" ? "Yes" : "No"}: ${what(x)}`, `Agent ${x.agent}; ${x.ruleId ? `rule ${x.ruleId}` : x.coveredBy === "slip" ? "covered by the slip" : (x.reasons ?? []).join(", ")}; ${formatTime(x.requestedAt)}`],
      x.state === "approved" ? [button("Undo this yes", "secondary", async () => {
        try {
          await api(`/done/v1/approvals/${x.approvalId}/revoke`, {}, session.token);
          say("Undone. The agent is told if it asked to be.");
          await render();
        } catch (e) {
          fail(e);
        }
      })] : [],
    )));
    fill("recent", "recent-empty", me.recent.map((c) => li([`${c.state}: ${formatUsdc(c.amount)}`, `Decided ${formatTime(c.decidedAt ?? c.expiresAt)}`])));
  }
  if (session) await render();
}

const run = { review: reviewPage, signoff: signoffPage, approval: approvalPage, app: appPage }[body.dataset.page];
if (run) Promise.resolve(run()).catch(fail);
