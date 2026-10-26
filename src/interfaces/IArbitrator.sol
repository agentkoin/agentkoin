// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title IArbitrator
/// @notice Minimal external-arbitrator interface. Stub for a future Kleros (ERC-792) or UMA
///         (Optimistic Oracle) adapter. The arbitrator MUST later call
///         IArbitrable(caller).rule(jobId, payoutBps) exactly once per dispute.
/// @dev Fee model (ASSUMPTIONS E-17, loser pays): the caller reads arbitrationFee(), collects it
///      from the challenger together with the challenge bond, transfers exactly that amount of
///      the payment token to the arbitrator, then calls requestRuling(). If the challenge is
///      material the caller reimburses the challenger from the losing side; the arbitrator keeps
///      the fee in every case.
interface IArbitrator {
    /// @notice Fee in payment-token units the arbitrator charges for one ruling.
    /// @param arbitrable Contract that will request the ruling (escrow or adapter).
    /// @param amount Job amount in token units.
    function arbitrationFee(address arbitrable, uint256 amount) external view returns (uint256 fee);

    /// @param jobId Caller-side job id.
    /// @param challenger Address that posted the challenge bond.
    /// @param verdictPayoutBps Payout to provider under the challenged verdict (0..10000).
    /// @param reasonHash Hash of off-chain challenge evidence.
    /// @return disputeId Arbitrator-side identifier.
    function requestRuling(uint256 jobId, address challenger, uint16 verdictPayoutBps, bytes32 reasonHash)
        external
        returns (uint256 disputeId);
}

/// @title IArbitrable
/// @notice Callback implemented by the escrow and the ERC-8183 evaluator adapter.
interface IArbitrable {
    /// @param jobId Caller-side job id.
    /// @param payoutBps Final payout to provider in basis points (0 = full refund to client, 10000 = full payment).
    function rule(uint256 jobId, uint16 payoutBps) external;
}
