// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BaseTest} from "./Base.t.sol";
import {JobEscrow} from "../src/JobEscrow.sol";
import {EvaluatorRegistry} from "../src/EvaluatorRegistry.sol";

contract EvaluatorRegistryTest is BaseTest {
    function test_Stake_BelowMin_Reverts() public {
        vm.startPrank(evaluator2);
        usdc.approve(address(registry), type(uint256).max);
        vm.expectRevert(abi.encodeWithSelector(EvaluatorRegistry.BelowMinStake.selector, 99 * USDC, 100 * USDC));
        registry.stake(99 * USDC);
        vm.stopPrank();
    }

    function test_Stake_TopUp() public {
        _stake(evaluator, 50 * USDC);
        assertEq(registry.stakeOf(evaluator), 150 * USDC);
        assertEq(registry.availableExposure(evaluator), 750 * USDC);
        assertTrue(registry.isActive(evaluator));
    }

    function test_Unstake_FullCycle() public {
        vm.prank(evaluator);
        registry.requestUnstake();
        assertFalse(registry.isActive(evaluator));
        vm.prank(evaluator);
        vm.expectRevert();
        registry.withdraw();
        vm.warp(block.timestamp + 7 days);
        uint256 b0 = usdc.balanceOf(evaluator);
        vm.prank(evaluator);
        registry.withdraw();
        assertEq(usdc.balanceOf(evaluator) - b0, 100 * USDC);
        assertEq(registry.stakeOf(evaluator), 0);
    }

    function test_Unbonding_CannotBeAssignedOrStake() public {
        vm.prank(evaluator);
        registry.requestUnstake();
        vm.prank(client);
        vm.expectRevert(abi.encodeWithSelector(JobEscrow.EvaluatorNotActive.selector, evaluator));
        escrow.createJob(provider, evaluator, 1, uint64(block.timestamp + 1 days), SPEC);
        vm.prank(evaluator);
        vm.expectRevert(EvaluatorRegistry.AlreadyUnbonding.selector);
        registry.stake(1);
    }

    function test_Unbonding_FundAfterUnstakeRequest_Reverts() public {
        vm.prank(client);
        uint256 id = escrow.createJob(provider, evaluator, 1, uint64(block.timestamp + 1 days), SPEC);
        vm.prank(evaluator);
        registry.requestUnstake();
        vm.prank(client);
        vm.expectRevert(abi.encodeWithSelector(EvaluatorRegistry.EvaluatorNotActive.selector, evaluator));
        escrow.fund(id);
    }

    /// Evaluator starts unbonding with an open job, then misses the verdict: still slashed.
    function test_Unbonding_StillSlashable() public {
        uint256 id = _openAndSubmit(100 * USDC);
        vm.prank(evaluator);
        registry.requestUnstake();
        vm.warp(block.timestamp + 7 days); // unbonding elapsed, but job still open
        vm.prank(evaluator);
        vm.expectRevert(abi.encodeWithSelector(EvaluatorRegistry.HasOpenJobs.selector, 1));
        registry.withdraw();

        escrow.timeoutRelease(id);
        assertEq(registry.stakeOf(evaluator), 90 * USDC);

        uint256 b0 = usdc.balanceOf(evaluator);
        vm.prank(evaluator);
        registry.withdraw();
        assertEq(usdc.balanceOf(evaluator) - b0, 90 * USDC);
    }

    function test_Slash_CappedAtStake() public {
        vm.prank(owner);
        registry.setSlasher(address(this), true);
        uint256 slashed = registry.slash(evaluator, 0, 1_000 * USDC, outsider, 2);
        assertEq(slashed, 100 * USDC);
        assertEq(registry.stakeOf(evaluator), 0);
        assertEq(usdc.balanceOf(outsider), 50 * USDC);
        assertEq(usdc.balanceOf(treasury), 50 * USDC);
        assertFalse(registry.isActive(evaluator));
        assertEq(registry.evaluatorInfo(evaluator).slashedTotal, 100 * USDC);
    }

    function test_SlashedBelowMin_BecomesInactive() public {
        uint256 id = _openAndSubmit(100 * USDC);
        vm.warp(block.timestamp + 25 hours);
        escrow.timeoutRelease(id); // stake 90 < minStake 100
        assertFalse(registry.isActive(evaluator));
        _stake(evaluator, 10 * USDC); // top back up
        assertTrue(registry.isActive(evaluator));
    }

    function test_Config_OnlyOwner_AndValidation() public {
        EvaluatorRegistry.Config memory c = registry.config();
        vm.prank(outsider);
        vm.expectRevert();
        registry.setConfig(c);
        c.slashHarmedShareBps = 10_001;
        vm.prank(owner);
        vm.expectRevert(EvaluatorRegistry.InvalidConfig.selector);
        registry.setConfig(c);
    }
}
