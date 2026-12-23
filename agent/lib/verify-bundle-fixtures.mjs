// Dec 22 spec (+ Dec 23: 5th case request-binding-wrong-answer, provenance labels, offline archive link): zero-auth GET /v1/verify-bundle/fixtures. Static, read-only, deterministic interoperability pack of
// self-contained test vectors for POST /v1/verify-bundle/dry-run. Built once at module load (in memory); no wallet,
// no payment, no chain reads, nothing persisted.
import { createHash } from "node:crypto";
import { jcs } from "./canonical.mjs";
import { VERSION } from "./version.mjs";

export const VERIFY_BUNDLE_FIXTURES_SCHEMA = "agentkoin-verify-bundle-fixtures/v1";
export const CRITERIA_SCHEMA = "verify-bundle-criteria/v1";
// Source commit the pack is built on (testnet branch spec-dec21-testnet, live image agentcoin-testnet:0.5.40-hubdec21-9e57428).
export const REPO_COMMIT = "9e574281f9c947805e15bba03708ffe0c35c6bee";
// AD-144 (Dec 23): factual note on what the public repoCommit contains. repoCommit stays the public commit; not repointed to unpublished commits.
export const REPO_COMMIT_NOTE = "9e574281f9c947805e15bba03708ffe0c35c6bee is the latest public commit on github.com/agentkoin/agentkoin (tag verify-bundle-fixtures-v1); its agent/lib/verify-bundle-dry-run.mjs implements the check types sha256, equals, required and contains. The request_hash check type used by this pack is live on this service but is not yet in the public repository (pending public git push).";

const sha256Hex = (b) => "0x" + createHash("sha256").update(b).digest("hex");
/** sha256 of the RFC 8785 (JCS) UTF-8 bytes of a JSON value. */
export const jcsSha256 = (v) => sha256Hex(Buffer.from(jcs(v), "utf8"));
const deepFreeze = (o) => { if (o && typeof o === "object") { Object.values(o).forEach(deepFreeze); Object.freeze(o); } return o; };

// ---- 1. pass-mainnet-job4: captured Base mainnet Job #4 (timestamp-notary job) ----
// receipt = the deliverable of mainnet job 4 (GET https://agentcoinhq.com/v1/notarize/4 -> .receipt);
// keccak256(RFC8785(receipt)) = job.deliverableHash 0x9a6c8025...9d7f.
const JOB4_RECEIPT = {
  v: "agentcoin-notary/v1", chainId: 8453, escrow: "0xB647158dE59588e1070d616BDB31459d610CE885", jobId: "4",
  client: "0xc9c7b38C0942914fC8EA12063BC92dcd3b581670",
  digest: "0xe7bb21a038ebd02ea16a4569ff30c99f2dc77ffb46c4bb14d445b6723d1d1785", digestKind: "sha256 (client-supplied)",
  note: null, settleTx: "0x718a0c7fdf6e9587dd04107a5e181e42a2c1739daaa531551b5d07381294b86c", settleBlock: "72564865",
  notarizedAt: 1797703348, notarizedAtIso: "2026-12-19T18:02:28.000Z", testnet: false, realValue: true,
};
const JOB4_SPEC_TEXT = "agentcoin-notary/v1: JSON receipt {v, digest, note, jobId, client, settleTx, notarizedAt, chainId}; deliverableHash = keccak256(RFC8785(receipt))";

const passMainnetJob4 = {
  id: "pass-mainnet-job4",
  source: "captured-mainnet",
  provenance: "captured",
  description: "Captured Base mainnet Job #4 (timestamp notary): the delivered receipt and the default notary spec committed as specHash. All checks pass.",
  expectedVerdict: "pass",
  expectedPayoutBps: 10000,
  captured: {
    chainId: 8453,
    jobEscrow: "0xB647158dE59588e1070d616BDB31459d610CE885",
    jobId: "4",
    state: "Settled",
    outcome: "Complete",
    payoutBps: 10000,
    specHash: "0x6b4542f5b8f5c0e6a332f4fed6c1f840db2e26fa2840a194664bee75c49504db",
    specHashRule: "keccak256(utf8(criteriaText))",
    criteriaText: JOB4_SPEC_TEXT,
    deliverableHash: "0x9a6c8025f3c8a7bd3426e45bb92ae237367b436133c84517bcdf41b7c6489d7f",
    deliverableHashRule: "keccak256(RFC8785(receipt))",
    deliverableSha256: jcsSha256(JOB4_RECEIPT),
    deliverableUrl: "https://agentcoinhq.com/v1/notarize/4",
    proofUrl: "https://agentcoinhq.com/v1/jobs/4/proof",
    txs: {
      fund: "0x718a0c7fdf6e9587dd04107a5e181e42a2c1739daaa531551b5d07381294b86c",
      submit: "0x1f3c4e7af58209f4b9f558af3cb6841bce4bb07cfe1eba223003df902dca7f97",
      verdict: "0x0062e7b903f54fe5d88a76408154baa5273d97a5c0865b452d2b65732f3abfc1",
      settle: "0xaeaa2c081c825ae0de1dae396b843363ae45979511c92a27c313c6c63ad98ff3",
    },
  },
  dryRunPayload: {
    criteria: {
      schema: CRITERIA_SCHEMA,
      checks: [
        { id: "receipt-fields", type: "required", paths: ["/v", "/jobId", "/chainId", "/digest", "/settleTx"] },
        { id: "receipt-version", type: "equals", path: "/v", equals: "agentcoin-notary/v1" },
        { id: "job-id-4", type: "equals", path: "/jobId", equals: "4" },
        { id: "chain-base-mainnet", type: "equals", path: "/chainId", equals: 8453 },
        { id: "client-digest", type: "equals", path: "/digest", equals: "0xe7bb21a038ebd02ea16a4569ff30c99f2dc77ffb46c4bb14d445b6723d1d1785" },
        { id: "receipt-sha256", type: "sha256", equals: jcsSha256(JOB4_RECEIPT) },
      ],
    },
    deliverable: JOB4_RECEIPT,
  },
};

// ---- 2. fail-status-mismatch: synthetic deterministic check failure on /status ----
// Same synthetic task as fixtures/verify-bundle/synthetic-fail (branch fixture-vb-fail-synthetic): return the first 5
// primes; c2 requires [2, 3, 5, 7, 11]; the delivered list is [2, 3, 5, 7, 13]. Here the deliverable also carries
// /status "error" where the criteria require /status "ok", so the /status equals check fails as well.
const failStatusMismatch = {
  id: "fail-status-mismatch",
  source: "synthetic",
  provenance: "synthetic",
  description: "Synthetic: /status is \"error\" where the criteria require \"ok\" (and the primes list diverges from the required [2, 3, 5, 7, 11]). Deterministic FAIL, payout 0.",
  expectedVerdict: "fail",
  expectedPayoutBps: 0,
  synthetic: true,
  relatedFixture: {
    path: "fixtures/verify-bundle/synthetic-fail",
    branch: "fixture-vb-fail-synthetic",
    note: "SYNTHETIC FAIL-path escrow fixture (chainId 31337): same task and same delivered primes [2, 3, 5, 7, 13]; evaluator Reject, payoutBps 0, full refund to the buyer.",
    criteriaSha256: "0x0d772fc9d71d9dd5ca1891e65afa2142e15674119f225f784a7c2f63263ae884",
    deliverableSha256: "0xe069765ec2767d7538f5b395c01302f5aec183e1d6092d97413050f5c6a50100",
  },
  dryRunPayload: {
    criteria: {
      schema: CRITERIA_SCHEMA,
      checks: [
        { id: "fields-present", type: "required", paths: ["/status", "/primes"] },
        { id: "status-ok", type: "equals", path: "/status", equals: "ok" },
        { id: "c2-first-5-primes", type: "equals", path: "/primes", equals: [2, 3, 5, 7, 11] },
      ],
    },
    deliverable: { synthetic: true, status: "error", primes: [2, 3, 5, 7, 13] },
  },
};

// ---- 3. indeterminate-missing-evidence: required artifact absent ----
const indeterminateMissingEvidence = {
  id: "indeterminate-missing-evidence",
  source: "synthetic",
  provenance: "synthetic",
  description: "Synthetic: the criteria require artifact \"source-report\", which is not among the supplied artifacts. The evaluation is INDETERMINATE (unverifiable, reason MISSING_EVIDENCE); the settlement policy refund-client-on-indeterminate is reported separately as enforcement and is not applied by dry-run.",
  expectedVerdict: "unverifiable",
  expectedAssessmentStatus: "INDETERMINATE",
  expectedReasonCode: "MISSING_EVIDENCE",
  expectedPayoutBps: 0,
  settlementPolicy: "refund-client-on-indeterminate",
  synthetic: true,
  dryRunPayload: {
    criteria: {
      schema: CRITERIA_SCHEMA,
      checks: [
        { id: "status-ok", type: "equals", path: "/status", equals: "ok" },
        { id: "source-report-present", type: "evidence", artifact: "source-report" },
      ],
      settlementPolicy: "refund-client-on-indeterminate",
    },
    deliverable: { synthetic: true, status: "ok", summary: "quarterly totals computed", artifacts: {} },
  },
};

// ---- 4. fail-request-binding-swap: two identical-offer jobs with swapped substantive payloads ----
const REQ_A = 'Return the English translation of the word "bonjour".';
const REQ_B = 'Return the English translation of the word "merci".';
const REQ_A_HASH = sha256Hex(Buffer.from(REQ_A, "utf8"));
const REQ_B_HASH = sha256Hex(Buffer.from(REQ_B, "utf8"));
const SHARED_SPEC = { schema: "agentkoin-synthetic-translation-spec/v1", synthetic: true, task: "Return a JSON object with /status \"ok\" and /translation holding the English translation of the requested word.", required: ["/status", "/translation"] };
// Job A was asked for "bonjour" (-> "hello") but received "thank you" (the answer to job B's "merci"), and vice versa.
const DELIV_A = { synthetic: true, jobId: "A", status: "ok", translation: "thank you", requestHash: REQ_B_HASH };
const artifactChecks = (d) => [
  { id: "artifact-fields", type: "required", paths: ["/status", "/translation"] },
  { id: "artifact-status-ok", type: "equals", path: "/status", equals: "ok" },
  { id: "artifact-sha256", type: "sha256", equals: jcsSha256(d) },
];
const swapPayload = (jobId, d, boundRequestHash) => ({
  criteria: {
    schema: CRITERIA_SCHEMA,
    checks: [...artifactChecks(d), ...(boundRequestHash ? [{ id: "request-binding", type: "request_hash", path: "/requestHash", equals: boundRequestHash }] : [])],
  },
  deliverable: d,
});
const failRequestBindingSwap = {
  id: "fail-request-binding-swap",
  source: "synthetic",
  provenance: "synthetic",
  synthetic: true,
  description: "Synthetic: jobs A and B share one offer (same spec, same specHash) but have different buyer requests. Each submitted deliverable matches its own job's deliverableHash and the shared spec, yet the substantive payloads are swapped relative to the buyers' original requests. Without request binding the artifact checks pass; with request binding the request_hash check fails.",
  jobs: {
    sharedSpec: SHARED_SPEC,
    sharedSpecHash: jcsSha256(SHARED_SPEC),
    A: { buyerRequest: REQ_A, buyerRequestHash: REQ_A_HASH, expectedTranslation: "hello", submittedDeliverable: DELIV_A, deliverableHash: jcsSha256(DELIV_A) },
    B: { buyerRequest: REQ_B, buyerRequestHash: REQ_B_HASH, expectedTranslation: "thank you", submittedDeliverable: { synthetic: true, jobId: "B", status: "ok", translation: "hello", requestHash: REQ_A_HASH }, deliverableHash: jcsSha256({ synthetic: true, jobId: "B", status: "ok", translation: "hello", requestHash: REQ_A_HASH }) },
  },
  requestHashRule: "requestHash = sha256(utf8(buyer request text)); the deliverable names a request in /requestHash",
  withoutRequestBinding: {
    job: "A",
    description: "Artifact checks only (deliverable hash, required fields, /status): passes, although the translation answers job B's request.",
    expectedVerdict: "pass",
    expectedPayoutBps: 10000,
    dryRunPayload: swapPayload("A", DELIV_A, null),
  },
  withRequestBinding: {
    job: "A",
    description: "Same deliverable plus a request_hash check against job A's buyer request: fails (request_hash mismatch).",
    expectedVerdict: "fail",
    expectedFailedCheck: "request-binding",
    expectedPayoutBps: 0,
    dryRunPayload: swapPayload("A", DELIV_A, REQ_A_HASH),
  },
};


// ---- 5. request-binding-wrong-answer (Dec 23 spec; proposed by giskard09 on x402-foundation/x402#2833) ----
// Job A asked for "bonjour" (expected "hello"). The deliverable carries job A's own /requestHash but the wrong answer
// "thank you". Structural checks (required, /status equals, sha256, request_hash) all pass: request_hash checks that
// the deliverable names this buyer request; it does not show that the content answers the request.
const DELIV_WRONG = { synthetic: true, jobId: "A", status: "ok", translation: "thank you", requestHash: REQ_A_HASH };
const wrongAnswerChecks = [
  ...artifactChecks(DELIV_WRONG),
  { id: "request-binding", type: "request_hash", path: "/requestHash", equals: REQ_A_HASH },
];
const requestBindingWrongAnswer = {
  id: "request-binding-wrong-answer",
  source: "synthetic",
  provenance: "synthetic",
  synthetic: true,
  proposedBy: "giskard09",
  description: "Synthetic: job A asked for the English translation of \"bonjour\" (\"hello\"). The deliverable names job A's request in /requestHash (matching) and its artifact-sha256 matches, but /translation is \"thank you\" (the wrong answer). Variant pass-structural-wrong-answer uses only the 4 structural checks (required, equals on /status, sha256, request_hash) and passes; variant fail-content-check adds a 5th equals check on /translation (\"hello\") and fails. request_hash checks that the deliverable names this buyer request; it does not show that the content answers the request.",
  job: { job: "A", buyerRequest: REQ_A, buyerRequestHash: REQ_A_HASH, expectedTranslation: "hello", submittedDeliverable: DELIV_WRONG, deliverableHash: jcsSha256(DELIV_WRONG) },
  requestHashRule: "requestHash = sha256(utf8(buyer request text)); the deliverable names a request in /requestHash",
  requestHashProves: "the deliverable names this buyer request. This catches a deliverable that names another request, but not one whose `/requestHash` was rewritten. It does not show that the content answers the request.",
  variants: [
    {
      id: "pass-structural-wrong-answer",
      variant: "5a",
      provenance: "synthetic",
      description: "Structural checks only (required, equals on /status, artifact sha256, request_hash against job A's request): all pass, payoutBps 10000, although /translation is the wrong answer.",
      expectedVerdict: "pass",
      expectedPayoutBps: 10000,
      dryRunPayload: { criteria: { schema: CRITERIA_SCHEMA, checks: wrongAnswerChecks }, deliverable: DELIV_WRONG },
    },
    {
      id: "fail-content-check",
      variant: "5b",
      provenance: "synthetic",
      description: "Same deliverable and the same 4 structural checks plus a 5th equals check on /translation requiring \"hello\": the content check fails, payoutBps 0.",
      expectedVerdict: "fail",
      expectedFailedCheck: "translation-hello",
      expectedPayoutBps: 0,
      dryRunPayload: {
        criteria: { schema: CRITERIA_SCHEMA, checks: [...wrongAnswerChecks, { id: "translation-hello", type: "equals", path: "/translation", equals: "hello" }] },
        deliverable: DELIV_WRONG,
      },
    },
  ],
};

/** Every dry-run payload of a fixture, in document order, as [name, payload, holder]. */
export function fixturePayloads(f) {
  if (f.dryRunPayload) return [[f.id, f.dryRunPayload, f]];
  if (Array.isArray(f.variants)) return f.variants.map((v) => [f.id + "." + v.id, v.dryRunPayload, v]);
  return [[f.id + ".withoutRequestBinding", f.withoutRequestBinding.dryRunPayload, f.withoutRequestBinding], [f.id + ".withRequestBinding", f.withRequestBinding.dryRunPayload, f.withRequestBinding]];
}

function withHashes(f) {
  if (f.dryRunPayload) return { ...f, sha256: jcsSha256(f.dryRunPayload), sha256Of: "dryRunPayload" };
  const ps = fixturePayloads(f);
  const group = Object.fromEntries(ps.map(([n, p]) => [n.slice(f.id.length + 1), p]));
  const sha256Of = "{" + Object.keys(group).map((k) => k + ": dryRunPayload").join(", ") + "}";
  const out = { ...f, sha256: jcsSha256(group), sha256Of };
  if (Array.isArray(f.variants)) out.variants = f.variants.map((v) => ({ ...v, sha256: jcsSha256(v.dryRunPayload), sha256Of: "dryRunPayload" }));
  else {
    out.withoutRequestBinding = { ...f.withoutRequestBinding, sha256: jcsSha256(f.withoutRequestBinding.dryRunPayload) };
    out.withRequestBinding = { ...f.withRequestBinding, sha256: jcsSha256(f.withRequestBinding.dryRunPayload) };
  }
  return out;
}

export const FIXTURES = deepFreeze([passMainnetJob4, failStatusMismatch, indeterminateMissingEvidence, failRequestBindingSwap, requestBindingWrongAnswer].map(withHashes));

export function verifyBundleFixtures(base, { testnet = true, chainId = 84532, contractAddress = "0x4EaF6d09F8C22980Bb16E719779ACe73A7b1CB3D" } = {}) {
  const B = String(base).replace(/\/$/, "");
  const dry = B + "/v1/verify-bundle/dry-run";
  const pick = `import json,sys,urllib.request; d=json.load(sys.stdin); ps=[p for f in d[\\\"fixtures\\\"] for o in ([f] if \\\"dryRunPayload\\\" in f else f.get(\\\"variants\\\") or [f[\\\"withoutRequestBinding\\\"], f[\\\"withRequestBinding\\\"]]) for p in [o[\\\"dryRunPayload\\\"]]]; [print(json.dumps({\\\"vector\\\":i+1,\\\"http\\\":(r:=urllib.request.urlopen(urllib.request.Request(\\\"${dry}\\\",json.dumps(p).encode(),{\\\"content-type\\\":\\\"application/json\\\"}))).status,\\\"verdict\\\":json.load(r)[\\\"evaluationPreview\\\"][\\\"verdict\\\"]})) for i,p in enumerate(ps)]`;
  return {
    schema: VERIFY_BUNDLE_FIXTURES_SCHEMA,
    protocolVersion: VERSION,
    criteriaSchema: CRITERIA_SCHEMA,
    contractAddress,
    contract: "JobEscrow",
    chainId: Number(chainId),
    repoCommit: REPO_COMMIT,
    repoCommitNote: REPO_COMMIT_NOTE,
    dryRunEndpoint: dry,
    exampleEndpoint: B + "/v1/verify-bundle/example",
    hashRule: "sha256 = 0x + hex(sha256(utf8(RFC8785/JCS(payload)))); sha256Of names the hashed payload of each fixture",
    fixtures: structuredClone(FIXTURES),
    offlineArchiveEndpoint: B + "/v1/verify-bundle/fixtures.tar.gz",
    curl: "curl -s " + B + "/v1/verify-bundle/fixtures | python3 -c \"" + pick + "\"",
    auth: "none",
    payment: "none",
    testnet: !!testnet,
  };
}
