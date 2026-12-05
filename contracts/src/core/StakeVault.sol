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
///         Operators (the receivables' sellers) bond USDC; the controller locks part of an operator's stake
///         against a running job; withdrawals wait `WITHDRAW_DELAY`. When a job fails, `cover` pays the lenders
///         through the `RepaymentRouter`: the seller's whole stake first, then the reserve, and whatever is
///         left is the lenders' loss (the same waterfall as `lossWaterfall` in `packages/engine`).
/// @dev The owner only appoints the controller: no code path pays stake or reserve to the owner or the
///      controller. USDC leaves the vault only to an operator withdrawing its own stake or through
///      `ROUTER.repay`. The vault's USDC balance equals the sum of all stakes plus the reserve (tokens sent to
///      it directly are not accounted for).
contract StakeVault is Ownable2Step, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    uint256 public constant MIN_WITHDRAW_DELAY = 1 days;
    uint256 public constant MAX_WITHDRAW_DELAY = 30 days;
    uint256 private constant _TOKEN_ALREADY_ASSOCIATED_TO_ACCOUNT = 194;

    IERC20 public immutable USDC;
    RepaymentRouter public immutable ROUTER;
    ICreditFacility public immutable FACILITY;
    IReceivableRegistry public immutable REGISTRY;
    uint256 public immutable WITHDRAW_DELAY;

    /// @notice A pending withdrawal: `amount` may be withdrawn from `availableAt` (zero when there is none).
    struct WithdrawRequest {
        uint256 amount;
        uint256 availableAt;
    }

    /// @notice `amount` of `operator`'s stake reserved for one receivable's job.
    struct Lock {
        address operator;
        uint256 amount;
    }

    /// @notice Locks stake for jobs and may cover a receivable before its due date.
    address public controller;

    /// @notice USDC bonded for each operator, locked or not.
    mapping(address => uint256) public stakeOf;
    /// @notice Sum of each operator's open locks; never above its stake.
    mapping(address => uint256) public lockedOf;
    mapping(address => WithdrawRequest) public withdrawRequestOf;
    /// @notice The stake locked against each receivable id (operator zero when there is no lock).
    mapping(bytes32 => Lock) public lockOf;
    /// @notice The shared reserve: only `cover` takes USDC out of it.
    uint256 public reserve;

    /// @dev Each operator's open lock ids, and each id's 1-based position in that list, so a cover that takes
    ///      more stake than is free can shrink the operator's other locks.
    mapping(address => bytes32[]) private _lockIds;
    mapping(bytes32 => uint256) private _lockSlot;

    event ControllerSet(address indexed previous, address indexed controller);
    event Bonded(address indexed operator, address indexed payer, uint256 amount);
    event WithdrawRequested(address indexed operator, uint256 amount, uint256 availableAt);
    event WithdrawCancelled(address indexed operator);
    event Withdrawn(address indexed operator, uint256 amount);
    event Locked(bytes32 indexed id, address indexed operator, uint256 amount);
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
    /// @notice A cover left less stake than `operator` had locked: lock `id` now holds `remaining` (zero: deleted).
    event LockReduced(bytes32 indexed id, address indexed operator, uint256 remaining);

    error ZERO_ADDRESS();
    error ZERO_AMOUNT();
    error BAD_WITHDRAW_DELAY(uint256 delay);
    error ASSOCIATION_FAILED(uint256 responseCode);
    error INSUFFICIENT_FREE_STAKE(uint256 requested, uint256 free);
    error NO_WITHDRAW_REQUEST();
    error WITHDRAW_TOO_EARLY(uint256 availableAt);
    error NOTHING_TO_WITHDRAW();
    error NOT_CONTROLLER();
    error LOCK_EXISTS(bytes32 id);
    error NO_LOCK(bytes32 id);
    error NOT_RELEASABLE();
    error NOT_DUE();
    error NOTHING_OWED();
    error NOTHING_TO_PAY();

    modifier onlyController() {
        if (msg.sender != controller) revert NOT_CONTROLLER();
        _;
    }

    /// @param router_ The live `RepaymentRouter`; USDC, the facility and the registry are read from it, so the
    ///        vault can never point at a different stack than the router it repays through.
    /// @param withdrawDelay_ Seconds between a withdrawal request and the withdrawal, within 1 to 30 days.
    constructor(RepaymentRouter router_, uint256 withdrawDelay_, address owner_) Ownable(owner_) {
        if (address(router_) == address(0)) revert ZERO_ADDRESS();
        if (withdrawDelay_ < MIN_WITHDRAW_DELAY || withdrawDelay_ > MAX_WITHDRAW_DELAY) {
            revert BAD_WITHDRAW_DELAY(withdrawDelay_);
        }
        ROUTER = router_;
        USDC = router_.USDC();
        FACILITY = router_.FACILITY();
        REGISTRY = router_.REGISTRY();
        WITHDRAW_DELAY = withdrawDelay_;

        uint256 rc = IHRC719(address(USDC)).associate();
        // SUCCESS is the positive constant 22, so both casts are lossless (as in RepaymentRouter).
        // forge-lint: disable-next-line(unsafe-typecast)
        if (rc != uint256(uint64(HederaResponseCodes.SUCCESS)) && rc != _TOKEN_ALREADY_ASSOCIATED_TO_ACCOUNT) {
            revert ASSOCIATION_FAILED(rc);
        }
    }

    // ------------------------------------------------------------------ owner

    /// @notice Appoints the controller (zero disables it: then only the permissionless paths remain).
    // forge-lint: disable-next-line(missing-zero-check)
    function setController(address controller_) external onlyOwner {
        emit ControllerSet(controller, controller_);
        controller = controller_;
    }

    // ------------------------------------------------------------------ stake

    /// @notice Pays `amount` USDC from the caller into `operator`'s stake.
    function bond(address operator, uint256 amount) external nonReentrant {
        if (amount == 0) revert ZERO_AMOUNT();
        if (operator == address(0)) revert ZERO_ADDRESS();
        USDC.safeTransferFrom(msg.sender, address(this), amount);
        stakeOf[operator] += amount;
        emit Bonded(operator, msg.sender, amount);
    }

    /// @notice Asks to withdraw `amount` of the caller's free stake after `WITHDRAW_DELAY`. Replaces any earlier
    ///         request and restarts the clock. The requested stake stays staked (lockable and slashable) until
    ///         `withdraw` pays it out.
    function requestWithdraw(uint256 amount) external {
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
    function withdraw() external nonReentrant {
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

    /// @notice Reserves `amount` of `operator`'s free stake against receivable `id`, so a matured withdrawal
    ///         request cannot take it out while the job runs. One lock per id.
    function lock(bytes32 id, address operator, uint256 amount) external onlyController {
        if (operator == address(0)) revert ZERO_ADDRESS();
        if (amount == 0) revert ZERO_AMOUNT();
        if (lockOf[id].operator != address(0)) revert LOCK_EXISTS(id);
        uint256 free = freeStakeOf(operator);
        if (amount > free) revert INSUFFICIENT_FREE_STAKE(amount, free);

        lockOf[id] = Lock({ operator: operator, amount: amount });
        lockedOf[operator] += amount;
        _lockIds[operator].push(id);
        _lockSlot[id] = _lockIds[operator].length;
        emit Locked(id, operator, amount);
    }

    /// @notice Frees the lock on `id`: the controller at any time, anyone once the receivable is Repaid.
    function release(bytes32 id) external {
        Lock memory l = lockOf[id];
        if (l.operator == address(0)) revert NO_LOCK(id);
        if (msg.sender != controller && REGISTRY.state(id) != IReceivableRegistry.State.Repaid) {
            revert NOT_RELEASABLE();
        }
        _clearLock(id, l);
        emit Released(id, l.operator, l.amount);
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

    /// @notice Pays receivable `id`'s lenders what they are owed: the seller's whole stake (locked or not) first,
    ///         then the reserve; any rest is the lenders' loss. The controller may cover at any time, anyone once
    ///         the due date has passed. The router pays the lenders pro rata and marks the receivable Repaid
    ///         when they are whole; a later payment by the buyer then goes to the seller, so a premature cover
    ///         corrects itself. A partial cover can run again once new stake or reserve has arrived.
    /// @dev Effects and the event first (stake, reserve, the id's lock, the seller's other locks and withdrawal
    ///      request), then an exact approval that `ROUTER.repay` uses up in full.
    function cover(bytes32 id) external nonReentrant {
        ICreditFacility.FacilityInfo memory info = FACILITY.facilityInfo(id);
        // forge-lint: disable-next-line(block-timestamp)
        if (msg.sender != controller && block.timestamp <= info.dueDate) revert NOT_DUE();
        address operator = info.seller;
        (uint256 owed, uint256 fromStake, uint256 fromReserve, uint256 lenderLoss) = _waterfall(id, operator);
        if (owed == 0) revert NOTHING_OWED();
        uint256 pay = fromStake + fromReserve;
        if (pay == 0) revert NOTHING_TO_PAY();

        stakeOf[operator] -= fromStake;
        reserve -= fromReserve;
        Lock memory l = lockOf[id];
        if (l.operator != address(0)) {
            _clearLock(id, l);
            emit Released(id, l.operator, l.amount);
        }
        _fitToStake(operator);
        emit Covered(id, operator, owed, fromStake, fromReserve, lenderLoss);

        USDC.forceApprove(address(ROUTER), pay);
        ROUTER.repay(id, pay);
    }

    /// @return owed What the lenders of `id` are owed now (`ROUTER.lenderDue`).
    /// @return fromStake `min(owed, stakeOf(seller))`.
    /// @return fromReserve `min(owed - fromStake, reserve)`.
    /// @return lenderLoss `owed - fromStake - fromReserve`.
    function previewCover(bytes32 id)
        external
        view
        returns (uint256 owed, uint256 fromStake, uint256 fromReserve, uint256 lenderLoss)
    {
        return _waterfall(id, FACILITY.facilityInfo(id).seller);
    }

    /// @dev `lossWaterfall` in `packages/engine/src/jobPolicy.ts`.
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
        lenderLoss = rest - fromReserve;
    }

    /// @dev After a cover took stake: shrinks `operator`'s locks (from the end of its lock list) until they fit
    ///      its stake, and its withdrawal request to at most its stake.
    function _fitToStake(address operator) private {
        uint256 stake = stakeOf[operator];
        uint256 locked = lockedOf[operator];
        if (locked > stake) {
            uint256 excess = locked - stake;
            bytes32[] storage ids = _lockIds[operator];
            while (excess != 0) {
                bytes32 lid = ids[ids.length - 1];
                uint256 amount = lockOf[lid].amount;
                if (amount <= excess) {
                    excess -= amount;
                    _clearLock(lid, Lock({ operator: operator, amount: amount }));
                    emit LockReduced(lid, operator, 0);
                } else {
                    uint256 remaining = amount - excess;
                    lockOf[lid].amount = remaining;
                    lockedOf[operator] -= excess;
                    excess = 0;
                    emit LockReduced(lid, operator, remaining);
                }
            }
        }

        WithdrawRequest storage r = withdrawRequestOf[operator];
        if (r.amount > stake) {
            if (stake == 0) delete withdrawRequestOf[operator];
            else r.amount = stake;
            emit WithdrawTrimmed(operator, stake);
        }
    }

    /// @dev Deletes the lock on `id` and its entry in the operator's lock list (swap and pop).
    function _clearLock(bytes32 id, Lock memory l) private {
        lockedOf[l.operator] -= l.amount;
        bytes32[] storage ids = _lockIds[l.operator];
        uint256 slot = _lockSlot[id];
        uint256 last = ids.length;
        if (slot != last) {
            bytes32 moved = ids[last - 1];
            ids[slot - 1] = moved;
            _lockSlot[moved] = slot;
        }
        ids.pop();
        delete _lockSlot[id];
        delete lockOf[id];
    }
}
