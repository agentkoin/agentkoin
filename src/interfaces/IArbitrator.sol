// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title IArbitrator
/// @notice Minimal external-arbitrator interface. Stub for a future Kleros (ERC-792) or UMA
///         (Optimistic Oracle) adapter. The arbitrator MUST later call
///         IArbitrable(escrow).rule(jobId, payoutBps) exactly once per dispute.
interface IArbitrator {
    /// @param jobId Escrow job id.
    /// @param challenger Address that posted the challenge bond.
    /// @param verdictPayoutBps Payout to provider under the challenged verdict (0..10000).
    /// @param reasonHash Hash of off-chain challenge evidence.
    /// @return disputeId Arbitrator-side identifier.
    function requestRuling(uint256 jobId, address challenger, uint16 verdictPayoutBps, bytes32 reasonHash)
        external
        returns (uint256 disputeId);
}

/// @title IArbitrable
/// @notice Callback implemented by the escrow.
interface IArbitrable {
    /// @param jobId Escrow job id.
    /// @param payoutBps Final payout to provider in basis points (0 = full refund to client, 10000 = full payment).
    function rule(uint256 jobId, uint16 payoutBps) external;
}
