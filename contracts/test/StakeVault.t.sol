// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { CreditFacilityBase } from "./CreditFacility.t.sol";
import { StakeVault } from "../src/core/StakeVault.sol";
import { RepaymentRouter } from "../src/core/RepaymentRouter.sol";
import { ICreditFacility } from "../src/core/interfaces/ICreditFacility.sol";
import { IReceivableRegistry } from "../src/core/interfaces/IReceivableRegistry.sol";
import { IKYARegistry } from "../src/core/interfaces/IKYARegistry.sol";
import { IReceivableCreditNote } from "../src/core/interfaces/IReceivableCreditNote.sol";
import { MockHtsUsdc } from "./mocks/MockHtsUsdc.sol";

/// @dev The facility suites' registry + facility, the REAL RepaymentRouter (as in `RepaymentRouterTest`) and a
///      StakeVault on top. Receivable `id` (seller = the operator) is funded by lenders A 4_000_000 @ 700 bps and
///      B 2_000_000 @ 850 bps; minimum-term dues A 4_023_013, B 2_013_972, total 6_036_985.
abstract contract StakeVaultBase is CreditFacilityBase {
    uint256 internal constant DELAY = 7 days;
    uint256 internal constant MIN_LOCK = 100_000;
    uint256 internal constant MAX_RESERVE = 5_000_000;
    uint256 internal constant MAX_DEBT = 10_000_000;
    uint256 internal constant CAP_LIMIT = 100_000_000;
    uint256 internal constant DUE_A = 4_023_013;
    uint256 internal constant DUE_B = 2_013_972;
    uint256 internal constant LENDERS_DUE = 6_036_985;
    uint256 internal constant FUNDED = 6_000_000;

    address internal vaultOwner = makeAddr("vaultOwner");
    address internal controller = makeAddr("controller");
    address internal payer = makeAddr("payer");

    RepaymentRouter internal router;
    StakeVault internal vault;

    function _deployRepaymentRouter() internal override returns (address) {
        router = new RepaymentRouter(
            IReceivableRegistry(address(registry)),
            IKYARegistry(address(kya)),
            ICreditFacility(address(facility)),
            IReceivableCreditNote(address(rcn)),
            address(usdc)
        );
        return address(router);
    }

    function setUp() public virtual override {
        super.setUp();
        vault = _newVault(router, DELAY);
        vm.prank(vaultOwner);
        vault.setController(controller);
    }

    // ------------------------------------------------------------------ helpers

    function _newVault(RepaymentRouter r, uint256 delay) internal returns (StakeVault) {
        return new StakeVault(r, delay, MIN_LOCK, MAX_RESERVE, MAX_DEBT, CAP_LIMIT, vaultOwner);
    }

    function _fund(bytes32 rid) internal {
        swapRouter.fund(address(usdc), FILL_A + FILL_B);
        vm.prank(coordinator);
        facility.openAndFund(rid, _fillsBoth(), ADVANCE_BPS, LIMIT);
    }

    /// @dev A new receivable of `seller`, due at `dueDate`, funded like `id`.
    function _job(bytes32 buyerRef) internal returns (bytes32 rid) {
        rid = _registerReceivable(buyerRef, dueDate);
        _fund(rid);
    }

    /// @dev `from` pays `amount` of USDC into `operator`'s stake.
    function _bond(address from, address operator, uint256 amount) internal {
        usdc.mint(from, amount);
        vm.startPrank(from);
        usdc.approve(address(vault), amount);
        vault.bond(operator, amount);
        vm.stopPrank();
    }

    function _fundReserve(uint256 amount) internal {
        usdc.mint(payer, amount);
        vm.startPrank(payer);
        usdc.approve(address(vault), amount);
        vault.fundReserve(amount);
        vm.stopPrank();
    }

    function _lock(bytes32 rid, address operator, uint256 amount) internal {
        vm.prank(controller);
        vault.lock(rid, operator, amount);
    }

    function _setMaxDebt(uint256 max) internal {
        vm.prank(vaultOwner);
        vault.setMaxDebtPerOperator(max);
    }

    function _setMaxReserve(uint256 max) internal {
        vm.prank(vaultOwner);
        vault.setMaxReservePerCover(max);
    }

    /// @dev The buyer pays `amount` USDC through the router.
    function _buyerPays(bytes32 rid, uint256 amount) internal {
        usdc.mint(buyer, amount);
        vm.startPrank(buyer);
        usdc.approve(address(router), amount);
        router.repay(rid, amount);
        vm.stopPrank();
    }

    /// @dev `vm.getBlockTimestamp()` rather than `block.timestamp`, which via-IR may keep stale across `vm.warp`.
    function _now() internal view returns (uint256) {
        return vm.getBlockTimestamp();
    }

    function _assertVaultSolvent(address[] memory operators) internal view {
        uint256 stakes;
        for (uint256 i; i < operators.length; ++i) {
            stakes += vault.stakeOf(operators[i]);
        }
        assertEq(usdc.balanceOf(address(vault)), stakes + vault.reserve(), "vault balance != stakes + reserve");
    }
}

contract StakeVaultTest is StakeVaultBase {
    // ------------------------------------------------------------------ constructor, ownership, controller

    function test_constructor_setsImmutables_andAssociates() public {
        assertEq(address(vault.USDC()), address(usdc));
        assertEq(address(vault.ROUTER()), address(router));
        assertEq(address(vault.FACILITY()), address(facility));
        assertEq(address(vault.REGISTRY()), address(registry));
        assertEq(vault.WITHDRAW_DELAY(), DELAY);
        assertEq(vault.MIN_LOCK(), MIN_LOCK);
        assertEq(vault.MAX_LOCKS_PER_OPERATOR(), 32);
        assertEq(vault.maxReservePerCover(), MAX_RESERVE);
        assertEq(vault.maxDebtPerOperator(), MAX_DEBT);
        assertEq(vault.RESERVE_CAP_LIMIT(), CAP_LIMIT);
        assertEq(vault.owner(), vaultOwner);
        assertEq(vault.controller(), controller);

        MockHtsUsdc hts = new MockHtsUsdc();
        RepaymentRouter htsRouter = _routerFor(address(hts));
        StakeVault v = _newVault(htsRouter, DELAY);
        assertTrue(hts.associated(address(v)), "vault associated with HTS USDC");

        hts.setAssociateResponseCode(194); // TOKEN_ALREADY_ASSOCIATED_TO_ACCOUNT
        _newVault(htsRouter, DELAY);

        hts.setAssociateResponseCode(21);
        vm.expectRevert(abi.encodeWithSelector(StakeVault.ASSOCIATION_FAILED.selector, 21));
        _newVault(htsRouter, DELAY);
    }

    function test_constructor_withdrawDelayBounds() public {
        _newVault(router, 1 days);
        _newVault(router, 30 days);

        vm.expectRevert(abi.encodeWithSelector(StakeVault.BAD_WITHDRAW_DELAY.selector, 1 days - 1));
        _newVault(router, 1 days - 1);
        vm.expectRevert(abi.encodeWithSelector(StakeVault.BAD_WITHDRAW_DELAY.selector, 30 days + 1));
        _newVault(router, 30 days + 1);
    }

    function test_constructor_revertsZeroAddresses() public {
        vm.expectRevert(StakeVault.ZERO_ADDRESS.selector);
        new StakeVault(RepaymentRouter(address(0)), DELAY, MIN_LOCK, MAX_RESERVE, MAX_DEBT, CAP_LIMIT, vaultOwner);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new StakeVault(router, DELAY, MIN_LOCK, MAX_RESERVE, MAX_DEBT, CAP_LIMIT, address(0));
    }

    function test_setController_ownerOnly_emits_rejectsZero() public {
        address next = makeAddr("nextController");
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        vault.setController(next);
        vm.prank(controller);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, controller));
        vault.setController(next);
        vm.prank(vaultOwner);
        vm.expectRevert(StakeVault.ZERO_ADDRESS.selector);
        vault.setController(address(0));

        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVault.ControllerSet(controller, next);
        vm.prank(vaultOwner);
        vault.setController(next);
        assertEq(vault.controller(), next);
    }

    function test_ownership_isTwoStep() public {
        address next = makeAddr("nextOwner");
        vm.prank(vaultOwner);
        vault.transferOwnership(next);
        assertEq(vault.owner(), vaultOwner, "owner unchanged until accepted");
        assertEq(vault.pendingOwner(), next);

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        vault.acceptOwnership();

        vm.prank(next);
        vault.acceptOwnership();
        assertEq(vault.owner(), next);
        assertEq(vault.pendingOwner(), address(0));
    }

    /// @dev Without an owner nobody could appoint a controller again, and locks only the controller can release
    ///      (a receivable that never reaches Repaid) would hold their stake for good.
    function test_renounceOwnership_reverts() public {
        vm.prank(vaultOwner);
        vm.expectRevert(StakeVault.RENOUNCE_DISABLED.selector);
        vault.renounceOwnership();
        assertEq(vault.owner(), vaultOwner);
    }

    function test_setMaxReservePerCover_ownerOnly_emits() public {
        vm.prank(controller);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, controller));
        vault.setMaxReservePerCover(1);

        vm.expectEmit(false, false, false, true, address(vault));
        emit StakeVault.MaxReservePerCoverSet(MAX_RESERVE, 1_000_000);
        _setMaxReserve(1_000_000);
        assertEq(vault.maxReservePerCover(), 1_000_000);
    }

    function test_setMaxDebtPerOperator_ownerOnly_emits() public {
        vm.prank(controller);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, controller));
        vault.setMaxDebtPerOperator(1);

        vm.expectEmit(false, false, false, true, address(vault));
        emit StakeVault.MaxDebtPerOperatorSet(MAX_DEBT, 3_000_000);
        _setMaxDebt(3_000_000);
        assertEq(vault.maxDebtPerOperator(), 3_000_000);
    }

    /// @dev N4: neither cap can be raised past the immutable `RESERVE_CAP_LIMIT`, at deployment or later.
    function test_reserveCaps_neverAboveTheHardLimit() public {
        vm.startPrank(vaultOwner);
        vault.setMaxReservePerCover(CAP_LIMIT);
        vault.setMaxDebtPerOperator(CAP_LIMIT);
        vm.expectRevert(abi.encodeWithSelector(StakeVault.ABOVE_CAP_LIMIT.selector, CAP_LIMIT + 1, CAP_LIMIT));
        vault.setMaxReservePerCover(CAP_LIMIT + 1);
        vm.expectRevert(abi.encodeWithSelector(StakeVault.ABOVE_CAP_LIMIT.selector, CAP_LIMIT + 1, CAP_LIMIT));
        vault.setMaxDebtPerOperator(CAP_LIMIT + 1);
        vm.stopPrank();
        assertEq(vault.maxReservePerCover(), CAP_LIMIT);
        assertEq(vault.maxDebtPerOperator(), CAP_LIMIT);

        vm.expectRevert(abi.encodeWithSelector(StakeVault.ABOVE_CAP_LIMIT.selector, CAP_LIMIT + 1, CAP_LIMIT));
        new StakeVault(router, DELAY, MIN_LOCK, CAP_LIMIT + 1, MAX_DEBT, CAP_LIMIT, vaultOwner);
        vm.expectRevert(abi.encodeWithSelector(StakeVault.ABOVE_CAP_LIMIT.selector, CAP_LIMIT + 1, CAP_LIMIT));
        new StakeVault(router, DELAY, MIN_LOCK, MAX_RESERVE, CAP_LIMIT + 1, CAP_LIMIT, vaultOwner);
    }

    // ------------------------------------------------------------------ stake: bond and withdraw

    function test_bond_anyonePaysForOperator_emits() public {
        usdc.mint(payer, 5_000_000);
        vm.startPrank(payer);
        usdc.approve(address(vault), 5_000_000);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVault.Bonded(seller, payer, 3_000_000);
        vault.bond(seller, 3_000_000);
        vault.bond(seller, 2_000_000);
        vm.stopPrank();

        assertEq(vault.stakeOf(seller), 5_000_000);
        assertEq(vault.freeStakeOf(seller), 5_000_000);
        assertEq(vault.lockedOf(seller), 0);
        assertEq(usdc.balanceOf(address(vault)), 5_000_000);
        assertEq(usdc.balanceOf(payer), 0);
    }

    function test_bond_revertsZeroAmountAndZeroOperator() public {
        vm.prank(payer);
        vm.expectRevert(StakeVault.ZERO_AMOUNT.selector);
        vault.bond(seller, 0);
        vm.prank(payer);
        vm.expectRevert(StakeVault.ZERO_ADDRESS.selector);
        vault.bond(address(0), 1);
    }

    function test_requestWithdraw_tooEarly_thenWithdrawAfterDelay() public {
        _bond(payer, seller, 5_000_000);
        uint256 availableAt = _now() + DELAY;

        vm.expectEmit(true, false, false, true, address(vault));
        emit StakeVault.WithdrawRequested(seller, 2_000_000, availableAt);
        vm.prank(seller);
        vault.requestWithdraw(2_000_000);
        (uint256 amount, uint256 at) = vault.withdrawRequestOf(seller);
        assertEq(amount, 2_000_000);
        assertEq(at, availableAt);
        assertEq(vault.stakeOf(seller), 5_000_000, "requested stake stays staked");

        vm.warp(availableAt - 1);
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(StakeVault.WITHDRAW_TOO_EARLY.selector, availableAt));
        vault.withdraw();

        vm.warp(availableAt);
        vm.expectEmit(true, false, false, true, address(vault));
        emit StakeVault.Withdrawn(seller, 2_000_000);
        vm.prank(seller);
        vault.withdraw();

        assertEq(usdc.balanceOf(seller), 2_000_000);
        assertEq(vault.stakeOf(seller), 3_000_000);
        (amount, at) = vault.withdrawRequestOf(seller);
        assertEq(amount, 0);
        assertEq(at, 0);

        vm.prank(seller);
        vm.expectRevert(StakeVault.NO_WITHDRAW_REQUEST.selector);
        vault.withdraw();
    }

    function test_requestWithdraw_reverts_zeroOrAboveFree() public {
        _bond(payer, seller, 5_000_000);
        vm.startPrank(seller);
        vm.expectRevert(StakeVault.ZERO_AMOUNT.selector);
        vault.requestWithdraw(0);
        vm.expectRevert(abi.encodeWithSelector(StakeVault.INSUFFICIENT_FREE_STAKE.selector, 5_000_001, 5_000_000));
        vault.requestWithdraw(5_000_001);
        vm.stopPrank();

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(StakeVault.INSUFFICIENT_FREE_STAKE.selector, 1, 0));
        vault.requestWithdraw(1);
    }

    function test_cancelWithdraw_clearsRequest() public {
        _bond(payer, seller, 5_000_000);
        vm.prank(seller);
        vault.requestWithdraw(2_000_000);

        vm.expectEmit(true, false, false, true, address(vault));
        emit StakeVault.WithdrawCancelled(seller);
        vm.prank(seller);
        vault.cancelWithdraw();
        (uint256 amount, uint256 at) = vault.withdrawRequestOf(seller);
        assertEq(amount, 0);
        assertEq(at, 0);

        vm.warp(_now() + DELAY);
        vm.prank(seller);
        vm.expectRevert(StakeVault.NO_WITHDRAW_REQUEST.selector);
        vault.withdraw();

        vm.prank(seller);
        vm.expectRevert(StakeVault.NO_WITHDRAW_REQUEST.selector);
        vault.cancelWithdraw();
    }

    function test_requestWithdraw_replacesRequest_andRestartsClock() public {
        _bond(payer, seller, 5_000_000);
        vm.prank(seller);
        vault.requestWithdraw(1_000_000);

        uint256 t0 = _now();
        uint256 replacedAt = t0 + DELAY - 1 hours;
        vm.warp(replacedAt);
        vm.prank(seller);
        vault.requestWithdraw(4_000_000);
        uint256 availableAt = replacedAt + DELAY;
        (uint256 amount, uint256 at) = vault.withdrawRequestOf(seller);
        assertEq(amount, 4_000_000);
        assertEq(at, availableAt);

        // The first request would have matured here; the replacement has not.
        vm.warp(t0 + DELAY);
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(StakeVault.WITHDRAW_TOO_EARLY.selector, availableAt));
        vault.withdraw();

        vm.warp(availableAt);
        vm.prank(seller);
        vault.withdraw();
        assertEq(usdc.balanceOf(seller), 4_000_000);
        assertEq(vault.stakeOf(seller), 1_000_000);
    }

    // ------------------------------------------------------------------ locks

    function test_lock_controllerOnly_emits_andReservesFreeStake() public {
        _fund(id);
        _bond(payer, seller, 5_000_000);

        vm.prank(stranger);
        vm.expectRevert(StakeVault.NOT_CONTROLLER.selector);
        vault.lock(id, seller, 1_000_000);
        vm.prank(vaultOwner);
        vm.expectRevert(StakeVault.NOT_CONTROLLER.selector);
        vault.lock(id, seller, 1_000_000);

        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVault.Locked(id, seller, 3_000_000);
        _lock(id, seller, 3_000_000);

        (address op, uint256 amount) = vault.lockOf(id);
        assertEq(op, seller);
        assertEq(amount, 3_000_000);
        assertEq(vault.lockedOf(seller), 3_000_000);
        assertEq(vault.lockCountOf(seller), 1);
        assertEq(vault.freeStakeOf(seller), 2_000_000);
        assertEq(vault.stakeOf(seller), 5_000_000);
    }

    function test_lock_onePerId_needsFreeStake_rejectsZeroAndSmall() public {
        _fund(id);
        bytes32 id2 = _job(keccak256("PO-1002"));
        _bond(payer, seller, 5_000_000);
        _lock(id, seller, 3_000_000);

        vm.startPrank(controller);
        vm.expectRevert(abi.encodeWithSelector(StakeVault.LOCK_EXISTS.selector, id));
        vault.lock(id, seller, MIN_LOCK);
        vm.expectRevert(abi.encodeWithSelector(StakeVault.INSUFFICIENT_FREE_STAKE.selector, 2_000_001, 2_000_000));
        vault.lock(id2, seller, 2_000_001);
        vm.expectRevert(StakeVault.ZERO_AMOUNT.selector);
        vault.lock(id2, seller, 0);
        vm.expectRevert(abi.encodeWithSelector(StakeVault.LOCK_TOO_SMALL.selector, MIN_LOCK - 1, MIN_LOCK));
        vault.lock(id2, seller, MIN_LOCK - 1);
        vm.expectRevert(StakeVault.ZERO_ADDRESS.selector);
        vault.lock(id2, address(0), MIN_LOCK);

        vault.lock(id2, seller, 2_000_000);
        vm.stopPrank();
        assertEq(vault.lockedOf(seller), 5_000_000);
        assertEq(vault.freeStakeOf(seller), 0);
    }

    function test_lock_bindsToAFinancedReceivableOfTheSeller() public {
        address other = makeAddr("otherOperator");
        _bond(payer, seller, 5_000_000);
        _bond(payer, other, 5_000_000);

        vm.startPrank(controller);
        // Confirmed, not financed.
        vm.expectRevert(StakeVault.NOT_FINANCED.selector);
        vault.lock(id, seller, MIN_LOCK);
        // No receivable at all.
        vm.expectRevert(StakeVault.NOT_FINANCED.selector);
        vault.lock(keccak256("job-without-receivable"), seller, MIN_LOCK);
        vm.stopPrank();

        _fund(id);
        vm.prank(controller);
        vm.expectRevert(StakeVault.NOT_SELLER.selector);
        vault.lock(id, other, MIN_LOCK);

        // Repaid: no longer financed.
        _buyerPays(id, AMOUNT);
        vm.prank(controller);
        vm.expectRevert(StakeVault.NOT_FINANCED.selector);
        vault.lock(id, seller, MIN_LOCK);

        // Overdue: no new locks either.
        bytes32 id2 = _job(keccak256("PO-1002"));
        vm.warp(uint256(dueDate) + 7 days);
        facility.markOverdue(id2);
        vm.prank(controller);
        vm.expectRevert(StakeVault.NOT_FINANCED.selector);
        vault.lock(id2, seller, MIN_LOCK);
    }

    function test_lock_capsOpenLocksPerOperator() public {
        _bond(payer, seller, 33 * MIN_LOCK);
        for (uint256 i; i < 32; ++i) {
            _lock(_job(bytes32(i + 1)), seller, MIN_LOCK);
        }
        assertEq(vault.lockCountOf(seller), 32);

        bytes32 extra = _job(keccak256("one-too-many"));
        vm.prank(controller);
        vm.expectRevert(StakeVault.TOO_MANY_LOCKS.selector);
        vault.lock(extra, seller, MIN_LOCK);
    }

    function test_lock_blocksWithdrawalOfLockedStake() public {
        _fund(id);
        _bond(payer, seller, 5_000_000);
        _lock(id, seller, 3_000_000);

        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(StakeVault.INSUFFICIENT_FREE_STAKE.selector, 2_000_001, 2_000_000));
        vault.requestWithdraw(2_000_001);
    }

    function test_maturedRequest_paysOnlyFreePart() public {
        _fund(id);
        _bond(payer, seller, 5_000_000);
        vm.prank(seller);
        vault.requestWithdraw(4_000_000);

        // A job starts while the request is pending: the locked stake cannot leave.
        _lock(id, seller, 3_000_000);
        vm.warp(_now() + DELAY);

        vm.expectEmit(true, false, false, true, address(vault));
        emit StakeVault.Withdrawn(seller, 2_000_000);
        vm.prank(seller);
        vault.withdraw();
        assertEq(usdc.balanceOf(seller), 2_000_000);
        assertEq(vault.stakeOf(seller), 3_000_000);
        assertEq(vault.lockedOf(seller), 3_000_000);
        (uint256 amount,) = vault.withdrawRequestOf(seller);
        assertEq(amount, 0, "request cleared even though only part was paid");
    }

    function test_withdraw_revertsWhenEverythingIsLocked() public {
        _fund(id);
        _bond(payer, seller, 5_000_000);
        vm.prank(seller);
        vault.requestWithdraw(5_000_000);
        _lock(id, seller, 5_000_000);
        vm.warp(_now() + DELAY);

        vm.prank(seller);
        vm.expectRevert(StakeVault.NOTHING_TO_WITHDRAW.selector);
        vault.withdraw();

        // Released: the same request now pays in full.
        vm.prank(controller);
        vault.release(id);
        vm.prank(seller);
        vault.withdraw();
        assertEq(usdc.balanceOf(seller), 5_000_000);
        assertEq(vault.stakeOf(seller), 0);
    }

    function test_release_controllerAnytime_emits() public {
        _fund(id);
        _bond(payer, seller, 5_000_000);
        _lock(id, seller, 3_000_000);

        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVault.Released(id, seller, 3_000_000);
        vm.prank(controller);
        vault.release(id);

        (address op, uint256 amount) = vault.lockOf(id);
        assertEq(op, address(0));
        assertEq(amount, 0);
        assertEq(vault.lockedOf(seller), 0);
        assertEq(vault.lockCountOf(seller), 0);
        assertEq(vault.freeStakeOf(seller), 5_000_000);

        // The id can be locked again once released.
        _lock(id, seller, 1_000_000);
        assertEq(vault.lockedOf(seller), 1_000_000);
    }

    function test_release_anyoneOnceRepaid_notBefore() public {
        _fund(id);
        _bond(payer, seller, 5_000_000);
        _lock(id, seller, 3_000_000);

        vm.prank(stranger);
        vm.expectRevert(StakeVault.NOT_RELEASABLE.selector);
        vault.release(id);
        vm.prank(vaultOwner);
        vm.expectRevert(StakeVault.NOT_RELEASABLE.selector);
        vault.release(id);

        // A partial repayment leaves it Financed: still not releasable by the public.
        _buyerPays(id, 1_000_000);
        vm.prank(stranger);
        vm.expectRevert(StakeVault.NOT_RELEASABLE.selector);
        vault.release(id);

        _buyerPays(id, router.lenderDue(id));
        assertEq(uint8(registry.state(id)), uint8(IReceivableRegistry.State.Repaid));
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVault.Released(id, seller, 3_000_000);
        vm.prank(stranger);
        vault.release(id);
        assertEq(vault.lockedOf(seller), 0);
    }

    function test_release_revertsNoLock() public {
        vm.prank(controller);
        vm.expectRevert(abi.encodeWithSelector(StakeVault.NO_LOCK.selector, id));
        vault.release(id);
    }

    // ------------------------------------------------------------------ reserve

    function test_fundReserve_anyone_emits_rejectsZero() public {
        usdc.mint(payer, 2_000_000);
        vm.startPrank(payer);
        usdc.approve(address(vault), 2_000_000);
        vm.expectEmit(true, false, false, true, address(vault));
        emit StakeVault.ReserveFunded(payer, 2_000_000);
        vault.fundReserve(2_000_000);
        vm.expectRevert(StakeVault.ZERO_AMOUNT.selector);
        vault.fundReserve(0);
        vm.stopPrank();

        assertEq(vault.reserve(), 2_000_000);
        assertEq(usdc.balanceOf(address(vault)), 2_000_000);
        assertEq(vault.stakeOf(payer), 0, "reserve is nobody's stake");
    }

    // ------------------------------------------------------------------ cover: only registered jobs (C1)

    /// @dev The review's proof of concept: a seller with no stake, a funded receivable no job was registered for,
    ///      a reserve, and a public caller once the receivable is Overdue. The reserve must not pay.
    function test_poc_reserveDrainOnUnlockedReceivable_reverts() public {
        _fund(id);
        _fundReserve(10_000_000);
        vm.warp(uint256(dueDate) + 7 days);
        facility.markOverdue(id);

        vm.prank(seller);
        vm.expectRevert(StakeVault.NOT_LOCKED.selector);
        vault.cover(id);
        vm.prank(stranger);
        vm.expectRevert(StakeVault.NOT_LOCKED.selector);
        vault.cover(id);

        assertEq(vault.reserve(), 10_000_000, "reserve untouched");
        assertEq(usdc.balanceOf(makerA) + usdc.balanceOf(makerB), 0);
    }

    function test_cover_controllerCannotCoverAnIdItNeverLocked() public {
        _fund(id);
        _bond(payer, seller, 7_000_000);
        _fundReserve(10_000_000);

        vm.prank(controller);
        vm.expectRevert(StakeVault.NOT_LOCKED.selector);
        vault.cover(id);

        (uint256 owed, uint256 fromStake, uint256 fromReserve, uint256 loss) = vault.previewCover(id);
        assertEq(owed, LENDERS_DUE);
        assertEq(fromStake, 0, "preview of an unregistered id pays nothing");
        assertEq(fromReserve, 0);
        assertEq(loss, LENDERS_DUE);
    }

    // ------------------------------------------------------------------ cover: waterfall

    function test_cover_inFullFromStake_lendersWhole_receivableRepaid() public {
        _fund(id);
        _bond(payer, seller, 7_000_000);
        _lock(id, seller, 3_000_000);
        _fundReserve(1_000_000);

        (uint256 pA, uint256 fA) = router.dueOf(id, makerA);
        (uint256 pB, uint256 fB) = router.dueOf(id, makerB);
        assertEq(pA + fA, DUE_A);
        assertEq(pB + fB, DUE_B);
        (uint256 owed, uint256 fromStake, uint256 fromReserve, uint256 loss) = vault.previewCover(id);
        assertEq(owed, LENDERS_DUE);
        assertEq(fromStake, LENDERS_DUE);
        assertEq(fromReserve, 0);
        assertEq(loss, 0);

        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVault.LockReduced(id, seller, 0);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVault.Covered(id, seller, LENDERS_DUE, LENDERS_DUE, 0, 0);
        vm.expectEmit(true, true, false, true, address(router));
        emit RepaymentRouter.Repaid(id, address(vault), LENDERS_DUE, LENDERS_DUE, 0);
        vm.prank(controller);
        vault.cover(id);

        assertEq(usdc.balanceOf(makerA), DUE_A, "lender A gets exactly dueOf");
        assertEq(usdc.balanceOf(makerB), DUE_B, "lender B gets exactly dueOf");
        assertEq(uint8(registry.state(id)), uint8(IReceivableRegistry.State.Repaid));
        assertEq(facility.facilityInfo(id).status, STATUS_CLOSED);
        assertEq(usdc.balanceOf(seller), FUNDED, "closing the facility returns the undrawn advance");
        assertEq(router.lenderDue(id), 0);

        (address op, uint256 amount) = vault.lockOf(id);
        assertEq(op, seller, "the job stays registered");
        assertEq(amount, 0, "its stake is no longer reserved");
        assertEq(vault.lockedOf(seller), 0);
        assertEq(vault.lockCountOf(seller), 0);
        assertEq(vault.stakeOf(seller), 7_000_000 - LENDERS_DUE);
        assertEq(vault.reserve(), 1_000_000, "reserve untouched");
        assertEq(vault.debtOf(seller), 0);
        assertEq(usdc.allowance(address(vault), address(router)), 0, "no allowance left");
        assertEq(usdc.balanceOf(address(router)), 0);
        _assertVaultSolvent(_ops(seller));

        vm.prank(controller);
        vm.expectRevert(StakeVault.NOTHING_OWED.selector);
        vault.cover(id);

        // The public may release the registration once Repaid.
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVault.Released(id, seller, 0);
        vm.prank(stranger);
        vault.release(id);
    }

    function test_cover_fromStakeThenReserve_recordsDebt() public {
        _fund(id);
        _bond(payer, seller, 4_000_000);
        _lock(id, seller, 1_000_000);
        _fundReserve(5_000_000);

        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVault.DebtRecorded(seller, id, 2_036_985);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVault.Covered(id, seller, LENDERS_DUE, 4_000_000, 2_036_985, 0);
        vm.prank(controller);
        vault.cover(id);

        assertEq(usdc.balanceOf(makerA), DUE_A);
        assertEq(usdc.balanceOf(makerB), DUE_B);
        assertEq(vault.stakeOf(seller), 0);
        assertEq(vault.reserve(), 5_000_000 - 2_036_985);
        assertEq(vault.debtOf(seller), 2_036_985, "what the reserve paid is the seller's debt");
        assertEq(vault.reserveUsedOf(id), 2_036_985);
        assertEq(uint8(registry.state(id)), uint8(IReceivableRegistry.State.Repaid));
        assertEq(usdc.allowance(address(vault), address(router)), 0);
        _assertVaultSolvent(_ops(seller));
    }

    function test_cover_reserveCapBinds_restIsLenderLoss_andRepeatingDoesNotDrain() public {
        _fund(id);
        _bond(payer, seller, 2_000_000);
        _lock(id, seller, 1_000_000);
        _fundReserve(10_000_000);
        _setMaxReserve(1_000_000);

        (uint256 owed, uint256 fromStake, uint256 fromReserve, uint256 loss) = vault.previewCover(id);
        assertEq(owed, LENDERS_DUE);
        assertEq(fromStake, 2_000_000);
        assertEq(fromReserve, 1_000_000, "capped");
        assertEq(loss, 3_036_985);

        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVault.Covered(id, seller, LENDERS_DUE, 2_000_000, 1_000_000, 3_036_985);
        vm.prank(controller);
        vault.cover(id);
        assertEq(vault.reserve(), 9_000_000);
        assertEq(vault.reserveUsedOf(id), 1_000_000);

        // The cap is per receivable: calling again does not take another slice.
        vm.prank(controller);
        vm.expectRevert(StakeVault.NOTHING_TO_PAY.selector);
        vault.cover(id);

        // The owner raises the cap: only the difference is available.
        _setMaxReserve(2_000_000);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVault.Covered(id, seller, 3_036_985, 0, 1_000_000, 2_036_985);
        vm.prank(controller);
        vault.cover(id);
        assertEq(vault.reserve(), 8_000_000);
        assertEq(vault.debtOf(seller), 2_000_000);
        assertEq(router.lenderDue(id), 2_036_985);
        _assertVaultSolvent(_ops(seller));
    }

    function test_cover_shortfall_proRata_notRepaid_thenTopUpFinishes() public {
        _fund(id);
        _bond(payer, seller, 2_000_000);
        _lock(id, seller, 1_000_000);
        _fundReserve(1_000_000);

        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVault.Covered(id, seller, LENDERS_DUE, 2_000_000, 1_000_000, 3_036_985);
        vm.prank(controller);
        vault.cover(id);

        // Pro rata of what each is owed, as in the router's own partial-repayment test.
        assertEq(usdc.balanceOf(makerA), 1_999_183);
        assertEq(usdc.balanceOf(makerB), 1_000_817);
        assertEq(uint8(registry.state(id)), uint8(IReceivableRegistry.State.Financed), "NOT Repaid");
        assertEq(facility.facilityInfo(id).status, STATUS_ACTIVE);
        assertEq(router.lenderDue(id), 3_036_985);
        assertEq(vault.stakeOf(seller), 0);
        assertEq(vault.reserve(), 0);
        assertEq(vault.debtOf(seller), 1_000_000);
        assertEq(usdc.allowance(address(vault), address(router)), 0);

        vm.prank(controller);
        vm.expectRevert(StakeVault.NOTHING_TO_PAY.selector);
        vault.cover(id);

        // New stake arrives: it repays the debt into the reserve first, then the next cover finishes the job.
        usdc.mint(payer, 4_000_000);
        vm.startPrank(payer);
        usdc.approve(address(vault), 4_000_000);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVault.DebtRepaid(seller, payer, 1_000_000);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVault.Bonded(seller, payer, 3_000_000);
        vault.bond(seller, 4_000_000);
        vm.stopPrank();
        assertEq(vault.debtOf(seller), 0);
        assertEq(vault.reserve(), 1_000_000);
        assertEq(vault.stakeOf(seller), 3_000_000);

        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVault.Covered(id, seller, 3_036_985, 3_000_000, 36_985, 0);
        vm.prank(controller);
        vault.cover(id);

        assertEq(usdc.balanceOf(makerA), DUE_A);
        assertEq(usdc.balanceOf(makerB), DUE_B);
        assertEq(uint8(registry.state(id)), uint8(IReceivableRegistry.State.Repaid));
        assertEq(vault.stakeOf(seller), 0);
        assertEq(vault.debtOf(seller), 36_985);
        assertEq(vault.reserve(), 1_000_000 - 36_985);
        _assertVaultSolvent(_ops(seller));
    }

    // ------------------------------------------------------------------ cover: access (I2)

    function test_cover_publicOnlyOnceOverdue_controllerAnytime() public {
        _fund(id);
        bytes32 id2 = _job(keccak256("PO-1002"));
        _bond(payer, seller, 20_000_000);
        _lock(id, seller, 1_000_000);
        _lock(id2, seller, 1_000_000);

        vm.prank(stranger);
        vm.expectRevert(StakeVault.NOT_OVERDUE.selector);
        vault.cover(id);

        // Past the due date but not yet Overdue: still closed to the public.
        vm.warp(uint256(dueDate) + 7 days - 1);
        vm.prank(stranger);
        vm.expectRevert(StakeVault.NOT_OVERDUE.selector);
        vault.cover(id);

        // The controller may cover early.
        vm.prank(controller);
        vault.cover(id2);
        assertEq(uint8(registry.state(id2)), uint8(IReceivableRegistry.State.Repaid));

        vm.warp(uint256(dueDate) + 7 days);
        facility.markOverdue(id);
        vm.prank(stranger);
        vault.cover(id);
        assertEq(uint8(registry.state(id)), uint8(IReceivableRegistry.State.Repaid));
        assertEq(usdc.balanceOf(stranger), 0, "the caller earns nothing");
    }

    function test_cover_publicOnceDefaulted() public {
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lock(id, seller, 1_000_000);

        vm.warp(uint256(dueDate) + 30 days);
        facility.markDefaulted(id);
        assertEq(uint8(registry.state(id)), uint8(IReceivableRegistry.State.Defaulted));

        uint256 owed = router.lenderDue(id);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVault.Covered(id, seller, owed, owed, 0, 0);
        vm.prank(stranger);
        vault.cover(id);
        assertEq(uint8(registry.state(id)), uint8(IReceivableRegistry.State.Repaid));
        assertEq(facility.facilityInfo(id).status, STATUS_CLOSED);
    }

    /// @dev A dispute freezes the facility but leaves the receivable Financed, so the public path stays closed
    ///      until the receivable is marked Overdue, which a Frozen facility still allows. The controller may cover a
    ///      disputed receivable at any time. A seller cannot block the public backstop by flagging a dispute.
    function test_cover_disputedFacility_controllerAnytime_publicOnceOverdue() public {
        _fund(id);
        bytes32 id2 = _job(keccak256("PO-1002"));
        _bond(payer, seller, 20_000_000);
        _lock(id, seller, 1_000_000);
        _lock(id2, seller, 1_000_000);
        vm.startPrank(seller);
        facility.flagDispute(id);
        facility.flagDispute(id2);
        vm.stopPrank();
        assertEq(facility.facilityInfo(id).status, STATUS_FROZEN);

        vm.warp(uint256(dueDate) + 7 days - 1);
        vm.prank(stranger);
        vm.expectRevert(StakeVault.NOT_OVERDUE.selector);
        vault.cover(id);

        vm.prank(controller);
        vault.cover(id2);
        assertEq(uint8(registry.state(id2)), uint8(IReceivableRegistry.State.Repaid));
        assertEq(facility.facilityInfo(id2).status, STATUS_CLOSED);

        vm.warp(uint256(dueDate) + 7 days);
        facility.markOverdue(id);
        assertEq(uint8(registry.state(id)), uint8(IReceivableRegistry.State.Overdue));
        vm.prank(stranger);
        vault.cover(id);
        assertEq(uint8(registry.state(id)), uint8(IReceivableRegistry.State.Repaid));
        assertEq(facility.facilityInfo(id).status, STATUS_CLOSED);
    }

    // ------------------------------------------------------------------ cover: after-effects

    function test_cover_stakeOnly_thenBuyerLatePaymentGoesToSeller() public {
        _fund(id);
        _bond(payer, seller, 7_000_000);
        _lock(id, seller, 1_000_000);
        vm.prank(controller);
        vault.cover(id);
        uint256 sellerBefore = usdc.balanceOf(seller);
        uint256 lendersBefore = usdc.balanceOf(makerA) + usdc.balanceOf(makerB);

        // A premature stake-only cover corrects itself: the buyer's payment lands with the seller, whose stake paid.
        _buyerPays(id, AMOUNT);
        assertEq(usdc.balanceOf(seller), sellerBefore + AMOUNT);
        assertEq(usdc.balanceOf(makerA) + usdc.balanceOf(makerB), lendersBefore, "lenders not paid twice");
        assertEq(usdc.balanceOf(address(vault)), 7_000_000 - LENDERS_DUE);
    }

    /// @dev When the reserve paid, the buyer's late payment still goes to the seller (router behaviour). The vault
    ///      cannot pull it back; what it can do is hold the seller to a debt that blocks new jobs and withdrawals
    ///      until a bond repays the reserve.
    function test_cover_reservePaid_buyerPaysSeller_debtBlocksSellerUntilRepaid() public {
        _fund(id);
        bytes32 id2 = _job(keccak256("PO-1002"));
        _bond(payer, seller, 1_000_000);
        _lock(id, seller, 1_000_000);
        _fundReserve(10_000_000);
        _setMaxReserve(10_000_000);

        vm.prank(controller);
        vault.cover(id);
        uint256 fromReserve = LENDERS_DUE - 1_000_000;
        assertEq(vault.debtOf(seller), fromReserve);
        assertEq(uint8(registry.state(id)), uint8(IReceivableRegistry.State.Repaid));

        _buyerPays(id, AMOUNT);
        assertEq(usdc.balanceOf(seller), FUNDED + AMOUNT, "the router pays the seller; the vault cannot stop it");

        vm.prank(controller);
        vm.expectRevert(abi.encodeWithSelector(StakeVault.HAS_DEBT.selector, fromReserve));
        vault.lock(id2, seller, MIN_LOCK);
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(StakeVault.HAS_DEBT.selector, fromReserve));
        vault.requestWithdraw(1);
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(StakeVault.HAS_DEBT.selector, fromReserve));
        vault.withdraw();

        // A bond repays the reserve before any stake counts.
        _bond(payer, seller, 6_000_000);
        assertEq(vault.debtOf(seller), 0);
        assertEq(vault.reserve(), 10_000_000, "reserve made whole");
        assertEq(vault.stakeOf(seller), 6_000_000 - fromReserve);
        _lock(id2, seller, MIN_LOCK);
        _assertVaultSolvent(_ops(seller));
    }

    function test_cover_trimsPendingWithdrawalRequest() public {
        _fund(id);
        _bond(payer, seller, 7_000_000);
        _lock(id, seller, 500_000);
        vm.prank(seller);
        vault.requestWithdraw(6_500_000);
        (, uint256 availableAt) = vault.withdrawRequestOf(seller);

        vm.expectEmit(true, false, false, true, address(vault));
        emit StakeVault.WithdrawTrimmed(seller, 7_000_000 - LENDERS_DUE);
        vm.prank(controller);
        vault.cover(id);

        (uint256 amount, uint256 at) = vault.withdrawRequestOf(seller);
        assertEq(amount, 7_000_000 - LENDERS_DUE, "request trimmed to what is left");
        assertEq(at, availableAt, "clock not restarted");

        vm.warp(availableAt);
        vm.prank(seller);
        vault.withdraw();
        assertEq(vault.stakeOf(seller), 0);
        _assertVaultSolvent(_ops(seller));
    }

    function test_cover_eatingWholeStake_deletesWithdrawalRequest() public {
        _fund(id);
        _bond(payer, seller, 3_000_000);
        _lock(id, seller, 1_000_000);
        vm.prank(seller);
        vault.requestWithdraw(2_000_000);

        vm.expectEmit(true, false, false, true, address(vault));
        emit StakeVault.WithdrawTrimmed(seller, 0);
        vm.prank(controller);
        vault.cover(id);

        (uint256 amount, uint256 at) = vault.withdrawRequestOf(seller);
        assertEq(amount, 0);
        assertEq(at, 0);
    }

    function test_cover_shrinksOperatorsOtherLocks_toRemainingStake() public {
        _fund(id);
        bytes32 job2 = _job(keccak256("PO-1002"));
        bytes32 job3 = _job(keccak256("PO-1003"));
        _bond(payer, seller, 7_000_000);
        _lock(id, seller, 1_000_000);
        _lock(job2, seller, 1_000_000);
        _lock(job3, seller, 4_000_000);

        // 963_015 is left after the cover. Taking `id` out of the lock list (swap and pop) leaves [job3, job2];
        // trimming starts at its end: job2 empties, job3 shrinks to what is left.
        uint256 left = 7_000_000 - LENDERS_DUE;
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVault.LockReduced(job2, seller, 0);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVault.LockReduced(job3, seller, left);
        vm.prank(controller);
        vault.cover(id);

        assertEq(vault.stakeOf(seller), left);
        assertEq(vault.lockedOf(seller), left, "locked never above stake");
        assertEq(vault.lockCountOf(seller), 1);
        (address op2, uint256 a2) = vault.lockOf(job2);
        (, uint256 a3) = vault.lockOf(job3);
        assertEq(op2, seller, "an emptied lock keeps its job registered");
        assertEq(a2, 0);
        assertEq(a3, left);
        assertEq(vault.freeStakeOf(seller), 0);

        // job2 can still be covered (from what stake is left) and released.
        vm.prank(controller);
        vault.release(job3);
        vm.prank(controller);
        vault.cover(job2);
        assertEq(vault.stakeOf(seller), 0);
        assertEq(router.lenderDue(job2), LENDERS_DUE - left);
    }

    function test_cover_revertsNothingOwed_afterBuyerRepaidInFull() public {
        _fund(id);
        _bond(payer, seller, 7_000_000);
        _lock(id, seller, 1_000_000);
        _buyerPays(id, AMOUNT);

        vm.prank(controller);
        vm.expectRevert(StakeVault.NOTHING_OWED.selector);
        vault.cover(id);
    }

    /// @dev I1: with the operator at the lock cap, a cover that wipes its stake empties all 32 other locks.
    function test_cover_gas_with32OtherLocks_staysUnder3M() public {
        _fund(id);
        _bond(payer, seller, 32 * MIN_LOCK);
        _lock(id, seller, MIN_LOCK);
        for (uint256 i; i < 31; ++i) {
            _lock(_job(bytes32(i + 1)), seller, MIN_LOCK);
        }
        // The 32 locks fill the cap; `id`'s own lock is one of them, so 31 others are emptied by the cover.
        assertEq(vault.lockCountOf(seller), 32);

        vm.prank(controller);
        uint256 before = gasleft();
        vault.cover(id);
        uint256 used = before - gasleft();
        emit log_named_uint("cover gas with 31 other locks emptied", used);
        assertEq(vault.lockCountOf(seller), 0);
        assertEq(vault.lockedOf(seller), 0);
        assertLt(used, 3_000_000, "cover gas at the lock cap");
    }

    // ------------------------------------------------------------------ cover: per-operator reserve ceiling (N1)

    /// @dev Re-review PoC 1: a seller already in debt draws the reserve again on its other registered jobs. With a
    ///      per-receivable cap of 5 USDC and three jobs, the reserve used to pay 15 USDC against 0.3 USDC of stake;
    ///      the per-operator ceiling (8 USDC here) now stops it at 8.
    function test_poc_debtorDrawsReserveOnOtherJobs_stopsAtCeiling() public {
        _fund(id);
        bytes32 id2 = _job(keccak256("PO-1002"));
        bytes32 id3 = _job(keccak256("PO-1003"));
        _bond(payer, seller, 3 * MIN_LOCK);
        _lock(id, seller, MIN_LOCK);
        _lock(id2, seller, MIN_LOCK);
        _lock(id3, seller, MIN_LOCK);
        _fundReserve(50_000_000);
        _setMaxDebt(8_000_000);

        vm.warp(uint256(dueDate) + 7 days);
        facility.markOverdue(id);
        facility.markOverdue(id2);
        facility.markOverdue(id3);

        vm.prank(stranger);
        vault.cover(id);
        assertEq(vault.debtOf(seller), MAX_RESERVE, "first job: the per-receivable cap binds");

        (,, uint256 fromReserve,) = vault.previewCover(id2);
        assertEq(fromReserve, 8_000_000 - MAX_RESERVE, "second job: only the ceiling's headroom");
        vm.prank(stranger);
        vault.cover(id2);
        assertEq(vault.debtOf(seller), 8_000_000);

        vm.prank(stranger);
        vm.expectRevert(StakeVault.NOTHING_TO_PAY.selector);
        vault.cover(id3);

        assertEq(vault.reserve(), 50_000_000 - 8_000_000, "the reserve paid exactly the ceiling for this seller");
        _assertVaultSolvent(_ops(seller));
    }

    /// @dev Re-review PoC 2: zero-amount registrations do not count toward `MAX_LOCKS_PER_OPERATOR`, so a seller
    ///      can hold 40 coverable jobs. Whatever their number, the reserve pays at most the ceiling for it.
    function test_poc_manyZeroAmountRegistrations_reserveBoundedByCeiling() public {
        bytes32[] memory jobs = new bytes32[](40);
        for (uint256 i; i < jobs.length; ++i) {
            jobs[i] = _job(bytes32(i + 1));
        }
        // 32 jobs at the lock cap; a stake-only cover (empty reserve: no debt) wipes the stake and empties them.
        _bond(payer, seller, 32 * MIN_LOCK);
        for (uint256 i; i < 32; ++i) {
            _lock(jobs[i], seller, MIN_LOCK);
        }
        vm.prank(controller);
        vault.cover(jobs[0]);
        assertEq(vault.debtOf(seller), 0);
        assertEq(vault.lockCountOf(seller), 0);
        // Re-bond and register 8 more: 40 registrations in all.
        _bond(payer, seller, 8 * MIN_LOCK);
        for (uint256 i = 32; i < 40; ++i) {
            _lock(jobs[i], seller, MIN_LOCK);
        }

        _fundReserve(100_000_000);
        _setMaxDebt(12_000_000);
        vm.warp(uint256(dueDate) + 7 days);
        uint256 paidByReserve;
        for (uint256 i; i < jobs.length; ++i) {
            facility.markOverdue(jobs[i]);
            (, uint256 fromStake, uint256 fromReserve,) = vault.previewCover(jobs[i]);
            if (fromStake + fromReserve == 0) continue;
            vm.prank(stranger);
            vault.cover(jobs[i]);
            paidByReserve += fromReserve;
        }
        assertEq(paidByReserve, 12_000_000, "the reserve paid the ceiling and no more");
        assertEq(vault.debtOf(seller), 12_000_000);
        assertEq(vault.reserve(), 100_000_000 - 12_000_000);
        _assertVaultSolvent(_ops(seller));
    }

    function test_debtCeiling_repaidDebtRestoresHeadroom() public {
        _fund(id);
        bytes32 id2 = _job(keccak256("PO-1002"));
        _bond(payer, seller, 2 * MIN_LOCK);
        _lock(id, seller, MIN_LOCK);
        _lock(id2, seller, MIN_LOCK);
        _fundReserve(20_000_000);
        _setMaxDebt(MAX_RESERVE);

        vm.prank(controller);
        vault.cover(id);
        assertEq(vault.debtOf(seller), MAX_RESERVE);
        vm.prank(controller);
        vm.expectRevert(StakeVault.NOTHING_TO_PAY.selector);
        vault.cover(id2);

        // A bond repays 3 USDC of the debt into the reserve: 3 USDC of headroom comes back.
        _bond(payer, seller, 3_000_000);
        assertEq(vault.debtOf(seller), MAX_RESERVE - 3_000_000);
        (, uint256 fromStake, uint256 fromReserve,) = vault.previewCover(id2);
        assertEq(fromStake, 0);
        assertEq(fromReserve, 3_000_000);
        vm.prank(controller);
        vault.cover(id2);
        assertEq(vault.debtOf(seller), MAX_RESERVE);
        _assertVaultSolvent(_ops(seller));
    }

    // ------------------------------------------------------------------ fuzz

    /// @dev Any stake, reserve, reserve cap, debt ceiling, funding split and time: the waterfall adds up to what is owed, matches
    ///      `lossWaterfall` with the reserve capped (per receivable and per operator), the lenders grow by exactly what the vault paid, and the
    ///      reserve's part becomes the seller's debt.
    function testFuzz_cover_waterfallAddsUp(
        uint256 stake,
        uint256 reserveAmt,
        uint256 cap,
        uint256 debtCap,
        uint256 fillA,
        uint256 fillB,
        uint256 elapsed
    ) public {
        stake = bound(stake, MIN_LOCK, 20_000_000);
        reserveAmt = bound(reserveAmt, 0, 20_000_000);
        cap = bound(cap, 0, 20_000_000);
        debtCap = bound(debtCap, 0, 20_000_000);
        fillA = bound(fillA, 1, 4_000_000);
        fillB = bound(fillB, 1, LIMIT - 4_000_000);
        elapsed = bound(elapsed, 0, 90 days);

        swapRouter.fund(address(usdc), fillA + fillB);
        ICreditFacility.Fill[] memory fills = new ICreditFacility.Fill[](2);
        fills[0] = ICreditFacility.Fill({ order: _order(makerA), amount: fillA, aprBps: APR_A });
        fills[1] = ICreditFacility.Fill({ order: _order(makerB), amount: fillB, aprBps: APR_B });
        vm.prank(coordinator);
        facility.openAndFund(id, fills, ADVANCE_BPS, LIMIT);
        _bond(payer, seller, stake);
        _lock(id, seller, MIN_LOCK);
        if (reserveAmt != 0) _fundReserve(reserveAmt);
        _setMaxReserve(cap);
        _setMaxDebt(debtCap);
        vm.warp(_now() + elapsed);

        uint256 owed = router.lenderDue(id);
        uint256 expStake = owed < stake ? owed : stake;
        uint256 expReserve = owed - expStake;
        if (reserveAmt < expReserve) expReserve = reserveAmt;
        if (cap < expReserve) expReserve = cap;
        if (debtCap < expReserve) expReserve = debtCap;
        (uint256 pOwed, uint256 fromStake, uint256 fromReserve, uint256 loss) = vault.previewCover(id);
        assertEq(pOwed, owed);
        assertEq(fromStake, expStake, "fromStake = min(owed, stake)");
        assertEq(fromReserve, expReserve, "fromReserve = min(owed - fromStake, reserve, cap, debt ceiling)");
        assertEq(fromStake + fromReserve + loss, owed, "waterfall adds up");

        uint256 lendersBefore = usdc.balanceOf(makerA) + usdc.balanceOf(makerB);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVault.Covered(id, seller, owed, fromStake, fromReserve, loss);
        vm.prank(controller);
        vault.cover(id);

        assertEq(usdc.balanceOf(makerA) + usdc.balanceOf(makerB) - lendersBefore, fromStake + fromReserve);
        assertEq(vault.stakeOf(seller), stake - fromStake);
        assertEq(vault.reserve(), reserveAmt - fromReserve);
        assertEq(vault.debtOf(seller), fromReserve);
        assertEq(router.lenderDue(id), loss);
        assertEq(registry.state(id) == IReceivableRegistry.State.Repaid, loss == 0, "Repaid iff no loss");
        assertEq(usdc.allowance(address(vault), address(router)), 0);
        _assertVaultSolvent(_ops(seller));
    }

    function _ops(address a) internal pure returns (address[] memory ops) {
        ops = new address[](1);
        ops[0] = a;
    }

    function _routerFor(address usdc_) internal returns (RepaymentRouter) {
        return new RepaymentRouter(
            IReceivableRegistry(address(registry)),
            IKYARegistry(address(kya)),
            ICreditFacility(address(facility)),
            IReceivableCreditNote(address(rcn)),
            usdc_
        );
    }
}
