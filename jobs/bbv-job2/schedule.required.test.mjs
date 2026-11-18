/**
 * The job 2 schedule's `required` list must be derived from the criteria
 * document (ids with required: true, in document order), not written separately.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { jcs } from "../../agent/lib/canonical.mjs";
import { REQUIRED_IDS_RULE, deriveRequired } from "./derive-required.mjs";
import { buildAll, sha256Hex } from "./build-schedule.mjs";

const DIR = dirname(fileURLToPath(import.meta.url));

function readJson(name) {
  const buf = readFileSync(join(DIR, name));
  return { buf, text: buf.toString("utf8"), doc: JSON.parse(buf.toString("utf8")) };
}

describe("deriveRequired", () => {
  it("keeps document order and drops ids with required: false", () => {
    const derived = deriveRequired({
      criteria: [
        { id: "first", required: true },
        { id: "optional", required: false },
        { id: "third", required: true },
        { id: "also-optional", required: false },
        { id: "last", required: true },
      ],
    });
    assert.deepEqual(derived, ["first", "third", "last"]);
  });

  it("fails the check when a handwritten required list disagrees", () => {
    const criteriaDoc = {
      criteria: [
        { id: "http-200", required: true },
        { id: "optional-extra", required: false },
        { id: "max-size", required: true },
      ],
    };
    const derived = deriveRequired(criteriaDoc);
    const handwrittenWrongOrder = ["max-size", "http-200"];
    const handwrittenIncludesOptional = ["http-200", "optional-extra", "max-size"];
    assert.notDeepEqual(handwrittenWrongOrder, derived);
    assert.notDeepEqual(handwrittenIncludesOptional, derived);
    assert.deepEqual(derived, ["http-200", "max-size"]);
  });
});

describe("bbv-job2 schedule required list", () => {
  const criteria = readJson("criteria.json");
  const schedule = readJson("schedule.json");
  const deliverable = readJson("deliverable.json");
  const derived = deriveRequired(criteria.doc);

  it("uses the verbatim required-ids rule", () => {
    assert.equal(REQUIRED_IDS_RULE, "required = the ids with required: true in the criteria document, in its order.");
    assert.equal(schedule.doc.required_ids_rule, REQUIRED_IDS_RULE);
  });

  it("required matches the criteria document's required ids, in its order", () => {
    assert.deepEqual(schedule.doc.required, derived);
    assert.deepEqual(derived, ["http-200", "content-type-json", "body-sha256", "max-size"]);
    assert.equal(schedule.doc.onchain.requiredTotal, derived.length);
  });

  it("fails if the schedule required list is rewritten by hand", () => {
    const disagree = ["max-size", "http-200", "content-type-json", "body-sha256"];
    assert.notDeepEqual(disagree, deriveRequired(criteria.doc));
    assert.notDeepEqual(disagree, schedule.doc.required);
  });

  it("JSON files are JCS (RFC 8785), no trailing newline, and hashes match", () => {
    for (const [name, file] of [
      ["deliverable.json", deliverable],
      ["criteria.json", criteria],
      ["schedule.json", schedule],
    ]) {
      assert.equal(file.buf.includes(0x0a), false, `${name} must have no newline`);
      assert.equal(file.text, jcs(file.doc), `${name} must already be JCS`);
    }
    assert.equal(schedule.doc.criteria_sha256, sha256Hex(criteria.buf));
    const bodySha = criteria.doc.criteria.find((c) => c.id === "body-sha256").requirement;
    assert.ok(bodySha.includes(sha256Hex(deliverable.buf)));
    assert.ok(deliverable.buf.length > 256);
  });

  it("buildAll output matches the committed documents", () => {
    const built = buildAll();
    assert.deepEqual(built.required, derived);
    assert.equal(built.criteriaOut.sha256, sha256Hex(criteria.buf));
    assert.equal(built.scheduleOut.sha256, sha256Hex(schedule.buf));
    assert.equal(built.deliverableOut.sha256, sha256Hex(deliverable.buf));
  });
});
