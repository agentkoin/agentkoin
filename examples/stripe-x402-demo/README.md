# stripe-x402-demo

Local/testnet harness. Escrow: AuthCaptureEscrow v1.1. Judge: AgentKoin arbiter v0.2. Payout: USDC to a Stripe crypto deposit address. Record: Stripe PaymentIntent `transaction_verification`. Output: one JSON receipt. Private, unpublished. Not run against Base Sepolia or live Stripe.

## Defaults (Base Sepolia, chain 84532; all overridable by env)
| name | value |
|---|---|
| ESCROW | `0xf96815976523E00e65Be8f34cA5e64b4f41EB19c` |
| ARBITER (v0.2) | `0xC0A315b5C4745DecB7db9Ed019C026971500e7a0` (registry slasher timelock until 2026-11-21 19:22 EST) |
| USDC | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` |
| COLLECTOR | `0x8612dfdc421f80336cd14E8EF9cb1E765dB5ab88` |

## Files
- `lifecycle.mts` authorize, bindTerms, submit, verdictBySig, optional recordBuyerAcceptance, finalize, optional forward, Stripe call, receipt.
- `run-demo.mts` env wrapper. `probe-stripe-verification.mts` standalone probe. `stripe.mts` Stripe client. `mock-stripe.mts` local mock (not Stripe).
- Tests: `node --test test/*.test.ts` (needs `forge build` output in `../../out`, `anvil` in `~/.foundry/bin`, `ln -s ../../arbiter-sdk/node_modules node_modules` or `npm install`).

## Receiver constraint (found while building)
`AgentKoinAuthCaptureArbiter.submit` requires `msg.sender == info.receiver`. A Stripe deposit address has no signer, so with `receiver = STRIPE_DEPOSIT_ADDRESS` the receiver cannot call `submit`. Modes:
- `receiverMode: "seller_forward"` (`FORWARD_TO_DEPOSIT=1`): receiver is the seller key; after finalize the seller transfers the captured USDC to the deposit address; Stripe records the forward tx. Works on any chain.
- `receiverMode: "deposit_address_direct"` with `IMPERSONATE_RECEIVER=1`: anvil impersonates the deposit address for `submit`. Local anvil only.
Without either, the lifecycle throws `RECEIVER_CANNOT_SUBMIT`. The probe avoids the arbiter (operator = an EOA) so `receiver = deposit address` works.

## `arbiter_v03_direct` (v0.3 prototype, local only, not deployed)
`AgentKoinAuthCaptureArbiterV03` adds an optional `Terms.submitter` (part of the terms hash, so the buyer's salt commits to it). `lifecycle-v03.mts` (`runLifecycleV03`) sets `receiver` to a deposit address from `POST /v1/crypto/deposit_addresses` and `submitter` to the seller EOA. The seller submits, the evaluator signs a v0.3 `OutsideVerdict`, and one settlement tx captures straight to the deposit address, with no forward and no impersonation. That tx is `finalize()`, or, after a challenge, `rule()` (inside the arbitrator's `giveRuling` tx) or `resolveStaleDispute()`. The receipt reports it as `settlementTx` and `settlementStep`. `POST /v1/payment_intents` (`transaction_verification`) is called with that tx hash, and only when the capture is an exact whole number of cents (`atomic >= 10000 && atomic % 10000 == 0`). Amounts are never floored: a non-whole-cent capture is reported as `not_called`/`non_whole_cent_amount`. The mock likewise requires one transfer that exactly matches the requested cents, and otherwise returns `invalid_amount`. `test/v03-direct.test.ts` runs this on anvil with the mock Stripe and includes these negative cases:
- the receiver, payer and relayer cannot submit
- terms naming a different submitter fail `SaltMismatch`
- the mock rejects a tx with no deposit transfer, and rejects a wrong amount
- a 0% verdict refunds the payer, and Stripe is not called
- a non-whole-cent partial capture is never sent to Stripe, and the mock rejects the floored amount

Settlement through `rule()` and through `resolveStaleDispute()` is also covered end to end.

## Probe
```
node probe-stripe-verification.mts --dry-run [--create-deposit-address]     # plan only, no network
node probe-stripe-verification.mts --broadcast [--create-deposit-address]   # chain txs + Stripe calls
```
Env: `RPC_URL STRIPE_SECRET_KEY STRIPE_API_BASE STRIPE_VERSION STRIPE_DEPOSIT_ADDRESS PAYER_KEY OPERATOR_KEY` (+ `ESCROW COLLECTOR USDC TOKEN_NAME TOKEN_VERSION` off Base Sepolia, `AMOUNT_ATOMIC` default 10000, `STRIPE_NETWORK` default `base`). Result values: `dry-run`, `stripe_accepted_capture_transfer`, `stripe_response_not_succeeded`, `stripe_rejected`, `error`. Without `--broadcast` nothing is sent.

## Stripe wire details
Verified in docs.stripe.com/payments/machine/x402 and /api/crypto/deposit-address (read 2026-11-19):
- `POST /v1/crypto/deposit_addresses`, form `network=base` (enum base|solana|tempo), header `Stripe-Version`.
- `POST /v1/payment_intents`, form `amount` (cents), `currency=usd`, `confirm=true`, `payment_method_data[type]=crypto`, `allowed_payment_method_types[]=crypto`, `payment_method_options[crypto][mode]=transaction_verification`, `payment_method_options[crypto][transaction_verification_options][network]=base`, `...[transaction_hash]=<tx hash>`; docs use the tx hash as `Idempotency-Key`.
- Sandbox: docs say use a Stripe sandbox, Base Sepolia, and facilitator `https://x402.org/facilitator`.

UNVERIFIED (not stated verbatim in public docs; confirm with a sandbox key):
1. `Stripe-Version`: same page shows `2026-05-27.preview` (PaymentIntent section) and `2026-07-29.preview` (sandbox deposit-address section). Default here `2026-07-29.preview`; override `STRIPE_VERSION`.
2. `network` value for a Base Sepolia hash (docs show `base` in the sandbox section too).
3. Whether a transfer emitted inside `AuthCaptureEscrow.capture()` (token store to receiver) is accepted. This is the probe's purpose.
4. PaymentIntent response fields for this mode beyond `id`/`status`; `metadata` acceptance on this mode.
5. Restricted-key permission names for deposit addresses and this PaymentIntent mode (docs describe restricted keys generally; no per-resource list found).
Mock error codes and response extras are invented for tests.
