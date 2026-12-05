// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { EIP712 } from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import { ReentrancyGuardTransient } from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import { Guarded } from "./Guarded.sol";
import { HoldAttestor } from "./HoldAttestor.sol";
import { SettlementVault } from "./SettlementVault.sol";
import { SignerSet } from "./SignerSet.sol";
import { VerdictRegistry } from "./VerdictRegistry.sol";
import { ICreditFacility } from "../core/interfaces/ICreditFacility.sol";
import { IReceivableRegistry } from "../core/interfaces/IReceivableRegistry.sol";
import { RepaymentRouter } from "../core/RepaymentRouter.sol";
import { IHRC719 } from "../hedera/IHRC719.sol";
import { HederaResponseCodes } from "../hedera/HederaResponseCodes.sol";

/// @title StakeVaultV2
/// @notice Operator stake, a shared reserve and the loss waterfall for card-backed receivables, with the limits of
///         `StakeVault` (v1) fixed. Operators (the receivables' sellers) bond USDC. A job is registered by locking
///         part of the seller's stake against its financed receivable, which needs an open attested card hold
///         for that seller and the seller's USDC allowance for the advance (for recapture). When a job fails,
///         anyone may `cover` it: the seller's unfrozen stake first, then the reserve (capped per receivable and
///         per operator), the rest is the lenders' loss; what the router and the facility then refund to the
///         seller (undrawn advance, overpayment) is pulled back with the seller's allowance, so a cover costs
///         the seller and the reserve only the lenders' real shortfall. A job whose final verdict is Pass
///         never costs the operator: only the reserve pays, in full or not at all. Attestor-signed chargeback notices (domain
///         `CardStakeVault` / `1`) freeze stake while open and pay a lost chargeback into the settlement float.
/// @dev No privileged path moves funds: the controller only registers jobs, the owner (the governance timelock)
///      only appoints the controller and sets caps, the guardian only pauses `lock`. USDC leaves the vault only to
///      an operator withdrawing its own free stake, through `ROUTER.repay` in a cover, and into the settlement
///      float for a lost chargeback. The vault's USDC balance equals the sum of all stakes plus the reserve
///      (tokens sent to it directly are not accounted for).
contract StakeVaultV2 is Guarded, EIP712, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    uint256 public constant MIN_WITHDRAW_DELAY = 1 days;
    uint256 public constant MAX_WITHDRAW_DELAY = 30 days;
    /// @notice Open locks per operator; bounds the work a cover does to fit the seller's locks to its stake.
    uint256 public constant MAX_LOCKS_PER_OPERATOR = 32;
    /// @notice After the due date plus this grace, any registered job may be covered.
    uint256 public constant COVER_GRACE = 1 days;
    /// @notice How long after its `capturedAt` a captured card shields the operator's stake from a cover.
    uint256 public constant CAPTURE_SHIELD = 7 days;
    /// @notice Oldest chargeback notice (by `issuedAt`) that may still be submitted.
    uint256 public constant MAX_NOTICE_AGE = 1 days;
    bytes32 public constant CHARGEBACK_TYPEHASH =
        keccak256("ChargebackNotice(bytes32 id,uint8 status,uint256 amount,uint64 issuedAt,address vault)");
    uint8 public constant CHARGEBACK_OPENED = 1;
    uint8 public constant CHARGEBACK_WON = 2;
    uint8 public constant CHARGEBACK_LOST = 3;
    uint256 private constant _TOKEN_ALREADY_ASSOCIATED_TO_ACCOUNT = 194;

    IERC20 public immutable USDC;
    RepaymentRouter public immutable ROUTER;
    ICreditFacility public immutable FACILITY;
    IReceivableRegistry public immutable REGISTRY;
    HoldAttestor public immutable HOLDS;
    SignerSet public immutable ATTESTORS;
    VerdictRegistry public immutable VERDICTS;
    SettlementVault public immutable SETTLEMENT;
    uint256 public immutable WITHDRAW_DELAY;
    /// @notice Smallest lock, in USDC base units.
    uint256 public immutable MIN_LOCK;
    /// @notice Extra stake a lock reserves above the advance, in bps of it (room for the lenders' fee), at most 2_000.
    uint256 public immutable LOCK_BUFFER_BPS;
    /// @notice After a receivable of an operator is repaid (its lock released), its stake cannot be withdrawn for
    ///         this long (the chargeback tail), at most 180 days.
    uint256 public immutable WITHDRAW_HOLD;
    /// @notice Hard ceiling, fixed at deployment, for both `maxReservePerCover` and `maxDebtPerOperator`.
    uint256 public immutable RESERVE_CAP_LIMIT;

    /// @notice Constructor settings for the lock buffer and the withdrawal hold.
    struct Hold {
        uint256 lockBufferBps;
        uint256 withdrawHold;
    }

    /// @notice A pending withdrawal: `amount` may be withdrawn from `availableAt` (zero when there is none).
    struct WithdrawRequest {
        uint256 amount;
        uint256 availableAt;
    }

    /// @notice A registered job: `operator` (the receivable's seller) with `amount` of its stake reserved for it.
    ///         `amount` drops to zero when a cover takes the stake; the job stays registered (and coverable) until
    ///         it is released.
    struct Lock {
        address operator;
        uint256 amount;
    }

    /// @notice An attestor-signed chargeback status for receivable `id`: 1 opened, 2 won (the operator keeps the
    ///         money), 3 lost.
    struct ChargebackNotice {
        bytes32 id;
        uint8 status;
        uint256 amount;
        uint64 issuedAt;
        address vault;
    }

    /// @notice A recorded chargeback: `claimed` by the card network, `frozen` of the operator's stake held for it.
    struct Chargeback {
        address operator;
        bool open;
        uint256 claimed;
        uint256 frozen;
    }

    /// @notice Registers jobs (locks); it has no other power.
    address public controller;
    /// @notice The most the reserve pays towards any one receivable, over all its covers.
    uint256 public maxReservePerCover;
    /// @notice The most one operator may owe the reserve from covers: a cover draws the reserve only up to the
    ///         headroom `maxDebtPerOperator - debtOf(operator)`.
    uint256 public maxDebtPerOperator;

    /// @notice USDC bonded for each operator, locked, frozen or neither.
    mapping(address => uint256) public stakeOf;
    /// @notice Sum of each operator's lock amounts; with `frozenOf`, never above its stake.
    mapping(address => uint256) public lockedOf;
    /// @notice Stake frozen by each operator's open chargebacks.
    mapping(address => uint256) public frozenOf;
    mapping(address => WithdrawRequest) public withdrawRequestOf;
    /// @notice When each operator's last job was released as Repaid.
    mapping(address => uint64) public lastReleaseAt;
    /// @notice The job registered for each receivable id (operator zero when there is none).
    mapping(bytes32 => Lock) public lockOf;
    /// @notice The operator each id was ever locked for; kept after release (chargebacks may come later).
    mapping(bytes32 => address) public jobOperator;
    /// @notice What each operator owes the reserve (cover draws and lost-chargeback shortfalls).
    mapping(address => uint256) public debtOf;
    /// @notice What the reserve has paid towards each receivable, net of recaptures.
    mapping(bytes32 => uint256) public reserveUsedOf;
    /// @notice The chargeback recorded for each receivable id (at most one, ever).
    mapping(bytes32 => Chargeback) public chargebackOf;
    /// @notice The shared reserve.
    uint256 public reserve;

    /// @dev Ids a cover has paid for; the settlement vault refuses them.
    mapping(bytes32 => bool) private _covered;

    /// @dev Each operator's ids with a non-zero lock amount, and each id's 1-based position in that list, so a
    ///      cover that takes more stake than is free can shrink the operator's other locks.
    mapping(address => bytes32[]) private _lockIds;
    mapping(bytes32 => uint256) private _lockSlot;

    event ControllerSet(address indexed previous, address indexed controller);
    event MaxReservePerCoverSet(uint256 previous, uint256 max);
    event MaxDebtPerOperatorSet(uint256 previous, uint256 max);
    /// @notice `amount` of `payer`'s bond went to `operator`'s stake (after any debt was repaid).
    event Bonded(address indexed operator, address indexed payer, uint256 amount);
    event WithdrawRequested(address indexed operator, uint256 amount, uint256 availableAt);
    event WithdrawCancelled(address indexed operator);
    event Withdrawn(address indexed operator, uint256 amount);
    event Locked(bytes32 indexed id, address indexed operator, uint256 amount);
    /// @notice The job on `id` was released; `amount` of stake it still held is free again.
    event Released(bytes32 indexed id, address indexed operator, uint256 amount);
    event ReserveFunded(address indexed payer, uint256 amount);
    /// @notice Receivable `id` was covered: `fromStake` of the seller's stake and `fromReserve` of the reserve went
    ///         to the lenders through the router; `lenderLoss` of `owed` is still unpaid.
    event Covered(
        bytes32 indexed id,
        address indexed operator,
        uint256 owed,
        uint256 fromStake,
        uint256 fromReserve,
        uint256 lenderLoss
    );
    /// @notice A cover left less stake than `operator` had asked to withdraw: the request is now `amount`
    ///         (zero: deleted), its clock unchanged.
    event WithdrawTrimmed(address indexed operator, uint256 amount);
    /// @notice A cover took stake reserved for job `id`: it now holds `remaining` (the job stays registered).
    event LockReduced(bytes32 indexed id, address indexed operator, uint256 remaining);
    /// @notice `amount` is owed back to the reserve by `operator` for job `id`.
    event DebtRecorded(address indexed operator, bytes32 indexed id, uint256 amount);
    /// @notice `amount` from `payer` repaid `operator`'s debt into the reserve.
    event DebtRepaid(address indexed operator, address indexed payer, uint256 amount);
    /// @notice After the cover of `id`, `take` of the refund the seller received was pulled back: `toReserve` into
    ///         the reserve (and off its debt), `toStake` into its stake.
    event Recaptured(bytes32 indexed id, address indexed operator, uint256 take, uint256 toReserve, uint256 toStake);
    event ChargebackOpened(bytes32 indexed id, address indexed operator, uint256 amount, uint256 frozen);
    /// @notice The chargeback on `id` was decided: when `lost`, `slashed` of the frozen stake went to the
    ///         settlement float and `shortfall` became the operator's debt.
    event ChargebackResolved(
        bytes32 indexed id, address indexed operator, bool lost, uint256 slashed, uint256 shortfall
    );

    error ZERO_ADDRESS();
    error ZERO_AMOUNT();
    error BAD_WITHDRAW_DELAY(uint256 delay);
    error BAD_BPS(uint256 bps);
    error BAD_WITHDRAW_HOLD(uint256 hold);
    error WITHDRAW_HELD(uint256 until);
    error ASSOCIATION_FAILED(uint256 responseCode);
    error INSUFFICIENT_FREE_STAKE(uint256 requested, uint256 free);
    error NO_WITHDRAW_REQUEST();
    error WITHDRAW_TOO_EARLY(uint256 availableAt);
    error NOTHING_TO_WITHDRAW();
    error HAS_DEBT(uint256 debt);
    error NOT_CONTROLLER();
    error LOCK_EXISTS(bytes32 id);
    error LOCK_TOO_SMALL(uint256 amount, uint256 minLock);
    error TOO_MANY_LOCKS();
    error NOT_FINANCED();
    error NOT_SELLER();
    error NOT_ATTESTED();
    error RECAPTURE_NOT_APPROVED();
    error NO_LOCK(bytes32 id);
    error NOT_RELEASABLE();
    error NOT_LOCKED();
    error NOT_COVERABLE();
    error NOTHING_OWED();
    error NOTHING_TO_PAY();
    error NOTHING_TO_SWEEP();
    error ABOVE_CAP_LIMIT(uint256 value, uint256 limit);
    error BAD_STATUS();
    error WRONG_VAULT();
    error STALE_NOTICE();
    error QUORUM_NOT_MET();
    error UNKNOWN_JOB();
    error CHARGEBACK_EXISTS();
    error NO_OPEN_CHARGEBACK();
    error VERDICT_NOT_FINAL();

    /// @param router_ The live `RepaymentRouter`; USDC, the facility and the registry are read from it.
    /// @param holds_ The hold attestor a lock needs an open hold in.
    /// @param attestors_ The attestor set whose quorum signs chargeback notices.
    /// @param verdicts_ The verdict registry (a Fail makes a job coverable; a Pass spares the operator); zero for none.
    /// @param settlement_ The settlement float a lost chargeback is paid into.
    /// @param withdrawDelay_ Seconds between a withdrawal request and the withdrawal, within 1 to 30 days.
    /// @param minLock_ Smallest lock, in USDC base units.
    /// @param hold_ The lock buffer (extra lock above the advance, in bps, at most 2_000) and the withdrawal hold
    ///        (seconds a withdrawal waits after a repaid job's release, at most 180 days). Grouped in a struct so
    ///        the deploy script's `new` expression stays within the stack limit.
    /// @param maxReservePerCover_ Initial cap on what the reserve pays towards one receivable.
    /// @param maxDebtPerOperator_ Initial cap on what one operator may owe the reserve from covers.
    /// @param reserveCapLimit_ Hard ceiling for both caps, now and after any owner change.
    /// @param controller_ Registers jobs.
    /// @param owner_ The owner (the governance timelock).
    /// @param guardian_ May pause `lock`; zero for none.
    constructor(
        RepaymentRouter router_,
        HoldAttestor holds_,
        SignerSet attestors_,
        VerdictRegistry verdicts_,
        SettlementVault settlement_,
        uint256 withdrawDelay_,
        uint256 minLock_,
        Hold memory hold_,
        uint256 maxReservePerCover_,
        uint256 maxDebtPerOperator_,
        uint256 reserveCapLimit_,
        address controller_,
        address owner_,
        address guardian_
    ) Guarded(owner_, guardian_) EIP712("CardStakeVault", "1") {
        if (
            address(router_) == address(0) || address(holds_) == address(0) || address(attestors_) == address(0)
                || address(settlement_) == address(0) || controller_ == address(0)
        ) revert ZERO_ADDRESS();
        if (withdrawDelay_ < MIN_WITHDRAW_DELAY || withdrawDelay_ > MAX_WITHDRAW_DELAY) {
            revert BAD_WITHDRAW_DELAY(withdrawDelay_);
        }
        if (hold_.lockBufferBps > 2_000) revert BAD_BPS(hold_.lockBufferBps);
        if (hold_.withdrawHold > 180 days) revert BAD_WITHDRAW_HOLD(hold_.withdrawHold);
        LOCK_BUFFER_BPS = hold_.lockBufferBps;
        WITHDRAW_HOLD = hold_.withdrawHold;
        ROUTER = router_;
        USDC = router_.USDC();
        FACILITY = router_.FACILITY();
        REGISTRY = router_.REGISTRY();
        HOLDS = holds_;
        ATTESTORS = attestors_;
        VERDICTS = verdicts_;
        SETTLEMENT = settlement_;
        WITHDRAW_DELAY = withdrawDelay_;
        MIN_LOCK = minLock_;
        RESERVE_CAP_LIMIT = reserveCapLimit_;
        _checkCapLimit(maxReservePerCover_);
        _checkCapLimit(maxDebtPerOperator_);
        maxReservePerCover = maxReservePerCover_;
        maxDebtPerOperator = maxDebtPerOperator_;
        controller = controller_;
        emit ControllerSet(address(0), controller_);

        uint256 rc = IHRC719(address(USDC)).associate();
        // SUCCESS is the positive constant 22, so both casts are lossless (as in RepaymentRouter).
        // forge-lint: disable-next-line(unsafe-typecast)
        if (rc != uint256(uint64(HederaResponseCodes.SUCCESS)) && rc != _TOKEN_ALREADY_ASSOCIATED_TO_ACCOUNT) {
            revert ASSOCIATION_FAILED(rc);
        }
    }

    // ------------------------------------------------------------------ owner

    /// @notice Appoints the controller.
    function setController(address controller_) external onlyOwner {
        if (controller_ == address(0)) revert ZERO_ADDRESS();
        emit ControllerSet(controller, controller_);
        controller = controller_;
    }

    /// @notice Sets the cap on what the reserve pays towards one receivable, at most `RESERVE_CAP_LIMIT`.
    function setMaxReservePerCover(uint256 max) external onlyOwner {
        _checkCapLimit(max);
        uint256 previous = maxReservePerCover;
        maxReservePerCover = max;
        emit MaxReservePerCoverSet(previous, max);
    }

    /// @notice Sets the cap on what one operator may owe the reserve from covers, at most `RESERVE_CAP_LIMIT`.
    function setMaxDebtPerOperator(uint256 max) external onlyOwner {
        _checkCapLimit(max);
        uint256 previous = maxDebtPerOperator;
        maxDebtPerOperator = max;
        emit MaxDebtPerOperatorSet(previous, max);
    }

    // ------------------------------------------------------------------ stake

    /// @notice Pays `amount` USDC from the caller for `operator`: first towards its debt (into the reserve), the
    ///         rest into its stake.
    function bond(address operator, uint256 amount) external nonReentrant {
        if (amount == 0) revert ZERO_AMOUNT();
        if (operator == address(0)) revert ZERO_ADDRESS();
        USDC.safeTransferFrom(msg.sender, address(this), amount);

        uint256 repaid = _repayDebt(operator, msg.sender, amount);
        uint256 credited = amount - repaid;
        if (credited != 0) {
            stakeOf[operator] += credited;
            emit Bonded(operator, msg.sender, credited);
        }
    }

    /// @notice Pulls `min(debtOf, allowance, balance)` of `operator`'s USDC into the reserve against its debt.
    ///         Anyone may call.
    function sweepDebt(address operator) external nonReentrant {
        uint256 amount = debtOf[operator];
        uint256 allowance = USDC.allowance(operator, address(this));
        if (allowance < amount) amount = allowance;
        uint256 balance = USDC.balanceOf(operator);
        if (balance < amount) amount = balance;
        if (amount == 0) revert NOTHING_TO_SWEEP();
        // By design: the operator's own approved USDC, pulled only against its own debt, into the reserve.
        // forge-lint: disable-next-line(arbitrary-send-erc20)
        USDC.safeTransferFrom(operator, address(this), amount);
        _repayDebt(operator, operator, amount);
    }

    /// @notice Asks to withdraw `amount` of the caller's free stake after `WITHDRAW_DELAY`. Replaces any earlier
    ///         request and restarts the clock. The requested stake stays staked (lockable and slashable) until
    ///         `withdraw` pays it out. Not while the caller has debt.
    function requestWithdraw(uint256 amount) external {
        _noDebt(msg.sender);
        if (amount == 0) revert ZERO_AMOUNT();
        uint256 free = freeStakeOf(msg.sender);
        if (amount > free) revert INSUFFICIENT_FREE_STAKE(amount, free);
        uint256 availableAt = block.timestamp + WITHDRAW_DELAY;
        withdrawRequestOf[msg.sender] = WithdrawRequest({ amount: amount, availableAt: availableAt });
        emit WithdrawRequested(msg.sender, amount, availableAt);
    }

    /// @notice Clears the caller's withdrawal request.
    function cancelWithdraw() external {
        if (withdrawRequestOf[msg.sender].availableAt == 0) revert NO_WITHDRAW_REQUEST();
        delete withdrawRequestOf[msg.sender];
        emit WithdrawCancelled(msg.sender);
    }

    /// @notice Pays the caller `min(requested, freeStakeOf(caller))` once the request has matured, and clears it.
    ///         Not while the caller has debt.
    function withdraw() external nonReentrant {
        _noDebt(msg.sender);
        // A hold of at most 180 days dwarfs any timestamp drift.
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp < uint256(lastReleaseAt[msg.sender]) + WITHDRAW_HOLD) {
            revert WITHDRAW_HELD(uint256(lastReleaseAt[msg.sender]) + WITHDRAW_HOLD);
        }
        WithdrawRequest memory r = withdrawRequestOf[msg.sender];
        if (r.availableAt == 0) revert NO_WITHDRAW_REQUEST();
        // A delay of at least a day dwarfs any timestamp drift.
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp < r.availableAt) revert WITHDRAW_TOO_EARLY(r.availableAt);
        uint256 free = freeStakeOf(msg.sender);
        uint256 amount = r.amount < free ? r.amount : free;
        if (amount == 0) revert NOTHING_TO_WITHDRAW();

        delete withdrawRequestOf[msg.sender];
        stakeOf[msg.sender] -= amount;
        USDC.safeTransfer(msg.sender, amount);
        emit Withdrawn(msg.sender, amount);
    }

    /// @return The part of `operator`'s stake neither locked against a job nor frozen by a chargeback.
    function freeStakeOf(address operator) public view returns (uint256) {
        return _headroom(stakeOf[operator], lockedOf[operator] + frozenOf[operator]);
    }

    // ------------------------------------------------------------------ locks

    /// @notice Registers a card-backed job: reserves `min(free stake, advance)` of `operator`'s stake against
    ///         receivable `id`, so the job's exposure is backed by all the stake there is up to the advance. The
    ///         amount is computed here, at lock time (a dust bond just before cannot make the call revert); it must
    ///         be at least `minAmount` and `MIN_LOCK`. `id` must be Financed with `operator` as its seller and an
    ///         open hold attested for `operator` for at least the receivable's amount; `operator` must have approved
    ///         this vault for at least the advance (the recapture allowance). Controller only; not while paused.
    ///         One lock per id, at most `MAX_LOCKS_PER_OPERATOR` open locks per operator, none while it has debt.
    ///         The recapture allowance is checked per job: one allowance backs all the operator's open jobs, so a
    ///         seller with several should approve at least the sum of their advances (a shielded cover that cannot
    ///         recapture records debt).
    /// @return amount The stake locked.
    function lock(bytes32 id, address operator, uint256 minAmount) external whenNotPaused returns (uint256 amount) {
        if (msg.sender != controller) revert NOT_CONTROLLER();
        if (operator == address(0)) revert ZERO_ADDRESS();
        if (lockOf[id].operator != address(0)) revert LOCK_EXISTS(id);
        if (REGISTRY.state(id) != IReceivableRegistry.State.Financed) revert NOT_FINANCED();
        ICreditFacility.FacilityInfo memory info = FACILITY.facilityInfo(id);
        if (info.seller != operator) revert NOT_SELLER();
        // Only the attested operator, amount and state are needed.
        // forge-lint: disable-next-line(unused-return)
        (address attested,,, uint256 held,, bool open,) = HOLDS.holdOf(id);
        if (!open || attested != operator || held < info.receivableAmount) revert NOT_ATTESTED();
        if (USDC.allowance(operator, address(this)) < info.funded) revert RECAPTURE_NOT_APPROVED();
        _noDebt(operator);
        if (_lockIds[operator].length >= MAX_LOCKS_PER_OPERATOR) revert TOO_MANY_LOCKS();
        uint256 free = freeStakeOf(operator);
        uint256 target = info.funded + info.funded * LOCK_BUFFER_BPS / 10_000;
        amount = free < target ? free : target;
        uint256 required = minAmount > MIN_LOCK ? minAmount : MIN_LOCK;
        if (required == 0) required = 1;
        if (amount < required) revert LOCK_TOO_SMALL(amount, required);

        lockOf[id] = Lock({ operator: operator, amount: amount });
        jobOperator[id] = operator;
        lockedOf[operator] += amount;
        _lockIds[operator].push(id);
        _lockSlot[id] = _lockIds[operator].length;
        emit Locked(id, operator, amount);
    }

    /// @notice Releases the job on `id` and frees any stake it still holds, once the receivable is Repaid.
    ///         Anyone may call.
    function release(bytes32 id) external {
        Lock memory l = lockOf[id];
        if (l.operator == address(0)) revert NO_LOCK(id);
        if (REGISTRY.state(id) != IReceivableRegistry.State.Repaid) revert NOT_RELEASABLE();
        if (l.amount != 0) _unlock(id, l.operator, l.amount);
        delete lockOf[id];
        // A timestamp fits in 64 bits for the life of the chain.
        // forge-lint: disable-next-line(unsafe-typecast)
        lastReleaseAt[l.operator] = uint64(block.timestamp);
        emit Released(id, l.operator, l.amount);
    }

    /// @notice Whether a cover has paid the lenders of `id` (then the card capture can no longer settle it).
    function wasCovered(bytes32 id) external view returns (bool) {
        return _covered[id];
    }

    /// @return The number of `operator`'s locks that hold stake.
    function lockCountOf(address operator) external view returns (uint256) {
        return _lockIds[operator].length;
    }

    // ------------------------------------------------------------------ reserve

    /// @notice Pays `amount` USDC from the caller into the shared reserve.
    function fundReserve(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZERO_AMOUNT();
        USDC.safeTransferFrom(msg.sender, address(this), amount);
        reserve += amount;
        emit ReserveFunded(msg.sender, amount);
    }

    // ------------------------------------------------------------------ cover

    /// @notice Pays the lenders of the registered job `id` what they are owed: the seller's unfrozen stake
    ///         (locked or not) first, then the reserve (capped per receivable and per operator); any rest is the
    ///         lenders' loss. The reserve's part becomes the seller's debt. When the job's final verdict is Pass,
    ///         only the reserve pays, in full or not at all, and no debt is recorded for it. Anyone may cover once the receivable is
    ///         Overdue or Defaulted, its due date plus `COVER_GRACE` has passed, its final verdict is Fail, or its
    ///         card hold was declared void (that last ground waits while the verdict is Pending or Disputed).
    ///         After the repayment, the refund the seller received from the router and the facility is pulled
    ///         back (up to what the cover paid and the seller's allowance); what of it could not be pulled back
    ///         stays the seller's debt to the extent it should have refilled the reserve. A covered id can no longer
    ///         be settled by the `SettlementVault`. A passed job the reserve cannot pay in full only has its lock
    ///         emptied: nothing is paid, the id is not marked covered, and the card can still settle it.
    /// @dev Effects and the event first (stake, reserve, debt, the job's lock, the seller's other locks and
    ///      withdrawal request), then an exact approval that `ROUTER.repay` uses up in full, then the recapture.
    function cover(bytes32 id) external nonReentrant {
        Lock memory l = lockOf[id];
        if (l.operator == address(0)) revert NOT_LOCKED();
        _requireCoverable(id);
        address operator = l.operator;
        bool passed = _passed(id);
        (uint256 owed, uint256 fromStake, uint256 fromReserve, uint256 lenderLoss) = _waterfall(id, operator, passed);
        if (owed == 0) revert NOTHING_OWED();
        uint256 pay = fromStake + fromReserve;
        if (pay == 0) {
            // A passed job never costs the operator: with no reserve to pay, its stake is still set free.
            if (!passed || l.amount == 0) revert NOTHING_TO_PAY();
            _emptyLock(id, operator, l.amount);
            return;
        }

        _covered[id] = true;

        stakeOf[operator] -= fromStake;
        if (fromReserve != 0) {
            reserve -= fromReserve;
            reserveUsedOf[id] += fromReserve;
            if (!passed) {
                debtOf[operator] += fromReserve;
                emit DebtRecorded(operator, id, fromReserve);
            }
        }
        if (l.amount != 0) _emptyLock(id, operator, l.amount);
        _fitToStake(operator);
        emit Covered(id, operator, owed, fromStake, fromReserve, lenderLoss);

        uint256 before = USDC.balanceOf(operator);
        USDC.forceApprove(address(ROUTER), pay);
        // nonReentrant; the recapture has to measure what this repayment refunded to the seller, so it follows it.
        // forge-lint: disable-next-line(reentrancy-no-eth)
        ROUTER.repay(id, pay);
        uint256 refund = _headroom(USDC.balanceOf(operator), before);
        _recapture(id, operator, refund, pay, fromReserve, passed);
    }

    /// @return owed What the lenders of `id` are owed now (`ROUTER.lenderDue`).
    /// @return fromStake `min(owed, stakeOf - frozenOf)`; zero when no job is registered for `id` or its final
    ///         verdict is Pass.
    /// @return fromReserve `min(owed - fromStake, reserve, maxReservePerCover - reserveUsedOf(id))`, also capped
    ///         by `maxDebtPerOperator - debtOf(operator)` unless the job passed (each difference saturating at
    ///         zero); zero when no job is registered for `id`.
    /// @return lenderLoss `owed - fromStake - fromReserve`, before any recapture.
    function previewCover(bytes32 id)
        external
        view
        returns (uint256 owed, uint256 fromStake, uint256 fromReserve, uint256 lenderLoss)
    {
        address operator = lockOf[id].operator;
        if (operator == address(0)) {
            owed = ROUTER.lenderDue(id);
            return (owed, 0, 0, owed);
        }
        return _waterfall(id, operator, _passed(id));
    }

    // ------------------------------------------------------------------ chargebacks

    /// @notice Records an opened chargeback (status 1) on a job: freezes `min(amount, free stake)` of its
    ///         operator, which then can be neither withdrawn, locked nor taken by a cover. Anyone may submit an
    ///         attestor-signed notice; one chargeback per id, ever.
    function openChargeback(ChargebackNotice calldata n, bytes[] calldata sigs) external {
        if (n.status != CHARGEBACK_OPENED) revert BAD_STATUS();
        _checkNotice(n, sigs);
        address operator = jobOperator[n.id];
        if (operator == address(0)) revert UNKNOWN_JOB();
        if (chargebackOf[n.id].operator != address(0)) revert CHARGEBACK_EXISTS();
        if (n.amount == 0) revert ZERO_AMOUNT();

        uint256 free = freeStakeOf(operator);
        uint256 frozen = n.amount < free ? n.amount : free;
        frozenOf[operator] += frozen;
        chargebackOf[n.id] = Chargeback({ operator: operator, open: true, claimed: n.amount, frozen: frozen });
        emit ChargebackOpened(n.id, operator, n.amount, frozen);
    }

    /// @notice Decides the open chargeback on a job: won (status 2) unfreezes the stake; lost (status 3) pays the
    ///         frozen stake into the settlement float and adds the unfrozen rest of the claim to the operator's
    ///         debt. Anyone may submit an attestor-signed notice.
    function resolveChargeback(ChargebackNotice calldata n, bytes[] calldata sigs) external nonReentrant {
        if (n.status != CHARGEBACK_WON && n.status != CHARGEBACK_LOST) revert BAD_STATUS();
        _checkNotice(n, sigs);
        Chargeback storage cb = chargebackOf[n.id];
        if (!cb.open) revert NO_OPEN_CHARGEBACK();

        address operator = cb.operator;
        uint256 frozen = cb.frozen;
        bool lost = n.status == CHARGEBACK_LOST;
        cb.open = false;
        frozenOf[operator] -= frozen;
        if (!lost) {
            emit ChargebackResolved(n.id, operator, false, 0, 0);
            return;
        }
        uint256 shortfall = cb.claimed - frozen;
        stakeOf[operator] -= frozen;
        if (shortfall != 0) {
            debtOf[operator] += shortfall;
            emit DebtRecorded(operator, n.id, shortfall);
        }
        _fitToStake(operator);
        emit ChargebackResolved(n.id, operator, true, frozen, shortfall);
        if (frozen != 0) {
            USDC.forceApprove(address(SETTLEMENT), frozen);
            SETTLEMENT.fundFloat(frozen, n.id);
        }
    }

    /// @notice The EIP-712 digest attestors sign for chargeback notice `n`.
    function hashChargeback(ChargebackNotice calldata n) public view returns (bytes32) {
        return
            _hashTypedDataV4(keccak256(abi.encode(CHARGEBACK_TYPEHASH, n.id, n.status, n.amount, n.issuedAt, n.vault)));
    }

    // ------------------------------------------------------------------ internal

    /// @dev `lossWaterfall` in `packages/engine/src/jobPolicy.ts` with the reserve capped per receivable and, for a
    ///      job that did not pass, per operator; frozen stake is out of reach. Under the Pass shield the reserve
    ///      pays everything owed or nothing. `fromStake + fromReserve +
    ///      lenderLoss == owed` always.
    function _waterfall(bytes32 id, address operator, bool passed)
        private
        view
        returns (uint256 owed, uint256 fromStake, uint256 fromReserve, uint256 lenderLoss)
    {
        owed = ROUTER.lenderDue(id);
        if (!passed) {
            uint256 stake = _headroom(stakeOf[operator], frozenOf[operator]);
            fromStake = owed < stake ? owed : stake;
        }
        uint256 rest = owed - fromStake;
        fromReserve = rest < reserve ? rest : reserve;
        uint256 capLeft = _headroom(maxReservePerCover, reserveUsedOf[id]);
        if (capLeft < fromReserve) fromReserve = capLeft;
        if (!passed) {
            uint256 debtLeft = _headroom(maxDebtPerOperator, debtOf[operator]);
            if (debtLeft < fromReserve) fromReserve = debtLeft;
        } else if (fromReserve < owed) {
            // A shielded cover pays in full or not at all: the undrawn advance only comes back on the repayment
            // that completes the receivable, and only inside a cover can it be recaptured (or recorded as debt).
            fromReserve = 0;
        }
        lenderLoss = rest - fromReserve;
    }

    /// @dev Pulls back up to `min(refund, pay, allowance)` from the seller after a cover; a failed pull is
    ///      swallowed (nothing is recaptured). The reserve's part of this cover is made whole first (and the
    ///      seller's debt for it cancelled, unless the job passed and none was recorded); the rest restores stake.
    ///      The part of `min(refund, pay)` that was not pulled back but would have refilled the reserve stays the
    ///      seller's debt, outside `maxDebtPerOperator` (the seller holds that USDC). Without the Pass shield that
    ///      debt already exists (the reserve's part was recorded as debt and only a recapture cancels it), and
    ///      the rest would only have restored the seller's own stake. Under the shield no debt was recorded and
    ///      the reserve paid everything, so the whole unrecaptured part is recorded here.
    function _recapture(bytes32 id, address operator, uint256 refund, uint256 pay, uint256 fromReserve, bool passed)
        private
    {
        uint256 due = refund < pay ? refund : pay;
        uint256 take = due;
        uint256 allowance = USDC.allowance(operator, address(this));
        if (allowance < take) take = allowance;
        if (take != 0 && !USDC.trySafeTransferFrom(operator, address(this), take)) take = 0;
        if (passed && due != take) {
            debtOf[operator] += due - take;
            // forge-lint: disable-next-line(reentrancy-events)
            emit DebtRecorded(operator, id, due - take);
        }
        if (take == 0) return;

        uint256 toReserve = take < fromReserve ? take : fromReserve;
        uint256 toStake = take - toReserve;
        if (toReserve != 0) {
            reserve += toReserve;
            reserveUsedOf[id] -= toReserve;
            if (!passed) debtOf[operator] -= toReserve;
        }
        if (toStake != 0) stakeOf[operator] += toStake;
        // forge-lint: disable-next-line(reentrancy-events)
        emit Recaptured(id, operator, take, toReserve, toStake);
    }

    /// @dev Takes up to `amount` off `operator`'s debt into the reserve; returns what it took.
    function _repayDebt(address operator, address payer, uint256 amount) private returns (uint256 repaid) {
        uint256 debt = debtOf[operator];
        repaid = amount < debt ? amount : debt;
        if (repaid != 0) {
            debtOf[operator] = debt - repaid;
            reserve += repaid;
            emit DebtRepaid(operator, payer, repaid);
        }
    }

    /// @dev Overdue, Defaulted, past the due date plus grace, a final Fail, or a void hold. A cover grounded only
    ///      on the void hold waits while the verdict is Pending or Disputed, so a customer's dispute can still land
    ///      before the receivable is repaid.
    function _requireCoverable(bytes32 id) private view {
        IReceivableRegistry.Receivable memory r = REGISTRY.get(id);
        if (r.state == IReceivableRegistry.State.Overdue || r.state == IReceivableRegistry.State.Defaulted) return;
        // A grace of a day dwarfs any timestamp drift.
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp > uint256(r.dueDate) + COVER_GRACE) return;
        if (address(VERDICTS) == address(0)) {
            if (!HOLDS.isVoid(id)) revert NOT_COVERABLE();
            return;
        }
        (VerdictRegistry.Status status, uint8 outcome) = VERDICTS.statusOf(id);
        bool final_ = status == VerdictRegistry.Status.Final;
        if (final_ && outcome == VERDICTS.FAIL()) return;
        if (!HOLDS.isVoid(id)) revert NOT_COVERABLE();
        if (status == VerdictRegistry.Status.Pending || status == VerdictRegistry.Status.Disputed) {
            revert VERDICT_NOT_FINAL();
        }
    }

    /// @dev The job's verdict is final and Pass, or its card was captured less than `CAPTURE_SHIELD` ago (the customer paid).
    function _passed(bytes32 id) private view returns (bool) {
        uint256 captured = SETTLEMENT.capturedAt(id);
        // A week dwarfs any timestamp drift.
        // forge-lint: disable-next-line(block-timestamp)
        if (captured != 0 && block.timestamp < captured + CAPTURE_SHIELD) return true;
        if (address(VERDICTS) == address(0)) return false;
        return VERDICTS.finalOutcome(id) == VERDICTS.PASS();
    }

    function _emptyLock(bytes32 id, address operator, uint256 amount) private {
        _unlock(id, operator, amount);
        lockOf[id].amount = 0;
        emit LockReduced(id, operator, 0);
    }

    function _checkNotice(ChargebackNotice calldata n, bytes[] calldata sigs) private view {
        if (n.vault != address(this)) revert WRONG_VAULT();
        // A day-long acceptance window dwarfs any timestamp drift.
        // forge-lint: disable-next-line(block-timestamp)
        if (n.issuedAt > block.timestamp || n.issuedAt + MAX_NOTICE_AGE < block.timestamp) revert STALE_NOTICE();
        if (!ATTESTORS.isQuorum(hashChargeback(n), sigs)) revert QUORUM_NOT_MET();
    }

    /// @dev After stake left (a cover, a lost chargeback): shrinks `operator`'s locks (from the end of its lock
    ///      list, at most `MAX_LOCKS_PER_OPERATOR` of them) until they fit its unfrozen stake, and its withdrawal
    ///      request to at most that. An emptied lock leaves the list but its job stays registered.
    function _fitToStake(address operator) private {
        uint256 stake = _headroom(stakeOf[operator], frozenOf[operator]);
        uint256 locked = lockedOf[operator];
        if (locked > stake) {
            uint256 excess = locked - stake;
            bytes32[] storage ids = _lockIds[operator];
            while (excess != 0) {
                bytes32 lid = ids[ids.length - 1];
                uint256 amount = lockOf[lid].amount;
                uint256 cut = amount < excess ? amount : excess;
                excess -= cut;
                if (cut == amount) {
                    _unlock(lid, operator, amount);
                    lockOf[lid].amount = 0;
                } else {
                    lockOf[lid].amount = amount - cut;
                    lockedOf[operator] -= cut;
                }
                emit LockReduced(lid, operator, amount - cut);
            }
        }

        WithdrawRequest storage r = withdrawRequestOf[operator];
        if (r.amount > stake) {
            if (stake == 0) delete withdrawRequestOf[operator];
            else r.amount = stake;
            emit WithdrawTrimmed(operator, stake);
        }
    }

    /// @dev Takes `amount` off `operator`'s locked total and `id` out of its lock list (swap and pop). The caller
    ///      updates or deletes `lockOf[id]`.
    function _unlock(bytes32 id, address operator, uint256 amount) private {
        lockedOf[operator] -= amount;
        bytes32[] storage ids = _lockIds[operator];
        uint256 slot = _lockSlot[id];
        uint256 last = ids.length;
        if (slot != last) {
            bytes32 moved = ids[last - 1];
            ids[slot - 1] = moved;
            _lockSlot[moved] = slot;
        }
        ids.pop();
        delete _lockSlot[id];
    }

    /// @dev `cap - used`, or zero once `used` reached `cap`.
    function _headroom(uint256 cap, uint256 used) private pure returns (uint256) {
        return cap > used ? cap - used : 0;
    }

    function _checkCapLimit(uint256 value) private view {
        if (value > RESERVE_CAP_LIMIT) revert ABOVE_CAP_LIMIT(value, RESERVE_CAP_LIMIT);
    }

    /// @dev Defence in depth: a debtor's stake is usually zero (a bond repays the reserve first), but a lost
    ///      chargeback can leave debt next to unfrozen stake; this check is what then blocks it.
    function _noDebt(address operator) private view {
        uint256 debt = debtOf[operator];
        if (debt != 0) revert HAS_DEBT(debt);
    }
}
