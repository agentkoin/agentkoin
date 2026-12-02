// AD-053: Serverdex badge link in the shared site footer: exact anchor, no rel attribute, on every page that uses page().
import { test } from "node:test";
import assert from "node:assert/strict";
import { page, SERVERDEX_BADGE } from "../service/landing.mjs";

const ANCHOR = `<a href="https://serverdex.io/server/io-github-stos-technologies-agentkoin?utm_source=badge"><img src="https://serverdex.io/brand/badge.svg" alt="AgentKoin — listed on Serverdex" width="123" height="40" loading="lazy"></a>`;

test("AD-053: footer carries the exact Serverdex badge anchor, no rel attribute", () => {
  assert.equal(SERVERDEX_BADGE, ANCHOR);
  for (const deploy of [false, true]) {
    const html = page({ title: "t", description: "d", main: "<h1>x</h1>", version: "0.0.0", alt: "a", deploy });
    const footer = html.slice(html.indexOf('<footer class="site">'));
    assert.ok(footer.includes(ANCHOR), "anchor present in footer");
    assert.equal(html.split("serverdex.io/server/").length - 1, 1, "exactly one badge link");
    const a = footer.match(/<a [^>]*serverdex\.io[^>]*>/)[0];
    assert.doesNotMatch(a, /\brel=/i);
    assert.doesNotMatch(footer, /nofollow|ugc|sponsored/i);
  }
});
