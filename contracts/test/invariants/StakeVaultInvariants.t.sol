// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { StakeVaultBase } from "../StakeVault.t.sol";
import { StakeVaultHandler } from "./StakeVaultHandler.sol";

/// @title StakeVault invariants
/// @notice `StakeVaultBase` (real registry, facility and RepaymentRouter, a StakeVault on top) with four funded
///         receivables of the same seller, due in 30, 45, 60 and 90 days. `StakeVaultHandler` bonds, funds the
///         reserve, requests / cancels / takes withdrawals, locks and releases (six lock ids, two operators),
///         covers (controller any time, stranger after the due date), repays partially as the buyer and warps.
///
///  1. invariant_balanceEqualsStakesPlusReserve
///       usdc.balanceOf(vault) == sum(stakeOf(operator)) + reserve()   (no tokens are sent to the vault directly)
///
///  2. invariant_locksFitStake
///     For every operator: lockedOf(operator) <= stakeOf(operator), and lockedOf(operator) equals the sum of the
///     open locks (over all six lock ids) held by that operator. An open lock has a non-zero amount.
///
///  3. invariant_ownerAndControllerNeverPaid
///     Neither the owner nor the controller ever holds USDC (neither is an operator or a lender here), and no
///     stranger's cover before the due date or release before Repaid was accepted.
///
///  4. invariant_coversMatchWaterfall
///     Every cover paid the lenders exactly `fromStake + fromReserve` from `previewCover`, left `lenderLoss`
///     owed and no allowance behind.
contract StakeVaultInvariantsTest is StakeVaultBase {
    StakeVaultHandler internal handler;

    function setUp() public override {
        super.setUp();
        bytes32[4] memory ids;
        ids[0] = id;
        ids[1] = _registerReceivable(keccak256("PO-2001"), uint64(_now() + 45 days));
        ids[2] = _registerReceivable(keccak256("PO-2002"), uint64(_now() + 60 days));
        ids[3] = _registerReceivable(keccak256("PO-2003"), uint64(_now() + 90 days));
        for (uint256 i; i < ids.length; ++i) {
            _fund(ids[i]);
        }

        handler = new StakeVaultHandler(vault, controller, buyer, seller, ids, [makerA, makerB]);

        bytes4[] memory selectors = new bytes4[](11);
        selectors[0] = StakeVaultHandler.bond.selector;
        selectors[1] = StakeVaultHandler.fundReserve.selector;
        selectors[2] = StakeVaultHandler.requestWithdraw.selector;
        selectors[3] = StakeVaultHandler.cancelWithdraw.selector;
        selectors[4] = StakeVaultHandler.withdraw.selector;
        selectors[5] = StakeVaultHandler.lock.selector;
        selectors[6] = StakeVaultHandler.release.selector;
        selectors[7] = StakeVaultHandler.cover.selector;
        selectors[8] = StakeVaultHandler.buyerRepay.selector;
        selectors[9] = StakeVaultHandler.warp.selector;
        selectors[10] = StakeVaultHandler.cover.selector; // covers twice as often
        targetContract(address(handler));
        targetSelector(FuzzSelector({ addr: address(handler), selectors: selectors }));
    }

    function invariant_balanceEqualsStakesPlusReserve() public view {
        address[2] memory ops = handler.operatorList();
        uint256 stakes;
        for (uint256 i; i < ops.length; ++i) {
            stakes += vault.stakeOf(ops[i]);
        }
        assertEq(usdc.balanceOf(address(vault)), stakes + vault.reserve(), "vault balance != stakes + reserve");
    }

    function invariant_locksFitStake() public view {
        address[2] memory ops = handler.operatorList();
        bytes32[6] memory lockIds = handler.lockIdList();
        for (uint256 i; i < ops.length; ++i) {
            uint256 sum;
            for (uint256 k; k < lockIds.length; ++k) {
                (address holder, uint256 amount) = vault.lockOf(lockIds[k]);
                assertEq(holder == address(0), amount == 0, "open lock <=> non-zero amount");
                if (holder == ops[i]) sum += amount;
            }
            assertLe(vault.lockedOf(ops[i]), vault.stakeOf(ops[i]), "locked above stake");
            assertEq(vault.lockedOf(ops[i]), sum, "lockedOf != sum of open locks");
        }
    }

    function invariant_ownerAndControllerNeverPaid() public view {
        assertEq(usdc.balanceOf(vaultOwner), 0, "owner received USDC");
        assertEq(usdc.balanceOf(controller), 0, "controller received USDC");
        assertEq(handler.acceptedBadProbe(), 0, "early stranger cover or release accepted");
    }

    function invariant_coversMatchWaterfall() public view {
        assertEq(handler.coverMismatch(), 0, "cover paid lenders something other than the waterfall");
        assertEq(usdc.allowance(address(vault), address(router)), 0, "allowance left to the router");
    }

    /// @dev Logs the handler's path counters (the last run's with `-vv`), only with `INVARIANT_COVERAGE=true`.
    function afterInvariant() external view {
        if (vm.envOr("INVARIANT_COVERAGE", false)) handler.reportCoverage();
    }
}
