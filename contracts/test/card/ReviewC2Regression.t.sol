// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { StakeVaultV2Base } from "./StakeVaultV2.t.sol";
import { HoldAttestor } from "../../src/card/HoldAttestor.sol";
import { SettlementVault } from "../../src/card/SettlementVault.sol";
import { StakeVaultV2 } from "../../src/card/StakeVaultV2.sol";
import { VerdictRegistry } from "../../src/card/VerdictRegistry.sol";
import { IReceivableRegistry } from "../../src/core/interfaces/IReceivableRegistry.sol";

/// @notice Regression tests for the C2 security reviews (spec 6.5 and 6.7). The `test_review*` tests are the
///         first review's proofs of concept turned around (each failed before fix round 1); the `test_n*` tests
///         are the second review's (each failed before fix round 2).
contract ReviewC2RegressionTest is StakeVaultV2Base {
    function _fundFloat(uint256 amount) internal {
        usdc.mint(payer, amount);
        vm.startPrank(payer);
        usdc.approve(address(settlement), amount);
        settlement.fundFloat(amount, bytes32("topup"));
        vm.stopPrank();
    }

    function _capture(bytes32 rid) internal view returns (SettlementVault.Capture memory c) {
        c = SettlementVault.Capture({
            id: rid,
            chargeHash: keccak256(abi.encode("ch_", rid)),
            priceUsdc: AMOUNT,
            tipUsdc: 0,
            capturedAt: uint64(_now()),
            vault: address(settlement)
        });
    }

    function _captureSigs(SettlementVault.Capture memory c) internal view returns (bytes[] memory) {
        return _sigs(settlement.hashCapture(c), _first(attestorKeys, 2));
    }

    function _relayDisputes(bytes32 rid) internal {
        usdc.mint(customerRelay, 1_000_000);
        vm.startPrank(customerRelay);
        usdc.approve(address(verdicts), 1_000_000);
        verdicts.dispute(rid);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ Important #1 / 6.5.1

    /// @dev Review #1: a covered job could then be settled from the card, and the router's remainder handed the
    ///      reserve's payment to the seller. Now a covered id cannot be settled. Since 6.7 a shielded cover is all
    ///      or nothing, so the case left is an unshielded partial cover: a Pending Pass on the due-date ground.
    function test_review1_coveredJobCannotBeSettled() public {
        _fund(id);
        _bond(payer, seller, 1_000_000);
        _lock(id, seller, 1_000_000);
        _fundReserve(1_000_000);
        _fundFloat(50_000_000);
        vm.warp(uint256(dueDate) + 1 days + 1);
        _verdict(id, PASS); // Pending: no shield, but the Pass lets settle run

        vm.prank(seller);
        vault.cover(id);
        assertTrue(vault.wasCovered(id));
        assertTrue(registry.state(id) != IReceivableRegistry.State.Repaid, "partial: the router would accept it");

        SettlementVault.Capture memory c = _capture(id);
        bytes[] memory sigs = _captureSigs(c);
        vm.expectRevert(SettlementVault.ALREADY_COVERED.selector);
        settlement.settle(c, sigs);
    }

    function test_wasCovered_falseUntilACoverPays() public {
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lock(id, seller, FUNDED);
        assertFalse(vault.wasCovered(id));
        _coverable(id);
        _cover(id);
        assertTrue(vault.wasCovered(id));
    }

    // ------------------------------------------------------------------ Important #2 / 6.5.2

    /// @dev Review #2: on a Pass cover with the allowance revoked, the seller kept the undrawn advance the reserve
    ///      paid for, with no debt. Now the unrecaptured refund is the seller's debt.
    function test_review2_passCover_revokedAllowance_refundBecomesDebt() public {
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lock(id, seller, FUNDED);
        _approveRecapture(seller, 0);
        _fundReserve(10_000_000);
        _setMaxReserve(10_000_000);
        _finalPass(id);
        _coverable(id);

        uint256 s0 = usdc.balanceOf(seller);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.DebtRecorded(seller, id, FUNDED);
        vm.prank(seller);
        vault.cover(id);
        assertEq(usdc.balanceOf(seller) - s0, FUNDED, "the refund really happened");
        assertEq(vault.debtOf(seller), FUNDED, "and it is owed back");
        assertEq(vault.stakeOf(seller), 20_000_000, "the shield still spares the stake");

        // the debt blocks the operator and is swept back into the reserve
        _approveRecapture(seller, FUNDED);
        vault.sweepDebt(seller);
        assertEq(vault.debtOf(seller), 0);
        assertEq(vault.reserve(), 10_000_000 - LENDERS_DUE + FUNDED);
        _assertVaultSolvent(_ops(seller));
    }

    /// @dev Under the shield, a short allowance leaves the rest of the refund as debt, outside the debt ceiling.
    function test_passCover_shortAllowance_restIsDebt_outsideTheDebtCeiling() public {
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lock(id, seller, FUNDED);
        _approveRecapture(seller, 1_000_000);
        _fundReserve(10_000_000);
        _setMaxReserve(10_000_000);
        _setMaxDebt(0);
        _finalPass(id);
        _coverable(id);
        _cover(id);
        assertEq(vault.debtOf(seller), FUNDED - 1_000_000, "not limited by maxDebtPerOperator");
        assertEq(vault.reserve(), 10_000_000 - LENDERS_DUE + 1_000_000);
        assertEq(vault.stakeOf(seller), 20_000_000);
        _assertVaultSolvent(_ops(seller));
    }

    function test_passCover_failedPull_refundIsDebt() public {
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lock(id, seller, FUNDED);
        _fundReserve(10_000_000);
        _setMaxReserve(10_000_000);
        _finalPass(id);
        _coverable(id);
        vm.mockCallRevert(
            address(usdc), abi.encodeWithSelector(IERC20.transferFrom.selector, seller, address(vault), FUNDED), "x"
        );
        _cover(id);
        assertEq(vault.debtOf(seller), FUNDED);
    }

    /// @dev Without the shield, the reserve's part is already debt and the rest of the refund would only have
    ///      restored the seller's own stake: an unrecaptured refund adds no second debt (the reserve never collects
    ///      more than it paid).
    function test_stakeCover_revokedAllowance_noDoubleCharge() public {
        _fund(id);
        _bond(payer, seller, 4_000_000);
        _lock(id, seller, 4_000_000);
        _approveRecapture(seller, 0);
        _fundReserve(10_000_000);
        _coverable(id);
        _cover(id);
        uint256 fromReserve = LENDERS_DUE - 4_000_000;
        assertEq(vault.debtOf(seller), fromReserve, "only the reserve's part");
        assertEq(usdc.balanceOf(seller), FUNDED, "the seller holds the refund (v1)");
        _approveRecapture(seller, FUNDED);
        vault.sweepDebt(seller);
        assertEq(vault.reserve(), 10_000_000, "the reserve is made whole, not more");
    }

    // ------------------------------------------------------------------ Important #3 / 6.5.3

    /// @dev Review #3: a cover inside the dispute window used the stored Pass, spared the operator and made the
    ///      receivable Repaid so the customer could no longer dispute. Now a void-only cover waits for a final
    ///      verdict, and the customer's dispute goes through.
    function test_review3_voidCoverWaitsForAFinalVerdict_disputeStillPossible() public {
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lock(id, seller, FUNDED);
        _fundReserve(10_000_000);
        _setMaxReserve(10_000_000);
        _verdict(id, PASS);
        _coverable(id);

        vm.prank(seller);
        vm.expectRevert(StakeVaultV2.VERDICT_NOT_FINAL.selector);
        vault.cover(id);

        _relayDisputes(id);
        vm.expectRevert(StakeVaultV2.VERDICT_NOT_FINAL.selector);
        _cover(id);

        // the arbiters overturn to Fail: the stake pays
        uint64 at = verdicts.verdictOf(id).disputedAt;
        verdicts.resolve(id, FAIL, _sigs(verdicts.hashRuling(id, FAIL, at), _first(arbiterKeys, 2)));
        _cover(id);
        assertEq(vault.stakeOf(seller), 20_000_000 - LENDERS_DUE + FUNDED, "stake paid; recapture refilled it");
        assertEq(vault.reserve(), 10_000_000, "the reserve paid nothing");
    }

    function test_voidCover_noVerdict_allowed_finalPass_shielded() public {
        _fund(id);
        bytes32 id2 = _job(keccak256("PO-1002"));
        _bond(payer, seller, 20_000_000);
        _lock(id, seller, FUNDED);
        _lock(id2, seller, FUNDED);
        _fundReserve(20_000_000);
        _setMaxReserve(10_000_000);
        // no verdict at all: a void hold is enough
        _coverable(id);
        _cover(id);
        assertEq(vault.stakeOf(seller), 20_000_000 - LENDERS_DUE + FUNDED);
        // a final Pass: shielded
        _finalPass(id2);
        _coverable(id2);
        uint256 stakeBefore = vault.stakeOf(seller);
        _cover(id2);
        assertEq(vault.stakeOf(seller), stakeBefore, "a final Pass never costs the operator");
    }

    /// @dev A Pending Pass does not shield: past the due date plus grace, the stake pays.
    function test_pendingPass_isNotShielded_onTheDueDateGround() public {
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lock(id, seller, FUNDED);
        vm.warp(uint256(dueDate) + 1 days + 1);
        _verdict(id, PASS);
        (, uint256 fromStake,,) = vault.previewCover(id);
        assertGt(fromStake, 0);
        _cover(id);
        assertEq(vault.debtOf(seller), 0);
        assertLt(vault.stakeOf(seller), 20_000_000);
    }

    // ------------------------------------------------------------------ Important #4 / 6.5.4

    /// @dev Review #4: the operator front-ran the controller with a MIN_LOCK self-lock and withdrew the rest. Now
    ///      only the controller locks, and the amount is `min(free stake, advance)`, computed on chain.
    function test_review4_noSelfLock_andLockAtLeastMinOfFreeStakeAndAdvance() public {
        _fund(id);
        _bond(payer, seller, 7_000_000);
        _attestHold(id, seller);
        _approveRecapture(seller, FUNDED);
        vm.prank(seller);
        vm.expectRevert(StakeVaultV2.NOT_CONTROLLER.selector);
        vault.lock(id, seller, MIN_LOCK);

        vm.prank(controller);
        vm.expectRevert(abi.encodeWithSelector(StakeVaultV2.LOCK_TOO_SMALL.selector, FUNDED, 7_000_000));
        vault.lock(id, seller, 7_000_000);
        vm.prank(controller);
        assertEq(vault.lock(id, seller, MIN_LOCK), FUNDED, "the controller cannot lock less either");
        assertEq(vault.freeStakeOf(seller), 1_000_000);
    }

    function test_lockFloor_isTheFreeStakeWhenBelowTheAdvance() public {
        _fund(id);
        _bond(payer, seller, 2_000_000);
        _attestHold(id, seller);
        _approveRecapture(seller, FUNDED);
        vm.prank(controller);
        assertEq(vault.lock(id, seller, 0), 2_000_000);
        assertEq(vault.freeStakeOf(seller), 0);
    }

    // ------------------------------------------------------------------ 6.5.5 tips never block a settlement

    function _settleWithTip(bytes32 rid, uint256 tip) internal {
        SettlementVault.Capture memory c = _capture(rid);
        c.tipUsdc = tip;
        settlement.settle(c, _captureSigs(c));
    }

    function test_lenderTip_undeliverableShareGoesToTheSeller() public {
        _fund(id);
        _verdict(id, PASS);
        _fundFloat(50_000_000);
        // lender tip 100_000: A 66_666, B 33_334. B cannot receive.
        vm.mockCallRevert(address(usdc), abi.encodeWithSelector(IERC20.transfer.selector, makerB, 33_334), "frozen");
        uint256 sellerBefore = usdc.balanceOf(seller);
        _settleWithTip(id, 1_000_000);
        assertTrue(settlement.settled(id));
        assertEq(usdc.balanceOf(makerB), DUE_B, "B got its repayment, not its tip");
        assertEq(usdc.balanceOf(makerA), DUE_A + 66_666);
        // seller: price - fee - due + undrawn advance + operator tip 800_000 + B's tip 33_334
        assertEq(usdc.balanceOf(seller) - sellerBefore, 9_800_000 - LENDERS_DUE + FUNDED + 800_000 + 33_334);
    }

    function test_lenderTip_undeliverableEverywhere_staysAsRevenue() public {
        _fund(id);
        _verdict(id, PASS);
        _fundFloat(50_000_000);
        vm.mockCallRevert(address(usdc), abi.encodeWithSelector(IERC20.transfer.selector, makerA, 66_666), "frozen");
        vm.mockCallRevert(address(usdc), abi.encodeWithSelector(IERC20.transfer.selector, seller, 66_666), "frozen");
        uint256 revenueBefore = settlement.revenue();
        _settleWithTip(id, 1_000_000);
        // fee kept 200_000, half to the reserve: revenue +100_000, plus A's undeliverable tip
        assertEq(settlement.revenue() - revenueBefore, 100_000 + 66_666);
        assertEq(usdc.balanceOf(address(settlement)), 50_000_000 - 9_800_000 - 800_000 - 33_334 - 200_000);
    }

    // ------------------------------------------------------------------ 6.5.6 no stuck lock after a Pass cover

    function test_passCover_withEmptyReserve_freesTheLock() public {
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lock(id, seller, FUNDED);
        _finalPass(id);
        _coverable(id);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.LockReduced(id, seller, 0);
        _cover(id);
        assertEq(vault.lockedOf(seller), 0, "no stake stays locked");
        assertEq(vault.freeStakeOf(seller), 20_000_000);
        assertFalse(vault.wasCovered(id), "nothing was paid: the card may still settle it");

        // the registration stays coverable: a later reserve top-up pays the lenders in full
        _setMaxReserve(10_000_000);
        _fundReserve(10_000_000);
        _cover(id);
        assertTrue(vault.wasCovered(id));
        assertEq(vault.stakeOf(seller), 20_000_000);
    }

    // ------------------------------------------------------------------ m9 hold amount

    function test_lock_refusesAHoldBelowTheReceivableAmount() public {
        _fund(id);
        _bond(payer, seller, 20_000_000);
        HoldAttestor.Hold memory h = HoldAttestor.Hold({
            id: id,
            holdHash: keccak256("pi_short"),
            cardHash: keccak256("card_short"),
            operator: seller,
            amount: AMOUNT - 1,
            holdExpiry: uint64(_now() + 30 days),
            deadline: uint64(_now() + 1 hours)
        });
        holds.attest(h, _sigs(holds.hashHold(h), _first(attestorKeys, 2)));
        _approveRecapture(seller, FUNDED);
        vm.prank(controller);
        vm.expectRevert(StakeVaultV2.NOT_ATTESTED.selector);
        vault.lock(id, seller, FUNDED);
    }

    // ------------------------------------------------------------------ the verdict status a cover reads

    function test_voidCover_afterTimedOutDispute_isAllowed() public {
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lock(id, seller, FUNDED);
        _verdict(id, PASS);
        _relayDisputes(id);
        _coverable(id);
        vm.expectRevert(StakeVaultV2.VERDICT_NOT_FINAL.selector);
        _cover(id);
        vm.warp(_now() + 3 days + 1); // the ruling timeout: the dispute expires by itself, the Pass stands
        (VerdictRegistry.Status st,) = verdicts.statusOf(id);
        assertEq(uint8(st), uint8(VerdictRegistry.Status.Final));
        _setMaxReserve(10_000_000);
        _fundReserve(10_000_000);
        _cover(id);
        assertEq(vault.stakeOf(seller), 20_000_000, "a final Pass: shielded");
    }

    // ------------------------------------------------------------------ fix round 2 (spec 6.7)

    function _sellerRepaysViaRouter(bytes32 rid, uint256 amount) internal {
        usdc.mint(seller, amount);
        vm.startPrank(seller);
        usdc.approve(address(router), amount);
        router.repay(rid, amount);
        vm.stopPrank();
    }

    /// @dev Review-2 N-1a: a partial Pass cover (the per-id cap below the due) let the seller finish the repayment
    ///      through the router and keep the undrawn advance the reserve had paid for. Now the shielded cover pays
    ///      all or nothing: here nothing, so the reserve is untouched whatever the seller does next.
    function test_n1a_partialPassCover_paysNothing_reserveUntouched() public {
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lock(id, seller, FUNDED);
        _fundReserve(10_000_000); // MAX_RESERVE (5 USDC) < the 6.04 USDC due
        _finalPass(id);
        _coverable(id);

        (uint256 owed, uint256 fromStake, uint256 fromReserve, uint256 loss) = vault.previewCover(id);
        assertEq(fromStake + fromReserve, 0, "previewCover agrees: all or nothing");
        assertEq(loss, owed);
        _cover(id);
        assertEq(vault.reserve(), 10_000_000, "the reserve paid nothing");
        assertFalse(vault.wasCovered(id));
        assertEq(vault.lockedOf(seller), 0, "the lock is emptied (6.5.6)");

        uint256 s0 = usdc.balanceOf(seller);
        _sellerRepaysViaRouter(id, router.lenderDue(id));
        assertEq(usdc.balanceOf(seller) - s0, FUNDED, "the seller's own advance comes back to it");
        assertEq(vault.reserveUsedOf(id), 0);
        assertEq(vault.reserve(), 10_000_000, "and the reserve never paid for it");
    }

    /// @dev Review-2 N-1b: two Pass covers, the first partial, capped the recapture at the second cover's pay.
    ///      Now the first pays nothing and the second pays in full, so the refund is recaptured in full.
    function test_n1b_shortReserve_firstCoverPaysNothing_fullCoverRecapturesTheAdvance() public {
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lock(id, seller, FUNDED);
        _setMaxReserve(10_000_000);
        _fundReserve(5_000_000);
        _finalPass(id);
        _coverable(id);

        uint256 s0 = usdc.balanceOf(seller);
        _cover(id);
        assertEq(vault.reserve(), 5_000_000, "short reserve: nothing paid");
        _fundReserve(2_000_000);
        _cover(id);
        assertEq(uint8(registry.state(id)), uint8(IReceivableRegistry.State.Repaid));
        assertEq(usdc.balanceOf(seller), s0, "the seller keeps nothing");
        assertEq(vault.reserve(), 7_000_000 - (LENDERS_DUE - FUNDED), "the reserve bears only the real shortfall");
        assertEq(vault.debtOf(seller), 0);
    }

    /// @dev Review-2 N-2: a 1-unit reserve and a cover by anyone marked a late final-Pass job covered and blocked
    ///      the card settlement for good. Now that cover pays nothing and the capture settles.
    function test_n2_oneUnitReserve_coverPaysNothing_cardStillSettles() public {
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lock(id, seller, FUNDED);
        _fundFloat(50_000_000);
        vm.warp(uint256(dueDate) + 1 days + 1);
        _finalPass(id);

        address griefer = makeAddr("griefer");
        usdc.mint(griefer, 1);
        vm.startPrank(griefer);
        usdc.approve(address(vault), 1);
        vault.fundReserve(1);
        vault.cover(id);
        vm.stopPrank();
        assertFalse(vault.wasCovered(id));
        assertEq(vault.reserve(), 1);

        SettlementVault.Capture memory c = _capture(id);
        settlement.settle(c, _captureSigs(c));
        assertEq(router.lenderDue(id), 0, "the card repaid the lenders");
    }

    /// @dev Spec 6.7.2 (review-2 m-1): the lock amount is computed on chain, so a dust bond just before the
    ///      controller's lock no longer makes it revert.
    function test_lock_amountComputedOnChain_dustBondCannotGrief() public {
        _fund(id);
        _bond(payer, seller, 2_000_000);
        _attestHold(id, seller);
        _approveRecapture(seller, FUNDED);
        _bond(makeAddr("griefer"), seller, 1); // front-runs the controller
        vm.prank(controller);
        uint256 locked = vault.lock(id, seller, 2_000_000);
        assertEq(locked, 2_000_001, "min(free stake, advance), computed at lock time");
        (, uint256 amount) = vault.lockOf(id);
        assertEq(amount, 2_000_001);
    }

    function test_lock_revertsBelowMinAmountOrMinLock() public {
        _fund(id);
        _bond(payer, seller, 2_000_000);
        _attestHold(id, seller);
        _approveRecapture(seller, FUNDED);
        vm.prank(controller);
        vm.expectRevert(abi.encodeWithSelector(StakeVaultV2.LOCK_TOO_SMALL.selector, 2_000_000, 2_000_001));
        vault.lock(id, seller, 2_000_001);

        // a big stake still locks only the advance
        _bond(payer, seller, 10_000_000);
        vm.prank(controller);
        assertEq(vault.lock(id, seller, 0), FUNDED);
        assertEq(vault.freeStakeOf(seller), 12_000_000 - FUNDED);
    }

    function test_lock_freeStakeBelowMinLock_reverts() public {
        _fund(id);
        _bond(payer, seller, MIN_LOCK - 1);
        _attestHold(id, seller);
        _approveRecapture(seller, FUNDED);
        vm.prank(controller);
        vm.expectRevert(abi.encodeWithSelector(StakeVaultV2.LOCK_TOO_SMALL.selector, MIN_LOCK - 1, MIN_LOCK));
        vault.lock(id, seller, 0);
    }

    /// @dev Spec 6.7.3: a capture up to 120 s ahead of the block's clock is accepted.
    function test_settle_toleratesCaptureClockSkewOf120s() public {
        _fund(id);
        _verdict(id, PASS);
        _fundFloat(50_000_000);
        SettlementVault.Capture memory c = _capture(id);
        c.capturedAt = uint64(_now() + 121);
        bytes[] memory sigs = _captureSigs(c);
        vm.expectRevert(SettlementVault.STALE_CAPTURE.selector);
        settlement.settle(c, sigs);
        c.capturedAt = uint64(_now() + 120);
        settlement.settle(c, _captureSigs(c));
        assertTrue(settlement.settled(id));
    }
}
