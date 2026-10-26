// Tool definitions for the AgentCoin MCP server. Exactly 5 tools (SPEC-v0 §5).
// Descriptions are factual, <= 300 chars, no instructions to the calling model.
// Units: token amounts are USDC 6-decimal integer strings. Every output carries chainId + contract addresses.
import { z } from "zod";
import { keccak256, toBytes, getAddress, parseEventLogs } from "viem";
import { contracts, wallet, send, read, publicClient } from "../lib/chain.mjs";
import { ANVIL_KEYS } from "../lib/config.mjs";
import { quote, jobStatus, envelope } from "../lib/protocol.mjs";
import { evaluatorReputation } from "../lib/indexer.mjs";
import { verifyDocument } from "../lib/verify.mjs";

const uint = z.string().regex(/^[0-9]+$/).describe("unsigned integer, decimal string");
const usdc = z.string().regex(/^[0-9]+$/).describe("USDC base units (6 decimals), decimal string");
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const bytes32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const evidence = z.array(z.looseObject({ event: z.string(), txHash: bytes32, blockNumber: uint }));
const env = {
  chainId: z.number().int(),
  network: z.string(),
  blockNumber: uint,
  contracts: z.object({ escrow: address, evaluatorRegistry: address, token: address, arbitrator: address, identityRegistry: address }),
};

export const TOOLS = [
  {
    name: "quote",
    config: {
      title: "Quote escrow terms",
      description:
        "Returns fee, provider net, challenge bond, instant-release eligibility, windows and config version for an escrow amount; optionally evaluator stake and remaining exposure capacity. Read-only call to the escrow contract.",
      inputSchema: { amount: usdc, providerBond: usdc.optional(), evaluator: address.optional() },
      outputSchema: {
        ...env,
        unit: z.string(),
        amount: usdc,
        providerBond: usdc,
        feeBps: z.number().int(),
        feeChargedOn: z.string(),
        instantBondCoverBps: z.number().int(),
        exposureMultiplier: z.number().int(),
        feeAtFullPayout: usdc,
        providerNetAtFullPayout: usdc,
        challengeBond: usdc,
        instantThreshold: usdc,
        instantEligible: z.boolean(),
        requiredProviderBondForInstant: usdc.nullable().describe("null when amount > instantThreshold"),
        evalWindowSeconds: z.number().int(),
        challengeWindowSeconds: z.number().int(),
        configVersion: z.number().int(),
        evaluatorMinStake: usdc,
        evaluator: z.looseObject({ address, active: z.boolean(), stake: usdc, availableExposure: usdc }).optional(),
        evaluatorCanTakeAmount: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    handler: async (a) => quote(a),
  },
  {
    name: "open_job",
    config: {
      title: "Open and fund escrow job",
      description:
        "Approves USDC and calls createAndFund on the escrow from the server's configured client key. Requires provider, evaluator, amount, deadline and a spec (hash or text). Returns jobId, state and tx hashes. Writes to chain.",
      inputSchema: {
        provider: address,
        evaluator: address,
        amount: usdc,
        deadlineSeconds: z.number().int().positive().describe("seconds from now until the submission deadline"),
        specHash: bytes32.optional().describe("keccak256 of the job spec; required unless spec is given"),
        spec: z.string().max(10000).optional().describe("job spec text; hashed with keccak256 if specHash is absent"),
      },
      outputSchema: { ...env, jobId: uint, state: z.string(), client: address, specHash: bytes32, deadline: uint, txHashes: z.object({ approve: bytes32, createAndFund: bytes32 }) },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    handler: async (a) => {
      const c = contracts();
      const specHash = a.specHash ?? (a.spec ? keccak256(toBytes(a.spec)) : null);
      if (!specHash) throw new Error("specHash or spec required");
      const w = wallet(process.env.AGENTCOIN_CLIENT_KEY ?? ANVIL_KEYS.client);
      const amount = BigInt(a.amount);
      const now = (await publicClient.getBlock()).timestamp;
      const deadline = now + BigInt(a.deadlineSeconds);
      const approve = await send(w, c.usdc, "approve", [c.escrow.address, amount]);
      const created = await send(w, c.escrow, "createAndFund", [getAddress(a.provider), getAddress(a.evaluator), amount, deadline, specHash]);
      const jobId = parseEventLogs({ abi: c.escrow.abi, logs: created.receipt.logs, eventName: "JobCreated" })[0].args.jobId;
      const st = await read(c.escrow, "getJob", [jobId]);
      const { STATES } = await import("../lib/config.mjs");
      return {
        ...envelope(c, created.receipt.blockNumber),
        jobId: jobId.toString(),
        state: STATES[st.state],
        client: w.account.address,
        specHash,
        deadline: deadline.toString(),
        txHashes: { approve: approve.hash, createAndFund: created.hash },
      };
    },
  },
  {
    name: "get_job_status",
    config: {
      title: "Get escrow job status",
      description:
        "Returns state, outcome, payoutBps, parties, amounts, bonds, deadlines (verdict and challenge), dispute record and the tx hash of every event for a jobId. Read-only.",
      inputSchema: { jobId: uint },
      outputSchema: {
        ...env,
        jobId: uint,
        exists: z.boolean(),
        state: z.string().optional(),
        outcome: z.string().optional(),
        client: address.optional(),
        provider: address.optional(),
        evaluator: address.optional(),
        amount: usdc.optional(),
        providerBond: usdc.optional(),
        payoutBps: z.number().int().optional(),
        instant: z.boolean().optional(),
        accepted: z.boolean().optional(),
        configVersion: z.number().int().optional(),
        deadline: uint.optional(),
        submittedAt: uint.optional(),
        verdictAt: uint.optional(),
        disputedAt: uint.optional(),
        specHash: bytes32.optional(),
        deliverableHash: bytes32.optional(),
        reasonHash: bytes32.optional(),
        verdictDeadline: uint.nullable().optional(),
        challengeDeadline: uint.nullable().optional(),
        dispute: z.looseObject({ challenger: address, arbitrator: address, bond: usdc }).nullable().optional(),
        evidence: evidence.optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    handler: async (a) => jobStatus(a.jobId),
  },
  {
    name: "get_evaluator_reputation",
    config: {
      title: "Get evaluator reputation",
      description:
        "Raw counts derived from escrow and registry events for an evaluator: jobs assigned, verdicts by outcome, disputes, verdicts overturned, missed verdicts, slashes; plus stake, volume, avg time to verdict and tx-hash evidence. No score. Read-only.",
      inputSchema: { evaluator: address },
      outputSchema: {
        ...env,
        evaluator: address,
        indexedFromBlock: uint,
        indexedToBlock: uint,
        unit: z.string(),
        counts: z.object({
          jobsAssigned: z.number().int(),
          verdicts: z.number().int(),
          verdictsByOutcome: z.object({ Complete: z.number().int(), Reject: z.number().int(), Partial: z.number().int() }),
          jobsCompleted: z.number().int(),
          jobsDisputed: z.number().int(),
          disputesLost: z.number().int(),
          verdictsOverturned: z.number().int(),
          missedVerdicts: z.number().int(),
        }),
        totalVolume: usdc,
        currentStake: usdc,
        active: z.boolean(),
        slashedTotal: usdc,
        avgTimeToVerdictSeconds: uint.nullable(),
        evidence: z.record(z.string(), evidence),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    handler: async (a) => evaluatorReputation(a.evaluator),
  },
  {
    name: "verify_attestation",
    config: {
      title: "Verify attestation or signed artifact",
      description:
        "Verifies a trust manifest, single attestation, A2A agent card (JWS ES256K) or {document, signature} ERC-8004 registration: signature, signer, and on-chain claims (code hashes, config, stakes at block, agent owner). Returns each check. Read-only.",
      inputSchema: { document: z.union([z.record(z.string(), z.unknown()), z.string()]).describe("JSON object or JSON string"), expectedSigner: address.optional() },
      outputSchema: {
        ...env,
        kind: z.string(),
        valid: z.boolean(),
        signer: address.nullable(),
        checks: z.array(z.object({ check: z.string(), pass: z.boolean(), detail: z.string() })),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    handler: async (a) => {
      const doc = typeof a.document === "string" ? JSON.parse(a.document) : a.document;
      const r = await verifyDocument(doc, { expectedSigner: a.expectedSigner });
      const c = contracts();
      return { ...envelope(c, await publicClient.getBlockNumber()), ...r, checks: r.checks.map((x) => ({ ...x, detail: String(x.detail) })) };
    },
  },
];
