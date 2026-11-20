// v0.3 zero-hop lifecycle ("arbiter_v03_direct"): receiver = a Stripe crypto deposit address (no key anywhere),
// Terms.submitter = the seller EOA. authorize -> bindTerms -> submit (seller EOA) -> verdictBySig -> finalize.
// finalize is the single capture tx: escrow token store -> deposit address. Stripe transaction_verification is
// asked to record that finalize tx hash. No impersonation, no forward. Contract ABIs come from ../../out (run
// `forge build`); all transactions go to opts.rpcUrl. LOCAL PROTOTYPE: v0.3 is not deployed anywhere.
import { readFileSync } from "node:fs";
import path from "node:path";
import { createPublicClient, createWalletClient, defineChain, http, keccak256, toHex, parseAbiItem, parseEventLogs, getAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import * as sdk from "../../arbiter-sdk/src/index.ts";
import * as v03 from "../../arbiter-sdk/src/v03.ts";
import { createDepositAddress, createVerificationIntent, usdcToCents, type StripeConfig } from "./stripe.mts";

const OUT = path.resolve(import.meta.dirname, "..", "..", "out");
const ARB = JSON.parse(readFileSync(path.join(OUT, "AgentKoinAuthCaptureArbiterV03.sol", "AgentKoinAuthCaptureArbiterV03.json"), "utf8")).abi;
const transferEvt = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

export type LifecycleV03Opts = {
  rpcUrl: string; chainId?: number; escrow: Address; arbiterV03: Address; usdc: Address; collector: Address;
  tokenName: string; tokenVersion: string;
  stripe: StripeConfig; stripeNetwork?: string;
  /** If omitted, a deposit address is created with POST /v1/crypto/deposit_addresses. */
  stripeDepositAddress?: Address;
  keys: { payer: Hex; evaluator: Hex; seller: Hex; relayer: Hex };
  amount: bigint; passMask: number; timeTravel?: boolean; saltNonce?: bigint; result?: unknown;
};

export async function runLifecycleV03(o: LifecycleV03Opts) {
  const chainId = o.chainId ?? (await createPublicClient({ transport: http(o.rpcUrl) }).getChainId());
  const chain = defineChain({ id: chainId, name: "demo", nativeCurrency: { name: "E", symbol: "E", decimals: 18 }, rpcUrls: { default: { http: [o.rpcUrl] } } });
  const pc = createPublicClient({ chain, transport: http(o.rpcUrl), cacheTime: 0, pollingInterval: 200 });
  const [payer, evaluator, seller, relayer] = [o.keys.payer, o.keys.evaluator, o.keys.seller, o.keys.relayer].map((k) => privateKeyToAccount(k));
  const txs: Record<string, Hex | null> = { authorize: null, bindTerms: null, submit: null, verdict: null, finalize: null };
  const send = async (who: any, functionName: string, args: unknown[]) => {
    const { request } = await pc.simulateContract({ address: o.arbiterV03, abi: ARB, functionName, args, account: who } as any);
    const hash = await createWalletClient({ account: who, chain, transport: http(o.rpcUrl) }).writeContract(request as any);
    const rc = await pc.waitForTransactionReceipt({ hash });
    if (rc.status !== "success") throw new Error(`${functionName} reverted`);
    return { hash, rc };
  };

  let deposit = o.stripeDepositAddress, depositAddressId: string | null = null;
  if (!deposit) {
    const r = await createDepositAddress(o.stripe);
    if (!r.ok) throw new Error(`deposit address: HTTP ${r.status} ${JSON.stringify(r.body?.error ?? r.body)}`);
    deposit = getAddress(r.body.address); depositAddressId = r.body.id ?? null;
  }
  const receiver = deposit;

  const now = Number((await pc.getBlock()).timestamp);
  const terms: v03.TermsV03 = { evaluator: evaluator.address, criteriaHash: keccak256(toHex("stripe-x402-demo/criteria")), scheduleHash: keccak256(toHex("stripe-x402-demo/schedule")),
    requiredTotal: 4, bpsTable: sdk.packBpsTable([0, 2500, 5000, 7500, 10000]), submitBy: now + 3600, evalWindow: 21600, submitter: seller.address };
  const saltNonce = o.saltNonce ?? BigInt(keccak256(toHex(`${now}-${Math.random()}`)));
  const p = v03.buildPaymentInfoV03({ arbiter: o.arbiterV03, payer: payer.address, receiver, token: o.usdc, maxAmount: o.amount, preApprovalExpiry: now + 600, authorizationExpiry: now + 3 * 86400, terms, saltNonce });
  const key = sdk.paymentInfoHash(p, chainId, o.escrow);
  const th = v03.hashTermsV03(terms);

  const sig = await payer.signTypedData(sdk.receiveWithAuthorizationTypedData({ p, chainId, escrow: o.escrow, collector: o.collector, tokenName: o.tokenName, tokenVersion: o.tokenVersion }));
  txs.authorize = (await send(relayer, "authorize", [p, p.maxAmount, o.collector, sig])).hash;
  txs.bindTerms = (await send(evaluator, "bindTerms", [p, v03.termsV03Args(terms), saltNonce])).hash;
  const result = o.result ?? { job: "stripe-x402-demo", output: "deliverable" };
  const digest = sdk.resultDigestJson(result);
  const deliverableHash = keccak256(toHex("stripe-x402-demo/deliverable"));
  txs.submit = (await send(seller, "submit", [p, deliverableHash, digest])).hash; // seller EOA, not the receiver

  const v = v03.buildVerdictV03({ paymentInfoHash: key, terms, deliverableHash, resultDigest: digest, passMask: o.passMask, reasonHash: keccak256(toHex("stripe-x402-demo/reason")) });
  const vsig = await evaluator.signTypedData(v03.verdictTypedDataV03(chainId, o.arbiterV03, v));
  txs.verdict = (await send(relayer, "verdictBySig", [p, v, vsig])).hash;

  const cfg = (await pc.readContract({ address: o.arbiterV03, abi: ARB, functionName: "config" }) as any);
  if (o.timeTravel) { await pc.request({ method: "evm_increaseTime" as any, params: [Number(cfg.challengeWindow) + 1] as any }); await pc.request({ method: "evm_mine" as any, params: [] as any }); }
  const fin = await send(relayer, "finalize", [p]);
  txs.finalize = fin.hash;
  const transfers = parseEventLogs({ abi: [transferEvt], logs: fin.rc.logs }).filter((l) => l.address.toLowerCase() === o.usdc.toLowerCase());
  const sum = (to: Address) => transfers.filter((l) => l.args.to.toLowerCase() === to.toLowerCase()).reduce((s, l) => s + l.args.value, 0n);
  const toReceiver = sum(receiver), toPayer = sum(payer.address), toSeller = sum(seller.address);

  let stripe: any = { status: "not_called", reason: "zero_capture", paymentIntentId: null, verification: null };
  if (toReceiver > 0n) {
    const r = await createVerificationIntent(o.stripe, { amountCents: usdcToCents(toReceiver), txHash: txs.finalize, network: o.stripeNetwork,
      metadata: { agentkoin_payment_info_hash: key, agentkoin_verdict_digest: v03.verdictDigestV03(chainId, o.arbiterV03, v), agentkoin_arbiter_version: "0.3" } });
    stripe = { status: "called", httpStatus: r.status, paymentIntentId: r.body?.id ?? null, verification: r.ok ? r.body.status : "rejected",
      settlementTx: txs.finalize, amountCents: usdcToCents(toReceiver), apiVersion: o.stripe.version, apiVersionStatus: "unverified", error: r.ok ? null : r.body?.error ?? r.body };
  }
  const outcome = sdk.describeOutcome(await pc.readContract({ address: o.arbiterV03, abi: ARB, functionName: "outcome", args: [key] }) as any);

  return {
    schema: "agentkoin.receipt/0.1", arbiterVersion: "0.3", chainId, escrow: o.escrow, arbiter: o.arbiterV03, token: o.usdc,
    paymentInfoHash: key, termsHash: th, payer: payer.address, receiver, submitter: seller.address,
    stripeDepositAddress: receiver, stripeDepositAddressId: depositAddressId, receiverMode: "arbiter_v03_direct" as const,
    amounts: { authorizedAtomic: o.amount.toString(), capturedToReceiverAtomic: toReceiver.toString(), refundedToPayerAtomic: toPayer.toString(), toSubmitterAtomic: toSeller.toString() },
    txs, captureTransferCount: transfers.filter((l) => l.args.to.toLowerCase() === receiver.toLowerCase()).length,
    verdict: { ...v, digest: v03.verdictDigestV03(chainId, o.arbiterV03, v), signer: evaluator.address, deliverableHash },
    outcome, stripe,
  };
}
