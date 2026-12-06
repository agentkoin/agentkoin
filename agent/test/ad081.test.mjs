// AD-081: the /done landing page restyle (same indexable text and links, AgentKoin look, request-flow picture) and the
// centered sign-in column on /done/app. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { donePage, doneAsset, DONE_ASSETS, DONE_PAGE_CSP } from "../done/pages.mjs";

const css = (n) => readFileSync(new URL(`../done/assets/${n}`, import.meta.url), "utf8");
const ctx = { chainId: 8453, rpId: "agentcoinhq.com" };

test("AD-081 landing: indexable, same links and text, one h1, one script, no inline style, nothing from another origin", () => {
  const html = donePage("index", ctx);
  assert.doesNotMatch(html, /noindex/);
  assert.equal((html.match(/<h1>/g) ?? []).length, 1);
  assert.match(html, /<h1>Permission slips for your agent<\/h1>/); // the 404 pages replace exactly this tag
  for (const href of ["/done/app", "/done/quickstart", "/done/v1", "/done/mcp", "/done/v1/revocations.json"]) assert.match(html, new RegExp(`href="${href.replace(/[./]/g, "\\$&")}"`), href);
  assert.match(html, /Bash\(git status\*\)/);
  assert.match(html, /block rules always say no/);
  assert.match(html, /<a class="lp-btn" href="\/done\/app">Open the dashboard/);
  assert.match(html, /<link rel="stylesheet" href="\/done\/assets\/done\.css">/);
  assert.match(html, /<link rel="stylesheet" href="\/done\/assets\/done-landing\.css">/);
  assert.match(html, /<img class="lp-logo" src="\/done\/assets\/symbol-on-dark\.svg"/);
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0][2], "");
  assert.equal(/\sstyle=|<style\b|\son[a-z]+=/i.test(html), false);
  assert.equal(/(src|href|action)="(https?:)?\/\//i.test(html), false);
  assert.match(html, /<a class="skip" href="#main">/);
  for (const bad of ["AgentCoin", "escrow fee", "audited"]) assert.equal(html.includes(bad), false, bad);
  for (const bad of ["earn", "guarantee", "secure"]) assert.equal(new RegExp(`\\b${bad}`, "i").test(html), false, bad);
});

test("AD-081 landing: the request-flow picture has four steps in order, with the two outcomes", () => {
  const html = donePage("index", ctx);
  const steps = [...html.matchAll(/<li class="lp-step[^"]*"><span class="lp-n">(\d\d)<\/span>[\s\S]*?<h3>([^<]*)<\/h3>/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(steps.map((s) => s[0]), ["01", "02", "03", "04"]);
  assert.match(steps[0][1], /Agent asks/);
  assert.match(steps[1][1], /Rule check/);
  assert.match(steps[3][1], /Agent continues/);
  assert.match(html, /<b class="lp-yes">Auto yes<\/b><b class="lp-ask">Your prompt<\/b>/);
  assert.match(html, /No answer counts as No/);
  assert.equal((html.match(/<svg class="fi"[^>]*aria-hidden="true"/g) ?? []).length, 4);
});

test("AD-081 landing: stylesheet is served from /done/assets, no outside url, orange primary, reduced motion, 44px+ targets", () => {
  assert.ok(Object.hasOwn(DONE_ASSETS, "done-landing.css"));
  const a = doneAsset("done-landing.css");
  assert.equal(a.type, "text/css; charset=utf-8");
  assert.equal(a.body.toString("utf8"), css("done-landing.css"));
  const c = css("done-landing.css");
  assert.equal(/url\((?!\/fonts\/Geist(Mono)?-[0-9a-f]+\.woff2\))/.test(c), false, "only the self-hosted fonts");
  assert.equal(/https?:|@import/.test(c), false);
  assert.match(c, /#FF5A1F/i);
  assert.match(c, /\.lp-btn\{[^}]*min-height:54px/);
  assert.match(c, /prefers-reduced-motion/);
  assert.match(DONE_PAGE_CSP, /style-src 'self'/);
});

test("AD-081 sign-in: without a sidebar the dashboard column is centered on desktop; the sidebar layout is unchanged", () => {
  const c = css("done-app.css");
  assert.match(c, /\.shell:not\(:has\(> \.side:not\(\[hidden\]\)\)\) \.main\{margin-left:auto;margin-right:auto\}/);
  assert.match(c, /\.ob\{max-width:440px;margin:0 auto/);
  assert.match(c, /\.main\{max-width:1160px;padding:0 40px 64px;margin:0\}/);
  const app = donePage("app", ctx);
  assert.match(app, /<section data-screen="signin" class="ob" hidden>/);
});
