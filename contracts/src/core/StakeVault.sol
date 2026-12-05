// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { ReentrancyGuardTransient } from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import { ICreditFacility } from "./interfaces/ICreditFacility.sol";
import { IReceivableRegistry } from "./interfaces/IReceivableRegistry.sol";
import { RepaymentRouter } from "./RepaymentRouter.sol";
import { IHRC719 } from "../hedera/IHRC719.sol";
import { HederaResponseCodes } from "../hedera/HederaResponseCodes.sol";

/// @title StakeVault
/// @notice Operator stake, a shared reserve and the loss waterfall for card-backed receivables, on chain.
///         Operators (the receivables' sellers) bond USDC. The controller registers a card-backed job by locking
///         part of the seller's stake against its financed receivable; withdrawals wait `WITHDRAW_DELAY`. When a
///         job fails, `cover` pays the lenders through the `RepaymentRouter`: the seller's whole stake first, then
///         the reserve up to `maxReservePerCover` per receivable and up to `maxDebtPerOperator` of unpaid debt per
///         operator, and whatever is left is the lenders' loss.
///         What the reserve pays becomes the seller's debt: until a bond repays it, the seller can neither
///         withdraw nor take a new job.
/// @dev Only registered jobs can be covered: a receivable the controller never locked cannot touch the reserve,
///      because the router sends the buyer's later payment (and the facility its undrawn advance) to the seller,
///      not back to the vault. The owner only appoints the controller and sets the reserve cap: no code path pays
///      stake or reserve to the owner or the controller. USDC leaves the vault only to an operator withdrawing its
///      own stake or through `ROUTER.repay`. The vault's USDC balance equals the sum of all stakes plus the reserve
///      (tokens sent to it directly are not accounted for).
contract StakeVault is Ownable2Step, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    uint256 public constant MIN_WITHDRAW_DELAY = 1 days;
    uint256 public constant MAX_WITHDRAW_DELAY = 30 days;
    /// @notice Open locks per operator; bounds the work a cover does to fit the seller's locks to its stake.
    uint256 public constant MAX_LOCKS_PER_OPERATOR = 32;
    uint256 private constant _TOKEN_ALREADY_ASSOCIATED_TO_ACCOUNT = 194;

    IERC20 public immutable USDC;
    RepaymentRouter public immutable ROUTER;
    ICreditFacility public immutable FACILITY;
    IReceivableRegistry public immutable REGISTRY;
    uint256 public immutable WITHDRAW_DELAY;
    /// @notice Smallest lock, in USDC base units.
    uint256 public immutable MIN_LOCK;
    /// @notice Hard ceiling, fixed at deployment, for both `maxReservePerCover` and `maxDebtPerOperator`.
    uint256 public immutable RESERVE_CAP_LIMIT;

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

    /// @notice Registers jobs (locks) and may cover a registered job at any time.
    address public controller;
    /// @notice The most the reserve pays towards any one receivable, over all its covers.
    uint256 public maxReservePerCover;
    /// @notice The most one operator may owe the reserve: a cover draws the reserve only up to the headroom
    ///         `maxDebtPerOperator - debtOf(operator)`, whatever the number of the operator's registered jobs.
    uint256 public maxDebtPerOperator;

    /// @notice USDC bonded for each operator, locked or not.
    mapping(address => uint256) public stakeOf;
    /// @notice Sum of each operator's lock amounts; never above its stake.
    mapping(address => uint256) public lockedOf;
    mapping(address => WithdrawRequest) public withdrawRequestOf;
    /// @notice The job registered for each receivable id (operator zero when there is none).
    mapping(bytes32 => Lock) public lockOf;
    /// @notice What the reserve paid for each operator's jobs and has not been repaid by a bond.
    mapping(address => uint256) public debtOf;
    /// @notice What the reserve has paid towards each receivable.
    mapping(bytes32 => uint256) public reserveUsedOf;
    /// @notice The shared reserve: only `cover` takes USDC out of it.
    uint256 public reserve;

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
    /// @notice The reserve paid `amount` for `operator`'s job `id`; it is owed back to the reserve.
    event DebtRecorded(address indexed operator, bytes32 indexed id, uint256 amount);
    /// @notice `amount` of `payer`'s bond repaid `operator`'s debt into the reserve.
    event DebtRepaid(address indexed operator, address indexed payer, uint256 amount);

    error ZERO_ADDRESS();
    error ZERO_AMOUNT();
    error BAD_WITHDRAW_DELAY(uint256 delay);
    error ASSOCIATION_FAILED(uint256 responseCode);
    error RENOUNCE_DISABLED();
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
    error NO_LOCK(bytes32 id);
    error NOT_RELEASABLE();
    error NOT_LOCKED();
    error NOT_OVERDUE();
    error NOTHING_OWED();
    error NOTHING_TO_PAY();
    error ABOVE_CAP_LIMIT(uint256 value, uint256 limit);

    modifier onlyController() {
        if (msg.sender != controller) revert NOT_CONTROLLER();
        _;
    }

    /// @param router_ The live `RepaymentRouter`; USDC, the facility and the registry are read from it, so the
    ///        vault can never point at a different stack than the router it repays through.
    /// @param withdrawDelay_ Seconds between a withdrawal request and the withdrawal, within 1 to 30 days.
    /// @param minLock_ Smallest lock, in USDC base units.
    /// @param maxReservePerCover_ Initial cap on what the reserve pays towards one receivable.
    /// @param maxDebtPerOperator_ Initial cap on what one operator may owe the reserve.
    /// @param reserveCapLimit_ Hard ceiling for both caps, now and after any owner change.
    constructor(
        RepaymentRouter router_,
        uint256 withdrawDelay_,
        uint256 minLock_,
        uint256 maxReservePerCover_,
        uint256 maxDebtPerOperator_,
        uint256 reserveCapLimit_,
        address owner_
    ) Ownable(owner_) {
        if (address(router_) == address(0)) revert ZERO_ADDRESS();
        if (withdrawDelay_ < MIN_WITHDRAW_DELAY || withdrawDelay_ > MAX_WITHDRAW_DELAY) {
            revert BAD_WITHDRAW_DELAY(withdrawDelay_);
        }
        ROUTER = router_;
        USDC = router_.USDC();
        FACILITY = router_.FACILITY();
        REGISTRY = router_.REGISTRY();
        WITHDRAW_DELAY = withdrawDelay_;
        MIN_LOCK = minLock_;
        RESERVE_CAP_LIMIT = reserveCapLimit_;
        _checkCapLimit(maxReservePerCover_);
        _checkCapLimit(maxDebtPerOperator_);
        maxReservePerCover = maxReservePerCover_;
        maxDebtPerOperator = maxDebtPerOperator_;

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

    /// @notice Sets the cap on what the reserve pays towards one receivable (zero: the reserve pays nothing), at
    ///         most `RESERVE_CAP_LIMIT`.
    function setMaxReservePerCover(uint256 max) external onlyOwner {
        _checkCapLimit(max);
        uint256 previous = maxReservePerCover;
        maxReservePerCover = max;
        emit MaxReservePerCoverSet(previous, max);
    }

    /// @notice Sets the cap on what one operator may owe the reserve (zero: the reserve pays nothing), at most
    ///         `RESERVE_CAP_LIMIT`. Lowering it below an operator's debt only removes that operator's headroom.
    function setMaxDebtPerOperator(uint256 max) external onlyOwner {
        _checkCapLimit(max);
        uint256 previous = maxDebtPerOperator;
        maxDebtPerOperator = max;
        emit MaxDebtPerOperatorSet(previous, max);
    }

    /// @notice Disabled: without an owner no controller could be appointed again, and stake locked on a
    ///         receivable that never reaches Repaid could only ever be released by the current controller.
    function renounceOwnership() public view override onlyOwner {
        revert RENOUNCE_DISABLED();
    }

    // ------------------------------------------------------------------ stake

    /// @notice Pays `amount` USDC from the caller for `operator`: first towards its debt (into the reserve), the
    ///         rest into its stake.
    function bond(address operator, uint256 amount) external nonReentrant {
        if (amount == 0) revert ZERO_AMOUNT();
        if (operator == address(0)) revert ZERO_ADDRESS();
        USDC.safeTransferFrom(msg.sender, address(this), amount);

        uint256 debt = debtOf[operator];
        uint256 repaid = amount < debt ? amount : debt;
        if (repaid != 0) {
            debtOf[operator] = debt - repaid;
            reserve += repaid;
            emit DebtRepaid(operator, msg.sender, repaid);
        }
        uint256 credited = amount - repaid;
        if (credited != 0) {
            stakeOf[operator] += credited;
            emit Bonded(operator, msg.sender, credited);
        }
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

    /// @return The part of `operator`'s stake not locked against a job.
    function freeStakeOf(address operator) public view returns (uint256) {
        return stakeOf[operator] - lockedOf[operator];
    }

    // ------------------------------------------------------------------ locks

    /// @notice Registers a card-backed job: reserves `amount` (at least `MIN_LOCK`) of `operator`'s free stake
    ///         against receivable `id`, which must be Financed with `operator` as its seller. A matured
    ///         withdrawal request cannot take locked stake out, and only registered jobs can be covered. One lock
    ///         per id, at most `MAX_LOCKS_PER_OPERATOR` open locks per operator, none while it has debt.
    function lock(bytes32 id, address operator, uint256 amount) external onlyController {
        if (operator == address(0)) revert ZERO_ADDRESS();
        if (amount == 0) revert ZERO_AMOUNT();
        if (amount < MIN_LOCK) revert LOCK_TOO_SMALL(amount, MIN_LOCK);
        if (lockOf[id].operator != address(0)) revert LOCK_EXISTS(id);
        if (REGISTRY.state(id) != IReceivableRegistry.State.Financed) revert NOT_FINANCED();
        if (FACILITY.facilityInfo(id).seller != operator) revert NOT_SELLER();
        _noDebt(operator);
        if (_lockIds[operator].length >= MAX_LOCKS_PER_OPERATOR) revert TOO_MANY_LOCKS();
        uint256 free = freeStakeOf(operator);
        if (amount > free) revert INSUFFICIENT_FREE_STAKE(amount, free);

        lockOf[id] = Lock({ operator: operator, amount: amount });
        lockedOf[operator] += amount;
        _lockIds[operator].push(id);
        _lockSlot[id] = _lockIds[operator].length;
        emit Locked(id, operator, amount);
    }

    /// @notice Releases the job on `id` and frees any stake it still holds: the controller at any time, anyone
    ///         once the receivable is Repaid.
    function release(bytes32 id) external {
        Lock memory l = lockOf[id];
        if (l.operator == address(0)) revert NO_LOCK(id);
        if (msg.sender != controller && REGISTRY.state(id) != IReceivableRegistry.State.Repaid) {
            revert NOT_RELEASABLE();
        }
        if (l.amount != 0) _unlock(id, l.operator, l.amount);
        delete lockOf[id];
        emit Released(id, l.operator, l.amount);
    }

    /// @return The number of `operator`'s locks that hold stake.
    function lockCountOf(address operator) external view returns (uint256) {
        return _lockIds[operator].length;
    }

    // ------------------------------------------------------------------ reserve

    /// @notice Pays `amount` USDC from the caller into the shared reserve. Only `cover` takes it out.
    function fundReserve(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZERO_AMOUNT();
        USDC.safeTransferFrom(msg.sender, address(this), amount);
        reserve += amount;
        emit ReserveFunded(msg.sender, amount);
    }

    // ------------------------------------------------------------------ cover

    /// @notice Pays the lenders of the registered job `id` what they are owed: the seller's whole stake (locked or
    ///         not) first, then the reserve (capped per receivable); any rest is the lenders' loss. The reserve's
    ///         part becomes the seller's debt. The controller may cover at any time, anyone once the receivable
    ///         is Overdue or Defaulted. The router pays the lenders pro rata and marks the receivable Repaid when
    ///         they are whole. A partial cover can run again once new stake or reserve (within the cap) arrived.
    /// @dev Effects and the event first (stake, reserve, debt, the job's lock, the seller's other locks and
    ///      withdrawal request), then an exact approval that `ROUTER.repay` uses up in full.
    function cover(bytes32 id) external nonReentrant {
        Lock memory l = lockOf[id];
        if (l.operator == address(0)) revert NOT_LOCKED();
        if (msg.sender != controller) {
            IReceivableRegistry.State s = REGISTRY.state(id);
            if (s != IReceivableRegistry.State.Overdue && s != IReceivableRegistry.State.Defaulted) {
                revert NOT_OVERDUE();
            }
        }
        address operator = l.operator;
        (uint256 owed, uint256 fromStake, uint256 fromReserve, uint256 lenderLoss) = _waterfall(id, operator);
        if (owed == 0) revert NOTHING_OWED();
        uint256 pay = fromStake + fromReserve;
        if (pay == 0) revert NOTHING_TO_PAY();

        stakeOf[operator] -= fromStake;
        if (fromReserve != 0) {
            reserve -= fromReserve;
            reserveUsedOf[id] += fromReserve;
            debtOf[operator] += fromReserve;
            emit DebtRecorded(operator, id, fromReserve);
        }
        if (l.amount != 0) {
            _unlock(id, operator, l.amount);
            lockOf[id].amount = 0;
            emit LockReduced(id, operator, 0);
        }
        _fitToStake(operator);
        emit Covered(id, operator, owed, fromStake, fromReserve, lenderLoss);

        USDC.forceApprove(address(ROUTER), pay);
        ROUTER.repay(id, pay);
    }

    /// @return owed What the lenders of `id` are owed now (`ROUTER.lenderDue`).
    /// @return fromStake `min(owed, stakeOf(operator))`, zero when no job is registered for `id`.
    /// @return fromReserve `min(owed - fromStake, reserve, maxReservePerCover - reserveUsedOf(id),
    ///         maxDebtPerOperator - debtOf(operator))` (each difference saturating at zero), zero when no job is
    ///         registered for `id`.
    /// @return lenderLoss `owed - fromStake - fromReserve`.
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
        return _waterfall(id, operator);
    }

    /// @dev `lossWaterfall` in `packages/engine/src/jobPolicy.ts`, except that the reserve's part is also capped
    ///      by what is left of `maxReservePerCover` for `id` and of `maxDebtPerOperator` for the operator; when a
    ///      cap binds, the lenders' loss is larger than the engine's. `fromStake + fromReserve + lenderLoss == owed` always.
    function _waterfall(bytes32 id, address operator)
        private
        view
        returns (uint256 owed, uint256 fromStake, uint256 fromReserve, uint256 lenderLoss)
    {
        owed = ROUTER.lenderDue(id);
        uint256 stake = stakeOf[operator];
        fromStake = owed < stake ? owed : stake;
        uint256 rest = owed - fromStake;
        fromReserve = rest < reserve ? rest : reserve;
        uint256 capLeft = _headroom(maxReservePerCover, reserveUsedOf[id]);
        if (capLeft < fromReserve) fromReserve = capLeft;
        uint256 debtLeft = _headroom(maxDebtPerOperator, debtOf[operator]);
        if (debtLeft < fromReserve) fromReserve = debtLeft;
        lenderLoss = rest - fromReserve;
    }

    /// @dev After a cover took stake: shrinks `operator`'s locks (from the end of its lock list, at most
    ///      `MAX_LOCKS_PER_OPERATOR` of them) until they fit its stake, and its withdrawal request to at most its
    ///      stake. An emptied lock leaves the list but its job stays registered.
    function _fitToStake(address operator) private {
        uint256 stake = stakeOf[operator];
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

    /// @dev Defence in depth: a debtor has no stake (a bond repays the reserve first), so the free-stake and
    ///      request checks would already refuse it; this names the reason.
    function _noDebt(address operator) private view {
        uint256 debt = debtOf[operator];
        if (debt != 0) revert HAS_DEBT(debt);
    }
}
