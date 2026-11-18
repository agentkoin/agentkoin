/**
 * Build jobs/bbv-job2 deliverable, criteria, and payout schedule documents.
 *
 * The schedule's `required` list is generated from the criteria document
 * (ids with required: true, in document order). It is never written by hand.
 *
 * Local files only. Does not fund, deploy, post, or push.
 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { jcs } from "../../agent/lib/canonical.mjs";
import { REQUIRED_IDS_RULE, deriveRequired } from "./derive-required.mjs";

export const DIR = dirname(fileURLToPath(import.meta.url));

export const ESCROW = "0xd6E00d3419C16a3bEE1B8CC030A7062bf2014b2c";
export const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
export const EVALUATOR = "0xB87b0d6AD3B17A8a1795d6640317c7997140d140";
export const PROVIDER = "0x745528C4E0CBdA5759175A660da06d0aaA72db7F";
const DELIVERABLE_URL = "https://agentcoinhq.com/jobs/2/deliverable.json";
const DELIVERABLE_PATH = "/jobs/2/deliverable.json";
const TARGET_DELIVERABLE_BYTES = 420;

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function jcsBytes(obj) {
  const text = jcs(obj);
  const bytes = Buffer.from(text, "utf8");
  return { text, bytes, sha256: sha256Hex(bytes), length: bytes.length };
}

function writeJcs(path, obj) {
  const out = jcsBytes(obj);
  writeFileSync(path, out.bytes);
  return out;
}

/**
 * Factual note padded so the JCS body is TARGET_DELIVERABLE_BYTES (spec target ~420).
 * max-size ("at most 256 bytes") is designed to fail.
 */
function noteForSize(baseWithoutNote) {
  const withEmptyNote = { ...baseWithoutNote, note: "" };
  const overhead = Buffer.byteLength(jcs(withEmptyNote), "utf8");
  const needed = TARGET_DELIVERABLE_BYTES - overhead;
  const stem = "No schedule hash. Body padded above the 256-byte max-size threshold.";
  if (needed < 1) {
    throw new Error(`deliverable is already ${overhead} bytes without note padding`);
  }
  if (needed <= stem.length) return stem.slice(0, needed);
  return stem + " " + "0".repeat(needed - stem.length - 1);
}

export function buildDeliverable() {
  const base = {
    amount: "500000",
    asset: USDC,
    chainId: 84532,
    escrow: ESCROW,
    evaluator: EVALUATOR,
    jobLabel: "bbv-job2",
    network: "eip155:84532",
    provider: PROVIDER,
    schema: "agentcoin.job-deliverable/v1",
  };
  return { ...base, note: noteForSize(base) };
}

export function buildCriteria(deliverableSha256) {
  const url = DELIVERABLE_URL;
  return {
    criteria: [
      {
        id: "http-200",
        required: true,
        requirement: `GET ${url} returns HTTP status 200.`,
        title: "Deliverable is reachable",
      },
      {
        id: "content-type-json",
        required: true,
        requirement: `The Content-Type header of GET ${url} is application/json or starts with application/json.`,
        title: "Deliverable is JSON",
      },
      {
        id: "body-sha256",
        required: true,
        requirement: `The SHA-256 digest of the exact response body bytes of GET ${url} is ${deliverableSha256}.`,
        title: "Deliverable digest",
      },
      {
        id: "max-size",
        required: true,
        requirement: `The exact response body of GET ${url} is at most 256 bytes.`,
        title: "Deliverable max size",
      },
    ],
    criteria_set: "agentcoin-bbv-job2",
    version: "1",
  };
}

export function buildSchedule(criteriaDoc, criteriaSha256) {
  const required = deriveRequired(criteriaDoc);
  if (required.length < 1 || required.length > 15) {
    throw new Error(`required length ${required.length} is outside 1..=15`);
  }
  const bpsByPassCount = [0, 2500, 5000, 7500, 10000];
  if (bpsByPassCount.length !== required.length + 1) {
    throw new Error("bps_by_pass_count must have required.length + 1 entries");
  }
  return {
    asset: USDC,
    bps_by_pass_count: bpsByPassCount,
    count_rule:
      'required_pass = number of ids in required whose result in the acceptance record is exactly "pass"; "fail", "not-evaluated", and "error" do not count; criteria not in required are ignored; the record\'s overall verdict is not used',
    criteria_set: criteriaDoc.criteria_set,
    criteria_sha256: criteriaSha256,
    criteria_version: String(criteriaDoc.version),
    escrow: ESCROW,
    network: "eip155:84532",
    onchain: {
      bpsTable: "0x27101d4c138809c40000",
      requiredTotal: required.length,
    },
    outcome_rule:
      "10000 = Complete, 0 = Reject, otherwise Partial; derived by the escrow, not supplied",
    pass_mask:
      "bit i (value 2^i) is set iff required[i] has result exactly pass; bits at or above required_total must be 0",
    reason_hash: "receipt_sha256 of the acceptance record (sha256 of JCS(record.receipt))",
    required,
    required_ids_rule: REQUIRED_IDS_RULE,
    schema: "agentkoin.payout-schedule/1",
    verdict_call:
      "verdictScheduled(uint256 jobId, uint16 passMask, uint8 requiredTotal, uint8 requiredPass, bytes32 reasonHash)",
  };
}

export function buildAll() {
  const deliverable = buildDeliverable();
  const deliverableOut = jcsBytes(deliverable);
  if (deliverableOut.length <= 256) {
    throw new Error(`deliverable is ${deliverableOut.length} bytes; max-size is designed to fail, need > 256`);
  }
  const criteria = buildCriteria(deliverableOut.sha256);
  const required = deriveRequired(criteria);
  const criteriaOut = jcsBytes(criteria);
  const schedule = buildSchedule(criteria, criteriaOut.sha256);
  const scheduleOut = jcsBytes(schedule);
  return {
    deliverable,
    criteria,
    schedule,
    required,
    deliverableOut,
    criteriaOut,
    scheduleOut,
  };
}

export function writeAll() {
  const all = buildAll();
  writeJcs(join(DIR, "deliverable.json"), all.deliverable);
  writeJcs(join(DIR, "criteria.json"), all.criteria);
  writeJcs(join(DIR, "schedule.json"), all.schedule);
  const hashes = {
    deliverablePath: DELIVERABLE_PATH,
    deliverableUrl: DELIVERABLE_URL,
    deliverableSha256: all.deliverableOut.sha256,
    deliverableBytes: all.deliverableOut.length,
    criteriaDocumentSha256: all.criteriaOut.sha256,
    criteriaDocumentBytes: all.criteriaOut.length,
    specHashProposed: `0x${all.criteriaOut.sha256}`,
    scheduleDocSha256: all.scheduleOut.sha256,
    scheduleDocBytes: all.scheduleOut.length,
    scheduleDocHash: `0x${all.scheduleOut.sha256}`,
    required: all.required,
    requiredIdsRule: REQUIRED_IDS_RULE,
    specHashBinding:
      "JobEscrow.createAndFundScheduled(..., specHash, schedule) uses the 32-byte SHA-256 of the exact criteria document bytes (JCS / RFC 8785 of criteria.json) as specHash, and sha256 of the exact schedule document bytes as PayoutSchedule.docHash. LIVE funding must use the criteria_id returned by POST /work-acceptance/criteria if it differs, and must rebuild the schedule in that case. Not funded.",
    hashAlg: "sha256 of exact file bytes; files are RFC 8785 JCS, UTF-8, no trailing newline, no BOM",
  };
  writeFileSync(join(DIR, "hashes.json"), JSON.stringify(hashes, null, 2) + "\n");
  return { ...all, hashes };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const result = writeAll();
  console.log(
    JSON.stringify(
      {
        deliverableBytes: result.deliverableOut.length,
        deliverableSha256: result.deliverableOut.sha256,
        criteriaSha256: result.criteriaOut.sha256,
        scheduleSha256: result.scheduleOut.sha256,
        required: result.required,
        required_ids_rule: REQUIRED_IDS_RULE,
      },
      null,
      2,
    ),
  );
}
