// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {EvaluatorRegistry} from "../../src/EvaluatorRegistry.sol";
import {IEvaluatorRegistry} from "../../src/interfaces/IEvaluatorRegistry.sol";
import {IAuthCaptureEscrow} from "../../src/arbiter/IAuthCaptureEscrow.sol";
import {AgentKoinAuthCaptureArbiter} from "../../src/arbiter/AgentKoinAuthCaptureArbiter.sol";
import {ArbiterTestBase} from "../arbiter/ArbiterTestLib.sol";

/// Local Anvil fork of Base Sepolia (read-only RPC; nothing is broadcast).
///   FORK_BASE_SEPOLIA_RPC=https://sepolia.base.org forge test --match-path test/fork/AuthCaptureArbiterFork.t.sol -vv
/// Uses the LIVE canonical commerce-payments v1.1 AuthCaptureEscrow + ERC3009PaymentCollector, Circle test
/// USDC (real EIP-3009 receiveWithAuthorization), and the live AgentKoin EvaluatorRegistry. The arbiter is
/// deployed only inside the fork; the registry owner is impersonated in the fork for propose/executeSlasher.
/// Keys are anvil defaults (well-known, never funded on a real network).
contract AuthCaptureArbiterForkTest is ArbiterTestBase {
    address constant USDC = 0x036CbD53842c5426634e7929541eC2318f3dCF7e;
    address constant AC_ESCROW = 0xf96815976523E00e65Be8f34cA5e64b4f41EB19c; // commerce-payments v1.1
    address constant ERC3009_COLLECTOR = 0x8612dfdc421f80336cd14E8EF9cb1E765dB5ab88; // v1.1
    address constant REGISTRY = 0x30576DE005df028D1947C56dEcc85a2a5612036a;
    address constant OWNER = 0x78e2C0164A80F3e337AE17e3bA4b8EA2C0Fa488e;

    // anvil default accounts #1 (payer) and #2 (evaluator)
    uint256 constant PAYER_KEY = 0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d;
    address constant EVALUATOR = 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC;

    IAuthCaptureEscrow escrow = IAuthCaptureEscrow(AC_ESCROW);
    EvaluatorRegistry registry = EvaluatorRegistry(REGISTRY);
    AgentKoinAuthCaptureArbiter arbiter;
    address payer;
    address receiver = makeAddr("fork-receiver");
    uint120 constant AMOUNT = 2e6;

    function setUp() public {
        string memory rpc = vm.envOr("FORK_BASE_SEPOLIA_RPC", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(rpc);
        assertEq(block.chainid, 84532);
        assertGt(AC_ESCROW.code.length, 0);
        assertGt(ERC3009_COLLECTOR.code.length, 0);
        assertEq(address(registry.token()), USDC);

        payer = vm.addr(PAYER_KEY);
        arbiter = new AgentKoinAuthCaptureArbiter(escrow, IEvaluatorRegistry(REGISTRY), USDC, 1000);
        vm.prank(OWNER);
        registry.proposeSlasher(address(arbiter), true);
        vm.warp(block.timestamp + registry.slasherTimelock());
        registry.executeSlasher(address(arbiter));
        assertTrue(registry.isSlasher(address(arbiter)));

        uint256 minStake = registry.minStake();
        deal(USDC, payer, 10e6);
        deal(USDC, EVALUATOR, minStake);
        vm.startPrank(EVALUATOR);
        IERC20(USDC).approve(REGISTRY, minStake);
        registry.stake(minStake);
        vm.stopPrank();
        assertTrue(registry.isActive(EVALUATOR));
    }

    function _open(uint256 nonce)
        internal
        returns (IAuthCaptureEscrow.PaymentInfo memory p, bytes32 h, uint48 verdictDl)
    {
        uint48 nowTs = uint48(block.timestamp);
        verdictDl = nowTs + 1 days;
        AgentKoinAuthCaptureArbiter.Terms memory t = _terms(EVALUATOR, 3, nowTs + 1 hours, verdictDl, nonce);
        p = _paymentInfo(arbiter, payer, receiver, USDC, AMOUNT, nowTs + 10 minutes, nowTs + 2 days, t);
        bytes memory sig = _sign3009(escrow, USDC, PAYER_KEY, ERC3009_COLLECTOR, p);
        vm.prank(makeAddr("facilitator"));
        arbiter.authorize(p, AMOUNT, ERC3009_COLLECTOR, sig);
        h = escrow.getHash(p);
        (, uint120 c,) = escrow.paymentState(h);
        assertEq(c, AMOUNT, "held in live AuthCaptureEscrow");
        vm.prank(EVALUATOR);
        arbiter.accept(p, t);
    }

    function testFork_PassVerdict_CapturesOnLiveEscrow() public {
        (IAuthCaptureEscrow.PaymentInfo memory p, bytes32 h,) = _open(1);
        vm.prank(EVALUATOR);
        arbiter.verdict(p, 0x7, 3, 3, keccak256("fork-pass"));
        assertEq(IERC20(USDC).balanceOf(receiver), AMOUNT);
        assertEq(IERC20(USDC).balanceOf(payer), 10e6 - AMOUNT);
        (, uint120 c, uint120 r) = escrow.paymentState(h);
        assertEq(c, 0);
        assertEq(r, AMOUNT);
    }

    function testFork_FailVerdict_VoidsOnLiveEscrow() public {
        (IAuthCaptureEscrow.PaymentInfo memory p,,) = _open(2);
        vm.prank(EVALUATOR);
        arbiter.verdict(p, 0x3, 3, 2, keccak256("fork-fail"));
        assertEq(IERC20(USDC).balanceOf(receiver), 0);
        assertEq(IERC20(USDC).balanceOf(payer), 10e6);
    }

    function testFork_Timeout_SlashesOnLiveRegistry_Voids() public {
        (IAuthCaptureEscrow.PaymentInfo memory p,, uint48 verdictDl) = _open(3);
        uint256 stakeBefore = registry.stakeOf(EVALUATOR);
        vm.warp(verdictDl + 1);
        arbiter.timeout(p);
        uint256 expectedSlash = (registry.minStake() * 1000) / 10_000;
        assertEq(registry.stakeOf(EVALUATOR), stakeBefore - expectedSlash);
        assertEq(IERC20(USDC).balanceOf(payer), 10e6);
        assertGt(IERC20(USDC).balanceOf(receiver), 0, "receiver gets harmed share of slash");
    }
}
