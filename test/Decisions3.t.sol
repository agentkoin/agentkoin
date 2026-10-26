// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BaseTest} from "./Base.t.sol";
import {EscrowDepositRoute, EscrowDepositRouteFactory} from "../src/EscrowDepositRoute.sol";
import {Defaults} from "../script/Defaults.sol";

/// Round-3 research decisions on deposit routes: A-1c (refund first; only unattributable excess
/// is sweepable). A-1d is in Decisions2.t.sol; E-1c / E-1d adapter tests are in Adapter.t.sol.
contract Decisions3Test is BaseTest {
    EscrowDepositRouteFactory internal f;
    address internal payer;
    uint256 internal pk;
    uint256 internal nonceN;

    function setUp() public override {
        super.setUp();
        f = new EscrowDepositRouteFactory(usdc, address(escrow), Defaults.ROUTE_SWEEP_DELAY, treasury);
        (payer, pk) = makeAddrAndKey("payer");
        usdc.mint(payer, 100 * USDC);
    }

    function _offer() internal view returns (EscrowDepositRouteFactory.Offer memory) {
        return EscrowDepositRouteFactory.Offer({
            provider: provider, evaluator: evaluator, amount: 2 * USDC, deadlineSeconds: 1 days, specHash: SPEC
        });
    }

    function _sign(address to, uint256 value, uint256 vb, bytes32 nonce) internal view returns (bytes memory) {
        bytes32 sh = keccak256(abi.encode(usdc.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(), payer, to, value, 0, vb, nonce));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", usdc.DOMAIN_SEPARATOR(), sh));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    struct Auth {
        uint256 value;
        uint256 vb;
        bytes32 nonce;
        bytes sig;
    }

    /// payer's authorization executed directly on the token (front-run / third-party facilitator)
    function _frontRun(address route, uint256 value) internal returns (Auth memory a) {
        a = Auth(value, block.timestamp + 1 hours, bytes32(++nonceN), "");
        a.sig = _sign(route, value, a.vb, a.nonce);
        usdc.transferWithAuthorization(payer, route, value, 0, a.vb, a.nonce, a.sig);
    }

    function test_A1c_Refund_ReturnsAttributableFundsToPayer() public {
        EscrowDepositRoute r = EscrowDepositRoute(f.deploy(_offer()));
        Auth memory a = _frontRun(address(r), 2 * USDC);
        uint256 p0 = usdc.balanceOf(payer);
        vm.expectEmit(true, true, true, true, address(r));
        emit EscrowDepositRoute.DepositRefunded(payer, a.nonce, 2 * USDC);
        vm.prank(outsider); // permissionless (keeper)
        r.refund(payer, a.value, 0, a.vb, a.nonce, a.sig);
        assertEq(usdc.balanceOf(payer) - p0, 2 * USDC);
        assertEq(usdc.balanceOf(address(r)), 0);
        assertTrue(r.settled(payer, a.nonce));
        vm.expectRevert(EscrowDepositRoute.AlreadySettled.selector);
        r.refund(payer, a.value, 0, a.vb, a.nonce, a.sig);
        vm.expectRevert(EscrowDepositRoute.AlreadySettled.selector);
        f.settle(_offer(), payer, a.value, 0, a.vb, a.nonce, a.sig);
    }

    /// A front-run payment with the wrong amount (settle rejects it) is still attributable.
    function test_A1c_Refund_WrongValueDeposit() public {
        EscrowDepositRoute r = EscrowDepositRoute(f.deploy(_offer()));
        Auth memory a = _frontRun(address(r), 5 * USDC);
        vm.expectRevert(abi.encodeWithSelector(EscrowDepositRoute.WrongValue.selector, 5 * USDC, 2 * USDC));
        f.settle(_offer(), payer, a.value, 0, a.vb, a.nonce, a.sig);
        uint256 p0 = usdc.balanceOf(payer);
        r.refund(payer, a.value, 0, a.vb, a.nonce, a.sig);
        assertEq(usdc.balanceOf(payer) - p0, 5 * USDC);
    }

    function test_A1c_Refund_Guards() public {
        EscrowDepositRoute r = EscrowDepositRoute(f.deploy(_offer()));
        // authorization never executed
        uint256 vb = block.timestamp + 1 hours;
        bytes32 n = bytes32(uint256(999));
        bytes memory sig = _sign(address(r), 2 * USDC, vb, n);
        vm.expectRevert(EscrowDepositRoute.AuthorizationNotUsed.selector);
        r.refund(payer, 2 * USDC, 0, vb, n, sig);
        // executed, but a different value claimed => signature does not match
        Auth memory a = _frontRun(address(r), 2 * USDC);
        vm.expectRevert(EscrowDepositRoute.InvalidSignature.selector);
        r.refund(payer, 3 * USDC, 0, a.vb, a.nonce, a.sig);
        // after a settle, no refund
        f.settle(_offer(), payer, a.value, 0, a.vb, a.nonce, a.sig);
        vm.expectRevert(EscrowDepositRoute.AlreadySettled.selector);
        r.refund(payer, a.value, 0, a.vb, a.nonce, a.sig);
    }

    /// Refund first: snapshot = stray 1 + attributable P 2. A second payer's N (2) arrives after the
    /// snapshot. P is refunded during the delay. The sweep takes only the stray; N stays settleable.
    function test_A1c_RefundFirst_OnlyUnattributableExcessSwept() public {
        EscrowDepositRouteFactory.Offer memory o = _offer();
        EscrowDepositRoute r = EscrowDepositRoute(f.deploy(o));
        Auth memory p = _frontRun(address(r), 2 * USDC);
        usdc.mint(address(r), 1 * USDC); // unattributable stray
        r.startSweep();
        assertEq(r.sweepAmount(), 3 * USDC);
        Auth memory nAuth = _frontRun(address(r), 2 * USDC); // after the snapshot
        r.refund(payer, p.value, 0, p.vb, p.nonce, p.sig);
        assertEq(r.sweepAmount(), 1 * USDC);
        vm.warp(block.timestamp + 30 days);
        uint256 t0 = usdc.balanceOf(treasury);
        assertEq(r.sweep(), 1 * USDC);
        assertEq(usdc.balanceOf(treasury) - t0, 1 * USDC);
        assertEq(usdc.balanceOf(address(r)), 2 * USDC, "post-snapshot payer's funds untouched");
        (, uint256 jobId) = f.settle(o, payer, nAuth.value, 0, nAuth.vb, nAuth.nonce, nAuth.sig);
        assertEq(escrow.getJob(jobId).client, payer);
        assertEq(usdc.balanceOf(address(r)), 0);
    }

    /// Deduction is conservative: a post-snapshot deposit that leaves also shrinks the sweep
    /// (never below zero); the stray then needs a new sweep cycle.
    function test_A1c_Deduction_Conservative_NoUnderflow() public {
        EscrowDepositRoute r = EscrowDepositRoute(f.deploy(_offer()));
        usdc.mint(address(r), 1 * USDC);
        r.startSweep();
        Auth memory a = _frontRun(address(r), 2 * USDC);
        r.refund(payer, a.value, 0, a.vb, a.nonce, a.sig);
        assertEq(r.sweepAmount(), 0);
        vm.warp(block.timestamp + 30 days);
        assertEq(r.sweep(), 0);
        assertEq(usdc.balanceOf(address(r)), 1 * USDC);
        r.startSweep();
        assertEq(r.sweepAmount(), 1 * USDC);
    }

    /// Residual limit (documented, A-1c): an attributable payment included in a snapshot and never
    /// presented during the delay is swept, and its later settle/refund fails for lack of funds.
    function test_A1c_Limit_UnpresentedPaymentIsSwept() public {
        EscrowDepositRoute r = EscrowDepositRoute(f.deploy(_offer()));
        Auth memory a = _frontRun(address(r), 2 * USDC);
        r.startSweep();
        vm.warp(block.timestamp + 30 days);
        assertEq(r.sweep(), 2 * USDC);
        vm.expectRevert(EscrowDepositRoute.InsufficientRouteBalance.selector);
        r.refund(payer, a.value, 0, a.vb, a.nonce, a.sig);
    }

    /// KNOWN ISSUE found this round (pre-existing in the A-1 front-run path; see SECURITY-NOTES):
    /// EIP-3009 only records that (from, nonce) was used, not which struct. A payer can sign two
    /// authorizations with the same nonce, execute the cheap one elsewhere, and present the other
    /// (to = route) to claim funds that belong to someone else in the route.
    function test_KnownIssue_SameNonceDoubleSign_ClaimsOthersFunds() public {
        EscrowDepositRoute r = EscrowDepositRoute(f.deploy(_offer()));
        usdc.mint(address(r), 2 * USDC); // someone else's unsettled funds / a stray
        uint256 vb = block.timestamp + 1 hours;
        bytes32 n = bytes32(uint256(4242));
        bytes memory cheap = _sign(outsider, 1, vb, n);
        usdc.transferWithAuthorization(payer, outsider, 1, 0, vb, n, cheap); // uses nonce n
        bytes memory claim = _sign(address(r), 2 * USDC, vb, n); // never executed
        uint256 p0 = usdc.balanceOf(payer);
        r.refund(payer, 2 * USDC, 0, vb, n, claim);
        assertEq(usdc.balanceOf(payer) - p0, 2 * USDC, "attacker took 2 USDC it never paid to the route");
    }

    /// Same issue on the pre-existing A-1 front-run settle path: the job is funded with someone
    /// else's route balance, client = attacker, who cancels (not accepted) and is refunded.
    function test_KnownIssue_SameNonceDoubleSign_ViaFrontRunSettle() public {
        EscrowDepositRouteFactory.Offer memory o = _offer();
        EscrowDepositRoute r = EscrowDepositRoute(f.deploy(o));
        usdc.mint(address(r), 2 * USDC);
        uint256 vb = block.timestamp + 1 hours;
        bytes32 n = bytes32(uint256(4343));
        usdc.transferWithAuthorization(payer, outsider, 1, 0, vb, n, _sign(outsider, 1, vb, n));
        (, uint256 jobId) = f.settle(o, payer, 2 * USDC, 0, vb, n, _sign(address(r), 2 * USDC, vb, n));
        uint256 p0 = usdc.balanceOf(payer);
        vm.prank(payer);
        escrow.cancel(jobId);
        assertEq(usdc.balanceOf(payer) - p0, 2 * USDC, "attacker refunded 2 USDC it never paid");
    }
}
