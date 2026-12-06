// AD-078: builds the publishable @agentkoin/done package into a staging directory (compiled JS + .d.ts, schemas,
// README, LICENSE) and packs it with `npm pack`. Nothing is published. Usage:
//   node scripts/build-package.mjs <stagingDir> <tscPath> [packDestination]
import { cpSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, chmodSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [stage, tsc, dest] = process.argv.slice(2);
if (!stage || !tsc) throw new Error("usage: build-package.mjs <stagingDir> <tscPath> [packDestination]");
const S = path.resolve(stage);
rmSync(S, { recursive: true, force: true });
mkdirSync(S, { recursive: true });
const tsconfig = path.join(S, "tsconfig.build.json");
writeFileSync(tsconfig, JSON.stringify({
  compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: false, skipLibCheck: true, allowImportingTsExtensions: true, rewriteRelativeImportExtensions: true, erasableSyntaxOnly: true, types: ["node"], typeRoots: [path.join(ROOT, "node_modules", "@types")], rootDir: ROOT, outDir: S, declaration: true, noEmitOnError: false, allowJs: false },
  files: ["src/sdk.ts", "src/index.ts", "bin/agentkoin-done.ts", "bin/done.ts"].map((f) => path.join(ROOT, f)),
}, null, 2));
try {
  execFileSync(process.execPath, [tsc, "-p", tsconfig], { stdio: "inherit" });
} catch {
  console.error("tsc reported type errors (JS still emitted); see above");
}
rmSync(tsconfig);
for (const f of ["schemas"]) cpSync(path.join(ROOT, f), path.join(S, f), { recursive: true });
cpSync(path.join(ROOT, "README.package.md"), path.join(S, "README.md"));
cpSync(path.join(ROOT, "..", "LICENSE"), path.join(S, "LICENSE"));
const src = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
const pkg = {
  name: "@agentkoin/done",
  version: src.publishVersion,
  description: "Agent SDK and CLI for AgentKoin Done: loaded permissions answer agent requests at once; a person signs off on the rest. Claude Code hook, OpenAI Agents SDK and x402 helpers.",
  license: "MIT",
  author: src.author,
  type: "module",
  mcpName: "com.agentcoinhq/done",
  homepage: "https://agentcoinhq.com/done",
  repository: { type: "git", url: "git+https://github.com/agentkoin/agentkoin.git", directory: "done" },
  keywords: ["ai-agents", "permissions", "human-in-the-loop", "claude-code", "hooks", "mcp", "x402", "base"],
  engines: { node: ">=22.18" },
  main: "src/sdk.js",
  types: "src/sdk.d.ts",
  exports: { ".": { types: "./src/sdk.d.ts", default: "./src/sdk.js" }, "./core": { types: "./src/index.d.ts", default: "./src/index.js" }, "./package.json": "./package.json" },
  bin: { "agentkoin-done": "bin/agentkoin-done.js" },
  files: ["src/**/*.js", "src/**/*.d.ts", "bin/*.js", "bin/*.d.ts", "schemas/*.json", "README.md", "LICENSE"],
  dependencies: src.dependencies,
  publishConfig: { access: "public", provenance: true },
};
writeFileSync(path.join(S, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
// shebang for the bin
const binJs = path.join(S, "bin", "agentkoin-done.js");
let b = readFileSync(binJs, "utf8");
if (!b.startsWith("#!")) b = "#!/usr/bin/env node\n" + b;
writeFileSync(binJs, b);
chmodSync(binJs, 0o755);
if (dest) {
  mkdirSync(dest, { recursive: true });
  const out = execFileSync("npm", ["pack", "--pack-destination", path.resolve(dest), "--json"], { cwd: S, encoding: "utf8" });
  const info = JSON.parse(out)[0];
  console.log(JSON.stringify({ tarball: path.join(path.resolve(dest), info.filename), files: info.files.length, size: info.size, unpackedSize: info.unpackedSize, integrity: info.integrity }));
}
