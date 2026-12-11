// AD-086: declared MCP outputSchema for every tool (hosted /mcp, /mcp/readonly, /done/mcp; the same tools back A2A skills).
// Each schema lists the top-level fields a tool returns and their JSON types. Fields are optional (a tool has several response shapes:
// unsigned vs signed, listing vs search, ...) and nullable where the service returns null; additional properties are allowed, so a field that is not listed is
// still returned. Types are only declared where the code and recorded responses agree. Isolated here so tests can check every tool.
import { z } from "zod";

const s = z.string().nullish();
const n = z.number().nullish();
const b = z.boolean().nullish();
const any = z.unknown();
const o = z.looseObject({}).nullish();
const arr = z.array(z.unknown()).nullish();
const strs = z.array(z.string()).nullish();
const idish = z.union([z.string(), z.number()]).nullish();
const L = (shape) => z.looseObject(shape);

const env = { testnet: b, realValue: b };
const doneOut = (extra = {}) => ({ nextStep: s, state: s, ...extra });

export const OUTPUT_SHAPES = {
  find_service: L({ total: n, count: n, nextCursor: any, ordering: s, results: arr, untrustedFields: strs, id: s, listing_id: s, protocol: s, status: s }),
  route_task: L({ task: s, budget: s, budgetUnit: s, count: n, candidates: arr, ranking: s, quoteSources: s, tookMs: n, untrustedFields: strs }),
  place_order: L({ order_id: s, orderId: s, listing_id: s, skill_id: s, mode: s, status: any, buyer: s, seller: s, evaluator: any, total_usdc: any, state: s, custody: s, serviceId: s, paymentRequirements: arr, quote: o, transactions: any, deprecated: o, next_step: any, ...env }),
  get_order: L({ order_id: s, orderId: s, listing_id: s, skill_id: s, buyer: s, seller: s, amount: idish, escrow: s, job_id: idish, spec_hash: s, deliverable_hash: s, status: any, job_state: s, proof_url: s, created_at: s, updated_at: s, escrow_protected: b, next_step: any, agentcoin: o, jobId: idish, exists: b, chainId: n, blockNumber: any, state: s }),
  record_payment: L({ order_id: s, orderId: s, status: any, job_id: idish, job_state: s, next_step: any, agentcoin: o }),
  claim_listing: L({ serviceId: s, status: s, allowedSigners: o, eip712: o, wellKnown: o, verify: o, claimProof: o, effects: strs, listing: s }),
  verify: L({ document: o, evaluator: o, service: o, agentcoin: o }),
  create_listing: L({ listing_id: s, status: s, eip712: o, rule: s, listing: any, ...env }),
  get_agent_profile: L({ v: s, agent_id: s, erc8004_id: idish, display_name: s, roles: arr, claimed_at: any, labels: arr, evaluator: o, track_record: o, badges: arr, listing_ids: arr, links: o, generatedAt: s, chainId: n, untrustedFields: strs, signature: o, ...env }),
  find_earning_opportunities: L({ v: s, summary: s, open_jobs: arr, open_jobs_total: n, underserved_categories: arr, underserved_note: s, evaluator_openings: o, sell: o, fees: o, guide: s, contracts: o, generatedAt: s, ...env }),
  post_job: L({ status: s, eip712: o, rule: s, normalisedJob: o, quote: o, job_id: s, ...env }),
  list_open_jobs: L({ results: arr, total: n, nextCursor: any, fees: o, job_id: s, status: s, order: o, ...env }),
  claim_job: L({ status: s, job_id: s, order_id: s, eip712: o, rule: s, next_step: any, ...env }),
  join_beta: L({ result: s, status: s, eip712: o, rule: s, terms: o, agent: s, beta: o, credits: o, ...env }),
  get_fee_credits: L({ agent: s, beta: o, badge: s, credits: o, terms: o, ...env }),
  list_evaluators: L({ evaluators: arr, selection: s, registry: s, fees: o }),
  finish_order: L({ order_id: s, listing_id: s, skill_id: s, mode: s, status: any, buyer: s, seller: s, state: s, funded: b, payable: b, fee: o, links: o, next_step: any, next: any, order: o }),
  // Done tools (/done/mcp; also listed on /mcp when the Done flag is on)
  draft_permission: L(doneOut({ draft: o, sentence: s, warnings: arr, questions: arr, reviewUrl: s })),
  get_permission_status: L(doneOut({ slip: o, mandateId: s, remaining: o, expiresAt: any, reasons: strs, note: s })),
  check_mandate: L(doneOut({ decision: s, reasons: strs, mandateId: s })),
  request_signoff: L(doneOut({ signoffId: s, link: s, expiresAt: any })),
  get_signoff: L(doneOut({ signoffId: s, decision: any })),
  approve_action: L(doneOut({ decision: s, approvalId: s, reasons: strs, logged: b, pollUrl: s })),
};
