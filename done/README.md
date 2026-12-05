# @agentkoin/done (local build, not published)

AgentKoin Done, session S1: a checklist format for "finished", a keyless local checker, and signed proofs that verify offline.

- Status: local build. Not published to npm. No hosted endpoint. Nothing in this package opens a network connection or uploads anything.
- A proof only covers the checks written in the checklist. It says nothing about anything else.

## Checklist: `agentkoin-done-checklist/v1`

JSON Schema 2020-12: `schemas/done-checklist-v1.schema.json`. Example: `examples/report.checklist.json`.

Each entry in `checks` has `id`, `mode`, `kind` and an optional plain-text `pass` (the `agentkoin-exchange-criteria/v1` check shape, with a typed kind).

| kind | mode | fields | passes when |
|---|---|---|---|
| `file-exists` | deterministic | `path`, `minBytes?` | regular file exists, size >= minBytes |
| `sha256` | deterministic | `path`, `expected` (0x + 64 hex) | sha256 of the file bytes equals expected |
| `json-schema` | deterministic | `path`, `schema` | parsed file validates (JSON Schema 2020-12) |
| `json-range` | deterministic | `path`, `pointer` (RFC 6901), `min?`, `max?` | value is a finite number in [min, max] |
| `regex` | deterministic | `path`, `pattern`, `flags?` (imsu), `expect?` (match, no-match) | match result equals expect |
| `command` | deterministic | `argv`, `cwd?`, `exitCode?` (0), `timeoutMs?` (60000) | exit code equals exitCode; runs only with `allowCommands` |
| `evaluator` | evaluator | `question`, `evidence?`, `paid: true` | judged by a staked evaluator (per-verdict fee); not run locally |

Paths are relative to the checker root. Absolute paths, `..` segments and symlinks that resolve outside the root are refused.

`checklistHash` = `0x` + sha256 of the RFC 8785 canonical form of the checklist (the same rule as the Exchange criteria specHash).

## Checker

```ts
import { validateChecklist, runChecklist } from "@agentkoin/done";
const run = runChecklist(checklist, { root: "/path/to/work", allowCommands: false });
// run = { checklistHash, results[], artifacts[], outcome, summary }
```

- Result status per check: `pass`, `fail`, `skip` (command check without allowCommands), `pending` (evaluator check).
- `outcome`: `done` (all deterministic checks pass, no evaluator checks), `not-done` (any fail), `needs-evaluator` (no fail, evaluator checks unjudged), `incomplete` (no fail, some skipped).
- `artifacts`: sha256 and size of every file the checklist names (null when absent).
- Command checks run without a shell, with only PATH, HOME and LANG from the environment unless `env` is given. Only stdout and stderr hashes are recorded.

## Proof: `agentkoin-done-proof/v1`

```ts
import { signProof, verifyProof } from "@agentkoin/done";
const { proof, proofId, visibility } = await signProof(run, { privateKey }, { checklist }); // visibility === "private"
const v = await verifyProof(proof, { expectedSigner, checklist }); // { valid, proofId, signer, outcome, reasons }
```

- Body: `v, checklistHash, checklistId?, subject?, artifacts, results, outcome, summary, checker {name, version}, checkedAt, signer`.
- Signature: EIP-191 personal_sign over the raw 32-byte keccak256 of RFC 8785(proof without `signature`), shape `{scheme: "eip191", canonicalization: "RFC8785", digest: "keccak256", signer, signedDigest, value}`. Same scheme as the trust manifest.
- The signing key is held by the caller (a secp256k1 private key or a viem local account).
- `proofId` = `0x` + sha256 of RFC 8785(proof without `signature`). The body contains the signer address, so the id commits to it.
- `verifyProof` also recomputes `summary` and `outcome` from `results`, so an inconsistent proof fails even when its signature is valid.

## Visibility and the publish envelope: `agentkoin-done-publish/v1` (design; no endpoint)

- `visibility`: `private` (default), `unlisted`, `public`. Visibility is not part of the proof body, so the proofId is the same at every visibility.
- Private: the proof stays with the caller. Nothing is uploaded or stored by AgentKoin.
- Opt-in: `createPublishEnvelope(proof, { privateKey }, { visibility: "unlisted" | "public" })` returns `{v, proofId, visibility, publishedAt, proof, signature}`, signed by the proof signer (consent to share). It is built locally and not sent.
- `verifyPublishEnvelope(envelope)` checks the inner proof, recomputes proofId, and requires the envelope signer to equal the proof signer.

## Permissions (M1, local only): mandate, sign-off, revocation, presentation

Objects (JSON Schema 2020-12 in `schemas/`, examples in `examples/`, signed with throwaway test keys):

| object | signed by | id |
|---|---|---|
| `agentkoin-done-mandate/v1` | principal (EIP-712 `DoneMandate`) | `mandateId` = EIP-712 digest |
| `agentkoin-done-signoff/v1` | principal (EIP-712 `DoneSignoff`) | `signoffId` = EIP-712 digest |
| `agentkoin-done-revocation/v1` | principal (EIP-712 `DoneRevocation`) | EIP-712 digest |
| `agentkoin-done-revocation-list/v1` | list issuer (EIP-191, RFC 8785) | none; issuer key not chosen |
| `agentkoin-done-presentation/v1` | agent (EIP-191, RFC 8785) | none; nonce for replay |
| `agentkoin-done-draft/v1` | not signed | `draftHash` = sha256 RFC 8785 |
| `agentkoin-done-check/v1` | not signed (check_mandate result) | none |

- EIP-712 domain: `{ name: "AgentKoin Done", version: "1", chainId }`, no verifyingContract (same pattern as the Exchange `Listing` domain). Chains: 8453, 84532, 31337.
- The mandate points to a done-checklist/v1 by `checklistHash` (null = permission only). The sign-off binds `mandateId`, `checklistHash` and the done-proof/v1 `proofId`.
- Amounts: USDC base units (6 decimals) as decimal strings. Times: unix seconds.
- Signer types (`signature.scheme`): `eip712` (EOA, verified offline, high-s rejected); `erc1271` (smart-contract wallet, verified only through an injected verifier such as viem `publicClient.verifyTypedData`, which also covers ERC-6492); `webauthn-es256` and `passkeyId` are reserved and refused in M1.
- Rails (`rails`): `agentkoin` and `base-spend-permission` have adapters; `ap2`, `stripe`, `card-network` are reserved slots returning `not-implemented`.
- Hard limits (`DEFAULT_LIMITS`): maxPerOrder <= 5 USDC, maxTotal <= 25 USDC, validity <= 30 d, maxOpenOrders 1..10, sign-off window 600 s..7 d and <= validity.

```ts
import { buildDraft, finalizeDraft, signMandate, checkMandate, exportBaseSpendPermission } from "@agentkoin/done";
const draft = buildDraft({ task, agent: { address }, chainId: 84532, now, checklist, context: { wallet } });
// principal reviews draft.sentence, draft.body, draft.fieldSources, draft.warnings, draft.questions
const mandate = await signMandate(finalizeDraft(draft, { principal }), { account: principalAccount });
const r = await checkMandate(mandate, { type: "open-order", amount: "1000000", payee }, { spent, open, revocations, knownPayees }, { now });
// r.decision: "allowed" | "needs-human" | "denied"; r.reasons: machine codes; r.nextStep: "proceed" | "ask-user" | "stop"
const sp = exportBaseSpendPermission(mandate); // unsigned SpendPermission typed data; nothing is sent
```

check_mandate order (first denial wins): `invalid` / `wrong-chain`, `not-yet-valid`, `expired`, `revoked`, `presentation:*`, `unresolved:action-type`, `wrong-agent`, `rail-not-allowed`, `no-checklist` / `checklist-mismatch`, `unresolved:amount`, `over-per-order`, `over-total`, `too-many-open`, `payee-not-allowed`, `skill-not-allowed`. Then all needs-human reasons: `new-payee`, `anything-not-listed:payee|skill`, `payment-over-half-total`, `publish`, `human-signoff-required`, `any-release`.

## Tests

```
node --test test/*.test.ts
```
