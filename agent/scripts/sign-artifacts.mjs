// Builds and signs: ERC-8004 registration (+ EIP-191 sidecar), A2A agent card (JWS ES256K), trust manifest (EIP-191).
// Registers the agent in the LOCAL MockIdentityRegistry on Anvil. Writes agent/artifacts/*.json.
import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { parseEventLogs } from "viem";
import { assertChain, contracts, wallet, send, read } from "../lib/chain.mjs";
import { AGENT_DIR, ANVIL_KEYS } from "../lib/config.mjs";
import { operatorKey } from "../lib/keys.mjs";
import { URLS, buildRegistration, buildAgentCard, buildTrustManifest, signCard, buildJwks } from "../lib/artifacts.mjs";
import { signEip191 } from "../lib/sign.mjs";

await assertChain();
const c = contracts();
const operator = operatorKey();
const op = wallet(operator.privateKey);
const outDir = path.join(AGENT_DIR, "artifacts");
mkdirSync(outDir, { recursive: true });
const write = (name, obj) => writeFileSync(path.join(outDir, name), JSON.stringify(obj, null, 2) + "\n");

// 1. ERC-8004 identity (local registry). Reuse if the operator already owns one.
let agentId;
if ((await read(c.identity, "balanceOf", [operator.address])) > 0n) {
  const n = await read(c.identity, "agentCount");
  for (let i = 1n; i <= n; i++) if ((await read(c.identity, "ownerOf", [i])).toLowerCase() === operator.address.toLowerCase()) agentId = i;
} else {
  const { receipt } = await send(op, c.identity, "register", [URLS.registration]);
  agentId = parseEventLogs({ abi: c.identity.abi, logs: receipt.logs, eventName: "Registered" })[0].args.agentId;
}

// 2. Registration JSON + sidecar signature.
const registration = buildRegistration({ agentId });
const signedReg = await signEip191(registration, operator.privateKey);
write("agent-registration.json", registration);
write("agent-registration.sig.json", { document: "agent-registration.json", signature: signedReg.signature });

// 3. A2A card.
const card = await signCard(buildAgentCard(), operator);
write("agent-card.json", card);
write("jwks.json", buildJwks(operator)); // served at /.well-known/jwks.json (jku in the card's protected header)

// 4. Trust manifest.
const evaluator = privateKeyToAccount(ANVIL_KEYS.evaluator).address;
const manifest = await buildTrustManifest({ operator, agentId, evaluators: [evaluator] });
write("trust-manifest.json", manifest);

console.log(JSON.stringify({ operator: operator.address, agentId: agentId.toString(), files: ["agent-registration.json", "agent-registration.sig.json", "agent-card.json", "jwks.json", "trust-manifest.json"].map((f) => `agent/artifacts/${f}`) }, null, 2));
