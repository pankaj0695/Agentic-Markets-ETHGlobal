// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { Test } from "forge-std/Test.sol";
import { console } from "forge-std/console.sol";
import { StakeVault } from "../../src/core/StakeVault.sol";
import { RepaymentRouter } from "../../src/core/RepaymentRouter.sol";
import { ReceivableRegistry } from "../../src/core/ReceivableRegistry.sol";
import { IReceivableRegistry } from "../../src/core/interfaces/IReceivableRegistry.sol";
import { ICreditFacility } from "../../src/core/interfaces/ICreditFacility.sol";
import { MockUSDC } from "../mocks/MockUSDC.sol";

/// @notice Drives a StakeVault on top of the real registry, facility and repayment router through random
///         sequences of bonds, reserve funding, withdrawal requests / cancels / withdrawals, job locks, releases,
///         covers (by the controller, and by a stranger once a receivable is Overdue or Defaulted), overdue and
///         default marks, buyer repayments (also after Repaid) and time.
/// @dev Two operators: the receivables' seller (whose stake covers pay from) and an operator that is never a
///      seller (it can only bond and withdraw: the vault refuses to lock it on the seller's receivables). The lock
///      ids are the four funded receivables. Inputs are guarded so most calls succeed; the probes that must fail
///      go through try/catch and are counted in `acceptedBadProbe` if the vault accepts them: a stranger's cover
///      before Overdue, a cover of an unregistered id, a stranger's release before Repaid, a lock of the
///      non-seller, and a lock, withdrawal request or withdrawal by an operator with debt.
///      `vm.warp` is re-applied from `currentTime` at the start of every action, as in `FacilityHandler`.
contract StakeVaultHandler is Test {
    uint256 public constant N_OPS = 2;
    uint256 public constant N_LOCK_IDS = 4;
    uint256 internal constant MAX_AMOUNT = 5_000_000;
    uint256 internal constant OVERDUE_AFTER = 7 days;
    uint256 internal constant DEFAULT_AFTER = 30 days;

    StakeVault public vault;
    MockUSDC public usdc;
    RepaymentRouter public router;
    ReceivableRegistry public registry;
    ICreditFacility public facility;
    address public controller;
    address public buyer;
    address public stranger;
    address public payer;
    address[N_OPS] public operators;
    bytes32[N_LOCK_IDS] public lockIds;
    address[2] public lenders;

    uint256 public currentTime;

    /// @dev Covers whose lender payout, leftover allowance, remaining due, debt, per-receivable reserve cap or
    ///      per-operator debt ceiling differed from the preview and the rules.
    uint256 public coverMismatch;
    uint256 public acceptedBadProbe;
    uint256 public covers;
    uint256 public partialCovers;
    uint256 public reserveCovers;
    uint256 public withdrawals;
    uint256 public publicCovers;
    uint256 public publicReleases;
    uint256 public trimmedLocks;
    uint256 public debtProbes;
    uint256 public debtRepaidByBond;

    constructor(
        StakeVault vault_,
        address controller_,
        address buyer_,
        address seller_,
        bytes32[N_LOCK_IDS] memory receivables_,
        address[2] memory lenders_
    ) {
        vault = vault_;
        usdc = MockUSDC(address(vault_.USDC()));
        router = vault_.ROUTER();
        registry = ReceivableRegistry(address(vault_.REGISTRY()));
        facility = vault_.FACILITY();
        controller = controller_;
        buyer = buyer_;
        stranger = makeAddr("inv.stranger");
        payer = makeAddr("inv.payer");
        operators[0] = seller_;
        operators[1] = makeAddr("inv.otherOperator");
        lockIds = receivables_;
        lenders = lenders_;
        currentTime = block.timestamp;
    }

    modifier useTime() {
        vm.warp(currentTime);
        _;
    }

    // ------------------------------------------------------------------ actions

    function bond(uint256 opSeed, uint256 amount) external useTime {
        amount = _bound(amount, 1, MAX_AMOUNT);
        address op = operators[opSeed % N_OPS];
        bool inDebt = vault.debtOf(op) != 0;
        usdc.mint(payer, amount);
        vm.startPrank(payer);
        usdc.approve(address(vault), amount);
        vault.bond(op, amount);
        vm.stopPrank();
        if (inDebt) ++debtRepaidByBond;
    }

    function fundReserve(uint256 amount) external useTime {
        amount = _bound(amount, 1, MAX_AMOUNT);
        usdc.mint(payer, amount);
        vm.startPrank(payer);
        usdc.approve(address(vault), amount);
        vault.fundReserve(amount);
        vm.stopPrank();
    }

    function requestWithdraw(uint256 opSeed, uint256 amount) external useTime {
        address op = operators[opSeed % N_OPS];
        if (vault.debtOf(op) != 0) {
            ++debtProbes;
            vm.prank(op);
            try vault.requestWithdraw(1) {
                ++acceptedBadProbe;
            } catch { }
            return;
        }
        uint256 free = vault.freeStakeOf(op);
        if (free == 0) return;
        amount = _bound(amount, 1, free);
        vm.prank(op);
        vault.requestWithdraw(amount);
    }

    function cancelWithdraw(uint256 opSeed) external useTime {
        address op = operators[opSeed % N_OPS];
        (, uint256 at) = vault.withdrawRequestOf(op);
        if (at == 0) return;
        vm.prank(op);
        vault.cancelWithdraw();
    }

    function withdraw(uint256 opSeed) external useTime {
        address op = operators[opSeed % N_OPS];
        if (vault.debtOf(op) != 0) {
            ++debtProbes;
            vm.prank(op);
            try vault.withdraw() {
                ++acceptedBadProbe;
            } catch { }
            return;
        }
        (uint256 amount, uint256 at) = vault.withdrawRequestOf(op);
        if (at == 0 || currentTime < at) return;
        uint256 free = vault.freeStakeOf(op);
        if ((amount < free ? amount : free) == 0) return;
        vm.prank(op);
        vault.withdraw();
        ++withdrawals;
    }

    function lock(uint256 idSeed, uint256 opSeed, uint256 amount) external useTime {
        bytes32 id = lockIds[idSeed % N_LOCK_IDS];
        address op = operators[opSeed % N_OPS];
        (address holder,) = vault.lockOf(id);
        if (holder != address(0) || registry.state(id) != IReceivableRegistry.State.Financed) return;

        uint256 minLock = vault.MIN_LOCK();
        bool mustFail = op != operators[0] || vault.debtOf(op) != 0;
        if (mustFail) {
            if (vault.debtOf(op) != 0) ++debtProbes;
            vm.prank(controller);
            try vault.lock(id, op, minLock) {
                ++acceptedBadProbe;
            } catch { }
            return;
        }
        uint256 free = vault.freeStakeOf(op);
        if (free < minLock || vault.lockCountOf(op) >= vault.MAX_LOCKS_PER_OPERATOR()) return;
        amount = _bound(amount, minLock, free);
        vm.prank(controller);
        vault.lock(id, op, amount);
    }

    function release(uint256 idSeed, bool byController) external useTime {
        bytes32 id = lockIds[idSeed % N_LOCK_IDS];
        (address holder,) = vault.lockOf(id);
        if (holder == address(0)) return;
        if (byController) {
            vm.prank(controller);
            vault.release(id);
        } else if (registry.state(id) == IReceivableRegistry.State.Repaid) {
            vm.prank(stranger);
            vault.release(id);
            ++publicReleases;
        } else {
            vm.prank(stranger);
            try vault.release(id) {
                ++acceptedBadProbe;
            } catch { }
        }
    }

    function cover(uint256 idSeed, bool byController) external useTime {
        bytes32 id = lockIds[idSeed % N_LOCK_IDS];
        address caller = byController ? controller : stranger;
        (address holder,) = vault.lockOf(id);
        IReceivableRegistry.State s = registry.state(id);
        bool publicOpen = s == IReceivableRegistry.State.Overdue || s == IReceivableRegistry.State.Defaulted;
        if (holder == address(0) || (!byController && !publicOpen)) {
            vm.prank(caller);
            try vault.cover(id) {
                ++acceptedBadProbe;
            } catch { }
            return;
        }
        (uint256 owed, uint256 fromStake, uint256 fromReserve, uint256 loss) = vault.previewCover(id);
        if (owed == 0 || fromStake + fromReserve == 0) return;

        uint256 lendersBefore = _lendersBalance();
        uint256 lockedBefore = vault.lockedOf(holder);
        (, uint256 held) = vault.lockOf(id);
        uint256 debtBefore = vault.debtOf(holder);
        vm.prank(caller);
        vault.cover(id);
        ++covers;
        if (!byController) ++publicCovers;
        if (loss != 0) ++partialCovers;
        if (fromReserve != 0) ++reserveCovers;
        if (vault.lockedOf(holder) < lockedBefore - held) ++trimmedLocks;
        if (_lendersBalance() - lendersBefore != fromStake + fromReserve) ++coverMismatch;
        if (usdc.allowance(address(vault), address(router)) != 0) ++coverMismatch;
        if (router.lenderDue(id) != loss) ++coverMismatch;
        if (vault.debtOf(holder) != debtBefore + fromReserve) ++coverMismatch;
        if (vault.reserveUsedOf(id) > vault.maxReservePerCover()) ++coverMismatch;
        if (vault.debtOf(holder) > vault.maxDebtPerOperator()) ++coverMismatch;
    }

    function markOverdue(uint256 idSeed) external useTime {
        bytes32 id = lockIds[idSeed % N_LOCK_IDS];
        if (registry.state(id) != IReceivableRegistry.State.Financed) return;
        if (facility.facilityInfo(id).status != 1) return;
        if (currentTime < uint256(facility.facilityInfo(id).dueDate) + OVERDUE_AFTER) return;
        facility.markOverdue(id);
    }

    function markDefaulted(uint256 idSeed) external useTime {
        bytes32 id = lockIds[idSeed % N_LOCK_IDS];
        IReceivableRegistry.State s = registry.state(id);
        if (s != IReceivableRegistry.State.Financed && s != IReceivableRegistry.State.Overdue) return;
        if (currentTime < uint256(facility.facilityInfo(id).dueDate) + DEFAULT_AFTER) return;
        facility.markDefaulted(id);
    }

    /// @dev Partial repayments while lenders are owed, and payments after Repaid (which go to the seller).
    function buyerRepay(uint256 idSeed, uint256 amount) external useTime {
        bytes32 id = lockIds[idSeed % N_LOCK_IDS];
        IReceivableRegistry.State s = registry.state(id);
        if (
            s != IReceivableRegistry.State.Financed && s != IReceivableRegistry.State.Overdue
                && s != IReceivableRegistry.State.Defaulted && s != IReceivableRegistry.State.Repaid
        ) return;
        amount = _bound(amount, 1, 3_000_000);
        usdc.mint(buyer, amount);
        vm.startPrank(buyer);
        usdc.approve(address(router), amount);
        router.repay(id, amount);
        vm.stopPrank();
    }

    function warp(uint256 dtSeed) external {
        // One warp in four is long (as in `FacilityHandler`), so receivables reach Overdue and Defaulted.
        currentTime += dtSeed % 4 == 0 ? _bound(dtSeed / 4, 1 days, 40 days) : _bound(dtSeed / 4, 1 hours, 3 days);
        vm.warp(currentTime);
    }

    /// @dev Per-run counters, printed by the invariant test with `INVARIANT_COVERAGE=true`.
    function reportCoverage() external view {
        console.log("covers", covers);
        console.log("partialCovers", partialCovers);
        console.log("reserveCovers", reserveCovers);
        console.log("publicCovers", publicCovers);
        console.log("trimmedLocks", trimmedLocks);
        console.log("publicReleases", publicReleases);
        console.log("withdrawals", withdrawals);
        console.log("debtProbes", debtProbes);
        console.log("debtRepaidByBond", debtRepaidByBond);
    }

    // ------------------------------------------------------------------ views for the invariants

    function operatorList() external view returns (address[N_OPS] memory) {
        return operators;
    }

    function lockIdList() external view returns (bytes32[N_LOCK_IDS] memory) {
        return lockIds;
    }

    function _lendersBalance() internal view returns (uint256) {
        return usdc.balanceOf(lenders[0]) + usdc.balanceOf(lenders[1]);
    }
}
