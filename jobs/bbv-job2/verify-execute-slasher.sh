#!/usr/bin/env bash
# READ-ONLY check (no keys, no txs) that registry.executeSlasher(v0.6) ran on Base Sepolia.
# Run any time after Wed Nov 18 2026 4:25 PM ET. Exit 0 = ready to fund; non-zero = do not fund.
set -euo pipefail
export PATH="${HOME}/.foundry/bin:${PATH}"
R=${LIVE_RPC:-https://sepolia.base.org}
REG=0x30576DE005df028D1947C56dEcc85a2a5612036a
ESCROW=0xd6E00d3419C16a3bEE1B8CC030A7062bf2014b2c
EVAL=0xB87b0d6AD3B17A8a1795d6640317c7997140d140
u() { awk '{print $1}'; }
[ "$(cast chain-id -r $R)" = 84532 ] || { echo "wrong chain"; exit 1; }
NOW=$(cast block latest -f timestamp -r $R | u); HEAD=$(cast block-number -r $R)
echo "head $HEAD at $(TZ=America/New_York date -d @$NOW '+%a %b %-d %-I:%M:%S %p ET')"
SL=$(cast call $REG "isSlasher(address)(bool)" $ESCROW -r $R)
PEND=$(cast call $REG "pendingSlasher(address)(bool,uint64)" $ESCROW -r $R | tr '\n' ' ')
echo "isSlasher(v0.6)=$SL pendingSlasher=$PEND"
# Find the SlasherSet(v0.6) log. Public RPC limits eth_getLogs to 200 blocks, so binary-search the first
# block at/after the timelock eta, then scan forward in 200-block chunks (MAX_CHUNKS, default 150).
ETA=1795036484
TOPIC0=$(cast keccak "SlasherSet(address,bool)")
T1=0x000000000000000000000000$(echo ${ESCROW#0x} | tr 'A-F' 'a-f')
if [ "$SL" = true ]; then
  LO=59709079; HI=$HEAD
  while [ $((HI - LO)) -gt 1 ]; do MID=$(((LO + HI) / 2)); [ "$(cast block $MID -f timestamp -r $R | u)" -lt $ETA ] && LO=$MID || HI=$MID; done
  B=$HI; FOUND=""; i=0
  while [ $B -le $HEAD ] && [ $i -lt ${MAX_CHUNKS:-150} ]; do
    E=$((B + 199)); [ $E -gt $HEAD ] && E=$HEAD
    L=$(cast logs --from-block $B --to-block $E --address $REG "$TOPIC0" "$T1" -r $R --json 2>/dev/null || true)
    if jq -e 'type=="array" and length>0' <<<"$L" >/dev/null 2>&1; then FOUND=$L; break; fi
    B=$((E + 1)); i=$((i + 1))
  done
  if [ -n "$FOUND" ]; then
    TX=$(jq -r '.[0].transactionHash' <<<"$FOUND"); BN=$(cast to-dec $(jq -r '.[0].blockNumber' <<<"$FOUND"))
    BT=$(cast block $BN -f timestamp -r $R | u)
    echo "SlasherSet(v0.6, allowed=$(cast to-dec $(jq -r '.[0].data' <<<"$FOUND"))) tx $TX block $BN at $(TZ=America/New_York date -d @$BT '+%a %b %-d %-I:%M:%S %p ET')"
    echo "  receipt status: $(cast receipt $TX status -r $R)  from: $(cast tx $TX from -r $R)"
    echo "  https://sepolia.basescan.org/tx/$TX"
  else
    echo "isSlasher is true but the SlasherSet log was not found in the scanned range (raise MAX_CHUNKS); state check still counts"
  fi
fi
echo "evaluator active=$(cast call $REG 'isActive(address)(bool)' $EVAL -r $R) stake=$(cast call $REG 'stakeOf(address)(uint256)' $EVAL -r $R | u) availableExposure=$(cast call $REG 'availableExposure(address)(uint256)' $EVAL -r $R | u)"
echo "v0.6 jobCount=$(cast call $ESCROW 'jobCount()(uint256)' -r $R | u) (job 2 will get id jobCount+1)"
[ "$SL" = true ] && [ "$(echo $PEND | u)" = false ] && { echo "READY: executeSlasher ran"; exit 0; }
echo "NOT READY: do not fund"; exit 2
