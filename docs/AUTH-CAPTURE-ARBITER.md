# AgentKoin arbiter for x402 `auth-capture` (prototype)

Status: local prototype. Not audited. Not deployed. Code: `src/arbiter/AgentKoinAuthCaptureArbiter.sol`.

## What it is

A contract that is `PaymentInfo.operator` (x402 `extra.captureAuthorizer`) for Base Commerce Payments
`AuthCaptureEscrow` v1.1 (`0xf96815976523E00e65Be8f34cA5e64b4f41EB19c`, same address on Base and Base Sepolia).
It is an x402 `operatorType: "custom"` operator (x402 `specs/schemes/auth-capture/scheme_auth_capture_evm.md`, v1.1):
permissionless collect wrapper, lifecycle out of band. Funds are held by the escrow (in this operator's
`TokenStore`), never by the arbiter. The arbiter only decides `capture` vs `void` from a staked evaluator's verdict.

## Binding the evaluator to the payment

The escrow ABI carries no evaluator field, so the terms are committed in `PaymentInfo.salt`:

```
salt = uint256(keccak256(abi.encode(TERMS_TYPEHASH, evaluator, criteriaHash, requiredTotal,
                                    acceptDeadline, verdictDeadline, saltNonce)))
TERMS_TYPEHASH = keccak256("AgentKoinArbiterTerms(address evaluator,bytes32 criteriaHash,uint8 requiredTotal,uint48 acceptDeadline,uint48 verdictDeadline,uint256 saltNonce)")
```

The salt is part of the client's ERC-3009/Permit2 nonce (`escrow.getHash(paymentInfo with payer = 0)`), so the
client's single signature commits to the evaluator, criteria and deadlines. `termsSalt(terms)` computes it.
This uses the x402 "unbound" salt path (`receiverAuthorizer` and `policy` zero); the facilitator treats the
salt as opaque.

## Lifecycle

| Step | Caller | Effect |
| --- | --- | --- |
| `authorize(paymentInfo, amount, collector, data)` | anyone (facilitator) | checks operator = this, token = registry token, fee fields; forwards unchanged to the escrow |
| `charge(...)` | anyone | always reverts `ChargeNotSupported` (route must use `paymentFlow: "escrow"`) |
| `accept(paymentInfo, terms)` | named evaluator only | checks salt = terms, hold exists, `now <= acceptDeadline`, `acceptDeadline <= verdictDeadline < authorizationExpiry`, `1 <= requiredTotal <= 15`; locks exposure in `EvaluatorRegistry`; pins `minStake` as slash base |
| `verdict(paymentInfo, passMask, requiredTotal, requiredPass, reasonHash)` | evaluator, `now <= verdictDeadline` | AD-014 counting checks (same as `JobEscrow.verdictScheduled`). All required = pass → capture 100%. Otherwise (fail, not-evaluated, error) → void 100% |
| `verdictPayout(paymentInfo, payoutBps, reasonHash)` | evaluator, `now <= verdictDeadline` | capture `held * bps / 10000`, void the rest |
| `timeout(paymentInfo)` | anyone, `now > verdictDeadline`, no verdict | slash `minStake * missedVerdictSlashBps / 10000` (reason 1, harmed party = receiver, as JobEscrow E-12), release exposure, void any remaining hold |
| `voidUnaccepted(paymentInfo, terms)` | anyone, `now > acceptDeadline`, not accepted | void hold, no slash |
| escrow `reclaim` | payer, `now >= authorizationExpiry` | unchanged escrow escape hatch; `timeout` still slashes and releases exposure afterwards |

Fees: AgentKoin takes 0. On capture the arbiter submits `feeAmount = captured * minFeeBps / 10000` to
`PaymentInfo.feeReceiver` (the payer-signed minimum). A zero `feeReceiver` requires `minFeeBps == maxFeeBps == 0`.

Requirement: the arbiter must be an authorised slasher in `EvaluatorRegistry` (48 h timelocked
`proposeSlasher`/`executeSlasher` on the live registry). Without it `accept` reverts `NotSlasher`.

## Not in this prototype

- No challenge window or arbitrator; a verdict executes immediately. Evaluators are slashable only for a missed
  verdict, not for a wrong one.
- No post-capture `refund` (would need refund liquidity via `OperatorRefundCollector`). Set `refundExpiry`
  as you like; the arbiter never calls `refund`.
- v1.0 escrow (`0xBdEA…0cff`, `uint16 feeBps` capture ABI) is not supported.
- Single evaluator per payment; no quorum.
- Payment token must equal the registry stake token (exposure is counted in token units).

## Tests

- `test/arbiter/AuthCaptureArbiter.t.sol`: unit tests against unmodified vendored commerce-payments
  `AuthCaptureEscrow` + `ERC3009PaymentCollector` (`test/arbiter/vendor/`), `MockUSDC` (EIP-3009) and the real
  `EvaluatorRegistry`.
- `test/fork/AuthCaptureArbiterFork.t.sol`: Base Sepolia fork (read-only RPC, nothing broadcast) against the live
  v1.1 escrow, live ERC-3009 collector, Circle test USDC and the live AgentKoin registry.
  Run: `FORK_BASE_SEPOLIA_RPC=https://sepolia.base.org forge test --match-path test/fork/AuthCaptureArbiterFork.t.sol`.

## Sources

- x402 auth-capture spec: https://github.com/x402-foundation/x402/tree/main/specs/schemes/auth-capture (read 2026-11-18, scheme v1.1 2026-08-18, EVM binding v1.1 2026-08-26)
- Commerce Payments: https://github.com/base/commerce-payments (read at `b748fdd`)
- x402r docs: https://docs.x402r.org/x402-integration/auth-capture
