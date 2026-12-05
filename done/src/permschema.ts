// JSON Schema (2020-12) validators for the Done permission objects.
import { readFileSync } from "node:fs";
import Ajv2020Mod from "ajv/dist/2020.js";

const Ajv2020 = ((Ajv2020Mod as any).default ?? Ajv2020Mod) as any;
export type PermSchemaName = "mandate" | "signoff" | "revocation" | "presentation" | "draft";

export const PERMISSION_SCHEMAS: Record<PermSchemaName, any> = Object.fromEntries(
  (["mandate", "signoff", "revocation", "presentation", "draft"] as PermSchemaName[]).map((n) => [
    n,
    JSON.parse(readFileSync(new URL(`../schemas/done-${n}-v1.schema.json`, import.meta.url), "utf8")),
  ]),
) as any;

const cache = new Map<PermSchemaName, any>();
export function schemaValidator(name: PermSchemaName): any {
  let v = cache.get(name);
  if (!v) {
    v = new Ajv2020({ strict: false, allErrors: true }).compile(PERMISSION_SCHEMAS[name]);
    cache.set(name, v);
  }
  return v;
}
