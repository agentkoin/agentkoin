// AD-011 Fix 1: evaluator listing (pure helpers). Buyers pick the evaluator per job; this module only describes what is
// on chain plus the labels in static/evaluators.json (or AGENTCOIN_EVALUATORS, a JSON array, for local chains).
import { readFileSync } from "node:fs";
import path from "node:path";
import { getAddress, isAddress } from "viem";

export const SELECTION_TEXT = "query parameter evaluator=<address> on GET/POST /v1/notarize (any active EvaluatorRegistry evaluator); the address is part of the exact payTo route address (CREATE2 over the offer) and of the escrow job, so it is fixed by what the payer signs";

/** Labeled evaluators for a chain: AGENTCOIN_EVALUATORS (JSON array) overrides the bundled file. */
export function knownEvaluators({ agentDir, chainId, env = process.env }) {
  let list = [];
  if (env.AGENTCOIN_EVALUATORS) {
    try {
      list = JSON.parse(env.AGENTCOIN_EVALUATORS);
    } catch {
      list = [];
    }
  } else {
    try {
      list = JSON.parse(readFileSync(path.join(agentDir, "static", "evaluators.json"), "utf8")).networks?.[String(chainId)] ?? [];
    } catch {
      list = [];
    }
  }
  return list.filter((e) => isAddress(String(e.address ?? ""))).map((e) => ({ ...e, address: getAddress(e.address) }));
}

/** Merge labels, the reference evaluator and indexed stakers into one address -> label map (labels win). */
export function evaluatorCandidates({ known, reference, referenceLabel, stakers = [] }) {
  const m = new Map();
  for (const k of known) m.set(k.address, k);
  const ref = getAddress(reference);
  if (!m.has(ref)) m.set(ref, { address: ref, role: "reference", label: referenceLabel, operator: "STOS Technologies LLC" });
  for (const a of stakers) {
    const g = getAddress(a);
    if (!m.has(g)) m.set(g, { address: g, role: "registered", label: null, operator: null });
  }
  return [...m.values()];
}

/** One listing row (factual fields only). */
export function evaluatorRow(k, { snapshot, exactPayTo, trackRecord, links, isDefault }) {
  return {
    address: k.address,
    role: k.role ?? "registered",
    label: k.label ?? null,
    operator: k.operator ?? null,
    process: k.process ?? null,
    processStatus: k.processStatus ?? null,
    // optional factual tags for evaluators not operated by STOS (present only when set in the label file)
    ...(k.independent != null ? { independent: !!k.independent } : {}),
    ...(k.source ? { source: k.source } : {}),
    ...(Array.isArray(k.funding) ? { funding: k.funding } : {}),
    default: !!isDefault,
    active: snapshot.active,
    stake: snapshot.stake,
    availableExposure: snapshot.availableExposure,
    openJobs: snapshot.openJobs,
    slashedTotal: snapshot.slashedTotal,
    exactPayTo,
    trackRecord: trackRecord ?? null,
    trackRecordUrl: `${links.evaluators}/${k.address}`,
    select: `${links.notarize}?evaluator=${k.address}`,
  };
}
