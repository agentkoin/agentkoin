import { createHash } from "node:crypto";
import { jcs } from "../lib/canonical.mjs";
import { contracts, read } from "../lib/chain.mjs";
const spec = (id) => ({ v: "agentkoin-canary/v1", requestId: id, evaluator: "0xB87b0d6AD3B17A8a1795d6640317c7997140d140", amount: "100000", deliverable: "sha256 of the UTF-8 string agentkoin-canary:<requestId>", outcome: "Complete if the submitted deliverableHash equals that sha256, else Reject" });
const h = (s) => "0x" + createHash("sha256").update(s).digest("hex");
const c = contracts(); const j = await read(c.escrow, "getJob", [43n]);
console.log(JSON.stringify({ new: { spec: h(jcs(spec("cr_ad045bbv2b87b0d6"))), deliv: h("agentkoin-canary:cr_ad045bbv2b87b0d6") }, job43: { onchainSpec: j.specHash, recomputed: h(jcs(spec("cr_ad045b87b0d6ad3b"))), onchainDeliv: j.deliverableHash, recomputedDeliv: h("agentkoin-canary:cr_ad045b87b0d6ad3b") } }));
