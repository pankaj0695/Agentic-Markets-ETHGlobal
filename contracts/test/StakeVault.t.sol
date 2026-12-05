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
        vault = new StakeVault(router, DELAY, vaultOwner);
        vm.prank(vaultOwner);
        vault.setController(controller);
    }

    // ------------------------------------------------------------------ helpers

    function _fund(bytes32 rid) internal {
        swapRouter.fund(address(usdc), FILL_A + FILL_B);
        vm.prank(coordinator);
        facility.openAndFund(rid, _fillsBoth(), ADVANCE_BPS, LIMIT);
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
        assertEq(vault.owner(), vaultOwner);
        assertEq(vault.controller(), controller);

        MockHtsUsdc hts = new MockHtsUsdc();
        RepaymentRouter htsRouter = _routerFor(address(hts));
        StakeVault v = new StakeVault(htsRouter, DELAY, vaultOwner);
        assertTrue(hts.associated(address(v)), "vault associated with HTS USDC");

        hts.setAssociateResponseCode(194); // TOKEN_ALREADY_ASSOCIATED_TO_ACCOUNT
        new StakeVault(htsRouter, DELAY, vaultOwner);

        hts.setAssociateResponseCode(21);
        vm.expectRevert(abi.encodeWithSelector(StakeVault.ASSOCIATION_FAILED.selector, 21));
        new StakeVault(htsRouter, DELAY, vaultOwner);
    }

    function test_constructor_withdrawDelayBounds() public {
        new StakeVault(router, 1 days, vaultOwner);
        new StakeVault(router, 30 days, vaultOwner);

        vm.expectRevert(abi.encodeWithSelector(StakeVault.BAD_WITHDRAW_DELAY.selector, 1 days - 1));
        new StakeVault(router, 1 days - 1, vaultOwner);
        vm.expectRevert(abi.encodeWithSelector(StakeVault.BAD_WITHDRAW_DELAY.selector, 30 days + 1));
        new StakeVault(router, 30 days + 1, vaultOwner);
    }

    function test_constructor_revertsZeroAddresses() public {
        vm.expectRevert(StakeVault.ZERO_ADDRESS.selector);
        new StakeVault(RepaymentRouter(address(0)), DELAY, vaultOwner);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new StakeVault(router, DELAY, address(0));
    }

    function test_setController_ownerOnly_emits() public {
        address next = makeAddr("nextController");
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        vault.setController(next);
        vm.prank(controller);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, controller));
        vault.setController(next);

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
        assertEq(vault.freeStakeOf(seller), 2_000_000);
        assertEq(vault.stakeOf(seller), 5_000_000);
    }

    function test_lock_onePerId_needsFreeStake_rejectsZeros() public {
        _bond(payer, seller, 5_000_000);
        _lock(id, seller, 3_000_000);

        vm.startPrank(controller);
        vm.expectRevert(abi.encodeWithSelector(StakeVault.LOCK_EXISTS.selector, id));
        vault.lock(id, seller, 1);

        bytes32 id2 = keccak256("job-2");
        vm.expectRevert(abi.encodeWithSelector(StakeVault.INSUFFICIENT_FREE_STAKE.selector, 2_000_001, 2_000_000));
        vault.lock(id2, seller, 2_000_001);
        vm.expectRevert(StakeVault.ZERO_AMOUNT.selector);
        vault.lock(id2, seller, 0);
        vm.expectRevert(StakeVault.ZERO_ADDRESS.selector);
        vault.lock(id2, address(0), 1);

        vault.lock(id2, seller, 2_000_000);
        vm.stopPrank();
        assertEq(vault.lockedOf(seller), 5_000_000);
        assertEq(vault.freeStakeOf(seller), 0);
    }

    function test_lock_blocksWithdrawalOfLockedStake() public {
        _bond(payer, seller, 5_000_000);
        _lock(id, seller, 3_000_000);

        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(StakeVault.INSUFFICIENT_FREE_STAKE.selector, 2_000_001, 2_000_000));
        vault.requestWithdraw(2_000_001);
    }

    function test_maturedRequest_paysOnlyFreePart() public {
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

    // ------------------------------------------------------------------ cover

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
        emit StakeVault.Released(id, seller, 3_000_000);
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
        assertEq(op, address(0), "lock cleared");
        assertEq(amount, 0);
        assertEq(vault.lockedOf(seller), 0);
        assertEq(vault.stakeOf(seller), 7_000_000 - LENDERS_DUE);
        assertEq(vault.reserve(), 1_000_000, "reserve untouched");
        assertEq(usdc.allowance(address(vault), address(router)), 0, "no allowance left");
        assertEq(usdc.balanceOf(address(router)), 0);
        _assertVaultSolvent(_ops(seller));

        vm.prank(controller);
        vm.expectRevert(StakeVault.NOTHING_OWED.selector);
        vault.cover(id);
    }

    function test_cover_fromStakeThenReserve() public {
        _fund(id);
        _bond(payer, seller, 4_000_000);
        _fundReserve(5_000_000);

        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVault.Covered(id, seller, LENDERS_DUE, 4_000_000, 2_036_985, 0);
        vm.prank(controller);
        vault.cover(id);

        assertEq(usdc.balanceOf(makerA), DUE_A);
        assertEq(usdc.balanceOf(makerB), DUE_B);
        assertEq(vault.stakeOf(seller), 0);
        assertEq(vault.reserve(), 5_000_000 - 2_036_985);
        assertEq(uint8(registry.state(id)), uint8(IReceivableRegistry.State.Repaid));
        assertEq(usdc.allowance(address(vault), address(router)), 0);
        _assertVaultSolvent(_ops(seller));
    }

    function test_cover_shortfall_proRata_notRepaid_thenTopUpFinishes() public {
        _fund(id);
        _bond(payer, seller, 2_000_000);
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
        assertEq(usdc.allowance(address(vault), address(router)), 0);

        vm.prank(controller);
        vm.expectRevert(StakeVault.NOTHING_TO_PAY.selector);
        vault.cover(id);

        // New stake arrives: the next cover finishes the job.
        _bond(payer, seller, 4_000_000);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVault.Covered(id, seller, 3_036_985, 3_036_985, 0, 0);
        vm.prank(controller);
        vault.cover(id);

        assertEq(usdc.balanceOf(makerA), DUE_A);
        assertEq(usdc.balanceOf(makerB), DUE_B);
        assertEq(uint8(registry.state(id)), uint8(IReceivableRegistry.State.Repaid));
        assertEq(vault.stakeOf(seller), 4_000_000 - 3_036_985);
        _assertVaultSolvent(_ops(seller));
    }

    function test_cover_access_strangerAfterDueOnly_controllerAnytime() public {
        _fund(id);
        bytes32 id2 = _registerReceivable(keccak256("PO-1002"), dueDate);
        _fund(id2);
        _bond(payer, seller, 20_000_000);

        vm.prank(stranger);
        vm.expectRevert(StakeVault.NOT_DUE.selector);
        vault.cover(id);

        vm.warp(dueDate);
        vm.prank(stranger);
        vm.expectRevert(StakeVault.NOT_DUE.selector);
        vault.cover(id);

        // The controller may cover early (here: at the due date).
        vm.prank(controller);
        vault.cover(id2);
        assertEq(uint8(registry.state(id2)), uint8(IReceivableRegistry.State.Repaid));

        vm.warp(uint256(dueDate) + 1);
        vm.prank(stranger);
        vault.cover(id);
        assertEq(uint8(registry.state(id)), uint8(IReceivableRegistry.State.Repaid));
        assertEq(usdc.balanceOf(stranger), 0, "the caller earns nothing");
    }

    function test_cover_controllerBeforeDue_thenBuyerLatePaymentGoesToSeller() public {
        _fund(id);
        _bond(payer, seller, 7_000_000);
        vm.prank(controller);
        vault.cover(id);
        uint256 sellerBefore = usdc.balanceOf(seller);
        uint256 lendersBefore = usdc.balanceOf(makerA) + usdc.balanceOf(makerB);

        // A premature cover corrects itself: the buyer's payment lands with the seller, whose stake paid.
        _buyerPays(id, AMOUNT);
        assertEq(usdc.balanceOf(seller), sellerBefore + AMOUNT);
        assertEq(usdc.balanceOf(makerA) + usdc.balanceOf(makerB), lendersBefore, "lenders not paid twice");
        assertEq(usdc.balanceOf(address(vault)), 7_000_000 - LENDERS_DUE);
    }

    function test_cover_trimsPendingWithdrawalRequest() public {
        _fund(id);
        _bond(payer, seller, 7_000_000);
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
        vm.prank(seller);
        vault.requestWithdraw(3_000_000);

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
        _bond(payer, seller, 7_000_000);
        bytes32 job2 = keccak256("job-2");
        bytes32 job3 = keccak256("job-3");
        _lock(id, seller, 1_000_000);
        _lock(job2, seller, 500_000);
        _lock(job3, seller, 5_000_000);

        // 963_015 is left after the cover. Clearing `id`'s lock (swap and pop) leaves the list [job3, job2];
        // trimming starts at its end: job2 goes, job3 shrinks to what is left.
        uint256 left = 7_000_000 - LENDERS_DUE;
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVault.LockReduced(job2, seller, 0);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVault.LockReduced(job3, seller, left);
        vm.prank(controller);
        vault.cover(id);

        assertEq(vault.stakeOf(seller), left);
        assertEq(vault.lockedOf(seller), left, "locked never above stake");
        (address op2, uint256 a2) = vault.lockOf(job2);
        (, uint256 a3) = vault.lockOf(job3);
        assertEq(op2, address(0));
        assertEq(a2, 0);
        assertEq(a3, left);
        assertEq(vault.freeStakeOf(seller), 0);

        // The surviving lock still releases cleanly.
        vm.prank(controller);
        vault.release(job3);
        assertEq(vault.lockedOf(seller), 0);
    }

    function test_cover_wipingStake_removesOtherLocks() public {
        _fund(id);
        _bond(payer, seller, 3_000_000);
        bytes32 job2 = keccak256("job-2");
        _lock(job2, seller, 2_000_000);

        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVault.LockReduced(job2, seller, 0);
        vm.prank(controller);
        vault.cover(id);

        (address op, uint256 a2) = vault.lockOf(job2);
        assertEq(op, address(0), "an emptied lock is gone");
        assertEq(a2, 0);
        assertEq(vault.lockedOf(seller), 0);
        vm.prank(controller);
        vm.expectRevert(abi.encodeWithSelector(StakeVault.NO_LOCK.selector, job2));
        vault.release(job2);
    }

    function test_cover_clearsLockHeldByAnotherOperator() public {
        address other = makeAddr("otherOperator");
        _fund(id);
        _bond(payer, seller, 7_000_000);
        _bond(payer, other, 2_000_000);
        _lock(id, other, 2_000_000);

        vm.prank(controller);
        vault.cover(id);

        assertEq(vault.lockedOf(other), 0);
        assertEq(vault.stakeOf(other), 2_000_000, "only the seller's stake pays");
        assertEq(vault.stakeOf(seller), 7_000_000 - LENDERS_DUE);
        address[] memory ops = new address[](2);
        ops[0] = seller;
        ops[1] = other;
        _assertVaultSolvent(ops);
    }

    function test_cover_revertsNothingOwed_forUnfundedOrUnknown() public {
        _bond(payer, seller, 7_000_000);
        vm.prank(controller);
        vm.expectRevert(StakeVault.NOTHING_OWED.selector);
        vault.cover(id); // Confirmed, not funded
        vm.prank(stranger);
        vm.expectRevert(StakeVault.NOTHING_OWED.selector);
        vault.cover(keccak256("unknown")); // no facility: due date 0, so anyone may try
    }

    function test_cover_revertsNothingToPay_whenNoStakeOrReserve() public {
        _fund(id);
        vm.prank(controller);
        vm.expectRevert(StakeVault.NOTHING_TO_PAY.selector);
        vault.cover(id);
    }

    // ------------------------------------------------------------------ fuzz

    /// @dev Any stake, reserve, funding split and time: the waterfall adds up to what is owed, matches
    ///      `lossWaterfall`, and the lenders grow by exactly what the vault paid.
    function testFuzz_cover_waterfallAddsUp(
        uint256 stake,
        uint256 reserveAmt,
        uint256 fillA,
        uint256 fillB,
        uint256 elapsed
    ) public {
        stake = bound(stake, 0, 20_000_000);
        reserveAmt = bound(reserveAmt, 0, 20_000_000);
        fillA = bound(fillA, 1, 4_000_000);
        fillB = bound(fillB, 1, LIMIT - 4_000_000);
        elapsed = bound(elapsed, 0, 90 days);

        swapRouter.fund(address(usdc), fillA + fillB);
        ICreditFacility.Fill[] memory fills = new ICreditFacility.Fill[](2);
        fills[0] = ICreditFacility.Fill({ order: _order(makerA), amount: fillA, aprBps: APR_A });
        fills[1] = ICreditFacility.Fill({ order: _order(makerB), amount: fillB, aprBps: APR_B });
        vm.prank(coordinator);
        facility.openAndFund(id, fills, ADVANCE_BPS, LIMIT);
        if (stake != 0) _bond(payer, seller, stake);
        if (reserveAmt != 0) _fundReserve(reserveAmt);
        vm.warp(_now() + elapsed);

        uint256 owed = router.lenderDue(id);
        uint256 expStake = owed < stake ? owed : stake;
        uint256 expReserve = owed - expStake < reserveAmt ? owed - expStake : reserveAmt;
        (uint256 pOwed, uint256 fromStake, uint256 fromReserve, uint256 loss) = vault.previewCover(id);
        assertEq(pOwed, owed);
        assertEq(fromStake, expStake, "fromStake = min(owed, stake)");
        assertEq(fromReserve, expReserve, "fromReserve = min(owed - fromStake, reserve)");
        assertEq(fromStake + fromReserve + loss, owed, "waterfall adds up");

        if (fromStake + fromReserve == 0) {
            vm.prank(controller);
            vm.expectRevert(StakeVault.NOTHING_TO_PAY.selector);
            vault.cover(id);
            return;
        }

        uint256 lendersBefore = usdc.balanceOf(makerA) + usdc.balanceOf(makerB);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVault.Covered(id, seller, owed, fromStake, fromReserve, loss);
        vm.prank(controller);
        vault.cover(id);

        assertEq(usdc.balanceOf(makerA) + usdc.balanceOf(makerB) - lendersBefore, fromStake + fromReserve);
        assertEq(vault.stakeOf(seller), stake - fromStake);
        assertEq(vault.reserve(), reserveAmt - fromReserve);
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
