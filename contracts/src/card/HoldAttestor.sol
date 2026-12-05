// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { EIP712 } from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import { Guarded } from "./Guarded.sol";
import { SignerSet } from "./SignerSet.sol";
import { IReceivableRegistry } from "../core/interfaces/IReceivableRegistry.sol";

/// @title HoldAttestor
/// @notice On-chain record that a quorum of independent attestors checked the card hold behind a receivable, with
///         caps that bound the platform's exposure: per job, per card (open holds), per UTC day (attested) and in
///         total (open holds). Attestors sign an EIP-712 `Hold` (domain `CardHoldAttestor` / `1`); anyone may
///         submit it. A hold closes once its receivable is Repaid or Cancelled, or a grace day after the card hold
///         itself expired. When a card hold is cancelled (it can never be captured), the attestors sign a
///         `VoidHold` notice: the hold is marked void for good (which makes its job coverable at once in
///         `StakeVaultV2`) and closed if it was still open.
/// @dev Each receivable id and each card hold (`holdHash`) can be attested once, ever: closing a hold does not
///      free either for reuse. The day counter is never reduced. The guardian can pause new attestations; closing
///      and voiding are never paused, so a pause cannot pin exposure.
contract HoldAttestor is Guarded, EIP712 {
    struct Hold {
        bytes32 id;
        bytes32 holdHash;
        bytes32 cardHash;
        address operator;
        uint256 amount;
        uint64 holdExpiry;
        uint64 deadline;
    }

    /// @dev A stored hold; `operator` is non-zero for every id ever attested.
    struct Record {
        address operator;
        uint64 holdExpiry;
        bool open;
        bool void_;
        bytes32 cardHash;
        bytes32 holdHash;
        uint256 amount;
    }

    bytes32 public constant HOLD_TYPEHASH = keccak256(
        "Hold(bytes32 id,bytes32 holdHash,bytes32 cardHash,address operator,uint256 amount,uint64 holdExpiry,uint64 deadline)"
    );
    bytes32 public constant VOID_TYPEHASH = keccak256("VoidHold(bytes32 id,bytes32 holdHash,uint64 issuedAt)");
    /// @notice How long after the card hold's expiry a hold may be closed whatever its receivable's state.
    uint256 public constant CLOSE_GRACE = 1 days;
    /// @notice Latest a card hold may expire, counted from its attestation.
    uint256 public constant MAX_HOLD_TERM = 31 days;
    /// @notice Oldest void notice (by `issuedAt`) that may still be submitted.
    uint256 public constant MAX_NOTICE_AGE = 1 days;

    SignerSet public immutable ATTESTORS;
    IReceivableRegistry public immutable REGISTRY;
    /// @notice Hard ceiling, fixed at deployment, for every cap.
    uint256 public immutable CAP_LIMIT;

    /// @notice Largest single hold.
    uint256 public maxPerJob;
    /// @notice Largest sum of open holds on one card.
    uint256 public maxPerCard;
    /// @notice Largest sum attested in one UTC day (`block.timestamp / 1 days`).
    uint256 public maxPerDay;
    /// @notice Largest sum of all open holds.
    uint256 public maxOpenTotal;

    /// @notice Sum of open hold amounts per card fingerprint hash.
    mapping(bytes32 => uint256) public openByCard;
    /// @notice Sum of all open hold amounts.
    uint256 public openTotal;
    /// @notice Sum attested per UTC day; never reduced.
    mapping(uint256 => uint256) public attestedOn;
    /// @notice Whether a card hold (Stripe payment intent id hash) was ever attested.
    mapping(bytes32 => bool) public holdUsed;

    mapping(bytes32 => Record) private _holds;

    event MaxPerJobSet(uint256 previous, uint256 max);
    event MaxPerCardSet(uint256 previous, uint256 max);
    event MaxPerDaySet(uint256 previous, uint256 max);
    event MaxOpenTotalSet(uint256 previous, uint256 max);
    event HoldAttested(
        bytes32 indexed id,
        bytes32 indexed holdHash,
        bytes32 indexed cardHash,
        address operator,
        uint256 amount,
        uint64 holdExpiry
    );
    event HoldClosed(bytes32 indexed id, uint256 amount);
    event HoldVoided(bytes32 indexed id);

    error ZERO_ADDRESS();
    error ZERO_AMOUNT();
    error ALREADY_ATTESTED();
    error HOLD_USED();
    error EXPIRED();
    error HOLD_TOO_LONG();
    error ABOVE_JOB_CAP();
    error ABOVE_CARD_CAP();
    error ABOVE_DAY_CAP();
    error ABOVE_TOTAL_CAP();
    error QUORUM_NOT_MET();
    error NOT_OPEN();
    error NOT_CLOSABLE();
    error NOT_ATTESTED();
    error ALREADY_VOID();
    error STALE_NOTICE();
    error ABOVE_CAP_LIMIT(uint256 value, uint256 limit);

    /// @param attestors_ The attestor set whose quorum signs holds.
    /// @param registry_ The live `ReceivableRegistry`, read by `close`.
    /// @param capLimit_ Hard ceiling for every cap, now and after any owner change.
    /// @param maxPerJob_ Initial `maxPerJob`.
    /// @param maxPerCard_ Initial `maxPerCard`.
    /// @param maxPerDay_ Initial `maxPerDay`.
    /// @param maxOpenTotal_ Initial `maxOpenTotal`.
    /// @param owner_ The owner (the governance timelock).
    /// @param guardian_ May pause attestations; zero for none.
    constructor(
        SignerSet attestors_,
        IReceivableRegistry registry_,
        uint256 capLimit_,
        uint256 maxPerJob_,
        uint256 maxPerCard_,
        uint256 maxPerDay_,
        uint256 maxOpenTotal_,
        address owner_,
        address guardian_
    ) Guarded(owner_, guardian_) EIP712("CardHoldAttestor", "1") {
        if (address(attestors_) == address(0) || address(registry_) == address(0)) {
            revert ZERO_ADDRESS();
        }
        ATTESTORS = attestors_;
        REGISTRY = registry_;
        CAP_LIMIT = capLimit_;
        _setMaxPerJob(maxPerJob_);
        _setMaxPerCard(maxPerCard_);
        _setMaxPerDay(maxPerDay_);
        _setMaxOpenTotal(maxOpenTotal_);
    }

    // ------------------------------------------------------------------ owner

    /// @notice Sets the largest single hold, at most `CAP_LIMIT`.
    function setMaxPerJob(uint256 max) external onlyOwner {
        _setMaxPerJob(max);
    }

    /// @notice Sets the largest open sum per card, at most `CAP_LIMIT`. Lowering it below a card's open sum only
    ///         blocks new holds on that card.
    function setMaxPerCard(uint256 max) external onlyOwner {
        _setMaxPerCard(max);
    }

    /// @notice Sets the largest sum attested per UTC day, at most `CAP_LIMIT`.
    function setMaxPerDay(uint256 max) external onlyOwner {
        _setMaxPerDay(max);
    }

    /// @notice Sets the largest sum of all open holds, at most `CAP_LIMIT`.
    function setMaxOpenTotal(uint256 max) external onlyOwner {
        _setMaxOpenTotal(max);
    }

    // ------------------------------------------------------------------ holds

    /// @notice Records hold `h` as open when an attestor quorum signed it, it is still attestable
    ///         (`block.timestamp <= deadline` and before `holdExpiry`, which is at most `MAX_HOLD_TERM` ahead) and
    ///         it fits every cap. Anyone may submit.
    function attest(Hold calldata h, bytes[] calldata sigs) external whenNotPaused {
        if (_holds[h.id].operator != address(0)) revert ALREADY_ATTESTED();
        if (holdUsed[h.holdHash]) revert HOLD_USED();
        if (h.operator == address(0)) revert ZERO_ADDRESS();
        if (h.amount == 0) revert ZERO_AMOUNT();
        // Deadlines and card hold expiries are hours to days away; validator drift does not matter.
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp > h.deadline || h.holdExpiry <= block.timestamp) revert EXPIRED();
        // A hold that never expires would pin the card and total caps; `close` frees them a day after expiry.
        // forge-lint: disable-next-line(block-timestamp)
        if (h.holdExpiry > block.timestamp + MAX_HOLD_TERM) revert HOLD_TOO_LONG();
        uint256 day = block.timestamp / 1 days;
        _checkCaps(h.cardHash, h.amount, day);
        if (!ATTESTORS.isQuorum(hashHold(h), sigs)) revert QUORUM_NOT_MET();

        _holds[h.id] = Record({
            operator: h.operator,
            holdExpiry: h.holdExpiry,
            open: true,
            void_: false,
            cardHash: h.cardHash,
            holdHash: h.holdHash,
            amount: h.amount
        });
        holdUsed[h.holdHash] = true;
        openByCard[h.cardHash] += h.amount;
        openTotal += h.amount;
        attestedOn[day] += h.amount;
        emit HoldAttested(h.id, h.holdHash, h.cardHash, h.operator, h.amount, h.holdExpiry);
    }

    /// @notice Closes the open hold `id` once its receivable is Repaid or Cancelled, or once
    ///         `block.timestamp > holdExpiry + CLOSE_GRACE`, and gives its amount back to the card and total caps.
    ///         Anyone may call.
    function close(bytes32 id) external {
        Record storage r = _holds[id];
        if (!r.open) revert NOT_OPEN();
        // A grace of a day dwarfs any timestamp drift.
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp <= r.holdExpiry + CLOSE_GRACE) {
            IReceivableRegistry.State s = REGISTRY.state(id);
            if (s != IReceivableRegistry.State.Repaid && s != IReceivableRegistry.State.Cancelled) {
                revert NOT_CLOSABLE();
            }
        }
        _close(id, r);
    }

    /// @notice Marks the hold on `id` void when an attestor quorum signed a `VoidHold` notice over its stored
    ///         `holdHash`, issued within the last `MAX_NOTICE_AGE`: the card hold was cancelled and can never be
    ///         captured. A still open hold is closed as `close` does. A void hold stays void. Anyone may submit,
    ///         also while paused.
    function voidHold(bytes32 id, uint64 issuedAt, bytes[] calldata sigs) external {
        Record storage r = _holds[id];
        if (r.operator == address(0)) revert NOT_ATTESTED();
        if (r.void_) revert ALREADY_VOID();
        // A day-long acceptance window dwarfs any timestamp drift.
        // forge-lint: disable-next-line(block-timestamp)
        if (issuedAt > block.timestamp || issuedAt + MAX_NOTICE_AGE < block.timestamp) revert STALE_NOTICE();
        if (!ATTESTORS.isQuorum(hashVoid(id, r.holdHash, issuedAt), sigs)) revert QUORUM_NOT_MET();

        r.void_ = true;
        emit HoldVoided(id);
        if (r.open) _close(id, r);
    }

    // ------------------------------------------------------------------ views

    /// @return operator The receivable's seller (zero when `id` was never attested).
    /// @return cardHash keccak256 of the card fingerprint.
    /// @return holdHash keccak256 of the Stripe payment intent id.
    /// @return amount The hold amount, in USDC base units.
    /// @return holdExpiry The card hold's `capture_before`.
    /// @return open Whether the hold is open.
    /// @return void_ Whether the attestors declared the card hold cancelled.
    function holdOf(bytes32 id)
        external
        view
        returns (
            address operator,
            bytes32 cardHash,
            bytes32 holdHash,
            uint256 amount,
            uint64 holdExpiry,
            bool open,
            bool void_
        )
    {
        Record storage r = _holds[id];
        return (r.operator, r.cardHash, r.holdHash, r.amount, r.holdExpiry, r.open, r.void_);
    }

    /// @notice Whether the hold on receivable `id` is open.
    function isOpen(bytes32 id) external view returns (bool) {
        return _holds[id].open;
    }

    /// @notice Whether the hold on receivable `id` was declared void (its card hold can never be captured).
    function isVoid(bytes32 id) external view returns (bool) {
        return _holds[id].void_;
    }

    /// @notice The EIP-712 digest attestors sign for hold `h`.
    function hashHold(Hold calldata h) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(HOLD_TYPEHASH, h.id, h.holdHash, h.cardHash, h.operator, h.amount, h.holdExpiry, h.deadline)
            )
        );
    }

    /// @notice The EIP-712 digest attestors sign to declare the hold `holdHash` on `id` void.
    function hashVoid(bytes32 id, bytes32 holdHash, uint64 issuedAt) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(VOID_TYPEHASH, id, holdHash, issuedAt)));
    }

    // ------------------------------------------------------------------ internal

    function _close(bytes32 id, Record storage r) private {
        uint256 amount = r.amount;
        r.open = false;
        openByCard[r.cardHash] -= amount;
        openTotal -= amount;
        emit HoldClosed(id, amount);
    }

    function _checkCaps(bytes32 cardHash, uint256 amount, uint256 day) private view {
        if (amount > maxPerJob) revert ABOVE_JOB_CAP();
        if (openByCard[cardHash] + amount > maxPerCard) revert ABOVE_CARD_CAP();
        if (attestedOn[day] + amount > maxPerDay) revert ABOVE_DAY_CAP();
        if (openTotal + amount > maxOpenTotal) revert ABOVE_TOTAL_CAP();
    }

    function _setMaxPerJob(uint256 max) private {
        _checkCapLimit(max);
        emit MaxPerJobSet(maxPerJob, max);
        maxPerJob = max;
    }

    function _setMaxPerCard(uint256 max) private {
        _checkCapLimit(max);
        emit MaxPerCardSet(maxPerCard, max);
        maxPerCard = max;
    }

    function _setMaxPerDay(uint256 max) private {
        _checkCapLimit(max);
        emit MaxPerDaySet(maxPerDay, max);
        maxPerDay = max;
    }

    function _setMaxOpenTotal(uint256 max) private {
        _checkCapLimit(max);
        emit MaxOpenTotalSet(maxOpenTotal, max);
        maxOpenTotal = max;
    }

    function _checkCapLimit(uint256 value) private view {
        if (value > CAP_LIMIT) revert ABOVE_CAP_LIMIT(value, CAP_LIMIT);
    }
}
