// Dec 18 spec: job artifact store (hash-verified packaged bytes, canary recomputation, content-addressed uploads) and Stipulatio static files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createArtifactStore, sha256Hex } from "../lib/job-artifacts.mjs";
import { JOB_FILES, readJob } from "../service/landing.mjs";

const AGENT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const store = () => createArtifactStore({ agentDir: AGENT_DIR, storeDir: mkdtempSync(path.join(tmpdir(), "art18-")) });

test("job 29 (bbv-job1): packaged deliverable and criteria bytes hash to the on-chain values", () => {
  const s = store();
  const job = { specHash: "0xd2443e89c9b17a10111f68c6c649698bc41e65c67798e0de7d03cdc3502c4dec", deliverableHash: "0x0786f6717ad3cd64b283f12cd04603955ed5045fd02bc1681719a5f6e6df244a" };
  assert.equal(sha256Hex(s.deliverable(job).bytes), job.deliverableHash);
  assert.equal(sha256Hex(s.criteria(job).bytes), job.specHash);
});

test("canary jobs 41 and 42: spec and deliverable bytes recomputed and hash-checked", () => {
  const s = store();
  const j41 = { evaluator: "0x98dc0C2760DAdeAD4C2A9B508B6bedA77B5602c5", amount: "100000", specHash: "0xfbd41ac40bba2b4eee49ec884aae517c050277a8d41e4857559606cd46743dc6", deliverableHash: "0x734f7005ceca5f6645c4bb28968347d922f12ec3bcc0782d0b2b4650212683e7" };
  assert.equal(s.deliverable(j41).bytes.toString(), "agentkoin-canary:cr_3aa24277f7c4059e");
  assert.equal(sha256Hex(s.criteria(j41).bytes), j41.specHash);
  const j42 = { ...j41, specHash: "0xf88028dbb5d8f7e90f17473c2acd9f08cf0aebc0ca9f88b137de5b7e7bb8637c", deliverableHash: "0x6b60ffadf70ef9592da1d397d96d001f332e02611f9e5129931722883538024f" };
  assert.equal(s.deliverable(j42).bytes.toString(), "agentkoin-canary:cr_001d699e0845d356");
  assert.equal(sha256Hex(s.criteria(j42).bytes), j42.specHash);
});

test("unknown hashes and zero hashes return null; uploads are content-addressed and verified on read", () => {
  const s = store();
  assert.equal(s.deliverable({ deliverableHash: "0x" + "0".repeat(64) }), null);
  assert.equal(s.deliverable({ deliverableHash: "0x" + "ab".repeat(32) }), null);
  const bytes = Buffer.from("uploaded deliverable");
  const h = s.put(bytes, "text/plain; charset=utf-8");
  assert.equal(h, "0x" + createHash("sha256").update(bytes).digest("hex"));
  const got = s.deliverable({ deliverableHash: h });
  assert.deepEqual(got.bytes, bytes);
  assert.equal(got.contentType, "text/plain");
});

test("Stipulatio static files: whitelisted, byte-identical, CSV content type", () => {
  const want = {
    "/jobs/stipulatio/delivery.csv": ["dd7f266e001a7837a018b09f84e76cbb8084d782af58da2539ed0d913d160468", "text/csv; charset=utf-8"],
    "/jobs/stipulatio/program.json": ["d08f09a6df6b428710b1aea013745b476ccd93234f886bcdcf794ccc8becedfe", "application/json"],
    "/jobs/stipulatio/contract.txt": ["f9695ada689f86690bca215ed2abbadf268f87352d72a07faaf55ee1a193d030", "text/plain; charset=utf-8"],
  };
  for (const [p, [h, t]] of Object.entries(want)) {
    assert.ok(JOB_FILES[p], p);
    const b = readJob(AGENT_DIR, p);
    assert.equal(createHash("sha256").update(b.buf).digest("hex"), h, p);
    assert.equal(b.type, t, p);
  }
  assert.ok(JOB_FILES["/jobs/1/deliverable.json"] && JOB_FILES["/jobs/2/deliverable.json"]);
  // Stipulatio criteria preimage is served by hash once a job carries specHash = sha256(contract.txt)
  const s = store();
  assert.equal(s.criteria({ specHash: "0xf9695ada689f86690bca215ed2abbadf268f87352d72a07faaf55ee1a193d030" }).bytes.length, 2655);
  assert.equal(s.deliverable({ deliverableHash: "0xdd7f266e001a7837a018b09f84e76cbb8084d782af58da2539ed0d913d160468" }).bytes.length, 257);
  readFileSync(path.join(AGENT_DIR, "static/jobs/stipulatio/program.json"));
});
