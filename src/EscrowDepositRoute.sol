// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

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
    function authorizationState(address authorizer, bytes32 nonce) external view returns (bool);
    function DOMAIN_SEPARATOR() external view returns (bytes32);
}

interface IRouteFactory {
    function sweepDelay() external view returns (uint64);
    function sweepTo() external view returns (address);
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
/// @dev If someone submits the authorization directly to the token (front-run), the funds still
///      land here; settle() then verifies the same signature locally and opens the job from the
///      route's balance, or refunds the authorizer if the job cannot be opened.
///      Sweep (A-1a) with refund first (A-1c): a settled payment never stays here (the escrow pulls
///      it in the same call), so any balance is unsettled: a stray transfer, or a front-run
///      authorization nobody settled yet. Attributable funds (an executed authorization to this
///      route whose signature is presented) can always go back to the payer via refund(), or into a
///      job via settle(). Anyone may startSweep() to snapshot the balance; every attributable amount
///      that leaves during the delay (settle or refund) is deducted from the snapshot, so funds that
///      arrive after the snapshot are never swept by it. After sweepDelay (default 30d) anyone may
///      sweep() what is left of the snapshot to `sweepTo`, an address fixed when the route is created
///      (A-1d). Limit: the route has no on-chain record of which authorizations paid it, so an
///      attributable payment included in a snapshot and never presented during the delay is swept;
///      the keeper (agent/scripts/keeper.mjs) presents and refunds such payments before it sweeps.
contract EscrowDepositRoute is ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant TRANSFER_WITH_AUTHORIZATION_TYPEHASH = keccak256(
        "TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );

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

    /// @notice authorizer => nonce => settled by this route
    mapping(address => mapping(bytes32 => bool)) public settled;
    /// @notice Pending sweep: balance snapshot and the time sweep() becomes callable (0 = none).
    uint256 public sweepAmount;
    uint64 public sweepableAt;

    event DepositSettled(address indexed from, bytes32 indexed nonce, uint256 indexed jobId, bool viaFrontRun);
    event DepositRefunded(address indexed from, bytes32 indexed nonce, uint256 amount);
    event SweepStarted(address indexed caller, uint256 amount, uint64 sweepableAt);
    event Swept(address indexed caller, address indexed sweepTo, uint256 amount);

    error WrongValue(uint256 value, uint256 expected);
    error AlreadySettled();
    error InvalidSignature();
    error AuthorizationNotUsed();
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

    /// @notice Anyone (normally the x402 facilitator). Executes the authorization and opens the job.
    /// @return jobId JobEscrow job id (0 if the front-run path refunded instead).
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
        IEIP3009 t = IEIP3009(address(token));
        if (!t.authorizationState(from, nonce)) {
            // normal path: token verifies the signature; any failure reverts the whole call
            t.transferWithAuthorization(from, address(this), value, validAfter, validBefore, nonce, signature);
            jobId = _open(from);
            emit DepositSettled(from, nonce, jobId, false);
        } else {
            // front-run path: authorization already executed by someone else
            bytes32 structHash = keccak256(
                abi.encode(
                    TRANSFER_WITH_AUTHORIZATION_TYPEHASH, from, address(this), value, validAfter, validBefore, nonce
                )
            );
            bytes32 digest = keccak256(abi.encodePacked("\x19\x01", t.DOMAIN_SEPARATOR(), structHash));
            if (!SignatureChecker.isValidSignatureNow(from, digest, signature)) revert InvalidSignature();
            if (token.balanceOf(address(this)) < value) revert InsufficientRouteBalance();
            _attributedOut(value);
            try IJobEscrowFor(escrow)
                .createAndFundFor(
                    from, provider, evaluator, amount, uint64(block.timestamp) + deadlineSeconds, specHash
                ) returns (
                uint256 id
            ) {
                jobId = id;
                emit DepositSettled(from, nonce, jobId, true);
            } catch {
                token.safeTransfer(from, value);
                emit DepositRefunded(from, nonce, value);
            }
        }
    }

    /// @notice Anyone (normally the keeper or the payer): return an executed but unsettled
    ///         authorization's funds to the payer (A-1c). Accepts any value, so a front-run payment
    ///         with the wrong amount (which settle() rejects) is attributable too.
    function refund(
        address from,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes calldata signature
    ) external nonReentrant {
        if (settled[from][nonce]) revert AlreadySettled();
        IEIP3009 t = IEIP3009(address(token));
        if (!t.authorizationState(from, nonce)) revert AuthorizationNotUsed();
        bytes32 structHash = keccak256(
            abi.encode(TRANSFER_WITH_AUTHORIZATION_TYPEHASH, from, address(this), value, validAfter, validBefore, nonce)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", t.DOMAIN_SEPARATOR(), structHash));
        if (!SignatureChecker.isValidSignatureNow(from, digest, signature)) revert InvalidSignature();
        if (token.balanceOf(address(this)) < value) revert InsufficientRouteBalance();
        settled[from][nonce] = true;
        _attributedOut(value);
        token.safeTransfer(from, value);
        emit DepositRefunded(from, nonce, value);
    }

    /// @notice Anyone: start the sweep clock for the route's current (unsettled) balance.
    function startSweep() external nonReentrant {
        if (sweepableAt != 0) revert SweepPending(sweepableAt);
        uint256 bal = token.balanceOf(address(this));
        if (bal == 0) revert NothingToSweep();
        uint64 at = uint64(block.timestamp) + IRouteFactory(factory).sweepDelay();
        sweepAmount = bal;
        sweepableAt = at;
        emit SweepStarted(msg.sender, bal, at);
    }

    /// @notice Anyone, after sweepDelay: move min(snapshot, balance) to the escrow treasury.
    function sweep() external nonReentrant returns (uint256 amount) {
        uint64 at = sweepableAt;
        if (at == 0) revert SweepNotStarted();
        if (block.timestamp < at) revert SweepDelayNotElapsed(at);
        uint256 bal = token.balanceOf(address(this));
        amount = sweepAmount < bal ? sweepAmount : bal;
        sweepAmount = 0;
        sweepableAt = 0;
        if (amount > 0) token.safeTransfer(sweepTo, amount);
        emit Swept(msg.sender, sweepTo, amount);
    }

    /// @dev A-1c: attributable funds leaving during a pending sweep are deducted from its snapshot.
    ///      Conservative: an attributable deposit that arrived after the snapshot is deducted too,
    ///      which can only shrink the sweep (start a new one later), never take a payer's funds.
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
contract EscrowDepositRouteFactory {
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

    constructor(IERC20 token_, address escrow_, uint64 sweepDelay_, address sweepTo_) {
        if (sweepDelay_ == 0) revert InvalidSweepDelay();
        if (sweepTo_ == address(0)) revert InvalidSweepTo();
        token = token_;
        escrow = escrow_;
        sweepDelay = sweepDelay_;
        sweepTo = sweepTo_;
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

    /// @notice Deploy the route if needed, then settle an x402 `exact` authorization through it.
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
