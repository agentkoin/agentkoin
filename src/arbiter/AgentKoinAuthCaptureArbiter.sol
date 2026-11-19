// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IEvaluatorRegistry} from "../interfaces/IEvaluatorRegistry.sol";
import {PayoutScheduleLib} from "../PayoutScheduleLib.sol";
import {IAuthCaptureEscrow} from "./IAuthCaptureEscrow.sol";

/// @title AgentKoinAuthCaptureArbiter (PROTOTYPE, local tests only, not audited, not deployed)
/// @notice x402 `auth-capture` operator of type "custom" (x402 specs/schemes/auth-capture, EVM binding v1.1).
///         Funds stay in Base Commerce Payments `AuthCaptureEscrow`; this contract is `PaymentInfo.operator`
///         (= x402 `extra.captureAuthorizer`) and decides capture vs void from a staked evaluator's verdict.
/// @dev Flow (escrow payment flow only):
///      1. A facilitator relays the client's collect call to the permissionless `authorize` wrapper, which
///         forwards unchanged to the escrow. Funds are held in the escrow (this operator's TokenStore).
///      2. The evaluator named in the client-signed terms calls `accept`. Terms are bound to the payment by
///         `PaymentInfo.salt = uint256(keccak256(abi.encode(TERMS_TYPEHASH, evaluator, criteriaHash,
///         requiredTotal, acceptDeadline, verdictDeadline, saltNonce)))`. The salt is inside the client's
///         ERC-3009/Permit2 nonce, so the client's signature commits to the terms. `accept` locks exposure in
///         EvaluatorRegistry (this contract must be an authorised slasher there).
///      3. The evaluator calls `verdict` (AD-014 criteria counts) or `verdictPayout` (bps) before
///         `verdictDeadline`. Pass (every required criterion is exactly `pass`) => full capture to receiver.
///         Anything else (fail, not-evaluated, error) => void to payer. `verdictPayout` captures a bps share
///         and voids the rest.
///      4. No verdict by `verdictDeadline`: anyone calls `timeout`; the evaluator is slashed
///         (SLASH_MISSED_VERDICT, harmed party = receiver, as JobEscrow E-12) and the hold is voided to the payer.
///      5. Not accepted by `acceptDeadline`: anyone calls `voidUnaccepted`; hold voided, nobody slashed.
///      6. Escrow-level escape hatch is unchanged: after `authorizationExpiry` the payer can `reclaim` on the
///         escrow directly. `timeout` still slashes and releases exposure if the hold was reclaimed.
///      No dispute/challenge path and no post-capture refund in this prototype. Operator fee is 0; the only fee
///      ever taken is the payer-signed minimum (`amount * minFeeBps / 10000` to `PaymentInfo.feeReceiver`).
contract AgentKoinAuthCaptureArbiter is ReentrancyGuard {
    uint16 public constant BPS = 10_000;
    uint8 public constant SLASH_MISSED_VERDICT = 1;

    bytes32 public constant TERMS_TYPEHASH = keccak256(
        "AgentKoinArbiterTerms(address evaluator,bytes32 criteriaHash,uint8 requiredTotal,uint48 acceptDeadline,uint48 verdictDeadline,uint256 saltNonce)"
    );

    /// @notice Client-signed (via PaymentInfo.salt) judging terms.
    struct Terms {
        address evaluator; // staked evaluator in EvaluatorRegistry
        bytes32 criteriaHash; // hash of the off-chain criteria document (e.g. JCS sha256)
        uint8 requiredTotal; // number of required criteria (1..15), AD-014 counting
        uint48 acceptDeadline; // last second the evaluator may accept
        uint48 verdictDeadline; // last second a verdict may be recorded; must be < authorizationExpiry
        uint256 saltNonce; // client randomness, keeps the escrow nonce fresh
    }

    enum State {
        None, // authorized (or not) but not accepted by the evaluator
        Active, // evaluator accepted; exposure locked; awaiting verdict
        Settled, // verdict executed (capture and/or void)
        TimedOut, // no verdict by verdictDeadline; evaluator slashed; hold voided (if still held)
        Unaccepted // not accepted by acceptDeadline; hold voided; no slash
    }

    struct Case {
        State state;
        address evaluator;
        uint8 requiredTotal;
        uint48 verdictDeadline;
        uint16 payoutBps;
        uint256 exposure; // amount locked in the registry at accept
        uint256 slashBase; // registry.minStake() pinned at accept
        bytes32 criteriaHash;
        bytes32 reasonHash;
    }

    IAuthCaptureEscrow public immutable escrow;
    IEvaluatorRegistry public immutable registry;
    /// @notice Only payments in this token are accepted (the registry's stake token, so exposure units match).
    address public immutable token;
    /// @notice Missed-verdict slash in bps of the registry minStake pinned at accept.
    uint16 public immutable missedVerdictSlashBps;

    mapping(bytes32 paymentInfoHash => Case) internal _cases;

    event Accepted(
        bytes32 indexed paymentInfoHash,
        address indexed evaluator,
        bytes32 criteriaHash,
        uint8 requiredTotal,
        uint48 verdictDeadline,
        uint256 exposure
    );
    event VerdictExecuted(
        bytes32 indexed paymentInfoHash,
        address indexed evaluator,
        uint16 payoutBps,
        uint256 captured,
        uint256 fee,
        uint256 voided,
        bytes32 reasonHash
    );
    event CriteriaVerdict(bytes32 indexed paymentInfoHash, uint16 passMask, uint8 requiredTotal, uint8 requiredPass);
    event TimedOut(bytes32 indexed paymentInfoHash, address indexed evaluator, uint256 slashed, uint256 voided);
    event UnacceptedVoided(bytes32 indexed paymentInfoHash, uint256 voided);

    error ZeroAddress();
    error InvalidConfig();
    error WrongOperator(address operator);
    error WrongToken(address token);
    error FeeReceiverRequired();
    error ChargeNotSupported();
    error TermsMismatch();
    error InvalidTerms();
    error WrongState(State current);
    error Unauthorized();
    error NotAuthorized(bytes32 paymentInfoHash);
    error AcceptWindowClosed();
    error AcceptWindowOpen();
    error VerdictWindowClosed();
    error VerdictWindowOpen();
    error RequiredTotalMismatch();
    error InvalidPassMask();
    error RequiredPassMismatch();
    error InvalidPayout();
    error ZeroHash();

    constructor(
        IAuthCaptureEscrow escrow_,
        IEvaluatorRegistry registry_,
        address token_,
        uint16 missedVerdictSlashBps_
    ) {
        if (address(escrow_) == address(0) || address(registry_) == address(0) || token_ == address(0)) {
            revert ZeroAddress();
        }
        if (missedVerdictSlashBps_ > BPS) revert InvalidConfig();
        escrow = escrow_;
        registry = registry_;
        token = token_;
        missedVerdictSlashBps = missedVerdictSlashBps_;
    }

    // ---------------------------------------------------------------------
    // x402 "custom" operator collect wrappers (permissionless)
    // ---------------------------------------------------------------------

    /// @notice Escrow-ABI `authorize`, permissionless as x402 "custom" requires. Forwards unchanged.
    ///         The client's ERC-3009/Permit2 signature in `collectorData` is the only authorization.
    function authorize(
        IAuthCaptureEscrow.PaymentInfo calldata paymentInfo,
        uint256 amount,
        address tokenCollector,
        bytes calldata collectorData
    ) external nonReentrant {
        _checkPaymentInfo(paymentInfo);
        escrow.authorize(paymentInfo, amount, tokenCollector, collectorData);
    }

    /// @notice Escrow-ABI `charge` is exposed but always reverts: a charge pays the receiver immediately,
    ///         so there is nothing left to judge. Routes using this operator must publish paymentFlow "escrow".
    function charge(IAuthCaptureEscrow.PaymentInfo calldata, uint256, address, bytes calldata, uint256, address)
        external
        pure
    {
        revert ChargeNotSupported();
    }

    // ---------------------------------------------------------------------
    // evaluator
    // ---------------------------------------------------------------------

    /// @notice Named evaluator accepts the job. Verifies the salt commitment, the hold, and the deadlines,
    ///         then locks exposure in the registry.
    function accept(IAuthCaptureEscrow.PaymentInfo calldata paymentInfo, Terms calldata terms) external nonReentrant {
        if (msg.sender != terms.evaluator) revert Unauthorized();
        _checkTerms(paymentInfo, terms);
        bytes32 h = escrow.getHash(paymentInfo);
        Case storage c = _cases[h];
        if (c.state != State.None) revert WrongState(c.state);
        if (block.timestamp > terms.acceptDeadline) revert AcceptWindowClosed();
        (, uint120 capturable, uint120 refundable) = escrow.paymentState(h);
        if (capturable == 0 || refundable != 0) revert NotAuthorized(h);

        c.state = State.Active;
        c.evaluator = terms.evaluator;
        c.requiredTotal = terms.requiredTotal;
        c.verdictDeadline = terms.verdictDeadline;
        c.criteriaHash = terms.criteriaHash;
        c.exposure = capturable;
        c.slashBase = registry.minStake();
        registry.lockExposure(terms.evaluator, uint256(h), capturable);
        emit Accepted(h, terms.evaluator, terms.criteriaHash, terms.requiredTotal, terms.verdictDeadline, capturable);
    }

    /// @notice AD-014-style criteria verdict. Pass iff every required criterion is exactly `pass`
    ///         (requiredPass == requiredTotal) => full capture; otherwise full void. `error` and
    ///         `not-evaluated` never set a mask bit, so they count as not-pass.
    function verdict(
        IAuthCaptureEscrow.PaymentInfo calldata paymentInfo,
        uint16 passMask,
        uint8 requiredTotal,
        uint8 requiredPass,
        bytes32 reasonHash
    ) external nonReentrant {
        (bytes32 h, Case storage c) = _activeCaseForEvaluator(paymentInfo, reasonHash);
        if (requiredTotal != c.requiredTotal) revert RequiredTotalMismatch();
        if (uint256(passMask) >> requiredTotal != 0) revert InvalidPassMask();
        uint8 passCount = PayoutScheduleLib.requiredPassFromMask(passMask, requiredTotal);
        if (requiredPass != passCount) revert RequiredPassMismatch();
        emit CriteriaVerdict(h, passMask, requiredTotal, passCount);
        _execute(paymentInfo, h, c, passCount == requiredTotal ? BPS : 0, reasonHash);
    }

    /// @notice Basis-point verdict: capture `capturable * payoutBps / 10000`, void the rest.
    function verdictPayout(IAuthCaptureEscrow.PaymentInfo calldata paymentInfo, uint16 payoutBps, bytes32 reasonHash)
        external
        nonReentrant
    {
        if (payoutBps > BPS) revert InvalidPayout();
        (bytes32 h, Case storage c) = _activeCaseForEvaluator(paymentInfo, reasonHash);
        _execute(paymentInfo, h, c, payoutBps, reasonHash);
    }

    // ---------------------------------------------------------------------
    // permissionless liveness paths
    // ---------------------------------------------------------------------

    /// @notice Anyone, after verdictDeadline with no verdict: slash the evaluator, void any hold to the payer.
    function timeout(IAuthCaptureEscrow.PaymentInfo calldata paymentInfo) external nonReentrant {
        bytes32 h = escrow.getHash(paymentInfo);
        Case storage c = _cases[h];
        if (c.state != State.Active) revert WrongState(c.state);
        if (block.timestamp <= c.verdictDeadline) revert VerdictWindowOpen();
        c.state = State.TimedOut;

        uint256 slashed = registry.slash(
            c.evaluator,
            uint256(h),
            (c.slashBase * missedVerdictSlashBps) / BPS,
            paymentInfo.receiver,
            SLASH_MISSED_VERDICT
        );
        registry.releaseExposure(c.evaluator, uint256(h), c.exposure);

        (, uint120 capturable,) = escrow.paymentState(h);
        if (capturable > 0) escrow.void(paymentInfo); // 0 if the payer already reclaimed after authorizationExpiry
        emit TimedOut(h, c.evaluator, slashed, capturable);
    }

    /// @notice Anyone, after acceptDeadline when the evaluator never accepted: void the hold. No slash.
    function voidUnaccepted(IAuthCaptureEscrow.PaymentInfo calldata paymentInfo, Terms calldata terms)
        external
        nonReentrant
    {
        _checkTerms(paymentInfo, terms);
        bytes32 h = escrow.getHash(paymentInfo);
        Case storage c = _cases[h];
        if (c.state != State.None) revert WrongState(c.state);
        if (block.timestamp <= terms.acceptDeadline) revert AcceptWindowOpen();
        (, uint120 capturable,) = escrow.paymentState(h);
        if (capturable == 0) revert NotAuthorized(h);
        c.state = State.Unaccepted;
        escrow.void(paymentInfo);
        emit UnacceptedVoided(h, capturable);
    }

    // ---------------------------------------------------------------------
    // views
    // ---------------------------------------------------------------------

    function getCase(bytes32 paymentInfoHash) external view returns (Case memory) {
        return _cases[paymentInfoHash];
    }

    /// @notice The `PaymentInfo.salt` a client must use to bind `terms` to a payment.
    function termsSalt(Terms calldata terms) public pure returns (uint256) {
        return uint256(
            keccak256(
                abi.encode(
                    TERMS_TYPEHASH,
                    terms.evaluator,
                    terms.criteriaHash,
                    terms.requiredTotal,
                    terms.acceptDeadline,
                    terms.verdictDeadline,
                    terms.saltNonce
                )
            )
        );
    }

    // ---------------------------------------------------------------------
    // internal
    // ---------------------------------------------------------------------

    function _checkPaymentInfo(IAuthCaptureEscrow.PaymentInfo calldata p) internal view {
        if (p.operator != address(this)) revert WrongOperator(p.operator);
        if (p.token != token) revert WrongToken(p.token);
        // x402 EVM binding (Fee system): a zero feeReceiver must come with minFeeBps == maxFeeBps == 0.
        if (p.feeReceiver == address(0) && (p.minFeeBps != 0 || p.maxFeeBps != 0)) revert FeeReceiverRequired();
    }

    function _checkTerms(IAuthCaptureEscrow.PaymentInfo calldata p, Terms calldata t) internal view {
        _checkPaymentInfo(p);
        if (p.salt != termsSalt(t)) revert TermsMismatch();
        if (t.evaluator == address(0)) revert InvalidTerms();
        if (t.requiredTotal < PayoutScheduleLib.MIN_REQUIRED || t.requiredTotal > PayoutScheduleLib.MAX_REQUIRED) {
            revert InvalidTerms();
        }
        // capture needs block.timestamp < authorizationExpiry, and a verdict is allowed up to verdictDeadline.
        if (t.acceptDeadline > t.verdictDeadline || t.verdictDeadline >= p.authorizationExpiry) revert InvalidTerms();
    }

    function _activeCaseForEvaluator(IAuthCaptureEscrow.PaymentInfo calldata paymentInfo, bytes32 reasonHash)
        internal
        view
        returns (bytes32 h, Case storage c)
    {
        h = escrow.getHash(paymentInfo);
        c = _cases[h];
        if (c.state != State.Active) revert WrongState(c.state);
        if (msg.sender != c.evaluator) revert Unauthorized();
        if (block.timestamp > c.verdictDeadline) revert VerdictWindowClosed();
        if (reasonHash == bytes32(0)) revert ZeroHash();
    }

    function _execute(
        IAuthCaptureEscrow.PaymentInfo calldata paymentInfo,
        bytes32 h,
        Case storage c,
        uint16 payoutBps,
        bytes32 reasonHash
    ) internal {
        c.state = State.Settled;
        c.payoutBps = payoutBps;
        c.reasonHash = reasonHash;
        registry.releaseExposure(c.evaluator, uint256(h), c.exposure);

        (, uint120 capturable,) = escrow.paymentState(h);
        uint256 captureAmt = (uint256(capturable) * payoutBps) / BPS;
        uint256 fee;
        if (captureAmt > 0) {
            fee = (captureAmt * paymentInfo.minFeeBps) / BPS; // payer-signed minimum; AgentKoin takes 0
            escrow.capture(paymentInfo, captureAmt, fee, paymentInfo.feeReceiver);
        }
        uint256 voided = uint256(capturable) - captureAmt;
        if (voided > 0) escrow.void(paymentInfo);
        emit VerdictExecuted(h, c.evaluator, payoutBps, captureAmt, fee, voided, reasonHash);
    }
}
