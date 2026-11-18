#!/usr/bin/env bash
# bbv-job2 full rehearsal on a LOCAL anvil fork of Base Sepolia. Never broadcasts to a public network.
# Impersonates real accounts on the fork only. Never reads or prints keys.
set -euo pipefail
export PATH="${HOME}/.foundry/bin:${PATH}"
D="$(cd "$(dirname "$0")" && pwd)"
LIVE_RPC=${LIVE_RPC:-https://sepolia.base.org}
PORT=${PORT:-8547}
F=http://127.0.0.1:$PORT
LOG="$D/fork-rehearsal-anvil.log"
OUT="$D/fork-rehearsal.json"
ESCROW=0xd6E00d3419C16a3bEE1B8CC030A7062bf2014b2c
REG=0x30576DE005df028D1947C56dEcc85a2a5612036a
USDC=0x036CbD53842c5426634e7929541eC2318f3dCF7e
CLIENT=0x78e2C0164A80F3e337AE17e3bA4b8EA2C0Fa488e
PROVIDER=0x745528C4E0CBdA5759175A660da06d0aaA72db7F
EVAL=0xB87b0d6AD3B17A8a1795d6640317c7997140d140
OTHER=0x0a7BFbed71B157Eb3Ce3140CA197f41B43D4877C   # relayer: a non-evaluator caller
DELIV=0x$(sha256sum "$D/deliverable.json" | cut -c1-64)
REASON=0x$(printf 'bbv-job2 fork rehearsal reasonHash placeholder' | sha256sum | cut -c1-64)
u() { awk '{print $1}'; }
results=()
rec() { results+=("$1"); echo "$1"; }

ss -ltn | grep -q ":$PORT " && { echo "port $PORT busy"; exit 1; }
anvil --fork-url "$LIVE_RPC" --chain-id 84532 --port "$PORT" --silent >"$LOG" 2>&1 &
AP=$!; trap 'kill $AP 2>/dev/null || true' EXIT
for i in $(seq 1 60); do cast chain-id -r $F >/dev/null 2>&1 && break; sleep 1; done
[ "$(cast chain-id -r $F)" = 84532 ] || { echo "fork not up"; exit 1; }
FORK_BLOCK=$(cast block-number -r $F)
for a in $CLIENT $PROVIDER $EVAL $OTHER; do cast rpc anvil_impersonateAccount $a -r $F >/dev/null; done

fee() { local b; b=$(cast block latest -f baseFeePerGas -r $F | u); echo "--gas-price $((b*2+1000000)) --priority-gas-price 1000000"; }
send() { local from=$1; shift; cast send --unlocked --from "$from" $(fee) -r $F --json "$@"; }
# expect a revert with a given custom error (static call from a given sender)
expect_revert() {
  local name=$1 from=$2; shift 2
  local sel; sel=$(cast sig "$name")
  local out; out=$(cast call --from "$from" -r $F "$@" 2>&1 || true)
  if grep -qi "${sel#0x}" <<<"$out"; then rec "PASS revert $name ($sel)"; else rec "FAIL expected $name ($sel) got: $(tr '\n' ' ' <<<"$out" | cut -c1-200)"; fi
}

echo "== fork block $FORK_BLOCK; state before executeSlasher =="
ETA=$(cast call $REG "pendingSlasher(address)(bool,uint64)" $ESCROW -r $F | sed -n 2p | u)
rec "isSlasher(v06) before = $(cast call $REG 'isSlasher(address)(bool)' $ESCROW -r $F); pending eta=$ETA ($(TZ=America/New_York date -d @$ETA))"
SPEC=0x$(sha256sum "$D/criteria.json" | cut -c1-64)
DOC=0x$(sha256sum "$D/schedule.json" | cut -c1-64)
TABLE=0x27101d4c138809c40000
NOW=$(cast block latest -f timestamp -r $F | u)
SIG_CFS="createAndFundScheduled(address,address,uint256,uint64,bytes32,(bytes32,uint8,uint256))"
expect_revert "NotSlasher()" $CLIENT $ESCROW "$SIG_CFS" $PROVIDER $EVAL 500000 $((NOW+604800)) $SPEC "($DOC,4,$TABLE)"
expect_revert "TimelockNotElapsed(uint64)" $CLIENT $REG "executeSlasher(address)" $ESCROW
REHEARSAL=1 RPC_URL=$F node "$D/live-fund.mjs" >/tmp/bbv2-prefund.out 2>&1 && rec "FAIL live-fund ran before executeSlasher" || rec "PASS live-fund.mjs refuses before executeSlasher: $(grep REFUSING /tmp/bbv2-prefund.out | cut -c1-90)"

echo "== warp to 4:25:00 PM ET (routine time) and executeSlasher =="
T425=$((ETA + 616))
cast rpc evm_setNextBlockTimestamp $T425 -r $F >/dev/null
EX=$(send $CLIENT $REG "executeSlasher(address)" $ESCROW)
rec "executeSlasher status=$(jq -r .status <<<"$EX") gasUsed=$(cast to-dec $(jq -r .gasUsed <<<"$EX"))"
rec "isSlasher(v06) after = $(cast call $REG 'isSlasher(address)(bool)' $ESCROW -r $F); pending after = $(cast call $REG 'pendingSlasher(address)(bool,uint64)' $ESCROW -r $F | tr '\n' ' ')"

echo "== fund via the exact live script in REHEARSAL mode =="
REHEARSAL=1 RPC_URL=$F node "$D/live-fund.mjs" | tee /tmp/bbv2-fund.out
JOB=$(jq -r .jobId "$D/fork-fund.json")
rec "funded jobId=$JOB checks=$(jq -c .checks "$D/fork-fund.json")"
rec "getSchedule($JOB) = $(cast call $ESCROW 'getSchedule(uint256)((bytes32,uint8,uint256))' $JOB -r $F)"
rec "expected        = ($DOC, 4, $(cast to-dec $TABLE))"
rec "getJob specHash = $(jq -r .specHash "$D/fork-fund.json") ; criteria sha256 = $SPEC"
for m in 0 7 15; do rec "scheduledPayout(mask=$m) = $(cast call $ESCROW 'scheduledPayout(uint256,uint16)(uint8,uint16)' $JOB $m -r $F | tr '\n' ' ')"; done
expect_revert "WrongState(uint8)" $EVAL $ESCROW "verdictScheduled(uint256,uint16,uint8,uint8,bytes32)" $JOB 7 4 3 $REASON
SNAP=$(cast rpc evm_snapshot -r $F | tr -d '"')

bal() { cast call $USDC "balanceOf(address)(uint256)" $1 -r $F | u; }
pop() { local m=$1 c=0; while [ $m -gt 0 ]; do c=$((c + (m & 1))); m=$((m >> 1)); done; echo $c; }
for MASK in 15 7 0; do
  cast rpc evm_revert $SNAP -r $F >/dev/null; SNAP=$(cast rpc evm_snapshot -r $F | tr -d '"')
  P0=$(bal $PROVIDER); C0=$(bal $CLIENT); E0=$(bal $ESCROW); X0=$(cast call $REG "evaluatorInfo(address)((uint256,uint256,uint32,uint64,uint256))" $EVAL -r $F | tr -d '\n')
  S=$(send $PROVIDER $ESCROW "submit(uint256,bytes32)" $JOB $DELIV); rec "[mask $MASK] submit status=$(jq -r .status <<<"$S") gas=$(cast to-dec $(jq -r .gasUsed <<<"$S"))"
  if [ $MASK = 7 ]; then
    V="verdictScheduled(uint256,uint16,uint8,uint8,bytes32)"
    expect_revert "InvalidPassMask()" $EVAL $ESCROW "$V" $JOB 16 4 1 $REASON
    expect_revert "InvalidPassMask()" $EVAL $ESCROW "$V" $JOB 23 4 4 $REASON
    expect_revert "RequiredPassMismatch()" $EVAL $ESCROW "$V" $JOB 7 4 4 $REASON
    expect_revert "RequiredPassMismatch()" $EVAL $ESCROW "$V" $JOB 7 4 2 $REASON
    expect_revert "RequiredTotalMismatch()" $EVAL $ESCROW "$V" $JOB 7 5 3 $REASON
    expect_revert "RequiredTotalMismatch()" $EVAL $ESCROW "$V" $JOB 7 3 3 $REASON
    expect_revert "ZeroHash()" $EVAL $ESCROW "$V" $JOB 7 4 3 0x0000000000000000000000000000000000000000000000000000000000000000
    expect_revert "Unauthorized()" $OTHER $ESCROW "$V" $JOB 7 4 3 $REASON
    expect_revert "ScheduledJob(uint256)" $EVAL $ESCROW "verdict(uint256,uint8,uint16,bytes32)" $JOB 3 7500 $REASON
    expect_revert "ScheduledJob(uint256)" $EVAL $ESCROW "complete(uint256,bytes32)" $JOB $REASON
    expect_revert "ScheduledJob(uint256)" $EVAL $ESCROW "reject(uint256,bytes32)" $JOB $REASON
    # one invalid verdict as a REAL tx on the fork (forced gas) to show it reverts on-chain too
    BAD=$(cast send --unlocked --from $EVAL $(fee) --gas-limit 120000 -r $F --json $ESCROW "$V" $JOB 16 4 1 $REASON 2>&1 || true)
    rec "[mask 7] real tx verdictScheduled(mask=16) status=$(jq -r .status <<<"$BAD" 2>/dev/null || echo error)"
  fi
  RP=$(pop $MASK)
  VS=$(send $EVAL $ESCROW "verdictScheduled(uint256,uint16,uint8,uint8,bytes32)" $JOB $MASK 4 $RP $REASON)
  rec "[mask $MASK] verdictScheduled($JOB,$MASK,4,$RP) status=$(jq -r .status <<<"$VS") gas=$(cast to-dec $(jq -r .gasUsed <<<"$VS"))"
  JOBT=$(cast call $ESCROW "getJob(uint256)((address,address,address,uint32,uint8,uint8,bool,bool,uint16,uint64,uint64,uint64,uint64,uint256,uint256,uint256,bytes32,bytes32,bytes32))" $JOB -r $F 2>/dev/null | tr -d '\n' || echo "?")
  rec "[mask $MASK] getJob = $JOBT"
  expect_revert "ChallengeWindowOpen()" $OTHER $ESCROW "finalize(uint256)" $JOB
  NOW=$(cast block latest -f timestamp -r $F | u); cast rpc evm_setNextBlockTimestamp $((NOW+601)) -r $F >/dev/null
  FN=$(send $OTHER $ESCROW "finalize(uint256)" $JOB); rec "[mask $MASK] finalize status=$(jq -r .status <<<"$FN") gas=$(cast to-dec $(jq -r .gasUsed <<<"$FN"))"
  P1=$(bal $PROVIDER); C1=$(bal $CLIENT); E1=$(bal $ESCROW); X1=$(cast call $REG "evaluatorInfo(address)((uint256,uint256,uint32,uint64,uint256))" $EVAL -r $F | tr -d '\n')
  EXP_P=$((500000 * (RP * 2500) / 10000)); EXP_C=$((500000 - EXP_P))
  OK=FAIL; [ $((P1-P0)) = $EXP_P ] && [ $((C1-C0)) = $EXP_C ] && [ $((E0-E1)) = 500000 ] && OK=PASS
  rec "[mask $MASK] $OK payout: provider +$((P1-P0)) (exp $EXP_P), client +$((C1-C0)) (exp $EXP_C), escrow -$((E0-E1)); state=$(cast call $ESCROW "getJob(uint256)((address,address,address,uint32,uint8,uint8,bool,bool,uint16,uint64,uint64,uint64,uint64,uint256,uint256,uint256,bytes32,bytes32,bytes32))" $JOB -r $F | tr -d '()' | cut -d, -f5 | tr -d ' ') (8=Settled)"
  rec "[mask $MASK] evaluator registry (stake,exposure,openJobs,unbonding,slashed) before=$X0 after=$X1"
done
printf '%s\n' "${results[@]}" | jq -R . | jq -s --arg fb "$FORK_BLOCK" '{forkBlock:$fb, results:.}' > "$OUT"
echo "wrote $OUT"
grep -c '^FAIL\|"FAIL' "$OUT" >/dev/null && { echo "SOME CHECKS FAILED"; jq -r '.results[]|select(test("FAIL"))' "$OUT"; } || true
