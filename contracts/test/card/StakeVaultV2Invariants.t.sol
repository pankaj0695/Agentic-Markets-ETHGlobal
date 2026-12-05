// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { StakeVaultV2Base } from "./StakeVaultV2.t.sol";
import { StakeVaultV2Handler } from "./StakeVaultV2Handler.sol";

/// @title StakeVaultV2 invariants
/// @notice The v1 invariant suite ported to V2, plus the V2 rules. `StakeVaultV2Base` with four funded receivables
///         of the same seller (due in 30, 45, 60 and 90 days), each with an open hold attested for it, the seller's
///         recapture allowance set, a reserve cap of 2 USDC per receivable and a debt ceiling of 2.5 USDC.
///         `StakeVaultV2Handler` drives every entry point (see its notice).
///
///  1. invariant_balanceEqualsStakesPlusReserve
///       usdc.balanceOf(vault) == sum(stakeOf) + reserve()   (recaptures and sweeps bring USDC in; a lost
///       chargeback sends frozen stake out with the stake)
///  2. invariant_locksAndFrozenFitStake
///       lockedOf + frozenOf <= stakeOf for every operator; lockedOf == sum of lock amounts; lockCountOf == locks
///       holding stake; only the seller is ever registered.
///  3. invariant_ownerControllerGuardianNeverPaid
///       none of them ever holds USDC, and no probe that must fail was accepted.
///  4. invariant_coversMatchWaterfallAndRecapture
///       every cover paid the lenders exactly the previewed `fromStake + fromReserve`, left the previewed loss,
///       no allowance behind, pulled back at most what it paid, and moved stake, reserve and debt exactly by the
///       recapture rules (under a final Pass the unrecaptured refund is debt, spec 6.5.2); a passed job's cover
///       took no stake and paid in full or nothing (6.7.1), and then the reserve's spend not backed by debt equals
///       the lenders' real shortfall (owed minus the refunded advance); a cover paying nothing only emptied the
///       lock; every paying cover marks the id `wasCovered`; the lock amount is `min(free stake, advance)`; the
///       reserve's net total per receivable stays within `maxReservePerCover`.
///  5. invariant_frozenMatchesOpenChargebacks
///       frozenOf(seller) == the frozen amounts of its open chargebacks.
///  6. invariant_floatGotExactlyTheSlashedStake
///       the settlement float holds exactly the frozen stake of lost chargebacks (nothing else funds it here).
/// @dev Depth 100: the paths that combine a chargeback, a reserve-paid full cover and a recapture need longer
///      sequences than the default 32 calls (a mutation that lets a cover take frozen stake is caught at 100).
/// forge-config: default.invariant.depth = 100
contract StakeVaultV2InvariantsTest is StakeVaultV2Base {
    uint256 internal constant INV_MAX_RESERVE = 2_000_000;
    uint256 internal constant INV_MAX_DEBT = 2_500_000;

    StakeVaultV2Handler internal handler;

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
            _attestHold(ids[i], seller);
        }
        _approveRecapture(seller, 100_000_000);

        handler = new StakeVaultV2Handler(
            vault,
            controller,
            buyer,
            seller,
            ids,
            [makerA, makerB],
            _first(attestorKeys, 2),
            _first(evaluatorKeys, 2),
            vaultOwner
        );

        bytes4[] memory selectors = new bytes4[](23);
        selectors[0] = StakeVaultV2Handler.bond.selector;
        selectors[1] = StakeVaultV2Handler.fundReserve.selector;
        selectors[2] = StakeVaultV2Handler.requestWithdraw.selector;
        selectors[3] = StakeVaultV2Handler.cancelWithdraw.selector;
        selectors[4] = StakeVaultV2Handler.withdraw.selector;
        selectors[5] = StakeVaultV2Handler.lock.selector;
        selectors[6] = StakeVaultV2Handler.release.selector;
        selectors[7] = StakeVaultV2Handler.cover.selector;
        selectors[8] = StakeVaultV2Handler.cover.selector; // covers twice as often
        selectors[9] = StakeVaultV2Handler.buyerRepay.selector;
        selectors[10] = StakeVaultV2Handler.warp.selector;
        selectors[11] = StakeVaultV2Handler.markOverdue.selector;
        selectors[12] = StakeVaultV2Handler.markDefaulted.selector;
        selectors[13] = StakeVaultV2Handler.approve.selector;
        selectors[14] = StakeVaultV2Handler.sweepDebt.selector;
        selectors[15] = StakeVaultV2Handler.voidHold.selector;
        selectors[16] = StakeVaultV2Handler.verdict.selector;
        selectors[17] = StakeVaultV2Handler.openChargeback.selector;
        selectors[18] = StakeVaultV2Handler.resolveChargeback.selector;
        selectors[19] = StakeVaultV2Handler.lock.selector; // locks twice as often
        selectors[20] = StakeVaultV2Handler.bond.selector;
        selectors[21] = StakeVaultV2Handler.setMaxReserve.selector;
        selectors[22] = StakeVaultV2Handler.passAndVoid.selector;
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

    function invariant_locksAndFrozenFitStake() public view {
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
            assertLe(vault.lockedOf(ops[i]) + vault.frozenOf(ops[i]), vault.stakeOf(ops[i]), "locked + frozen > stake");
            assertEq(vault.lockedOf(ops[i]), sum, "lockedOf != sum of lock amounts");
            assertEq(vault.lockCountOf(ops[i]), count, "lockCountOf != locks holding stake");
        }
    }

    function invariant_ownerControllerGuardianNeverPaid() public view {
        assertEq(usdc.balanceOf(vaultOwner), 0, "owner received USDC");
        assertEq(usdc.balanceOf(controller), 0, "controller received USDC");
        assertEq(usdc.balanceOf(guardian), 0, "guardian received USDC");
        assertEq(handler.acceptedBadProbe(), 0, "a call that must fail was accepted");
    }

    function invariant_coversMatchWaterfallAndRecapture() public view {
        assertEq(handler.coverMismatch(), 0, "a cover differed from the waterfall or the recapture rules");
        assertEq(usdc.allowance(address(vault), address(router)), 0, "allowance left to the router");
    }

    function invariant_frozenMatchesOpenChargebacks() public view {
        bytes32[4] memory lockIds = handler.lockIdList();
        uint256 sum;
        for (uint256 k; k < lockIds.length; ++k) {
            sum += handler.ghostOpenFrozen(lockIds[k]);
        }
        assertEq(vault.frozenOf(seller), sum, "frozenOf != open chargebacks' frozen stake");
        assertEq(vault.frozenOf(handler.operatorList()[1]), 0);
    }

    function invariant_floatGotExactlyTheSlashedStake() public view {
        assertEq(usdc.balanceOf(address(settlement)), handler.ghostSlashed(), "float != slashed stake");
        assertEq(usdc.allowance(address(vault), address(settlement)), 0, "allowance left to the float");
    }

    /// @dev Logs the handler's path counters, only with `INVARIANT_COVERAGE=true`.
    function afterInvariant() external view {
        if (vm.envOr("INVARIANT_COVERAGE", false)) handler.reportCoverage();
    }
}
