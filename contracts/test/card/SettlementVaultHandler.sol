// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { console } from "forge-std/console.sol";
import { CardSigners } from "./CardSigners.sol";
import { SettlementVault } from "../../src/card/SettlementVault.sol";
import { VerdictRegistry } from "../../src/card/VerdictRegistry.sol";
import { RepaymentRouter } from "../../src/core/RepaymentRouter.sol";
import { ICreditFacility } from "../../src/core/interfaces/ICreditFacility.sol";
import { IReceivableRegistry } from "../../src/core/interfaces/IReceivableRegistry.sol";
import { MockUSDC } from "../mocks/MockUSDC.sol";
import { MockCoverableStakeVault } from "../mocks/MockCoverableStakeVault.sol";

/// @notice Drives a SettlementVault on top of the real registry, facility, repayment router and verdict registry
///         (and a v1 StakeVault that answers `wasCovered` as the loss reserve) through random float top-ups and withdrawals, verdicts,
///         attestor-signed settlements with random tips, buyer repayments, fee changes, overdue marks, the
///         one-shot wiring of the reserve, and time.
/// @dev Every action measures the vault's USDC balance before and after. A settlement must send out exactly
///      `repayAmount + operatorTip + lenderTip + reserveIn` (as the handler recomputes it), and what the lenders,
///      the seller and the reserve gain must equal that outflow plus the facility's undrawn advance; a withdrawal
///      must pay exactly its recipient; every other action must not lower the balance. Breaks are counted in
///      `flowMismatch`. Probes that must fail (replaying a settlement, a charge used twice, a Fail verdict, a
///      wrong vault, a covered receivable) are counted in `acceptedBadProbe` if accepted. Ghost copies of `outstanding` and `revenue`
///      follow the spec's formulas.
contract SettlementVaultHandler is CardSigners {
    uint256 public constant N_IDS = 4;
    uint256 internal constant BPS = 10_000;

    SettlementVault public immutable VAULT;
    VerdictRegistry public immutable VERDICTS;
    RepaymentRouter public immutable ROUTER;
    ICreditFacility public immutable FACILITY;
    IReceivableRegistry public immutable REGISTRY;
    MockUSDC public immutable USDC;
    address public immutable STAKE;
    address public immutable OWNER;
    address public immutable SELLER;
    address public immutable BUYER;
    address public immutable SINK;
    address public immutable FUNDER;

    Key[] internal attestors;
    Key[] internal evaluators;
    bytes32[N_IDS] public ids;
    address[2] public lenders;
    uint256 public currentTime;

    uint256 public ghostIn;
    uint256 public ghostOut;
    uint256 public ghostOutstanding;
    uint256 public ghostRevenue;
    uint256 public flowMismatch;
    uint256 public acceptedBadProbe;
    mapping(bytes32 => uint256) public settleCount;

    uint256 public settles;
    uint256 public wiredSettles;
    uint256 public partialSettles;
    uint256 public withdrawals;
    uint256 public probes;

    struct Expect {
        uint256 out;
        uint256 toLenders;
        uint256 lenderTip;
        uint256 operatorTip;
        uint256 repay;
        uint256 reserveIn;
        uint256 revenue;
        bool wired;
    }

    struct Bal {
        uint256 vault;
        uint256 lenders;
        uint256 seller;
        uint256 stake;
        uint256 facility;
    }

    constructor(
        SettlementVault vault_,
        address owner_,
        address seller_,
        address buyer_,
        address stake_,
        Key[] memory attestors_,
        Key[] memory evaluators_,
        bytes32[N_IDS] memory ids_,
        address[2] memory lenders_
    ) {
        VAULT = vault_;
        VERDICTS = vault_.VERDICTS();
        ROUTER = vault_.ROUTER();
        FACILITY = vault_.FACILITY();
        REGISTRY = vault_.REGISTRY();
        USDC = MockUSDC(address(vault_.USDC()));
        STAKE = stake_;
        OWNER = owner_;
        SELLER = seller_;
        BUYER = buyer_;
        SINK = makeAddr("inv.sink");
        FUNDER = makeAddr("inv.funder");
        for (uint256 i; i < attestors_.length; ++i) {
            attestors.push(attestors_[i]);
        }
        for (uint256 i; i < evaluators_.length; ++i) {
            evaluators.push(evaluators_[i]);
        }
        ids = ids_;
        lenders = lenders_;
        currentTime = block.timestamp;
    }

    /// @dev Re-applies the handler's clock and checks that an action other than a settlement or a withdrawal never
    ///      lowered the vault's balance by more than it took in.
    modifier keepsFloat(uint256 inflow) {
        vm.warp(currentTime);
        uint256 before = USDC.balanceOf(address(VAULT));
        _;
        if (USDC.balanceOf(address(VAULT)) != before + inflow) ++flowMismatch;
    }

    // ------------------------------------------------------------------ actions

    function fundFloat(uint256 amount) external {
        amount = _bound(amount, 1, 30_000_000);
        _fundFloat(amount);
    }

    function _fundFloat(uint256 amount) internal keepsFloat(amount) {
        USDC.mint(FUNDER, amount);
        vm.startPrank(FUNDER);
        USDC.approve(address(VAULT), amount);
        VAULT.fundFloat(amount, bytes32(amount));
        vm.stopPrank();
        ghostIn += amount;
        ghostOutstanding = amount < ghostOutstanding ? ghostOutstanding - amount : 0;
    }

    function withdrawFloat(uint256 amount) external {
        vm.warp(currentTime);
        uint256 bal = USDC.balanceOf(address(VAULT));
        if (bal == 0) return;
        amount = _bound(amount, 1, bal);
        uint256 sinkBefore = USDC.balanceOf(SINK);
        vm.prank(OWNER);
        VAULT.withdrawFloat(SINK, amount);
        if (USDC.balanceOf(address(VAULT)) != bal - amount) ++flowMismatch;
        if (USDC.balanceOf(SINK) != sinkBefore + amount) ++flowMismatch;
        ghostOut += amount;
        ++withdrawals;
    }

    function verdict(uint256 idSeed, uint256 passSeed) external keepsFloat(0) {
        bytes32 id = ids[idSeed % N_IDS];
        if (VERDICTS.verdictOf(id).submittedAt != 0) return;
        VerdictRegistry.Verdict memory v = VerdictRegistry.Verdict({
            id: id,
            specHash: keccak256("doc"),
            deliverableHash: bytes32(0),
            outcome: passSeed % 5 == 0 ? 2 : 1,
            reason: 0,
            issuedAt: uint64(currentTime)
        });
        VERDICTS.submit(v, _sigs(VERDICTS.hashVerdict(v), evaluators));
    }

    function settle(uint256 idSeed, uint256 tipSeed) external {
        vm.warp(currentTime);
        bytes32 id = ids[idSeed % N_IDS];
        uint256 price = REGISTRY.get(id).amount;
        SettlementVault.Capture memory c = _capture(id, price, _bound(tipSeed, 0, price * 3_000 / BPS));
        bytes[] memory sigs = _sigs(VAULT.hashCapture(c), attestors);

        if (!_settleable(id, c)) {
            _probe(c, sigs);
            return;
        }
        Expect memory e = _expect(c);
        if (USDC.balanceOf(address(VAULT)) < e.out) _fundFloat(e.out);
        vm.warp(currentTime);

        Bal memory b0 = _bal();
        VAULT.settle(c, sigs);
        Bal memory b1 = _bal();
        _checkSettle(e, b0, b1);

        ++settleCount[id];
        ++settles;
        if (e.wired) ++wiredSettles;
        if (ROUTER.lenderDue(id) != 0) ++partialSettles;
        ghostOut += e.out;
        ghostOutstanding += c.priceUsdc + c.tipUsdc;
        ghostRevenue += e.revenue;

        // A replay of the same capture must fail.
        _probe(c, sigs);
    }

    function buyerRepay(uint256 idSeed, uint256 amount) external keepsFloat(0) {
        bytes32 id = ids[idSeed % N_IDS];
        IReceivableRegistry.State s = REGISTRY.state(id);
        if (s == IReceivableRegistry.State.None || s == IReceivableRegistry.State.Confirmed) return;
        if (s == IReceivableRegistry.State.Cancelled) return;
        amount = _bound(amount, 1, 4_000_000);
        USDC.mint(BUYER, amount);
        vm.startPrank(BUYER);
        USDC.approve(address(ROUTER), amount);
        ROUTER.repay(id, amount);
        vm.stopPrank();
    }

    function setFeeBps(uint256 fee) external keepsFloat(0) {
        fee = _bound(fee, 0, VAULT.FEE_BPS_LIMIT());
        vm.prank(OWNER);
        VAULT.setFeeBps(fee);
    }

    function markOverdue(uint256 idSeed) external keepsFloat(0) {
        bytes32 id = ids[idSeed % N_IDS];
        if (REGISTRY.state(id) != IReceivableRegistry.State.Financed) return;
        ICreditFacility.FacilityInfo memory info = FACILITY.facilityInfo(id);
        if (info.status != 1 || currentTime < uint256(info.dueDate) + 7 days) return;
        FACILITY.markOverdue(id);
    }

    /// @dev The stake vault reports a cover of `id` (as a StakeVaultV2 cover would).
    function markCovered(uint256 idSeed) external keepsFloat(0) {
        MockCoverableStakeVault(STAKE).setCovered(ids[idSeed % N_IDS], true);
    }

    function wire() external keepsFloat(0) {
        if (VAULT.stakeVault() != address(0)) return;
        vm.prank(VAULT.WIRER());
        VAULT.wire(STAKE);
    }

    function warp(uint256 dtSeed) external {
        currentTime += dtSeed % 4 == 0 ? _bound(dtSeed / 4, 1 days, 20 days) : _bound(dtSeed / 4, 1 hours, 2 days);
        vm.warp(currentTime);
    }

    // ------------------------------------------------------------------ checks

    function _settleable(bytes32 id, SettlementVault.Capture memory c) internal view returns (bool) {
        if (VAULT.settled(id) || VAULT.chargeUsed(c.chargeHash)) return false;
        if (VAULT.stakeVault() != address(0) && MockCoverableStakeVault(STAKE).wasCovered(id)) return false;
        if (VERDICTS.outcomeOf(id) != 1 || VERDICTS.isDisputed(id)) return false;
        IReceivableRegistry.State s = REGISTRY.state(id);
        if (
            s != IReceivableRegistry.State.Financed && s != IReceivableRegistry.State.Overdue
                && s != IReceivableRegistry.State.Defaulted
        ) return false;
        uint256 total = c.priceUsdc + c.tipUsdc;
        return total <= VAULT.maxPerSettle() && VAULT.outstanding() + total <= VAULT.maxOutstanding();
    }

    /// @dev A capture the vault must refuse; also a copy aimed at another vault.
    function _probe(SettlementVault.Capture memory c, bytes[] memory sigs) internal {
        ++probes;
        uint256 before = USDC.balanceOf(address(VAULT));
        try VAULT.settle(c, sigs) {
            ++acceptedBadProbe;
        } catch { }
        c.vault = SINK;
        bytes[] memory other = _sigs(VAULT.hashCapture(c), attestors);
        try VAULT.settle(c, other) {
            ++acceptedBadProbe;
        } catch { }
        if (USDC.balanceOf(address(VAULT)) != before) ++flowMismatch;
    }

    function _expect(SettlementVault.Capture memory c) internal view returns (Expect memory e) {
        uint256 price = c.priceUsdc;
        uint256 fee = price * VAULT.feeBps() / BPS;
        uint256 due = ROUTER.lenderDue(c.id);
        uint256 repay = due > price - fee ? due : price - fee;
        e.repay = repay < price ? repay : price;
        uint256 feeKept = price - e.repay;
        uint256 feeShare = feeKept * VAULT.RESERVE_FEE_SHARE_BPS() / BPS;
        e.lenderTip = c.tipUsdc * 1_000 / BPS;
        uint256 reserveTip = c.tipUsdc * 1_000 / BPS;
        e.operatorTip = c.tipUsdc - e.lenderTip - reserveTip;
        e.reserveIn = reserveTip + feeShare;
        e.toLenders = due < e.repay ? due : e.repay;
        e.wired = VAULT.stakeVault() != address(0);
        bool toReserve = e.wired && e.reserveIn != 0;
        e.out = e.repay + e.operatorTip + e.lenderTip + (toReserve ? e.reserveIn : 0);
        e.revenue = feeKept - feeShare + (toReserve ? 0 : e.reserveIn);
    }

    function _checkSettle(Expect memory e, Bal memory b0, Bal memory b1) internal {
        uint256 out = b0.vault - b1.vault;
        uint256 fromFacility = b0.facility - b1.facility;
        uint256 lenderGain = b1.lenders - b0.lenders;
        uint256 sellerGain = b1.seller - b0.seller;
        uint256 stakeGain = b1.stake - b0.stake;
        if (out != e.out) ++flowMismatch;
        if (lenderGain + sellerGain + stakeGain != out + fromFacility) ++flowMismatch;
        if (lenderGain != e.toLenders + e.lenderTip) ++flowMismatch;
        if (sellerGain != e.repay - e.toLenders + e.operatorTip + fromFacility) ++flowMismatch;
        if (stakeGain != (e.wired && e.reserveIn != 0 ? e.reserveIn : 0)) ++flowMismatch;
        if (USDC.balanceOf(address(ROUTER)) != 0) ++flowMismatch;
    }

    function _capture(bytes32 id, uint256 price, uint256 tip) internal view returns (SettlementVault.Capture memory) {
        return SettlementVault.Capture({
            id: id,
            chargeHash: keccak256(abi.encode("pi_", id)),
            priceUsdc: price,
            tipUsdc: tip,
            capturedAt: uint64(currentTime),
            vault: address(VAULT)
        });
    }

    function _bal() internal view returns (Bal memory b) {
        b.vault = USDC.balanceOf(address(VAULT));
        b.lenders = USDC.balanceOf(lenders[0]) + USDC.balanceOf(lenders[1]);
        b.seller = USDC.balanceOf(SELLER);
        b.stake = USDC.balanceOf(STAKE);
        b.facility = USDC.balanceOf(address(FACILITY));
    }

    function idList() external view returns (bytes32[N_IDS] memory) {
        return ids;
    }

    /// @dev Per-run counters, printed by the invariant test with `INVARIANT_COVERAGE=true`.
    function reportCoverage() external view {
        console.log("settles", settles);
        console.log("wiredSettles", wiredSettles);
        console.log("partialSettles", partialSettles);
        console.log("withdrawals", withdrawals);
        console.log("probes", probes);
    }
}
