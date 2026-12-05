// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { console } from "forge-std/console.sol";
import { CardSigners } from "./CardSigners.sol";
import { HoldAttestor } from "../../src/card/HoldAttestor.sol";
import { StakeVaultV2 } from "../../src/card/StakeVaultV2.sol";
import { VerdictRegistry } from "../../src/card/VerdictRegistry.sol";
import { RepaymentRouter } from "../../src/core/RepaymentRouter.sol";
import { IReceivableRegistry } from "../../src/core/interfaces/IReceivableRegistry.sol";
import { ICreditFacility } from "../../src/core/interfaces/ICreditFacility.sol";
import { MockUSDC } from "../mocks/MockUSDC.sol";

/// @notice The v1 `StakeVaultHandler` ported to StakeVaultV2, plus its new paths: drives the vault on top of the
///         real registry, facility, repayment router and card stack through bonds, reserve funding, withdrawal
///         requests / cancels / withdrawals, job locks (by the controller; the seller's own attempt is a probe),
///         owner changes of the reserve cap, releases, public
///         covers (with recapture), sweeps, recapture allowance changes, verdicts, hold voids, chargebacks
///         (opened, won, lost), overdue / default marks, buyer repayments and time.
/// @dev Two operators: the receivables' seller and an operator that is never a seller (it can only bond and
///      withdraw). The lock ids are the four funded receivables, each with an open hold attested for the seller.
///      Probes that must fail go through try/catch and are counted in `acceptedBadProbe` if the vault accepts
///      them: a cover of an unregistered or not yet coverable job (including a void-only cover while the verdict
///      is Pending or Disputed), a release before Repaid, a lock by the seller itself, of the non-seller, without
///      the recapture allowance or asking for more than `min(free stake, advance)`, a lock / withdrawal request /
///      withdrawal by an operator with debt, a cover paying nothing that is not shielded, and a second chargeback
///      on one id. Every cover is checked against `previewCover` and the
///      recapture rules (`coverMismatch`).
contract StakeVaultV2Handler is CardSigners {
    uint256 public constant N_OPS = 2;
    uint256 public constant N_LOCK_IDS = 4;
    uint256 internal constant MAX_AMOUNT = 5_000_000;
    uint256 internal constant OVERDUE_AFTER = 7 days;
    uint256 internal constant DEFAULT_AFTER = 30 days;

    StakeVaultV2 public vault;
    MockUSDC public usdc;
    RepaymentRouter public router;
    IReceivableRegistry public registry;
    ICreditFacility public facility;
    HoldAttestor public holds;
    VerdictRegistry public verdicts;
    address public controller;
    address public owner;
    address public buyer;
    address public stranger;
    address public payer;
    address[N_OPS] public operators;
    bytes32[N_LOCK_IDS] public lockIds;
    address[2] public lenders;
    Key[] internal attestors;
    Key[] internal evaluators;

    uint256 public currentTime;

    uint256 public coverMismatch;
    uint256 public acceptedBadProbe;
    uint256 public ghostSlashed;
    mapping(bytes32 => uint256) public ghostOpenFrozen;

    uint256 public covers;
    uint256 public partialCovers;
    uint256 public reserveCovers;
    uint256 public recaptures;
    uint256 public passedCovers;
    uint256 public chargebacksLost;
    uint256 public chargebacksWon;
    uint256 public sweeps;
    uint256 public withdrawals;
    uint256 public debtProbes;
    uint256 public probes;
    uint256 public emptyPassCovers;

    struct Snap {
        uint256 lenders;
        uint256 vault;
        uint256 stake;
        uint256 reserve;
        uint256 debt;
        uint256 frozen;
        uint256 wallet;
    }

    constructor(
        StakeVaultV2 vault_,
        address controller_,
        address buyer_,
        address seller_,
        bytes32[N_LOCK_IDS] memory receivables_,
        address[2] memory lenders_,
        Key[] memory attestors_,
        Key[] memory evaluators_,
        address owner_
    ) {
        owner = owner_;
        vault = vault_;
        usdc = MockUSDC(address(vault_.USDC()));
        router = vault_.ROUTER();
        registry = vault_.REGISTRY();
        facility = vault_.FACILITY();
        holds = vault_.HOLDS();
        verdicts = vault_.VERDICTS();
        controller = controller_;
        buyer = buyer_;
        stranger = makeAddr("inv.stranger");
        payer = makeAddr("inv.payer");
        operators[0] = seller_;
        operators[1] = makeAddr("inv.otherOperator");
        lockIds = receivables_;
        lenders = lenders_;
        for (uint256 i; i < attestors_.length; ++i) {
            attestors.push(attestors_[i]);
        }
        for (uint256 i; i < evaluators_.length; ++i) {
            evaluators.push(evaluators_[i]);
        }
        currentTime = block.timestamp;
    }

    modifier useTime() {
        vm.warp(currentTime);
        _;
    }

    // ------------------------------------------------------------------ stake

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

    /// @dev The seller sets its recapture allowance: revoked, below the advance, or ample.
    function approve(uint256 seed) external useTime {
        uint256 amount = seed % 3 == 0 ? 0 : seed % 3 == 1 ? _bound(seed, 0, 6_000_000) : 100_000_000;
        vm.prank(operators[0]);
        usdc.approve(address(vault), amount);
    }

    /// @dev The seller earns `earned` in its wallet (it must hold USDC for a sweep), then anyone sweeps its debt.
    function sweepDebt(uint256 earned) external useTime {
        address op = operators[0];
        usdc.mint(op, _bound(earned, 0, MAX_AMOUNT));
        if (vault.debtOf(op) == 0 || usdc.allowance(op, address(vault)) == 0 || usdc.balanceOf(op) == 0) return;
        uint256 reserveBefore = vault.reserve();
        uint256 debtBefore = vault.debtOf(op);
        vm.prank(stranger);
        vault.sweepDebt(op);
        if (vault.reserve() - reserveBefore != debtBefore - vault.debtOf(op)) ++coverMismatch;
        ++sweeps;
    }

    // ------------------------------------------------------------------ locks

    function lock(uint256 idSeed, uint256 opSeed, uint256 amount, bool bySeller) external useTime {
        bytes32 id = lockIds[idSeed % N_LOCK_IDS];
        address op = operators[opSeed % N_OPS];
        (address holder,) = vault.lockOf(id);
        if (holder != address(0) || registry.state(id) != IReceivableRegistry.State.Financed) return;
        if (!holds.isOpen(id)) return;

        uint256 minLock = vault.MIN_LOCK();
        address caller = bySeller ? op : controller;
        uint256 funded = facility.facilityInfo(id).funded;
        bool lowAllowance = usdc.allowance(op, address(vault)) < funded;
        if (bySeller || op != operators[0] || vault.debtOf(op) != 0 || lowAllowance) {
            if (vault.debtOf(op) != 0) ++debtProbes;
            vm.prank(caller);
            try vault.lock(id, op, 0) {
                ++acceptedBadProbe;
            } catch { }
            return;
        }
        uint256 free = vault.freeStakeOf(op);
        if (free < minLock || vault.lockCountOf(op) >= vault.MAX_LOCKS_PER_OPERATOR()) return;
        uint256 expected = free < funded ? free : funded;
        // The vault computes the amount; asking for more than it can lock must fail.
        vm.prank(controller);
        try vault.lock(id, op, expected + 1) {
            ++acceptedBadProbe;
        } catch { }
        vm.prank(controller);
        uint256 locked = vault.lock(id, op, _bound(amount, 0, expected));
        if (locked != expected) ++coverMismatch;
    }

    /// @dev The owner moves the per-receivable reserve cap between binding (2 USDC) and ample (10 USDC), so both
    ///      the capped waterfall and full shielded covers happen.
    function setMaxReserve(uint256 seed) external useTime {
        vm.prank(owner);
        vault.setMaxReservePerCover(seed % 2 == 0 ? 2_000_000 : 10_000_000);
    }

    function release(uint256 idSeed) external useTime {
        bytes32 id = lockIds[idSeed % N_LOCK_IDS];
        (address holder,) = vault.lockOf(id);
        if (holder == address(0)) return;
        bool repaid = registry.state(id) == IReceivableRegistry.State.Repaid;
        vm.prank(stranger);
        if (repaid) {
            vault.release(id);
        } else {
            try vault.release(id) {
                ++acceptedBadProbe;
            } catch { }
        }
    }

    // ------------------------------------------------------------------ cover

    /// @dev Every other cover is first funded so that it makes the lenders whole with up to 1 USDC from the
    ///      reserve: that is the path where the undrawn advance comes back and the recapture splits between the
    ///      reserve and the stake (rare otherwise under the binding reserve caps).
    function cover(uint256 idSeed, uint256 mode) external useTime {
        bytes32 id = lockIds[idSeed % N_LOCK_IDS];
        (address holder,) = vault.lockOf(id);
        if (holder == address(0) || !_coverable(id)) {
            ++probes;
            vm.prank(stranger);
            try vault.cover(id) {
                ++acceptedBadProbe;
            } catch { }
            return;
        }
        bool passed = verdicts.finalOutcome(id) == 1;
        if (mode % 2 == 0) _fundToCover(id, holder, passed);
        (uint256 owed, uint256 fromStake, uint256 fromReserve, uint256 loss) = vault.previewCover(id);
        if (owed == 0) return;
        if (fromStake + fromReserve == 0) {
            _coverPayingNothing(id, holder, passed);
            return;
        }

        Snap memory b = _snap(holder);
        uint256 usedBefore = vault.reserveUsedOf(id);
        uint256 capBefore = vault.maxReservePerCover();
        vm.prank(stranger);
        vault.cover(id);
        Snap memory a = _snap(holder);

        uint256 pay = fromStake + fromReserve;
        uint256 take = a.vault + pay - b.vault;
        uint256 toReserve = take < fromReserve ? take : fromReserve;
        uint256 refund = a.wallet + take - b.wallet;
        uint256 unrecaptured = (refund < pay ? refund : pay) - take;
        ++covers;
        if (loss != 0) ++partialCovers;
        if (fromReserve != 0) ++reserveCovers;
        if (take != 0) ++recaptures;
        if (passed) ++passedCovers;
        if (a.lenders - b.lenders != pay) ++coverMismatch;
        if (take > pay) ++coverMismatch;
        if (usdc.allowance(address(vault), address(router)) != 0) ++coverMismatch;
        if (router.lenderDue(id) != loss) ++coverMismatch;
        if (a.stake != b.stake - fromStake + (take - toReserve)) ++coverMismatch;
        if (a.reserve != b.reserve - fromReserve + toReserve) ++coverMismatch;
        if (a.debt != (passed ? b.debt + unrecaptured : b.debt + fromReserve - toReserve)) ++coverMismatch;
        if (!vault.wasCovered(id)) ++coverMismatch;
        if (passed && fromStake != 0) ++coverMismatch;
        // Spec 6.7.1: a shielded cover pays in full, so the refund lands inside it. The reserve's spend not backed
        // by debt is then exactly the lenders' real shortfall: what they were owed beyond the refunded advance.
        if (passed && loss != 0) ++coverMismatch;
        if (passed && fromReserve - toReserve - unrecaptured != owed - (refund < owed ? refund : owed)) {
            ++coverMismatch;
        }
        if (fromStake > b.stake - b.frozen || a.frozen != b.frozen) ++coverMismatch;
        // The cap may have been lowered after an earlier cover drew on it: only this cover's draw is bounded.
        if (fromReserve > (capBefore > usedBefore ? capBefore - usedBefore : 0)) ++coverMismatch;
    }

    /// @dev A cover the preview says pays nothing: under the shield it only empties the lock (spec 6.5.6, 6.7.1)
    ///      and leaves the id unmarked; otherwise (or with an empty lock) it must revert.
    function _coverPayingNothing(bytes32 id, address holder, bool passed) internal {
        (, uint256 held) = vault.lockOf(id);
        Snap memory b = _snap(holder);
        bool wasCovered = vault.wasCovered(id);
        vm.prank(stranger);
        try vault.cover(id) {
            if (!passed || held == 0) ++acceptedBadProbe;
            ++emptyPassCovers;
            Snap memory a = _snap(holder);
            (, uint256 after_) = vault.lockOf(id);
            if (after_ != 0 || a.vault != b.vault || a.reserve != b.reserve || a.stake != b.stake) ++coverMismatch;
            if (a.debt != b.debt || a.lenders != b.lenders || vault.wasCovered(id) != wasCovered) ++coverMismatch;
        } catch {
            if (passed && held != 0) ++coverMismatch;
        }
    }

    function _fundToCover(bytes32 id, address op, bool passed) internal {
        uint256 owed = router.lenderDue(id);
        if (owed == 0) return;
        // Under the shield the reserve must hold the whole due to pay anything.
        uint256 reserveWant = passed ? owed : 1_000_000;
        if (vault.reserve() < reserveWant) {
            uint256 add = reserveWant - vault.reserve();
            usdc.mint(payer, add);
            vm.startPrank(payer);
            usdc.approve(address(vault), add);
            vault.fundReserve(add);
            vm.stopPrank();
        }
        uint256 want = owed > 1_000_000 ? owed - 1_000_000 : 0;
        uint256 unfrozen = vault.stakeOf(op) - vault.frozenOf(op);
        uint256 top = (want > unfrozen ? want - unfrozen : 0) + vault.debtOf(op);
        if (top == 0) return;
        usdc.mint(payer, top);
        vm.startPrank(payer);
        usdc.approve(address(vault), top);
        vault.bond(op, top);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ card stack

    function voidHold(uint256 idSeed) external useTime {
        bytes32 id = lockIds[idSeed % N_LOCK_IDS];
        if (holds.isVoid(id)) return;
        (,, bytes32 holdHash,,,,) = holds.holdOf(id);
        uint64 at = uint64(currentTime);
        holds.voidHold(id, at, _sigs(holds.hashVoid(id, holdHash, at), attestors));
    }

    /// @dev The shielded path in one step: a locked job with no verdict gets a Pass, its window elapses (time moves
    ///      a day) and its hold is voided, so the next cover reads a final Pass.
    function passAndVoid(uint256 idSeed) external useTime {
        bytes32 id = lockIds[idSeed % N_LOCK_IDS];
        (, uint256 held) = vault.lockOf(id);
        if (held == 0 || verdicts.verdictOf(id).submittedAt != 0) return;
        VerdictRegistry.Verdict memory v = VerdictRegistry.Verdict({
            id: id,
            specHash: keccak256("doc"),
            deliverableHash: bytes32(0),
            outcome: 1,
            reason: 0,
            issuedAt: uint64(currentTime)
        });
        verdicts.submit(v, _sigs(verdicts.hashVerdict(v), evaluators));
        currentTime += 1 days + 1;
        vm.warp(currentTime);
        if (!holds.isVoid(id)) {
            (,, bytes32 holdHash,,,,) = holds.holdOf(id);
            uint64 at = uint64(currentTime);
            holds.voidHold(id, at, _sigs(holds.hashVoid(id, holdHash, at), attestors));
        }
    }

    /// @dev Two verdicts in three are Pass.
    function verdict(uint256 idSeed, uint256 passSeed) external useTime {
        bytes32 id = lockIds[idSeed % N_LOCK_IDS];
        bool pass = passSeed % 3 != 0;
        if (verdicts.verdictOf(id).submittedAt != 0) return;
        VerdictRegistry.Verdict memory v = VerdictRegistry.Verdict({
            id: id,
            specHash: keccak256("doc"),
            deliverableHash: bytes32(0),
            outcome: pass ? 1 : 2,
            reason: 0,
            issuedAt: uint64(currentTime)
        });
        verdicts.submit(v, _sigs(verdicts.hashVerdict(v), evaluators));
    }

    function openChargeback(uint256 idSeed, uint256 amount) external useTime {
        bytes32 id = lockIds[idSeed % N_LOCK_IDS];
        if (vault.jobOperator(id) == address(0)) return;
        StakeVaultV2.ChargebackNotice memory n = _notice(id, 1, _bound(amount, 1, MAX_AMOUNT));
        bytes[] memory sigs = _sigs(vault.hashChargeback(n), attestors);
        (address op,,,) = vault.chargebackOf(id);
        if (op != address(0)) {
            try vault.openChargeback(n, sigs) {
                ++acceptedBadProbe;
            } catch { }
            return;
        }
        vault.openChargeback(n, sigs);
        (,,, uint256 frozen) = vault.chargebackOf(id);
        ghostOpenFrozen[id] = frozen;
    }

    function resolveChargeback(uint256 idSeed, uint256 lostSeed) external useTime {
        bytes32 id = lockIds[idSeed % N_LOCK_IDS];
        bool lost = lostSeed % 2 == 0;
        (, bool open,, uint256 frozen) = vault.chargebackOf(id);
        if (!open) return;
        StakeVaultV2.ChargebackNotice memory n = _notice(id, lost ? 3 : 2, 0);
        vault.resolveChargeback(n, _sigs(vault.hashChargeback(n), attestors));
        ghostOpenFrozen[id] = 0;
        if (lost) {
            ghostSlashed += frozen;
            ++chargebacksLost;
        } else {
            ++chargebacksWon;
        }
    }

    // ------------------------------------------------------------------ receivables and time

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
        currentTime += dtSeed % 4 == 0 ? _bound(dtSeed / 4, 1 days, 40 days) : _bound(dtSeed / 4, 1 hours, 3 days);
        vm.warp(currentTime);
    }

    // ------------------------------------------------------------------ helpers and views

    /// @dev Spec 4.2 with 6.5.3: a void-only ground waits while the verdict is Pending or Disputed.
    function _coverable(bytes32 id) internal view returns (bool) {
        IReceivableRegistry.Receivable memory r = registry.get(id);
        if (r.state == IReceivableRegistry.State.Overdue || r.state == IReceivableRegistry.State.Defaulted) {
            return true;
        }
        if (currentTime > uint256(r.dueDate) + 1 days) return true;
        (VerdictRegistry.Status st, uint8 outcome) = verdicts.statusOf(id);
        if (st == VerdictRegistry.Status.Final && outcome == 2) return true;
        if (!holds.isVoid(id)) return false;
        return st != VerdictRegistry.Status.Pending && st != VerdictRegistry.Status.Disputed;
    }

    function _notice(bytes32 id, uint8 status, uint256 amount)
        internal
        view
        returns (StakeVaultV2.ChargebackNotice memory)
    {
        return StakeVaultV2.ChargebackNotice({
            id: id, status: status, amount: amount, issuedAt: uint64(currentTime), vault: address(vault)
        });
    }

    function _snap(address op) internal view returns (Snap memory s) {
        s.lenders = usdc.balanceOf(lenders[0]) + usdc.balanceOf(lenders[1]);
        s.vault = usdc.balanceOf(address(vault));
        s.stake = vault.stakeOf(op);
        s.reserve = vault.reserve();
        s.debt = vault.debtOf(op);
        s.frozen = vault.frozenOf(op);
        s.wallet = usdc.balanceOf(op);
    }

    function reportCoverage() external view {
        console.log("covers", covers);
        console.log("partialCovers", partialCovers);
        console.log("reserveCovers", reserveCovers);
        console.log("recaptures", recaptures);
        console.log("passedCovers", passedCovers);
        console.log("chargebacksLost", chargebacksLost);
        console.log("chargebacksWon", chargebacksWon);
        console.log("sweeps", sweeps);
        console.log("withdrawals", withdrawals);
        console.log("debtProbes", debtProbes);
    }

    function operatorList() external view returns (address[N_OPS] memory) {
        return operators;
    }

    function lockIdList() external view returns (bytes32[N_LOCK_IDS] memory) {
        return lockIds;
    }
}
