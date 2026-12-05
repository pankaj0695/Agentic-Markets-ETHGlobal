// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Pausable } from "@openzeppelin/contracts/utils/Pausable.sol";
import { CreditFacilityBase } from "../CreditFacility.t.sol";
import { CardSigners } from "./CardSigners.sol";
import { SettlementVault } from "../../src/card/SettlementVault.sol";
import { SignerSet } from "../../src/card/SignerSet.sol";
import { VerdictRegistry } from "../../src/card/VerdictRegistry.sol";
import { MockCoverableStakeVault } from "../mocks/MockCoverableStakeVault.sol";
import { RepaymentRouter } from "../../src/core/RepaymentRouter.sol";
import { ICreditFacility } from "../../src/core/interfaces/ICreditFacility.sol";
import { IReceivableRegistry } from "../../src/core/interfaces/IReceivableRegistry.sol";
import { IKYARegistry } from "../../src/core/interfaces/IKYARegistry.sol";
import { IReceivableCreditNote } from "../../src/core/interfaces/IReceivableCreditNote.sol";
import { MockHtsUsdc } from "../mocks/MockHtsUsdc.sol";

/// @dev The facility suites' registry + facility, the REAL RepaymentRouter, a real VerdictRegistry and a v1 StakeVault
///      (answering `wasCovered`) as the loss reserve, with a SettlementVault on top. Receivable `id` (10 USDC, seller = the
///      operator) is funded by lenders A 4_000_000 @ 700 bps and B 2_000_000 @ 850 bps; minimum-term dues
///      A 4_023_013, B 2_013_972, total 6_036_985. The facility holds the 6 USDC advance undrawn, so closing it
///      sends 6 USDC to the seller.
abstract contract SettlementVaultBase is CreditFacilityBase, CardSigners {
    uint256 internal constant FEE_LIMIT = 1_000;
    uint256 internal constant RESERVE_SHARE = 5_000;
    uint256 internal constant CAP_LIMIT = 10_000_000_000;
    uint256 internal constant FEE_BPS = 200;
    uint256 internal constant MAX_PER_SETTLE = 50_000_000;
    uint256 internal constant MAX_OUTSTANDING = 1_000_000_000;
    uint256 internal constant DUE_A = 4_023_013;
    uint256 internal constant DUE_B = 2_013_972;
    uint256 internal constant LENDERS_DUE = 6_036_985;
    uint256 internal constant FUNDED = 6_000_000;
    uint8 internal constant PASS = 1;
    uint8 internal constant FAIL = 2;

    address internal platform = makeAddr("platform");
    address internal guardian = makeAddr("guardian");
    address internal funder = makeAddr("funder");
    address internal treasury = makeAddr("treasury");
    address internal customerRelay = makeAddr("customerRelay");

    RepaymentRouter internal router;
    Key[] internal attestorKeys;
    Key[] internal evaluatorKeys;
    Key[] internal arbiterKeys;
    SignerSet internal attestors;
    SignerSet internal evaluators;
    SignerSet internal arbiters;
    VerdictRegistry internal verdicts;
    MockCoverableStakeVault internal stake;
    SettlementVault internal vault;

    function _deployRepaymentRouter() internal override returns (address) {
        router = _routerFor(address(usdc));
        return address(router);
    }

    function setUp() public virtual override {
        super.setUp();
        Key[] memory a = _keys("attestor", 4);
        Key[] memory e = _keys("evaluator", 3);
        Key[] memory r = _keys("arbiter", 3);
        for (uint256 i; i < a.length; ++i) {
            attestorKeys.push(a[i]);
        }
        for (uint256 i; i < e.length; ++i) {
            evaluatorKeys.push(e[i]);
            arbiterKeys.push(r[i]);
        }
        attestors = new SignerSet(_addrs(_first(a, 3)), 2, platform);
        evaluators = new SignerSet(_addrs(e), 2, platform);
        arbiters = new SignerSet(_addrs(r), 2, platform);
        verdicts = new VerdictRegistry(
            evaluators,
            arbiters,
            IReceivableRegistry(address(registry)),
            IERC20(address(usdc)),
            1 days,
            7 days,
            1_000_000,
            treasury,
            customerRelay
        );
        stake = new MockCoverableStakeVault(router, platform);
        vault = _newVault(router, FEE_LIMIT, RESERVE_SHARE);
    }

    // ------------------------------------------------------------------ helpers

    function _newVault(RepaymentRouter r, uint256 feeLimit, uint256 share) internal returns (SettlementVault) {
        return new SettlementVault(
            r,
            attestors,
            verdicts,
            feeLimit,
            share,
            CAP_LIMIT,
            FEE_BPS,
            MAX_PER_SETTLE,
            MAX_OUTSTANDING,
            platform,
            guardian
        );
    }

    function _routerFor(address usdc_) internal returns (RepaymentRouter) {
        return new RepaymentRouter(
            IReceivableRegistry(address(registry)),
            IKYARegistry(address(kya)),
            ICreditFacility(address(facility)),
            IReceivableCreditNote(address(rcn)),
            usdc_
        );
    }

    function _now() internal view returns (uint256) {
        return vm.getBlockTimestamp();
    }

    function _fund(bytes32 rid) internal {
        swapRouter.fund(address(usdc), FILL_A + FILL_B);
        vm.prank(coordinator);
        facility.openAndFund(rid, _fillsBoth(), ADVANCE_BPS, LIMIT);
    }

    function _wire() internal {
        vault.wire(address(stake));
    }

    function _fundFloat(uint256 amount) internal {
        usdc.mint(funder, amount);
        vm.startPrank(funder);
        usdc.approve(address(vault), amount);
        vault.fundFloat(amount, keccak256("top-up"));
        vm.stopPrank();
    }

    function _verdict(bytes32 rid, uint8 outcome) internal {
        VerdictRegistry.Verdict memory v = VerdictRegistry.Verdict({
            id: rid,
            specHash: keccak256("doc"),
            deliverableHash: keccak256("deliverable"),
            outcome: outcome,
            reason: 0,
            issuedAt: uint64(_now())
        });
        verdicts.submit(v, _sigs(verdicts.hashVerdict(v), _first(evaluatorKeys, 2)));
    }

    function _capture(bytes32 rid, uint256 price, uint256 tip) internal view returns (SettlementVault.Capture memory) {
        return SettlementVault.Capture({
            id: rid,
            chargeHash: keccak256(abi.encode("pi_", rid)),
            priceUsdc: price,
            tipUsdc: tip,
            capturedAt: uint64(_now()),
            vault: address(vault)
        });
    }

    function _attestorSigs(SettlementVault.Capture memory c) internal view returns (bytes[] memory) {
        return _sigs(vault.hashCapture(c), _first(attestorKeys, 2));
    }

    function _sellerDisputes(bytes32 rid) internal {
        usdc.mint(seller, 1_000_000);
        vm.startPrank(seller);
        usdc.approve(address(verdicts), 1_000_000);
        verdicts.dispute(rid);
        vm.stopPrank();
    }

    function _ruling(bytes32 rid, uint8 outcome) internal view returns (bytes[] memory) {
        uint64 at = verdicts.verdictOf(rid).disputedAt;
        return _sigs(verdicts.hashRuling(rid, outcome, at), _first(arbiterKeys, 2));
    }

    function _settle(SettlementVault.Capture memory c) internal {
        vault.settle(c, _attestorSigs(c));
    }

    /// @dev A funded receivable `id` with a Pass verdict and a float of `floatAmount`.
    function _ready(uint256 floatAmount) internal {
        _fund(id);
        _verdict(id, PASS);
        if (floatAmount != 0) _fundFloat(floatAmount);
    }
}

contract SettlementVaultTest is SettlementVaultBase {
    // ------------------------------------------------------------------ constructor

    function test_constructor_storesParameters_andAssociates() public {
        assertEq(address(vault.ROUTER()), address(router));
        assertEq(address(vault.USDC()), address(usdc));
        assertEq(address(vault.FACILITY()), address(facility));
        assertEq(address(vault.REGISTRY()), address(registry));
        assertEq(address(vault.ATTESTORS()), address(attestors));
        assertEq(address(vault.VERDICTS()), address(verdicts));
        assertEq(vault.WIRER(), address(this));
        assertEq(vault.FEE_BPS_LIMIT(), FEE_LIMIT);
        assertEq(vault.RESERVE_FEE_SHARE_BPS(), RESERVE_SHARE);
        assertEq(vault.CAP_LIMIT(), CAP_LIMIT);
        assertEq(vault.TIP_LIMIT_BPS(), 3_000);
        assertEq(vault.TIP_LENDER_BPS(), 1_000);
        assertEq(vault.TIP_RESERVE_BPS(), 1_000);
        assertEq(vault.feeBps(), FEE_BPS);
        assertEq(vault.maxPerSettle(), MAX_PER_SETTLE);
        assertEq(vault.maxOutstanding(), MAX_OUTSTANDING);
        assertEq(vault.outstanding(), 0);
        assertEq(vault.revenue(), 0);
        assertEq(vault.stakeVault(), address(0));
        assertEq(vault.owner(), platform);
        assertEq(vault.guardian(), guardian);
        assertEq(
            vault.CAPTURE_TYPEHASH(),
            keccak256(
                "Capture(bytes32 id,bytes32 chargeHash,uint256 priceUsdc,uint256 tipUsdc,uint64 capturedAt,address vault)"
            )
        );

        MockHtsUsdc hts = new MockHtsUsdc();
        RepaymentRouter htsRouter = _routerFor(address(hts));
        SettlementVault v = _newVault(htsRouter, FEE_LIMIT, RESERVE_SHARE);
        assertTrue(hts.associated(address(v)), "vault associated with HTS USDC");
        hts.setAssociateResponseCode(194);
        _newVault(htsRouter, FEE_LIMIT, RESERVE_SHARE);
        hts.setAssociateResponseCode(21);
        vm.expectRevert(abi.encodeWithSelector(SettlementVault.ASSOCIATION_FAILED.selector, 21));
        _newVault(htsRouter, FEE_LIMIT, RESERVE_SHARE);
    }

    function test_constructor_bounds() public {
        _newVault(router, 2_000, 10_000);
        vm.expectRevert(abi.encodeWithSelector(SettlementVault.BAD_BPS.selector, 2_001));
        _newVault(router, 2_001, RESERVE_SHARE);
        vm.expectRevert(abi.encodeWithSelector(SettlementVault.BAD_BPS.selector, 10_001));
        _newVault(router, FEE_LIMIT, 10_001);

        vm.expectRevert(abi.encodeWithSelector(SettlementVault.ABOVE_FEE_LIMIT.selector, FEE_LIMIT + 1, FEE_LIMIT));
        new SettlementVault(
            router,
            attestors,
            verdicts,
            FEE_LIMIT,
            RESERVE_SHARE,
            CAP_LIMIT,
            FEE_LIMIT + 1,
            MAX_PER_SETTLE,
            MAX_OUTSTANDING,
            platform,
            guardian
        );
        bytes memory err = abi.encodeWithSelector(SettlementVault.ABOVE_CAP_LIMIT.selector, CAP_LIMIT + 1, CAP_LIMIT);
        vm.expectRevert(err);
        new SettlementVault(
            router,
            attestors,
            verdicts,
            FEE_LIMIT,
            RESERVE_SHARE,
            CAP_LIMIT,
            FEE_BPS,
            CAP_LIMIT + 1,
            MAX_OUTSTANDING,
            platform,
            guardian
        );
        vm.expectRevert(err);
        new SettlementVault(
            router,
            attestors,
            verdicts,
            FEE_LIMIT,
            RESERVE_SHARE,
            CAP_LIMIT,
            FEE_BPS,
            MAX_PER_SETTLE,
            CAP_LIMIT + 1,
            platform,
            guardian
        );
    }

    function test_constructor_revertsOnZeroAddresses() public {
        vm.expectRevert(SettlementVault.ZERO_ADDRESS.selector);
        _newVault(RepaymentRouter(address(0)), FEE_LIMIT, RESERVE_SHARE);
        vm.expectRevert(SettlementVault.ZERO_ADDRESS.selector);
        new SettlementVault(
            router,
            SignerSet(address(0)),
            verdicts,
            FEE_LIMIT,
            RESERVE_SHARE,
            CAP_LIMIT,
            FEE_BPS,
            MAX_PER_SETTLE,
            MAX_OUTSTANDING,
            platform,
            guardian
        );
    }

    // ------------------------------------------------------------------ owner setters

    function test_setFeeBps_ownerOnly_withinLimit_emits() public {
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        vault.setFeeBps(100);
        vm.prank(platform);
        vm.expectRevert(abi.encodeWithSelector(SettlementVault.ABOVE_FEE_LIMIT.selector, FEE_LIMIT + 1, FEE_LIMIT));
        vault.setFeeBps(FEE_LIMIT + 1);

        vm.expectEmit(address(vault));
        emit SettlementVault.FeeBpsSet(FEE_BPS, FEE_LIMIT);
        vm.prank(platform);
        vault.setFeeBps(FEE_LIMIT);
        assertEq(vault.feeBps(), FEE_LIMIT);
    }

    function test_setCaps_ownerOnly_withinLimit_emits() public {
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        vault.setMaxPerSettle(1);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        vault.setMaxOutstanding(1);

        bytes memory err = abi.encodeWithSelector(SettlementVault.ABOVE_CAP_LIMIT.selector, CAP_LIMIT + 1, CAP_LIMIT);
        vm.startPrank(platform);
        vm.expectRevert(err);
        vault.setMaxPerSettle(CAP_LIMIT + 1);
        vm.expectRevert(err);
        vault.setMaxOutstanding(CAP_LIMIT + 1);

        vm.expectEmit(address(vault));
        emit SettlementVault.MaxPerSettleSet(MAX_PER_SETTLE, 7);
        vault.setMaxPerSettle(7);
        vm.expectEmit(address(vault));
        emit SettlementVault.MaxOutstandingSet(MAX_OUTSTANDING, CAP_LIMIT);
        vault.setMaxOutstanding(CAP_LIMIT);
        vm.stopPrank();
        assertEq(vault.maxPerSettle(), 7);
        assertEq(vault.maxOutstanding(), CAP_LIMIT);
    }

    // ------------------------------------------------------------------ wire

    function test_wire_onlyWirer_once_nonZero() public {
        vm.prank(platform);
        vm.expectRevert(SettlementVault.NOT_WIRER.selector);
        vault.wire(address(stake));
        vm.expectRevert(SettlementVault.ZERO_ADDRESS.selector);
        vault.wire(address(0));

        vm.expectEmit(address(vault));
        emit SettlementVault.Wired(address(stake));
        vault.wire(address(stake));
        assertEq(vault.stakeVault(), address(stake));

        vm.expectRevert(SettlementVault.ALREADY_WIRED.selector);
        vault.wire(makeAddr("other"));
    }

    // ------------------------------------------------------------------ float

    function test_fundFloat_anyone_reducesOutstanding_emits() public {
        _ready(20_000_000);
        _settle(_capture(id, AMOUNT, 1_000_000));
        assertEq(vault.outstanding(), 11_000_000);

        usdc.mint(stranger, 4_000_000);
        vm.startPrank(stranger);
        usdc.approve(address(vault), 4_000_000);
        vm.expectEmit(address(vault));
        emit SettlementVault.FloatFunded(stranger, 4_000_000, bytes32("ref-1"), 7_000_000);
        vault.fundFloat(4_000_000, bytes32("ref-1"));
        vm.stopPrank();
        assertEq(vault.outstanding(), 7_000_000);

        // A top-up above what is outstanding floors it at zero.
        _fundFloat(10_000_000);
        assertEq(vault.outstanding(), 0);
    }

    function test_fundFloat_revertsZero_worksWhilePaused() public {
        vm.prank(funder);
        vm.expectRevert(SettlementVault.ZERO_AMOUNT.selector);
        vault.fundFloat(0, bytes32(0));
        vm.prank(guardian);
        vault.pause();
        _fundFloat(1_000_000);
        assertEq(vault.available(), 1_000_000);
    }

    function test_withdrawFloat_ownerOnly_emits() public {
        _fundFloat(5_000_000);
        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian));
        vault.withdrawFloat(guardian, 1);
        vm.prank(platform);
        vm.expectRevert(SettlementVault.ZERO_ADDRESS.selector);
        vault.withdrawFloat(address(0), 1);
        vm.prank(platform);
        vm.expectRevert(SettlementVault.ZERO_AMOUNT.selector);
        vault.withdrawFloat(treasury, 0);

        vm.expectEmit(address(vault));
        emit SettlementVault.FloatWithdrawn(treasury, 2_000_000);
        vm.prank(platform);
        vault.withdrawFloat(treasury, 2_000_000);
        assertEq(usdc.balanceOf(treasury), 2_000_000);
        assertEq(vault.available(), 3_000_000);
    }

    // ------------------------------------------------------------------ settle: money

    function test_settle_wired_lendersFirst_sellerRest_tipsAndReserve() public {
        _wire();
        _ready(20_000_000);
        SettlementVault.Capture memory c = _capture(id, AMOUNT, 1_000_000);
        bytes[] memory sigs = _attestorSigs(c);

        // fee 200_000; repay max(due, price - fee) = 9_800_000; tip 1_000_000 -> lenders 100_000, reserve 100_000,
        // operator 800_000; reserveIn = 100_000 + 200_000 * 50% = 200_000; revenue 100_000.
        vm.expectEmit(address(vault));
        emit SettlementVault.Settled(id, c.chargeHash, AMOUNT, 1_000_000, LENDERS_DUE, 200_000, 100_000, 200_000);
        vm.expectEmit(address(router));
        emit RepaymentRouter.Repaid(id, address(vault), 9_800_000, LENDERS_DUE, 9_800_000 - LENDERS_DUE);
        vm.prank(stranger);
        vault.settle(c, sigs);

        assertEq(usdc.balanceOf(makerA), DUE_A + 66_666, "lender A: due + floor(tip share)");
        assertEq(usdc.balanceOf(makerB), DUE_B + 33_334, "lender B (last maker): due + remainder of the tip");
        assertEq(usdc.balanceOf(seller), 9_800_000 - LENDERS_DUE + FUNDED + 800_000, "rest + undrawn advance + tip");
        assertEq(stake.reserve(), 200_000);
        assertEq(usdc.balanceOf(address(stake)), 200_000);
        assertEq(vault.available(), 20_000_000 - 10_900_000);
        assertEq(vault.revenue(), 100_000);
        assertEq(vault.outstanding(), 11_000_000);
        assertTrue(vault.settled(id));
        assertTrue(vault.chargeUsed(c.chargeHash));
        assertEq(uint8(registry.state(id)), uint8(IReceivableRegistry.State.Repaid));
        assertEq(facility.facilityInfo(id).status, STATUS_CLOSED);
        assertEq(usdc.allowance(address(vault), address(router)), 0);
        assertEq(usdc.allowance(address(vault), address(stake)), 0);
        assertEq(usdc.balanceOf(address(router)), 0);
        assertEq(usdc.balanceOf(stranger), 0, "the submitter earns nothing");
    }

    function test_settle_unwired_reserveStaysAsRevenue() public {
        _ready(20_000_000);
        _settle(_capture(id, AMOUNT, 1_000_000));
        // reserveIn 200_000 stays in the vault: revenue = feeKept 200_000 + reserve tip 100_000.
        assertEq(vault.revenue(), 300_000);
        assertEq(vault.available(), 20_000_000 - 9_800_000 - 800_000 - 100_000);
        assertEq(usdc.balanceOf(address(stake)), 0);
    }

    function test_settle_noTip_zeroFee_repaysWholePrice() public {
        vm.prank(platform);
        vault.setFeeBps(0);
        _wire();
        _ready(AMOUNT);
        _settle(_capture(id, AMOUNT, 0));
        assertEq(usdc.balanceOf(makerA), DUE_A);
        assertEq(usdc.balanceOf(makerB), DUE_B);
        assertEq(usdc.balanceOf(seller), AMOUNT - LENDERS_DUE + FUNDED);
        assertEq(vault.revenue(), 0);
        assertEq(stake.reserve(), 0, "nothing to send: fundReserve not called with zero");
        assertEq(vault.available(), 0);
        assertEq(vault.outstanding(), AMOUNT);
    }

    /// @dev Lenders' due above `price - fee`: the fee shrinks so the lenders are still paid in full.
    function test_settle_feeShrinksToKeepLendersWhole() public {
        vm.prank(platform);
        vault.setFeeBps(FEE_LIMIT); // fee 1_000_000: price - fee = 9_000_000
        _wire();
        // Lenders at 5000 bps on 7.5 USDC for a year: due 11.25 USDC > the 10 USDC price.
        bytes32 rid = _expensiveJob(5_000, 365 days, 0);
        uint256 due = router.lenderDue(rid);
        assertGt(due, AMOUNT);
        _verdict(rid, PASS);
        _fundFloat(20_000_000);
        _settle(_capture(rid, AMOUNT, 0));
        // repay = min(price, max(due, price - fee)) = price; nothing kept.
        assertEq(vault.revenue(), 0);
        assertEq(router.lenderDue(rid), due - AMOUNT, "the lenders took the whole price");
        assertEq(uint8(registry.state(rid)), uint8(IReceivableRegistry.State.Financed));
    }

    function test_settle_feeShrinksPartially() public {
        vm.prank(platform);
        vault.setFeeBps(FEE_LIMIT); // price - fee = 9_000_000
        _wire();
        // 7.5 USDC at 5000 bps for 150 days: due = 7.5 * (1 + 0.5 * 150 / 365) = 9.041 USDC, between
        // price - fee and price.
        bytes32 rid = _expensiveJob(5_000, 150 days, 0);
        uint256 due = router.lenderDue(rid);
        assertGt(due, 9_000_000);
        assertLt(due, AMOUNT);
        _verdict(rid, PASS);
        _fundFloat(20_000_000);
        _settle(_capture(rid, AMOUNT, 0));
        assertEq(vault.revenue(), (AMOUNT - due) - (AMOUNT - due) * RESERVE_SHARE / 10_000);
        assertEq(stake.reserve(), (AMOUNT - due) * RESERVE_SHARE / 10_000);
        assertEq(uint8(registry.state(rid)), uint8(IReceivableRegistry.State.Repaid));
    }

    function test_settle_partiallyRepaidByBuyer_restToSeller() public {
        _wire();
        _ready(20_000_000);
        _buyerPays(id, 5_000_000);
        uint256 due = router.lenderDue(id);
        uint256 sellerBefore = usdc.balanceOf(seller);
        _settle(_capture(id, AMOUNT, 0));
        assertEq(router.lenderDue(id), 0);
        assertEq(usdc.balanceOf(seller) - sellerBefore, 9_800_000 - due + FUNDED);
    }

    function test_settle_allowedWhenOverdueOrDefaulted() public {
        _wire();
        _fund(id);
        vm.warp(uint256(dueDate) + 30 days);
        facility.markDefaulted(id);
        // A verdict may be issued late; the receivable is Defaulted but still payable through the router.
        _verdict(id, PASS);
        _fundFloat(20_000_000);
        _settle(_capture(id, AMOUNT, 0));
        assertEq(uint8(registry.state(id)), uint8(IReceivableRegistry.State.Repaid));
    }

    // ------------------------------------------------------------------ settle: refusals

    function test_settle_revertsWrongVault() public {
        _ready(20_000_000);
        SettlementVault.Capture memory c = _capture(id, AMOUNT, 0);
        c.vault = makeAddr("otherVault");
        bytes[] memory sigs = _attestorSigs(c);
        vm.expectRevert(SettlementVault.WRONG_VAULT.selector);
        vault.settle(c, sigs);
    }

    function test_settle_revertsAlreadySettled_andChargeUsed() public {
        _ready(40_000_000);
        bytes32 id2 = _registerReceivable(keccak256("PO-1002"), dueDate);
        _fund(id2);
        _verdict(id2, PASS);
        SettlementVault.Capture memory c = _capture(id, AMOUNT, 0);
        _settle(c);

        bytes[] memory sigs = _attestorSigs(c);
        vm.expectRevert(SettlementVault.ALREADY_SETTLED.selector);
        vault.settle(c, sigs);

        // The same captured charge cannot settle another receivable.
        SettlementVault.Capture memory c2 = _capture(id2, AMOUNT, 0);
        c2.chargeHash = c.chargeHash;
        sigs = _attestorSigs(c2);
        vm.expectRevert(SettlementVault.CHARGE_USED.selector);
        vault.settle(c2, sigs);
    }

    /// @dev Spec 6.5.1: an id the wired stake vault covered never settles; unwired, nothing is asked.
    function test_settle_revertsAlreadyCovered_whenWired() public {
        _ready(20_000_000);
        stake.setCovered(id, true);
        SettlementVault.Capture memory c = _capture(id, AMOUNT, 0);
        bytes[] memory sigs = _attestorSigs(c);
        _settle(c); // not wired yet: the vault cannot know
        assertTrue(vault.settled(id));

        bytes32 id2 = _registerReceivable(keccak256("PO-1002"), dueDate);
        _fund(id2);
        _verdict(id2, PASS);
        _wire();
        stake.setCovered(id2, true);
        c = _capture(id2, AMOUNT, 0);
        sigs = _attestorSigs(c);
        vm.expectRevert(SettlementVault.ALREADY_COVERED.selector);
        vault.settle(c, sigs);
        stake.setCovered(id2, false);
        vault.settle(c, sigs);
    }

    /// @dev Spec 6.6 and 6.7.3: a capture is accepted from 120 s before its `capturedAt` (clock skew) up to
    ///      `MAX_CAPTURE_AGE` after it, both edges included (the 120 s edge is in `ReviewC2Regression`).
    function test_settle_staleCaptureBoundaries() public {
        _ready(20_000_000);
        assertEq(vault.MAX_CAPTURE_AGE(), 6 hours);
        assertEq(vault.MAX_CAPTURE_SKEW(), 120);
        SettlementVault.Capture memory c = _capture(id, AMOUNT, 0);
        c.capturedAt = uint64(_now() + 121);
        bytes[] memory sigs = _attestorSigs(c);
        vm.expectRevert(SettlementVault.STALE_CAPTURE.selector);
        vault.settle(c, sigs);

        c.capturedAt = uint64(_now() - 6 hours - 1);
        sigs = _attestorSigs(c);
        vm.expectRevert(SettlementVault.STALE_CAPTURE.selector);
        vault.settle(c, sigs);

        // a signed capture kept for later goes stale
        c.capturedAt = uint64(_now());
        sigs = _attestorSigs(c);
        uint256 t = _now();
        vm.warp(t + 6 hours + 1);
        vm.expectRevert(SettlementVault.STALE_CAPTURE.selector);
        vault.settle(c, sigs);

        // exactly MAX_CAPTURE_AGE old is accepted
        vm.warp(t + 6 hours);
        vault.settle(c, sigs);
        assertTrue(vault.settled(id));
    }

    function test_settle_captureAtTheCurrentSecond_isAccepted() public {
        _ready(20_000_000);
        SettlementVault.Capture memory c = _capture(id, AMOUNT, 0);
        assertEq(c.capturedAt, _now());
        _settle(c);
        assertTrue(vault.settled(id));
    }

    function test_settle_revertsNotPassed() public {
        _fund(id);
        _fundFloat(20_000_000);
        SettlementVault.Capture memory c = _capture(id, AMOUNT, 0);
        bytes[] memory sigs = _attestorSigs(c);
        // no verdict
        vm.expectRevert(SettlementVault.NOT_PASSED.selector);
        vault.settle(c, sigs);
        // a Fail verdict
        _verdict(id, FAIL);
        vm.expectRevert(SettlementVault.NOT_PASSED.selector);
        vault.settle(c, sigs);
    }

    function test_settle_revertsWhileDisputed_thenAfterRuling() public {
        _ready(20_000_000);
        _sellerDisputes(id);
        SettlementVault.Capture memory c = _capture(id, AMOUNT, 0);
        bytes[] memory sigs = _attestorSigs(c);
        vm.expectRevert(SettlementVault.NOT_PASSED.selector);
        vault.settle(c, sigs);

        // Overturned to Fail: still refused.
        verdicts.resolve(id, FAIL, _ruling(id, FAIL));
        vm.expectRevert(SettlementVault.NOT_PASSED.selector);
        vault.settle(c, sigs);
    }

    function test_settle_passUpheldAfterDispute_settles() public {
        _ready(20_000_000);
        _sellerDisputes(id);
        verdicts.resolve(id, PASS, _ruling(id, PASS));
        _settle(_capture(id, AMOUNT, 0));
        assertTrue(vault.settled(id));
    }

    function test_settle_revertsNotFinanced() public {
        // Confirmed, not financed (a verdict needs only a known receivable).
        _verdict(id, PASS);
        _fundFloat(20_000_000);
        SettlementVault.Capture memory c = _capture(id, AMOUNT, 0);
        bytes[] memory sigs = _attestorSigs(c);
        vm.expectRevert(SettlementVault.NOT_FINANCED.selector);
        vault.settle(c, sigs);

        // Repaid by the buyer: nothing to settle.
        _fund(id);
        _buyerPays(id, AMOUNT);
        vm.expectRevert(SettlementVault.NOT_FINANCED.selector);
        vault.settle(c, sigs);
    }

    function test_settle_revertsPriceMismatch() public {
        _ready(20_000_000);
        SettlementVault.Capture memory c = _capture(id, AMOUNT - 1, 0);
        bytes[] memory sigs = _attestorSigs(c);
        vm.expectRevert(SettlementVault.PRICE_MISMATCH.selector);
        vault.settle(c, sigs);
        c = _capture(id, AMOUNT + 1, 0);
        sigs = _attestorSigs(c);
        vm.expectRevert(SettlementVault.PRICE_MISMATCH.selector);
        vault.settle(c, sigs);
    }

    function test_settle_tipLimitBoundary() public {
        _ready(20_000_000);
        uint256 maxTip = AMOUNT * 3_000 / 10_000;
        SettlementVault.Capture memory c = _capture(id, AMOUNT, maxTip + 1);
        bytes[] memory sigs = _attestorSigs(c);
        vm.expectRevert(SettlementVault.TIP_TOO_HIGH.selector);
        vault.settle(c, sigs);
        _settle(_capture(id, AMOUNT, maxTip));
        assertEq(vault.outstanding(), AMOUNT + maxTip);
    }

    function test_settle_settleCapBoundary_countsPriceAndTip() public {
        _ready(20_000_000);
        vm.prank(platform);
        vault.setMaxPerSettle(AMOUNT + 999);
        SettlementVault.Capture memory c = _capture(id, AMOUNT, 1_000);
        bytes[] memory sigs = _attestorSigs(c);
        vm.expectRevert(SettlementVault.ABOVE_SETTLE_CAP.selector);
        vault.settle(c, sigs);
        _settle(_capture(id, AMOUNT, 999));
    }

    function test_settle_outstandingCapBoundary() public {
        _ready(20_000_000);
        bytes32 id2 = _registerReceivable(keccak256("PO-1002"), dueDate);
        _fund(id2);
        _verdict(id2, PASS);
        vm.prank(platform);
        vault.setMaxOutstanding(2 * AMOUNT - 1);
        _settle(_capture(id, AMOUNT, 0));

        SettlementVault.Capture memory c = _capture(id2, AMOUNT, 0);
        bytes[] memory sigs = _attestorSigs(c);
        vm.expectRevert(SettlementVault.ABOVE_OUTSTANDING_CAP.selector);
        vault.settle(c, sigs);

        // One unit of top-up makes room.
        _fundFloat(1);
        vault.settle(c, sigs);
        assertEq(vault.outstanding(), 2 * AMOUNT - 1);
    }

    function test_settle_floatTooLow_boundary() public {
        _wire();
        _ready(0);
        // What must leave: repay 9_800_000 + operator tip 800_000 + lender tip 100_000 + reserveIn 200_000.
        uint256 out = 10_900_000;
        _fundFloat(out - 1);
        SettlementVault.Capture memory c = _capture(id, AMOUNT, 1_000_000);
        bytes[] memory sigs = _attestorSigs(c);
        vm.expectRevert(SettlementVault.FLOAT_TOO_LOW.selector);
        vault.settle(c, sigs);
        _fundFloat(1);
        vault.settle(c, sigs);
        assertEq(vault.available(), 0);
    }

    function test_settle_floatTooLow_unwiredNeedsLess() public {
        _ready(0);
        // Unwired: the reserve part stays, so only 9_800_000 + 800_000 + 100_000 must leave.
        _fundFloat(10_700_000);
        _settle(_capture(id, AMOUNT, 1_000_000));
        assertEq(vault.available(), 0);
        assertEq(vault.revenue(), 300_000, "fee kept 200_000 + reserve tip 100_000");
    }

    function test_settle_quorumRules() public {
        _ready(20_000_000);
        SettlementVault.Capture memory c = _capture(id, AMOUNT, 0);
        bytes32 digest = vault.hashCapture(c);
        bytes[] memory sigs = _sigs(digest, _first(attestorKeys, 1));
        vm.expectRevert(SettlementVault.QUORUM_NOT_MET.selector);
        vault.settle(c, sigs);
        sigs = _sigsDescending(digest, _first(attestorKeys, 2));
        vm.expectRevert(SettlementVault.QUORUM_NOT_MET.selector);
        vault.settle(c, sigs);
        // evaluators are not attestors
        sigs = _sigs(digest, _first(evaluatorKeys, 2));
        vm.expectRevert(SettlementVault.QUORUM_NOT_MET.selector);
        vault.settle(c, sigs);
        // a tampered tip
        SettlementVault.Capture memory t = _capture(id, AMOUNT, 1);
        sigs = _attestorSigs(c);
        vm.expectRevert(SettlementVault.QUORUM_NOT_MET.selector);
        vault.settle(t, sigs);
        // another vault's domain
        SettlementVault other = _newVault(router, FEE_LIMIT, RESERVE_SHARE);
        sigs = _sigs(other.hashCapture(c), _first(attestorKeys, 2));
        vm.expectRevert(SettlementVault.QUORUM_NOT_MET.selector);
        vault.settle(c, sigs);

        _settle(c);
    }

    function test_settle_pausedByGuardian_unpausedByOwnerOnly() public {
        _ready(20_000_000);
        vm.prank(guardian);
        vault.pause();
        SettlementVault.Capture memory c = _capture(id, AMOUNT, 0);
        bytes[] memory sigs = _attestorSigs(c);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        vault.settle(c, sigs);
        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian));
        vault.unpause();
        vm.prank(platform);
        vault.unpause();
        vault.settle(c, sigs);
    }

    function test_hashCapture_isEip712UnderCardSettlementDomain() public view {
        SettlementVault.Capture memory c = _capture(id, AMOUNT, 7);
        (, string memory name, string memory version, uint256 chainId, address verifying,,) = vault.eip712Domain();
        assertEq(name, "CardSettlement");
        assertEq(version, "1");
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256(bytes(name)),
                keccak256(bytes(version)),
                chainId,
                verifying
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(vault.CAPTURE_TYPEHASH(), c.id, c.chargeHash, c.priceUsdc, c.tipUsdc, c.capturedAt, c.vault)
        );
        assertEq(vault.hashCapture(c), keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
    }

    // ------------------------------------------------------------------ tip split edge cases

    function test_settle_lenderTip_threeMakers_lastTakesRemainder() public {
        _wire();
        address makerC = makeAddr("lenderC");
        swapRouter.setAprBps(makerC, 900);
        swapRouter.fund(address(usdc), 3_000_001);
        ICreditFacility.Fill[] memory fills = new ICreditFacility.Fill[](3);
        fills[0] = ICreditFacility.Fill({ order: _order(makerA), amount: 1_000_000, aprBps: APR_A });
        fills[1] = ICreditFacility.Fill({ order: _order(makerB), amount: 1_000_000, aprBps: APR_B });
        fills[2] = ICreditFacility.Fill({ order: _order(makerC), amount: 1_000_001, aprBps: 900 });
        vm.prank(coordinator);
        facility.openAndFund(id, fills, ADVANCE_BPS, LIMIT);
        _verdict(id, PASS);
        _fundFloat(20_000_000);
        (uint256 pa, uint256 fa) = router.dueOf(id, makerA);
        (uint256 pb, uint256 fb) = router.dueOf(id, makerB);
        (uint256 pc, uint256 fc) = router.dueOf(id, makerC);

        // lenderTip = 10% of 100 = 10: floors 10 * 1_000_000 / 3_000_001 = 3 each for A and B; C takes 4.
        _settle(_capture(id, AMOUNT, 100));
        assertEq(usdc.balanceOf(makerA), pa + fa + 3);
        assertEq(usdc.balanceOf(makerB), pb + fb + 3);
        assertEq(usdc.balanceOf(makerC), pc + fc + 4);
    }

    // ------------------------------------------------------------------ fuzz: no USDC created or lost

    struct Bal {
        uint256 vault;
        uint256 lenders;
        uint256 seller;
        uint256 stake;
        uint256 facility;
    }

    function _bal() internal view returns (Bal memory b) {
        b.vault = usdc.balanceOf(address(vault));
        b.lenders = usdc.balanceOf(makerA) + usdc.balanceOf(makerB);
        b.seller = usdc.balanceOf(seller);
        b.stake = usdc.balanceOf(address(stake));
        b.facility = usdc.balanceOf(address(facility));
    }

    /// @dev Any price, tip, fee, reserve share, funding split, lender rate, age and wiring: what leaves the vault
    ///      is exactly `repayAmount + operatorTip + lenderTip + reserveIn` (reserveIn only when wired), the price
    ///      and the tip split without remainder, and every unit that left (plus the facility's undrawn advance)
    ///      lands with the lenders, the seller or the reserve.
    function testFuzz_settle_conservesUsdc(
        uint256 amount,
        uint256 tip,
        uint256 fee,
        uint256 share,
        uint256 fillA,
        uint256 fillB,
        uint256 aprB,
        uint256 elapsed,
        bool wired
    ) public {
        amount = bound(amount, 1_000_000, 40_000_000);
        tip = bound(tip, 0, amount * 3_000 / 10_000);
        fee = bound(fee, 0, 2_000);
        share = bound(share, 0, 10_000);
        uint256 limit = amount * ADVANCE_BPS / 10_000;
        fillA = bound(fillA, 1, limit / 2);
        fillB = bound(fillB, 1, limit - fillA);
        aprB = bound(aprB, APR_A, 5_000);
        elapsed = bound(elapsed, 0, 400 days);

        vault = new SettlementVault(
            router, attestors, verdicts, 2_000, share, CAP_LIMIT, fee, CAP_LIMIT, CAP_LIMIT, platform, guardian
        );
        if (wired) vault.wire(address(stake));
        bytes32 rid = _registerAmount(keccak256("PO-fuzz"), amount);
        swapRouter.setAprBps(makerB, uint16(aprB));
        swapRouter.fund(address(usdc), fillA + fillB);
        ICreditFacility.Fill[] memory fills = new ICreditFacility.Fill[](2);
        fills[0] = ICreditFacility.Fill({ order: _order(makerA), amount: fillA, aprBps: APR_A });
        fills[1] = ICreditFacility.Fill({ order: _order(makerB), amount: fillB, aprBps: uint16(aprB) });
        vm.prank(coordinator);
        facility.openAndFund(rid, fills, ADVANCE_BPS, limit);
        vm.warp(_now() + elapsed);
        _verdict(rid, PASS);
        _fundFloat(amount + tip);

        uint256 due = router.lenderDue(rid);
        uint256 repay = due > amount - amount * fee / 10_000 ? due : amount - amount * fee / 10_000;
        if (repay > amount) repay = amount;
        uint256 feeKept = amount - repay;
        uint256 feeShare = feeKept * share / 10_000;
        uint256 lenderTip = tip * 1_000 / 10_000;
        uint256 reserveTip = tip * 1_000 / 10_000;
        uint256 operatorTip = tip - lenderTip - reserveTip;
        uint256 reserveIn = reserveTip + feeShare;
        uint256 toLenders = due < repay ? due : repay;
        assertEq(repay + feeKept, amount, "price splits exactly");
        assertEq(lenderTip + reserveTip + operatorTip, tip, "tip splits exactly");

        Bal memory b0 = _bal();
        _settle(_capture(rid, amount, tip));
        Bal memory b1 = _bal();

        uint256 out = b0.vault - b1.vault;
        uint256 fromFacility = b0.facility - b1.facility;
        assertEq(out, repay + operatorTip + lenderTip + (wired ? reserveIn : 0), "what leaves the vault");
        assertEq(b1.lenders - b0.lenders, toLenders + lenderTip, "lenders");
        assertEq(b1.seller - b0.seller, repay - toLenders + operatorTip + fromFacility, "seller");
        assertEq(b1.stake - b0.stake, wired ? reserveIn : 0, "reserve");
        assertEq(
            (b1.lenders - b0.lenders) + (b1.seller - b0.seller) + (b1.stake - b0.stake), out + fromFacility, "conserved"
        );
        assertEq(usdc.balanceOf(address(router)), 0);
        assertEq(usdc.allowance(address(vault), address(router)), 0);
        assertEq(usdc.allowance(address(vault), address(stake)), 0);
        assertEq(vault.revenue(), feeKept - feeShare + (wired ? 0 : reserveIn), "revenue");
        assertEq(vault.outstanding(), amount + tip);
        assertEq(b1.vault, vault.revenue(), "float left = what the vault kept");
        assertEq(registry.state(rid) == IReceivableRegistry.State.Repaid, repay >= due, "Repaid iff lenders whole");
    }

    // ------------------------------------------------------------------ helpers

    /// @dev `_registerReceivable` with any amount.
    function _registerAmount(bytes32 buyerRef, uint256 amount) internal returns (bytes32) {
        IReceivableRegistry.ReceivableConfirmation memory c = IReceivableRegistry.ReceivableConfirmation({
            seller: seller,
            buyer: buyer,
            currency: address(usdc),
            amount: amount,
            dueDate: dueDate,
            buyerRef: buyerRef,
            detailsCommitment: keccak256("doc"),
            payTo: address(router),
            nonce: registry.nonces(buyer),
            deadline: uint64(_now() + 1 hours)
        });
        (uint8 v, bytes32 r, bytes32 sg) = vm.sign(buyerPk, registry.hashConfirmation(c));
        return registry.register(c, abi.encodePacked(r, sg, v));
    }

    function _buyerPays(bytes32 rid, uint256 amount) internal {
        usdc.mint(buyer, amount);
        vm.startPrank(buyer);
        usdc.approve(address(router), amount);
        router.repay(rid, amount);
        vm.stopPrank();
    }

    /// @dev A new receivable funded 7.5 USDC by lender A alone at `aprBps`, `elapsed` seconds ago.
    function _expensiveJob(uint16 aprBps, uint256 elapsed, uint256 salt) internal returns (bytes32 rid) {
        rid = _registerReceivable(keccak256(abi.encode("expensive", salt)), uint64(_now() + 30 days));
        swapRouter.setAprBps(makerA, aprBps);
        swapRouter.fund(address(usdc), LIMIT);
        ICreditFacility.Fill[] memory fills = new ICreditFacility.Fill[](1);
        fills[0] = ICreditFacility.Fill({ order: _order(makerA), amount: LIMIT, aprBps: aprBps });
        vm.prank(coordinator);
        facility.openAndFund(rid, fills, ADVANCE_BPS, LIMIT);
        vm.warp(_now() + elapsed);
    }
}

contract SettlementVaultOptionalTest is SettlementVaultBase {
    function _noVerdictVault() internal returns (SettlementVault v) {
        v = new SettlementVault(
            router,
            attestors,
            VerdictRegistry(address(0)),
            FEE_LIMIT,
            RESERVE_SHARE,
            CAP_LIMIT,
            FEE_BPS,
            MAX_PER_SETTLE,
            MAX_OUTSTANDING,
            platform,
            guardian
        );
        vault = v;
    }

    // ---- verdicts optional

    function test_zeroRegistry_isAccepted_settleNeedsNoVerdict() public {
        SettlementVault v = _noVerdictVault();
        assertEq(address(v.VERDICTS()), address(0));
        _fund(id);
        _fundFloat(20_000_000);
        SettlementVault.Capture memory c = _capture(id, AMOUNT, 0);
        _settle(c);
        assertTrue(vault.settled(id));
        assertEq(vault.capturedAt(id), c.capturedAt, "settle records the capture time");
    }

    function test_zeroRegistry_stillChecksStateAndPrice() public {
        _noVerdictVault();
        _fundFloat(20_000_000);
        SettlementVault.Capture memory c = _capture(id, AMOUNT, 0);
        bytes[] memory sigs = _attestorSigs(c);
        vm.expectRevert(SettlementVault.NOT_FINANCED.selector);
        vault.settle(c, sigs);
    }

    function test_nonZeroRegistry_stillNeedsPassAndNoDispute() public {
        _fund(id);
        _fundFloat(20_000_000);
        SettlementVault.Capture memory c = _capture(id, AMOUNT, 0);
        bytes[] memory sigs = _attestorSigs(c);
        vm.expectRevert(SettlementVault.NOT_PASSED.selector);
        vault.settle(c, sigs);
    }

    // ---- noteCapture

    function test_noteCapture_recordsEmits_movesNoMoney_noVerdictNeeded() public {
        _noVerdictVault();
        _fund(id);
        _fundFloat(20_000_000);
        SettlementVault.Capture memory c = _capture(id, AMOUNT, 500_000);
        bytes[] memory sigs = _attestorSigs(c);
        uint256 vaultBal = usdc.balanceOf(address(vault));
        uint256 sellerBal = usdc.balanceOf(seller);
        uint256 debt = router.lenderDue(id);

        vm.expectEmit(true, false, false, true, address(vault));
        emit SettlementVault.CaptureNoted(id, c.chargeHash, AMOUNT, 500_000);
        vm.prank(stranger);
        vault.noteCapture(c, sigs);

        assertEq(vault.capturedAt(id), c.capturedAt);
        assertEq(usdc.balanceOf(address(vault)), vaultBal, "no money moved");
        assertEq(usdc.balanceOf(seller), sellerBal);
        assertEq(router.lenderDue(id), debt, "lenders not repaid");
        assertEq(vault.outstanding(), 0);
        assertFalse(vault.settled(id));
        assertFalse(vault.chargeUsed(c.chargeHash), "the charge is still settleable");
    }

    function test_noteCapture_idempotent_secondCallIsANoOp() public {
        _noVerdictVault();
        _fund(id);
        SettlementVault.Capture memory c = _capture(id, AMOUNT, 0);
        vault.noteCapture(c, _attestorSigs(c));
        vm.warp(_now() + 7 hours);
        vm.recordLogs();
        bytes[] memory none = new bytes[](0);
        vault.noteCapture(c, none);
        assertEq(vm.getRecordedLogs().length, 0, "no event the second time");
        assertEq(vault.capturedAt(id), c.capturedAt);
    }

    function test_noteCapture_quorumRules() public {
        _noVerdictVault();
        _fund(id);
        SettlementVault.Capture memory c = _capture(id, AMOUNT, 0);
        bytes32 digest = vault.hashCapture(c);
        vm.expectRevert(SettlementVault.QUORUM_NOT_MET.selector);
        vault.noteCapture(c, _sigs(digest, _first(attestorKeys, 1)));
        vm.expectRevert(SettlementVault.QUORUM_NOT_MET.selector);
        vault.noteCapture(c, _sigs(digest, _first(evaluatorKeys, 2)));
        SettlementVault.Capture memory t = _capture(id, AMOUNT, 1);
        bytes[] memory good = _attestorSigs(c);
        vm.expectRevert(SettlementVault.QUORUM_NOT_MET.selector);
        vault.noteCapture(t, good);
        assertEq(vault.capturedAt(id), 0);
    }

    function test_noteCapture_sameChecksAsSettle() public {
        _noVerdictVault();
        _fund(id);
        SettlementVault.Capture memory c = _capture(id, AMOUNT, 0);
        c.vault = address(0xBEEF);
        bytes[] memory sigs = _attestorSigs(c);
        vm.expectRevert(SettlementVault.WRONG_VAULT.selector);
        vault.noteCapture(c, sigs);

        c = _capture(id, AMOUNT, 0);
        c.capturedAt = uint64(_now() - 6 hours - 1);
        sigs = _attestorSigs(c);
        vm.expectRevert(SettlementVault.STALE_CAPTURE.selector);
        vault.noteCapture(c, sigs);

        c = _capture(id, AMOUNT + 1, 0);
        sigs = _attestorSigs(c);
        vm.expectRevert(SettlementVault.PRICE_MISMATCH.selector);
        vault.noteCapture(c, sigs);

        c = _capture(id, AMOUNT, AMOUNT);
        sigs = _attestorSigs(c);
        vm.expectRevert(SettlementVault.TIP_TOO_HIGH.selector);
        vault.noteCapture(c, sigs);

        // not financed
        bytes32 other = keccak256("not financed");
        c = _capture(other, AMOUNT, 0);
        sigs = _attestorSigs(c);
        vm.expectRevert();
        vault.noteCapture(c, sigs);
    }

    function test_noteCapture_neverPaused_thenSettleStillWorks() public {
        _ready(20_000_000);
        SettlementVault.Capture memory c = _capture(id, AMOUNT, 0);
        vm.prank(guardian);
        vault.pause();
        vault.noteCapture(c, _attestorSigs(c));
        assertEq(vault.capturedAt(id), c.capturedAt);
        bytes[] memory sigs = _attestorSigs(c);
        vm.expectRevert();
        vault.settle(c, sigs);
        vm.prank(platform);
        vault.unpause();
        vault.settle(c, sigs);
        assertTrue(vault.settled(id));
        assertEq(vault.capturedAt(id), c.capturedAt);
    }

    function test_noteCapture_nonZeroRegistry_needsPassAndNoDispute() public {
        // the base vault has a registry: no verdict, a Fail and a dispute all block the note
        _fund(id);
        SettlementVault.Capture memory c = _capture(id, AMOUNT, 0);
        bytes[] memory sigs = _attestorSigs(c);
        vm.expectRevert(SettlementVault.NOT_PASSED.selector);
        vault.noteCapture(c, sigs);
        _verdict(id, FAIL);
        vm.expectRevert(SettlementVault.NOT_PASSED.selector);
        vault.noteCapture(c, sigs);
        assertEq(vault.capturedAt(id), 0);
    }

    function test_noteCapture_nonZeroRegistry_disputedRevertsPassNotes() public {
        _fund(id);
        _verdict(id, PASS);
        _sellerDisputes(id);
        SettlementVault.Capture memory c = _capture(id, AMOUNT, 0);
        bytes[] memory sigs = _attestorSigs(c);
        vm.expectRevert(SettlementVault.NOT_PASSED.selector);
        vault.noteCapture(c, sigs);
        bytes[] memory ruling = _ruling(id, PASS);
        verdicts.resolve(id, PASS, ruling);
        vault.noteCapture(c, sigs);
        assertEq(vault.capturedAt(id), c.capturedAt);
    }
}
