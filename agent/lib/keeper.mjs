// LOCAL ONLY x402 `exact` keeper (ASSUMPTIONS A-1b, A-1e). TRUSTED ROLE: only addresses allowlisted
// on EscrowDepositRouteFactory (deploy-time, then 48h-timelocked changes) can attest.
//
// Watches the token for Transfer logs into a known EscrowDepositRoute that did NOT go through the
// atomic factory.settle path (for example, someone submitted the buyer's EIP-3009 authorization
// straight to the token, or a buyer sent a plain transfer). For each such log it verifies off-chain:
//   - the receipt exists and succeeded, and the log at (txHash, logIndex) is a Transfer emitted by
//     the configured token with to == route, and the decoded from/value are the ones attested;
//   - the same transaction has no DepositSettled from that route (the atomic path already credited
//     it; the contract cannot check this because the EVM has no tx hash);
//   - from != address(0) (mints are unattributable: left for the sweep);
//   - factory.attested(transferId(txHash, logIndex)) is false (also enforced on-chain).
// Then it calls factory.attestDeposit(offer, txHash, logIndex, from, value, refundOnly): value ==
// offer.amount opens the escrow job for `from` (refund if the job cannot open); any other value, or
// --refund, refunds `from`. All attestations run BEFORE any sweep step, so a keeper-started sweep
// snapshot only holds unattributable funds. Optionally drives the A-1a sweep (startSweep is
// keeper-only; sweep is permissionless after the delay).
// Limits: getLogs-based; a reorg after attestation is out of scope for this local prototype.
import { getAddress, parseEventLogs, zeroAddress } from "viem";
import { publicClient, read, send } from "./chain.mjs";
import { ABI } from "./config.mjs";

async function routeView(c, route) {
  const code = await publicClient.getCode({ address: route });
  const deployed = !!code && code !== "0x";
  const balance = await read(c.usdc, "balanceOf", [route]);
  return { deployed, balance };
}

/**
 * Off-chain verification of one Transfer log. Returns { ok, reason, from, value }.
 * Exported so tests / the demo can check a specific (txHash, logIndex).
 */
export async function verifyTransferLog(c, route, txHash, logIndex) {
  const receipt = await publicClient.getTransactionReceipt({ hash: txHash }).catch(() => null);
  if (!receipt || receipt.status !== "success") return { ok: false, reason: "no-successful-receipt" };
  const raw = receipt.logs.find((l) => Number(l.logIndex) === Number(logIndex));
  if (!raw || getAddress(raw.address) !== getAddress(c.usdc.address)) return { ok: false, reason: "log-not-from-token" };
  const [ev] = parseEventLogs({ abi: ABI.usdc, logs: [raw], eventName: "Transfer" });
  if (!ev) return { ok: false, reason: "not-a-transfer" };
  if (getAddress(ev.args.to) !== getAddress(route)) return { ok: false, reason: "not-to-route" };
  const routeLogs = receipt.logs.filter((l) => getAddress(l.address) === getAddress(route));
  const atomic = parseEventLogs({ abi: ABI.route, logs: routeLogs, eventName: "DepositSettled" }).length > 0;
  if (atomic) return { ok: false, reason: "atomic-settled", from: ev.args.from, value: ev.args.value };
  if (ev.args.from === zeroAddress) return { ok: false, reason: "unattributable-mint", from: ev.args.from, value: ev.args.value };
  return { ok: true, from: getAddress(ev.args.from), value: ev.args.value };
}

/**
 * One keeper pass.
 * @param {object} p
 * @param {object} p.c          contracts() handles
 * @param {object[]} p.offers   offers (EscrowDepositRouteFactory.Offer) whose routes are watched
 * @param {object} p.signer     viem wallet client of an allowlisted keeper
 * @param {bigint} [p.fromBlock]
 * @param {boolean} [p.startSweep] call startSweep() (keeper-only) on routes holding a balance after attesting
 * @param {boolean} [p.sweep]      call sweep() on routes whose sweep delay elapsed
 * @param {boolean} [p.refund]     attest every deposit in refund mode (never open a job)
 */
export async function keeperPass({ c, offers, signer, fromBlock = 0n, startSweep = false, sweep = false, refund = false }) {
  const toBlock = await publicClient.getBlockNumber();
  const routes = new Map();
  for (const o of offers) routes.set(getAddress(await read(c.routeFactory, "routeFor", [o])), o);
  const isKeeper = await read(c.routeFactory, "isKeeper", [signer.account.address]);

  const logs = routes.size
    ? await publicClient.getContractEvents({ ...c.usdc, eventName: "Transfer", args: { to: [...routes.keys()] }, fromBlock, toBlock })
    : [];
  const actions = [];
  for (const l of logs) {
    const route = getAddress(l.args.to);
    const o = routes.get(route);
    if (!o) continue;
    const txHash = l.transactionHash;
    const logIndex = BigInt(l.logIndex);
    const v = await verifyTransferLog(c, route, txHash, logIndex);
    const base = { route, tx: txHash, logIndex: logIndex.toString(), from: v.from ?? l.args.from, value: (v.value ?? l.args.value).toString() };
    if (!v.ok) {
      actions.push({ kind: v.reason, ...base });
      continue;
    }
    const id = await read(c.routeFactory, "transferId", [txHash, logIndex]);
    if (await read(c.routeFactory, "attested", [id])) {
      actions.push({ kind: "already-attested", ...base });
      continue;
    }
    if (!isKeeper) {
      actions.push({ kind: "not-keeper", ...base });
      continue;
    }
    const refundOnly = refund || v.value !== o.amount;
    try {
      const { hash, receipt } = await send(signer, c.routeFactory, "attestDeposit", [o, txHash, logIndex, v.from, v.value, refundOnly]);
      const [ev] = parseEventLogs({ abi: ABI.routeFactory, logs: receipt.logs, eventName: "DepositAttested" });
      actions.push({ kind: ev.args.refunded ? "attested-refunded" : "attested-job", ...base, attestTx: hash, jobId: ev.args.jobId.toString(), refundOnly });
    } catch (e) {
      actions.push({ kind: "attest-failed", ...base, error: e.shortMessage ?? e.message });
    }
  }

  const now = (await publicClient.getBlock()).timestamp;
  const report = [];
  for (const route of routes.keys()) {
    const { deployed, balance } = await routeView(c, route);
    const r = { route, deployed, balance: balance.toString(), sweepAmount: "0", sweepableAt: "0" };
    if (deployed) {
      const rc = { address: route, abi: ABI.route };
      let [amt, at] = await Promise.all([read(rc, "sweepAmount"), read(rc, "sweepableAt")]);
      if (sweep && at !== 0n && now >= at) {
        const { hash } = await send(signer, rc, "sweep");
        actions.push({ kind: "swept", route, tx: hash, amount: (amt < balance ? amt : balance).toString() });
        [amt, at] = [0n, 0n];
      } else if (startSweep && isKeeper && at === 0n && balance > 0n) {
        const { hash } = await send(signer, rc, "startSweep");
        [amt, at] = await Promise.all([read(rc, "sweepAmount"), read(rc, "sweepableAt")]);
        actions.push({ kind: "sweep-started", route, tx: hash, amount: amt.toString(), sweepableAt: at.toString() });
      }
      const after = await routeView(c, route);
      Object.assign(r, { balance: after.balance.toString(), sweepAmount: amt.toString(), sweepableAt: at.toString() });
    }
    report.push(r);
  }
  return { keeper: signer.account.address, isKeeper, fromBlock: fromBlock.toString(), toBlock: toBlock.toString(), actions, routes: report, nextFromBlock: (toBlock + 1n).toString() };
}
