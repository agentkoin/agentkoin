// AD-068 M2a: the revocation-list issuer key. The key lives in a file outside the image (on the droplet:
// /etc/agentcoin/done-issuer.key, mode 600, uid 1000), mounted read-only into the container; its path is given by
// AGENTCOIN_DONE_ISSUER_KEY_FILE. The key is read once, never logged, echoed or stored elsewhere; errors never carry it.
import { readFileSync, statSync } from "node:fs";
import { privateKeyToAccount } from "viem/accounts";

export class IssuerKeyError extends Error {}

/** Returns { address, account } or throws IssuerKeyError (message names the path, never the content). */
export function loadIssuer(file, { requirePrivateMode = true } = {}) {
  if (!file) throw new IssuerKeyError("no issuer key file configured");
  let st;
  try {
    st = statSync(file);
  } catch {
    throw new IssuerKeyError(`issuer key file not readable: ${file}`);
  }
  if (requirePrivateMode && (st.mode & 0o077) !== 0) throw new IssuerKeyError(`issuer key file must not be readable by group or others: ${file}`);
  let raw;
  try {
    raw = readFileSync(file, "utf8").trim();
  } catch {
    throw new IssuerKeyError(`issuer key file not readable: ${file}`);
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(raw)) throw new IssuerKeyError(`issuer key file is not a 0x-prefixed 32-byte hex key: ${file}`);
  let account;
  try {
    account = privateKeyToAccount(raw);
  } catch {
    throw new IssuerKeyError(`issuer key file does not hold a valid secp256k1 key: ${file}`);
  }
  raw = null;
  return { address: account.address, account };
}
