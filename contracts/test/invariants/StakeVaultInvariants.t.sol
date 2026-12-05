// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { StakeVaultBase } from "../StakeVault.t.sol";
import { StakeVaultHandler } from "./StakeVaultHandler.sol";

/// @title StakeVault invariants
/// @notice `StakeVaultBase` (real registry, facility and RepaymentRouter, a StakeVault on top) with four funded
///         receivables of the same seller, due in 30, 45, 60 and 90 days, a reserve cap of 2 USDC per
///         receivable and a debt ceiling of 2.5 USDC per operator: the cap binds on a first reserve-paid cover and
///         the ceiling on a second one. `StakeVaultHandler` bonds, funds the reserve, requests / cancels / takes
///         withdrawals, registers and releases jobs, covers (controller any time, stranger once Overdue or
///         Defaulted), marks overdue / default, repays as the buyer (also after Repaid) and warps.
///
///  1. invariant_balanceEqualsStakesPlusReserve
///       usdc.balanceOf(vault) == sum(stakeOf(operator)) + reserve()   (no tokens are sent to the vault directly;
///       debt is a claim, not a balance)
///
///  2. invariant_locksFitStake
///     For every operator: lockedOf(operator) <= stakeOf(operator), lockedOf(operator) equals the sum of the lock
///     amounts (over the four lock ids) registered to it, and lockCountOf(operator) equals the number of those
///     with a non-zero amount. A non-zero lock amount always has an operator; only the seller is ever registered.
///
///  3. invariant_ownerAndControllerNeverPaid
///     Neither the owner nor the controller ever holds USDC (neither is an operator or a lender here), and no
///     probe that must fail was accepted (see the handler).
///
///  4. invariant_coversMatchWaterfall
///     Every cover paid the lenders exactly `fromStake + fromReserve` from `previewCover`, left `lenderLoss`
///     owed and no allowance behind, added `fromReserve` to the seller's debt, kept the reserve's total for the
///     receivable within `maxReservePerCover`, and kept the seller's debt within `maxDebtPerOperator`. Every
///     operator's debt is within the ceiling at all times, so the reserve pays at most the ceiling for an
///     operator until a bond repays it.
///
///  5. invariant_debtorHasNoWithdrawalOrNewLock
///     An operator with debt has no stake (a bond repays the debt first), no pending withdrawal request, and no
///     lock holding stake. These state checks are what carries the property. The handler's probes (a debtor's
///     lock, withdrawal request and withdrawal) are refused, but they would be refused by the free-stake and
///     request checks even without the vault's `HAS_DEBT` checks, so they do not show those checks work; the
///     unit tests pin the `HAS_DEBT` selector.
contract StakeVaultInvariantsTest is StakeVaultBase {
    uint256 internal constant INV_MAX_RESERVE = 2_000_000;
    uint256 internal constant INV_MAX_DEBT = 2_500_000;

    StakeVaultHandler internal handler;

    function setUp() public override {
        super.setUp();
        _setMaxReserve(INV_MAX_RESERVE);
        _setMaxDebt(INV_MAX_DEBT);
        bytes32[4] memory ids;
        ids[0] = id;
        ids[1] = _registerReceivable(keccak256("PO-2001"), uint64(_now() + 45 days));
        ids[2] = _registerReceivable(keccak256("PO-2002"), uint64(_now() + 60 days));
        ids[3] = _registerReceivable(keccak256("PO-2003"), uint64(_now() + 90 days));
        for (uint256 i; i < ids.length; ++i) {
            _fund(ids[i]);
        }

        handler = new StakeVaultHandler(vault, controller, buyer, seller, ids, [makerA, makerB]);

        bytes4[] memory selectors = new bytes4[](13);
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
        selectors[11] = StakeVaultHandler.markOverdue.selector;
        selectors[12] = StakeVaultHandler.markDefaulted.selector;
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
        bytes32[4] memory lockIds = handler.lockIdList();
        for (uint256 i; i < ops.length; ++i) {
            uint256 sum;
            uint256 count;
            for (uint256 k; k < lockIds.length; ++k) {
                (address holder, uint256 amount) = vault.lockOf(lockIds[k]);
                if (amount != 0) assertTrue(holder != address(0), "lock amount without an operator");
                if (holder != address(0)) assertEq(holder, ops[0], "a non-seller was registered");
                if (holder == ops[i]) {
                    sum += amount;
                    if (amount != 0) ++count;
                }
            }
            assertLe(vault.lockedOf(ops[i]), vault.stakeOf(ops[i]), "locked above stake");
            assertEq(vault.lockedOf(ops[i]), sum, "lockedOf != sum of lock amounts");
            assertEq(vault.lockCountOf(ops[i]), count, "lockCountOf != locks holding stake");
        }
    }

    function invariant_ownerAndControllerNeverPaid() public view {
        assertEq(usdc.balanceOf(vaultOwner), 0, "owner received USDC");
        assertEq(usdc.balanceOf(controller), 0, "controller received USDC");
        assertEq(handler.acceptedBadProbe(), 0, "a call that must fail was accepted");
    }

    function invariant_coversMatchWaterfall() public view {
        assertEq(handler.coverMismatch(), 0, "cover differed from the capped waterfall or its debt");
        assertEq(usdc.allowance(address(vault), address(router)), 0, "allowance left to the router");
        address[2] memory ops = handler.operatorList();
        for (uint256 i; i < ops.length; ++i) {
            assertLe(vault.debtOf(ops[i]), vault.maxDebtPerOperator(), "debt above the per-operator ceiling");
        }
    }

    function invariant_debtorHasNoWithdrawalOrNewLock() public view {
        address[2] memory ops = handler.operatorList();
        for (uint256 i; i < ops.length; ++i) {
            if (vault.debtOf(ops[i]) == 0) continue;
            (uint256 amount, uint256 at) = vault.withdrawRequestOf(ops[i]);
            assertEq(amount, 0, "debtor has a withdrawal request");
            assertEq(at, 0, "debtor has a withdrawal clock");
            assertEq(vault.stakeOf(ops[i]), 0, "debtor holds stake");
            assertEq(vault.lockedOf(ops[i]), 0, "debtor holds a lock");
        }
    }

    /// @dev Logs the handler's path counters (the last run's with `-vv`), only with `INVARIANT_COVERAGE=true`.
    function afterInvariant() external view {
        if (vm.envOr("INVARIANT_COVERAGE", false)) handler.reportCoverage();
    }
}
