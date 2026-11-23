# AgentKoin Base mainnet deploy runbook

**Nothing in this runbook may be broadcast until Carter types "deploy to mainnet" in chat.** Script: `script/DeployMainnet.s.sol` (branch `mainnet-prep`). Rehearsed on a local anvil fork of Base mainnet on Nov 23, 2026 (`docs/mainnet/fork-rehearsal-2026-11-23.json`).

## What it deploys (Base 8453; Sepolia 84532 for rehearsal)
UMAArbitratorAdapter (owner = OWNER_SAFE, oracle = UMA OOv3 `0x2aBf1Bd76655de80eDB3086114315Eec75AF500c`) → EvaluatorRegistry (owner = OWNER_SAFE, slasher = escrow, treasury = FEE_RECIPIENT_SAFE) → JobEscrow (owner = OWNER_SAFE, pauser = PAUSER_SAFE, treasury = FEE_RECIPIENT_SAFE, arbitrator = UMA adapter, caps 50e6 / 500e6) → EscrowDepositRouteFactory + RecoveryVault (owner = OWNER_SAFE, keepers k-of-n, vault treasury = FEE_RECIPIENT_SAFE). USDC is fixed per chain (Base `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`). Routes are created later on demand by `factory.deploy(offer)`; ERC8183 adapter, CrossCurrencySettler, AGC are not deployed.

## Prerequisites
1. Three Safes on Base (can be the same Safe; script requires each to have contract code, refuses EOAs and EIP-7702-delegated EOAs unless `ALLOW_EOA=1`, rehearsal only): `OWNER_SAFE`, `FEE_RECIPIENT_SAFE`, `PAUSER_SAFE`. Signers chosen by Carter (READINESS item 3).
2. `KEEPERS`: ≥ 2 keeper hot keys (comma-separated), threshold `KEEPER_THRESHOLD` (default 2; the factory refuses k < 2 on 8453). The deployer must not be a keeper (script refuses).
3. Fresh deployer key in a file (`DEPLOYER_KEY_FILE`, under `./.secrets/` because of `fs_permissions`), funded with **0.002 ETH** on Base (fork cost ≈ 0.000075 ETH; 0.002 covers a >20× gas spike).
4. Carter's launch decisions (Nov 23, 8:43 AM ET), now the script defaults: `FEE_BPS=0`, `EVALUATOR_FEE_BPS=0` ("Escrow fees 0%, like testnet"), `MIN_STAKE=10e6` (10 USDC), `DISPUTES_ENABLED=false` ("Launch with UMA disputes off"). Still overridable by env. Other defaults: `UMA_LIVENESS` 7200 s, `UMA_TOKEN_FEE` 0.
5. Service env for mainnet: `deploy/mainnet.env.example` (`AGENTCOIN_NETWORK=base`, `AGENTCOIN_EXCHANGE_FEE_RECIPIENT=<FEE_RECIPIENT_SAFE>`, "Exchange fees go to the new fee Safe"). Needs the service from branch `mainnet-service` (commit `9eb5a4b`, off master `26c5531`, not merged): chain 8453, Circle USDC EIP-712 domain ("USD Coin", "2"), RPC mainnet.base.org, addresses from `deployments/8453.json` or env, keys from env only, x402 network `eip155:8453`, basescan.org links, `testnet`/`realValue` flags false/true only on base. The service **refuses to start** on base if the fee recipient is unset, malformed or equal to the operator signer (no fallback). Not yet covered on base: human-readable copy that still says "Base Sepolia testnet" (llms.txt, OpenAPI titles, MCP titles, notary description), the static `well-known-x402.json`, the router's Sepolia-only payment-option filter (`router/parse.mjs`), the Dexter facilitator network name, and testnet faucet links; these need a copy/behaviour pass before a public mainnet service.

## Commands
```bash
export PATH=$HOME/.foundry/bin:$PATH
export OWNER_SAFE=0x… FEE_RECIPIENT_SAFE=0x… PAUSER_SAFE=0x… KEEPERS=0x…,0x… DEPLOYER_KEY_FILE=.secrets/mainnet-deployer.key
# 1. SIMULATE (documented default; no --broadcast = nothing is sent). Review addresses and "Estimated amount required".
forge script script/DeployMainnet.s.sol --rpc-url https://mainnet.base.org
# 2. BROADCAST — only after Carter types "deploy to mainnet". Without CONFIRM_MAINNET the script reverts MainnetNotConfirmed.
CONFIRM_MAINNET="deploy to mainnet" forge script script/DeployMainnet.s.sol --rpc-url https://mainnet.base.org --broadcast --slow
```
Output: `deployments/8453.json` (addresses, Safes, caps, fees, keepers, deploy block). The script asserts at the end that the deployer holds no role (owner/pendingOwner/pauser/treasury/keeper/slasher) and that caps are 50e6 / 500e6.

## Verify
1. Source verification (Basescan or Sourcify) for each address in `deployments/8453.json`, e.g. `forge verify-contract <addr> src/JobEscrow.sol:JobEscrow --chain 8453 --verifier sourcify` (constructor args from `broadcast/DeployMainnet.s.sol/8453/run-latest.json`).
2. Read back (`R=https://mainnet.base.org`, `E=<escrow>`): `cast call $E 'owner()(address)'`, `'pendingOwner()(address)'` (= 0), `'pauser()(address)'`, `'treasury()(address)'`, `'maxPerJob()(uint256)'` (50000000), `'maxTotalLocked()(uint256)'` (500000000), `'paused()(bool)'` (false), `'arbitrator()(address)'` (0x0 = disputes off), `'currentConfig()'` feeBps/evaluatorFeeBps 0; registry `minStake()` = 10000000; `owner()` on registry, factory, UMA adapter = OWNER_SAFE; `registry.isSlasher(escrow)` = true; `factory.threshold()` ≥ 2.

## Disputes (off at launch)
JobEscrow is deployed with `arbitrator = address(0)`. `challenge()` then reverts `NoArbitrator` before any state change or token transfer, so no job can be frozen in `Disputed`; verdict → finalize after the challenge window and all refunds (cancel, claimRefund) work as normal. No contract change was needed. The UMA adapter is still deployed (owner = OWNER_SAFE) but does not list the escrow; the script asserts both at the end. **To enable later (owner Safe, two txs, in order):** `UMAArbitratorAdapter.setArbitrable(<escrow>, true)`, then `JobEscrow.setArbitrator(<uma>)`. Note: with disputes off, a client's only protection against a wrong verdict is the evaluator's choice; instant-release jobs (≤ 1 USDC with provider bond) have no recourse either.

## Post-deploy Safe transactions
- **No acceptOwnership step is needed**: every owner is set to OWNER_SAFE in the constructor (no transfer, `pendingOwner` = 0). If ownership is ever transferred later, the new Safe must call `acceptOwnership()` (Ownable2Step) on JobEscrow, EvaluatorRegistry and the factory. The UMA adapter owner is immutable.
- None required at launch (disputes off). Enabling disputes later is the two-tx sequence above (`setArbitrable` was 45,711 gas on the fork).
- Real UMA OOv3 minimum bond for Base USDC is **500 USDC** (read on the fork). Whoever proposes a ruling must post it; budget accordingly before enabling challenges for real.

## Pause procedure
PAUSER_SAFE (or OWNER_SAFE) executes `JobEscrow.pause()`. Effect: no new jobs or funding (x402 route settles revert so payers are not charged). Still works while paused: cancel, claimRefund, submit, verdict, challenge, rule, finalize. Verify `paused()` = true. Resume with `unpause()` (pauser or owner).

## Rollback / emergency
Contracts are not upgradeable. Emergency: (1) pause; (2) optionally owner lowers caps (`setMaxPerJob`, `setMaxTotalLocked`, lower-only) to stop new funding permanently; (3) let open jobs exit: clients `cancel` unaccepted jobs, anyone `claimRefund` after deadline, `finalize` after the challenge window; (4) point the server/x402 offers back to Base Sepolia; (5) redeploy a fixed version and move offers to it. Keeper or vault issues: factory owner resolutions are timelocked (48h); route sweeps go to the RecoveryVault, never to the treasury.

## Cost (fork rehearsal, Nov 23, 2026, 8:26 AM ET)
| Tx | Gas |
|---|---|
| UMAArbitratorAdapter | 1,281,351 |
| EvaluatorRegistry | 1,658,157 |
| JobEscrow | 4,945,478 |
| EscrowDepositRouteFactory (+ RecoveryVault) | 4,487,526 |
| **Total deploy** | **12,372,512** |
| Safe `setArbitrable` | 45,711 |

At Base gas price 0.006 gwei (`cast gas-price`, mainnet.base.org) the L2 cost is 0.0000742 ETH; L1 data fee (GasPriceOracle `getL1Fee` on the four init codes) 0.00000065 ETH; **total ≈ 0.000075 ETH ≈ $0.13** at ETH $1,721.87 (CoinGecko). 10× gas: ≈ $1.29. Fork job flow gas: stake 96,916; createAndFund 351,657 (first) / 334,545; cancel-refund 74,258; pause 29,819; unpause 29,774.

## Fork re-run with launch defaults (Nov 23, 8:45 AM ET)
Deploy 12,372,248 gas (≈ 0.000075 ETH ≈ $0.13 at 0.006 gwei). escrow.arbitrator = 0, uma.isArbitrable(escrow) = false, feeBps 0 / evaluatorFeeBps 0, minStake 10 USDC. Evaluator staked 10 USDC (active); 10 USDC job funded (351,645 gas), submitted (68,151), verdict Complete (65,649); client `challenge()` reverted `NoArbitrator`; finalize after 48 h (82,961): provider +10.000000 USDC (100%), fee Safe +0, totalLocked 0, escrow balance 0; second job funded and cancelled: client refunded 5 USDC (74,258).

## Service start on mainnet (after the contract deploy)
1. Copy `deploy/mainnet.env.example`, fill `AGENTCOIN_EXCHANGE_FEE_RECIPIENT` with the fee Safe, keys from the secret store, `deployments/8453.json` from the deploy.
2. Start; it must fail fast if the fee recipient is missing or equals the operator. Check `GET /` reports `chainId 8453`, `testnet: false`, `realValue: true`, and explorer links point to basescan.org.
3. Instant release stays ON at mainnet (Carter, Nov 23, 8:56 AM ET): defaults unchanged — `instantThreshold` 1e6 (≤ 1 USDC) and `instantBondCoverBps` 10000 (the provider's bond must cover 100% of the price). Why: the amount is capped at 1 USDC and the provider is bonded, so a wrong instant release is covered by the provider's stake; with disputes off these jobs have no other recourse.
4. Copy check on base: `/llms.txt`, `/openapi.json`, MCP `initialize`/`tools/list`, the notary description and `x-agentcoin-real-value: true` must say "Base"/"USDC" (no "Sepolia", "test USDC", faucets). `/v1/faucets` returns `[]`. `/.well-known/x402` is generated from the live 402 (`eip155:8453`, Base USDC). Re-check with `AGENTCOIN_NETWORK=base node scripts/public-output-snapshot.mjs <dir>` against the deployed addresses.
5. TODO (Dexter): v2 uses `eip155:8453` (Dexter docs). The v1 EIP-3009 fallback now sends network `"base"` (x402 v1 naming); confirm it is listed in `https://x402.dexter.cash/supported` before enabling Dexter on mainnet (not called from this session).
