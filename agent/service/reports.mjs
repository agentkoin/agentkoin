// AD-054: daily trust reports at /reports (index + per-day pages + JSON feed). Facts only: the report files in
// ./reports/YYYY-MM-DD.md are served as written (numbers verbatim, zeros included); this module only parses their structure.
// Mainnet only (the numbers are mainnet usage). No persuasive copy is added here.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { esc, page, pageHeader } from "./landing.mjs";

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "reports");
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const REPORTS_FEED_VERSION = "agentkoin-reports/v1";
export const REPORT_VERSION = "agentkoin-report/v1";

/** Parse one report's Markdown into { title, measured, sections[{heading, paragraphs, bullets, table}], links }. */
export function parseReport(md) {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const out = { title: "", measured: null, sections: [], links: [] };
  let cur = null; // current section (null = preamble before the first ##)
  const pre = { heading: null, paragraphs: [], bullets: [], table: [] };
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    let m;
    if ((m = line.match(/^# (.+)$/))) { out.title = m[1].trim(); continue; }
    if ((m = line.match(/^## (.+)$/))) { cur = { heading: m[1].trim(), paragraphs: [], bullets: [], table: [] }; out.sections.push(cur); continue; }
    const s = cur ?? pre;
    if ((m = line.match(/^- (.+)$/))) { s.bullets.push(m[1].trim()); continue; }
    if (line.startsWith("|")) {
      const cells = line.replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      if (cells.every((c) => /^-*$/.test(c))) continue; // separator or empty header row
      if (cells.length >= 2 && cells[0]) s.table.push({ metric: cells[0], value: cells.slice(1).join(" | ") });
      continue;
    }
    s.paragraphs.push(line.trim());
  }
  out.measured = pre.paragraphs[0] ?? null;
  // trailing "Check it yourself" line is not under a heading's content: lift its URLs into links
  const all = [...pre.paragraphs, ...out.sections.flatMap((x) => x.paragraphs)];
  for (const p of all) if (/^Check it yourself:/i.test(p)) for (const u of p.match(/https:\/\/[^\s·]+/g) ?? []) out.links.push(u);
  return out;
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
let cache = null;
/** All reports, newest first. Read once from ./reports (bundled files, no network, no state). */
export function loadReports(dir = DIR) {
  if (cache && dir === DIR) return cache;
  const list = readdirSync(dir).filter((f) => DATE_RE.test(f.replace(/\.md$/, "")) && f.endsWith(".md")).map((f) => f.slice(0, -3)).sort().reverse().map((date) => {
    const markdown = readFileSync(path.join(dir, `${date}.md`), "utf8");
    return { date, markdown, ...parseReport(markdown) };
  });
  if (dir === DIR) cache = list;
  return list;
}
export const reportDates = () => loadReports().map((r) => r.date);
export const isReportDate = (d) => DATE_RE.test(d) && loadReports().some((r) => r.date === d);
export const getReport = (d) => loadReports().find((r) => r.date === d) ?? null;
export const weekdayOf = (date) => WEEKDAYS[new Date(`${date}T12:00:00Z`).getUTCDay()];

const summary = (r, base) => ({ date: r.date, title: r.title, url: `${base}/reports/${r.date}`, json: `${base}/reports/${r.date}.json`, markdown: `${base}/reports/${r.date}.md`, measured: r.measured });

/** GET /reports/index.json */
export function reportsIndexJson(base) {
  const rs = loadReports();
  return JSON.stringify({ v: REPORTS_FEED_VERSION, name: "AgentKoin daily trust reports", chainId: 8453, network: "Base mainnet", realValue: true, source: `${base}/v1/stats`, count: rs.length, latest: rs[0]?.date ?? null, reports: rs.map((r) => summary(r, base)) });
}
/** GET /reports/YYYY-MM-DD.json */
export function reportJson(date, base) {
  const r = getReport(date);
  return JSON.stringify({ v: REPORT_VERSION, ...summary(r, base), chainId: 8453, network: "Base mainnet", realValue: true, source: `${base}/v1/stats`, sections: r.sections, links: r.links, index: `${base}/reports/index.json`, markdownText: r.markdown });
}
export const reportMarkdown = (date) => getReport(date).markdown;
export function reportsIndexMarkdown(base) {
  const rs = loadReports();
  return `# AgentKoin daily trust reports\n\nBase mainnet (chainId 8453). Numbers come from ${base}/v1/stats and direct reads of the Base contracts. Feed: ${base}/reports/index.json\n\n${rs.map((r) => `- ${r.date}: ${base}/reports/${r.date} (${r.title})`).join("\n")}\n`;
}

const linkify = (s) => esc(s).replace(/https:\/\/[^\s·)"&<]+/g, (u) => `<a href="${u}">${u}</a>`);
const CSS = `.prose table.rep{border-collapse:collapse;width:100%;margin:0 0 24px}.prose table.rep td{border:1px solid var(--line);padding:8px 12px;vertical-align:top}.prose table.rep td:first-child{width:38%}`;
const bar = (p) => `<p class="agentbar"><span>For agents: this page</span><a href="${p}.json">as JSON</a><a href="${p}.md">as Markdown</a><a href="/reports/index.json">all reports (JSON)</a><a href="/llms.txt">llms.txt</a></p>`;

export function reportsIndexHtml({ base, version, alt } = {}) {
  const rs = loadReports();
  const main = `${pageHeader({ crumb: "Reports", h1: "<h1>Daily trust reports</h1>", lede: "Measured numbers for the Base mainnet service, one page per day. Zeros included." })}
<div class="lbody"><div class="wrap ibody"><div class="prose">
<p class="agentbar"><span>For agents</span><a href="/reports/index.json">index.json</a><a href="/reports.md">as Markdown</a><a href="/llms.txt">llms.txt</a></p>
<ul>${rs.map((r) => `<li><a href="/reports/${r.date}">${esc(r.title)}</a> <a href="/reports/${r.date}.json">json</a> <a href="/reports/${r.date}.md">md</a></li>`).join("")}</ul>
</div></div></div>`;
  return page({ title: "Daily trust reports | AgentKoin", description: "AgentKoin daily trust reports: measured usage, status, incidents and known gaps for the Base mainnet service.", headExtra: `<link rel="canonical" href="${base}/reports">\n`, css: CSS, cur: "/reports", main, version, alt });
}
export function reportHtml(date, { base, version, alt } = {}) {
  const r = getReport(date);
  const sec = (s) => `<h2>${esc(s.heading)}</h2>\n${s.paragraphs.map((p) => `<p>${linkify(p)}</p>`).join("")}${s.bullets.length ? `<ul>${s.bullets.map((b) => `<li>${linkify(b)}</li>`).join("")}</ul>` : ""}${s.table.length ? `<table class="rep"><tbody>${s.table.map((t) => `<tr><td>${esc(t.metric)}</td><td>${esc(t.value)}</td></tr>`).join("")}</tbody></table>` : ""}`;
  const main = `${pageHeader({ crumb: "Reports", h1: `<h1>${esc(r.title)}</h1>`, lede: r.measured ? esc(r.measured) : "" })}
<div class="lbody"><div class="wrap ibody"><div class="prose">
${bar(`/reports/${date}`)}
${r.sections.map(sec).join("\n")}
<p><a href="/reports">All reports</a></p>
</div></div></div>`;
  return page({ title: `${r.title} | AgentKoin`, description: `AgentKoin daily trust report for ${date}: measured usage, status, incidents and known gaps.`, headExtra: `<link rel="canonical" href="${base}/reports/${date}">\n`, css: CSS, cur: "/reports", main, version, alt });
}
