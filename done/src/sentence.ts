// Deterministic plain-English summary of a mandate body: a pure function of the signed fields. The only free text is
// `intent`, shown in double quotes with control characters removed and quotes/backslashes escaped. HTML escaping is the
// renderer's job (escapeHtml below).
import type { MandateBody } from "./mandate.ts";

export function formatUsdc(base: string | bigint): string {
  const v = BigInt(base);
  const whole = v / 1_000_000n;
  const frac = (v % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

const short = (a: string) => `${a.slice(0, 6)}..${a.slice(-4)}`;

export function formatTime(unix: number, timeZone = "UTC"): string {
  const d = new Date(unix * 1000);
  const s = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(d);
  return s.replace(/\u202f/g, " ");
}

export function quoteIntent(intent: string): string {
  const clean = intent.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim();
  return `"${clean.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export interface SentenceOptions { timeZone?: string; checkCount?: number }

/** One paragraph a principal reads before signing. Changes whenever any signed field that affects meaning changes. */
export function mandateSentence(m: Omit<MandateBody, "nonce" | "principal"> & { principal?: string | null }, opts: SentenceOptions = {}): string {
  const tz = opts.timeZone ?? "UTC";
  const parts: string[] = [];
  const agentId = m.agentErc8004Id ? ` (ERC-8004 id ${m.agentErc8004Id})` : "";
  parts.push(
    `Agent ${short(m.agent)}${agentId} may spend up to ${formatUsdc(m.maxPerOrder)} USDC per order and ${formatUsdc(m.maxTotal)} USDC in total, on at most ${m.maxOpenOrders} open order${m.maxOpenOrders === 1 ? "" : "s"} at once, from ${formatTime(m.notBefore, tz)} until ${formatTime(m.expiresAt, tz)}, on chain ${m.chainId}.`,
  );
  parts.push(m.allowedPayees.length ? `Payees limited to: ${m.allowedPayees.map(short).join(", ")}.` : "Any payee that passes the other rules.");
  if (m.allowedSkills.length) parts.push(`Skills limited to: ${m.allowedSkills.map((s) => quoteIntent(s)).join(", ")}.`);
  const ask: string[] = [];
  for (const a of m.alwaysAsk) {
    if (a === "new-payee") ask.push("any new payee");
    if (a === "publish") ask.push("publishing");
    if (a === "payment-over-half-total") ask.push(`any payment over ${formatUsdc(BigInt(m.maxTotal) / 2n)} USDC`);
    if (a === "any-release") ask.push("any release of payment");
    if (a === "anything-not-listed") ask.push("anything not listed here");
  }
  parts.push(ask.length ? `Principal approval required before: ${ask.join(", ")}.` : "No always-ask rules.");
  if (m.checklistHash) {
    const n = opts.checkCount;
    parts.push(`Finished means: done checklist ${m.checklistHash.slice(0, 10)}..${n !== undefined ? ` (${n} check${n === 1 ? "" : "s"})` : ""} passes.`);
  } else parts.push("No done checklist (permission only).");
  parts.push(
    m.humanSignoff
      ? `Payment is released only after principal sign-off, within ${Math.round(m.signoffWindowSeconds / 3600 * 10) / 10} h of the request; no response means reject.`
      : "Principal sign-off not required for release.",
  );
  parts.push(`Rails: ${m.rails.join(", ")}.`);
  parts.push(`Goal: ${quoteIntent(m.intent)}.`);
  return parts.join(" ");
}
