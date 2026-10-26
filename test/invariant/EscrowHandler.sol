// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, Vm} from "forge-std/Test.sol";
import {MockUSDC} from "../../src/mocks/MockUSDC.sol";
import {MockArbitrator} from "../../src/mocks/MockArbitrator.sol";
import {EvaluatorRegistry} from "../../src/EvaluatorRegistry.sol";
import {JobEscrow} from "../../src/JobEscrow.sol";
import {EscrowDepositRoute, EscrowDepositRouteFactory} from "../../src/EscrowDepositRoute.sol";

/// @notice Invariant handler: drives JobEscrow (all lifecycle paths, instant and verdict jobs,
///         disputes, stale disputes, arbitrator re-pricing, registry minStake changes) and
///         EscrowDepositRoute (x402 exact settle, front-run deposits, strays, sweeps).
///         Payout ghosts are parsed from events of successful calls only.
contract EscrowHandler is Test {
    MockUSDC public usdc;
    JobEscrow public escrow;
    EvaluatorRegistry public registry;
    MockArbitrator public arb;
    EscrowDepositRouteFactory public factory;
    address public admin; // owner of escrow, registry and arbitrator

    address[] public clients;
    address[] public providers;
    address[] public evaluators;
    address[] public payers;
    uint256[] internal payerKeys;
    EscrowDepositRouteFactory.Offer[] internal offers;
    address[] public routes;

    // ---- ghosts ----
    /// jobId => token units paid out of the job amount (provider net + protocol fee + evaluator fee + refunds)
    mapping(uint256 => uint256) public paidFromAmount;
    mapping(uint256 => uint256) public paymentEvents;
    mapping(uint256 => uint256) public refundEvents;
    mapping(uint256 => uint256) public settleEvents;
    /// evaluator => total ever staked
    mapping(address => uint256) public staked;
    /// route => token units in (front-run deposits + strays) and out (front-run settles/refunds + sweeps)
    mapping(address => uint256) public routeIn;
    mapping(address => uint256) public routeOut;
    mapping(address => uint256) public routeSwept;
    uint256 public routeJobsOpened;
    uint256 public routeSettles;
    uint256 public routeRefunds;
    uint256 public sweepRefunds; // refund-first refunds done right before a due sweep
    uint256 public positiveSweeps;

    struct PendingAuth {
        uint256 offer;
        uint256 payer;
        uint256 validBefore;
        bytes32 nonce;
        bytes sig;
        bool done;
        bool inSnapshot; // was unsettled when a sweep snapshot was taken for its route
    }

    PendingAuth[] internal pending;
    uint256 internal nonceCounter;
    mapping(string => uint256) public calls;
    /// successful (non-reverting) protocol calls per action, to check the handler reaches states
    mapping(string => uint256) public okCalls;
    string internal cur;

    function _c(string memory name) internal {
        cur = name;
        calls[name]++;
    }

    constructor(
        MockUSDC usdc_,
        JobEscrow escrow_,
        EvaluatorRegistry registry_,
        MockArbitrator arb_,
        EscrowDepositRouteFactory factory_,
        address admin_
    ) {
        usdc = usdc_;
        escrow = escrow_;
        registry = registry_;
        arb = arb_;
        factory = factory_;
        admin = admin_;
        for (uint256 i = 0; i < 3; i++) {
            clients.push(_actor(string.concat("client", vm.toString(i))));
            providers.push(_actor(string.concat("provider", vm.toString(i))));
        }
        for (uint256 i = 0; i < 2; i++) {
            address e = _actor(string.concat("evaluator", vm.toString(i)));
            evaluators.push(e);
            vm.prank(e);
            registry.stake(200e6);
            staked[e] += 200e6;
        }
        for (uint256 i = 0; i < 2; i++) {
            (address p, uint256 pk) = makeAddrAndKey(string.concat("payer", vm.toString(i)));
            usdc.mint(p, 1_000_000e6);
            vm.prank(p);
            usdc.approve(address(escrow), type(uint256).max);
            payers.push(p);
            payerKeys.push(pk);
        }
        // two offers: provider0/evaluator0 2 USDC, provider1/evaluator1 1 USDC
        offers.push(EscrowDepositRouteFactory.Offer(providers[0], evaluators[0], 2e6, 1 days, keccak256("o1")));
        offers.push(EscrowDepositRouteFactory.Offer(providers[1], evaluators[1], 1e6, 2 days, keccak256("o2")));
        routes.push(factory.routeFor(offers[0]));
        routes.push(factory.routeFor(offers[1]));
    }

    function _actor(string memory name) internal returns (address a) {
        a = makeAddr(name);
        usdc.mint(a, 1_000_000e6);
        vm.startPrank(a);
        usdc.approve(address(escrow), type(uint256).max);
        usdc.approve(address(registry), type(uint256).max);
        vm.stopPrank();
    }

    // ---------------- log parsing ----------------

    function _begin() internal {
        vm.recordLogs();
    }

    function _end(bool ok) internal {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        if (!ok) return; // reverted call: nothing happened
        okCalls[cur]++;
        for (uint256 i = 0; i < logs.length; i++) {
            Vm.Log memory l = logs[i];
            if (l.emitter != address(escrow)) continue;
            bytes32 t = l.topics[0];
            if (t == JobEscrow.PaymentReleased.selector) {
                uint256 id = uint256(l.topics[1]);
                (uint256 net, uint256 fee) = abi.decode(l.data, (uint256, uint256));
                paidFromAmount[id] += net + fee;
                paymentEvents[id] += 1;
            } else if (t == JobEscrow.EvaluatorFeePaid.selector) {
                paidFromAmount[uint256(l.topics[1])] += abi.decode(l.data, (uint256));
            } else if (t == JobEscrow.Refunded.selector) {
                uint256 id = uint256(l.topics[1]);
                paidFromAmount[id] += abi.decode(l.data, (uint256));
                refundEvents[id] += 1;
            } else if (
                t == JobEscrow.Settled.selector || t == JobEscrow.JobExpired.selector
                    || t == JobEscrow.JobCancelled.selector
            ) {
                settleEvents[uint256(l.topics[1])] += 1;
            }
        }
    }

    function _jobId(uint256 seed) internal view returns (uint256 id, bool ok) {
        uint256 n = escrow.jobCount();
        if (n == 0) return (0, false);
        return ((seed % n) + 1, true);
    }

    /// Prefer a job in one of the wanted states (scanning from the seed) so deep paths are reached;
    /// falls back to the seeded id so wrong-state calls are still exercised.
    function _pick(uint256 seed, uint8 mask) internal view returns (uint256 id, bool ok) {
        uint256 n = escrow.jobCount();
        if (n == 0) return (0, false);
        uint256 start = seed % n;
        for (uint256 k = 0; k < n; k++) {
            uint256 cand = ((start + k) % n) + 1;
            if (mask & (uint8(1) << uint8(escrow.getJob(cand).state)) != 0) return (cand, true);
        }
        return (start + 1, true);
    }

    /// a job where the action is still in its window: 0 submit, 1 verdict, 2 challenge
    function _live(JobEscrow.Job memory j, uint8 mode) internal view returns (bool) {
        JobEscrow.Config memory c = escrow.config(j.configVersion);
        if (mode == 0) return j.state == JobEscrow.State.Funded && j.deadline > block.timestamp;
        if (mode == 1) return j.state == JobEscrow.State.Submitted && block.timestamp <= j.submittedAt + c.evalWindow;
        bool v = j.state == JobEscrow.State.Completed || j.state == JobEscrow.State.Rejected
            || j.state == JobEscrow.State.Partial;
        return v && block.timestamp <= j.verdictAt + c.challengeWindow;
    }

    function _pickLive(uint256 seed, uint8 mode) internal view returns (uint256 id, bool ok) {
        uint256 n = escrow.jobCount();
        if (n == 0) return (0, false);
        uint256 start = seed % n;
        for (uint256 k = 0; k < n; k++) {
            uint256 cand = ((start + k) % n) + 1;
            JobEscrow.Job memory j = escrow.getJob(cand);
            if (_live(j, mode)) return (cand, true);
        }
        return (start + 1, true);
    }

    function _bit(JobEscrow.State s) internal pure returns (uint8) {
        return uint8(1) << uint8(s);
    }

    function _verdictStates() internal pure returns (uint8) {
        return _bit(JobEscrow.State.Completed) | _bit(JobEscrow.State.Rejected) | _bit(JobEscrow.State.Partial);
    }

    // ---------------- escrow actions ----------------

    function createAndFund(uint256 cs, uint256 ps, uint256 es, uint256 amount, uint256 dl) external {
        _c("createAndFund");
        amount = bound(amount, 1e5, 400e6);
        dl = bound(dl, 1 hours, 5 days);
        address c = clients[cs % clients.length];
        address p = providers[ps % providers.length];
        address e = evaluators[es % evaluators.length];
        _begin();
        vm.prank(c);
        try escrow.createAndFund(p, e, amount, uint64(block.timestamp + dl), keccak256(abi.encode(cs, amount))) {
            _end(true);
        } catch {
            _end(false);
        }
    }

    function createOnly(uint256 cs, uint256 amount) external {
        _c("createOnly");
        amount = bound(amount, 1e5, 50e6);
        address c = clients[cs % clients.length];
        _begin();
        vm.prank(c);
        try escrow.createJob(
            providers[cs % 3], evaluators[cs % 2], amount, uint64(block.timestamp + 2 days), keccak256("c")
        ) {
            _end(true);
        } catch {
            _end(false);
        }
    }

    function fund(uint256 js) external {
        _c("fund");
        (uint256 id, bool ok) = _pick(js, _bit(JobEscrow.State.Open));
        if (!ok) return;
        JobEscrow.Job memory j = escrow.getJob(id);
        _begin();
        vm.prank(j.client);
        try escrow.fund(id) {
            _end(true);
        } catch {
            _end(false);
        }
    }

    function postProviderBond(uint256 js, uint256 amount) external {
        _c("postProviderBond");
        (uint256 id, bool ok) = _pick(js, _bit(JobEscrow.State.Open) | _bit(JobEscrow.State.Funded));
        if (!ok) return;
        amount = bound(amount, 1, 5e6);
        JobEscrow.Job memory j = escrow.getJob(id);
        _begin();
        vm.prank(j.provider);
        try escrow.postProviderBond(id, amount) {
            _end(true);
        } catch {
            _end(false);
        }
    }

    function acceptJob(uint256 js) external {
        _c("accept");
        (uint256 id, bool ok) = _pick(js, _bit(JobEscrow.State.Funded));
        if (!ok) return;
        _begin();
        vm.prank(escrow.getJob(id).provider);
        try escrow.accept(id) {
            _end(true);
        } catch {
            _end(false);
        }
    }

    function submit(uint256 js) external {
        _c("submit");
        (uint256 id, bool ok) = _pickLive(js, 0);
        if (!ok) return;
        _begin();
        vm.prank(escrow.getJob(id).provider);
        try escrow.submit(id, keccak256(abi.encode("d", id))) {
            _end(true);
        } catch {
            _end(false);
        }
    }

    function verdict(uint256 js, uint8 o, uint16 bps) external {
        _c("verdict");
        (uint256 id, bool ok) = _pickLive(js, 1);
        if (!ok) return;
        JobEscrow.Outcome outcome = JobEscrow.Outcome(uint8(bound(o, 1, 3)));
        if (outcome == JobEscrow.Outcome.Complete) bps = 10_000;
        else if (outcome == JobEscrow.Outcome.Reject) bps = 0;
        else bps = uint16(bound(bps, 1, 9_999));
        _begin();
        vm.prank(escrow.getJob(id).evaluator);
        try escrow.verdict(id, outcome, bps, keccak256("r")) {
            _end(true);
        } catch {
            _end(false);
        }
    }

    function timeoutRelease(uint256 js) external {
        _c("timeoutRelease");
        (uint256 id, bool ok) = _pick(js, _bit(JobEscrow.State.Submitted));
        if (!ok) return;
        _begin();
        try escrow.timeoutRelease(id) {
            _end(true);
        } catch {
            _end(false);
        }
    }

    function challenge(uint256 js, bool byProvider) external {
        _c("challenge");
        (uint256 id, bool ok) = _pickLive(js, 2);
        if (!ok) return;
        JobEscrow.Job memory j = escrow.getJob(id);
        _begin();
        vm.prank(byProvider ? j.provider : j.client);
        try escrow.challenge(id, keccak256("c")) {
            _end(true);
        } catch {
            _end(false);
        }
    }

    function giveRuling(uint256 js, uint16 bps) external {
        _c("giveRuling");
        if (js % 3 != 0) return; // thinned so other paths (stale disputes, submits) are reached
        (uint256 id, bool ok) = _pick(js, _bit(JobEscrow.State.Disputed));
        if (!ok) return;
        JobEscrow.Dispute memory d = escrow.getDispute(id);
        if (d.disputeId == 0) return;
        bps = uint16(bound(bps, 0, 10_000));
        _begin();
        vm.prank(admin);
        try arb.giveRuling(d.disputeId, bps) {
            _end(true);
        } catch {
            _end(false);
        }
    }

    function resolveStaleDispute(uint256 js) external {
        _c("resolveStaleDispute");
        (uint256 id, bool ok) = _pick(js, _bit(JobEscrow.State.Disputed));
        if (!ok) return;
        _begin();
        try escrow.resolveStaleDispute(id) {
            _end(true);
        } catch {
            _end(false);
        }
    }

    function finalize(uint256 js) external {
        _c("finalize");
        (uint256 id, bool ok) = _pick(js, _verdictStates());
        if (!ok) return;
        _begin();
        try escrow.finalize(id) {
            _end(true);
        } catch {
            _end(false);
        }
    }

    function cancel(uint256 js) external {
        _c("cancel");
        if (js % 4 != 0) return; // thinned so other paths (stale disputes, submits) are reached
        (uint256 id, bool ok) = _pick(js, _bit(JobEscrow.State.Open) | _bit(JobEscrow.State.Funded));
        if (!ok) return;
        _begin();
        vm.prank(escrow.getJob(id).client);
        try escrow.cancel(id) {
            _end(true);
        } catch {
            _end(false);
        }
    }

    function claimRefund(uint256 js) external {
        _c("claimRefund");
        if (js % 3 != 0) return; // thinned so other paths (stale disputes, submits) are reached
        (uint256 id, bool ok) = _pick(js, _bit(JobEscrow.State.Funded));
        if (!ok) return;
        _begin();
        try escrow.claimRefund(id) {
            _end(true);
        } catch {
            _end(false);
        }
    }

    function warp(uint256 secs) external {
        _c("warp");
        // mostly short hops so evaluation/challenge windows are hit; occasionally long jumps to
        // cross deadlines, arbitration timeouts and the 30d sweep delay
        uint256 r = secs % 8;
        uint256 maxHop = r == 0 ? 40 days : (r < 3 ? 3 days : 6 hours);
        vm.warp(block.timestamp + bound(secs >> 3, 1, maxHop));
    }

    function setArbitrationCost(uint256 fee) external {
        _c("setArbitrationCost");
        vm.prank(admin);
        arb.setFee(bound(fee, 0, 3e6));
    }

    function setMinStake(uint256 m) external {
        _c("setMinStake");
        EvaluatorRegistry.Config memory c = registry.config();
        c.minStake = bound(m, 50e6, 250e6);
        vm.prank(admin);
        registry.setConfig(c);
    }

    function topUpStake(uint256 es, uint256 amount) external {
        _c("topUpStake");
        address e = evaluators[es % evaluators.length];
        amount = bound(amount, 1e6, 100e6);
        vm.prank(e);
        try registry.stake(amount) {
            staked[e] += amount;
            okCalls[cur]++;
        } catch {}
    }

    // ---------------- route actions (A-1, A-1a) ----------------

    function _sign(uint256 pk, address from, address to, uint256 value, uint256 vb, bytes32 nonce)
        internal
        view
        returns (bytes memory)
    {
        bytes32 sh = keccak256(abi.encode(usdc.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(), from, to, value, 0, vb, nonce));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", usdc.DOMAIN_SEPARATOR(), sh));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    /// x402 exact payment. frontRun = someone submits the authorization to the token directly first.
    function routePay(uint256 os, uint256 ps, bool frontRun) external {
        _c("routePay");
        uint256 oi = os % offers.length;
        uint256 pi = ps % payers.length;
        EscrowDepositRouteFactory.Offer memory o = offers[oi];
        address route = routes[oi];
        bytes32 nonce = bytes32(++nonceCounter);
        uint256 vb = block.timestamp + 1 hours;
        bytes memory sig = _sign(payerKeys[pi], payers[pi], route, o.amount, vb, nonce);
        if (frontRun) {
            usdc.transferWithAuthorization(payers[pi], route, o.amount, 0, vb, nonce, sig);
            routeIn[route] += o.amount;
            pending.push(PendingAuth(oi, pi, vb, nonce, sig, false, false));
            return;
        }
        _begin();
        try factory.settle(o, payers[pi], o.amount, 0, vb, nonce, sig) returns (address, uint256 jobId) {
            _end(true);
            routeSettles++;
            if (jobId != 0) routeJobsOpened++;
        } catch {
            _end(false);
        }
    }

    function settlePending(uint256 s) external {
        _c("settlePending");
        if (pending.length == 0) return;
        PendingAuth storage p = pending[s % pending.length];
        if (p.done) return;
        EscrowDepositRouteFactory.Offer memory o = offers[p.offer];
        _begin();
        try factory.settle(o, payers[p.payer], o.amount, 0, p.validBefore, p.nonce, p.sig) returns (
            address, uint256 jobId
        ) {
            _end(true);
            p.done = true;
            routeOut[routes[p.offer]] += o.amount; // into a job, or refunded to the payer
            routeSettles++;
            if (jobId != 0) routeJobsOpened++;
        } catch {
            _end(false);
        }
    }

    function stray(uint256 rs, uint256 amount) external {
        _c("stray");
        address r = routes[rs % routes.length];
        amount = bound(amount, 1, 10e6);
        usdc.mint(r, amount);
        routeIn[r] += amount;
    }

    /// A-1d: rotating the escrow treasury must not redirect any route's sweep.
    function setEscrowTreasury(uint256 t) external {
        _c("setEscrowTreasury");
        if (t % 8 != 0) return; // thinned
        vm.prank(admin);
        escrow.setTreasury(makeAddr(string.concat("treasury", vm.toString((t >> 3) % 3))));
    }

    /// A-1c: refund an attributable (presented) front-run deposit to its payer. Permissionless.
    function refundPending(uint256 s) external {
        _c("refundPending");
        if (pending.length == 0) return;
        PendingAuth storage p = pending[s % pending.length];
        if (p.done) return;
        _refund(p);
    }

    function _refund(PendingAuth storage p) internal returns (bool) {
        EscrowDepositRouteFactory.Offer memory o = offers[p.offer];
        address r = factory.deploy(o);
        uint256 b0 = usdc.balanceOf(payers[p.payer]);
        try EscrowDepositRoute(r).refund(payers[p.payer], o.amount, 0, p.validBefore, p.nonce, p.sig) {
            require(usdc.balanceOf(payers[p.payer]) - b0 == o.amount, "refund amount");
            p.done = true;
            routeOut[r] += o.amount;
            routeRefunds++;
            okCalls["refundPending"]++;
            return true;
        } catch {
            return false;
        }
    }

    function startSweep(uint256 rs) external {
        _c("startSweep");
        uint256 i = rs % routes.length;
        factory.deploy(offers[i]);
        try EscrowDepositRoute(routes[i]).startSweep() {
            okCalls[cur]++;
            for (uint256 k = 0; k < pending.length; k++) {
                if (!pending[k].done && pending[k].offer == i) pending[k].inSnapshot = true;
            }
        } catch {}
    }

    /// Keeper model (A-1c refund first): before executing a due sweep, refund every attributable
    /// deposit that was in the snapshot and is still unsettled. Deposits that arrived after the
    /// snapshot are deliberately NOT refunded here: the contract alone must protect them.
    function sweep(uint256 rs) external {
        _c("sweep");
        uint256 i = rs % routes.length;
        if (routes[i].code.length == 0) return;
        EscrowDepositRoute r = EscrowDepositRoute(routes[i]);
        uint64 at = r.sweepableAt();
        if (at != 0 && block.timestamp >= at) {
            for (uint256 k = 0; k < pending.length; k++) {
                PendingAuth storage p = pending[k];
                if (!p.done && p.inSnapshot && p.offer == i) {
                    require(_refund(p), "refund-first failed");
                    sweepRefunds++;
                }
            }
        }
        try r.sweep() returns (uint256 amt) {
            routeOut[routes[i]] += amt;
            routeSwept[routes[i]] += amt;
            if (amt > 0) positiveSweeps++;
            okCalls[cur]++;
        } catch {}
    }

    // ---------------- views for the invariant contract ----------------

    function evaluatorCount() external view returns (uint256) {
        return evaluators.length;
    }

    function routeCount() external view returns (uint256) {
        return routes.length;
    }

    function pendingUnsettled(address route) external view returns (uint256 amt) {
        for (uint256 i = 0; i < pending.length; i++) {
            if (!pending[i].done && routes[pending[i].offer] == route) amt += offers[pending[i].offer].amount;
        }
    }

    function payerCount() external view returns (uint256) {
        return payers.length;
    }
}
