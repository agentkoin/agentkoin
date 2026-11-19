// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockUSDC} from "../../src/mocks/MockUSDC.sol";
import {MockArbitrator} from "../../src/mocks/MockArbitrator.sol";
import {EvaluatorRegistry} from "../../src/EvaluatorRegistry.sol";
import {IEvaluatorRegistry} from "../../src/interfaces/IEvaluatorRegistry.sol";
import {IArbitrator} from "../../src/interfaces/IArbitrator.sol";
import {PayoutScheduleLib} from "../../src/PayoutScheduleLib.sol";
import {IAuthCaptureEscrow} from "../../src/arbiter/IAuthCaptureEscrow.sol";
import {AgentKoinAuthCaptureArbiter as Arb} from "../../src/arbiter/AgentKoinAuthCaptureArbiter.sol";
import {AuthCaptureEscrow} from "./vendor/commerce-payments/src/AuthCaptureEscrow.sol";
import {ERC3009PaymentCollector} from "./vendor/commerce-payments/src/collectors/ERC3009PaymentCollector.sol";
import {ArbiterTestBase} from "./ArbiterTestLib.sol";

/// Unit tests: real (vendored, unmodified) Base commerce-payments AuthCaptureEscrow v1.1 +
/// ERC3009PaymentCollector, MockUSDC (EIP-3009), real EvaluatorRegistry, MockArbitrator.
contract AuthCaptureArbiterTest is ArbiterTestBase {
    uint256 constant U = 1e6;
    uint120 constant AMOUNT = 1e6; // 1 USDC = testnet cap
    uint256 constant ARB_FEE = 0.3e6;
    uint256 constant BOND = 0.5e6;

    MockUSDC usdc;
    AuthCaptureEscrow acEscrow;
    IAuthCaptureEscrow escrow;
    ERC3009PaymentCollector collector;
    EvaluatorRegistry registry;
    MockArbitrator arb;
    Arb arbiter;

    uint256 payerKey = 0xA11CE;
    address payer;
    address receiver = makeAddr("receiver");
    address evaluator = makeAddr("evaluator");
    address facilitator = makeAddr("facilitator");
    address outsider = makeAddr("outsider");
    address treasury = makeAddr("treasury");
    address owner = makeAddr("owner");

    uint48 preExp;
    uint48 submitBy;
    uint48 authExp;
    uint32 constant EVAL = 6 hours;

    function _cfg() internal pure returns (Arb.Config memory) {
        return Arb.Config({
            evalWindow: 1 hours,
            challengeWindow: 10 minutes,
            rulingWindow: 1 days,
            minMarginSeconds: 1 hours,
            missedVerdictSlashBps: 1000,
            wrongVerdictSlashBps: 2500,
            materialDiffBps: 2000,
            minChallengeBond: BOND
        });
    }

    function _newArbiter(IArbitrator a) internal returns (Arb x) {
        x = new Arb(escrow, IEvaluatorRegistry(address(registry)), a, IERC20(address(usdc)), AMOUNT, _cfg());
        vm.prank(owner);
        registry.proposeSlasher(address(x), true);
        registry.executeSlasher(address(x));
    }

    function setUp() public {
        vm.warp(1_800_000_000);
        payer = vm.addr(payerKey);
        usdc = new MockUSDC();
        acEscrow = new AuthCaptureEscrow();
        escrow = IAuthCaptureEscrow(address(acEscrow));
        collector = new ERC3009PaymentCollector(address(acEscrow), address(0xCA11));
        registry = new EvaluatorRegistry(
            IERC20(address(usdc)),
            EvaluatorRegistry.Config({
                minStake: 2 * U,
                unbondingPeriod: 7 days,
                exposureMultiplier: 5,
                slashHarmedShareBps: 5000,
                treasury: treasury
            }),
            owner,
            new address[](0),
            0 // slasher timelock 0 in unit tests only
        );
        arb = new MockArbitrator(address(this), ARB_FEE);
        arbiter = _newArbiter(IArbitrator(address(arb)));

        usdc.mint(payer, 10 * U);
        usdc.mint(receiver, 10 * U);
        usdc.mint(evaluator, 2 * U);
        vm.startPrank(evaluator);
        usdc.approve(address(registry), type(uint256).max);
        registry.stake(2 * U);
        vm.stopPrank();
        vm.prank(payer);
        usdc.approve(address(arbiter), type(uint256).max);
        vm.prank(receiver);
        usdc.approve(address(arbiter), type(uint256).max);

        preExp = uint48(block.timestamp + 10 minutes);
        submitBy = uint48(block.timestamp + 1 hours);
        authExp = uint48(block.timestamp + 3 days);
    }

    // ---------------- helpers ----------------

    function _payment(Arb a, uint256 nonce)
        internal
        view
        returns (IAuthCaptureEscrow.PaymentInfo memory p, Arb.Terms memory t)
    {
        t = _terms(evaluator, submitBy, EVAL);
        p = _paymentInfo(a, payer, receiver, address(usdc), AMOUNT, preExp, authExp, t, nonce);
    }

    function _authorize(Arb a, IAuthCaptureEscrow.PaymentInfo memory p) internal returns (bytes32) {
        bytes memory sig = _sign3009(escrow, address(usdc), payerKey, address(collector), p);
        vm.prank(facilitator); // permissionless collect wrapper, as an x402 facilitator relays it
        a.authorize(p, p.maxAmount, address(collector), sig);
        return escrow.getHash(p);
    }

    function _toSubmitted(Arb a) internal returns (IAuthCaptureEscrow.PaymentInfo memory p, bytes32 h) {
        Arb.Terms memory t;
        (p, t) = _payment(a, 1);
        h = _authorize(a, p);
        vm.prank(evaluator);
        a.bindTerms(p, t, 1);
        vm.prank(receiver);
        a.submit(p, keccak256("deliverable"));
    }

    function _toVerdict(Arb a, uint16 mask) internal returns (IAuthCaptureEscrow.PaymentInfo memory p, bytes32 h) {
        (p, h) = _toSubmitted(a);
        uint8 rp = PayoutScheduleLib.requiredPassFromMask(mask, 4);
        vm.prank(evaluator);
        a.verdictScheduled(p, mask, 4, rp, keccak256("receipt"));
    }

    function _held(bytes32 h) internal view returns (uint120 c) {
        (, c,) = escrow.paymentState(h);
    }

    function _vendor(IAuthCaptureEscrow.PaymentInfo memory p)
        internal
        pure
        returns (AuthCaptureEscrow.PaymentInfo memory)
    {
        return abi.decode(abi.encode(p), (AuthCaptureEscrow.PaymentInfo));
    }

    function _assertNoDust(Arb a) internal view {
        assertEq(usdc.balanceOf(address(a)), 0, "no token rests in the arbiter");
        assertEq(usdc.balanceOf(acEscrow.getTokenStore(address(a))), 0, "nothing left held");
    }

    // ---------------- constructor ----------------

    function test_Constructor_RejectsV10EscrowAndBadConfig() public {
        IEvaluatorRegistry r = IEvaluatorRegistry(address(registry));
        vm.expectRevert(Arb.UnsupportedEscrow.selector);
        new Arb(
            IAuthCaptureEscrow(0xBdEA0D1bcC5966192B070Fdf62aB4EF5b4420cff),
            r,
            IArbitrator(address(0)),
            IERC20(address(usdc)),
            AMOUNT,
            _cfg()
        );
        Arb.Config memory c = _cfg();
        c.minMarginSeconds = 0;
        vm.expectRevert(Arb.InvalidConfig.selector);
        new Arb(escrow, r, IArbitrator(address(0)), IERC20(address(usdc)), AMOUNT, c);
        vm.expectRevert(Arb.ZeroAddress.selector);
        new Arb(escrow, r, IArbitrator(address(0)), IERC20(address(0)), AMOUNT, _cfg());
    }

    // ---------------- collect ----------------

    function test_Authorize_PermissionlessForward_RecordsPayment() public {
        (IAuthCaptureEscrow.PaymentInfo memory p,) = _payment(arbiter, 1);
        bytes32 h = _authorize(arbiter, p);
        assertEq(_held(h), AMOUNT);
        assertEq(usdc.balanceOf(payer), 10 * U - AMOUNT);
        assertEq(usdc.balanceOf(address(arbiter)), 0);
        Arb.Payment memory rec = arbiter.getPayment(h);
        assertEq(uint8(rec.state), uint8(Arb.State.Authorized));
        assertEq(rec.amount, AMOUNT);
        assertEq(arbiter.getPaymentInfo(h).salt, p.salt);
    }

    function test_Charge_AlwaysReverts() public {
        (IAuthCaptureEscrow.PaymentInfo memory p,) = _payment(arbiter, 1);
        vm.expectRevert(Arb.ChargeNotSupported.selector);
        arbiter.charge(p, AMOUNT, address(collector), "", 0, address(0));
    }

    function test_Authorize_TypedErrors() public {
        IAuthCaptureEscrow.PaymentInfo memory p;
        (p,) = _payment(arbiter, 1);
        p.operator = outsider;
        vm.expectRevert(Arb.WrongOperator.selector);
        arbiter.authorize(p, AMOUNT, address(collector), "");

        (p,) = _payment(arbiter, 1);
        p.token = address(0xBEEF);
        vm.expectRevert(Arb.TokenNotAllowed.selector);
        arbiter.authorize(p, AMOUNT, address(collector), "");

        (p,) = _payment(arbiter, 1);
        vm.expectRevert(Arb.AmountTooHigh.selector);
        arbiter.authorize(p, AMOUNT + 1, address(collector), "");

        (p,) = _payment(arbiter, 1);
        p.maxFeeBps = 1;
        vm.expectRevert(Arb.FeeNotZero.selector);
        arbiter.authorize(p, AMOUNT, address(collector), "");

        (p,) = _payment(arbiter, 1);
        p.feeReceiver = outsider;
        vm.expectRevert(Arb.FeeNotZero.selector);
        arbiter.authorize(p, AMOUNT, address(collector), "");

        (p,) = _payment(arbiter, 1);
        p.refundExpiry = authExp + 1;
        vm.expectRevert(Arb.RefundExpiryMismatch.selector);
        arbiter.authorize(p, AMOUNT, address(collector), "");

        // floor lifecycle (1h eval + 10m challenge + 1d ruling + 1h margin) cannot fit
        (p,) = _payment(arbiter, 1);
        p.authorizationExpiry = uint48(block.timestamp + 1 days);
        p.refundExpiry = p.authorizationExpiry;
        vm.expectRevert(Arb.DeadlineTooShort.selector);
        arbiter.authorize(p, AMOUNT, address(collector), "");
    }

    // ---------------- bind ----------------

    function test_BindTerms_TypedErrors() public {
        (IAuthCaptureEscrow.PaymentInfo memory p, Arb.Terms memory t) = _payment(arbiter, 1);
        _authorize(arbiter, p);

        vm.prank(evaluator);
        vm.expectRevert(Arb.SaltMismatch.selector);
        arbiter.bindTerms(p, t, 2);

        Arb.Terms memory other = _terms(evaluator, submitBy, EVAL + 1);
        vm.prank(evaluator);
        vm.expectRevert(Arb.SaltMismatch.selector);
        arbiter.bindTerms(p, other, 1);

        vm.prank(outsider);
        vm.expectRevert(Arb.Unauthorized.selector);
        arbiter.bindTerms(p, t, 1);

        // evaluator == receiver (salt committed to it)
        _bindExpect(_terms(receiver, submitBy, EVAL), 10, receiver, Arb.EvaluatorConflict.selector);
        // inactive evaluator
        _bindExpect(_terms(outsider, submitBy, EVAL), 11, outsider, Arb.EvaluatorInactive.selector);
        // evalWindow below floor
        _bindExpect(_terms(evaluator, submitBy, 59 minutes), 12, evaluator, Arb.InvalidTerms.selector);
        // non-monotone table
        Arb.Terms memory bad = _terms(evaluator, submitBy, EVAL);
        bad.bpsTable = 0x09c42710; // [10000, 2500]
        _bindExpect(bad, 13, evaluator, Arb.InvalidTerms.selector);
        // windows do not fit before authorizationExpiry
        _bindExpect(_terms(evaluator, uint48(authExp - 1 days), EVAL), 14, evaluator, Arb.DeadlineTooShort.selector);

        // submitBy already passed
        vm.warp(submitBy + 1);
        vm.prank(evaluator);
        vm.expectRevert(Arb.SubmitWindowClosed.selector);
        arbiter.bindTerms(p, t, 1);
    }

    function _bindExpect(Arb.Terms memory t, uint256 nonce, address caller, bytes4 err) internal {
        IAuthCaptureEscrow.PaymentInfo memory p =
            _paymentInfo(arbiter, payer, receiver, address(usdc), AMOUNT, preExp, authExp, t, nonce);
        _authorize(arbiter, p);
        vm.prank(caller);
        vm.expectRevert(err);
        arbiter.bindTerms(p, t, nonce);
    }

    function test_BindTerms_LocksExposure_NotSlasherReverts() public {
        (IAuthCaptureEscrow.PaymentInfo memory p, Arb.Terms memory t) = _payment(arbiter, 1);
        bytes32 h = _authorize(arbiter, p);
        vm.prank(evaluator);
        arbiter.bindTerms(p, t, 1);
        assertEq(registry.evaluatorInfo(evaluator).exposure, AMOUNT);
        assertEq(uint8(arbiter.getPayment(h).state), uint8(Arb.State.Bound));
        assertEq(arbiter.getPayment(h).bindingMode, 1);

        Arb rogue = new Arb(
            escrow,
            IEvaluatorRegistry(address(registry)),
            IArbitrator(address(0)),
            IERC20(address(usdc)),
            AMOUNT,
            _cfg()
        );
        (p, t) = _payment(rogue, 2);
        _authorize(rogue, p);
        vm.prank(evaluator);
        vm.expectRevert(EvaluatorRegistry.NotSlasher.selector);
        rogue.bindTerms(p, t, 2);
    }

    // ---------------- verdict -> finalize ----------------

    function test_HappyPath_Mask15_Full() public {
        (IAuthCaptureEscrow.PaymentInfo memory p, bytes32 h) = _toVerdict(arbiter, 0xF);
        assertEq(arbiter.getPayment(h).payoutBps, 10_000);
        vm.expectRevert(Arb.ChallengeWindowOpen.selector);
        arbiter.finalize(p);
        vm.warp(block.timestamp + 10 minutes + 1);
        vm.prank(outsider);
        arbiter.finalize(p);
        assertEq(usdc.balanceOf(receiver), 10 * U + AMOUNT);
        assertEq(usdc.balanceOf(payer), 10 * U - AMOUNT);
        assertEq(registry.evaluatorInfo(evaluator).exposure, 0);
        assertEq(registry.evaluatorInfo(evaluator).openJobs, 0);
        assertEq(uint8(arbiter.getPayment(h).state), uint8(Arb.State.Finalized));
        _assertNoDust(arbiter);
    }

    function test_PartialPath_Job2Shape_Mask7_7500() public {
        (IAuthCaptureEscrow.PaymentInfo memory p, bytes32 h) = _toVerdict(arbiter, 0x7);
        assertEq(arbiter.getPayment(h).payoutBps, 7500);
        vm.warp(block.timestamp + 10 minutes + 1);
        arbiter.finalize(p);
        assertEq(usdc.balanceOf(receiver), 10 * U + 0.75e6);
        assertEq(usdc.balanceOf(payer), 10 * U - 0.75e6);
        (,, uint120 refundable) = escrow.paymentState(h);
        assertEq(refundable, 0.75e6);
        _assertNoDust(arbiter);
    }

    function test_Reject_Mask0_VoidOnly() public {
        (IAuthCaptureEscrow.PaymentInfo memory p,) = _toVerdict(arbiter, 0);
        vm.warp(block.timestamp + 10 minutes + 1);
        arbiter.finalize(p);
        assertEq(usdc.balanceOf(receiver), 10 * U);
        assertEq(usdc.balanceOf(payer), 10 * U);
        _assertNoDust(arbiter);
    }

    /// AD-014 amendment: `error` is not `pass`.
    function test_ErrorCriterion_CountsAsNotPass() public {
        (IAuthCaptureEscrow.PaymentInfo memory p, bytes32 h) = _toSubmitted(arbiter);
        bool[] memory req = new bool[](4);
        req[0] = req[1] = req[2] = req[3] = true;
        PayoutScheduleLib.CriterionResult[] memory res = new PayoutScheduleLib.CriterionResult[](4);
        res[1] = PayoutScheduleLib.CriterionResult.Error;
        (uint8 rp, uint8 rt, uint16 mask) = PayoutScheduleLib.requiredCounts(req, res);
        assertEq(rp, 3);
        vm.prank(evaluator);
        arbiter.verdictScheduled(p, mask, rt, rp, keccak256("r"));
        assertEq(arbiter.getPayment(h).payoutBps, 7500);
    }

    function test_Verdict_TypedErrors() public {
        (IAuthCaptureEscrow.PaymentInfo memory p,) = _toSubmitted(arbiter);
        vm.prank(outsider);
        vm.expectRevert(Arb.Unauthorized.selector);
        arbiter.verdictScheduled(p, 0xF, 4, 4, keccak256("r"));
        vm.startPrank(evaluator);
        vm.expectRevert(Arb.RequiredTotalMismatch.selector);
        arbiter.verdictScheduled(p, 0x7, 3, 3, keccak256("r"));
        vm.expectRevert(Arb.InvalidPassMask.selector);
        arbiter.verdictScheduled(p, 0x1F, 4, 4, keccak256("r"));
        vm.expectRevert(Arb.RequiredPassMismatch.selector);
        arbiter.verdictScheduled(p, 0x3, 4, 3, keccak256("r"));
        vm.expectRevert(Arb.ZeroHash.selector);
        arbiter.verdictScheduled(p, 0xF, 4, 4, bytes32(0));
        vm.warp(block.timestamp + EVAL + 1);
        vm.expectRevert(Arb.EvalWindowClosed.selector);
        arbiter.verdictScheduled(p, 0xF, 4, 4, keccak256("r"));
        vm.stopPrank();
    }

    function test_Submit_OnlyReceiver_BeforeSubmitBy() public {
        (IAuthCaptureEscrow.PaymentInfo memory p, Arb.Terms memory t) = _payment(arbiter, 1);
        _authorize(arbiter, p);
        vm.prank(evaluator);
        arbiter.bindTerms(p, t, 1);
        vm.prank(payer);
        vm.expectRevert(Arb.Unauthorized.selector);
        arbiter.submit(p, keccak256("d"));
        vm.warp(submitBy + 1);
        vm.prank(receiver);
        vm.expectRevert(Arb.SubmitWindowClosed.selector);
        arbiter.submit(p, keccak256("d"));
    }

    // ---------------- liveness ----------------

    function test_MissedVerdict_FullVoidAndSlash() public {
        (IAuthCaptureEscrow.PaymentInfo memory p, bytes32 h) = _toSubmitted(arbiter);
        vm.expectRevert(Arb.EvalWindowOpen.selector);
        arbiter.timeoutRelease(p);
        vm.warp(block.timestamp + EVAL + 1);
        vm.prank(outsider);
        arbiter.timeoutRelease(p);
        uint256 slash = (2 * U * 1000) / 10_000; // 0.2 USDC, as job 2
        assertEq(registry.stakeOf(evaluator), 2 * U - slash);
        assertEq(usdc.balanceOf(receiver), 10 * U + slash / 2, "harmed party = receiver");
        assertEq(usdc.balanceOf(treasury), slash / 2);
        assertEq(usdc.balanceOf(payer), 10 * U, "full refund");
        assertEq(registry.evaluatorInfo(evaluator).openJobs, 0);
        assertEq(uint8(arbiter.getPayment(h).state), uint8(Arb.State.Voided));
        _assertNoDust(arbiter);
    }

    function test_VoidUnbound_AndVoidNoSubmit() public {
        (IAuthCaptureEscrow.PaymentInfo memory p, Arb.Terms memory t) = _payment(arbiter, 1);
        _authorize(arbiter, p);
        vm.expectRevert(Arb.SubmitWindowOpen.selector);
        arbiter.voidUnbound(p, t, 1);
        vm.warp(submitBy + 1);
        vm.expectRevert(Arb.SaltMismatch.selector);
        arbiter.voidUnbound(p, t, 2);
        arbiter.voidUnbound(p, t, 1);
        assertEq(usdc.balanceOf(payer), 10 * U);

        vm.warp(1_800_000_000);
        (p, t) = _payment(arbiter, 2);
        _authorize(arbiter, p);
        vm.prank(evaluator);
        arbiter.bindTerms(p, t, 2);
        vm.expectRevert(Arb.SubmitWindowOpen.selector);
        arbiter.voidNoSubmit(p);
        vm.warp(submitBy + 1);
        arbiter.voidNoSubmit(p);
        assertEq(usdc.balanceOf(payer), 10 * U);
        assertEq(registry.stakeOf(evaluator), 2 * U, "no slash");
        assertEq(registry.evaluatorInfo(evaluator).openJobs, 0);
        _assertNoDust(arbiter);
    }

    function test_AfterAuthExpiry_PayerReclaims_FinalizeReleasesWithoutCapture() public {
        (IAuthCaptureEscrow.PaymentInfo memory p, bytes32 h) = _toVerdict(arbiter, 0xF);
        vm.warp(authExp);
        vm.prank(payer);
        acEscrow.reclaim(_vendor(p));
        assertEq(usdc.balanceOf(payer), 10 * U);
        arbiter.finalize(p); // does not revert; releases exposure, captures nothing
        assertEq(usdc.balanceOf(receiver), 10 * U);
        assertEq(registry.evaluatorInfo(evaluator).openJobs, 0);
        assertEq(uint8(arbiter.getPayment(h).state), uint8(Arb.State.Finalized));
    }

    function test_AfterAuthExpiry_FinalizeVoidsHeldToPayer() public {
        (IAuthCaptureEscrow.PaymentInfo memory p,) = _toVerdict(arbiter, 0xF);
        vm.warp(authExp + 1);
        arbiter.finalize(p);
        assertEq(usdc.balanceOf(payer), 10 * U);
        assertEq(usdc.balanceOf(receiver), 10 * U);
        _assertNoDust(arbiter);
    }

    // ---------------- challenge ----------------

    function test_Challenge_NoArbitrator_Disabled() public {
        Arb noArb = _newArbiter(IArbitrator(address(0)));
        (IAuthCaptureEscrow.PaymentInfo memory p,) = _toVerdict(noArb, 0x7);
        vm.prank(payer);
        vm.expectRevert(Arb.NoArbitrator.selector);
        noArb.challenge(p, keccak256("c"));
    }

    function test_Challenge_AccessAndWindow() public {
        (IAuthCaptureEscrow.PaymentInfo memory p,) = _toVerdict(arbiter, 0x7);
        vm.prank(outsider);
        vm.expectRevert(Arb.Unauthorized.selector);
        arbiter.challenge(p, keccak256("c"));
        vm.prank(evaluator);
        vm.expectRevert(Arb.Unauthorized.selector);
        arbiter.challenge(p, keccak256("c"));
        vm.warp(block.timestamp + 10 minutes + 1);
        vm.prank(payer);
        vm.expectRevert(Arb.ChallengeWindowClosed.selector);
        arbiter.challenge(p, keccak256("c"));
    }

    function test_Challenge_Overturn_RuledBpsAndSlash() public {
        (IAuthCaptureEscrow.PaymentInfo memory p, bytes32 h) = _toVerdict(arbiter, 0x7); // 7500
        vm.prank(payer);
        arbiter.challenge(p, keccak256("c"));
        assertEq(usdc.balanceOf(address(arbiter)), BOND + ARB_FEE);
        vm.expectRevert(Arb.Unauthorized.selector);
        arbiter.rule(uint256(h), 2500);

        vm.expectRevert(Arb.InvalidPayout.selector);
        arb.giveRuling(1, 3000); // not a table entry (MockArbitrator forwards to rule)
        arb.giveRuling(1, 2500); // |7500-2500| = 5000 > 2000 => overturned

        assertEq(usdc.balanceOf(receiver), 10 * U + 0.25e6, "finalized at ruled bps");
        uint256 slash = (2 * U * 2500) / 10_000; // 0.5
        // payer: -1 + 0.75 (void) - bond - fee + bond + fee reimbursed from stake + harmed share of slash
        assertEq(usdc.balanceOf(payer), 10 * U - 0.25e6 + slash / 2);
        assertEq(registry.stakeOf(evaluator), 2 * U - ARB_FEE - slash);
        assertEq(usdc.balanceOf(address(arb)), ARB_FEE);
        assertEq(uint8(arbiter.getPayment(h).state), uint8(Arb.State.Finalized));
        _assertNoDust(arbiter);
    }

    function test_Challenge_Upheld_BondToEvaluator() public {
        (IAuthCaptureEscrow.PaymentInfo memory p,) = _toVerdict(arbiter, 0x7);
        vm.prank(receiver);
        arbiter.challenge(p, keccak256("c"));
        arb.giveRuling(1, 7500);
        assertEq(usdc.balanceOf(evaluator), BOND);
        assertEq(registry.stakeOf(evaluator), 2 * U);
        assertEq(usdc.balanceOf(receiver), 10 * U - BOND - ARB_FEE + 0.75e6);
        _assertNoDust(arbiter);
    }

    function test_Challenge_StaleDispute_RefundsChallenger_SettlesPerVerdict() public {
        (IAuthCaptureEscrow.PaymentInfo memory p, bytes32 h) = _toVerdict(arbiter, 0x7);
        vm.prank(payer);
        arbiter.challenge(p, keccak256("c"));
        vm.expectRevert(Arb.RulingWindowOpen.selector);
        arbiter.resolveStaleDispute(p);
        vm.warp(block.timestamp + 1 days + 1);
        vm.expectRevert(Arb.RulingWindowClosed.selector);
        arb.giveRuling(1, 2500);
        arbiter.resolveStaleDispute(p);
        assertEq(usdc.balanceOf(payer), 10 * U - 0.75e6);
        assertEq(usdc.balanceOf(receiver), 10 * U + 0.75e6);
        assertLt(block.timestamp, authExp, "stale resolution fits before authorizationExpiry");
        assertEq(uint8(arbiter.getPayment(h).state), uint8(Arb.State.Finalized));
        _assertNoDust(arbiter);
    }

    /// Worst case: submit at submitBy, verdict at the end of evalWindow, challenge at the end of the
    /// challenge window, stale resolution right after the ruling window: still before authorizationExpiry.
    function test_DeadlineFit_WorstCaseStillCaptures() public {
        uint48 tightExp = uint48(submitBy + arbiter.lifecycleSpan(EVAL));
        Arb.Terms memory t = _terms(evaluator, submitBy, EVAL);
        IAuthCaptureEscrow.PaymentInfo memory p =
            _paymentInfo(arbiter, payer, receiver, address(usdc), AMOUNT, preExp, tightExp, t, 77);
        _authorize(arbiter, p);
        vm.prank(evaluator);
        arbiter.bindTerms(p, t, 77);
        vm.warp(submitBy);
        vm.prank(receiver);
        arbiter.submit(p, keccak256("d"));
        vm.warp(submitBy + EVAL);
        vm.prank(evaluator);
        arbiter.verdictScheduled(p, 0xF, 4, 4, keccak256("r"));
        vm.warp(block.timestamp + 10 minutes);
        vm.prank(payer);
        arbiter.challenge(p, keccak256("c"));
        vm.warp(block.timestamp + 1 days + 1);
        arbiter.resolveStaleDispute(p);
        assertEq(usdc.balanceOf(receiver), 10 * U + AMOUNT, "captured before authorizationExpiry");
    }

    // ---------------- invariants (fuzzed) ----------------

    /// I2: no path calls ESCROW.refund — the refund selector is not in the arbiter's runtime bytecode.
    function test_I2_NoRefundSelectorInBytecode() public view {
        string memory pi =
            "(address,address,address,address,uint120,uint48,uint48,uint48,uint16,uint16,address,uint256)";
        bytes4 refundSel = bytes4(keccak256(abi.encodePacked("refund(", pi, ",uint256,address,bytes)")));
        bytes4 captureSel = bytes4(keccak256(abi.encodePacked("capture(", pi, ",uint256,uint256,address)")));
        assertEq(captureSel, IAuthCaptureEscrow.capture.selector);
        assertTrue(_hasPush4(address(arbiter).code, captureSel), "positive control: capture selector present");
        assertFalse(_hasPush4(address(arbiter).code, refundSel), "refund selector absent");
    }

    function _hasPush4(bytes memory code, bytes4 sel) internal pure returns (bool) {
        for (uint256 i = 0; i + 4 < code.length; i++) {
            if (code[i] == 0x63 && bytes4(bytes.concat(code[i + 1], code[i + 2], code[i + 3], code[i + 4])) == sel) {
                return true;
            }
        }
        return false;
    }

    /// I1/I3/I4/I6 over random lifecycle paths. path: 0 finalize, 1 timeout, 2 voidNoSubmit,
    /// 3 challenge+rule, 4 challenge+stale, 5 expiry+reclaim+finalize.
    /// forge-config: default.fuzz.runs = 10000
    function testFuzz_Invariants_AllPaths(uint8 path, uint16 mask, uint16 ruleIdx) public {
        path = uint8(bound(path, 0, 5));
        mask = uint16(bound(mask, 0, 15));
        uint256 payer0 = usdc.balanceOf(payer);
        uint256 recv0 = usdc.balanceOf(receiver);
        (IAuthCaptureEscrow.PaymentInfo memory p, Arb.Terms memory t) = _payment(arbiter, 1);
        bytes32 h = _authorize(arbiter, p);
        vm.prank(evaluator);
        arbiter.bindTerms(p, t, 1);
        if (path == 2) {
            vm.warp(submitBy + 1);
            arbiter.voidNoSubmit(p);
        } else {
            vm.prank(receiver);
            arbiter.submit(p, keccak256("d"));
            if (path == 1) {
                vm.warp(block.timestamp + EVAL + 1);
                arbiter.timeoutRelease(p);
            } else {
                uint8 rp = PayoutScheduleLib.requiredPassFromMask(mask, 4);
                vm.prank(evaluator);
                arbiter.verdictScheduled(p, mask, 4, rp, keccak256("r"));
                if (path == 0) {
                    vm.warp(block.timestamp + 10 minutes + 1);
                    arbiter.finalize(p);
                } else if (path == 3 || path == 4) {
                    vm.prank(payer);
                    arbiter.challenge(p, keccak256("c"));
                    if (path == 3) {
                        arb.giveRuling(1, PayoutScheduleLib.entryAt(JOB2_TABLE, uint8(ruleIdx % 5)));
                    } else {
                        vm.warp(block.timestamp + 1 days + 1);
                        arbiter.resolveStaleDispute(p);
                    }
                } else {
                    vm.warp(authExp);
                    vm.prank(payer);
                    acEscrow.reclaim(_vendor(p)); // I6
                    arbiter.finalize(p);
                }
            }
        }
        // I1: payment conservation. Non-payment flows (challenge bond/fee, slash shares) are added back.
        (, uint120 held, uint120 captured) = escrow.paymentState(h);
        assertEq(held, 0);
        int256 payerNet = int256(payer0) - int256(usdc.balanceOf(payer)) + _payerExtras(path, h);
        assertEq(payerNet, int256(uint256(captured)), "payer net == captured");
        assertEq(
            usdc.balanceOf(receiver) - recv0 - _receiverExtras(path), captured, "receiver got captured, fee 0 (I4)"
        );
        assertLe(captured, AMOUNT);
        _assertNoDust(arbiter);
        assertEq(registry.evaluatorInfo(evaluator).openJobs, 0);
    }

    /// Signed non-payment token flow to the payer (only path 3 has one: payer is the challenger).
    function _payerExtras(uint8 path, bytes32 h) internal view returns (int256) {
        if (path != 3) return 0;
        Arb.Payment memory rec = arbiter.getPayment(h);
        uint16 v = PayoutScheduleLib.entryAt(JOB2_TABLE, PayoutScheduleLib.requiredPassFromMask(rec.passMask, 4));
        uint16 r = rec.payoutBps;
        bool overturned = (r > v ? r - v : v - r) > 2000;
        // overturned: bond back + fee reimbursed from stake + harmed share of the 0.5 slash; upheld: loses bond + fee
        return overturned ? int256((2 * U * 2500) / 10_000 / 2) : -int256(BOND + ARB_FEE);
    }

    function _receiverExtras(uint8 path) internal view returns (uint256) {
        if (path == 1) return (2 * U * 1000) / 10_000 / 2; // harmed share of missed-verdict slash
        return 0;
    }
}
