// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

interface IEIP3009 {
    function transferWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes memory signature
    ) external;
}

interface IRouteFactory {
    function sweepDelay() external view returns (uint64);
    function sweepTo() external view returns (address);
    function isKeeper(address) external view returns (bool);
}

interface IJobEscrowFor {
    function createAndFundFor(
        address client,
        address provider,
        address evaluator,
        uint256 amount,
        uint64 deadline,
        bytes32 specHash
    ) external returns (uint256 jobId);
}

/// @title EscrowDepositRoute
/// @notice x402 `exact` payTo address for one escrow offer (A-1). A standard x402 client signs an
///         EIP-3009 TransferWithAuthorization with `to` = this contract. settle() executes it and
///         opens a funded JobEscrow job with client = the authorizer. The offer (provider,
///         evaluator, amount, deadline offset, specHash) is fixed per route and bound into the
///         route address via CREATE2, so the client's signature over `to` commits to the offer.
/// @dev A-1e (v0.1.1): a payment is credited in exactly two ways.
///      (i) Atomic: settle() itself calls transferWithAuthorization, so the authorization that is
///          credited is provably the one that moved the funds (the token reverts if its nonce was
///          already used). There is no "front-run" path that credits an already-executed
///          authorization: EIP-3009 does not record which struct used a nonce, which made the old
///          path exploitable (same-nonce double-sign).
///      (ii) Keeper attestation: funds that reached the route any other way (an authorization
///          submitted straight to the token, a plain transfer) are credited only by an allowlisted
///          keeper (factory.attestDeposit) that cites the specific token Transfer log
///          (txHash, logIndex) into this route, which it checked off-chain. The factory rejects a
///          second attestation of the same (txHash, logIndex). The credit goes to the log's `from`:
///          a job if value == amount (refund if the job cannot open), otherwise a refund.
///      There is no permissionless refund. Sweep (A-1a/A-1c/A-1d): only a keeper may startSweep()
///      (after attesting every attributable deposit it knows of); attested credits during the delay
///      are deducted from the snapshot; after sweepDelay anyone may sweep() what is left of the
///      snapshot to `sweepTo`, fixed at route creation.
contract EscrowDepositRoute is ReentrancyGuard {
    using SafeERC20 for IERC20;

    address public immutable factory;
    IERC20 public immutable token;
    address public immutable escrow;
    address public immutable provider;
    address public immutable evaluator;
    uint256 public immutable amount;
    uint64 public immutable deadlineSeconds;
    bytes32 public immutable specHash;
    /// @notice Sweep destination, fixed at route creation (A-1d).
    address public immutable sweepTo;

    /// @notice authorizer => nonce => settled atomically by this route
    mapping(address => mapping(bytes32 => bool)) public settled;
    /// @notice Total credited from keeper attestations (jobs opened + refunds).
    uint256 public attestedTotal;
    /// @notice Pending sweep: balance snapshot and the time sweep() becomes callable (0 = none).
    uint256 public sweepAmount;
    uint64 public sweepableAt;

    event DepositSettled(address indexed from, bytes32 indexed nonce, uint256 indexed jobId);
    event DepositAttested(
        bytes32 indexed transferId, address indexed from, uint256 value, uint256 indexed jobId, bool refunded
    );
    event SweepStarted(address indexed caller, uint256 amount, uint64 sweepableAt);
    event Swept(address indexed caller, address indexed sweepTo, uint256 amount);

    error WrongValue(uint256 value, uint256 expected);
    error AlreadySettled();
    error OnlyFactory();
    error NotKeeper();
    error InsufficientRouteBalance();
    error NothingToSweep();
    error SweepPending(uint64 sweepableAt);
    error SweepNotStarted();
    error SweepDelayNotElapsed(uint64 sweepableAt);

    constructor(
        IERC20 token_,
        address escrow_,
        address provider_,
        address evaluator_,
        uint256 amount_,
        uint64 deadlineSeconds_,
        bytes32 specHash_
    ) {
        factory = msg.sender;
        token = token_;
        escrow = escrow_;
        provider = provider_;
        evaluator = evaluator_;
        amount = amount_;
        deadlineSeconds = deadlineSeconds_;
        specHash = specHash_;
        address st = IRouteFactory(msg.sender).sweepTo();
        require(st != address(0), "sweepTo");
        sweepTo = st;
        token_.forceApprove(escrow_, type(uint256).max);
    }

    /// @notice Anyone (normally the x402 facilitator). Atomic path only: executes the authorization
    ///         and opens the job in the same call. Reverts (payer not charged) if the token rejects
    ///         the authorization (bad signature, window, or nonce already used) or the job cannot open.
    function settle(
        address from,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes calldata signature
    ) external nonReentrant returns (uint256 jobId) {
        if (value != amount) revert WrongValue(value, amount);
        if (settled[from][nonce]) revert AlreadySettled();
        settled[from][nonce] = true;
        IEIP3009(address(token))
            .transferWithAuthorization(from, address(this), value, validAfter, validBefore, nonce, signature);
        jobId = _open(from);
        emit DepositSettled(from, nonce, jobId);
    }

    /// @notice Factory only (after its keeper and (txHash, logIndex) checks): credit a deposit the
    ///         keeper attested from a Transfer log into this route. value == amount and !refundOnly
    ///         opens a job for `from` (refund if it cannot open); anything else refunds `from`.
    function creditAttested(bytes32 transferId, address from, uint256 value, bool refundOnly)
        external
        nonReentrant
        returns (uint256 jobId, bool refunded)
    {
        if (msg.sender != factory) revert OnlyFactory();
        if (token.balanceOf(address(this)) < value) revert InsufficientRouteBalance();
        attestedTotal += value;
        _attributedOut(value);
        if (!refundOnly && value == amount) {
            try IJobEscrowFor(escrow)
                .createAndFundFor(
                    from, provider, evaluator, amount, uint64(block.timestamp) + deadlineSeconds, specHash
                ) returns (
                uint256 id
            ) {
                jobId = id;
            } catch {
                refunded = true;
            }
        } else {
            refunded = true;
        }
        if (refunded) token.safeTransfer(from, value);
        emit DepositAttested(transferId, from, value, jobId, refunded);
    }

    /// @notice Keeper only: start the sweep clock for the route's current balance. The keeper is
    ///         expected to attest every attributable deposit it knows of first, so the snapshot only
    ///         holds unattributable funds (A-1e).
    function startSweep() external nonReentrant {
        if (!IRouteFactory(factory).isKeeper(msg.sender)) revert NotKeeper();
        if (sweepableAt != 0) revert SweepPending(sweepableAt);
        uint256 bal = token.balanceOf(address(this));
        if (bal == 0) revert NothingToSweep();
        uint64 at = uint64(block.timestamp) + IRouteFactory(factory).sweepDelay();
        sweepAmount = bal;
        sweepableAt = at;
        emit SweepStarted(msg.sender, bal, at);
    }

    /// @notice Anyone, after sweepDelay: move min(snapshot, balance) to `sweepTo`.
    function sweep() external nonReentrant returns (uint256 amount_) {
        uint64 at = sweepableAt;
        if (at == 0) revert SweepNotStarted();
        if (block.timestamp < at) revert SweepDelayNotElapsed(at);
        uint256 bal = token.balanceOf(address(this));
        amount_ = sweepAmount < bal ? sweepAmount : bal;
        sweepAmount = 0;
        sweepableAt = 0;
        if (amount_ > 0) token.safeTransfer(sweepTo, amount_);
        emit Swept(msg.sender, sweepTo, amount_);
    }

    /// @dev Attested credits during a pending sweep are deducted from its snapshot. Conservative:
    ///      a deposit that arrived after the snapshot is deducted too, which can only shrink the sweep.
    function _attributedOut(uint256 value) internal {
        if (sweepableAt == 0) return;
        uint256 a = sweepAmount;
        sweepAmount = a > value ? a - value : 0;
    }

    function _open(address from) internal returns (uint256) {
        return IJobEscrowFor(escrow)
            .createAndFundFor(from, provider, evaluator, amount, uint64(block.timestamp) + deadlineSeconds, specHash);
    }
}

/// @title EscrowDepositRouteFactory
/// @notice Deterministic (CREATE2) deposit routes. routeFor(offer) is computable before deployment,
///         so a 402 response can name it as payTo; settle() deploys on first use.
///         Keeper allowlist (A-1e): set at deploy; later changes via proposeKeeper/executeKeeper
///         after the immutable `keeperTimelock` (default 48h), the same pattern as registry slashers.
contract EscrowDepositRouteFactory is Ownable2Step {
    struct Offer {
        address provider;
        address evaluator;
        uint256 amount;
        uint64 deadlineSeconds;
        bytes32 specHash;
    }

    IERC20 public immutable token;
    address public immutable escrow;
    /// @notice Seconds between startSweep() and sweep() on every route of this factory (A-1a).
    uint64 public immutable sweepDelay;
    /// @notice Sweep destination copied into every route at creation (A-1d). Immutable.
    address public immutable sweepTo;
    /// @notice Delay between proposing and executing a keeper change. Fixed at deploy.
    uint64 public immutable keeperTimelock;

    struct PendingKeeper {
        bool allowed;
        uint64 eta;
    }

    mapping(address => bool) public isKeeper;
    mapping(address => PendingKeeper) public pendingKeeper;
    /// @notice keccak256(abi.encode(txHash, logIndex)) => already credited (A-1e double-credit guard)
    mapping(bytes32 => bool) public attested;

    event KeeperSet(address indexed keeper, bool allowed);
    event KeeperChangeProposed(address indexed keeper, bool allowed, uint64 eta);
    event KeeperChangeCancelled(address indexed keeper);
    event DepositAttested(
        address indexed route,
        bytes32 indexed txHash,
        uint256 indexed logIndex,
        address from,
        uint256 value,
        address keeper,
        uint256 jobId,
        bool refunded
    );

    event RouteDeployed(
        address indexed route,
        address indexed provider,
        address indexed evaluator,
        uint256 amount,
        uint64 deadlineSeconds,
        bytes32 specHash
    );

    error InvalidSweepDelay();
    error InvalidSweepTo();
    error ZeroAddress();
    error NotKeeper();
    error AlreadyAttested(bytes32 txHash, uint256 logIndex);
    error InvalidAttestation();
    error NoPendingChange();
    error TimelockNotElapsed(uint64 eta);

    constructor(
        IERC20 token_,
        address escrow_,
        uint64 sweepDelay_,
        address sweepTo_,
        address owner_,
        address[] memory initialKeepers,
        uint64 keeperTimelock_
    ) Ownable(owner_) {
        if (sweepDelay_ == 0) revert InvalidSweepDelay();
        if (sweepTo_ == address(0)) revert InvalidSweepTo();
        token = token_;
        escrow = escrow_;
        sweepDelay = sweepDelay_;
        sweepTo = sweepTo_;
        keeperTimelock = keeperTimelock_;
        for (uint256 i = 0; i < initialKeepers.length; i++) {
            if (initialKeepers[i] == address(0)) revert ZeroAddress();
            isKeeper[initialKeepers[i]] = true;
            emit KeeperSet(initialKeepers[i], true);
        }
    }

    // ---------------- keeper allowlist (timelocked) ----------------

    function proposeKeeper(address keeper, bool allowed) external onlyOwner {
        if (keeper == address(0)) revert ZeroAddress();
        uint64 eta = uint64(block.timestamp) + keeperTimelock;
        pendingKeeper[keeper] = PendingKeeper(allowed, eta);
        emit KeeperChangeProposed(keeper, allowed, eta);
    }

    function cancelKeeper(address keeper) external onlyOwner {
        if (pendingKeeper[keeper].eta == 0) revert NoPendingChange();
        delete pendingKeeper[keeper];
        emit KeeperChangeCancelled(keeper);
    }

    /// @notice Anyone, once the timelock elapsed: apply a queued keeper change.
    function executeKeeper(address keeper) external {
        PendingKeeper memory p = pendingKeeper[keeper];
        if (p.eta == 0) revert NoPendingChange();
        if (block.timestamp < p.eta) revert TimelockNotElapsed(p.eta);
        delete pendingKeeper[keeper];
        isKeeper[keeper] = p.allowed;
        emit KeeperSet(keeper, p.allowed);
    }

    // ---------------- keeper attestation (A-1e) ----------------

    /// @notice Keeper only. Credit a deposit into routeFor(o), citing the token Transfer log
    ///         (txHash, logIndex) that moved `value` from `from` to that route. The keeper verified
    ///         the log off-chain (emitter = token, to = route, from, value, not an atomic settle);
    ///         the contract cannot see logs, so that check is the keeper's trust assumption.
    ///         Each (txHash, logIndex) can be credited at most once, across all routes.
    function attestDeposit(
        Offer calldata o,
        bytes32 txHash,
        uint256 logIndex,
        address from,
        uint256 value,
        bool refundOnly
    ) external returns (uint256 jobId, bool refunded) {
        if (!isKeeper[msg.sender]) revert NotKeeper();
        if (txHash == bytes32(0) || from == address(0) || value == 0) revert InvalidAttestation();
        bytes32 id = transferId(txHash, logIndex);
        if (attested[id]) revert AlreadyAttested(txHash, logIndex);
        attested[id] = true;
        address route = deploy(o);
        (jobId, refunded) = EscrowDepositRoute(route).creditAttested(id, from, value, refundOnly);
        emit DepositAttested(route, txHash, logIndex, from, value, msg.sender, jobId, refunded);
    }

    function transferId(bytes32 txHash, uint256 logIndex) public pure returns (bytes32) {
        return keccak256(abi.encode(txHash, logIndex));
    }

    function routeFor(Offer calldata o) public view returns (address) {
        bytes32 h = keccak256(abi.encodePacked(bytes1(0xff), address(this), _salt(o), keccak256(_initCode(o))));
        return address(uint160(uint256(h)));
    }

    function deploy(Offer calldata o) public returns (address route) {
        route = routeFor(o);
        if (route.code.length > 0) return route;
        bytes memory code = _initCode(o);
        bytes32 salt = _salt(o);
        assembly {
            route := create2(0, add(code, 0x20), mload(code), salt)
        }
        require(route != address(0), "create2 failed");
        emit RouteDeployed(route, o.provider, o.evaluator, o.amount, o.deadlineSeconds, o.specHash);
    }

    /// @notice Deploy the route if needed, then settle an x402 `exact` authorization through it
    ///         (atomic path only).
    function settle(
        Offer calldata o,
        address from,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes calldata signature
    ) external returns (address route, uint256 jobId) {
        route = deploy(o);
        jobId = EscrowDepositRoute(route).settle(from, value, validAfter, validBefore, nonce, signature);
    }

    function _salt(Offer calldata o) internal pure returns (bytes32) {
        return keccak256(abi.encode(o));
    }

    function _initCode(Offer calldata o) internal view returns (bytes memory) {
        return abi.encodePacked(
            type(EscrowDepositRoute).creationCode,
            abi.encode(token, escrow, o.provider, o.evaluator, o.amount, o.deadlineSeconds, o.specHash)
        );
    }
}
