import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { AGENT_DIR } from "./config.mjs";

export function operatorKey() {
  const file = path.join(AGENT_DIR, ".keys", "operator.json");
  if (!existsSync(file)) throw new Error(`missing ${file}: run "npm run keys" in agent/`);
  return JSON.parse(readFileSync(file, "utf8"));
}
