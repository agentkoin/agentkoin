// OpenAI Agents SDK (TS) tools: find -> order (direct x402) -> verify on Base Sepolia. FunctionTools invoked directly (no LLM key).
import { agentcoinTools, RunContext } from "@agentcoin/openai-agents";
import { AgentCoin } from "@agentcoin/core";
import { DRY_RUN, findNotary, payingClient, notaryBody, record, assertOutcome, parse } from "./_shared.ts";

const NAME = "openai-agents-ts";
const ctx = new RunContext({});
const { serviceId } = await findNotary();
const ro = Object.fromEntries(agentcoinTools(new AgentCoin({ baseUrl: process.env.AGENTCOIN_BASE_URL }), { readOnly: true }).map((t) => [t.name, t]));
const found = parse(await ro.find_service.invoke(ctx, JSON.stringify({ id: serviceId })));
if (DRY_RUN) { record(NAME, { dryRun: true, serviceId, name: found.name }); process.exit(0); }
const t = Object.fromEntries(agentcoinTools(payingClient(serviceId)).map((x) => [x.name, x]));
const order = parse(await t.place_order.invoke(ctx, JSON.stringify({ serviceId, mode: "direct", body: notaryBody(NAME) })));
if (order.error) throw new Error(JSON.stringify(order));
const final = parse(await t.get_order.invoke(ctx, JSON.stringify({ orderId: order.orderId })));
const verification = parse(await t.verify.invoke(ctx, JSON.stringify({ serviceId, orderId: order.orderId })));
record(NAME, { serviceId, mode: "direct", orderId: order.orderId, paymentTx: order.paymentTx, amount: order.amount, sellerStatus: order.sellerStatus, final: { status: final.status, verdict: final.verdict, deliverableHash: final.deliverableHash }, checks: assertOutcome(order, final, verification) });
