<!-- LOCAL DRAFT for x402-foundation/x402#4324. Not posted. -->

Sample terms object and corrections to the draft text above.

**Sample terms (Base Sepolia, 84532):** [terms.base-sepolia.json](https://github.com/stos-technologies/agentcoin/blob/main/examples/authcapture/terms.base-sepolia.json). It commits to [criteria.json](https://github.com/stos-technologies/agentcoin/blob/main/examples/authcapture/criteria.json) (sha256 `0x7d8c12562de007ddb6b631031b22719aa45d560fb14f3ada92b4b15d0844d49d`). Its `criteria.uri` is the raw URL `https://raw.githubusercontent.com/stos-technologies/agentcoin/main/examples/authcapture/criteria.json`.

**Deployed operator is v0.1.** `0x8b4B3A8c6389a17AA7f66e18F59Afb36Cc9C453A` (source commit `5981d9e`, Sourcify exact match). Its `termsHash` and salt are computed like this:

```
TERMS_TYPEHASH = keccak256("AgentKoinTerms(address evaluator,bytes32 criteriaHash,bytes32 scheduleHash,uint8 requiredTotal,uint256 bpsTable,uint48 submitBy,uint32 evalWindow)")
termsHash = keccak256(abi.encode(TERMS_TYPEHASH, evaluator, criteriaHash, scheduleHash, requiredTotal, bpsTable, submitBy, evalWindow))

AGK_SALT_TYPEHASH = keccak256("AgentKoinTermsSalt(bytes32 termsHash,uint256 saltNonce)")
PaymentInfo.salt = uint256(keccak256(abi.encode(AGK_SALT_TYPEHASH, termsHash, saltNonce)))
```

How this differs from §2–§3 of the draft:
- The typehash is `AgentKoinTerms`, not `OUTSIDE_VERDICT_TERMS_TYPEHASH`. The salt typehash is `AgentKoinTermsSalt`, not `x402OutsideVerdictSalt`.
- In the hashed fields:
  - `evaluator` is a plain address, not CAIP-10.
  - `criteriaHash` is the criteria sha256.
  - `scheduleHash` is added: the sha256 of the payout schedule document.
  - `requiredTotal` is `requiredChecks`.
  - `bpsTable` is `payoutBps` packed into a uint256, 16 bits per entry (entry k at bits [16k, 16k+16)).
  - `evalWindow` is `evalWindowSeconds`.
- `evaluatorRegistry`, `challengeWindowSeconds` and `onMissedVerdict` are not hashed. They are fixed by the contract: the registry above, a 600 s challenge window and void.
- v0.1 has no EIP-712 verdict. The evaluator calls `verdictScheduled(...)` on-chain.
- `arbitrator` is the zero address, so challenges are disabled on this deployment.

**v0.2 (source only, not deployed)** adds:
- `resultDigest`: the sha256 of the canonical result bytes. It is committed in `submit()`. Every verdict must name the same digest, or it reverts with `ResultDigestMismatch`.
- `verdictBySig`: an EIP-712 `OutsideVerdict` with domain `{name: "x402 outside-verdict", version: "0.2"}`. The struct now carries `resultDigest`.
- A separate `BuyerAcceptance` record. It has its own typehash, is signed by the payer, and has no effect on funds. If no record exists, `buyerAccepted` reads `false`.
  - The record includes `resultDigest` in its struct and typehash. `recordBuyerAcceptance` reverts with `ResultDigestMismatch` unless it matches the committed digest, on both the signed and direct paths.

**Status:** `bindTerms` on the live operator reverts until the registry's `executeSlasher` runs. The timelock eta is Nov 20, 2026, 10:31 PM ET.
