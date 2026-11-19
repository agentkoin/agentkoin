// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockUSDC} from "../../src/mocks/MockUSDC.sol";
import {EvaluatorRegistry} from "../../src/EvaluatorRegistry.sol";
import {IEvaluatorRegistry} from "../../src/interfaces/IEvaluatorRegistry.sol";
import {PayoutScheduleLib} from "../../src/PayoutScheduleLib.sol";
import {IAuthCaptureEscrow} from "../../src/arbiter/IAuthCaptureEscrow.sol";
import {AgentKoinAuthCaptureArbiter} from "../../src/arbiter/AgentKoinAuthCaptureArbiter.sol";
import {AuthCaptureEscrow} from "./vendor/commerce-payments/src/AuthCaptureEscrow.sol";
import {ERC3009PaymentCollector} from "./vendor/commerce-payments/src/collectors/ERC3009PaymentCollector.sol";
import {ArbiterTestBase} from "./ArbiterTestLib.sol";

/// Unit tests: real (vendored, unmodified) Base commerce-payments AuthCaptureEscrow v1.1 +
/// ERC3009PaymentCollector, MockUSDC (EIP-3009), real EvaluatorRegistry.
contract AuthCaptureArbiterTest is ArbiterTestBase {
    uint256 constant U = 1e6;
    uint120 constant AMOUNT = 50e6;
    uint16 constant MISSED_BPS = 1000; // 10% of minStake

    MockUSDC usdc;
    AuthCaptureEscrow acEscrow;
    IAuthCaptureEscrow escrow;
    ERC3009PaymentCollector collector;
    EvaluatorRegistry registry;
    AgentKoinAuthCaptureArbiter arbiter;

    uint256 payerKey = 0xA11CE;
    address payer;
    address receiver = makeAddr("receiver");
    address evaluator = makeAddr("evaluator");
    address facilitator = makeAddr("facilitator");
    address outsider = makeAddr("outsider");
    address treasury = makeAddr("treasury");
    address owner = makeAddr("owner");

    uint48 preExp;
    uint48 authExp;
    uint48 acceptDl;
    uint48 verdictDl;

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
                minStake: 100 * U,
                unbondingPeriod: 7 days,
                exposureMultiplier: 5,
                slashHarmedShareBps: 5000,
                treasury: treasury
            }),
            owner,
            new address[](0),
            0 // slasher timelock 0 in unit tests only
        );
        arbiter =
            new AgentKoinAuthCaptureArbiter(escrow, IEvaluatorRegistry(address(registry)), address(usdc), MISSED_BPS);
        vm.prank(owner);
        registry.proposeSlasher(address(arbiter), true);
        registry.executeSlasher(address(arbiter));

        usdc.mint(payer, 1_000 * U);
        usdc.mint(evaluator, 100 * U);
        vm.startPrank(evaluator);
        usdc.approve(address(registry), type(uint256).max);
        registry.stake(100 * U);
        vm.stopPrank();

        preExp = uint48(block.timestamp + 1 hours);
        acceptDl = uint48(block.timestamp + 2 hours);
        verdictDl = uint48(block.timestamp + 1 days);
        authExp = uint48(block.timestamp + 2 days);
    }

    // ---------------- helpers ----------------

    function _newPayment(uint8 requiredTotal, uint256 nonce)
        internal
        view
        returns (IAuthCaptureEscrow.PaymentInfo memory p, AgentKoinAuthCaptureArbiter.Terms memory t)
    {
        t = _terms(evaluator, requiredTotal, acceptDl, verdictDl, nonce);
        p = _paymentInfo(arbiter, payer, receiver, address(usdc), AMOUNT, preExp, authExp, t);
    }

    function _authorize(IAuthCaptureEscrow.PaymentInfo memory p) internal {
        bytes memory sig = _sign3009(escrow, address(usdc), payerKey, address(collector), p);
        vm.prank(facilitator); // permissionless collect wrapper, as an x402 facilitator relays it
        arbiter.authorize(p, p.maxAmount, address(collector), sig);
    }

    function _authorizeAndAccept(uint8 requiredTotal)
        internal
        returns (IAuthCaptureEscrow.PaymentInfo memory p, AgentKoinAuthCaptureArbiter.Terms memory t, bytes32 h)
    {
        (p, t) = _newPayment(requiredTotal, 1);
        _authorize(p);
        vm.prank(evaluator);
        arbiter.accept(p, t);
        h = escrow.getHash(p);
    }

    function _capturable(bytes32 h) internal view returns (uint120 c, uint120 r) {
        (, c, r) = escrow.paymentState(h);
    }

    // ---------------- collect ----------------

    function test_Authorize_PermissionlessForward_HoldsInEscrow() public {
        (IAuthCaptureEscrow.PaymentInfo memory p,) = _newPayment(3, 1);
        _authorize(p);
        bytes32 h = escrow.getHash(p);
        (uint120 c, uint120 r) = _capturable(h);
        assertEq(c, AMOUNT);
        assertEq(r, 0);
        assertEq(usdc.balanceOf(payer), 1_000 * U - AMOUNT);
        assertEq(usdc.balanceOf(acEscrow.getTokenStore(address(arbiter))), AMOUNT);
        assertEq(usdc.balanceOf(address(arbiter)), 0, "arbiter never custodies funds");
    }

    function test_Charge_AlwaysReverts() public {
        (IAuthCaptureEscrow.PaymentInfo memory p,) = _newPayment(3, 1);
        vm.expectRevert(AgentKoinAuthCaptureArbiter.ChargeNotSupported.selector);
        arbiter.charge(p, AMOUNT, address(collector), "", 0, address(0));
    }

    function test_Authorize_RejectsWrongOperatorTokenAndFeeReceiver() public {
        (IAuthCaptureEscrow.PaymentInfo memory p,) = _newPayment(3, 1);
        p.operator = outsider;
        vm.expectRevert(abi.encodeWithSelector(AgentKoinAuthCaptureArbiter.WrongOperator.selector, outsider));
        arbiter.authorize(p, AMOUNT, address(collector), "");

        (p,) = _newPayment(3, 1);
        p.token = address(0xBEEF);
        vm.expectRevert(abi.encodeWithSelector(AgentKoinAuthCaptureArbiter.WrongToken.selector, address(0xBEEF)));
        arbiter.authorize(p, AMOUNT, address(collector), "");

        (p,) = _newPayment(3, 1);
        p.maxFeeBps = 100;
        vm.expectRevert(AgentKoinAuthCaptureArbiter.FeeReceiverRequired.selector);
        arbiter.authorize(p, AMOUNT, address(collector), "");
    }

    // ---------------- verdicts ----------------

    function test_PassVerdict_CapturesToReceiver() public {
        (IAuthCaptureEscrow.PaymentInfo memory p,, bytes32 h) = _authorizeAndAccept(3);
        assertEq(registry.evaluatorInfo(evaluator).exposure, AMOUNT);

        vm.prank(evaluator);
        arbiter.verdict(p, 0x7, 3, 3, keccak256("receipt"));

        assertEq(usdc.balanceOf(receiver), AMOUNT);
        assertEq(usdc.balanceOf(payer), 1_000 * U - AMOUNT);
        (uint120 c, uint120 r) = _capturable(h);
        assertEq(c, 0);
        assertEq(r, AMOUNT);
        AgentKoinAuthCaptureArbiter.Case memory k = arbiter.getCase(h);
        assertEq(uint8(k.state), uint8(AgentKoinAuthCaptureArbiter.State.Settled));
        assertEq(k.payoutBps, 10_000);
        assertEq(registry.evaluatorInfo(evaluator).exposure, 0);
        assertEq(registry.evaluatorInfo(evaluator).openJobs, 0);
        assertEq(registry.stakeOf(evaluator), 100 * U, "no slash on a verdict");
    }

    function test_FailVerdict_VoidsToPayer() public {
        (IAuthCaptureEscrow.PaymentInfo memory p,, bytes32 h) = _authorizeAndAccept(3);
        vm.prank(evaluator);
        arbiter.verdict(p, 0x5, 3, 2, keccak256("receipt")); // criterion 2 failed
        assertEq(usdc.balanceOf(payer), 1_000 * U);
        assertEq(usdc.balanceOf(receiver), 0);
        (uint120 c, uint120 r) = _capturable(h);
        assertEq(c, 0);
        assertEq(r, 0);
        assertEq(arbiter.getCase(h).payoutBps, 0);
    }

    /// AD-014 amendment: `error` is not `pass`. Build the mask from a result list with an error row.
    function test_ErrorVerdict_CountsAsNotPass_Voids() public {
        (IAuthCaptureEscrow.PaymentInfo memory p,, bytes32 h) = _authorizeAndAccept(3);
        bool[] memory req = new bool[](3);
        req[0] = req[1] = req[2] = true;
        PayoutScheduleLib.CriterionResult[] memory res = new PayoutScheduleLib.CriterionResult[](3);
        res[0] = PayoutScheduleLib.CriterionResult.Pass;
        res[1] = PayoutScheduleLib.CriterionResult.Error;
        res[2] = PayoutScheduleLib.CriterionResult.Pass;
        (uint8 rp, uint8 rt, uint16 mask) = PayoutScheduleLib.requiredCounts(req, res);
        assertEq(rp, 2);
        assertEq(rt, 3);
        vm.prank(evaluator);
        arbiter.verdict(p, mask, rt, rp, keccak256("receipt-with-error"));
        assertEq(usdc.balanceOf(payer), 1_000 * U);
        assertEq(usdc.balanceOf(receiver), 0);
        assertEq(uint8(arbiter.getCase(h).state), uint8(AgentKoinAuthCaptureArbiter.State.Settled));
    }

    function test_VerdictPayout_PartialCaptureThenVoid() public {
        (IAuthCaptureEscrow.PaymentInfo memory p,, bytes32 h) = _authorizeAndAccept(3);
        vm.prank(evaluator);
        arbiter.verdictPayout(p, 6000, keccak256("partial"));
        assertEq(usdc.balanceOf(receiver), 30e6);
        assertEq(usdc.balanceOf(payer), 1_000 * U - 30e6);
        (uint120 c, uint120 r) = _capturable(h);
        assertEq(c, 0);
        assertEq(r, 30e6);
    }

    function test_PayerSignedMinFee_GoesToFeeReceiver_AgentKoinTakesZero() public {
        address feeTo = makeAddr("feeTo");
        AgentKoinAuthCaptureArbiter.Terms memory t = _terms(evaluator, 1, acceptDl, verdictDl, 7);
        IAuthCaptureEscrow.PaymentInfo memory p =
            _paymentInfo(arbiter, payer, receiver, address(usdc), AMOUNT, preExp, authExp, t);
        p.minFeeBps = 100;
        p.maxFeeBps = 100;
        p.feeReceiver = feeTo;
        _authorize(p);
        vm.prank(evaluator);
        arbiter.accept(p, t);
        vm.prank(evaluator);
        arbiter.verdict(p, 0x1, 1, 1, keccak256("ok"));
        assertEq(usdc.balanceOf(feeTo), 0.5e6);
        assertEq(usdc.balanceOf(receiver), AMOUNT - 0.5e6);
        assertEq(usdc.balanceOf(address(arbiter)), 0);
    }

    function test_Verdict_RejectsBadCounts() public {
        (IAuthCaptureEscrow.PaymentInfo memory p,,) = _authorizeAndAccept(3);
        vm.startPrank(evaluator);
        vm.expectRevert(AgentKoinAuthCaptureArbiter.RequiredTotalMismatch.selector);
        arbiter.verdict(p, 0x3, 2, 2, keccak256("r"));
        vm.expectRevert(AgentKoinAuthCaptureArbiter.InvalidPassMask.selector);
        arbiter.verdict(p, 0xF, 3, 3, keccak256("r"));
        vm.expectRevert(AgentKoinAuthCaptureArbiter.RequiredPassMismatch.selector);
        arbiter.verdict(p, 0x3, 3, 3, keccak256("r")); // claims 3 passes, mask has 2
        vm.expectRevert(AgentKoinAuthCaptureArbiter.ZeroHash.selector);
        arbiter.verdict(p, 0x7, 3, 3, bytes32(0));
        vm.expectRevert(AgentKoinAuthCaptureArbiter.InvalidPayout.selector);
        arbiter.verdictPayout(p, 10_001, keccak256("r"));
        vm.stopPrank();
    }

    function test_Verdict_OnlyOnce() public {
        (IAuthCaptureEscrow.PaymentInfo memory p,,) = _authorizeAndAccept(3);
        vm.startPrank(evaluator);
        arbiter.verdict(p, 0x7, 3, 3, keccak256("r"));
        vm.expectRevert(
            abi.encodeWithSelector(
                AgentKoinAuthCaptureArbiter.WrongState.selector, AgentKoinAuthCaptureArbiter.State.Settled
            )
        );
        arbiter.verdict(p, 0x0, 3, 0, keccak256("r2"));
        vm.stopPrank();
    }

    // ---------------- timeout / liveness ----------------

    function test_Timeout_SlashesEvaluator_VoidsToPayer() public {
        (IAuthCaptureEscrow.PaymentInfo memory p,, bytes32 h) = _authorizeAndAccept(3);

        vm.prank(outsider);
        vm.expectRevert(AgentKoinAuthCaptureArbiter.VerdictWindowOpen.selector);
        arbiter.timeout(p);

        vm.warp(verdictDl + 1);
        vm.prank(evaluator);
        vm.expectRevert(AgentKoinAuthCaptureArbiter.VerdictWindowClosed.selector);
        arbiter.verdict(p, 0x7, 3, 3, keccak256("late"));

        vm.prank(outsider); // anyone
        arbiter.timeout(p);

        uint256 slash = (100 * U * MISSED_BPS) / 10_000; // 10e6
        assertEq(registry.stakeOf(evaluator), 100 * U - slash);
        assertEq(usdc.balanceOf(receiver), slash / 2, "harmed party = receiver (E-12)");
        assertEq(usdc.balanceOf(treasury), slash / 2);
        assertEq(usdc.balanceOf(payer), 1_000 * U, "payer made whole by void");
        (uint120 c,) = _capturable(h);
        assertEq(c, 0);
        assertEq(registry.evaluatorInfo(evaluator).exposure, 0);
        assertEq(registry.evaluatorInfo(evaluator).openJobs, 0);
        assertEq(uint8(arbiter.getCase(h).state), uint8(AgentKoinAuthCaptureArbiter.State.TimedOut));

        vm.expectRevert(
            abi.encodeWithSelector(
                AgentKoinAuthCaptureArbiter.WrongState.selector, AgentKoinAuthCaptureArbiter.State.TimedOut
            )
        );
        arbiter.timeout(p);
    }

    function test_Timeout_AfterPayerReclaim_StillSlashesAndReleases() public {
        (IAuthCaptureEscrow.PaymentInfo memory p,, bytes32 h) = _authorizeAndAccept(3);
        vm.warp(authExp);
        vm.prank(payer);
        acEscrow.reclaim(_toVendor(p));
        assertEq(usdc.balanceOf(payer), 1_000 * U);
        arbiter.timeout(p);
        assertEq(registry.stakeOf(evaluator), 90 * U);
        assertEq(registry.evaluatorInfo(evaluator).openJobs, 0);
        (uint120 c,) = _capturable(h);
        assertEq(c, 0);
    }

    function test_VoidUnaccepted_AfterAcceptDeadline_NoSlash() public {
        (IAuthCaptureEscrow.PaymentInfo memory p, AgentKoinAuthCaptureArbiter.Terms memory t) = _newPayment(3, 1);
        _authorize(p);
        vm.expectRevert(AgentKoinAuthCaptureArbiter.AcceptWindowOpen.selector);
        arbiter.voidUnaccepted(p, t);

        vm.warp(acceptDl + 1);
        vm.prank(evaluator);
        vm.expectRevert(AgentKoinAuthCaptureArbiter.AcceptWindowClosed.selector);
        arbiter.accept(p, t);

        vm.prank(outsider);
        arbiter.voidUnaccepted(p, t);
        assertEq(usdc.balanceOf(payer), 1_000 * U);
        assertEq(registry.stakeOf(evaluator), 100 * U);
        assertEq(uint8(arbiter.getCase(escrow.getHash(p)).state), uint8(AgentKoinAuthCaptureArbiter.State.Unaccepted));
    }

    // ---------------- access control ----------------

    function test_Unauthorized_AcceptVerdictAndDirectEscrowCalls() public {
        (IAuthCaptureEscrow.PaymentInfo memory p, AgentKoinAuthCaptureArbiter.Terms memory t) = _newPayment(3, 1);
        _authorize(p);

        vm.prank(outsider);
        vm.expectRevert(AgentKoinAuthCaptureArbiter.Unauthorized.selector);
        arbiter.accept(p, t);

        // outsider names itself as evaluator: salt commitment no longer matches
        AgentKoinAuthCaptureArbiter.Terms memory forged = _terms(outsider, 3, acceptDl, verdictDl, 1);
        vm.prank(outsider);
        vm.expectRevert(AgentKoinAuthCaptureArbiter.TermsMismatch.selector);
        arbiter.accept(p, forged);

        vm.prank(evaluator);
        arbiter.accept(p, t);

        vm.startPrank(outsider);
        vm.expectRevert(AgentKoinAuthCaptureArbiter.Unauthorized.selector);
        arbiter.verdict(p, 0x7, 3, 3, keccak256("r"));
        vm.expectRevert(AgentKoinAuthCaptureArbiter.Unauthorized.selector);
        arbiter.verdictPayout(p, 10_000, keccak256("r"));
        vm.stopPrank();

        // Nobody but the operator contract can move held funds on the escrow.
        AuthCaptureEscrow.PaymentInfo memory vp = _toVendor(p);
        vm.prank(receiver);
        vm.expectRevert(abi.encodeWithSelector(AuthCaptureEscrow.InvalidSender.selector, receiver, address(arbiter)));
        acEscrow.capture(vp, AMOUNT, 0, address(0));
        vm.prank(evaluator);
        vm.expectRevert(abi.encodeWithSelector(AuthCaptureEscrow.InvalidSender.selector, evaluator, address(arbiter)));
        acEscrow.void(vp);
    }

    function test_Accept_Rejects_InactiveEvaluator_ExposureCap_NotSlasher_BadTerms() public {
        // inactive (unstaked) evaluator named in terms
        address lazy = makeAddr("lazy");
        AgentKoinAuthCaptureArbiter.Terms memory t = _terms(lazy, 3, acceptDl, verdictDl, 11);
        IAuthCaptureEscrow.PaymentInfo memory p =
            _paymentInfo(arbiter, payer, receiver, address(usdc), AMOUNT, preExp, authExp, t);
        _authorize(p);
        vm.prank(lazy);
        vm.expectRevert(abi.encodeWithSelector(EvaluatorRegistry.EvaluatorNotActive.selector, lazy));
        arbiter.accept(p, t);

        // exposure cap: 100e6 stake * 5 = 500e6 < 600e6
        usdc.mint(payer, 1_000 * U);
        t = _terms(evaluator, 3, acceptDl, verdictDl, 12);
        p = _paymentInfo(arbiter, payer, receiver, address(usdc), 600e6, preExp, authExp, t);
        _authorize(p);
        vm.prank(evaluator);
        vm.expectRevert(abi.encodeWithSelector(EvaluatorRegistry.ExposureCapExceeded.selector, 600e6, 500e6));
        arbiter.accept(p, t);

        // verdictDeadline must be strictly before authorizationExpiry (capture needs now < authExp)
        t = _terms(evaluator, 3, acceptDl, authExp, 13);
        p = _paymentInfo(arbiter, payer, receiver, address(usdc), AMOUNT, preExp, authExp, t);
        vm.prank(evaluator);
        vm.expectRevert(AgentKoinAuthCaptureArbiter.InvalidTerms.selector);
        arbiter.accept(p, t);

        // accept before any hold exists
        t = _terms(evaluator, 3, acceptDl, verdictDl, 14);
        p = _paymentInfo(arbiter, payer, receiver, address(usdc), AMOUNT, preExp, authExp, t);
        bytes32 unheld = escrow.getHash(p);
        vm.prank(evaluator);
        vm.expectRevert(abi.encodeWithSelector(AgentKoinAuthCaptureArbiter.NotAuthorized.selector, unheld));
        arbiter.accept(p, t);

        // slashing hook: an arbiter that is not an authorised registry slasher cannot open cases
        AgentKoinAuthCaptureArbiter rogue =
            new AgentKoinAuthCaptureArbiter(escrow, IEvaluatorRegistry(address(registry)), address(usdc), MISSED_BPS);
        t = _terms(evaluator, 3, acceptDl, verdictDl, 15);
        p = _paymentInfo(rogue, payer, receiver, address(usdc), AMOUNT, preExp, authExp, t);
        bytes memory sig = _sign3009(escrow, address(usdc), payerKey, address(collector), p);
        rogue.authorize(p, AMOUNT, address(collector), sig);
        vm.prank(evaluator);
        vm.expectRevert(EvaluatorRegistry.NotSlasher.selector);
        rogue.accept(p, t);
    }

    // ---------------- fuzz ----------------

    function testFuzz_VerdictPayout_ConservesFunds(uint16 bps, uint120 amount) public {
        bps = uint16(bound(bps, 0, 10_000));
        amount = uint120(bound(amount, 1, 500e6));
        AgentKoinAuthCaptureArbiter.Terms memory t = _terms(evaluator, 2, acceptDl, verdictDl, 99);
        IAuthCaptureEscrow.PaymentInfo memory p =
            _paymentInfo(arbiter, payer, receiver, address(usdc), amount, preExp, authExp, t);
        _authorize(p);
        vm.prank(evaluator);
        arbiter.accept(p, t);
        vm.prank(evaluator);
        arbiter.verdictPayout(p, bps, keccak256("f"));
        uint256 expected = (uint256(amount) * bps) / 10_000;
        assertEq(usdc.balanceOf(receiver), expected);
        assertEq(usdc.balanceOf(payer), 1_000 * U - expected);
        assertEq(usdc.balanceOf(acEscrow.getTokenStore(address(arbiter))), 0);
        assertEq(registry.evaluatorInfo(evaluator).exposure, 0);
    }

    function _toVendor(IAuthCaptureEscrow.PaymentInfo memory p)
        internal
        pure
        returns (AuthCaptureEscrow.PaymentInfo memory v)
    {
        v = abi.decode(abi.encode(p), (AuthCaptureEscrow.PaymentInfo));
    }
}
