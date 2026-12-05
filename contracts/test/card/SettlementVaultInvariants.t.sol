// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { SettlementVaultBase } from "./SettlementVault.t.sol";
import { SettlementVaultHandler } from "./SettlementVaultHandler.sol";

/// @title SettlementVault invariants
/// @notice `SettlementVaultBase` (real registry, facility, RepaymentRouter and VerdictRegistry, a v1 StakeVault (answering `wasCovered`) as
///         the loss reserve) with four funded 10 USDC receivables of the same seller, due in 30, 45, 60 and 90
///         days, driven by `SettlementVaultHandler`: float top-ups and owner withdrawals, Pass / Fail verdicts,
///         settlements with random tips (and replay / wrong-vault probes), buyer repayments, fee changes, overdue
///         marks, the one-shot reserve wiring and time.
///
///  1. invariant_usdcLeavesOnlyThroughAllowedPaths
///       Every settlement sent out exactly `repayAmount + operatorTip + lenderTip + reserveIn` and all of it
///       (with the facility's undrawn advance) reached the lenders, the seller or the reserve; every withdrawal
///       paid its recipient exactly; no other action lowered the balance. So
///       usdc.balanceOf(vault) == sum(fundFloat) - sum(settlement outflows) - sum(withdrawals).
///  2. invariant_outstandingAccounting
///       outstanding() == the ghost (+ price + tip per settlement, - min(outstanding, top-up) per top-up), and
///       never above maxOutstanding().
///  3. invariant_revenueAccounting
///       revenue() == sum of (feeKept - fee share sent to the reserve), plus reserveIn while unwired.
///  4. invariant_noAllowanceOrDustLeft
///       no allowance from the vault to the router or the reserve, and the router holds no USDC.
///  5. invariant_eachReceivableSettlesOnce
///       a receivable settles at most once, and every probe that must fail (a replay, a wrong vault, a Fail or
///       disputed verdict, a repaid or covered receivable) was refused.
contract SettlementVaultInvariantsTest is SettlementVaultBase {
    SettlementVaultHandler internal handler;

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
        vm.prank(platform);
        vault.setMaxOutstanding(35_000_000);

        handler = new SettlementVaultHandler(
            vault,
            platform,
            seller,
            buyer,
            address(stake),
            _first(attestorKeys, 2),
            _first(evaluatorKeys, 2),
            ids,
            [makerA, makerB]
        );

        bytes4[] memory selectors = new bytes4[](12);
        selectors[0] = SettlementVaultHandler.fundFloat.selector;
        selectors[1] = SettlementVaultHandler.withdrawFloat.selector;
        selectors[2] = SettlementVaultHandler.verdict.selector;
        selectors[3] = SettlementVaultHandler.settle.selector;
        selectors[4] = SettlementVaultHandler.settle.selector; // settles twice as often
        selectors[5] = SettlementVaultHandler.buyerRepay.selector;
        selectors[6] = SettlementVaultHandler.setFeeBps.selector;
        selectors[7] = SettlementVaultHandler.markOverdue.selector;
        selectors[8] = SettlementVaultHandler.wire.selector;
        selectors[9] = SettlementVaultHandler.warp.selector;
        selectors[10] = SettlementVaultHandler.verdict.selector;
        selectors[11] = SettlementVaultHandler.markCovered.selector;
        targetContract(address(handler));
        targetSelector(FuzzSelector({ addr: address(handler), selectors: selectors }));
    }

    function invariant_usdcLeavesOnlyThroughAllowedPaths() public view {
        assertEq(handler.flowMismatch(), 0, "USDC left the vault another way or in another amount");
        assertEq(
            usdc.balanceOf(address(vault)),
            handler.ghostIn() - handler.ghostOut(),
            "balance != top-ups - settlement outflows - withdrawals"
        );
    }

    function invariant_outstandingAccounting() public view {
        assertEq(vault.outstanding(), handler.ghostOutstanding(), "outstanding drifted from its formula");
        assertLe(vault.outstanding(), vault.maxOutstanding(), "outstanding above its cap");
    }

    function invariant_revenueAccounting() public view {
        assertEq(vault.revenue(), handler.ghostRevenue(), "revenue drifted from its formula");
    }

    function invariant_noAllowanceOrDustLeft() public view {
        assertEq(usdc.allowance(address(vault), address(router)), 0, "allowance left to the router");
        assertEq(usdc.allowance(address(vault), address(stake)), 0, "allowance left to the reserve");
        assertEq(usdc.balanceOf(address(router)), 0, "router kept USDC");
    }

    function invariant_eachReceivableSettlesOnce() public view {
        bytes32[4] memory ids = handler.idList();
        for (uint256 i; i < ids.length; ++i) {
            assertLe(handler.settleCount(ids[i]), 1, "settled twice");
            assertEq(vault.settled(ids[i]), handler.settleCount(ids[i]) == 1, "settled flag");
        }
        assertEq(handler.acceptedBadProbe(), 0, "a capture that must fail was accepted");
    }

    /// @dev Logs the handler's path counters, only with `INVARIANT_COVERAGE=true`.
    function afterInvariant() external view {
        if (vm.envOr("INVARIANT_COVERAGE", false)) handler.reportCoverage();
    }
}
