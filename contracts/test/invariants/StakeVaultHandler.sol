// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { Test } from "forge-std/Test.sol";
import { console } from "forge-std/console.sol";
import { StakeVault } from "../../src/core/StakeVault.sol";
import { RepaymentRouter } from "../../src/core/RepaymentRouter.sol";
import { ReceivableRegistry } from "../../src/core/ReceivableRegistry.sol";
import { IReceivableRegistry } from "../../src/core/interfaces/IReceivableRegistry.sol";
import { MockUSDC } from "../mocks/MockUSDC.sol";

/// @notice Drives a StakeVault on top of the real registry, facility and repayment router through random
///         sequences of bonds, reserve funding, withdrawal requests / cancels / withdrawals, locks, releases,
///         covers (by the controller, and by a stranger after the due date), partial buyer repayments and time.
/// @dev Two operators: the receivables' seller (whose stake covers pay from) and an operator that is never a
///      seller (its locks can sit on a receivable id and are cleared by a cover). The lock ids are the four
///      funded receivables plus two job ids no facility knows. Inputs are guarded so most calls succeed; the
///      probes that must fail (a stranger's cover before the due date, a stranger's release before Repaid) go
///      through try/catch and are counted in `acceptedBadProbe` if the vault accepts them.
///      `vm.warp` is re-applied from `currentTime` at the start of every action, as in `FacilityHandler`.
contract StakeVaultHandler is Test {
    uint256 public constant N_OPS = 2;
    uint256 public constant N_RECEIVABLES = 4;
    uint256 public constant N_LOCK_IDS = 6;
    uint256 internal constant MAX_AMOUNT = 5_000_000;

    StakeVault public vault;
    MockUSDC public usdc;
    RepaymentRouter public router;
    ReceivableRegistry public registry;
    address public controller;
    address public buyer;
    address public stranger;
    address public payer;
    address[N_OPS] public operators;
    bytes32[N_LOCK_IDS] public lockIds;
    address[2] public lenders;

    uint256 public currentTime;

    /// @dev Covers whose lender payout differed from the preview, or that left an allowance behind.
    uint256 public coverMismatch;
    uint256 public acceptedBadProbe;
    uint256 public covers;
    uint256 public partialCovers;
    uint256 public withdrawals;
    uint256 public publicCovers;
    uint256 public publicReleases;
    uint256 public trimmedLocks;

    constructor(
        StakeVault vault_,
        address controller_,
        address buyer_,
        address seller_,
        bytes32[N_RECEIVABLES] memory receivables_,
        address[2] memory lenders_
    ) {
        vault = vault_;
        usdc = MockUSDC(address(vault_.USDC()));
        router = vault_.ROUTER();
        registry = ReceivableRegistry(address(vault_.REGISTRY()));
        controller = controller_;
        buyer = buyer_;
        stranger = makeAddr("inv.stranger");
        payer = makeAddr("inv.payer");
        operators[0] = seller_;
        operators[1] = makeAddr("inv.otherOperator");
        for (uint256 i; i < N_RECEIVABLES; ++i) {
            lockIds[i] = receivables_[i];
        }
        lockIds[4] = keccak256("inv.job-4");
        lockIds[5] = keccak256("inv.job-5");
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
        usdc.mint(payer, amount);
        vm.startPrank(payer);
        usdc.approve(address(vault), amount);
        vault.bond(op, amount);
        vm.stopPrank();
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
        (uint256 amount, uint256 at) = vault.withdrawRequestOf(op);
        if (at == 0 || currentTime < at) return;
        if ((amount < vault.freeStakeOf(op) ? amount : vault.freeStakeOf(op)) == 0) return;
        vm.prank(op);
        vault.withdraw();
        ++withdrawals;
    }

    function lock(uint256 idSeed, uint256 opSeed, uint256 amount) external useTime {
        bytes32 id = lockIds[idSeed % N_LOCK_IDS];
        address op = operators[opSeed % N_OPS];
        (address holder,) = vault.lockOf(id);
        uint256 free = vault.freeStakeOf(op);
        if (holder != address(0) || free == 0) return;
        amount = _bound(amount, 1, free);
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
        bytes32 id = lockIds[idSeed % N_RECEIVABLES];
        (uint256 owed, uint256 fromStake, uint256 fromReserve, uint256 loss) = vault.previewCover(id);
        if (owed == 0 || fromStake + fromReserve == 0) return;
        address caller = byController ? controller : stranger;
        bool early = currentTime <= vault.FACILITY().facilityInfo(id).dueDate;

        if (!byController && early) {
            vm.prank(caller);
            try vault.cover(id) {
                ++acceptedBadProbe;
            } catch { }
            return;
        }
        uint256 lendersBefore = _lendersBalance();
        uint256 lockedBefore = vault.lockedOf(operators[0]);
        (address holder, uint256 held) = vault.lockOf(id);
        vm.prank(caller);
        vault.cover(id);
        ++covers;
        if (!byController) ++publicCovers;
        if (loss != 0) ++partialCovers;
        if (vault.lockedOf(operators[0]) < lockedBefore - (holder == operators[0] ? held : 0)) ++trimmedLocks;
        if (_lendersBalance() - lendersBefore != fromStake + fromReserve) ++coverMismatch;
        if (usdc.allowance(address(vault), address(router)) != 0) ++coverMismatch;
        if (router.lenderDue(id) != loss) ++coverMismatch;
    }

    function buyerRepay(uint256 idSeed, uint256 amount) external useTime {
        bytes32 id = lockIds[idSeed % N_RECEIVABLES];
        IReceivableRegistry.State s = registry.state(id);
        if (s != IReceivableRegistry.State.Financed && s != IReceivableRegistry.State.Overdue) return;
        amount = _bound(amount, 1, 3_000_000);
        usdc.mint(buyer, amount);
        vm.startPrank(buyer);
        usdc.approve(address(router), amount);
        router.repay(id, amount);
        vm.stopPrank();
    }

    function warp(uint256 dtSeed) external {
        currentTime += _bound(dtSeed, 1 hours, 10 days);
        vm.warp(currentTime);
    }

    /// @dev Per-run counters, printed by the invariant test with `INVARIANT_COVERAGE=true`.
    function reportCoverage() external view {
        console.log("covers", covers);
        console.log("partialCovers", partialCovers);
        console.log("publicCovers", publicCovers);
        console.log("trimmedLocks", trimmedLocks);
        console.log("publicReleases", publicReleases);
        console.log("withdrawals", withdrawals);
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
