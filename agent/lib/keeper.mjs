// LOCAL ONLY x402 `exact` keeper (ASSUMPTIONS A-1b). Watches the token for EIP-3009 authorizations that
// moved funds into a known EscrowDepositRoute without going through EscrowDepositRouteFactory.settle
// (for example, someone submitted the buyer's authorization straight to the token). For each one
// that the route has not settled, it calls factory.settle so the escrow job opens (or the route
// refunds the payer if the job cannot be created). A-1c refund first: when settle is impossible
// (e.g. wrong value) or `refund` is set, it calls route.refund so the attributable payment goes
// back to its payer. All of this runs BEFORE any sweep step, so a sweep only ever takes
// unattributable excess. Optionally drives the A-1a sweep.
// Limits: it decodes the transaction's top-level calldata only. An authorization executed inside
// another contract call is reported as "undecodable" and needs a trace-based keeper. See
// docs/SECURITY-NOTES.md for production options.
import { decodeFunctionData, getAddress, concat, toHex, parseEventLogs } from "viem";
import { publicClient, read, send } from "./chain.mjs";
import { ABI } from "./config.mjs";

/** Rebuild the 65-byte signature from either EIP-3009 overload. */
function signatureOf(fn, args) {
  if (args.length === 7) return args[6]; // (from,to,value,validAfter,validBefore,nonce,bytes signature)
  const [, , , , , , v, r, s] = args; // (…, uint8 v, bytes32 r, bytes32 s)
  return concat([r, s, toHex(v, { size: 1 })]);
}

async function routeView(c, route) {
  const code = await publicClient.getCode({ address: route });
  const deployed = !!code && code !== "0x";
  const balance = await read(c.usdc, "balanceOf", [route]);
  return { deployed, balance };
}

/**
 * One keeper pass.
 * @param {object} p
 * @param {object} p.c          contracts() handles
 * @param {object[]} p.offers   offers (EscrowDepositRouteFactory.Offer) whose routes are watched
 * @param {object} p.signer     viem wallet client that pays gas for settle / sweep
 * @param {bigint} [p.fromBlock]
 * @param {boolean} [p.startSweep] call startSweep() on routes holding a balance after settling
 * @param {boolean} [p.sweep]      call sweep() on routes whose sweep delay elapsed
 * @param {boolean} [p.refund]     A-1c: refund attributable deposits to their payers instead of settling
 */
export async function keeperPass({ c, offers, signer, fromBlock = 0n, startSweep = false, sweep = false, refund = false }) {
  const toBlock = await publicClient.getBlockNumber();
  const routes = new Map();
  for (const o of offers) routes.set(getAddress(await read(c.routeFactory, "routeFor", [o])), o);

  const logs = await publicClient.getContractEvents({ ...c.usdc, eventName: "AuthorizationUsed", fromBlock, toBlock });
  const actions = [];
  for (const l of logs) {
    const tx = await publicClient.getTransaction({ hash: l.transactionHash });
    let decoded;
    try {
      decoded = decodeFunctionData({ abi: ABI.usdc, data: tx.input });
    } catch {
      decoded = null;
    }
    if (!decoded || decoded.functionName !== "transferWithAuthorization") {
      // receiveWithAuthorization can only be submitted by the payee (the route itself), or the call is nested
      actions.push({ kind: "undecodable", tx: l.transactionHash, authorizer: l.args.authorizer, nonce: l.args.nonce });
      continue;
    }
    const [from, to, value, validAfter, validBefore, nonce] = decoded.args;
    const route = getAddress(to);
    const o = routes.get(route);
    if (!o) continue; // not one of our routes
    const { deployed } = await routeView(c, route);
    const settled = deployed ? await publicClient.readContract({ address: route, abi: ABI.route, functionName: "settled", args: [from, nonce] }) : false;
    if (settled) {
      actions.push({ kind: "already-settled", route, from, nonce });
      continue;
    }
    const sig = signatureOf(decoded.functionName, decoded.args);
    const authArgs = [from, value, validAfter, validBefore, nonce, sig];
    let settleError = null;
    if (!refund) {
      try {
        const { hash, receipt } = await send(signer, c.routeFactory, "settle", [o, ...authArgs]);
        const evs = parseEventLogs({ abi: ABI.route, logs: receipt.logs });
        const ds = evs.find((e) => e.eventName === "DepositSettled");
        const dr = evs.find((e) => e.eventName === "DepositRefunded");
        actions.push({ kind: ds ? "settled" : "refunded", route, from, nonce, tx: hash, jobId: ds ? ds.args.jobId.toString() : null, frontRun: ds ? ds.args.viaFrontRun : true, refunded: dr ? dr.args.value.toString() : null });
        continue;
      } catch (e) {
        settleError = e.shortMessage ?? e.message;
      }
    }
    // A-1c refund first: return the attributable payment to its payer.
    try {
      if (!(await routeView(c, route)).deployed) await send(signer, c.routeFactory, "deploy", [o]);
      const { hash } = await send(signer, { address: route, abi: ABI.route }, "refund", authArgs);
      actions.push({ kind: "refunded-to-payer", route, from, nonce, tx: hash, value: value.toString(), settleError });
    } catch (e) {
      actions.push({ kind: "settle-failed", route, from, nonce, error: settleError ?? null, refundError: e.shortMessage ?? e.message });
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
      } else if (startSweep && at === 0n && balance > 0n) {
        const { hash } = await send(signer, rc, "startSweep");
        [amt, at] = await Promise.all([read(rc, "sweepAmount"), read(rc, "sweepableAt")]);
        actions.push({ kind: "sweep-started", route, tx: hash, amount: amt.toString(), sweepableAt: at.toString() });
      }
      const after = await routeView(c, route);
      Object.assign(r, { balance: after.balance.toString(), sweepAmount: amt.toString(), sweepableAt: at.toString() });
    }
    report.push(r);
  }
  return { fromBlock: fromBlock.toString(), toBlock: toBlock.toString(), actions, routes: report, nextFromBlock: (toBlock + 1n).toString() };
}
