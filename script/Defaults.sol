// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {EvaluatorRegistry} from "../src/EvaluatorRegistry.sol";
import {JobEscrow} from "../src/JobEscrow.sol";

/// @notice v0 default parameters from specs/SPEC-v0.md. Design choices, not data.
///         All are runtime-settable via setConfig() by the owner.
library Defaults {
    function registryConfig(address treasury) internal pure returns (EvaluatorRegistry.Config memory) {
        return EvaluatorRegistry.Config({
            minStake: 100e6, // 100 USDC
            unbondingPeriod: 7 days,
            exposureMultiplier: 5,
            slashHarmedShareBps: 5000, // 50% harmed party / 50% treasury
            treasury: treasury
        });
    }

    function escrowConfig() internal pure returns (JobEscrow.Config memory) {
        return JobEscrow.Config({
            instantThreshold: 1e6, // 1 USDC
            minChallengeBond: 1e6, // 1 USDC
            evalWindow: 24 hours,
            challengeWindow: 48 hours,
            arbitrationTimeout: 30 days, // not in spec: see ASSUMPTIONS E-15
            challengeBondBps: 500, // 5%
            missedVerdictSlashBps: 1000, // 10% of minStake
            wrongVerdictSlashBps: 2500, // 25% of minStake
            materialDiffBps: 2000,
            feeBps: 100, // 1%
            failedChallengeEvaluatorShareBps: 5000, // not in spec: see ASSUMPTIONS E-10
            instantBondCoverBps: 10000 // not in spec: see ASSUMPTIONS E-6
        });
    }
}
