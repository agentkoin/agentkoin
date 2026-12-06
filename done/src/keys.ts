// AD-078: the local agent key for @agentkoin/done. One secp256k1 key in a file (0x + 64 hex), mode 600, created once,
// never printed and never sent anywhere. Only its address leaves the machine (inside signed presentations).
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { generatePrivateKey, privateKeyToAccount, type LocalAccount } from "viem/accounts";

export const KEY_ENV = "AGENTKOIN_DONE_KEY_FILE";
export function defaultKeyPath(env: Record<string, string | undefined> = process.env): string {
  return env[KEY_ENV] || path.join(homedir(), ".agentkoin", "done", "agent.key");
}

export interface KeyInfo { address: string; keyFile: string; created: boolean }

/** Creates the key file if it does not exist (directory 700, file 600). Never overwrites. Returns the address only. */
export function initAgentKey(keyFile = defaultKeyPath()): KeyInfo {
  if (existsSync(keyFile)) return { address: loadAgentAccount(keyFile).address, keyFile, created: false };
  mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
  const pk = generatePrivateKey();
  writeFileSync(keyFile, pk + "\n", { mode: 0o600, flag: "wx" });
  chmodSync(keyFile, 0o600);
  return { address: privateKeyToAccount(pk).address, keyFile, created: true };
}

/** Loads the agent account. Refuses a key file other users can read (POSIX). */
export function loadAgentAccount(keyFile = defaultKeyPath()): LocalAccount {
  if (!existsSync(keyFile)) throw new Error(`no agent key at ${keyFile}; run: agentkoin-done init`);
  if (process.platform !== "win32" && (statSync(keyFile).mode & 0o077) !== 0) throw new Error(`agent key ${keyFile} is readable by other users; run: chmod 600 ${keyFile}`);
  const raw = readFileSync(keyFile, "utf8").trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(raw)) throw new Error(`agent key file is not 0x + 64 hex: ${keyFile}`);
  return privateKeyToAccount(raw as `0x${string}`);
}
