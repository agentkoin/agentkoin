#!/usr/bin/env node
// AD-078: agentkoin-done CLI (the @agentkoin/done package bin).
//   init | whoami | approve | tool-call | wait | hook claude-code | rules-template | verify-callback | mandate ...
// The agent key stays in its file (default ~/.agentkoin/done/agent.key, or AGENTKOIN_DONE_KEY_FILE); it is never printed.
// Output is JSON on stdout. Exit 0 ok/approve, 1 deny or error, 2 usage, 3 pending (approve/tool-call/wait only).
import { readFileSync } from "node:fs";
import { DoneClient, NETWORKS, verifyCallback, type NetworkName } from "../src/client.ts";
import { initAgentKey, defaultKeyPath } from "../src/keys.ts";
import { claudeCodeHook } from "../src/hooks.ts";

const USAGE = `usage: agentkoin-done <command> [options]
  init                         create the local agent key (mode 600) if missing; prints the agent address
  whoami                       print the agent address
  approve   --principal <0x..> --action <json|file> [--reason <text>] [--callback-url <https>]
  tool-call --principal <0x..> --tool <name> [--input <json|file>] [--host <name>] [--reason <text>] [--no-subject]
  wait      <approvalId> [--timeout <seconds>]
  hook claude-code --principal <0x..> [--wait <seconds>] [--no-subject] [--on-error ask|deny]
                               reads the Claude Code PreToolUse or PermissionRequest JSON on stdin
  rules-template [--agent <0x..>] [--days <n>]   print example tool-call rules to load on the Done page
  verify-callback --body <file> --signer <0x..> --signature <0x..>
  mandate <draft|sign|check|revoke|signoff> ...   offline slip tools (see: agentkoin-done mandate --help)
common: --network base-sepolia|base (default base-sepolia) | --url <base url> | --key <file>
exit: 0 approve/ok, 1 deny/error, 2 usage, 3 pending`;

class UsageError extends Error {}
function parseArgs(argv: string[]) {
  const pos: string[] = [];
  const opt: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const n = argv[i + 1];
      if (n === undefined || n.startsWith("--")) opt[k] = true;
      else (opt[k] = n), i++;
    } else pos.push(a);
  }
  return { pos, opt };
}
const s = (o: Record<string, string | true>, k: string): string | undefined => (typeof o[k] === "string" ? (o[k] as string) : undefined);
const need = (o: Record<string, string | true>, k: string, env?: string): string => {
  const v = s(o, k) ?? (env ? process.env[env] : undefined);
  if (!v) throw new UsageError(`--${k} is required${env ? ` (or ${env})` : ""}`);
  return v;
};
const jsonArg = (v: string): any => JSON.parse(v.trim().startsWith("{") || v.trim().startsWith("[") ? v : readFileSync(v, "utf8"));
const print = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\n");
const exitFor = (d?: string) => (d === "approve" ? 0 : d === "pending" ? 3 : 1);
async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export async function main(argv: string[]): Promise<number> {
  const { pos, opt } = parseArgs(argv);
  const cmd = pos[0];
  if (!cmd || opt.help === true && cmd !== "mandate") {
    process.stderr.write(USAGE + "\n");
    return cmd ? 0 : 2;
  }
  if (cmd === "mandate") return (await import("./done.ts")).main(argv);
  const keyFile = s(opt, "key") ?? defaultKeyPath();
  const network = (s(opt, "network") ?? process.env.AGENTKOIN_DONE_NETWORK ?? "base-sepolia") as NetworkName;
  if (!s(opt, "url") && !NETWORKS[network]) throw new UsageError("--network: base-sepolia or base");
  const client = (host?: string) => new DoneClient({ network, baseUrl: s(opt, "url") ?? process.env.AGENTKOIN_DONE_URL, keyFile, principal: s(opt, "principal") ?? process.env.AGENTKOIN_DONE_PRINCIPAL, host });
  switch (cmd) {
    case "init": {
      const k = initAgentKey(keyFile);
      print({ address: k.address, keyFile: k.keyFile, created: k.created, note: "the key stays in this file; paste the address into your Done rules" });
      return 0;
    }
    case "whoami":
      print({ address: client().address, keyFile });
      return 0;
    case "approve": {
      const r = await client().approve({ action: jsonArg(need(opt, "action")), principal: need(opt, "principal", "AGENTKOIN_DONE_PRINCIPAL"), reason: s(opt, "reason"), callbackUrl: s(opt, "callback-url") });
      print(r);
      return exitFor(r.decision);
    }
    case "tool-call": {
      need(opt, "principal", "AGENTKOIN_DONE_PRINCIPAL");
      const r = await client(s(opt, "host")).approveToolCall({ tool: need(opt, "tool"), input: s(opt, "input") ? jsonArg(s(opt, "input")!) : {}, reason: s(opt, "reason"), sendSubject: opt["no-subject"] !== true, callbackUrl: s(opt, "callback-url") });
      print(r);
      return exitFor(r.decision);
    }
    case "wait": {
      if (!pos[1]) throw new UsageError("wait <approvalId>");
      const r = await client().wait(pos[1], { timeoutMs: Number(s(opt, "timeout") ?? "300") * 1000 });
      print(r);
      return exitFor(r.decision);
    }
    case "hook": {
      if (pos[1] !== "claude-code") throw new UsageError("hook claude-code");
      need(opt, "principal", "AGENTKOIN_DONE_PRINCIPAL");
      const raw = await readStdin();
      let input: any;
      try {
        input = JSON.parse(raw);
      } catch {
        throw new UsageError("stdin is not the Claude Code hook JSON");
      }
      const out = await claudeCodeHook(input, client(s(opt, "host") ?? "claude-code"), { waitSeconds: Number(s(opt, "wait") ?? "0"), sendSubject: opt["no-subject"] !== true, onError: s(opt, "on-error") === "deny" ? "deny" : "ask" });
      if (out) print(out);
      return 0;
    }
    case "rules-template": {
      const agent = s(opt, "agent") ?? (() => {
        try {
          return client().address;
        } catch {
          return "0xYourAgentAddress";
        }
      })();
      const exp = Math.floor(Date.now() / 1000) + Number(s(opt, "days") ?? "30") * 86400;
      print([
        { id: "read-only-git", effect: "allow", agent, actions: ["tool-call"], tools: ["Bash(git status*)", "Bash(git diff*)", "Bash(git log*)", "Read", "Glob", "Grep"], expiresAt: exp, label: "read-only commands" },
        { id: "no-destructive", effect: "block", agent, actions: ["tool-call"], tools: ["Bash(rm -rf*)", "Bash(sudo *)", "Bash(git push --force*)"], label: "always no" },
      ]);
      return 0;
    }
    case "verify-callback": {
      const r = await verifyCallback(readFileSync(need(opt, "body")), { "x-agentkoin-done-signer": need(opt, "signer"), "x-agentkoin-done-signature": need(opt, "signature") }, { maxAgeSeconds: Number(s(opt, "max-age") ?? "900") });
      print({ valid: r.valid, reason: r.reason ?? null, event: r.payload?.event ?? null, id: r.payload?.id ?? null });
      return r.valid ? 0 : 1;
    }
    default:
      throw new UsageError(`unknown command: ${cmd}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("/agentkoin-done") || process.argv[1]?.endsWith("agentkoin-done.js")) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`${e instanceof UsageError ? "usage" : "error"}: ${String(e?.message ?? e).slice(0, 300)}\n${e instanceof UsageError ? USAGE + "\n" : ""}`);
      process.exit(e instanceof UsageError ? 2 : 1);
    },
  );
}
