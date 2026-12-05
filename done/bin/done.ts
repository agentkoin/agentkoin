#!/usr/bin/env node
// AgentKoin Done CLI (local, network-free): done mandate draft|sign|check|revoke|signoff.
// Keys are read from a key file (0x + 64 hex) and never printed. Output is JSON on stdout. Exit 0 ok, 1 refused/denied, 2 usage.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { privateKeyToAccount } from "viem/accounts";
import {
  buildDraft, finalizeDraft, signMandate, checkMandate, signRevocation, signSignoff, mandateId, proofId, verifyProof, verifyMandate,
  type Mandate, type MandateState, type Signer,
} from "../src/index.ts";

const USAGE = `usage: done mandate <command> [options]
  draft    --task <text> --agent <0x..> [--chain 84532] [--wallet <0x..>] [--hints <json|file>] [--checklist <file>] [--now <unix>]
  sign     --draft <file> --key <keyfile> [--out <file>]
  check    --slip <file> --action <json|file> [--state <file>] [--now <unix>] [--chain <id>]
  revoke   --key <keyfile> (--slip <file> | --all --chain <id>) [--state <file>] [--now <unix>]
  signoff  --slip <file> --proof <file> --decision approve|reject|partial [--bps <1..9999>] --requested-at <unix> --key <keyfile>
           [--order <id>] [--note <text>] [--now <unix>]
Local state for check/revoke is a JSON file {spent, open, revocations, knownPayees, usedNonces}.`;

class UsageError extends Error {}

function parseArgs(argv: string[]): { pos: string[]; opt: Record<string, string | true> } {
  const pos: string[] = [];
  const opt: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const n = argv[i + 1];
      if (n === undefined || n.startsWith("--")) opt[k] = true;
      else {
        opt[k] = n;
        i++;
      }
    } else pos.push(a);
  }
  return { pos, opt };
}
const str = (o: Record<string, string | true>, k: string, req = true): string | undefined => {
  const v = o[k];
  if (v === undefined || v === true) {
    if (req) throw new UsageError(`--${k} is required`);
    return undefined;
  }
  return v;
};
const jsonArg = (s: string): any => JSON.parse(s.trim().startsWith("{") || s.trim().startsWith("[") ? s : readFileSync(s, "utf8"));
const readJson = (f: string): any => JSON.parse(readFileSync(f, "utf8"));
const int = (s: string | undefined, d: number): number => {
  if (s === undefined) return d;
  if (!/^[0-9]{1,12}$/.test(s)) throw new UsageError(`not an integer: ${s}`);
  return Number(s);
};
function keySigner(file: string): Signer {
  let raw = readFileSync(file, "utf8").trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(raw)) throw new UsageError(`key file is not 0x + 64 hex: ${file}`);
  const account = privateKeyToAccount(raw as `0x${string}`);
  raw = "";
  return { account };
}
const out = (o: unknown, file?: string) => {
  const s = JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n";
  if (file) writeFileSync(file, s);
  process.stdout.write(file ? JSON.stringify({ written: file }) + "\n" : s);
};
const nonce = () => "0x" + randomBytes(32).toString("hex");

export async function main(argv: string[]): Promise<number> {
  const { pos, opt } = parseArgs(argv);
  if (pos[0] !== "mandate" || !pos[1] || opt.help) {
    process.stderr.write(USAGE + "\n");
    return opt.help ? 0 : 2;
  }
  const now = int(str(opt, "now", false), Math.floor(Date.now() / 1000));
  switch (pos[1]) {
    case "draft": {
      const d = buildDraft({
        task: str(opt, "task") as string,
        agent: { address: str(opt, "agent") as string },
        chainId: int(str(opt, "chain", false), 84532),
        now,
        hints: opt.hints ? jsonArg(str(opt, "hints") as string) : undefined,
        checklist: opt.checklist ? readJson(str(opt, "checklist") as string) : undefined,
        context: opt.wallet ? { wallet: str(opt, "wallet") as string } : undefined,
      });
      out(d);
      return 0;
    }
    case "sign": {
      const signer = keySigner(str(opt, "key") as string);
      const draft = readJson(str(opt, "draft") as string);
      const principal = (signer as { account: { address: string } }).account.address;
      const body = finalizeDraft(draft, { principal });
      const m = await signMandate(body, signer);
      out({ mandate: m, mandateId: mandateId(m) }, str(opt, "out", false));
      return 0;
    }
    case "check": {
      const slip = readJson(str(opt, "slip") as string) as Mandate;
      const action = jsonArg(str(opt, "action") as string);
      const sf = str(opt, "state", false);
      const state: MandateState = sf && existsSync(sf) ? readJson(sf) : {};
      const chain = str(opt, "chain", false);
      const r = await checkMandate(slip, action, state, { now, ...(chain ? { chainId: int(chain, 0) } : {}) });
      out(r);
      return r.decision === "allowed" ? 0 : 1;
    }
    case "revoke": {
      const signer = keySigner(str(opt, "key") as string);
      const principal = (signer as { account: { address: string } }).account.address;
      let chainId: number;
      let mid: string | null = null;
      if (opt.all) chainId = int(str(opt, "chain") as string, 0);
      else {
        const slip = readJson(str(opt, "slip") as string) as Mandate;
        chainId = slip.chainId;
        mid = mandateId(slip);
      }
      const r = await signRevocation({ v: "agentkoin-done-revocation/v1", chainId, principal, scope: opt.all ? "all" : "one", mandateId: mid, revokedAt: now, nonce: nonce() }, signer);
      const sf = str(opt, "state", false);
      if (sf) {
        const st = existsSync(sf) ? readJson(sf) : {};
        st.revocations = [...(st.revocations ?? []), { scope: r.scope, principal: r.principal, mandateId: r.mandateId, revokedAt: r.revokedAt, chainId: r.chainId }];
        writeFileSync(sf, JSON.stringify(st, null, 2) + "\n");
      }
      out(r);
      return 0;
    }
    case "signoff": {
      const signer = keySigner(str(opt, "key") as string);
      const slip = readJson(str(opt, "slip") as string) as Mandate;
      const proof = readJson(str(opt, "proof") as string);
      const decision = str(opt, "decision") as string;
      if (!["approve", "reject", "partial"].includes(decision)) throw new UsageError("--decision approve|reject|partial");
      const mv = await verifyMandate(slip);
      if (!mv.valid) {
        out({ error: "slip does not verify", reasons: mv.reasons });
        return 1;
      }
      const pv = await verifyProof(proof);
      if (!pv.valid) {
        out({ error: "proof does not verify", reasons: pv.reasons });
        return 1;
      }
      const s = await signSignoff({
        v: "agentkoin-done-signoff/v1", chainId: slip.chainId, principal: slip.principal, mandateId: mandateId(slip), checklistHash: proof.checklistHash, proofId: proofId(proof),
        orderId: str(opt, "order", false) ?? null, jobId: null, escrow: null, decision: decision as "approve" | "reject" | "partial",
        payoutBps: decision === "partial" ? int(str(opt, "bps") as string, 0) : null, note: str(opt, "note", false) ?? "",
        requestedAt: int(str(opt, "requested-at") as string, 0), decidedAt: now, nonce: nonce(),
      }, signer);
      out(s);
      return 0;
    }
    default:
      throw new UsageError(`unknown command: ${pos[1]}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`${e instanceof UsageError ? "usage" : "error"}: ${String(e?.message ?? e).slice(0, 300)}\n${e instanceof UsageError ? USAGE + "\n" : ""}`);
      process.exit(e instanceof UsageError ? 2 : 1);
    },
  );
}
