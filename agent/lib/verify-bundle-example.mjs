// Dec 21 spec: zero-auth GET /v1/verify-bundle/example. Static, read-only: returns a minimal verify-bundle-criteria/v1
// sample payload that POST /v1/verify-bundle/dry-run evaluates to evaluationPreview.verdict "PASS", plus a curl one-liner.
// No wallet, no payment, no chain reads, nothing persisted.
export const VERIFY_BUNDLE_EXAMPLE_SCHEMA = "agentkoin-verify-bundle-example/v1";

// deliverable is a JSON object: dry-run hashes it as its RFC 8785 (JCS) UTF-8 bytes:
// {"result":{"unit":"items","value":42},"status":"ok"} -> sha256 below.
export const SAMPLE_PAYLOAD = Object.freeze({
  criteria: {
    schema: "verify-bundle-criteria/v1",
    checks: [
      { id: "fields-present", type: "required", paths: ["/status", "/result/value"] },
      { id: "status-ok", type: "equals", path: "/status", equals: "ok" },
      { id: "mentions-ok", type: "contains", text: '"status":"ok"' },
      { id: "deliverable-sha256", type: "sha256", equals: "0x18d15e705ec68665e8fe6efe0a2b42636ecdbdef46800acf0a2d54174e61d152" },
    ],
  },
  deliverable: { status: "ok", result: { value: 42, unit: "items" } },
});

export function verifyBundleExample(base) {
  const B = String(base).replace(/\/$/, "");
  return {
    schema: VERIFY_BUNDLE_EXAMPLE_SCHEMA,
    dryRunEndpoint: `${B}/v1/verify-bundle/dry-run`,
    paidEndpoint: `${B}/v1/verify-bundle`,
    supportedCheckTypes: ["required", "equals", "contains", "sha256"],
    samplePayload: structuredClone(SAMPLE_PAYLOAD),
    // Dec 22 spec: link to the deterministic fixture pack
    fixturesEndpoint: `${B}/v1/verify-bundle/fixtures`,
    curl: `curl -s ${B}/v1/verify-bundle/example | python3 -c 'import json,sys; json.dump(json.load(sys.stdin)["samplePayload"], sys.stdout)' | curl -s -X POST ${B}/v1/verify-bundle/dry-run -H 'content-type: application/json' --data-binary @-`
  };
}
