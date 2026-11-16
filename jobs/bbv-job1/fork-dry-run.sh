#!/usr/bin/env bash
# Fork-only dry-run of USDC approve + JobEscrow.createAndFund for bbv-job1.
# Never broadcasts to a public network. Never prints keys.
set -euo pipefail
export PATH="${HOME}/.foundry/bin:${PATH}"

ESCROW=0x4EaF6d09F8C22980Bb16E719779ACe73A7b1CB3D
USDC=0x036CbD53842c5426634e7929541eC2318f3dCF7e
REGISTRY=0x30576DE005df028D1947C56dEcc85a2a5612036a
DEPLOYER=0x78e2C0164A80F3e337AE17e3bA4b8EA2C0Fa488e
PROVIDER=0x745528C4E0CBdA5759175A660da06d0aaA72db7F
EVAL=0xB87b0d6AD3B17A8a1795d6640317c7997140d140
AMOUNT=1000000
SPECHASH=$(python3 -c "import json; print(json.load(open('$(dirname "$0")/hashes.json'))['specHashProposed'])")
LIVE_RPC=${LIVE_RPC:-https://sepolia.base.org}
FORK_RPC=http://127.0.0.1:8546
OUT="$(dirname "$0")/fork-dry-run.json"
LOG="$(dirname "$0")/fork-anvil.log"
DEADLINE_SECS=${DEADLINE_SECS:-604800} # 7 days

need() { command -v "$1" >/dev/null || { echo "missing $1"; exit 1; }; }
u256() { awk '{print $1}' ; }  # drop cast's pretty "[1.537e6]" suffix
need cast; need anvil; need python3; need jq

echo "== live reads on ${LIVE_RPC} (no broadcast) =="
CHAIN=$(cast chain-id --rpc-url "$LIVE_RPC")
if [ "$CHAIN" != "84532" ]; then echo "refusing chainId $CHAIN"; exit 1; fi
BLOCK=$(cast block-number --rpc-url "$LIVE_RPC")
TS=$(cast block latest --rpc-url "$LIVE_RPC" --field timestamp | u256)
BASEFEE=$(cast block latest --rpc-url "$LIVE_RPC" --field baseFeePerGas | u256)
GASPRICE=$(cast gas-price --rpc-url "$LIVE_RPC" | u256)
ETH=$(cast balance "$DEPLOYER" --rpc-url "$LIVE_RPC" | u256)
USDC_BAL=$(cast call "$USDC" "balanceOf(address)(uint256)" "$DEPLOYER" --rpc-url "$LIVE_RPC" | u256)
ALLOW=$(cast call "$USDC" "allowance(address,address)(uint256)" "$DEPLOYER" "$ESCROW" --rpc-url "$LIVE_RPC" | u256)
JOBCOUNT=$(cast call "$ESCROW" "jobCount()(uint256)" --rpc-url "$LIVE_RPC" | u256)
ACTIVE=$(cast call "$REGISTRY" "isActive(address)(bool)" "$EVAL" --rpc-url "$LIVE_RPC")
# minStake / exposure optional
echo "chain=$CHAIN block=$BLOCK ts=$TS baseFee=$BASEFEE gasPrice=$GASPRICE"
echo "deployerETH=$ETH deployerUSDC=$USDC_BAL allowance=$ALLOW jobCount=$JOBCOUNT evaluatorActive=$ACTIVE"

# start fork with the same state; no extra ETH
if ss -ltn 2>/dev/null | grep -q ':8546 '; then
  echo "port 8546 already in use"; exit 1
fi
anvil --fork-url "$LIVE_RPC" --chain-id 84532 --port 8546 --silent >"$LOG" 2>&1 &
ANVIL_PID=$!
cleanup() { kill "$ANVIL_PID" 2>/dev/null || true; wait "$ANVIL_PID" 2>/dev/null || true; }
trap cleanup EXIT
for i in $(seq 1 60); do
  if cast chain-id --rpc-url "$FORK_RPC" >/dev/null 2>&1; then break; fi
  sleep 1
  if [ "$i" = 60 ]; then echo "anvil did not start"; tail -n 40 "$LOG"; exit 1; fi
done
FORK_CHAIN=$(cast chain-id --rpc-url "$FORK_RPC")
if [ "$FORK_CHAIN" != "84532" ]; then echo "fork chain $FORK_CHAIN"; exit 1; fi

cast rpc anvil_impersonateAccount "$DEPLOYER" --rpc-url "$FORK_RPC" >/dev/null
cast rpc anvil_impersonateAccount "$PROVIDER" --rpc-url "$FORK_RPC" >/dev/null

DEADLINE=$((TS + DEADLINE_SECS))
# if fork timestamp already moved, use fork ts
FORK_TS=$(cast block latest --rpc-url "$FORK_RPC" --field timestamp | u256)
if [ "$FORK_TS" -ge "$DEADLINE" ]; then DEADLINE=$((FORK_TS + DEADLINE_SECS)); fi

echo "== encoding calldata =="
APPROVE_DATA=$(cast calldata "approve(address,uint256)" "$ESCROW" "$AMOUNT")
CREATE_DATA=$(cast calldata "createAndFund(address,address,uint256,uint64,bytes32)" "$PROVIDER" "$EVAL" "$AMOUNT" "$DEADLINE" "$SPECHASH")
CREATEJOB_DATA=$(cast calldata "createJob(address,address,uint256,uint64,bytes32)" "$PROVIDER" "$EVAL" "$AMOUNT" "$DEADLINE" "$SPECHASH")
FUND_DATA=$(cast calldata "fund(uint256)" $((JOBCOUNT + 1)))
echo "approve=$APPROVE_DATA"
echo "createAndFund=$CREATE_DATA"
echo "deadline=$DEADLINE specHash=$SPECHASH nextJobIdProbably=$((JOBCOUNT + 1))"

echo "== gas estimates on fork =="
GAS_APPROVE=$(cast estimate --from "$DEPLOYER" --rpc-url "$FORK_RPC" "$USDC" "approve(address,uint256)" "$ESCROW" "$AMOUNT")
echo "gas approve=$GAS_APPROVE"

echo "== broadcasting on fork only =="
APPROVE_TX=$(cast send --async --unlocked --from "$DEPLOYER" --rpc-url "$FORK_RPC" --gas-limit "$GAS_APPROVE" "$USDC" "approve(address,uint256)" "$ESCROW" "$AMOUNT")
APPROVE_R=$(cast receipt "$APPROVE_TX" --rpc-url "$FORK_RPC" --json)
APPROVE_STATUS=$(echo "$APPROVE_R" | jq -r '.status')
APPROVE_GAS=$(echo "$APPROVE_R" | jq -r '.gasUsed')
echo "approve tx=$APPROVE_TX status=$APPROVE_STATUS gasUsed=$APPROVE_GAS"
if [ "$APPROVE_STATUS" != "0x1" ] && [ "$APPROVE_STATUS" != "1" ]; then echo "approve failed"; echo "$APPROVE_R" | jq '{status,gasUsed,logs}'; exit 1; fi

GAS_CAF=$(cast estimate --from "$DEPLOYER" --rpc-url "$FORK_RPC" "$ESCROW" "createAndFund(address,address,uint256,uint64,bytes32)" "$PROVIDER" "$EVAL" "$AMOUNT" "$DEADLINE" "$SPECHASH")
echo "gas createAndFund=$GAS_CAF"
CAF_TX=$(cast send --async --unlocked --from "$DEPLOYER" --rpc-url "$FORK_RPC" --gas-limit "$GAS_CAF" "$ESCROW" "createAndFund(address,address,uint256,uint64,bytes32)" "$PROVIDER" "$EVAL" "$AMOUNT" "$DEADLINE" "$SPECHASH")
CAF_R=$(cast receipt "$CAF_TX" --rpc-url "$FORK_RPC" --json)
CAF_STATUS=$(echo "$CAF_R" | jq -r '.status')
CAF_GAS=$(echo "$CAF_R" | jq -r '.gasUsed')
echo "createAndFund tx=$CAF_TX status=$CAF_STATUS gasUsed=$CAF_GAS"
if [ "$CAF_STATUS" != "0x1" ] && [ "$CAF_STATUS" != "1" ]; then
  echo "createAndFund failed"
  # try to get revert
  cast send --unlocked --from "$DEPLOYER" --rpc-url "$FORK_RPC" "$ESCROW" "createAndFund(address,address,uint256,uint64,bytes32)" "$PROVIDER" "$EVAL" "$AMOUNT" "$DEADLINE" "$SPECHASH" 2>&1 | tail -n 20 || true
  exit 1
fi

NEWCOUNT=$(cast call "$ESCROW" "jobCount()(uint256)" --rpc-url "$FORK_RPC" | u256)
JOBID=$NEWCOUNT
JOB=$(cast call "$ESCROW" "getJob(uint256)((address,address,address,uint32,uint8,uint8,bool,bool,uint16,uint64,uint64,uint64,uint64,uint256,uint256,uint256,bytes32,bytes32,bytes32))" "$JOBID" --rpc-url "$FORK_RPC")
ETH_AFTER=$(cast balance "$DEPLOYER" --rpc-url "$FORK_RPC" | u256)
USDC_AFTER=$(cast call "$USDC" "balanceOf(address)(uint256)" "$DEPLOYER" --rpc-url "$FORK_RPC" | u256)
ESCROW_USDC=$(cast call "$USDC" "balanceOf(address)(uint256)" "$ESCROW" --rpc-url "$FORK_RPC" | u256)

# gas sufficiency vs LIVE balances (use live gas price * 1.25 buffer, plus 21000 headroom already in gasUsed)
python3 - "$ETH" "$GASPRICE" "$BASEFEE" "$APPROVE_GAS" "$CAF_GAS" "$USDC_BAL" "$AMOUNT" "$JOBID" "$DEADLINE" "$SPECHASH" "$APPROVE_DATA" "$CREATE_DATA" "$APPROVE_TX" "$CAF_TX" "$APPROVE_STATUS" "$CAF_STATUS" "$BLOCK" "$ACTIVE" "$JOBCOUNT" "$ETH_AFTER" "$USDC_AFTER" "$OUT" << 'PY'
import json, sys
eth, gas_price, basefee, g_approve, g_caf, usdc, amount, jobid, deadline, spechash, approve_data, create_data, approve_tx, caf_tx, astat, cstat, block, active, jobcount, eth_after, usdc_after, out = sys.argv[1:]
def zint(s):
    s=str(s).strip()
    return int(s, 16) if s.startswith("0x") else int(s)
eth, gas_price, basefee = zint(eth), zint(gas_price), zint(basefee)
g_approve, g_caf = zint(g_approve), zint(g_caf)
usdc, amount = zint(usdc), zint(amount)
# EIP-1559 worst case: (basefee*2 + tip). Use 2x gas_price as a conservative buffer.
need = (g_approve + g_caf) * gas_price * 2
enough_eth = eth >= need
enough_usdc = usdc >= amount
outj = {
  "network": "anvil fork of Base Sepolia (chainId 84532)",
  "broadcast": False,
  "liveBlock": zint(block),
  "evaluatorIsActive": active.lower() in ("true","1"),
  "jobCountBefore": zint(jobcount),
  "jobId": zint(jobid),
  "deadline": zint(deadline),
  "specHash": spechash,
  "amount": amount,
  "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  "escrow": "0x4EaF6d09F8C22980Bb16E719779ACe73A7b1CB3D",
  "provider": "0x745528C4E0CBdA5759175A660da06d0aaA72db7F",
  "evaluator": "0xB87b0d6AD3B17A8a1795d6640317c7997140d140",
  "client": "0x78e2C0164A80F3e337AE17e3bA4b8EA2C0Fa488e",
  "calldata": {
    "usdcApprove": approve_data,
    "createAndFund": create_data
  },
  "forkTxs": {
    "approve": {"hash": approve_tx, "status": astat, "gasUsed": g_approve},
    "createAndFund": {"hash": caf_tx, "status": cstat, "gasUsed": g_caf}
  },
  "gas": {
    "approveGasUsed": g_approve,
    "createAndFundGasUsed": g_caf,
    "totalGasUsed": g_approve + g_caf,
    "liveGasPriceWei": gas_price,
    "liveBaseFeeWei": basefee,
    "conservativeCostWei": need,
    "conservativeCostEth": need / 1e18
  },
  "balancesLiveBefore": {"ethWei": eth, "eth": eth / 1e18, "usdc": usdc, "usdcTokens": usdc / 1e6},
  "balancesForkAfter": {"ethWei": zint(eth_after), "eth": zint(eth_after)/1e18, "usdc": zint(usdc_after)},
  "enoughEthForConservativeGas": enough_eth,
  "enoughUsdc": enough_usdc,
  "ok": enough_eth and enough_usdc and astat.replace("0x","") in ("1",) and cstat.replace("0x","") in ("1",)
}
open(out,"w").write(json.dumps(outj, indent=2)+"\n")
print(json.dumps({k: outj[k] for k in ["jobId","enoughEthForConservativeGas","enoughUsdc","ok","gas","balancesLiveBefore"]}, indent=2))
PY

echo "wrote $OUT"
