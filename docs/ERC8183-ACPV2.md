# ERC8183EvaluatorAdapter vs ERC-8183 / Virtuals ACP v2 (local, untested on any network)

Sources (read-only, 2026-11-18):
- ERC-8183 draft: https://eips.ethereum.org/EIPS/eip-8183 ; source ethereum/ERCs `ERCS/erc-8183.md`, last commit on that path a078cab5cc8e9581c15f76c091ed96eed28f02f7 (2026-03-13).
- Virtuals ACP v2.0 changelog (April 2026, "reference implementation of ERC-8183", hooks replace memos, `hookAddress`): https://whitepaper.virtuals.io/acp/acp-changelogs ; overview https://os.virtuals.io/acp/overview/
- ACP v2 SDK: https://github.com/Virtual-Protocol/acp-node-v2
- Virtuals' deployed Solidity was NOT found/read; the in-EIP reference `AgenticCommerce` / `AgenticCommerceHooked` is the stand-in.

## Already compatible (unchanged)
`getJob` struct (incl. `hook`), `JobStatus` enum, `paymentToken()`, `complete/reject(jobId, bytes32 reason, bytes optParams)`, evaluator-fee forwarding, claimRefund-after-expiry liveness handling.

## Changes
1. `IACPHook` + `ACPSelectors` (src/interfaces/IACPHook.sol), per EIP "Hooks".
2. Adapter implements `IACPHook` + ERC-165. If named as the kernel job's `hook`, `afterAction(submit)` starts the eval window at the real submission (no keeper). Never reverts, no-op for other selectors, keyed by `(msg.sender kernel, jobId)`, failures swallowed (a reverting hook would block the provider's submit). Optional: `noteSubmission()` still works.
3. Event `KernelHookObserved(id, hook, hookIsAdapter)` at assign.
4. `MockACPv2Kernel` (hooked, whitelist, ERC-165 check, hook gas cap, data = `abi.encode(msg.sender, ...)`) and test/AdapterACPv2.t.sol (17 tests). `MockERC8183Kernel` kept.

## Spec/reference discrepancies found
- EIP text: `fund(jobId, expectedBudget, optParams)`; EIP reference code: `fund(jobId, optParams)`. Adapter never calls fund; mock has both.
- Hook `data`: EIP table = `abi.encode(reason, optParams)`; reference code = `abi.encode(msg.sender, reason, optParams)`. Adapter does not decode `data`.
- Reference code: setBudget provider-only; EIP text: client or provider. Reference `fund` fails at `expiredAt`.
- `JobCreated` includes `hook` in code, not in the EIP event list.

## Breaking changes
None to existing external functions/events. Additive: new functions (beforeAction, afterAction, hookNoteSubmission, supportsInterface), new event, new contract bytecode (redeploy needed to get it; nothing deployed).

## Open
- Real Virtuals ACP v2 contract addresses/ABI (Base Sepolia 84532) unverified; selectors depend on the exact kernel signatures.
- A foreign hook can still revert complete/reject: adapter ends `KernelCallFailed` (stake released, client uses claimRefund). Consider refusing kernel jobs with non-adapter, non-allowlisted hooks at assign.
- Kernel may require hooks to be admin-whitelisted: adapter would need whitelisting by Virtuals.
