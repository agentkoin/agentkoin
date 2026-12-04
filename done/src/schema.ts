import { readFileSync } from "node:fs";
import Ajv2020Mod from "ajv/dist/2020.js";
import type { Checklist } from "./types.ts";

const Ajv2020 = ((Ajv2020Mod as any).default ?? Ajv2020Mod) as any;

export const CHECKLIST_SCHEMA = JSON.parse(readFileSync(new URL("../schemas/done-checklist-v1.schema.json", import.meta.url), "utf8"));

let compiled: any = null;
function validator() {
  if (!compiled) compiled = new Ajv2020({ strict: false, allErrors: true }).compile(CHECKLIST_SCHEMA);
  return compiled;
}

/** True when p is a relative POSIX path with no '..' segment, no backslash and no NUL. */
export function isSafeRelPath(p: unknown): boolean {
  if (typeof p !== "string" || p.length === 0) return false;
  if (p.startsWith("/") || p.includes("\\") || p.includes("\0") || /^[A-Za-z]:/.test(p)) return false;
  return !p.split("/").some((seg) => seg === "..");
}

export interface ValidationResult { valid: boolean; errors: string[] }

/** Validates a checklist against done-checklist/v1 (JSON Schema 2020-12) plus rules a schema cannot express. */
export function validateChecklist(doc: unknown): ValidationResult {
  const v = validator();
  if (!v(doc)) {
    // oneOf errors are noisy; report the distinct messages.
    const errors = [...new Set<string>((v.errors ?? []).map((e: any) => `${e.instancePath || "/"} ${e.message}`))];
    return { valid: false, errors };
  }
  const c = doc as Checklist;
  const errors: string[] = [];
  const seen = new Set<string>();
  c.checks.forEach((ck: any, i) => {
    const at = `/checks/${i}`;
    if (seen.has(ck.id)) errors.push(`${at}/id duplicate id "${ck.id}"`);
    seen.add(ck.id);
    for (const key of ["path", "cwd"]) if (key in ck && !isSafeRelPath(ck[key])) errors.push(`${at}/${key} must be a relative path inside the root`);
    for (const [j, p] of (ck.evidence ?? []).entries()) if (!isSafeRelPath(p)) errors.push(`${at}/evidence/${j} must be a relative path inside the root`);
    if (ck.kind === "regex") {
      try {
        new RegExp(ck.pattern, ck.flags ?? "");
      } catch (e: any) {
        errors.push(`${at}/pattern invalid regular expression: ${e.message}`);
      }
    }
    if (ck.kind === "json-range" && ck.min !== undefined && ck.max !== undefined && ck.min > ck.max) errors.push(`${at} min is greater than max`);
    if (ck.kind === "json-schema") {
      try {
        new Ajv2020({ strict: false }).compile(ck.schema);
      } catch (e: any) {
        errors.push(`${at}/schema does not compile: ${e.message}`);
      }
    }
  });
  return { valid: errors.length === 0, errors };
}
