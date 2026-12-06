// AgentKoin Done (AD-079): the rule builder <-> agentkoin-done-permissions rule mapping, templates, full authorization
// and plain sentences. Pure functions, no DOM and no network, so the same file runs in the page and in node tests.
// Amounts are USDC base units (1 USDC = 1000000) as decimal strings, like the signed rules.

export const BETA = Object.freeze({ maxPerOrder: 5_000_000, maxTotal: 25_000_000, fullCeiling: 25_000_000, fullSeconds: 7 * 86400, maxValidity: 90 * 86400 });
export const ACTION_OF = Object.freeze({ pay: "pay-order", order: "open-order", tool: "tool-call", publish: "publish" });
export const KIND_OF = Object.freeze({ "pay-order": "pay", "open-order": "order", "tool-call": "tool", publish: "publish" });
/** Tool chips shown before an agent has asked for anything (Claude Code permission syntax). */
export const TOOL_CATALOG = Object.freeze([
  { label: "git status", pattern: "Bash(git status:*)" },
  { label: "git diff", pattern: "Bash(git diff:*)" },
  { label: "npm test", pattern: "Bash(npm test:*)" },
  { label: "Read files", pattern: "Read" },
  { label: "Edit files", pattern: "Edit" },
  { label: "git push", pattern: "Bash(git push:*)" },
  { label: "GitHub MCP", pattern: "mcp__github__*" },
  { label: "Web fetch", pattern: "WebFetch" },
]);
export const BUDGETS = Object.freeze([
  { id: "10-week", label: "$10 per week", amount: 10_000_000, period: "week" },
  { id: "5-day", label: "$5 per day", amount: 5_000_000, period: "day" },
  { id: "25-month", label: "$25 per month", amount: 25_000_000, period: "month" },
  { id: "25-total", label: "$25 in total", amount: 25_000_000, period: "total" },
  { id: "none", label: "No extra budget", amount: null, period: null },
]);
export const WHENS = Object.freeze({ "1h": "1 hour", today: "today", "7d": "7 days", "30d": "30 days" });
export const HOURS = Object.freeze({ any: { label: "Any time" }, weekdays: { label: "Weekdays 9–7", days: [1, 2, 3, 4, 5], hours: [9, 19] }, "nights-off": { label: "Not at night (7 AM–11 PM)", hours: [7, 23] } });
export const FULL_EXPIRY = Object.freeze({ "1h": 3600, "8h": 8 * 3600, "24h": 86400, "7d": 7 * 86400 });

const ADDR = /^0x[0-9a-fA-F]{40}$/;
export const isAddress = (a) => typeof a === "string" && ADDR.test(a);
export const short = (a) => (isAddress(a) ? `${a.slice(0, 6)}…${a.slice(-4)}` : String(a ?? ""));
/** "$2.00" from base units (string or number). */
export function usd(base) {
  if (base === null || base === undefined || base === "") return "$0.00";
  const n = Number(BigInt(String(base))) / 1e6;
  return `$${n.toFixed(2)}`;
}
export const toBase = (dollars) => String(Math.round(Number(dollars) * 1e6));
/** Unix seconds for the end of today in a time zone (approximate to the minute; the rule window only needs the day). */
export function endOfToday(now, tz = "UTC") {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  const p = Object.fromEntries(f.formatToParts(new Date(now * 1000)).map((x) => [x.type, x.value]));
  const passed = Number(p.hour) * 3600 + Number(p.minute) * 60 + Number(p.second);
  return now + (86400 - passed);
}
export function expiryFor(when, now, tz) {
  if (when === "1h") return now + 3600;
  if (when === "today") return endOfToday(now, tz);
  if (when === "7d") return now + 7 * 86400;
  return now + 30 * 86400;
}
const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
/** "Other…" hours: "8-18", "8:00–18:00 Mon–Sat", "9-17 mon,wed,fri". Returns { hours, days? } or null. */
export function parseHoursOther(text) {
  const t = String(text ?? "").toLowerCase().replace(/[–—]/g, "-");
  const m = /(\d{1,2})(?::00)?\s*-\s*(\d{1,2})(?::00)?/.exec(t);
  if (!m) return null;
  const a = Number(m[1]), b = Number(m[2]);
  if (!(a >= 0 && a <= 24 && b >= 0 && b <= 24 && a !== b)) return null;
  const out = { hours: [a, b] };
  const rest = t.slice(m.index + m[0].length);
  const range = /(sun|mon|tue|wed|thu|fri|sat)[a-z]*\s*-\s*(sun|mon|tue|wed|thu|fri|sat)/.exec(rest);
  if (range) {
    const i = DAY_NAMES.indexOf(range[1]), j = DAY_NAMES.indexOf(range[2]);
    const days = [];
    for (let k = i; ; k = (k + 1) % 7) {
      days.push(k);
      if (k === j || days.length > 7) break;
    }
    out.days = days.sort((x, y) => x - y);
  } else {
    const list = [...rest.matchAll(/(sun|mon|tue|wed|thu|fri|sat)/g)].map((x) => DAY_NAMES.indexOf(x[1]));
    if (list.length) out.days = [...new Set(list)].sort((x, y) => x - y);
  }
  return out;
}
export function slug(s, fallback = "rule") {
  const x = String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30);
  return /^[a-z0-9]/.test(x) ? x : fallback;
}
export function uniqueId(base, taken) {
  const t = new Set(taken);
  let id = slug(base);
  if (!t.has(id)) return id;
  for (let i = 2; i < 1000; i++) if (!t.has(`${id}-${i}`)) return `${id}-${i}`;
  return `${id}-${Date.now().toString(36)}`;
}

/**
 * Builder state -> one PermissionRule. s: { agent ("0x…" | "*"), action ("pay"|"order"|"tool"|"publish"), sellers: [addr],
 * tools: [pattern], per (dollars), budget ({ amount: base units | null, period }), when ("1h"|"today"|"7d"|"30d"),
 * hours ("any"|"weekdays"|"nights-off"|{ hours, days? }), decide ("allow"|"ask"|"block"), id?, label? }. o: { now, tz, taken }.
 * Throws Error with a plain message when the state cannot become a valid rule.
 */
export function builderToRule(s, o) {
  const now = o.now;
  const tz = o.tz || "UTC";
  const agent = s.agent === "*" ? "*" : s.agent;
  if (agent !== "*" && !isAddress(agent)) throw new Error("Pick an agent, or enter its 0x address under Other.");
  const action = ACTION_OF[s.action];
  if (!action) throw new Error("Pick an action.");
  const effect = s.decide === "ask" || s.decide === "block" ? s.decide : "allow";
  const r = { id: s.id || uniqueId(`${effect}-${s.action}`, o.taken ?? []), effect, agent, actions: [action] };
  if (action === "tool-call") {
    const tools = [...new Set((s.tools ?? []).filter(Boolean))];
    if (!tools.length) throw new Error("Pick at least one tool.");
    r.tools = tools;
  } else if (action !== "publish") {
    const sellers = [...new Set((s.sellers ?? []).filter(Boolean))];
    if (sellers.some((x) => !isAddress(x))) throw new Error("A seller under Other must be a 0x address.");
    if (sellers.length) r.sellers = sellers;
    if (effect === "allow") {
      const per = Math.round(Number(s.per) * 1e6);
      if (!(per > 0 && per <= BETA.maxPerOrder)) throw new Error("Per payment must be from $0.10 to $5.00 (beta limit).");
      r.maxPerOrder = String(per);
      const b = s.budget;
      if (b && b.amount !== null && b.amount !== undefined) {
        const amt = Number(b.amount);
        if (!(amt > 0 && amt <= BETA.maxTotal)) throw new Error("A budget can be at most $25 (beta limit).");
        if (amt < per) throw new Error("The budget is smaller than one payment.");
        r.maxTotal = String(amt);
        if (b.period && b.period !== "total") r.period = b.period;
      }
    }
  }
  const h = typeof s.hours === "string" ? HOURS[s.hours] : s.hours;
  if (h && (h.hours || h.days)) {
    r.tz = tz;
    if (h.days) r.days = [...h.days];
    if (h.hours) r.hours = [...h.hours];
  }
  if (r.period && !r.tz) r.tz = tz;
  r.expiresAt = expiryFor(s.when, now, tz);
  const label = s.label ?? sentenceText(s, o.names ?? {});
  if (label) r.label = label.slice(0, 120);
  return r;
}

/** PermissionRule -> builder state (for editing). Fields the builder cannot show are kept in `extra` and put back on save. */
export function ruleToBuilder(r, now) {
  const act = (r.actions ?? ["open-order", "pay-order"])[0];
  const s = { id: r.id, agent: r.agent, action: KIND_OF[act] ?? "pay", sellers: [...(r.sellers ?? [])], tools: [...(r.tools ?? [])], per: r.maxPerOrder ? Number(r.maxPerOrder) / 1e6 : 2, budget: r.maxTotal ? { amount: Number(r.maxTotal), period: r.period ?? "total" } : { amount: null, period: null }, decide: r.effect, when: "30d", hours: "any" };
  if (r.expiresAt) {
    const left = r.expiresAt - now;
    s.when = left <= 3600 ? "1h" : left <= 86400 ? "today" : left <= 7 * 86400 ? "7d" : "30d";
  }
  if (r.hours || r.days) {
    const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    s.hours = same(r.days, HOURS.weekdays.days) && same(r.hours, HOURS.weekdays.hours) ? "weekdays" : !r.days && same(r.hours, HOURS["nights-off"].hours) ? "nights-off" : { hours: r.hours, days: r.days };
  }
  return s;
}

const list = (a) => (a.length <= 1 ? a.join("") : `${a.slice(0, -1).join(", ")} and ${a.at(-1)}`);
const hoursText = (h) => {
  const x = typeof h === "string" ? HOURS[h] : h;
  if (!x || (!x.hours && !x.days)) return "any time";
  if (typeof h === "string") return x.label.toLowerCase();
  const d = x.days ? ` on ${x.days.map((i) => DAY_NAMES[i][0].toUpperCase() + DAY_NAMES[i].slice(1)).join(", ")}` : "";
  return `${x.hours ? `${x.hours[0]}:00–${x.hours[1]}:00` : "all day"}${d}`;
};
const whenText = (w) => (w === "today" ? "until the end of today" : `for ${WHENS[w] ?? "30 days"}`);
/**
 * The live sentence as parts, so the page builds it with textContent only:
 * [{ t: "b", v }, { t: "tag", cls: "allow"|"ask"|"block", v }, { t: "em", v }, " plain text "].
 */
export function sentenceParts(s, names = {}) {
  const who = s.agent === "*" ? "Any of your agents" : names[s.agent] ?? short(s.agent) ?? "Your agent";
  const out = [{ t: "b", v: who }, " "];
  const dec = s.decide === "ask" || s.decide === "block" ? s.decide : "allow";
  out.push(dec === "allow" ? { t: "tag", cls: "allow", v: "may" } : dec === "ask" ? { t: "tag", cls: "ask", v: "asks you" } : { t: "tag", cls: "block", v: "is blocked" });
  const lead = dec === "allow" ? " " : dec === "ask" ? " before it can " : " from ";
  const verb = dec === "block" ? { pay: "paying", order: "opening orders", tool: "running", publish: "publishing" } : { pay: "pay", order: "open orders", tool: "run", publish: "publish" };
  out.push(lead);
  if (s.action === "pay" || s.action === "order") {
    const sellers = (s.sellers ?? []).map((a) => names[a] ?? short(a));
    out.push(verb[s.action]);
    if (dec === "allow") {
      out.push(" up to ", { t: "em", v: usd(Math.round(Number(s.per) * 1e6)) }, " each");
      if (s.budget?.amount) out.push(" (", { t: "em", v: `${usd(s.budget.amount)}${s.budget.period && s.budget.period !== "total" ? ` per ${s.budget.period}` : " in total"}` }, ")");
    }
    out.push(s.action === "pay" ? " to " : " with ", { t: "b", v: sellers.length ? list(sellers) : "any seller" });
  } else if (s.action === "tool") {
    out.push(verb.tool, " ", { t: "b", v: (s.tools ?? []).length ? list(s.tools.map(toolLabel)) : "any tool" });
  } else out.push(verb.publish);
  out.push(`, ${hoursText(s.hours)}, ${whenText(s.when)}.`);
  return out;
}
export const sentenceText = (s, names) => sentenceParts(s, names).map((p) => (typeof p === "string" ? p : p.v)).join("");
export function toolLabel(p) {
  const c = TOOL_CATALOG.find((x) => x.pattern === p);
  if (c) return c.label;
  const m = /^Bash\((.*?)(:\*)?\)$/.exec(p);
  return m ? m[1] : p;
}

/** A full authorization rule: one agent, every action, a ceiling of at most $25 in total, ending within 7 days. */
export function fullAuthRule({ agent, ceiling, expiry, now, taken = [] }) {
  if (!isAddress(agent)) throw new Error("Full authorization is for one agent: pick it, or enter its 0x address under Other.");
  const c = Math.round(Number(ceiling) * 1e6);
  if (!(c >= 1_000_000 && c <= BETA.fullCeiling)) throw new Error("The ceiling must be from $1 to $25.");
  const secs = FULL_EXPIRY[expiry];
  if (!secs) throw new Error("Pick when it turns off.");
  return { id: uniqueId(`full-${agent.slice(2, 8).toLowerCase()}`, taken), effect: "allow", mode: "full", agent, actions: ["open-order", "pay-order", "publish", "tool-call"], maxTotal: String(c), period: "total", expiresAt: now + secs, label: `Full authorization up to ${usd(c)}` };
}

/**
 * Templates (DEVELOPER-BUILD §1.2). o: { agent ("0x…" | "*"), sellers: [addr], tz, now }. Returns the rules to sign.
 */
export function templateRules(id, o) {
  const now = o.now, tz = o.tz || "UTC", agent = o.agent || "*";
  const in30 = now + 30 * 86400;
  if (id === "shop") return [
    { id: "shop-pay", effect: "allow", agent, actions: ["pay-order"], ...(o.sellers?.length ? { sellers: [...o.sellers] } : {}), maxPerOrder: "2000000", maxTotal: "10000000", period: "week", tz, expiresAt: in30, label: "Shopping: pay up to $2 each, $10 per week" },
    { id: "shop-no-publish", effect: "block", agent, actions: ["publish"], label: "Shopping: never publish" },
  ];
  if (id === "code") return [
    { id: "code-read-test", effect: "allow", agent, actions: ["tool-call"], tools: ["Bash(git status)", "Bash(git diff:*)", "Bash(npm test)", "Read", "Edit"], tz, days: [1, 2, 3, 4, 5], hours: [9, 19], expiresAt: in30, label: "Coding: status, diff, tests, read and edit on weekdays 9–19" },
    { id: "code-ask-push", effect: "ask", agent, actions: ["tool-call"], tools: ["Bash(git push:*)"], label: "Coding: ask before git push" },
    { id: "code-no-destroy", effect: "block", agent, actions: ["tool-call"], tools: ["Bash(rm -rf:*)", "Bash(npm publish:*)", "Bash(vercel deploy:*)", "Bash(wrangler deploy:*)", "Bash(git push --force:*)"], label: "Coding: never rm -rf, deploy or publish packages" },
    { id: "code-no-publish", effect: "block", agent, actions: ["publish"], label: "Coding: never publish" },
  ];
  if (id === "research") return [
    { id: "research-pay", effect: "allow", agent, actions: ["pay-order"], maxPerOrder: "1000000", maxTotal: "5000000", period: "week", tz, expiresAt: in30, label: "Research: pay up to $1 a call, $5 per week" },
    { id: "research-no-publish", effect: "block", agent, actions: ["publish", "open-order"], label: "Research: never publish or open orders" },
  ];
  return [];
}
export const TEMPLATES = Object.freeze([
  { id: "shop", icon: "i-bag", title: "Shopping assistant", line: "Pays sellers you pick, up to $2 each and $10 a week. Never publishes." },
  { id: "code", icon: "i-code", title: "Coding agent", line: "Status, diff, tests and edits on weekdays. Asks before git push. Blocks rm -rf and deploys." },
  { id: "research", icon: "i-search", title: "Research agent", line: "Pays for data up to $1 a call and $5 a week. Never publishes." },
  { id: "blank", icon: "i-spark", title: "Start from scratch", line: "No rules. Every request comes to you until you add some." },
]);

/** One line for a rule in lists: { title, sub, icon, effect }. */
export function ruleSummary(r, names = {}, spent = {}) {
  const act = (r.actions ?? ["open-order", "pay-order"]);
  const who = r.agent === "*" ? "All agents" : names[r.agent] ?? short(r.agent);
  const effect = r.mode === "full" ? "full" : r.effect;
  let title, icon;
  if (r.mode === "full") {
    title = `Full authorization up to ${usd(r.maxTotal)}`;
    icon = "i-bolt";
  } else if (act.includes("tool-call")) {
    title = (r.tools ?? []).map(toolLabel).join(", ");
    icon = r.effect === "block" ? "i-ban" : "i-term";
  } else if (act.length === 1 && act[0] === "publish") {
    title = "Publish anything";
    icon = "i-mega";
  } else {
    const verb = act.includes("pay-order") ? "Pay" : "Open orders with";
    title = `${verb} ${r.sellers?.length ? r.sellers.map((a) => names[a] ?? short(a)).join(", ") : "any seller"}`;
    if (act.includes("publish")) title += ", publish";
    icon = act.includes("pay-order") ? "i-card" : "i-receipt";
  }
  const bits = [who];
  if (r.maxPerOrder && r.mode !== "full") bits.push(`up to ${usd(r.maxPerOrder)} each`);
  if (r.maxTotal) bits.push(`${usd(r.maxTotal)}${r.period && r.period !== "total" ? ` / ${r.period}` : " total"}`);
  if (r.hours || r.days) bits.push(hoursText({ hours: r.hours, days: r.days }));
  if (r.expiresAt) bits.push(`until ${new Date(r.expiresAt * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric" })}`);
  return { title: title || r.id, sub: bits.join(" · "), icon, effect, used: r.maxTotal ? { spent: spent[r.id] ?? "0", total: r.maxTotal } : null, label: r.label ?? null };
}

/** Why a request came to the person, in words. */
export function reasonText(reasons = []) {
  const out = [];
  for (const r of reasons) {
    let m;
    if ((m = /^asked-by-rule:(.+)$/.exec(r))) out.push(`your rule "${m[1]}" says ask`);
    else if (r === "no-slip") continue;
    else if ((m = /^rule-not-covering:([^:]+):(.+)$/.exec(r))) out.push({ "over-per-order": `over the per-payment limit of "${m[1]}"`, "over-total": `over the budget of "${m[1]}"`, "seller-not-listed": "a seller no rule lists", "tool-not-listed": "a tool no rule lists", "host-not-listed": "an app no rule lists", "full-over-ceiling": "over the full authorization ceiling", "subject-has-shell-operators": "a chained command" }[m[2]] ?? `not covered by "${m[1]}"`);
    else if (r === "tool-call") out.push("no rule covers this tool yet");
    else out.push(r.replace(/-/g, " "));
  }
  return [...new Set(out)].join(" · ") || "No rule covers this yet";
}
