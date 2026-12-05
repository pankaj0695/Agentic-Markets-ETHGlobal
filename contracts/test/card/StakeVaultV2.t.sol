// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Pausable } from "@openzeppelin/contracts/utils/Pausable.sol";
import { CreditFacilityBase } from "../CreditFacility.t.sol";
import { CardSigners } from "./CardSigners.sol";
import { Guarded } from "../../src/card/Guarded.sol";
import { HoldAttestor } from "../../src/card/HoldAttestor.sol";
import { SettlementVault } from "../../src/card/SettlementVault.sol";
import { SignerSet } from "../../src/card/SignerSet.sol";
import { StakeVaultV2 } from "../../src/card/StakeVaultV2.sol";
import { VerdictRegistry } from "../../src/card/VerdictRegistry.sol";
import { RepaymentRouter } from "../../src/core/RepaymentRouter.sol";
import { ICreditFacility } from "../../src/core/interfaces/ICreditFacility.sol";
import { IReceivableRegistry } from "../../src/core/interfaces/IReceivableRegistry.sol";
import { IKYARegistry } from "../../src/core/interfaces/IKYARegistry.sol";
import { IReceivableCreditNote } from "../../src/core/interfaces/IReceivableCreditNote.sol";
import { MockHtsUsdc } from "../mocks/MockHtsUsdc.sol";

/// @dev The facility suites' registry + facility, the REAL RepaymentRouter, and the real card stack (SignerSets,
///      HoldAttestor, VerdictRegistry, SettlementVault wired to the vault) with a StakeVaultV2 on top. Receivable
///      `id` (seller = the operator) is funded by lenders A 4_000_000 @ 700 bps and B 2_000_000 @ 850 bps;
///      minimum-term dues A 4_023_013, B 2_013_972, total 6_036_985. The 6 USDC advance stays undrawn in the
///      facility, so a cover that makes the lenders whole closes it and refunds 6 USDC to the seller.
///      `_lockV1` registers a job and then revokes the seller's recapture allowance, and `_coverable` voids the
///      job's card hold (no time passes, so the dues stay put): together they replay the v1 suite's numbers.
abstract contract StakeVaultV2Base is CreditFacilityBase, CardSigners {
    uint256 internal constant DELAY = 7 days;
    uint256 internal constant MIN_LOCK = 100_000;
    uint256 internal constant LOCK_BUFFER = 0;
    uint256 internal constant HOLD = 0;
    uint256 internal constant MAX_RESERVE = 5_000_000;
    uint256 internal constant MAX_DEBT = 10_000_000;
    uint256 internal constant CAP_LIMIT = 100_000_000;
    uint256 internal constant DUE_A = 4_023_013;
    uint256 internal constant DUE_B = 2_013_972;
    uint256 internal constant LENDERS_DUE = 6_036_985;
    uint256 internal constant FUNDED = 6_000_000;
    uint256 internal constant HOLD_CAP = 1_000_000_000_000;
    uint8 internal constant PASS = 1;
    uint8 internal constant FAIL = 2;

    address internal vaultOwner = makeAddr("vaultOwner");
    address internal controller = makeAddr("controller");
    address internal guardian = makeAddr("guardian");
    address internal payer = makeAddr("payer");
    address internal treasury = makeAddr("treasury");
    address internal customerRelay = makeAddr("customerRelay");

    RepaymentRouter internal router;
    Key[] internal attestorKeys;
    Key[] internal evaluatorKeys;
    Key[] internal arbiterKeys;
    SignerSet internal attestors;
    SignerSet internal evaluators;
    SignerSet internal arbiters;
    HoldAttestor internal holds;
    VerdictRegistry internal verdicts;
    SettlementVault internal settlement;
    StakeVaultV2 internal vault;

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
        attestors = new SignerSet(_addrs(_first(a, 3)), 2, vaultOwner);
        evaluators = new SignerSet(_addrs(e), 2, vaultOwner);
        arbiters = new SignerSet(_addrs(r), 2, vaultOwner);
        holds = new HoldAttestor(
            attestors,
            IReceivableRegistry(address(registry)),
            HOLD_CAP,
            HOLD_CAP,
            HOLD_CAP,
            HOLD_CAP,
            HOLD_CAP,
            vaultOwner,
            guardian
        );
        verdicts = new VerdictRegistry(
            evaluators,
            arbiters,
            IReceivableRegistry(address(registry)),
            IERC20(address(usdc)),
            1 days,
            3 days,
            1_000_000,
            treasury,
            customerRelay
        );
        settlement = new SettlementVault(
            router, attestors, verdicts, 1_000, 5_000, HOLD_CAP, 200, HOLD_CAP, HOLD_CAP, vaultOwner, guardian
        );
        vault = _newVault(router, DELAY);
        settlement.wire(address(vault));
    }

    // ------------------------------------------------------------------ helpers

    function _newVault(RepaymentRouter r, uint256 delay) internal returns (StakeVaultV2) {
        return new StakeVaultV2(
            r,
            holds,
            attestors,
            verdicts,
            settlement,
            delay,
            MIN_LOCK,
            StakeVaultV2.Hold({ lockBufferBps: LOCK_BUFFER, withdrawHold: HOLD }),
            MAX_RESERVE,
            MAX_DEBT,
            CAP_LIMIT,
            controller,
            vaultOwner,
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

    function _fund(bytes32 rid) internal {
        swapRouter.fund(address(usdc), FILL_A + FILL_B);
        vm.prank(coordinator);
        facility.openAndFund(rid, _fillsBoth(), ADVANCE_BPS, LIMIT);
    }

    /// @dev A new receivable of `seller`, due at `dueDate`, funded like `id`.
    function _job(bytes32 buyerRef) internal returns (bytes32 rid) {
        rid = _registerReceivable(buyerRef, dueDate);
        _fund(rid);
    }

    function _bond(address from, address operator, uint256 amount) internal {
        usdc.mint(from, amount);
        vm.startPrank(from);
        usdc.approve(address(vault), amount);
        vault.bond(operator, amount);
        vm.stopPrank();
    }

    function _fundReserve(uint256 amount) internal {
        usdc.mint(payer, amount);
        vm.startPrank(payer);
        usdc.approve(address(vault), amount);
        vault.fundReserve(amount);
        vm.stopPrank();
    }

    /// @dev Attestors sign an open card hold for `rid` held by `operator`.
    function _attestHold(bytes32 rid, address operator) internal {
        HoldAttestor.Hold memory h = HoldAttestor.Hold({
            id: rid,
            holdHash: keccak256(abi.encode("pi_", rid)),
            cardHash: keccak256(abi.encode("card", rid)),
            operator: operator,
            amount: AMOUNT,
            holdExpiry: uint64(_now() + 30 days),
            deadline: uint64(_now() + 1 hours)
        });
        holds.attest(h, _sigs(holds.hashHold(h), _first(attestorKeys, 2)));
    }

    /// @dev Registers the job with an attested hold and the seller's recapture allowance (the advance). The vault
    ///      locks `min(free stake, advance)` (spec 6.7.2); `amount` is passed as the minimum where it fits.
    function _lock(bytes32 rid, address operator, uint256 amount) internal {
        (address attested,,,,,,) = holds.holdOf(rid);
        if (attested == address(0)) _attestHold(rid, operator);
        uint256 funded = facility.facilityInfo(rid).funded;
        _approveRecapture(operator, funded);
        uint256 free = vault.freeStakeOf(operator);
        uint256 locks = free < funded ? free : funded;
        vm.prank(controller);
        uint256 locked = vault.lock(rid, operator, amount < locks ? amount : locks);
        assertEq(locked, locks, "the vault locks min(free stake, advance)");
    }

    /// @dev `_lock`, then the seller revokes its allowance: no recapture, exactly v1's cover.
    function _lockV1(bytes32 rid, address operator, uint256 amount) internal {
        _lock(rid, operator, amount);
        _approveRecapture(operator, 0);
    }

    function _approveRecapture(address operator, uint256 amount) internal {
        vm.prank(operator);
        usdc.approve(address(vault), amount);
    }

    /// @dev The attestors declare `rid`'s card hold void: the job is coverable at once.
    function _coverable(bytes32 rid) internal {
        (,, bytes32 holdHash,,,,) = holds.holdOf(rid);
        uint64 at = uint64(_now());
        holds.voidHold(rid, at, _sigs(holds.hashVoid(rid, holdHash, at), _first(attestorKeys, 2)));
    }

    /// @dev Bonds exactly `amount` for the seller and locks it on `rid` (with no other free stake, the lock floor
    ///      `min(free stake, advance)` is `amount` itself): the way to build many small locks.
    function _bondAndLock(bytes32 rid, uint256 amount, bool v1) internal {
        _bond(payer, seller, amount);
        if (v1) _lockV1(rid, seller, amount);
        else _lock(rid, seller, amount);
    }

    /// @dev A Pass verdict on `rid` that is Final (its dispute window elapsed undisputed).
    function _finalPass(bytes32 rid) internal {
        _verdict(rid, PASS);
        vm.warp(_now() + 1 days + 1);
    }

    function _cover(bytes32 rid) internal {
        vm.prank(stranger);
        vault.cover(rid);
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

    function _setMaxDebt(uint256 max) internal {
        vm.prank(vaultOwner);
        vault.setMaxDebtPerOperator(max);
    }

    function _setMaxReserve(uint256 max) internal {
        vm.prank(vaultOwner);
        vault.setMaxReservePerCover(max);
    }

    function _buyerPays(bytes32 rid, uint256 amount) internal {
        usdc.mint(buyer, amount);
        vm.startPrank(buyer);
        usdc.approve(address(router), amount);
        router.repay(rid, amount);
        vm.stopPrank();
    }

    function _now() internal view returns (uint256) {
        return vm.getBlockTimestamp();
    }

    function _assertVaultSolvent(address[] memory operators) internal view {
        uint256 stakes;
        for (uint256 i; i < operators.length; ++i) {
            stakes += vault.stakeOf(operators[i]);
        }
        assertEq(usdc.balanceOf(address(vault)), stakes + vault.reserve(), "vault balance != stakes + reserve");
    }

    function _ops(address a) internal pure returns (address[] memory ops) {
        ops = new address[](1);
        ops[0] = a;
    }

    function _notice(bytes32 rid, uint8 status, uint256 amount)
        internal
        view
        returns (StakeVaultV2.ChargebackNotice memory)
    {
        return StakeVaultV2.ChargebackNotice({
            id: rid, status: status, amount: amount, issuedAt: uint64(_now()), vault: address(vault)
        });
    }

    function _noticeSigs(StakeVaultV2.ChargebackNotice memory n) internal view returns (bytes[] memory) {
        return _sigs(vault.hashChargeback(n), _first(attestorKeys, 2));
    }

    function _openChargeback(bytes32 rid, uint256 amount) internal {
        StakeVaultV2.ChargebackNotice memory n = _notice(rid, 1, amount);
        vault.openChargeback(n, _noticeSigs(n));
    }

    function _resolveChargeback(bytes32 rid, uint8 status) internal {
        StakeVaultV2.ChargebackNotice memory n = _notice(rid, status, 0);
        vault.resolveChargeback(n, _noticeSigs(n));
    }
}

/// @notice The v1 `StakeVault` unit suite ported to V2: cover is public once a job is coverable (`_coverable` voids
///         its hold, so no time passes), release needs Repaid, and jobs are locked with `_lockV1` (no recapture).
contract StakeVaultV2PortedTest is StakeVaultV2Base {
    // ------------------------------------------------------------------ constructor, ownership, controller

    function test_constructor_setsImmutables_andAssociates() public {
        assertEq(address(vault.USDC()), address(usdc));
        assertEq(address(vault.ROUTER()), address(router));
        assertEq(address(vault.FACILITY()), address(facility));
        assertEq(address(vault.REGISTRY()), address(registry));
        assertEq(address(vault.HOLDS()), address(holds));
        assertEq(address(vault.ATTESTORS()), address(attestors));
        assertEq(address(vault.VERDICTS()), address(verdicts));
        assertEq(address(vault.SETTLEMENT()), address(settlement));
        assertEq(vault.COVER_GRACE(), 1 days);
        assertEq(vault.WITHDRAW_DELAY(), DELAY);
        assertEq(vault.MIN_LOCK(), MIN_LOCK);
        assertEq(vault.MAX_LOCKS_PER_OPERATOR(), 32);
        assertEq(vault.maxReservePerCover(), MAX_RESERVE);
        assertEq(vault.maxDebtPerOperator(), MAX_DEBT);
        assertEq(vault.RESERVE_CAP_LIMIT(), CAP_LIMIT);
        assertEq(vault.owner(), vaultOwner);
        assertEq(vault.controller(), controller);
        assertEq(vault.guardian(), guardian);
        assertEq(
            vault.CHARGEBACK_TYPEHASH(),
            keccak256("ChargebackNotice(bytes32 id,uint8 status,uint256 amount,uint64 issuedAt,address vault)")
        );

        MockHtsUsdc hts = new MockHtsUsdc();
        RepaymentRouter htsRouter = _routerFor(address(hts));
        StakeVaultV2 v = _newVault(htsRouter, DELAY);
        assertTrue(hts.associated(address(v)), "vault associated with HTS USDC");
        hts.setAssociateResponseCode(194);
        _newVault(htsRouter, DELAY);
        hts.setAssociateResponseCode(21);
        vm.expectRevert(abi.encodeWithSelector(StakeVaultV2.ASSOCIATION_FAILED.selector, 21));
        _newVault(htsRouter, DELAY);
    }

    function test_constructor_emitsControllerSet() public {
        vm.expectEmit(true, true, false, true);
        emit StakeVaultV2.ControllerSet(address(0), controller);
        _newVault(router, DELAY);
    }

    function test_constructor_withdrawDelayBounds() public {
        _newVault(router, 1 days);
        _newVault(router, 30 days);
        vm.expectRevert(abi.encodeWithSelector(StakeVaultV2.BAD_WITHDRAW_DELAY.selector, 1 days - 1));
        _newVault(router, 1 days - 1);
        vm.expectRevert(abi.encodeWithSelector(StakeVaultV2.BAD_WITHDRAW_DELAY.selector, 30 days + 1));
        _newVault(router, 30 days + 1);
    }

    function test_constructor_revertsZeroAddresses() public {
        vm.expectRevert(StakeVaultV2.ZERO_ADDRESS.selector);
        new StakeVaultV2(
            RepaymentRouter(address(0)),
            holds,
            attestors,
            verdicts,
            settlement,
            DELAY,
            MIN_LOCK,
            StakeVaultV2.Hold({ lockBufferBps: LOCK_BUFFER, withdrawHold: HOLD }),
            MAX_RESERVE,
            MAX_DEBT,
            CAP_LIMIT,
            controller,
            vaultOwner,
            guardian
        );
        vm.expectRevert(StakeVaultV2.ZERO_ADDRESS.selector);
        new StakeVaultV2(
            router,
            HoldAttestor(address(0)),
            attestors,
            verdicts,
            settlement,
            DELAY,
            MIN_LOCK,
            StakeVaultV2.Hold({ lockBufferBps: LOCK_BUFFER, withdrawHold: HOLD }),
            MAX_RESERVE,
            MAX_DEBT,
            CAP_LIMIT,
            controller,
            vaultOwner,
            guardian
        );
        vm.expectRevert(StakeVaultV2.ZERO_ADDRESS.selector);
        new StakeVaultV2(
            router,
            holds,
            SignerSet(address(0)),
            verdicts,
            settlement,
            DELAY,
            MIN_LOCK,
            StakeVaultV2.Hold({ lockBufferBps: LOCK_BUFFER, withdrawHold: HOLD }),
            MAX_RESERVE,
            MAX_DEBT,
            CAP_LIMIT,
            controller,
            vaultOwner,
            guardian
        );
        vm.expectRevert(StakeVaultV2.ZERO_ADDRESS.selector);
        new StakeVaultV2(
            router,
            holds,
            attestors,
            verdicts,
            SettlementVault(address(0)),
            DELAY,
            MIN_LOCK,
            StakeVaultV2.Hold({ lockBufferBps: LOCK_BUFFER, withdrawHold: HOLD }),
            MAX_RESERVE,
            MAX_DEBT,
            CAP_LIMIT,
            controller,
            vaultOwner,
            guardian
        );
        vm.expectRevert(StakeVaultV2.ZERO_ADDRESS.selector);
        new StakeVaultV2(
            router,
            holds,
            attestors,
            verdicts,
            settlement,
            DELAY,
            MIN_LOCK,
            StakeVaultV2.Hold({ lockBufferBps: LOCK_BUFFER, withdrawHold: HOLD }),
            MAX_RESERVE,
            MAX_DEBT,
            CAP_LIMIT,
            address(0),
            vaultOwner,
            guardian
        );
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new StakeVaultV2(
            router,
            holds,
            attestors,
            verdicts,
            settlement,
            DELAY,
            MIN_LOCK,
            StakeVaultV2.Hold({ lockBufferBps: LOCK_BUFFER, withdrawHold: HOLD }),
            MAX_RESERVE,
            MAX_DEBT,
            CAP_LIMIT,
            controller,
            address(0),
            guardian
        );
    }

    function test_setController_ownerOnly_emits_rejectsZero() public {
        address next = makeAddr("nextController");
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        vault.setController(next);
        vm.prank(controller);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, controller));
        vault.setController(next);
        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian));
        vault.setController(next);
        vm.prank(vaultOwner);
        vm.expectRevert(StakeVaultV2.ZERO_ADDRESS.selector);
        vault.setController(address(0));

        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.ControllerSet(controller, next);
        vm.prank(vaultOwner);
        vault.setController(next);
        assertEq(vault.controller(), next);
    }

    function test_ownership_isTwoStep() public {
        address next = makeAddr("nextOwner");
        vm.prank(vaultOwner);
        vault.transferOwnership(next);
        assertEq(vault.owner(), vaultOwner, "owner unchanged until accepted");
        assertEq(vault.pendingOwner(), next);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        vault.acceptOwnership();
        vm.prank(next);
        vault.acceptOwnership();
        assertEq(vault.owner(), next);
    }

    function test_renounceOwnership_reverts() public {
        vm.prank(vaultOwner);
        vm.expectRevert(Guarded.RENOUNCE_DISABLED.selector);
        vault.renounceOwnership();
        assertEq(vault.owner(), vaultOwner);
    }

    function test_setMaxReservePerCover_ownerOnly_emits() public {
        vm.prank(controller);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, controller));
        vault.setMaxReservePerCover(1);
        vm.expectEmit(false, false, false, true, address(vault));
        emit StakeVaultV2.MaxReservePerCoverSet(MAX_RESERVE, 1_000_000);
        _setMaxReserve(1_000_000);
        assertEq(vault.maxReservePerCover(), 1_000_000);
    }

    function test_setMaxDebtPerOperator_ownerOnly_emits() public {
        vm.prank(controller);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, controller));
        vault.setMaxDebtPerOperator(1);
        vm.expectEmit(false, false, false, true, address(vault));
        emit StakeVaultV2.MaxDebtPerOperatorSet(MAX_DEBT, 3_000_000);
        _setMaxDebt(3_000_000);
        assertEq(vault.maxDebtPerOperator(), 3_000_000);
    }

    function test_reserveCaps_neverAboveTheHardLimit() public {
        vm.startPrank(vaultOwner);
        vault.setMaxReservePerCover(CAP_LIMIT);
        vault.setMaxDebtPerOperator(CAP_LIMIT);
        vm.expectRevert(abi.encodeWithSelector(StakeVaultV2.ABOVE_CAP_LIMIT.selector, CAP_LIMIT + 1, CAP_LIMIT));
        vault.setMaxReservePerCover(CAP_LIMIT + 1);
        vm.expectRevert(abi.encodeWithSelector(StakeVaultV2.ABOVE_CAP_LIMIT.selector, CAP_LIMIT + 1, CAP_LIMIT));
        vault.setMaxDebtPerOperator(CAP_LIMIT + 1);
        vm.stopPrank();
        assertEq(vault.maxReservePerCover(), CAP_LIMIT);
        assertEq(vault.maxDebtPerOperator(), CAP_LIMIT);
    }

    // ------------------------------------------------------------------ stake: bond and withdraw

    function test_bond_anyonePaysForOperator_emits() public {
        usdc.mint(payer, 5_000_000);
        vm.startPrank(payer);
        usdc.approve(address(vault), 5_000_000);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.Bonded(seller, payer, 3_000_000);
        vault.bond(seller, 3_000_000);
        vault.bond(seller, 2_000_000);
        vm.stopPrank();
        assertEq(vault.stakeOf(seller), 5_000_000);
        assertEq(vault.freeStakeOf(seller), 5_000_000);
        assertEq(usdc.balanceOf(address(vault)), 5_000_000);
    }

    function test_bond_revertsZeroAmountAndZeroOperator() public {
        vm.prank(payer);
        vm.expectRevert(StakeVaultV2.ZERO_AMOUNT.selector);
        vault.bond(seller, 0);
        vm.prank(payer);
        vm.expectRevert(StakeVaultV2.ZERO_ADDRESS.selector);
        vault.bond(address(0), 1);
    }

    function test_requestWithdraw_tooEarly_thenWithdrawAfterDelay() public {
        _bond(payer, seller, 5_000_000);
        uint256 availableAt = _now() + DELAY;
        vm.expectEmit(true, false, false, true, address(vault));
        emit StakeVaultV2.WithdrawRequested(seller, 2_000_000, availableAt);
        vm.prank(seller);
        vault.requestWithdraw(2_000_000);

        vm.warp(availableAt - 1);
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(StakeVaultV2.WITHDRAW_TOO_EARLY.selector, availableAt));
        vault.withdraw();

        vm.warp(availableAt);
        vm.expectEmit(true, false, false, true, address(vault));
        emit StakeVaultV2.Withdrawn(seller, 2_000_000);
        vm.prank(seller);
        vault.withdraw();
        assertEq(usdc.balanceOf(seller), 2_000_000);
        assertEq(vault.stakeOf(seller), 3_000_000);
        vm.prank(seller);
        vm.expectRevert(StakeVaultV2.NO_WITHDRAW_REQUEST.selector);
        vault.withdraw();
    }

    function test_requestWithdraw_reverts_zeroOrAboveFree() public {
        _bond(payer, seller, 5_000_000);
        vm.startPrank(seller);
        vm.expectRevert(StakeVaultV2.ZERO_AMOUNT.selector);
        vault.requestWithdraw(0);
        vm.expectRevert(abi.encodeWithSelector(StakeVaultV2.INSUFFICIENT_FREE_STAKE.selector, 5_000_001, 5_000_000));
        vault.requestWithdraw(5_000_001);
        vm.stopPrank();
    }

    function test_cancelWithdraw_clearsRequest() public {
        _bond(payer, seller, 5_000_000);
        vm.prank(seller);
        vault.requestWithdraw(2_000_000);
        vm.expectEmit(true, false, false, true, address(vault));
        emit StakeVaultV2.WithdrawCancelled(seller);
        vm.prank(seller);
        vault.cancelWithdraw();
        vm.warp(_now() + DELAY);
        vm.prank(seller);
        vm.expectRevert(StakeVaultV2.NO_WITHDRAW_REQUEST.selector);
        vault.withdraw();
        vm.prank(seller);
        vm.expectRevert(StakeVaultV2.NO_WITHDRAW_REQUEST.selector);
        vault.cancelWithdraw();
    }

    function test_requestWithdraw_replacesRequest_andRestartsClock() public {
        _bond(payer, seller, 5_000_000);
        vm.prank(seller);
        vault.requestWithdraw(1_000_000);
        uint256 t0 = _now();
        uint256 replacedAt = t0 + DELAY - 1 hours;
        vm.warp(replacedAt);
        vm.prank(seller);
        vault.requestWithdraw(4_000_000);
        uint256 availableAt = replacedAt + DELAY;
        vm.warp(t0 + DELAY);
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(StakeVaultV2.WITHDRAW_TOO_EARLY.selector, availableAt));
        vault.withdraw();
        vm.warp(availableAt);
        vm.prank(seller);
        vault.withdraw();
        assertEq(usdc.balanceOf(seller), 4_000_000);
        assertEq(vault.stakeOf(seller), 1_000_000);
    }

    // ------------------------------------------------------------------ locks
    function test_lock_controllerOnly_emits_andReservesFreeStake() public {
        _fund(id);
        _bond(payer, seller, 8_000_000);
        _attestHold(id, seller);
        _approveRecapture(seller, FUNDED);

        vm.prank(stranger);
        vm.expectRevert(StakeVaultV2.NOT_CONTROLLER.selector);
        vault.lock(id, seller, FUNDED);
        vm.prank(vaultOwner);
        vm.expectRevert(StakeVaultV2.NOT_CONTROLLER.selector);
        vault.lock(id, seller, FUNDED);
        vm.prank(guardian);
        vm.expectRevert(StakeVaultV2.NOT_CONTROLLER.selector);
        vault.lock(id, seller, FUNDED);
        vm.prank(seller);
        vm.expectRevert(StakeVaultV2.NOT_CONTROLLER.selector);
        vault.lock(id, seller, FUNDED);

        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.Locked(id, seller, FUNDED);
        vm.prank(controller);
        vault.lock(id, seller, FUNDED);

        (address op, uint256 amount) = vault.lockOf(id);
        assertEq(op, seller);
        assertEq(amount, FUNDED);
        assertEq(vault.jobOperator(id), seller);
        assertEq(vault.lockedOf(seller), FUNDED);
        assertEq(vault.lockCountOf(seller), 1);
        assertEq(vault.freeStakeOf(seller), 2_000_000);
    }

    function test_lock_onePerId_amountIsComputed_minAmountEnforced() public {
        _fund(id);
        bytes32 id2 = _job(keccak256("PO-1002"));
        _bond(payer, seller, 8_000_000);
        _lock(id, seller, FUNDED);
        _attestHold(id2, seller);

        vm.startPrank(controller);
        vm.expectRevert(abi.encodeWithSelector(StakeVaultV2.LOCK_EXISTS.selector, id));
        vault.lock(id, seller, MIN_LOCK);
        vm.expectRevert(abi.encodeWithSelector(StakeVaultV2.LOCK_TOO_SMALL.selector, 2_000_000, 2_000_001));
        vault.lock(id2, seller, 2_000_001);
        vm.expectRevert(StakeVaultV2.ZERO_ADDRESS.selector);
        vault.lock(id2, address(0), MIN_LOCK);
        assertEq(vault.lock(id2, seller, 0), 2_000_000, "minAmount 0: MIN_LOCK is the only floor");
        vm.stopPrank();
        assertEq(vault.lockedOf(seller), 8_000_000);
        assertEq(vault.freeStakeOf(seller), 0);
    }

    function test_lock_bindsToAFinancedReceivableOfTheSeller() public {
        address other = makeAddr("otherOperator");
        _bond(payer, seller, 5_000_000);
        _bond(payer, other, 5_000_000);

        vm.startPrank(controller);
        vm.expectRevert(StakeVaultV2.NOT_FINANCED.selector);
        vault.lock(id, seller, MIN_LOCK);
        vm.expectRevert(StakeVaultV2.NOT_FINANCED.selector);
        vault.lock(keccak256("job-without-receivable"), seller, MIN_LOCK);
        vm.stopPrank();

        _fund(id);
        vm.prank(controller);
        vm.expectRevert(StakeVaultV2.NOT_SELLER.selector);
        vault.lock(id, other, MIN_LOCK);

        _buyerPays(id, AMOUNT);
        vm.prank(controller);
        vm.expectRevert(StakeVaultV2.NOT_FINANCED.selector);
        vault.lock(id, seller, MIN_LOCK);

        bytes32 id2 = _job(keccak256("PO-1002"));
        vm.warp(uint256(dueDate) + 7 days);
        facility.markOverdue(id2);
        vm.prank(controller);
        vm.expectRevert(StakeVaultV2.NOT_FINANCED.selector);
        vault.lock(id2, seller, MIN_LOCK);
    }

    function test_lock_capsOpenLocksPerOperator() public {
        for (uint256 i; i < 32; ++i) {
            _bondAndLock(_job(bytes32(i + 1)), MIN_LOCK, false);
        }
        assertEq(vault.lockCountOf(seller), 32);
        bytes32 extra = _job(keccak256("one-too-many"));
        _bond(payer, seller, MIN_LOCK);
        _attestHold(extra, seller);
        vm.prank(controller);
        vm.expectRevert(StakeVaultV2.TOO_MANY_LOCKS.selector);
        vault.lock(extra, seller, MIN_LOCK);
    }

    function test_lock_blocksWithdrawalOfLockedStake() public {
        _fund(id);
        _bond(payer, seller, 8_000_000);
        _lock(id, seller, FUNDED);
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(StakeVaultV2.INSUFFICIENT_FREE_STAKE.selector, 2_000_001, 2_000_000));
        vault.requestWithdraw(2_000_001);
    }

    function test_maturedRequest_paysOnlyFreePart() public {
        _fund(id);
        _bond(payer, seller, 8_000_000);
        vm.prank(seller);
        vault.requestWithdraw(4_000_000);
        _lock(id, seller, FUNDED);
        vm.warp(_now() + DELAY);
        vm.expectEmit(true, false, false, true, address(vault));
        emit StakeVaultV2.Withdrawn(seller, 2_000_000);
        vm.prank(seller);
        vault.withdraw();
        assertEq(vault.stakeOf(seller), FUNDED);
        (uint256 amount,) = vault.withdrawRequestOf(seller);
        assertEq(amount, 0, "request cleared even though only part was paid");
    }

    function test_withdraw_revertsWhenEverythingIsLocked_untilRepaidAndReleased() public {
        _fund(id);
        _bond(payer, seller, 5_000_000);
        vm.prank(seller);
        vault.requestWithdraw(5_000_000);
        _lock(id, seller, 5_000_000);
        vm.warp(_now() + DELAY);
        vm.prank(seller);
        vm.expectRevert(StakeVaultV2.NOTHING_TO_WITHDRAW.selector);
        vault.withdraw();

        _buyerPays(id, AMOUNT);
        vm.prank(stranger);
        vault.release(id);
        uint256 before = usdc.balanceOf(seller);
        vm.prank(seller);
        vault.withdraw();
        assertEq(usdc.balanceOf(seller) - before, 5_000_000);
        assertEq(vault.stakeOf(seller), 0);
    }

    /// @dev V2: no controller privilege; release only once Repaid, by anyone.
    function test_release_onlyOnceRepaid_byAnyone_notEvenController() public {
        _fund(id);
        _bond(payer, seller, 5_000_000);
        _lock(id, seller, 3_000_000);

        vm.prank(controller);
        vm.expectRevert(StakeVaultV2.NOT_RELEASABLE.selector);
        vault.release(id);
        vm.prank(vaultOwner);
        vm.expectRevert(StakeVaultV2.NOT_RELEASABLE.selector);
        vault.release(id);

        _buyerPays(id, 1_000_000);
        vm.prank(stranger);
        vm.expectRevert(StakeVaultV2.NOT_RELEASABLE.selector);
        vault.release(id);

        _buyerPays(id, router.lenderDue(id));
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.Released(id, seller, 5_000_000);
        vm.prank(stranger);
        vault.release(id);
        assertEq(vault.lockedOf(seller), 0);
        assertEq(vault.jobOperator(id), seller, "the job's operator is remembered after release");
    }

    function test_release_revertsNoLock() public {
        vm.expectRevert(abi.encodeWithSelector(StakeVaultV2.NO_LOCK.selector, id));
        vault.release(id);
    }

    // ------------------------------------------------------------------ reserve

    function test_fundReserve_anyone_emits_rejectsZero() public {
        usdc.mint(payer, 2_000_000);
        vm.startPrank(payer);
        usdc.approve(address(vault), 2_000_000);
        vm.expectEmit(true, false, false, true, address(vault));
        emit StakeVaultV2.ReserveFunded(payer, 2_000_000);
        vault.fundReserve(2_000_000);
        vm.expectRevert(StakeVaultV2.ZERO_AMOUNT.selector);
        vault.fundReserve(0);
        vm.stopPrank();
        assertEq(vault.reserve(), 2_000_000);
        assertEq(vault.stakeOf(payer), 0);
    }

    // ------------------------------------------------------------------ cover: only registered jobs

    function test_poc_reserveDrainOnUnlockedReceivable_reverts() public {
        _fund(id);
        _fundReserve(10_000_000);
        vm.warp(uint256(dueDate) + 7 days);
        facility.markOverdue(id);
        vm.prank(seller);
        vm.expectRevert(StakeVaultV2.NOT_LOCKED.selector);
        vault.cover(id);
        vm.prank(stranger);
        vm.expectRevert(StakeVaultV2.NOT_LOCKED.selector);
        vault.cover(id);
        assertEq(vault.reserve(), 10_000_000);
    }

    function test_cover_unregisteredId_previewPaysNothing() public {
        _fund(id);
        _bond(payer, seller, 7_000_000);
        _fundReserve(10_000_000);
        vm.prank(controller);
        vm.expectRevert(StakeVaultV2.NOT_LOCKED.selector);
        vault.cover(id);
        (uint256 owed, uint256 fromStake, uint256 fromReserve, uint256 loss) = vault.previewCover(id);
        assertEq(owed, LENDERS_DUE);
        assertEq(fromStake, 0);
        assertEq(fromReserve, 0);
        assertEq(loss, LENDERS_DUE);
    }

    // ------------------------------------------------------------------ cover: waterfall

    function test_cover_inFullFromStake_lendersWhole_receivableRepaid() public {
        _fund(id);
        _bond(payer, seller, 7_000_000);
        _lockV1(id, seller, 3_000_000);
        _fundReserve(1_000_000);
        _coverable(id);

        (uint256 owed, uint256 fromStake, uint256 fromReserve, uint256 loss) = vault.previewCover(id);
        assertEq(owed, LENDERS_DUE);
        assertEq(fromStake, LENDERS_DUE);
        assertEq(fromReserve, 0);
        assertEq(loss, 0);

        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.LockReduced(id, seller, 0);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.Covered(id, seller, LENDERS_DUE, LENDERS_DUE, 0, 0);
        vm.expectEmit(true, true, false, true, address(router));
        emit RepaymentRouter.Repaid(id, address(vault), LENDERS_DUE, LENDERS_DUE, 0);
        _cover(id);

        assertEq(usdc.balanceOf(makerA), DUE_A);
        assertEq(usdc.balanceOf(makerB), DUE_B);
        assertEq(uint8(registry.state(id)), uint8(IReceivableRegistry.State.Repaid));
        assertEq(facility.facilityInfo(id).status, STATUS_CLOSED);
        assertEq(usdc.balanceOf(seller), FUNDED, "allowance revoked: the seller keeps the undrawn advance (v1)");
        (address op, uint256 amount) = vault.lockOf(id);
        assertEq(op, seller);
        assertEq(amount, 0);
        assertEq(vault.lockedOf(seller), 0);
        assertEq(vault.stakeOf(seller), 7_000_000 - LENDERS_DUE);
        assertEq(vault.reserve(), 1_000_000);
        assertEq(vault.debtOf(seller), 0);
        assertEq(usdc.allowance(address(vault), address(router)), 0);
        _assertVaultSolvent(_ops(seller));

        vm.expectRevert(StakeVaultV2.NOTHING_OWED.selector);
        _cover(id);
        vm.prank(stranger);
        vault.release(id);
    }

    function test_cover_fromStakeThenReserve_recordsDebt() public {
        _fund(id);
        _bond(payer, seller, 4_000_000);
        _lockV1(id, seller, 1_000_000);
        _fundReserve(5_000_000);
        _coverable(id);

        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.DebtRecorded(seller, id, 2_036_985);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.Covered(id, seller, LENDERS_DUE, 4_000_000, 2_036_985, 0);
        _cover(id);

        assertEq(usdc.balanceOf(makerA), DUE_A);
        assertEq(usdc.balanceOf(makerB), DUE_B);
        assertEq(vault.stakeOf(seller), 0);
        assertEq(vault.reserve(), 5_000_000 - 2_036_985);
        assertEq(vault.debtOf(seller), 2_036_985);
        assertEq(vault.reserveUsedOf(id), 2_036_985);
        _assertVaultSolvent(_ops(seller));
    }

    function test_cover_reserveCapBinds_restIsLenderLoss_andRepeatingDoesNotDrain() public {
        _fund(id);
        _bond(payer, seller, 2_000_000);
        _lockV1(id, seller, 1_000_000);
        _fundReserve(10_000_000);
        _setMaxReserve(1_000_000);
        _coverable(id);

        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.Covered(id, seller, LENDERS_DUE, 2_000_000, 1_000_000, 3_036_985);
        _cover(id);
        assertEq(vault.reserve(), 9_000_000);

        vm.expectRevert(StakeVaultV2.NOTHING_TO_PAY.selector);
        _cover(id);

        _setMaxReserve(2_000_000);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.Covered(id, seller, 3_036_985, 0, 1_000_000, 2_036_985);
        _cover(id);
        assertEq(vault.reserve(), 8_000_000);
        assertEq(vault.debtOf(seller), 2_000_000);
        assertEq(router.lenderDue(id), 2_036_985);
        _assertVaultSolvent(_ops(seller));
    }

    function test_cover_shortfall_proRata_notRepaid_thenTopUpFinishes() public {
        _fund(id);
        _bond(payer, seller, 2_000_000);
        _lockV1(id, seller, 1_000_000);
        _fundReserve(1_000_000);
        _coverable(id);

        _cover(id);
        assertEq(usdc.balanceOf(makerA), 1_999_183);
        assertEq(usdc.balanceOf(makerB), 1_000_817);
        assertEq(uint8(registry.state(id)), uint8(IReceivableRegistry.State.Financed));
        assertEq(router.lenderDue(id), 3_036_985);
        assertEq(vault.debtOf(seller), 1_000_000);

        vm.expectRevert(StakeVaultV2.NOTHING_TO_PAY.selector);
        _cover(id);

        _bond(payer, seller, 4_000_000);
        assertEq(vault.debtOf(seller), 0);
        assertEq(vault.reserve(), 1_000_000);
        assertEq(vault.stakeOf(seller), 3_000_000);

        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.Covered(id, seller, 3_036_985, 3_000_000, 36_985, 0);
        _cover(id);
        assertEq(uint8(registry.state(id)), uint8(IReceivableRegistry.State.Repaid));
        assertEq(vault.debtOf(seller), 36_985);
        _assertVaultSolvent(_ops(seller));
    }

    // ------------------------------------------------------------------ cover: after-effects

    function test_cover_stakeOnly_thenBuyerLatePaymentGoesToSeller() public {
        _fund(id);
        _bond(payer, seller, 7_000_000);
        _lockV1(id, seller, 1_000_000);
        _coverable(id);
        _cover(id);
        uint256 sellerBefore = usdc.balanceOf(seller);
        uint256 lendersBefore = usdc.balanceOf(makerA) + usdc.balanceOf(makerB);
        _buyerPays(id, AMOUNT);
        assertEq(usdc.balanceOf(seller), sellerBefore + AMOUNT);
        assertEq(usdc.balanceOf(makerA) + usdc.balanceOf(makerB), lendersBefore, "lenders not paid twice");
    }

    function test_cover_reservePaid_debtBlocksSellerUntilRepaid() public {
        _fund(id);
        bytes32 id2 = _job(keccak256("PO-1002"));
        _bond(payer, seller, 1_000_000);
        _lockV1(id, seller, 1_000_000);
        _attestHold(id2, seller);
        _fundReserve(10_000_000);
        _setMaxReserve(10_000_000);
        _coverable(id);
        _cover(id);
        uint256 fromReserve = LENDERS_DUE - 1_000_000;
        assertEq(vault.debtOf(seller), fromReserve);

        _approveRecapture(seller, FUNDED);
        vm.prank(controller);
        vm.expectRevert(abi.encodeWithSelector(StakeVaultV2.HAS_DEBT.selector, fromReserve));
        vault.lock(id2, seller, MIN_LOCK);
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(StakeVaultV2.HAS_DEBT.selector, fromReserve));
        vault.requestWithdraw(1);
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(StakeVaultV2.HAS_DEBT.selector, fromReserve));
        vault.withdraw();

        _bond(payer, seller, 6_000_000);
        assertEq(vault.debtOf(seller), 0);
        assertEq(vault.reserve(), 10_000_000, "reserve made whole");
        vm.prank(controller);
        vault.lock(id2, seller, 6_000_000 - fromReserve);
        _assertVaultSolvent(_ops(seller));
    }

    function test_cover_trimsPendingWithdrawalRequest() public {
        _fund(id);
        _bond(payer, seller, 7_000_000);
        vm.prank(seller);
        vault.requestWithdraw(6_500_000);
        (, uint256 availableAt) = vault.withdrawRequestOf(seller);
        _lockV1(id, seller, FUNDED);
        _coverable(id);
        vm.expectEmit(true, false, false, true, address(vault));
        emit StakeVaultV2.WithdrawTrimmed(seller, 7_000_000 - LENDERS_DUE);
        _cover(id);
        (uint256 amount, uint256 at) = vault.withdrawRequestOf(seller);
        assertEq(amount, 7_000_000 - LENDERS_DUE);
        assertEq(at, availableAt);
    }

    function test_cover_eatingWholeStake_deletesWithdrawalRequest() public {
        _fund(id);
        _bond(payer, seller, 3_000_000);
        vm.prank(seller);
        vault.requestWithdraw(2_000_000);
        _lockV1(id, seller, 3_000_000);
        _coverable(id);
        vm.expectEmit(true, false, false, true, address(vault));
        emit StakeVaultV2.WithdrawTrimmed(seller, 0);
        _cover(id);
        (uint256 amount, uint256 at) = vault.withdrawRequestOf(seller);
        assertEq(amount, 0);
        assertEq(at, 0);
    }

    /// @dev Three locks (6, 6 and 1 USDC of 13 USDC); the cover of the first leaves 6_963_015 of stake against 7
    ///      USDC of other locks. Taking `id` out of the list (swap and pop) leaves [job3, job2]; trimming starts at
    ///      the end: job2 shrinks by the 36_985 excess.
    function test_cover_shrinksOperatorsOtherLocks_toRemainingStake() public {
        _fund(id);
        bytes32 job2 = _job(keccak256("PO-1002"));
        bytes32 job3 = _job(keccak256("PO-1003"));
        _bond(payer, seller, 13_000_000);
        _lockV1(id, seller, FUNDED);
        _lockV1(job2, seller, FUNDED);
        _lockV1(job3, seller, 1_000_000);
        _coverable(id);

        uint256 left = 13_000_000 - LENDERS_DUE;
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.LockReduced(job2, seller, left - 1_000_000);
        _cover(id);

        assertEq(vault.stakeOf(seller), left);
        assertEq(vault.lockedOf(seller), left, "locked never above stake");
        assertEq(vault.lockCountOf(seller), 2);
        (, uint256 a2) = vault.lockOf(job2);
        (, uint256 a3) = vault.lockOf(job3);
        assertEq(a2, left - 1_000_000);
        assertEq(a3, 1_000_000);

        _buyerPays(job3, AMOUNT);
        vault.release(job3);
        _coverable(job2);
        _cover(job2);
        assertEq(vault.stakeOf(seller), left - LENDERS_DUE);
        assertEq(router.lenderDue(job2), 0);
        assertEq(vault.lockedOf(seller), 0);
    }

    function test_cover_revertsNothingOwed_afterBuyerRepaidInFull() public {
        _fund(id);
        _bond(payer, seller, 7_000_000);
        _lockV1(id, seller, 1_000_000);
        _buyerPays(id, AMOUNT);
        _coverable(id);
        vm.expectRevert(StakeVaultV2.NOTHING_OWED.selector);
        _cover(id);
    }

    /// @dev The worst case for `_fitToStake`: 31 small locks registered first, the covered job's lock last, and a
    ///      cover that wipes the whole stake and empties the 31 others.
    function test_cover_gas_with32OtherLocks_staysUnder3M() public {
        _fund(id);
        for (uint256 i; i < 31; ++i) {
            _bondAndLock(_job(bytes32(i + 1)), MIN_LOCK, false);
        }
        _bondAndLock(id, MIN_LOCK, false);
        assertEq(vault.lockCountOf(seller), 32);
        _coverable(id);
        vm.prank(stranger);
        uint256 before = gasleft();
        vault.cover(id);
        uint256 used = before - gasleft();
        emit log_named_uint("cover gas with 31 other locks emptied", used);
        assertEq(vault.lockCountOf(seller), 0);
        assertLt(used, 3_000_000, "cover gas at the lock cap");
    }

    // ------------------------------------------------------------------ cover: per-operator reserve ceiling

    function test_poc_debtorDrawsReserveOnOtherJobs_stopsAtCeiling() public {
        _fund(id);
        bytes32 id2 = _job(keccak256("PO-1002"));
        bytes32 id3 = _job(keccak256("PO-1003"));
        _bondAndLock(id, MIN_LOCK, true);
        _bondAndLock(id2, MIN_LOCK, true);
        _bondAndLock(id3, MIN_LOCK, true);
        _fundReserve(50_000_000);
        _setMaxDebt(8_000_000);
        vm.warp(uint256(dueDate) + 7 days);
        facility.markOverdue(id);
        facility.markOverdue(id2);
        facility.markOverdue(id3);

        _cover(id);
        assertEq(vault.debtOf(seller), MAX_RESERVE);
        (,, uint256 fromReserve,) = vault.previewCover(id2);
        assertEq(fromReserve, 8_000_000 - MAX_RESERVE);
        _cover(id2);
        assertEq(vault.debtOf(seller), 8_000_000);
        vm.expectRevert(StakeVaultV2.NOTHING_TO_PAY.selector);
        _cover(id3);
        assertEq(vault.reserve(), 50_000_000 - 8_000_000);
        _assertVaultSolvent(_ops(seller));
    }

    function test_poc_manyZeroAmountRegistrations_reserveBoundedByCeiling() public {
        bytes32[] memory jobs = new bytes32[](40);
        for (uint256 i; i < jobs.length; ++i) {
            jobs[i] = _job(bytes32(i + 1));
        }
        for (uint256 i; i < 32; ++i) {
            _bondAndLock(jobs[i], MIN_LOCK, true);
        }
        _coverable(jobs[0]);
        _cover(jobs[0]);
        assertEq(vault.debtOf(seller), 0);
        assertEq(vault.lockCountOf(seller), 0);
        for (uint256 i = 32; i < 40; ++i) {
            _bondAndLock(jobs[i], MIN_LOCK, true);
        }

        _fundReserve(100_000_000);
        _setMaxDebt(12_000_000);
        vm.warp(uint256(dueDate) + 7 days);
        uint256 paidByReserve;
        for (uint256 i; i < jobs.length; ++i) {
            facility.markOverdue(jobs[i]);
            (, uint256 fromStake, uint256 fromReserve,) = vault.previewCover(jobs[i]);
            if (fromStake + fromReserve == 0) continue;
            _cover(jobs[i]);
            paidByReserve += fromReserve;
        }
        assertEq(paidByReserve, 12_000_000);
        assertEq(vault.debtOf(seller), 12_000_000);
        _assertVaultSolvent(_ops(seller));
    }

    function test_debtCeiling_repaidDebtRestoresHeadroom() public {
        _fund(id);
        bytes32 id2 = _job(keccak256("PO-1002"));
        _bondAndLock(id, MIN_LOCK, true);
        _bondAndLock(id2, MIN_LOCK, true);
        _fundReserve(20_000_000);
        _setMaxDebt(MAX_RESERVE);
        _coverable(id);
        _coverable(id2);
        _cover(id);
        assertEq(vault.debtOf(seller), MAX_RESERVE);
        vm.expectRevert(StakeVaultV2.NOTHING_TO_PAY.selector);
        _cover(id2);
        _bond(payer, seller, 3_000_000);
        (, uint256 fromStake, uint256 fromReserve,) = vault.previewCover(id2);
        assertEq(fromStake, 0);
        assertEq(fromReserve, 3_000_000);
        _cover(id2);
        assertEq(vault.debtOf(seller), MAX_RESERVE);
        _assertVaultSolvent(_ops(seller));
    }

    // ------------------------------------------------------------------ fuzz

    function testFuzz_cover_waterfallAddsUp(
        uint256 stake,
        uint256 reserveAmt,
        uint256 cap,
        uint256 debtCap,
        uint256 fillA,
        uint256 fillB,
        uint256 elapsed
    ) public {
        stake = bound(stake, MIN_LOCK, 20_000_000);
        reserveAmt = bound(reserveAmt, 0, 20_000_000);
        cap = bound(cap, 0, 20_000_000);
        debtCap = bound(debtCap, 0, 20_000_000);
        fillA = bound(fillA, MIN_LOCK, 4_000_000);
        fillB = bound(fillB, 1, LIMIT - 4_000_000);
        elapsed = bound(elapsed, 0, 90 days);

        swapRouter.fund(address(usdc), fillA + fillB);
        ICreditFacility.Fill[] memory fills = new ICreditFacility.Fill[](2);
        fills[0] = ICreditFacility.Fill({ order: _order(makerA), amount: fillA, aprBps: APR_A });
        fills[1] = ICreditFacility.Fill({ order: _order(makerB), amount: fillB, aprBps: APR_B });
        vm.prank(coordinator);
        facility.openAndFund(id, fills, ADVANCE_BPS, LIMIT);
        _bond(payer, seller, stake);
        _lockV1(id, seller, MIN_LOCK);
        if (reserveAmt != 0) _fundReserve(reserveAmt);
        _setMaxReserve(cap);
        _setMaxDebt(debtCap);
        vm.warp(_now() + elapsed);
        _coverable(id);

        uint256 owed = router.lenderDue(id);
        uint256 expStake = owed < stake ? owed : stake;
        uint256 expReserve = owed - expStake;
        if (reserveAmt < expReserve) expReserve = reserveAmt;
        if (cap < expReserve) expReserve = cap;
        if (debtCap < expReserve) expReserve = debtCap;
        (uint256 pOwed, uint256 fromStake, uint256 fromReserve, uint256 loss) = vault.previewCover(id);
        assertEq(pOwed, owed);
        assertEq(fromStake, expStake);
        assertEq(fromReserve, expReserve);
        assertEq(fromStake + fromReserve + loss, owed);
        if (fromStake + fromReserve == 0) return;

        uint256 lendersBefore = usdc.balanceOf(makerA) + usdc.balanceOf(makerB);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.Covered(id, seller, owed, fromStake, fromReserve, loss);
        _cover(id);
        assertEq(usdc.balanceOf(makerA) + usdc.balanceOf(makerB) - lendersBefore, fromStake + fromReserve);
        assertEq(vault.stakeOf(seller), stake - fromStake);
        assertEq(vault.reserve(), reserveAmt - fromReserve);
        assertEq(vault.debtOf(seller), fromReserve);
        assertEq(router.lenderDue(id), loss);
        assertEq(usdc.allowance(address(vault), address(router)), 0);
        _assertVaultSolvent(_ops(seller));
    }
}

/// @notice The rules StakeVaultV2 adds to v1 (spec sections 4 and 6.2).
contract StakeVaultV2RulesTest is StakeVaultV2Base {
    // ------------------------------------------------------------------ 1. lock needs an attested hold

    function test_lock_needsAnOpenHoldAttestedForTheOperator() public {
        _fund(id);
        _bond(payer, seller, 5_000_000);
        _approveRecapture(seller, FUNDED);

        vm.prank(controller);
        vm.expectRevert(StakeVaultV2.NOT_ATTESTED.selector);
        vault.lock(id, seller, MIN_LOCK);

        // a hold attested for someone else
        _attestHold(id, makeAddr("someoneElse"));
        vm.prank(controller);
        vm.expectRevert(StakeVaultV2.NOT_ATTESTED.selector);
        vault.lock(id, seller, MIN_LOCK);

        // a void (hence closed) hold
        bytes32 id2 = _job(keccak256("PO-1002"));
        _attestHold(id2, seller);
        _coverable(id2);
        vm.prank(controller);
        vm.expectRevert(StakeVaultV2.NOT_ATTESTED.selector);
        vault.lock(id2, seller, MIN_LOCK);

        // a hold closed after its grace
        bytes32 id3 = _job(keccak256("PO-1003"));
        _attestHold(id3, seller);
        vm.warp(_now() + 31 days + 1);
        holds.close(id3);
        vm.prank(controller);
        vm.expectRevert(StakeVaultV2.NOT_ATTESTED.selector);
        vault.lock(id3, seller, MIN_LOCK);
    }

    function test_lock_needsTheRecaptureAllowance_atLeastTheAdvance() public {
        _fund(id);
        _bond(payer, seller, 5_000_000);
        _attestHold(id, seller);
        _approveRecapture(seller, FUNDED - 1);
        vm.prank(controller);
        vm.expectRevert(StakeVaultV2.RECAPTURE_NOT_APPROVED.selector);
        vault.lock(id, seller, 5_000_000);

        _approveRecapture(seller, FUNDED);
        vm.prank(controller);
        vault.lock(id, seller, 5_000_000);
    }

    /// @dev Spec 6.5.4: no operator self-lock, not even on its own job.
    function test_lock_neitherTheOperatorNorAnotherOperator() public {
        _fund(id);
        _bond(payer, seller, 5_000_000);
        _attestHold(id, seller);
        _approveRecapture(seller, FUNDED);
        vm.prank(makeAddr("otherOperator"));
        vm.expectRevert(StakeVaultV2.NOT_CONTROLLER.selector);
        vault.lock(id, seller, 5_000_000);
        vm.prank(seller);
        vm.expectRevert(StakeVaultV2.NOT_CONTROLLER.selector);
        vault.lock(id, seller, 5_000_000);
        assertEq(vault.jobOperator(id), address(0));
    }

    // ------------------------------------------------------------------ 5. pause

    function test_pause_stopsOnlyLock() public {
        _fund(id);
        bytes32 id2 = _job(keccak256("PO-1002"));
        _bond(payer, seller, 10_000_000);
        _lock(id, seller, MIN_LOCK);
        _attestHold(id2, seller);
        vm.prank(guardian);
        vault.pause();

        vm.prank(controller);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        vault.lock(id2, seller, MIN_LOCK);
        vm.prank(seller);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        vault.lock(id2, seller, MIN_LOCK);

        // everything else still works
        _bond(payer, seller, 1_000_000);
        _fundReserve(1_000_000);
        vm.prank(seller);
        vault.requestWithdraw(1_000_000);
        _openChargeback(id, 500_000);
        _resolveChargeback(id, 2);
        _coverable(id);
        _cover(id);
        vault.release(id);

        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian));
        vault.unpause();
        vm.prank(vaultOwner);
        vault.unpause();
        _approveRecapture(seller, FUNDED);
        vm.prank(controller);
        vault.lock(id2, seller, FUNDED);
    }

    // ------------------------------------------------------------------ 2. cover conditions

    function test_cover_notCoverable_untilAConditionHolds_evenForTheController() public {
        _fund(id);
        _bond(payer, seller, 10_000_000);
        _lock(id, seller, MIN_LOCK);
        vm.prank(controller);
        vm.expectRevert(StakeVaultV2.NOT_COVERABLE.selector);
        vault.cover(id);

        vm.warp(uint256(dueDate) + 1 days);
        vm.expectRevert(StakeVaultV2.NOT_COVERABLE.selector);
        _cover(id);
        vm.warp(uint256(dueDate) + 1 days + 1);
        _cover(id);
        assertEq(uint8(registry.state(id)), uint8(IReceivableRegistry.State.Repaid));
    }

    function test_cover_whenOverdueOrDefaulted() public {
        _fund(id);
        bytes32 id2 = _job(keccak256("PO-1002"));
        _bond(payer, seller, 20_000_000);
        _lock(id, seller, MIN_LOCK);
        _lock(id2, seller, MIN_LOCK);
        vm.warp(uint256(dueDate) + 7 days);
        facility.markOverdue(id);
        _cover(id);
        vm.warp(uint256(dueDate) + 30 days);
        facility.markDefaulted(id2);
        _cover(id2);
        assertEq(uint8(registry.state(id2)), uint8(IReceivableRegistry.State.Repaid));
    }

    function test_cover_whenFinalVerdictIsFail_notWhilePending() public {
        _fund(id);
        _bond(payer, seller, 10_000_000);
        _lock(id, seller, MIN_LOCK);
        _verdict(id, FAIL);
        vm.expectRevert(StakeVaultV2.NOT_COVERABLE.selector);
        _cover(id);
        vm.warp(_now() + 1 days + 1);
        assertEq(verdicts.finalOutcome(id), FAIL);
        _cover(id);
        assertEq(uint8(registry.state(id)), uint8(IReceivableRegistry.State.Repaid));
    }

    function test_cover_whenHoldVoid() public {
        _fund(id);
        _bond(payer, seller, 10_000_000);
        _lock(id, seller, MIN_LOCK);
        vm.expectRevert(StakeVaultV2.NOT_COVERABLE.selector);
        _cover(id);
        _coverable(id);
        assertTrue(holds.isVoid(id));
        _cover(id);
    }

    // ------------------------------------------------------------------ 3. recapture

    /// @dev Spec: a cover with the seller's allowance in place nets out the undrawn advance; stake restored, no
    ///      debt when the shortfall is below the stake.
    function test_recapture_stakeCover_netsOutTheUndrawnAdvance() public {
        _fund(id);
        _bond(payer, seller, 7_000_000);
        _lock(id, seller, 3_000_000);
        _coverable(id);

        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.Covered(id, seller, LENDERS_DUE, LENDERS_DUE, 0, 0);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.Recaptured(id, seller, FUNDED, 0, FUNDED);
        _cover(id);

        assertEq(usdc.balanceOf(makerA), DUE_A);
        assertEq(usdc.balanceOf(makerB), DUE_B);
        assertEq(usdc.balanceOf(seller), 0, "the undrawn advance came back to the vault");
        assertEq(vault.stakeOf(seller), 7_000_000 - LENDERS_DUE + FUNDED, "the cover cost only the shortfall");
        assertEq(vault.debtOf(seller), 0);
        assertEq(usdc.allowance(seller, address(vault)), 0, "the allowance was used up");
        _assertVaultSolvent(_ops(seller));
    }

    function test_recapture_reserveCover_cancelsTheDebtFirst_restToStake() public {
        _fund(id);
        _bond(payer, seller, 1_000_000);
        _lock(id, seller, 1_000_000);
        _fundReserve(10_000_000);
        _setMaxReserve(10_000_000);
        _coverable(id);
        uint256 fromReserve = LENDERS_DUE - 1_000_000;

        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.Recaptured(id, seller, FUNDED, fromReserve, FUNDED - fromReserve);
        _cover(id);

        assertEq(vault.debtOf(seller), 0, "no debt: the shortfall is below the stake");
        assertEq(vault.reserve(), 10_000_000, "reserve made whole");
        assertEq(vault.reserveUsedOf(id), 0);
        assertEq(vault.stakeOf(seller), FUNDED - fromReserve);
        assertEq(usdc.balanceOf(seller), 0);
        _assertVaultSolvent(_ops(seller));
    }

    /// @dev Spec: a revoked allowance leaves v1 behaviour.
    function test_recapture_revokedAllowance_isV1() public {
        _fund(id);
        _bond(payer, seller, 1_000_000);
        _lock(id, seller, 1_000_000);
        _approveRecapture(seller, 0);
        _fundReserve(10_000_000);
        _setMaxReserve(10_000_000);
        _coverable(id);
        vm.recordLogs();
        _cover(id);
        assertEq(usdc.balanceOf(seller), FUNDED, "the seller keeps the refund");
        assertEq(vault.debtOf(seller), LENDERS_DUE - 1_000_000, "the reserve's part stays debt");
        assertEq(vault.stakeOf(seller), 0);
        _assertVaultSolvent(_ops(seller));
    }

    function test_recapture_cappedByAllowance() public {
        _fund(id);
        _bond(payer, seller, 7_000_000);
        _lock(id, seller, 1_000_000);
        _approveRecapture(seller, 2_000_000);
        _coverable(id);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.Recaptured(id, seller, 2_000_000, 0, 2_000_000);
        _cover(id);
        assertEq(usdc.balanceOf(seller), FUNDED - 2_000_000);
        assertEq(vault.stakeOf(seller), 7_000_000 - LENDERS_DUE + 2_000_000);
    }

    function test_recapture_failedPullIsSwallowed() public {
        _fund(id);
        _bond(payer, seller, 7_000_000);
        _lock(id, seller, 1_000_000);
        _coverable(id);
        vm.mockCallRevert(
            address(usdc),
            abi.encodeWithSelector(IERC20.transferFrom.selector, seller, address(vault), FUNDED),
            "frozen account"
        );
        _cover(id);
        assertEq(uint8(registry.state(id)), uint8(IReceivableRegistry.State.Repaid), "the cover still happened");
        assertEq(usdc.balanceOf(seller), FUNDED, "nothing recaptured");
        assertEq(vault.stakeOf(seller), 7_000_000 - LENDERS_DUE);
        _assertVaultSolvent(_ops(seller));
    }

    function test_recapture_nothingWhenTheCoverIsPartial() public {
        _fund(id);
        _bond(payer, seller, 2_000_000);
        _lock(id, seller, 1_000_000);
        _coverable(id);
        vm.recordLogs();
        _cover(id);
        assertEq(uint8(registry.state(id)), uint8(IReceivableRegistry.State.Financed));
        assertEq(usdc.balanceOf(seller), 0, "no refund: the facility stays open");
        assertEq(vault.stakeOf(seller), 0);
    }

    function test_recapture_atMostWhatTheCoverPaid() public {
        // The buyer already paid most of it: the cover pays 36_985 + a little, the refund is the 6 USDC advance.
        _fund(id);
        _bond(payer, seller, 7_000_000);
        _lock(id, seller, 1_000_000);
        _buyerPays(id, 6_000_000);
        uint256 owed = router.lenderDue(id);
        _coverable(id);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.Recaptured(id, seller, owed, 0, owed);
        _cover(id);
        assertEq(vault.stakeOf(seller), 7_000_000, "stake whole: the buyer's payment covered the lenders");
        assertEq(usdc.balanceOf(seller), FUNDED - owed);
    }

    // ------------------------------------------------------------------ sweepDebt

    function test_sweepDebt_pullsMinOfDebtAllowanceAndBalance() public {
        _fund(id);
        _bond(payer, seller, 1_000_000);
        _lock(id, seller, 1_000_000);
        _approveRecapture(seller, 0);
        _fundReserve(10_000_000);
        _setMaxReserve(10_000_000);
        _coverable(id);
        _cover(id);
        uint256 debt = LENDERS_DUE - 1_000_000;
        assertEq(vault.debtOf(seller), debt);

        vm.expectRevert(StakeVaultV2.NOTHING_TO_SWEEP.selector);
        vault.sweepDebt(seller);

        _approveRecapture(seller, 2_000_000);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.DebtRepaid(seller, seller, 2_000_000);
        vm.prank(stranger);
        vault.sweepDebt(seller);
        assertEq(vault.debtOf(seller), debt - 2_000_000);

        _approveRecapture(seller, 100_000_000);
        vault.sweepDebt(seller);
        assertEq(vault.debtOf(seller), 0);
        assertEq(vault.reserve(), 10_000_000);
        assertEq(usdc.balanceOf(seller), FUNDED - debt);
        vm.expectRevert(StakeVaultV2.NOTHING_TO_SWEEP.selector);
        vault.sweepDebt(seller);
        _assertVaultSolvent(_ops(seller));
    }

    function test_sweepDebt_cappedByBalance() public {
        _fund(id);
        _bond(payer, seller, 1_000_000);
        _lock(id, seller, 1_000_000);
        _approveRecapture(seller, 0);
        _fundReserve(10_000_000);
        _setMaxReserve(10_000_000);
        _coverable(id);
        _cover(id);
        vm.prank(seller);
        usdc.transfer(stranger, FUNDED - 1_000);
        _approveRecapture(seller, 100_000_000);
        vault.sweepDebt(seller);
        assertEq(usdc.balanceOf(seller), 0);
        assertEq(vault.debtOf(seller), LENDERS_DUE - 1_000_000 - 1_000);
    }

    // ------------------------------------------------------------------ 6.2 a passed job never costs the operator
    /// @dev A final Pass: the reserve pays the lenders in full (spec 6.7.1), the stake is untouched, no debt is
    ///      recorded although the debt ceiling is 0, the lock is emptied, and the recapture leaves the reserve with
    ///      only the real shortfall.
    function test_passedJob_reservePaysInFull_noStakeNoDebt_debtCeilingIgnored() public {
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lock(id, seller, FUNDED);
        _fundReserve(10_000_000);
        _setMaxReserve(10_000_000);
        _setMaxDebt(0);
        _finalPass(id);
        _coverable(id);

        (uint256 owed, uint256 fromStake, uint256 fromReserve, uint256 loss) = vault.previewCover(id);
        assertEq(owed, LENDERS_DUE);
        assertEq(fromStake, 0);
        assertEq(fromReserve, LENDERS_DUE, "not limited by the debt ceiling");
        assertEq(loss, 0);

        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.LockReduced(id, seller, 0);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.Covered(id, seller, LENDERS_DUE, 0, LENDERS_DUE, 0);
        _cover(id);
        assertEq(vault.stakeOf(seller), 20_000_000, "stake untouched");
        assertEq(vault.debtOf(seller), 0, "no debt");
        assertEq(vault.lockedOf(seller), 0, "the lock is emptied");
        assertEq(vault.reserve(), 10_000_000 - (LENDERS_DUE - FUNDED), "only the real shortfall");
        assertEq(router.lenderDue(id), 0);
        _assertVaultSolvent(_ops(seller));
    }

    /// @dev Spec 6.7.1: a final Pass the reserve cannot pay in full (per-id cap here) pays nothing.
    function test_passedJob_reserveShortOfTheDue_paysNothing() public {
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lock(id, seller, FUNDED);
        _fundReserve(10_000_000);
        _finalPass(id);
        _coverable(id);
        (,, uint256 fromReserve, uint256 loss) = vault.previewCover(id);
        assertEq(fromReserve, 0);
        assertEq(loss, LENDERS_DUE);
        vm.recordLogs();
        _cover(id);
        assertEq(vault.reserve(), 10_000_000);
        assertEq(router.lenderDue(id), LENDERS_DUE);
        assertFalse(vault.wasCovered(id));
        assertEq(vault.lockedOf(seller), 0);
    }

    function test_passedJob_recaptureGoesToTheReserveInFull() public {
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lock(id, seller, 2_000_000);
        _fundReserve(10_000_000);
        _setMaxReserve(10_000_000);
        _finalPass(id);
        _coverable(id);

        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.Recaptured(id, seller, FUNDED, FUNDED, 0);
        _cover(id);
        assertEq(vault.reserve(), 10_000_000 - LENDERS_DUE + FUNDED);
        assertEq(vault.reserveUsedOf(id), LENDERS_DUE - FUNDED);
        assertEq(vault.stakeOf(seller), 20_000_000);
        assertEq(vault.debtOf(seller), 0);
        _assertVaultSolvent(_ops(seller));
    }

    /// @dev A Pass under an open dispute is not final: a void-only cover waits (spec 6.5.3), and past the due date
    ///      plus grace the stake pays.
    function test_passedJob_withOpenDispute_isNotSpared() public {
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lock(id, seller, FUNDED);
        _approveRecapture(seller, 0);
        vm.warp(uint256(dueDate) - 1 hours);
        _verdict(id, PASS);
        usdc.mint(customerRelay, 1_000_000);
        vm.startPrank(customerRelay);
        usdc.approve(address(verdicts), 1_000_000);
        verdicts.dispute(id);
        vm.stopPrank();
        _coverable(id);
        vm.expectRevert(StakeVaultV2.VERDICT_NOT_FINAL.selector);
        _cover(id);

        vm.warp(uint256(dueDate) + 1 days + 1);
        assertTrue(verdicts.isDisputed(id));
        (, uint256 fromStake,,) = vault.previewCover(id);
        assertEq(fromStake, router.lenderDue(id), "an open dispute: the stake pays");
        _cover(id);
        assertLt(vault.stakeOf(seller), 20_000_000);
    }

    /// @dev Spec 6.5.6: a final Pass with no reserve to pay still sets the operator's stake free.
    function test_passedJob_nothingToPay_freesTheLock() public {
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lock(id, seller, FUNDED);
        _finalPass(id);
        _coverable(id);
        _cover(id);
        assertEq(vault.lockedOf(seller), 0);
        assertEq(vault.freeStakeOf(seller), 20_000_000);
        (address op, uint256 amount) = vault.lockOf(id);
        assertEq(op, seller, "still registered");
        assertEq(amount, 0);
        assertEq(vault.stakeOf(seller), 20_000_000);
    }

    // ------------------------------------------------------------------ 4. chargebacks
    function test_chargeback_open_freezesMinOfAmountAndFreeStake() public {
        _fund(id);
        _bond(payer, seller, 9_000_000);
        _lock(id, seller, FUNDED);
        StakeVaultV2.ChargebackNotice memory n = _notice(id, 1, 4_000_000);
        bytes[] memory sigs = _noticeSigs(n);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.ChargebackOpened(id, seller, 4_000_000, 3_000_000);
        vm.prank(stranger);
        vault.openChargeback(n, sigs);
        assertEq(vault.frozenOf(seller), 3_000_000);
        assertEq(vault.freeStakeOf(seller), 0);
        (address op, bool open, uint256 claimed, uint256 frozen) = vault.chargebackOf(id);
        assertEq(op, seller);
        assertTrue(open);
        assertEq(claimed, 4_000_000);
        assertEq(frozen, 3_000_000);

        vm.expectRevert(StakeVaultV2.CHARGEBACK_EXISTS.selector);
        vault.openChargeback(n, sigs);
    }

    function test_chargeback_open_refusals() public {
        _fund(id);
        _bond(payer, seller, 5_000_000);
        bytes32 unknown = keccak256("never locked");
        StakeVaultV2.ChargebackNotice memory n = _notice(unknown, 1, 1);
        bytes[] memory sigs = _noticeSigs(n);
        vm.expectRevert(StakeVaultV2.UNKNOWN_JOB.selector);
        vault.openChargeback(n, sigs);

        _lock(id, seller, MIN_LOCK);
        n = _notice(id, 2, 1);
        sigs = _noticeSigs(n);
        vm.expectRevert(StakeVaultV2.BAD_STATUS.selector);
        vault.openChargeback(n, sigs);

        n = _notice(id, 1, 0);
        sigs = _noticeSigs(n);
        vm.expectRevert(StakeVaultV2.ZERO_AMOUNT.selector);
        vault.openChargeback(n, sigs);

        n = _notice(id, 1, 1);
        n.vault = address(settlement);
        sigs = _noticeSigs(n);
        vm.expectRevert(StakeVaultV2.WRONG_VAULT.selector);
        vault.openChargeback(n, sigs);

        n = _notice(id, 1, 1);
        n.issuedAt = uint64(_now() + 1);
        sigs = _noticeSigs(n);
        vm.expectRevert(StakeVaultV2.STALE_NOTICE.selector);
        vault.openChargeback(n, sigs);
        n.issuedAt = uint64(_now() - 1 days - 1);
        sigs = _noticeSigs(n);
        vm.expectRevert(StakeVaultV2.STALE_NOTICE.selector);
        vault.openChargeback(n, sigs);

        n = _notice(id, 1, 1);
        sigs = _sigs(vault.hashChargeback(n), _first(attestorKeys, 1));
        vm.expectRevert(StakeVaultV2.QUORUM_NOT_MET.selector);
        vault.openChargeback(n, sigs);
        sigs = _sigs(vault.hashChargeback(n), _first(evaluatorKeys, 2));
        vm.expectRevert(StakeVaultV2.QUORUM_NOT_MET.selector);
        vault.openChargeback(n, sigs);

        n.issuedAt = uint64(_now() - 1 days);
        vault.openChargeback(n, _noticeSigs(n));
    }

    /// @dev Spec: frozen stake cannot be withdrawn, locked or taken by a cover.
    function test_chargeback_frozenStake_cannotBeWithdrawnLockedOrCovered() public {
        _fund(id);
        bytes32 id2 = _job(keccak256("PO-1002"));
        _bond(payer, seller, 8_000_000);
        vm.prank(seller);
        vault.requestWithdraw(5_000_000);
        _lock(id, seller, FUNDED);
        _openChargeback(id, 3_000_000);
        assertEq(vault.frozenOf(seller), 2_000_000, "all the free stake");
        assertEq(vault.freeStakeOf(seller), 0);

        // not withdrawable
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(StakeVaultV2.INSUFFICIENT_FREE_STAKE.selector, 1, 0));
        vault.requestWithdraw(1);
        // not lockable
        _attestHold(id2, seller);
        _approveRecapture(seller, FUNDED);
        vm.prank(controller);
        vm.expectRevert(abi.encodeWithSelector(StakeVaultV2.LOCK_TOO_SMALL.selector, 0, MIN_LOCK));
        vault.lock(id2, seller, MIN_LOCK);
        // not taken by a cover: the 6 USDC unfrozen pay, the rest is the lenders' loss (no reserve)
        _approveRecapture(seller, 0);
        _coverable(id);
        (, uint256 fromStake,, uint256 loss) = vault.previewCover(id);
        assertEq(fromStake, FUNDED);
        _cover(id);
        assertEq(vault.stakeOf(seller), 2_000_000);
        assertEq(vault.frozenOf(seller), 2_000_000, "the frozen stake survived the cover");
        assertEq(router.lenderDue(id), loss);
        (uint256 req,) = vault.withdrawRequestOf(seller);
        assertEq(req, 0, "the request is trimmed to the unfrozen stake");
        _assertVaultSolvent(_ops(seller));
    }

    function test_chargeback_maturedRequest_paysOnlyUnfrozen() public {
        _fund(id);
        _bond(payer, seller, 10_000_000);
        vm.prank(seller);
        vault.requestWithdraw(10_000_000);
        _lock(id, seller, FUNDED);
        _openChargeback(id, 3_000_000);
        vm.warp(_now() + DELAY);
        vm.prank(seller);
        vault.withdraw();
        assertEq(usdc.balanceOf(seller), 1_000_000);
        assertEq(vault.stakeOf(seller), 9_000_000);
    }

    function test_chargeback_won_unfreezes() public {
        _fund(id);
        _bond(payer, seller, 10_000_000);
        _lock(id, seller, FUNDED);
        _openChargeback(id, 3_000_000);
        StakeVaultV2.ChargebackNotice memory n = _notice(id, 2, 0);
        bytes[] memory sigs = _noticeSigs(n);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.ChargebackResolved(id, seller, false, 0, 0);
        vault.resolveChargeback(n, sigs);
        assertEq(vault.frozenOf(seller), 0);
        assertEq(vault.freeStakeOf(seller), 4_000_000);
        assertEq(vault.stakeOf(seller), 10_000_000);

        vm.expectRevert(StakeVaultV2.NO_OPEN_CHARGEBACK.selector);
        vault.resolveChargeback(n, sigs);
        // one chargeback per id, ever
        n = _notice(id, 1, 1);
        sigs = _noticeSigs(n);
        vm.expectRevert(StakeVaultV2.CHARGEBACK_EXISTS.selector);
        vault.openChargeback(n, sigs);
    }

    /// @dev Spec: a lost chargeback pays the float; the unfrozen rest of the claim becomes debt.
    function test_chargeback_lost_paysTheFloat_shortfallIsDebt() public {
        _fund(id);
        _bond(payer, seller, 9_000_000);
        _lock(id, seller, FUNDED);
        _openChargeback(id, 4_000_000);
        uint256 floatBefore = settlement.available();

        StakeVaultV2.ChargebackNotice memory n = _notice(id, 3, 0);
        bytes[] memory sigs = _noticeSigs(n);
        vm.expectEmit(true, true, false, true, address(vault));
        emit StakeVaultV2.ChargebackResolved(id, seller, true, 3_000_000, 1_000_000);
        vm.expectEmit(true, true, false, true, address(settlement));
        emit SettlementVault.FloatFunded(address(vault), 3_000_000, id, 0);
        vault.resolveChargeback(n, sigs);

        assertEq(settlement.available(), floatBefore + 3_000_000);
        assertEq(vault.stakeOf(seller), FUNDED);
        assertEq(vault.frozenOf(seller), 0);
        assertEq(vault.lockedOf(seller), FUNDED, "the lock still fits");
        assertEq(vault.debtOf(seller), 1_000_000);
        assertEq(usdc.allowance(address(vault), address(settlement)), 0);
        _assertVaultSolvent(_ops(seller));

        // the debt blocks the operator like any debt, and a bond repays it into the reserve
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(StakeVaultV2.HAS_DEBT.selector, 1_000_000));
        vault.requestWithdraw(1);
        _bond(payer, seller, 1_500_000);
        assertEq(vault.debtOf(seller), 0);
        assertEq(vault.reserve(), 1_000_000);
        assertEq(vault.stakeOf(seller), FUNDED + 500_000);
    }

    function test_chargeback_lost_lowersTheFloatsOutstanding() public {
        // A settlement fronted 10 USDC; the lost chargeback's slashed stake tops the float back up.
        _fund(id);
        _bond(payer, seller, 10_000_000);
        _lock(id, seller, 1_000_000);
        _verdict(id, PASS);
        usdc.mint(payer, 20_000_000);
        vm.startPrank(payer);
        usdc.approve(address(settlement), 20_000_000);
        settlement.fundFloat(20_000_000, bytes32(0));
        vm.stopPrank();
        SettlementVault.Capture memory c = SettlementVault.Capture({
            id: id,
            chargeHash: keccak256("pi_x"),
            priceUsdc: AMOUNT,
            tipUsdc: 0,
            capturedAt: uint64(_now()),
            vault: address(settlement)
        });
        settlement.settle(c, _sigs(settlement.hashCapture(c), _first(attestorKeys, 2)));
        assertEq(settlement.outstanding(), AMOUNT);

        _openChargeback(id, AMOUNT);
        _resolveChargeback(id, 3);
        assertEq(settlement.outstanding(), AMOUNT - 4_000_000);
        assertEq(vault.debtOf(seller), AMOUNT - 4_000_000);
    }

    function test_chargeback_lost_withNothingFrozen_isAllDebt() public {
        _fund(id);
        _bond(payer, seller, 1_000_000);
        _lock(id, seller, 1_000_000);
        _openChargeback(id, 2_000_000);
        (,,, uint256 frozen) = vault.chargebackOf(id);
        assertEq(frozen, 0);
        uint256 floatBefore = settlement.available();
        _resolveChargeback(id, 3);
        assertEq(settlement.available(), floatBefore, "nothing slashed, no fundFloat call");
        assertEq(vault.debtOf(seller), 2_000_000);
        assertEq(vault.stakeOf(seller), 1_000_000);
    }

    function test_chargeback_afterRelease_stillKnown() public {
        _fund(id);
        _bond(payer, seller, 5_000_000);
        _lock(id, seller, 1_000_000);
        _buyerPays(id, AMOUNT);
        vault.release(id);
        (address op,) = vault.lockOf(id);
        assertEq(op, address(0));
        _openChargeback(id, 1_000_000);
        assertEq(vault.frozenOf(seller), 1_000_000);
    }

    function test_chargeback_resolveRefusals() public {
        _fund(id);
        _bond(payer, seller, 5_000_000);
        _lock(id, seller, 1_000_000);
        StakeVaultV2.ChargebackNotice memory n = _notice(id, 3, 0);
        bytes[] memory sigs = _noticeSigs(n);
        vm.expectRevert(StakeVaultV2.NO_OPEN_CHARGEBACK.selector);
        vault.resolveChargeback(n, sigs);
        _openChargeback(id, 1_000_000);
        n = _notice(id, 1, 0);
        sigs = _noticeSigs(n);
        vm.expectRevert(StakeVaultV2.BAD_STATUS.selector);
        vault.resolveChargeback(n, sigs);
        n = _notice(id, 3, 0);
        sigs = _sigs(vault.hashChargeback(n), _first(attestorKeys, 1));
        vm.expectRevert(StakeVaultV2.QUORUM_NOT_MET.selector);
        vault.resolveChargeback(n, sigs);
    }

    function test_hashChargeback_isEip712UnderCardStakeVaultDomain() public view {
        StakeVaultV2.ChargebackNotice memory n = _notice(id, 1, 7);
        (, string memory name, string memory version, uint256 chainId, address verifying,,) = vault.eip712Domain();
        assertEq(name, "CardStakeVault");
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
        bytes32 structHash =
            keccak256(abi.encode(vault.CHARGEBACK_TYPEHASH(), n.id, n.status, n.amount, n.issuedAt, n.vault));
        assertEq(vault.hashChargeback(n), keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
    }

    // ------------------------------------------------------------------ fuzz: recapture never loses USDC

    /// @dev Any stake, reserve, cap, allowance and age: after a cover with recapture, the vault's balance still
    ///      equals stakes plus reserve, the operator lost at most `pay - take`, and the lenders got exactly `pay`.
    function testFuzz_recapture_keepsTheBooks(
        uint256 stake,
        uint256 reserveAmt,
        uint256 cap,
        uint256 allowance,
        uint256 elapsed,
        bool passed
    ) public {
        stake = bound(stake, MIN_LOCK, 20_000_000);
        reserveAmt = bound(reserveAmt, 0, 20_000_000);
        cap = bound(cap, 0, 20_000_000);
        allowance = bound(allowance, 0, 20_000_000);
        elapsed = bound(elapsed, 0, 25 days);
        _fund(id);
        _bond(payer, seller, stake);
        _lock(id, seller, MIN_LOCK);
        _approveRecapture(seller, allowance);
        if (reserveAmt != 0) _fundReserve(reserveAmt);
        _setMaxReserve(cap);
        vm.warp(_now() + elapsed);
        if (passed) _finalPass(id);
        _coverable(id);

        (, uint256 fromStake, uint256 fromReserve,) = vault.previewCover(id);
        uint256 pay = fromStake + fromReserve;
        if (pay == 0) return;
        if (passed) assertEq(fromStake, 0);
        _coverAndCheckBooks(stake + reserveAmt, fromStake, fromReserve, allowance, passed);
        assertEq(vault.reserve() + vault.stakeOf(seller), usdc.balanceOf(address(vault)));
        _assertVaultSolvent(_ops(seller));
    }

    function _coverAndCheckBooks(uint256 held, uint256 fromStake, uint256 fromReserve, uint256 allowance, bool passed)
        internal
    {
        uint256 pay = fromStake + fromReserve;
        uint256 lendersBefore = usdc.balanceOf(makerA) + usdc.balanceOf(makerB);
        uint256 stakeBefore = vault.stakeOf(seller);
        uint256 reserveBefore = vault.reserve();
        uint256 debtBefore = vault.debtOf(seller);
        uint256 walletBefore = usdc.balanceOf(seller);
        _cover(id);
        uint256 take = usdc.balanceOf(address(vault)) + pay - held;
        uint256 refund = usdc.balanceOf(seller) - walletBefore + take;
        uint256 due = refund < pay ? refund : pay;
        uint256 toReserve = take < fromReserve ? take : fromReserve;
        assertLe(take, pay);
        assertLe(take, allowance);
        assertEq(usdc.balanceOf(makerA) + usdc.balanceOf(makerB) - lendersBefore, pay);
        assertEq(vault.stakeOf(seller), stakeBefore - fromStake + (take - toReserve));
        assertEq(vault.reserve(), reserveBefore - fromReserve + toReserve);
        // Under the shield the unrecaptured refund is debt; otherwise the reserve's part stays debt until recaptured.
        assertEq(vault.debtOf(seller), passed ? debtBefore + due - take : debtBefore + fromReserve - toReserve);
    }
}

contract StakeVaultV2OptionsTest is StakeVaultV2Base {
    function _vaultWith(uint256 buffer, uint256 hold, VerdictRegistry v) internal {
        vault = new StakeVaultV2(
            router,
            holds,
            attestors,
            v,
            settlement,
            DELAY,
            MIN_LOCK,
            StakeVaultV2.Hold({ lockBufferBps: buffer, withdrawHold: hold }),
            MAX_RESERVE,
            MAX_DEBT,
            CAP_LIMIT,
            controller,
            vaultOwner,
            guardian
        );
    }

    function _note(bytes32 rid) internal {
        _verdict(rid, PASS); // the settlement vault's registry needs a Pass before it notes a capture
        SettlementVault.Capture memory c = SettlementVault.Capture({
            id: rid,
            chargeHash: keccak256(abi.encode("pi_", rid)),
            priceUsdc: AMOUNT,
            tipUsdc: 0,
            capturedAt: uint64(_now()),
            vault: address(settlement)
        });
        settlement.noteCapture(c, _sigs(settlement.hashCapture(c), _first(attestorKeys, 2)));
    }

    function _lockNow(bytes32 rid, address operator) internal returns (uint256) {
        _attestHold(rid, operator);
        _approveRecapture(operator, FUNDED);
        vm.prank(controller);
        return vault.lock(rid, operator, 1);
    }

    // ---- constructor bounds

    function test_constructor_holdBounds() public {
        _vaultWith(2_000, 180 days, verdicts);
        assertEq(vault.LOCK_BUFFER_BPS(), 2_000);
        assertEq(vault.WITHDRAW_HOLD(), 180 days);
        vm.expectRevert(abi.encodeWithSelector(StakeVaultV2.BAD_BPS.selector, 2_001));
        _vaultWith(2_001, 0, verdicts);
        vm.expectRevert(abi.encodeWithSelector(StakeVaultV2.BAD_WITHDRAW_HOLD.selector, 180 days + 1));
        _vaultWith(0, 180 days + 1, verdicts);
    }

    // ---- verdicts optional

    function test_zeroRegistry_coverHasNoVerdictGrounds() public {
        _vaultWith(0, 0, VerdictRegistry(address(0)));
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lockNow(id, seller);
        // a Fail verdict exists, but with no registry it is no ground
        _verdict(id, FAIL);
        vm.warp(_now() + 1 days + 1);
        vm.expectRevert(StakeVaultV2.NOT_COVERABLE.selector);
        _cover(id);
    }

    function test_zeroRegistry_voidHold_coversAtOnce_noVerdictWait_stakeTaken() public {
        _vaultWith(0, 0, VerdictRegistry(address(0)));
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lockNow(id, seller);
        _approveRecapture(seller, 0);
        _coverable(id);
        _cover(id);
        assertTrue(vault.wasCovered(id));
        assertEq(vault.stakeOf(seller), 20_000_000 - LENDERS_DUE, "no Pass shield: the stake pays");
    }

    function test_zeroRegistry_dueDatePlusGrace_isAGround() public {
        _vaultWith(0, 0, VerdictRegistry(address(0)));
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lockNow(id, seller);
        _approveRecapture(seller, 0);
        vm.warp(dueDate + 1 days + 1);
        _cover(id);
        assertTrue(vault.wasCovered(id));
    }

    function test_nonZeroRegistry_finalPassStillShields() public {
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lockNow(id, seller);
        _fundReserve(10_000_000);
        _setMaxReserve(10_000_000);
        _finalPass(id);
        _coverable(id);
        _cover(id);
        assertEq(vault.stakeOf(seller), 20_000_000);
    }

    // ---- captured shield

    function test_cover_afterNoteCapture_leavesStakeUntouched_reservePays() public {
        _vaultWith(0, 0, VerdictRegistry(address(0)));
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lockNow(id, seller);
        _fundReserve(10_000_000);
        _setMaxReserve(10_000_000);
        _note(id);
        _coverable(id);
        _cover(id);
        assertEq(vault.stakeOf(seller), 20_000_000, "stake untouched");
        assertEq(vault.debtOf(seller), 0);
        assertEq(vault.reserve(), 10_000_000 - (LENDERS_DUE - FUNDED), "only the real shortfall");
    }

    function test_cover_afterNoteCapture_reserveShort_paysNothing_emptiesLock() public {
        _vaultWith(0, 0, VerdictRegistry(address(0)));
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lockNow(id, seller);
        _fundReserve(1_000_000);
        _note(id);
        _coverable(id);
        _cover(id);
        assertFalse(vault.wasCovered(id));
        assertEq(vault.stakeOf(seller), 20_000_000);
        assertEq(vault.lockedOf(seller), 0);
        assertEq(vault.reserve(), 1_000_000);
    }

    function test_cover_withoutCapture_takesTheStake() public {
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lockNow(id, seller);
        _approveRecapture(seller, 0);
        _coverable(id);
        _cover(id);
        assertEq(vault.stakeOf(seller), 20_000_000 - LENDERS_DUE);
    }

    // ---- lock buffer

    function test_lock_buffer_sizesFundedPlusBuffer() public {
        _vaultWith(500, 0, verdicts);
        _fund(id);
        _bond(payer, seller, 20_000_000);
        assertEq(_lockNow(id, seller), FUNDED + FUNDED * 500 / 10_000);
    }

    function test_lock_buffer_cappedByFreeStake_belowTheBufferedAmount() public {
        _vaultWith(1_000, 0, verdicts);
        _fund(id);
        _bond(payer, seller, FUNDED + 100_000); // above the advance, below funded + 10%
        assertEq(_lockNow(id, seller), FUNDED + 100_000);
    }

    function test_lock_buffer_zero_isTheAdvance() public {
        _vaultWith(0, 0, verdicts);
        _fund(id);
        _bond(payer, seller, 20_000_000);
        assertEq(_lockNow(id, seller), FUNDED);
    }

    function test_lock_buffer_stillRequiresMinAmount() public {
        _vaultWith(500, 0, verdicts);
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _attestHold(id, seller);
        _approveRecapture(seller, FUNDED);
        vm.prank(controller);
        vm.expectRevert(
            abi.encodeWithSelector(StakeVaultV2.LOCK_TOO_SMALL.selector, FUNDED + 300_000, FUNDED + 300_001)
        );
        vault.lock(id, seller, FUNDED + 300_001);
    }

    // ---- withdrawal hold

    function test_withdraw_heldAfterARepaidRelease_thenAllowed() public {
        _vaultWith(0, 1 days, verdicts);
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lockNow(id, seller);
        vm.prank(seller);
        vault.requestWithdraw(5_000_000);
        _buyerPays(id, router.lenderDue(id));
        vault.release(id);
        uint256 releasedAt = _now();
        assertEq(vault.lastReleaseAt(seller), releasedAt);

        vm.warp(releasedAt + DELAY); // request matured, hold (1 day) too: allowed
        vm.prank(seller);
        vault.withdraw();
        assertEq(vault.stakeOf(seller), 15_000_000);
    }

    function test_withdraw_revertsWhileHeld_untilTheHoldEnds() public {
        _vaultWith(0, 30 days, verdicts);
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lockNow(id, seller);
        _buyerPays(id, router.lenderDue(id));
        vault.release(id);
        uint256 until = _now() + 30 days;
        vm.prank(seller);
        vault.requestWithdraw(5_000_000);
        vm.warp(_now() + DELAY);
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(StakeVaultV2.WITHDRAW_HELD.selector, until));
        vault.withdraw();
        // staking, requesting, locking are unaffected
        _bond(payer, seller, 1_000_000);
        vm.warp(until);
        vm.prank(seller);
        vault.withdraw();
        assertEq(vault.stakeOf(seller), 16_000_000);
    }

    function test_withdraw_neverReleased_isNotHeld() public {
        _vaultWith(0, 180 days, verdicts);
        _bond(payer, seller, 5_000_000);
        vm.prank(seller);
        vault.requestWithdraw(5_000_000);
        vm.warp(_now() + DELAY);
        vm.prank(seller);
        vault.withdraw();
        assertEq(vault.stakeOf(seller), 0);
    }

    function test_captureShield_boundedInTime_thenStakeIsTaken() public {
        _vaultWith(0, 0, VerdictRegistry(address(0)));
        assertEq(vault.CAPTURE_SHIELD(), 7 days);
        _fund(id);
        _bond(payer, seller, 20_000_000);
        _lockNow(id, seller);
        _approveRecapture(seller, 0);
        _note(id);
        uint256 notedAt = settlement.capturedAt(id);
        _coverable(id);
        vm.warp(notedAt + 7 days - 1);
        (, uint256 fromStake,,) = vault.previewCover(id);
        assertEq(fromStake, 0, "shielded inside the window");
        vm.warp(notedAt + 7 days);
        (, fromStake,,) = vault.previewCover(id);
        assertEq(fromStake, LENDERS_DUE, "stake pays after the window");
        _cover(id);
        assertEq(vault.stakeOf(seller), 20_000_000 - LENDERS_DUE);
    }
}
