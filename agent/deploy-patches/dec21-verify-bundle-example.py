# Dec 21 spec (testnet): zero-auth GET /v1/verify-bundle/example + links from /llms.txt and the POST /v1/verify-bundle 402 body.
# usage: dec21-verify-bundle-example.py <context-root>   (patches <root>/agent/service/app.mjs and <root>/agent/lib/verify-bundle-service.mjs)
# The live verify-bundle code and llms.txt verify-bundle lines exist only in the droplet build context, so the app/service edits ship as this script.
# Existing fields (dryRun, dryRunEndpoint, accepts[], PAYMENT-REQUIRED) are unchanged; only additive lines/fields.
import sys, os
root = sys.argv[1]
def patch(rel, reps):
    f = os.path.join(root, rel)
    s = open(f).read()
    for old, new in reps:
        n = s.count(old); assert n == 1, (rel, old[:80], n)
        s = s.replace(old, new)
    open(f, "w").write(s)
    print("patched", rel)

patch("agent/service/app.mjs", [
  ('import { dryRunBundle, DryRunInputError, DRY_RUN_MAX_BYTES } from "../lib/verify-bundle-dry-run.mjs";\n',
   'import { dryRunBundle, DryRunInputError, DRY_RUN_MAX_BYTES } from "../lib/verify-bundle-dry-run.mjs";\nimport { verifyBundleExample } from "../lib/verify-bundle-example.mjs";\n'),
  ('''      if (p === "/v1/verify-bundle/dry-run") {
''',
   '''      if (p === "/v1/verify-bundle/example") {
        // Dec 21 spec: zero-auth example; static PASS verify-bundle-criteria/v1 sample + curl one-liner; nothing persisted
        if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "use GET", allow: "GET, HEAD" }, { allow: "GET, HEAD" });
        return json(res, 200, verifyBundleExample(URL_("")), { "cache-control": "public, max-age=300" });
      }
      if (p === "/v1/verify-bundle/dry-run") {
'''),
  ('''- Example of the paid response (no payment): GET ${links.notarizeExample} (GET /v1/notarize/{jobId} shape; ?shape=post for the POST 200 shape)
''',
   '''- Example of the paid response (no payment): GET ${links.notarizeExample} (GET /v1/notarize/{jobId} shape; ?shape=post for the POST 200 shape)
- Example verify-bundle payload (no payment): GET ${URL_("/v1/verify-bundle/example")} (samplePayload uses criteria.schema "verify-bundle-criteria/v1" and previews as PASS on POST ${URL_("/v1/verify-bundle/dry-run")}; includes a curl one-liner)
'''),
])

if os.path.exists(os.path.join(root, "agent/lib/verify-bundle-service.mjs")): patch("agent/lib/verify-bundle-service.mjs", [
  ('''      return { status: 402, body: { ...pr, dryRunEndpoint: dryRunEndpoint() }, headers: { "PAYMENT-REQUIRED": b64(pr) } };''',
   '''      return { status: 402, body: { ...pr, dryRunEndpoint: dryRunEndpoint(), exampleEndpoint: exampleEndpoint() }, headers: { "PAYMENT-REQUIRED": b64(pr) } };'''),
  ('''  const dryRunEndpoint = () => ({''',
   '''  // Dec 21 spec: informational pointer to the zero-auth GET /v1/verify-bundle/example, added to the HTTP 402 JSON body only.
  const exampleEndpoint = () => ({ method: "GET", url: String(deps.links.self).replace(/\\/v1\\/verify-bundle$/, "") + "/v1/verify-bundle/example", auth: "none", note: "Sample verify-bundle-criteria/v1 payload (previews as PASS on dry-run) and a curl one-liner." });
  const dryRunEndpoint = () => ({'''),
])
