// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { StakeVaultV2Base } from "./StakeVaultV2.t.sol";
import { HoldAttestor } from "../../src/card/HoldAttestor.sol";
import { SettlementVault } from "../../src/card/SettlementVault.sol";
import { StakeVaultV2 } from "../../src/card/StakeVaultV2.sol";
import { VerdictRegistry } from "../../src/card/VerdictRegistry.sol";
import { IReceivableRegistry } from "../../src/core/interfaces/IReceivableRegistry.sol";

/// @notice Regression tests for the C2 security review (spec 6.5). The four `test_review*` tests are the
///         reviewer's proofs of concept turned around: each failed on the code before fix round 1.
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

    /// @dev Review #1: a Pass job covered by the reserve could then be settled from the card, and the router's
    ///      remainder handed the reserve's payment to the seller. Now a covered id cannot be settled.
    function test_review1_coveredJobCannotBeSettled() public {
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lock(id, seller, FUNDED);
        _fundReserve(MAX_RESERVE); // less than the lenders' due: a partial cover
        _fundFloat(50_000_000);
        vm.warp(uint256(dueDate) + 1 days + 1);
        _finalPass(id);

        vm.prank(seller);
        vault.cover(id);
        assertTrue(vault.wasCovered(id));
        assertEq(vault.reserve(), 0);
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
    ///      only the controller locks, and at least min(free stake, advance).
    function test_review4_noSelfLock_andLockAtLeastMinOfFreeStakeAndAdvance() public {
        _fund(id);
        _bond(payer, seller, 7_000_000);
        _attestHold(id, seller);
        _approveRecapture(seller, FUNDED);
        vm.prank(seller);
        vm.expectRevert(StakeVaultV2.NOT_CONTROLLER.selector);
        vault.lock(id, seller, MIN_LOCK);

        vm.prank(controller);
        vm.expectRevert(abi.encodeWithSelector(StakeVaultV2.LOCK_TOO_SMALL.selector, FUNDED - 1, FUNDED));
        vault.lock(id, seller, FUNDED - 1);
        vm.prank(controller);
        vault.lock(id, seller, FUNDED);
        assertEq(vault.freeStakeOf(seller), 1_000_000);
    }

    function test_lockFloor_isTheFreeStakeWhenBelowTheAdvance() public {
        _fund(id);
        _bond(payer, seller, 2_000_000);
        _attestHold(id, seller);
        _approveRecapture(seller, FUNDED);
        vm.prank(controller);
        vm.expectRevert(abi.encodeWithSelector(StakeVaultV2.LOCK_TOO_SMALL.selector, 1_999_999, 2_000_000));
        vault.lock(id, seller, 1_999_999);
        vm.prank(controller);
        vault.lock(id, seller, 2_000_000);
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

        // the registration stays coverable: a later reserve top-up pays the lenders
        _fundReserve(MAX_RESERVE);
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
        _fundReserve(MAX_RESERVE);
        _cover(id);
        assertEq(vault.stakeOf(seller), 20_000_000, "a final Pass: shielded");
    }
}
