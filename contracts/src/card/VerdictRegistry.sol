// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { EIP712 } from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import { ReentrancyGuardTransient } from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import { SignerSet } from "./SignerSet.sol";
import { IReceivableRegistry } from "../core/interfaces/IReceivableRegistry.sol";
import { IHRC719 } from "../hedera/IHRC719.sol";
import { HederaResponseCodes } from "../hedera/HederaResponseCodes.sol";

/// @title VerdictRegistry
/// @notice Evaluator-quorum verdicts on card-backed jobs (Pass / Fail), each open to one bonded dispute within
///         `DISPUTE_WINDOW`, decided by an arbiter quorum. Evaluators sign an EIP-712 `Verdict` and arbiters a
///         `Ruling` bound to the dispute's `disputedAt` (domain `CardVerdicts` / `1`); anyone may submit either.
///         Only the receivable's seller or `CUSTOMER_RELAY` (the platform relayer posting a customer's dispute)
///         may dispute. An overturned verdict returns the bond to the challenger; an upheld one forfeits it to
///         `TREASURY`. A dispute the arbiters leave unruled for more than `RULING_TIMEOUT` after `disputedAt`
///         expires by itself (every view treats it as Final with the verdict's outcome, and a ruling is refused);
///         `expireDispute` then credits the bond back to the challenger.
/// @dev No owner and no admin: every parameter is immutable. Bonds are pulled, never pushed: a ruling or an expiry
///      only credits `claimable` (the challenger, or `TREASURY`), and `claim` pays a recipient its whole credit,
///      so a recipient that cannot receive USDC (not associated) can never block a ruling. The contract's USDC
///      balance equals the open bonds plus the unclaimed credits. A receivable gets one verdict and at most one
///      dispute, so a ruling signature (bound to the id and outcome) cannot be replayed.
contract VerdictRegistry is EIP712, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    struct Verdict {
        bytes32 id;
        bytes32 specHash;
        bytes32 deliverableHash;
        uint8 outcome;
        uint8 reason;
        uint64 issuedAt;
    }

    /// @notice A stored verdict and its dispute. `resolved` is true once the dispute was ruled on or expired.
    struct Record {
        bytes32 specHash;
        bytes32 deliverableHash;
        uint8 outcome;
        uint8 reason;
        uint64 issuedAt;
        uint64 submittedAt;
        address challenger;
        uint64 disputedAt;
        bool resolved;
    }

    /// @notice None: no verdict. Pending: in its dispute window, undisputed. Disputed: an open dispute. Final:
    ///         the window elapsed undisputed, or the dispute was resolved or expired.
    enum Status {
        None,
        Pending,
        Disputed,
        Final
    }

    bytes32 public constant VERDICT_TYPEHASH = keccak256(
        "Verdict(bytes32 id,bytes32 specHash,bytes32 deliverableHash,uint8 outcome,uint8 reason,uint64 issuedAt)"
    );
    bytes32 public constant RULING_TYPEHASH = keccak256("Ruling(bytes32 id,uint8 outcome,uint64 disputedAt)");
    /// @notice Oldest verdict (by `issuedAt`) that may still be submitted.
    uint256 public constant MAX_VERDICT_AGE = 1 days;
    uint8 public constant PASS = 1;
    uint8 public constant FAIL = 2;
    uint256 private constant _MIN_WINDOW = 60;
    uint256 private constant _MAX_WINDOW = 7 days;
    uint256 private constant _MIN_TIMEOUT = 1 hours;
    uint256 private constant _MAX_TIMEOUT = 30 days;
    uint256 private constant _TOKEN_ALREADY_ASSOCIATED_TO_ACCOUNT = 194;

    SignerSet public immutable EVALUATORS;
    SignerSet public immutable ARBITERS;
    IReceivableRegistry public immutable REGISTRY;
    IERC20 public immutable USDC;
    /// @notice Seconds after submission during which a verdict may be disputed.
    uint256 public immutable DISPUTE_WINDOW;
    /// @notice Seconds after a dispute after which it may be expired if the arbiters have not ruled.
    uint256 public immutable RULING_TIMEOUT;
    /// @notice USDC a challenger posts to dispute.
    uint256 public immutable DISPUTE_BOND;
    /// @notice Is credited the bonds of upheld verdicts.
    address public immutable TREASURY;
    /// @notice The platform relayer that posts a customer's dispute; with the seller, the only allowed challenger.
    address public immutable CUSTOMER_RELAY;

    /// @notice Bonds credited to each recipient by rulings and expiries and not yet claimed.
    mapping(address => uint256) public claimable;

    mapping(bytes32 => Record) private _records;

    event VerdictSubmitted(bytes32 indexed id, uint8 outcome, uint8 reason, bytes32 specHash, bytes32 deliverableHash);
    event Disputed(bytes32 indexed id, address indexed challenger);
    event Resolved(bytes32 indexed id, uint8 outcome, bool overturned);
    event DisputeExpired(bytes32 indexed id);
    /// @notice The bond of the dispute on `id` was credited to `recipient`.
    event BondCredited(bytes32 indexed id, address indexed recipient, uint256 amount);
    event BondClaimed(address indexed recipient, uint256 amount);

    error ZERO_ADDRESS();
    error ZERO_AMOUNT();
    error BAD_WINDOW(uint256 window);
    error BAD_TIMEOUT(uint256 timeout);
    error ASSOCIATION_FAILED(uint256 responseCode);
    error VERDICT_EXISTS();
    error BAD_OUTCOME();
    error UNKNOWN_RECEIVABLE();
    error SPEC_MISMATCH();
    error STALE_VERDICT();
    error QUORUM_NOT_MET();
    error NO_VERDICT();
    error ALREADY_DISPUTED();
    error WINDOW_CLOSED();
    error ALREADY_SETTLED();
    error NO_OPEN_DISPUTE();
    error TOO_EARLY();
    error NOTHING_TO_CLAIM();
    error NOT_A_PARTY();
    error RULING_TOO_LATE();

    /// @param evaluators_ The evaluator set whose quorum signs verdicts.
    /// @param arbiters_ The arbiter set whose quorum signs rulings.
    /// @param registry_ The live `ReceivableRegistry`.
    /// @param usdc_ The HTS USDC facade the bonds are paid in.
    /// @param disputeWindow_ Seconds a verdict may be disputed, 60 to 7 days.
    /// @param rulingTimeout_ Seconds the arbiters have to rule, 1 hour to 30 days.
    /// @param disputeBond_ USDC base units a challenger posts, non-zero.
    /// @param treasury_ Is credited forfeited bonds, non-zero (it must be associated with USDC to `claim` them).
    /// @param customerRelay_ The platform relayer allowed to dispute for customers, non-zero.
    constructor(
        SignerSet evaluators_,
        SignerSet arbiters_,
        IReceivableRegistry registry_,
        IERC20 usdc_,
        uint256 disputeWindow_,
        uint256 rulingTimeout_,
        uint256 disputeBond_,
        address treasury_,
        address customerRelay_
    ) EIP712("CardVerdicts", "1") {
        if (
            address(evaluators_) == address(0) || address(arbiters_) == address(0) || address(registry_) == address(0)
                || address(usdc_) == address(0) || treasury_ == address(0) || customerRelay_ == address(0)
        ) revert ZERO_ADDRESS();
        if (disputeWindow_ < _MIN_WINDOW || disputeWindow_ > _MAX_WINDOW) revert BAD_WINDOW(disputeWindow_);
        if (rulingTimeout_ < _MIN_TIMEOUT || rulingTimeout_ > _MAX_TIMEOUT) revert BAD_TIMEOUT(rulingTimeout_);
        if (disputeBond_ == 0) revert ZERO_AMOUNT();
        EVALUATORS = evaluators_;
        ARBITERS = arbiters_;
        REGISTRY = registry_;
        USDC = usdc_;
        DISPUTE_WINDOW = disputeWindow_;
        RULING_TIMEOUT = rulingTimeout_;
        DISPUTE_BOND = disputeBond_;
        TREASURY = treasury_;
        CUSTOMER_RELAY = customerRelay_;

        uint256 rc = IHRC719(address(usdc_)).associate();
        // SUCCESS is the positive constant 22, so both casts are lossless (as in StakeVault).
        // forge-lint: disable-next-line(unsafe-typecast)
        if (rc != uint256(uint64(HederaResponseCodes.SUCCESS)) && rc != _TOKEN_ALREADY_ASSOCIATED_TO_ACCOUNT) {
            revert ASSOCIATION_FAILED(rc);
        }
    }

    // ------------------------------------------------------------------ verdicts

    /// @notice Records verdict `v` when an evaluator quorum signed it, the receivable exists with `v.specHash` as
    ///         its details commitment, and `v.issuedAt` is within the last `MAX_VERDICT_AGE`. Anyone may submit.
    ///         `reason` is stored and emitted as given.
    function submit(Verdict calldata v, bytes[] calldata sigs) external {
        Record storage r = _records[v.id];
        if (r.submittedAt != 0) revert VERDICT_EXISTS();
        _checkOutcome(v.outcome);
        if (REGISTRY.state(v.id) == IReceivableRegistry.State.None) revert UNKNOWN_RECEIVABLE();
        if (REGISTRY.get(v.id).detailsCommitment != v.specHash) revert SPEC_MISMATCH();
        // A day-long acceptance window dwarfs any timestamp drift.
        // forge-lint: disable-next-line(block-timestamp)
        if (v.issuedAt > block.timestamp || v.issuedAt + MAX_VERDICT_AGE < block.timestamp) revert STALE_VERDICT();
        if (!EVALUATORS.isQuorum(hashVerdict(v), sigs)) revert QUORUM_NOT_MET();

        r.specHash = v.specHash;
        r.deliverableHash = v.deliverableHash;
        r.outcome = v.outcome;
        r.reason = v.reason;
        r.issuedAt = v.issuedAt;
        // Timestamps fit in uint64 for billions of years.
        // forge-lint: disable-next-line(unsafe-typecast)
        r.submittedAt = uint64(block.timestamp);
        emit VerdictSubmitted(v.id, v.outcome, v.reason, v.specHash, v.deliverableHash);
    }

    /// @notice Disputes the verdict on `id` by posting `DISPUTE_BOND` from the caller, who must be the
    ///         receivable's seller or `CUSTOMER_RELAY`: within `DISPUTE_WINDOW` of its submission, once per
    ///         verdict, and not after the receivable was Repaid.
    function dispute(bytes32 id) external nonReentrant {
        Record storage r = _records[id];
        if (r.submittedAt == 0) revert NO_VERDICT();
        if (msg.sender != CUSTOMER_RELAY && msg.sender != REGISTRY.get(id).seller) revert NOT_A_PARTY();
        if (r.challenger != address(0)) revert ALREADY_DISPUTED();
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp > r.submittedAt + DISPUTE_WINDOW) revert WINDOW_CLOSED();
        if (REGISTRY.state(id) == IReceivableRegistry.State.Repaid) revert ALREADY_SETTLED();

        r.challenger = msg.sender;
        // forge-lint: disable-next-line(unsafe-typecast)
        r.disputedAt = uint64(block.timestamp);
        emit Disputed(id, msg.sender);
        USDC.safeTransferFrom(msg.sender, address(this), DISPUTE_BOND);
    }

    /// @notice Decides the open dispute on `id` with an arbiter quorum's ruling `outcome`. A ruling that differs
    ///         from the verdict overturns it and credits the bond to the challenger; one that agrees credits it to
    ///         `TREASURY`. The arbiters sign over the dispute's `disputedAt`. Anyone may submit, up to
    ///         `disputedAt + RULING_TIMEOUT`.
    function resolve(bytes32 id, uint8 outcome, bytes[] calldata sigs) external nonReentrant {
        Record storage r = _records[id];
        _requireOpenDispute(r);
        if (_timedOut(r)) revert RULING_TOO_LATE();
        _checkOutcome(outcome);
        if (!ARBITERS.isQuorum(hashRuling(id, outcome, r.disputedAt), sigs)) revert QUORUM_NOT_MET();

        bool overturned = outcome != r.outcome;
        if (overturned) r.outcome = outcome;
        r.resolved = true;
        emit Resolved(id, outcome, overturned);
        _credit(id, overturned ? r.challenger : TREASURY);
    }

    /// @notice Closes the books on a dispute the arbiters left unruled for more than `RULING_TIMEOUT` (it already
    ///         counts as expired in every view, the verdict standing): credits the bond back to the challenger.
    ///         Anyone may call.
    function expireDispute(bytes32 id) external nonReentrant {
        Record storage r = _records[id];
        _requireOpenDispute(r);
        if (!_timedOut(r)) revert TOO_EARLY();

        r.resolved = true;
        emit DisputeExpired(id);
        _credit(id, r.challenger);
    }

    /// @notice Pays `recipient` its whole credited bond balance. Anyone may call; the USDC goes to `recipient`.
    function claim(address recipient) external nonReentrant {
        uint256 amount = claimable[recipient];
        if (amount == 0) revert NOTHING_TO_CLAIM();
        claimable[recipient] = 0;
        emit BondClaimed(recipient, amount);
        USDC.safeTransfer(recipient, amount);
    }

    // ------------------------------------------------------------------ views

    /// @notice The stored verdict on `id` with its dispute fields (all zero when there is none).
    function verdictOf(bytes32 id) external view returns (Record memory) {
        return _records[id];
    }

    /// @return status The verdict's `Status`.
    /// @return outcome The current stored outcome (0 when there is no verdict).
    function statusOf(bytes32 id) public view returns (Status status, uint8 outcome) {
        Record storage r = _records[id];
        outcome = r.outcome;
        if (r.submittedAt == 0) status = Status.None;
        else if (r.challenger != address(0)) status = r.resolved || _timedOut(r) ? Status.Final : Status.Disputed;
        // forge-lint: disable-next-line(block-timestamp)
        else if (block.timestamp > r.submittedAt + DISPUTE_WINDOW) status = Status.Final;
        else status = Status.Pending;
    }

    /// @notice The outcome once Final, else 0.
    function finalOutcome(bytes32 id) external view returns (uint8) {
        (Status s, uint8 o) = statusOf(id);
        return s == Status.Final ? o : 0;
    }

    /// @notice The current stored outcome (0 when there is no verdict), Final or not.
    function outcomeOf(bytes32 id) external view returns (uint8) {
        return _records[id].outcome;
    }

    /// @notice Whether a dispute on `id` is open (raised, not ruled on, and not past its ruling timeout).
    function isDisputed(bytes32 id) external view returns (bool) {
        Record storage r = _records[id];
        return r.challenger != address(0) && !r.resolved && !_timedOut(r);
    }

    /// @notice The EIP-712 digest evaluators sign for verdict `v`.
    function hashVerdict(Verdict calldata v) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(VERDICT_TYPEHASH, v.id, v.specHash, v.deliverableHash, v.outcome, v.reason, v.issuedAt)
            )
        );
    }

    /// @notice The EIP-712 digest arbiters sign to rule `outcome` on the dispute of `id` raised at `disputedAt`.
    function hashRuling(bytes32 id, uint8 outcome, uint64 disputedAt) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(RULING_TYPEHASH, id, outcome, disputedAt)));
    }

    // ------------------------------------------------------------------ internal

    function _checkOutcome(uint8 outcome) private pure {
        if (outcome != PASS && outcome != FAIL) revert BAD_OUTCOME();
    }

    function _credit(bytes32 id, address recipient) private {
        claimable[recipient] += DISPUTE_BOND;
        emit BondCredited(id, recipient, DISPUTE_BOND);
    }

    /// @dev An unresolved dispute older than `RULING_TIMEOUT`; it counts as expired.
    function _timedOut(Record storage r) private view returns (bool) {
        // A timeout of at least an hour dwarfs any timestamp drift.
        // forge-lint: disable-next-line(block-timestamp)
        return r.challenger != address(0) && !r.resolved && block.timestamp > r.disputedAt + RULING_TIMEOUT;
    }

    function _requireOpenDispute(Record storage r) private view {
        if (r.challenger == address(0) || r.resolved) revert NO_OPEN_DISPUTE();
    }
}
