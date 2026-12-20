# Dec 20 spec (testnet): additive dry-run hint on HTTP 402 of POST /v1/verify-bundle.
# The 402 body already has `dryRun` ({method,url:?dryRun=1,payment,signedReceipt}), and that object is also inside the
# PAYMENT-REQUIRED header. Both stay byte-identical; the spec's object is added as a new body-only field `dryRunEndpoint`.
import sys
f = sys.argv[1]
s = open(f).read()
def rep(old, new):
    global s
    n = s.count(old); assert n == 1, (old[:70], n)
    s = s.replace(old, new)
rep('''  const paymentRequired = (error) => ({ x402Version: 2, error, resource: resource(), accepts: [requirements()], dryRun: { method: "POST", url: deps.links.dryRun, payment: "none", signedReceipt: false } });
''',
'''  const paymentRequired = (error) => ({ x402Version: 2, error, resource: resource(), accepts: [requirements()], dryRun: { method: "POST", url: deps.links.dryRun, payment: "none", signedReceipt: false } });
  // Dec 20 spec: informational pointer to the zero-auth POST /v1/verify-bundle/dry-run, added to the HTTP 402 JSON body only.
  // Base URL derived from the configured public origin (links.self). Existing body fields and the PAYMENT-REQUIRED header are unchanged.
  const dryRunEndpoint = () => ({ method: "POST", url: String(deps.links.self).replace(/\\/v1\\/verify-bundle$/, "") + "/v1/verify-bundle/dry-run", auth: "none", note: "Validate bundle schema and preview canonical criteriaHash/deliverableHash before paying." });
''')
old = '''      const pr = paymentRequired("PAYMENT-SIGNATURE header is required");
      return { status: 402, body: pr, headers: { "PAYMENT-REQUIRED": b64(pr) } };'''
rep(old, '''      const pr = paymentRequired("PAYMENT-SIGNATURE header is required");
      return { status: 402, body: { ...pr, dryRunEndpoint: dryRunEndpoint() }, headers: { "PAYMENT-REQUIRED": b64(pr) } };''')
open(f, "w").write(s)
print("patched", f)
