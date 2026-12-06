// AD-078: DoneClient, the agent side of AgentKoin Done over HTTP. It signs every request with the local agent key
// (agentkoin-done-presentation/v1: EIP-191 over keccak256 of RFC 8785 JSON), asks POST /done/v1/approve, polls
// GET /done/v1/approvals/{id}, and verifies signed callbacks against the published issuer address.
import { randomBytes } from "node:crypto";
import { getAddress, isAddress, verifyMessage, type Hex } from "viem";
import type { LocalAccount } from "viem/accounts";
import { keccakJcs } from "./canonical.ts";
import { signPresentation, PRESENTATION_VERSION, type Presentation } from "./presentation.ts";
import { mandateId as computeMandateId, type Mandate } from "./mandate.ts";
import type { MandateAction } from "./check.ts";
import { ZERO_BYTES32 } from "./eip712.ts";
import { loadAgentAccount, defaultKeyPath } from "./keys.ts";

export const NETWORKS = Object.freeze({
  "base-sepolia": { baseUrl: "https://testnet.agentcoinhq.com", chainId: 84532 },
  base: { baseUrl: "https://agentcoinhq.com", chainId: 8453 },
} as const);
export type NetworkName = keyof typeof NETWORKS;
/** The Done issuer: signs callbacks and the revocation list (same address on both networks). */
export const DONE_ISSUER = "0x222F02C6ca770a5dFE547d6835CEB11FC0ab871c";
export const SDK_VERSION = "0.1.0";

export type Decision = "approve" | "pending" | "deny";
export interface ApprovalAnswer {
  decision: Decision;
  approvalId?: string;
  state?: string;
  reviewUrl?: string;
  pollUrl?: string;
  ruleId?: string | null;
  coveredBy?: string | null;
  reasons?: string[];
  nextStep?: string;
  [k: string]: unknown;
}
export interface DoneClientOptions {
  network?: NetworkName;
  /** Overrides the network's URL (e.g. a local service). */
  baseUrl?: string;
  /** The person's address (wallet or passkey address). Required for approve() without a slip. */
  principal?: string;
  /** A local viem account; default: the key file. */
  account?: LocalAccount;
  keyFile?: string;
  /** "claude-code", "openai-agents", "x402", ... sent as action.host on tool calls. */
  host?: string;
  fetch?: typeof fetch;
  /** Per-request timeout, default 15 s. */
  timeoutMs?: number;
}

export class DoneError extends Error {
  status?: number;
  code?: string;
  body?: unknown;
  constructor(message: string, o: { status?: number; code?: string; body?: unknown } = {}) {
    super(message);
    Object.assign(this, o);
  }
}

/** What rule argument patterns are matched against, per tool (Claude Code names; MCP tools have none). */
export function toolSubject(tool: string, input: any): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const pick = (k: string) => (typeof input[k] === "string" ? input[k] : undefined);
  switch (tool) {
    case "Bash":
    case "shell":
    case "exec_command":
      return pick("command") ?? (Array.isArray(input.command) ? input.command.join(" ") : undefined);
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "Read":
      return pick("file_path");
    case "NotebookEdit":
      return pick("notebook_path");
    case "WebFetch":
      return pick("url");
    case "WebSearch":
      return pick("query");
    case "Glob":
    case "Grep":
      return pick("pattern");
    default:
      return undefined;
  }
}
const clip = (s: string | undefined, n: number) => (s === undefined ? undefined : s.length > n ? s.slice(0, n) : s);

export class DoneClient {
  readonly baseUrl: string;
  readonly chainId: number | null;
  readonly principal?: string;
  readonly host?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private accountCache?: LocalAccount;
  private readonly keyFile: string;

  constructor(o: DoneClientOptions = {}) {
    const net = NETWORKS[o.network ?? "base-sepolia"];
    if (!net && !o.baseUrl) throw new Error(`unknown network ${o.network}; use base-sepolia or base`);
    this.baseUrl = String(o.baseUrl ?? net.baseUrl).replace(/\/$/, "");
    this.chainId = o.baseUrl ? null : net.chainId;
    if (o.principal !== undefined && !isAddress(o.principal)) throw new Error("principal must be an address");
    this.principal = o.principal ? getAddress(o.principal) : undefined;
    this.host = o.host;
    this.fetchImpl = o.fetch ?? fetch;
    this.timeoutMs = o.timeoutMs ?? 15_000;
    this.accountCache = o.account;
    this.keyFile = o.keyFile ?? defaultKeyPath();
  }

  get account(): LocalAccount {
    this.accountCache ??= loadAgentAccount(this.keyFile);
    return this.accountCache;
  }
  get address(): string {
    return this.account.address;
  }

  private async req(method: "GET" | "POST", p: string, body?: unknown): Promise<any> {
    const ctl = AbortSignal.timeout(this.timeoutMs);
    const r = await this.fetchImpl(this.baseUrl + p, { method, headers: { accept: "application/json", ...(body !== undefined ? { "content-type": "application/json" } : {}), "user-agent": `agentkoin-done-sdk/${SDK_VERSION}` }, body: body === undefined ? undefined : JSON.stringify(body), signal: ctl });
    const text = await r.text();
    let j: any = null;
    try {
      j = text ? JSON.parse(text) : null;
    } catch {
      throw new DoneError(`non-JSON answer from ${p} (HTTP ${r.status})`, { status: r.status });
    }
    if (!r.ok) throw new DoneError(j?.error ?? `HTTP ${r.status}`, { status: r.status, code: j?.code, body: j });
    return j;
  }

  /** Signs agentkoin-done-presentation/v1 for one action (fresh nonce, issuedAt = now). */
  signPresentation(action: MandateAction, o: { mandateId?: string; now?: number } = {}): Promise<Presentation> {
    return signPresentation({ v: PRESENTATION_VERSION, mandateId: o.mandateId ?? ZERO_BYTES32, action, nonce: "0x" + randomBytes(32).toString("hex"), issuedAt: o.now ?? Math.floor(Date.now() / 1000) }, { account: this.account });
  }

  /** Asks Done once. approve: go. pending: a person decides (reviewUrl); keep working and wait(). deny: stop. */
  async approve(a: { action: MandateAction; principal?: string; slip?: Mandate; reason?: string; callbackUrl?: string }): Promise<ApprovalAnswer> {
    const principal = a.principal ?? this.principal;
    if (!a.slip && !principal) throw new Error("principal is required without a slip");
    const mid = a.slip ? computeMandateId(a.slip) : ZERO_BYTES32;
    const presentation = await this.signPresentation(a.action, { mandateId: mid });
    return this.req("POST", "/done/v1/approve", { presentation, ...(a.slip ? { slip: a.slip } : { principal }), ...(a.reason ? { reason: a.reason.slice(0, 500) } : {}), ...(a.callbackUrl ? { callbackUrl: a.callbackUrl } : {}) });
  }

  /** Builds the tool-call action: tool, host, subject (unless sendSubject is false), argsHash of the full input, summary. */
  toolCallAction(t: { tool: string; input?: unknown; host?: string; subject?: string; summary?: string; sendSubject?: boolean }): MandateAction {
    const subject = t.sendSubject === false ? undefined : clip(t.subject ?? toolSubject(t.tool, t.input), 2000);
    const host = t.host ?? this.host;
    return { type: "tool-call", tool: t.tool, ...(host ? { host } : {}), ...(subject !== undefined ? { subject } : {}), argsHash: keccakJcs(t.input ?? {}), ...(t.summary ? { summary: clip(t.summary, 300) } : {}) };
  }
  approveToolCall(t: { tool: string; input?: unknown; host?: string; subject?: string; summary?: string; sendSubject?: boolean; reason?: string; principal?: string; callbackUrl?: string }): Promise<ApprovalAnswer> {
    return this.approve({ action: this.toolCallAction(t), principal: t.principal, reason: t.reason, callbackUrl: t.callbackUrl });
  }

  getApproval(approvalId: string): Promise<ApprovalAnswer> {
    if (!/^ap_[0-9a-f]{32}$/.test(approvalId)) throw new Error("approvalId looks like ap_ + 32 hex chars");
    return this.req("GET", `/done/v1/approvals/${approvalId}`);
  }

  /** Polls until the approval is no longer pending or timeoutMs passes (then returns the pending answer). */
  async wait(approvalId: string, o: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal } = {}): Promise<ApprovalAnswer> {
    const end = Date.now() + (o.timeoutMs ?? 300_000);
    const every = Math.max(1000, o.intervalMs ?? 3000);
    for (;;) {
      const a = await this.getApproval(approvalId);
      if (a.decision !== "pending" || Date.now() + every > end || o.signal?.aborted) return a;
      await new Promise((r) => setTimeout(r, every));
    }
  }

  /** Check an action against a slip (records nothing). */
  check(a: { slip: Mandate; action?: MandateAction; presentation?: Presentation }): Promise<any> {
    return this.req("POST", "/done/v1/check", a);
  }
  /** Draft a permission slip for the person to review (nothing stored). */
  draft(a: { task: string; hints?: Record<string, unknown>; context?: Record<string, unknown>; checklist?: unknown }): Promise<any> {
    return this.req("POST", "/done/v1/drafts", { ...a, agent: { address: this.address } });
  }
  index(): Promise<any> {
    return this.req("GET", "/done/v1");
  }
}

/**
 * Verifies a Done callback: EIP-191 signature over the exact body bytes by the issuer (headers x-agentkoin-done-signer,
 * x-agentkoin-done-signature). Returns the parsed payload when valid.
 */
export async function verifyCallback(body: string | Uint8Array, headers: Record<string, string | string[] | undefined> | Headers, o: { issuer?: string; maxAgeSeconds?: number; now?: number } = {}): Promise<{ valid: boolean; reason?: string; payload?: any }> {
  const h = (k: string): string | undefined => {
    if (typeof (headers as Headers).get === "function") return (headers as Headers).get(k) ?? undefined;
    const v = (headers as Record<string, string | string[] | undefined>)[k] ?? (headers as Record<string, string | string[] | undefined>)[k.toLowerCase()];
    return Array.isArray(v) ? v[0] : v;
  };
  const issuer = getAddress(o.issuer ?? DONE_ISSUER);
  const signer = h("x-agentkoin-done-signer");
  const signature = h("x-agentkoin-done-signature");
  if (!signer || !signature) return { valid: false, reason: "headers-missing" };
  if (!isAddress(signer) || getAddress(signer) !== issuer) return { valid: false, reason: "wrong-signer" };
  const text = typeof body === "string" ? body : Buffer.from(body).toString("utf8");
  const ok = await verifyMessage({ address: issuer, message: text, signature: signature as Hex }).catch(() => false);
  if (!ok) return { valid: false, reason: "signature-invalid" };
  try {
    const payload = JSON.parse(text);
    if (payload?.v !== "agentkoin-done-callback/v1") return { valid: false, reason: "not-a-done-callback" };
    const now = o.now ?? Math.floor(Date.now() / 1000);
    if (!Number.isInteger(payload.sentAt) || Math.abs(now - payload.sentAt) > (o.maxAgeSeconds ?? 900)) return { valid: false, reason: "stale", payload };
    return { valid: true, payload };
  } catch {
    return { valid: false, reason: "body-not-json" };
  }
}
