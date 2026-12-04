import { createHash } from "node:crypto";
import canonicalizeMod from "canonicalize";
import { keccak256, toBytes, type Hex } from "viem";

const canonicalize = canonicalizeMod as unknown as (v: unknown) => string | undefined;

/** RFC 8785 (JCS) canonical JSON string. Object keys are sorted; number and string forms are fixed. */
export function jcs(v: unknown): string {
  const s = canonicalize(v);
  if (s === undefined) throw new Error("value cannot be canonicalized");
  return s;
}

/** "0x" + lowercase hex sha256 of bytes or a UTF-8 string. */
export function sha256Hex(data: Uint8Array | string): Hex {
  return ("0x" + createHash("sha256").update(data).digest("hex")) as Hex;
}

export const sha256Jcs = (v: unknown): Hex => sha256Hex(jcs(v));
export const keccakJcs = (v: unknown): Hex => keccak256(toBytes(jcs(v)));

/** Copy without the given top-level keys. */
export function omit<T extends Record<string, unknown>>(obj: T, keys: string[]): Record<string, unknown> {
  const o: Record<string, unknown> = { ...obj };
  for (const k of keys) delete o[k];
  return o;
}
