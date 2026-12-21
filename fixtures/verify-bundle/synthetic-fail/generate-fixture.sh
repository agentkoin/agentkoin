#!/usr/bin/env bash
# Regenerates the SYNTHETIC verify-bundle FAIL fixture on a fresh EPHEMERAL local anvil (chainId 31337).
# Local only: refuses port 8545 (shared anvil), never forks or contacts any public network, prints no private keys.
# Transactions are signed by anvil's unlocked default dev accounts (well-known test accounts, local chain only).
set -euo pipefail
export PATH="${HOME}/.foundry/bin:${PATH}"
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
PORT="${ANVIL_PORT:-8561}"
[ "$PORT" = "8545" ] && { echo "refusing port 8545 (shared anvil)"; exit 2; }
RPC=http://127.0.0.1:$PORT
if cast chain-id --rpc-url $RPC >/dev/null 2>&1; then echo "port $PORT is already in use; refusing"; exit 2; fi
A="$HERE/artifacts"; OUT="$HERE/chain"; mkdir -p "$OUT"
anvil --port "$PORT" --chain-id 31337 --silent > /tmp/vb-fixture-anvil-$PORT.log 2>&1 &
ANVIL_PID=$!
trap 'kill $ANVIL_PID 2>/dev/null || true' EXIT
for i in $(seq 1 60); do cast chain-id --rpc-url $RPC >/dev/null 2>&1 && break; sleep 0.5; done
[ "$(cast chain-id --rpc-url $RPC)" = "31337" ] || { echo "not chain 31337"; exit 1; }

DEPLOYER=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266   # anvil dev account #0 (deploys, mints mock USDC, treasury)
BUYER=0x70997970C51812dc3A010C7d01b50e0d17dc79C8      # anvil dev account #1 (job client)
PROVIDER=0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC   # anvil dev account #2
EVALUATOR=0x90F79bf6EB2c4f870365E785982E1f101E93b906  # anvil dev account #3
AMOUNT=5000000                                        # 5.00 mock USDC (6 decimals)
u() { awk '{print $1}'; }
send() { local from=$1; shift; cast send "$@" --from "$from" --unlocked --rpc-url $RPC --json | jq -r .transactionHash; }
bal() { cast call $USDC 'balanceOf(address)(uint256)' "$1" --rpc-url $RPC | u; }

cd "$ROOT"
forge script script/DeployLocal.s.sol --rpc-url $RPC --broadcast --unlocked --sender $DEPLOYER >/tmp/vb-fixture-deploy-$PORT.log 2>&1
USDC=$(jq -r .usdc deployments/local.json); REG=$(jq -r .registry deployments/local.json); ESCROW=$(jq -r .escrow deployments/local.json)

SPEC=0x$(sha256sum "$A/criteria.json" | cut -d' ' -f1)
DH=0x$(sha256sum "$A/deliverable.json" | cut -d' ' -f1)
RH=0x$(sha256sum "$A/verdict-reason.json" | cut -d' ' -f1)

# setup: mock USDC to the synthetic buyer and evaluator; evaluator stakes so it is active
MINT_B=$(send $DEPLOYER $USDC 'mint(address,uint256)' $BUYER 10000000)
MINT_E=$(send $DEPLOYER $USDC 'mint(address,uint256)' $EVALUATOR 100000000)
send $EVALUATOR $USDC 'approve(address,uint256)' $REG 100000000 >/dev/null
STAKE=$(send $EVALUATOR $REG 'stake(uint256)' 100000000)
echo "evaluator active: $(cast call $REG 'isActive(address)(bool)' $EVALUATOR --rpc-url $RPC)"

B_BUYER_BEFORE=$(bal $BUYER); B_PROV_BEFORE=$(bal $PROVIDER); B_ESC_BEFORE=$(bal $ESCROW); B_EVAL_BEFORE=$(bal $EVALUATOR)

# 1) criteria committed BEFORE payment: createJob records specHash while the job is still Open (unfunded)
DL=$(( $(cast block latest --rpc-url $RPC --field timestamp | u) + 604800 ))
CREATE=$(send $BUYER $ESCROW 'createJob(address,address,uint256,uint64,bytes32)' $PROVIDER $EVALUATOR $AMOUNT $DL $SPEC)
JID=$(cast call $ESCROW 'jobCount()(uint256)' --rpc-url $RPC | u)
cast rpc evm_mine --rpc-url $RPC >/dev/null   # separate block, so the commitment is strictly earlier than the payment
# 2) confirmed payment: buyer funds the escrow
APPROVE=$(send $BUYER $USDC 'approve(address,uint256)' $ESCROW $AMOUNT)
FUND=$(send $BUYER $ESCROW 'fund(uint256)' $JID)
B_BUYER_FUNDED=$(bal $BUYER); B_ESC_FUNDED=$(bal $ESCROW)
# 3) provider accepts and submits the deliverable hash
ACCEPT=$(send $PROVIDER $ESCROW 'accept(uint256)' $JID)
SUBMIT=$(send $PROVIDER $ESCROW 'submit(uint256,bytes32)' $JID $DH)
# 4) evaluator verdict FAIL = Reject, payoutBps 0, reasonHash = sha256(verdict-reason.json)
VERDICT=$(send $EVALUATOR $ESCROW 'verdict(uint256,uint8,uint16,bytes32)' $JID 2 0 $RH)
cast rpc evm_increaseTime 172801 --rpc-url $RPC >/dev/null; cast rpc evm_mine --rpc-url $RPC >/dev/null   # challengeWindow (48h) passes, no challenge
# 5) finalize: Reject -> full refund to the buyer
FINALIZE=$(send $BUYER $ESCROW 'finalize(uint256)' $JID)

for n in mintBuyer:$MINT_B mintEvaluator:$MINT_E stakeEvaluator:$STAKE createJob:$CREATE approve:$APPROVE fund:$FUND accept:$ACCEPT submit:$SUBMIT verdict:$VERDICT finalize:$FINALIZE; do
  k=${n%%:*}; h=${n#*:}
  cast receipt $h --rpc-url $RPC --json | jq '{transactionHash, blockNumber, blockHash, status, from, to, gasUsed, logs: [.logs[] | {address, topics, data, logIndex}]}' > "$OUT/receipt-$k.json"
done
for h in $CREATE $FUND $SUBMIT $VERDICT $FINALIZE; do bn=$(cast receipt $h --rpc-url $RPC --json | jq -r .blockNumber); cast block $bn --rpc-url $RPC --json | jq '.data | {number, timestamp, hash}' > "$OUT/block-$(cast to-dec $bn).json"; done

CFG=$(cast call $ESCROW 'currentConfigVersion()(uint32)' --rpc-url $RPC | u)
jq -n --arg chainId "$(cast chain-id --rpc-url $RPC)" --arg usdc $USDC --arg reg $REG --arg escrow $ESCROW \
  --arg deployer $DEPLOYER --arg buyer $BUYER --arg provider $PROVIDER --arg evaluator $EVALUATOR --arg jobId $JID \
  --arg amount $AMOUNT --arg spec $SPEC --arg dh $DH --arg rh $RH \
  --arg bb $B_BUYER_BEFORE --arg pb $B_PROV_BEFORE --arg eb $B_ESC_BEFORE --arg vb $B_EVAL_BEFORE \
  --arg bf $B_BUYER_FUNDED --arg ef $B_ESC_FUNDED \
  --arg ba "$(bal $BUYER)" --arg pa "$(bal $PROVIDER)" --arg ea "$(bal $ESCROW)" --arg va "$(bal $EVALUATOR)" \
  --arg cfg "$CFG" --argjson job "$(cast call $ESCROW 'getJob(uint256)' $JID --rpc-url $RPC | python3 -c 'import sys,json; print(json.dumps(sys.stdin.read()))')" \
  '{chainId: $chainId, contracts: {mockUsdc: $usdc, evaluatorRegistry: $reg, jobEscrow: $escrow}, parties: {deployer: $deployer, buyer: $buyer, provider: $provider, evaluator: $evaluator}, jobId: $jobId, amount: $amount, hashes: {specHash: $spec, deliverableHash: $dh, reasonHash: $rh}, configVersion: $cfg, balances: {before: {buyer: $bb, provider: $pb, escrow: $eb, evaluator: $vb}, afterFunding: {buyer: $bf, escrow: $ef}, afterFinalize: {buyer: $ba, provider: $pa, escrow: $ea, evaluator: $va}}, getJobRaw: $job}' > "$OUT/run-summary.json"
cast call $ESCROW 'config(uint32)((uint256,uint256,uint64,uint64,uint64,uint16,uint16,uint16,uint16,uint16,uint16,uint16,uint16))' $CFG --rpc-url $RPC > "$OUT/config.txt"
echo "done jobId=$JID"; cat "$OUT/run-summary.json"
