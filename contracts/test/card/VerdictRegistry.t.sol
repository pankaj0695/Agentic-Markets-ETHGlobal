// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { IERC20Errors } from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import { CardSigners } from "./CardSigners.sol";
import { VerdictRegistry } from "../../src/card/VerdictRegistry.sol";
import { SignerSet } from "../../src/card/SignerSet.sol";
import { IReceivableRegistry } from "../../src/core/interfaces/IReceivableRegistry.sol";
import { MockReceivableRegistry } from "../mocks/MockReceivableRegistry.sol";
import { MockHtsUsdc } from "../mocks/MockHtsUsdc.sol";

contract VerdictRegistryTest is CardSigners {
    uint256 internal constant WINDOW = 1 days;
    uint256 internal constant TIMEOUT = 7 days;
    uint256 internal constant BOND = 1_000_000;
    uint8 internal constant PASS = 1;
    uint8 internal constant FAIL = 2;
    bytes32 internal constant SPEC = keccak256("job spec document");
    bytes32 internal constant DELIVERABLE = keccak256("deliverable text");

    address internal owner = makeAddr("owner");
    address internal treasury = makeAddr("treasury");
    /// @dev The customer relay: the platform relayer that posts a customer's dispute.
    address internal challenger = makeAddr("challenger");
    address internal seller = makeAddr("seller");
    address internal stranger = makeAddr("stranger");

    Key[] internal evaluatorKeys;
    Key[] internal arbiterKeys;
    SignerSet internal evaluators;
    SignerSet internal arbiters;
    MockReceivableRegistry internal registry;
    MockHtsUsdc internal usdc;
    VerdictRegistry internal verdicts;

    bytes32 internal id = keccak256("receivable-1");

    function setUp() public {
        vm.warp(1_800_000_000);
        Key[] memory e = _keys("evaluator", 4);
        Key[] memory a = _keys("arbiter", 3);
        for (uint256 i; i < e.length; ++i) {
            evaluatorKeys.push(e[i]);
        }
        for (uint256 i; i < a.length; ++i) {
            arbiterKeys.push(a[i]);
        }
        evaluators = new SignerSet(_addrs(_first(e, 3)), 2, owner);
        arbiters = new SignerSet(_addrs(a), 2, owner);
        registry = new MockReceivableRegistry();
        usdc = new MockHtsUsdc();
        verdicts = _newVerdicts(WINDOW, TIMEOUT, BOND);

        _receivable(id, IReceivableRegistry.State.Financed);
        vm.prank(treasury);
        usdc.associate();
        vm.prank(challenger);
        usdc.associate();
        usdc.mint(challenger, 10 * BOND);
        vm.prank(challenger);
        usdc.approve(address(verdicts), 10 * BOND);
    }

    // ------------------------------------------------------------------ helpers

    function _newVerdicts(uint256 window, uint256 timeout, uint256 bond) internal returns (VerdictRegistry) {
        return new VerdictRegistry(
            evaluators,
            arbiters,
            IReceivableRegistry(address(registry)),
            IERC20(address(usdc)),
            window,
            timeout,
            bond,
            treasury,
            challenger
        );
    }

    function _receivable(bytes32 rid, IReceivableRegistry.State s) internal {
        registry.set(
            rid,
            IReceivableRegistry.Receivable({
                seller: seller,
                buyer: makeAddr("buyer"),
                currency: address(usdc),
                amount: 5_000_000,
                dueDate: uint64(_now() + 30 days),
                detailsCommitment: SPEC,
                state: s,
                registeredAt: uint64(_now())
            })
        );
    }

    function _now() internal view returns (uint256) {
        return vm.getBlockTimestamp();
    }

    function _ek() internal view returns (Key[] memory) {
        return evaluatorKeys;
    }

    function _arb() internal view returns (Key[] memory) {
        return arbiterKeys;
    }

    function _verdict(uint8 outcome) internal view returns (VerdictRegistry.Verdict memory) {
        return VerdictRegistry.Verdict({
            id: id,
            specHash: SPEC,
            deliverableHash: DELIVERABLE,
            outcome: outcome,
            reason: outcome == FAIL ? 1 : 0,
            issuedAt: uint64(_now())
        });
    }

    function _evalSigs(VerdictRegistry.Verdict memory v) internal view returns (bytes[] memory) {
        return _sigs(verdicts.hashVerdict(v), _first(_ek(), 2));
    }

    function _submit(uint8 outcome) internal returns (uint64 submittedAt) {
        VerdictRegistry.Verdict memory v = _verdict(outcome);
        verdicts.submit(v, _evalSigs(v));
        return uint64(_now());
    }

    function _dispute() internal {
        vm.prank(challenger);
        verdicts.dispute(id);
    }

    function _ruling(uint8 outcome) internal view returns (bytes[] memory) {
        return _sigs(verdicts.hashRuling(id, outcome, _disputedAt(id)), _first(_arb(), 2));
    }

    function _disputedAt(bytes32 rid) internal view returns (uint64) {
        return verdicts.verdictOf(rid).disputedAt;
    }

    function _status() internal view returns (VerdictRegistry.Status s, uint8 o) {
        return verdicts.statusOf(id);
    }

    // ------------------------------------------------------------------ constructor

    function test_constructor_storesParametersAndAssociates() public view {
        assertEq(address(verdicts.EVALUATORS()), address(evaluators));
        assertEq(address(verdicts.ARBITERS()), address(arbiters));
        assertEq(address(verdicts.REGISTRY()), address(registry));
        assertEq(address(verdicts.USDC()), address(usdc));
        assertEq(verdicts.DISPUTE_WINDOW(), WINDOW);
        assertEq(verdicts.RULING_TIMEOUT(), TIMEOUT);
        assertEq(verdicts.DISPUTE_BOND(), BOND);
        assertEq(verdicts.TREASURY(), treasury);
        assertEq(verdicts.CUSTOMER_RELAY(), challenger);
        assertEq(verdicts.MAX_VERDICT_AGE(), 1 days);
        assertTrue(usdc.associated(address(verdicts)));
        assertEq(
            verdicts.VERDICT_TYPEHASH(),
            keccak256(
                "Verdict(bytes32 id,bytes32 specHash,bytes32 deliverableHash,uint8 outcome,uint8 reason,uint64 issuedAt)"
            )
        );
        assertEq(verdicts.RULING_TYPEHASH(), keccak256("Ruling(bytes32 id,uint8 outcome,uint64 disputedAt)"));
    }

    function test_constructor_revertsOnZeroAddresses() public {
        IReceivableRegistry reg = IReceivableRegistry(address(registry));
        IERC20 u = IERC20(address(usdc));
        vm.expectRevert(VerdictRegistry.ZERO_ADDRESS.selector);
        new VerdictRegistry(SignerSet(address(0)), arbiters, reg, u, WINDOW, TIMEOUT, BOND, treasury, challenger);
        vm.expectRevert(VerdictRegistry.ZERO_ADDRESS.selector);
        new VerdictRegistry(evaluators, SignerSet(address(0)), reg, u, WINDOW, TIMEOUT, BOND, treasury, challenger);
        vm.expectRevert(VerdictRegistry.ZERO_ADDRESS.selector);
        new VerdictRegistry(
            evaluators, arbiters, IReceivableRegistry(address(0)), u, WINDOW, TIMEOUT, BOND, treasury, challenger
        );
        vm.expectRevert(VerdictRegistry.ZERO_ADDRESS.selector);
        new VerdictRegistry(evaluators, arbiters, reg, IERC20(address(0)), WINDOW, TIMEOUT, BOND, treasury, challenger);
        vm.expectRevert(VerdictRegistry.ZERO_ADDRESS.selector);
        new VerdictRegistry(evaluators, arbiters, reg, u, WINDOW, TIMEOUT, BOND, address(0), challenger);
        vm.expectRevert(VerdictRegistry.ZERO_ADDRESS.selector);
        new VerdictRegistry(evaluators, arbiters, reg, u, WINDOW, TIMEOUT, BOND, treasury, address(0));
    }

    function test_constructor_windowBounds() public {
        vm.expectRevert(abi.encodeWithSelector(VerdictRegistry.BAD_WINDOW.selector, 59));
        _newVerdicts(59, TIMEOUT, BOND);
        vm.expectRevert(abi.encodeWithSelector(VerdictRegistry.BAD_WINDOW.selector, 7 days + 1));
        _newVerdicts(7 days + 1, TIMEOUT, BOND);
        assertEq(_newVerdicts(60, TIMEOUT, BOND).DISPUTE_WINDOW(), 60);
        assertEq(_newVerdicts(7 days, TIMEOUT, BOND).DISPUTE_WINDOW(), 7 days);
    }

    function test_constructor_timeoutBounds() public {
        vm.expectRevert(abi.encodeWithSelector(VerdictRegistry.BAD_TIMEOUT.selector, 1 hours - 1));
        _newVerdicts(WINDOW, 1 hours - 1, BOND);
        vm.expectRevert(abi.encodeWithSelector(VerdictRegistry.BAD_TIMEOUT.selector, 30 days + 1));
        _newVerdicts(WINDOW, 30 days + 1, BOND);
        assertEq(_newVerdicts(WINDOW, 1 hours, BOND).RULING_TIMEOUT(), 1 hours);
        assertEq(_newVerdicts(WINDOW, 30 days, BOND).RULING_TIMEOUT(), 30 days);
    }

    function test_constructor_revertsOnZeroBond() public {
        vm.expectRevert(VerdictRegistry.ZERO_AMOUNT.selector);
        _newVerdicts(WINDOW, TIMEOUT, 0);
    }

    function test_constructor_association() public {
        usdc.setAssociateResponseCode(194);
        _newVerdicts(WINDOW, TIMEOUT, BOND);
        usdc.setAssociateResponseCode(7);
        vm.expectRevert(abi.encodeWithSelector(VerdictRegistry.ASSOCIATION_FAILED.selector, 7));
        _newVerdicts(WINDOW, TIMEOUT, BOND);
    }

    function test_hashes_areEip712UnderCardVerdictsDomain() public view {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("CardVerdicts"),
                keccak256("1"),
                block.chainid,
                address(verdicts)
            )
        );
        VerdictRegistry.Verdict memory v = _verdict(FAIL);
        bytes32 vHash = keccak256(
            abi.encode(
                verdicts.VERDICT_TYPEHASH(), v.id, v.specHash, v.deliverableHash, v.outcome, v.reason, v.issuedAt
            )
        );
        assertEq(verdicts.hashVerdict(v), keccak256(abi.encodePacked("\x19\x01", domain, vHash)));
        bytes32 rHash = keccak256(abi.encode(verdicts.RULING_TYPEHASH(), id, PASS, uint64(12_345)));
        assertEq(verdicts.hashRuling(id, PASS, 12_345), keccak256(abi.encodePacked("\x19\x01", domain, rHash)));
    }

    // ------------------------------------------------------------------ submit

    function test_submit_storesAndEmits() public {
        VerdictRegistry.Verdict memory v = _verdict(FAIL);
        v.reason = 200;
        bytes[] memory sigs = _evalSigs(v);

        vm.expectEmit(address(verdicts));
        emit VerdictRegistry.VerdictSubmitted(id, FAIL, 200, SPEC, DELIVERABLE);
        vm.prank(stranger);
        verdicts.submit(v, sigs);

        VerdictRegistry.Record memory r = verdicts.verdictOf(id);
        assertEq(r.specHash, SPEC);
        assertEq(r.deliverableHash, DELIVERABLE);
        assertEq(r.outcome, FAIL);
        assertEq(r.reason, 200);
        assertEq(r.issuedAt, v.issuedAt);
        assertEq(r.submittedAt, _now());
        assertEq(r.challenger, address(0));
        assertEq(r.disputedAt, 0);
        assertFalse(r.resolved);

        (VerdictRegistry.Status s, uint8 o) = _status();
        assertEq(uint8(s), uint8(VerdictRegistry.Status.Pending));
        assertEq(o, FAIL);
        assertEq(verdicts.outcomeOf(id), FAIL);
        assertEq(verdicts.finalOutcome(id), 0);
        assertFalse(verdicts.isDisputed(id));
    }

    function test_submit_zeroDeliverableAllowed() public {
        VerdictRegistry.Verdict memory v = _verdict(FAIL);
        v.deliverableHash = bytes32(0);
        verdicts.submit(v, _evalSigs(v));
        assertEq(verdicts.verdictOf(id).deliverableHash, bytes32(0));
    }

    function test_views_beforeAnyVerdict() public view {
        (VerdictRegistry.Status s, uint8 o) = _status();
        assertEq(uint8(s), uint8(VerdictRegistry.Status.None));
        assertEq(o, 0);
        assertEq(verdicts.outcomeOf(id), 0);
        assertEq(verdicts.finalOutcome(id), 0);
        assertFalse(verdicts.isDisputed(id));
    }

    function test_submit_revertsVerdictExists() public {
        _submit(PASS);
        VerdictRegistry.Verdict memory v = _verdict(FAIL);
        bytes[] memory sigs = _evalSigs(v);
        vm.expectRevert(VerdictRegistry.VERDICT_EXISTS.selector);
        verdicts.submit(v, sigs);
    }

    function test_submit_revertsBadOutcome() public {
        VerdictRegistry.Verdict memory v = _verdict(0);
        bytes[] memory sigs = _evalSigs(v);
        vm.expectRevert(VerdictRegistry.BAD_OUTCOME.selector);
        verdicts.submit(v, sigs);
        v.outcome = 3;
        sigs = _evalSigs(v);
        vm.expectRevert(VerdictRegistry.BAD_OUTCOME.selector);
        verdicts.submit(v, sigs);
    }

    function test_submit_revertsUnknownReceivable() public {
        VerdictRegistry.Verdict memory v = _verdict(PASS);
        v.id = keccak256("never registered");
        bytes[] memory sigs = _evalSigs(v);
        vm.expectRevert(VerdictRegistry.UNKNOWN_RECEIVABLE.selector);
        verdicts.submit(v, sigs);
    }

    function test_submit_revertsSpecMismatch() public {
        VerdictRegistry.Verdict memory v = _verdict(PASS);
        v.specHash = keccak256("another spec");
        bytes[] memory sigs = _evalSigs(v);
        vm.expectRevert(VerdictRegistry.SPEC_MISMATCH.selector);
        verdicts.submit(v, sigs);
    }

    function test_submit_staleBoundaries() public {
        VerdictRegistry.Verdict memory v = _verdict(PASS);
        v.issuedAt = uint64(_now() + 1);
        bytes[] memory sigs = _evalSigs(v);
        vm.expectRevert(VerdictRegistry.STALE_VERDICT.selector);
        verdicts.submit(v, sigs);

        v.issuedAt = uint64(_now() - 1 days - 1);
        sigs = _evalSigs(v);
        vm.expectRevert(VerdictRegistry.STALE_VERDICT.selector);
        verdicts.submit(v, sigs);

        v.issuedAt = uint64(_now() - 1 days);
        verdicts.submit(v, _evalSigs(v));
        assertEq(verdicts.outcomeOf(id), PASS);
    }

    function test_submit_quorumBelowThreshold() public {
        VerdictRegistry.Verdict memory v = _verdict(PASS);
        bytes[] memory sigs = _sigs(verdicts.hashVerdict(v), _first(_ek(), 1));
        vm.expectRevert(VerdictRegistry.QUORUM_NOT_MET.selector);
        verdicts.submit(v, sigs);
    }

    function test_submit_quorumUnsorted() public {
        VerdictRegistry.Verdict memory v = _verdict(PASS);
        bytes[] memory sigs = _sigsDescending(verdicts.hashVerdict(v), _first(_ek(), 2));
        vm.expectRevert(VerdictRegistry.QUORUM_NOT_MET.selector);
        verdicts.submit(v, sigs);
    }

    function test_submit_quorumDuplicate() public {
        VerdictRegistry.Verdict memory v = _verdict(PASS);
        bytes[] memory sigs = new bytes[](2);
        sigs[0] = _sign(evaluatorKeys[0].pk, verdicts.hashVerdict(v));
        sigs[1] = sigs[0];
        vm.expectRevert(VerdictRegistry.QUORUM_NOT_MET.selector);
        verdicts.submit(v, sigs);
    }

    function test_submit_quorumNonEvaluator() public {
        VerdictRegistry.Verdict memory v = _verdict(PASS);
        Key[] memory k = new Key[](2);
        k[0] = evaluatorKeys[0];
        k[1] = evaluatorKeys[3];
        bytes[] memory sigs = _sigs(verdicts.hashVerdict(v), k);
        vm.expectRevert(VerdictRegistry.QUORUM_NOT_MET.selector);
        verdicts.submit(v, sigs);
    }

    function test_submit_arbitersCannotIssueVerdicts() public {
        VerdictRegistry.Verdict memory v = _verdict(PASS);
        bytes[] memory sigs = _sigs(verdicts.hashVerdict(v), _first(_arb(), 2));
        vm.expectRevert(VerdictRegistry.QUORUM_NOT_MET.selector);
        verdicts.submit(v, sigs);
    }

    function test_submit_quorumMalformed() public {
        VerdictRegistry.Verdict memory v = _verdict(PASS);
        bytes[] memory sigs = _evalSigs(v);
        sigs[1] = abi.encodePacked(bytes32(uint256(1)), bytes32(uint256(2)), uint8(30));
        vm.expectRevert(VerdictRegistry.QUORUM_NOT_MET.selector);
        verdicts.submit(v, sigs);
    }

    function test_submit_quorumForAnotherContractDomain() public {
        VerdictRegistry other = _newVerdicts(WINDOW, TIMEOUT, BOND);
        VerdictRegistry.Verdict memory v = _verdict(PASS);
        bytes[] memory sigs = _sigs(other.hashVerdict(v), _first(_ek(), 2));
        vm.expectRevert(VerdictRegistry.QUORUM_NOT_MET.selector);
        verdicts.submit(v, sigs);
        other.submit(v, sigs);
    }

    function test_submit_tamperedVerdict() public {
        VerdictRegistry.Verdict memory v = _verdict(FAIL);
        bytes[] memory sigs = _evalSigs(v);
        v.outcome = PASS;
        vm.expectRevert(VerdictRegistry.QUORUM_NOT_MET.selector);
        verdicts.submit(v, sigs);
    }

    // ------------------------------------------------------------------ status without dispute

    function test_status_pendingThenFinalAtWindowEnd() public {
        uint64 t = _submit(PASS);
        vm.warp(t + WINDOW);
        (VerdictRegistry.Status s,) = _status();
        assertEq(uint8(s), uint8(VerdictRegistry.Status.Pending));
        assertEq(verdicts.finalOutcome(id), 0);

        vm.warp(t + WINDOW + 1);
        uint8 o;
        (s, o) = _status();
        assertEq(uint8(s), uint8(VerdictRegistry.Status.Final));
        assertEq(o, PASS);
        assertEq(verdicts.finalOutcome(id), PASS);
    }

    function testFuzz_status_timelineWithoutDispute(uint256 dt) public {
        dt = bound(dt, 0, 30 days);
        uint64 t = _submit(FAIL);
        vm.warp(t + dt);
        (VerdictRegistry.Status s, uint8 o) = _status();
        assertEq(o, FAIL);
        if (dt <= WINDOW) {
            assertEq(uint8(s), uint8(VerdictRegistry.Status.Pending));
            assertEq(verdicts.finalOutcome(id), 0);
        } else {
            assertEq(uint8(s), uint8(VerdictRegistry.Status.Final));
            assertEq(verdicts.finalOutcome(id), FAIL);
        }
    }

    // ------------------------------------------------------------------ dispute

    function test_dispute_pullsBondAndEmits() public {
        _submit(FAIL);
        vm.expectEmit(address(verdicts));
        emit VerdictRegistry.Disputed(id, challenger);
        _dispute();

        assertEq(usdc.balanceOf(address(verdicts)), BOND);
        assertEq(usdc.balanceOf(challenger), 9 * BOND);
        VerdictRegistry.Record memory r = verdicts.verdictOf(id);
        assertEq(r.challenger, challenger);
        assertEq(r.disputedAt, _now());
        assertFalse(r.resolved);
        (VerdictRegistry.Status s, uint8 o) = _status();
        assertEq(uint8(s), uint8(VerdictRegistry.Status.Disputed));
        assertEq(o, FAIL);
        assertTrue(verdicts.isDisputed(id));
        assertEq(verdicts.finalOutcome(id), 0);
        assertEq(verdicts.outcomeOf(id), FAIL);

        // still Disputed after the window
        vm.warp(_now() + WINDOW + 1);
        (s,) = _status();
        assertEq(uint8(s), uint8(VerdictRegistry.Status.Disputed));
    }

    function test_dispute_revertsNoVerdict() public {
        vm.expectRevert(VerdictRegistry.NO_VERDICT.selector);
        vm.prank(challenger);
        verdicts.dispute(id);
    }

    function test_dispute_revertsAlreadyDisputed() public {
        _submit(FAIL);
        _dispute();
        vm.expectRevert(VerdictRegistry.ALREADY_DISPUTED.selector);
        _dispute();
    }

    function test_dispute_onlyOnceEvenAfterResolution() public {
        _submit(FAIL);
        _dispute();
        verdicts.resolve(id, FAIL, _ruling(FAIL));
        vm.expectRevert(VerdictRegistry.ALREADY_DISPUTED.selector);
        _dispute();
    }

    function test_dispute_windowBoundary() public {
        uint64 t = _submit(FAIL);
        vm.warp(t + WINDOW + 1);
        vm.expectRevert(VerdictRegistry.WINDOW_CLOSED.selector);
        _dispute();
        vm.warp(t + WINDOW);
        _dispute();
        assertTrue(verdicts.isDisputed(id));
    }

    function test_dispute_revertsAfterRepaid() public {
        _submit(FAIL);
        registry.setState(id, IReceivableRegistry.State.Repaid);
        vm.expectRevert(VerdictRegistry.ALREADY_SETTLED.selector);
        _dispute();
    }

    function test_dispute_allowedWhileOverdueOrDefaulted() public {
        _submit(FAIL);
        registry.setState(id, IReceivableRegistry.State.Defaulted);
        _dispute();
        assertTrue(verdicts.isDisputed(id));
    }

    function test_dispute_revertsWithoutAllowance() public {
        _submit(FAIL);
        vm.prank(seller);
        usdc.associate();
        usdc.mint(seller, BOND);
        vm.expectRevert(
            abi.encodeWithSelector(IERC20Errors.ERC20InsufficientAllowance.selector, address(verdicts), 0, BOND)
        );
        vm.prank(seller);
        verdicts.dispute(id);
    }

    /// @dev Spec 6.4: only the receivable's seller or the customer relay may dispute.
    function test_dispute_onlySellerOrCustomerRelay() public {
        _submit(FAIL);
        vm.prank(stranger);
        usdc.associate();
        usdc.mint(stranger, BOND);
        vm.prank(stranger);
        usdc.approve(address(verdicts), BOND);
        vm.prank(stranger);
        vm.expectRevert(VerdictRegistry.NOT_A_PARTY.selector);
        verdicts.dispute(id);
        // the treasury and the arbiters are not parties either
        vm.prank(treasury);
        vm.expectRevert(VerdictRegistry.NOT_A_PARTY.selector);
        verdicts.dispute(id);

        vm.prank(seller);
        usdc.associate();
        usdc.mint(seller, BOND);
        vm.prank(seller);
        usdc.approve(address(verdicts), BOND);
        vm.expectEmit(address(verdicts));
        emit VerdictRegistry.Disputed(id, seller);
        vm.prank(seller);
        verdicts.dispute(id);
        assertEq(verdicts.verdictOf(id).challenger, seller);
    }

    function test_dispute_customerRelayMayDispute() public {
        _submit(PASS);
        _dispute();
        assertEq(verdicts.verdictOf(id).challenger, challenger);
    }

    // ------------------------------------------------------------------ resolve

    function test_resolve_overturnedReturnsBond() public {
        _submit(FAIL);
        _dispute();
        bytes[] memory sigs = _ruling(PASS);

        vm.expectEmit(address(verdicts));
        emit VerdictRegistry.Resolved(id, PASS, true);
        vm.expectEmit(address(verdicts));
        emit VerdictRegistry.BondCredited(id, challenger, BOND);
        vm.prank(stranger);
        verdicts.resolve(id, PASS, sigs);

        // The bond is credited, not pushed: it stays in the contract until claimed.
        assertEq(verdicts.claimable(challenger), BOND);
        assertEq(verdicts.claimable(treasury), 0);
        assertEq(usdc.balanceOf(address(verdicts)), BOND);
        assertEq(usdc.balanceOf(challenger), 9 * BOND);
        verdicts.claim(challenger);
        assertEq(usdc.balanceOf(challenger), 10 * BOND);
        assertEq(usdc.balanceOf(treasury), 0);
        assertEq(usdc.balanceOf(address(verdicts)), 0);
        VerdictRegistry.Record memory r = verdicts.verdictOf(id);
        assertEq(r.outcome, PASS);
        assertTrue(r.resolved);
        (VerdictRegistry.Status s, uint8 o) = _status();
        assertEq(uint8(s), uint8(VerdictRegistry.Status.Final));
        assertEq(o, PASS);
        assertEq(verdicts.finalOutcome(id), PASS);
        assertEq(verdicts.outcomeOf(id), PASS);
        assertFalse(verdicts.isDisputed(id));
    }

    function test_resolve_upheldForfeitsBondToTreasury() public {
        _submit(PASS);
        _dispute();
        vm.expectEmit(address(verdicts));
        emit VerdictRegistry.Resolved(id, PASS, false);
        vm.expectEmit(address(verdicts));
        emit VerdictRegistry.BondCredited(id, treasury, BOND);
        verdicts.resolve(id, PASS, _ruling(PASS));

        assertEq(verdicts.claimable(treasury), BOND);
        assertEq(verdicts.claimable(challenger), 0);
        verdicts.claim(treasury);
        assertEq(usdc.balanceOf(challenger), 9 * BOND);
        assertEq(usdc.balanceOf(treasury), BOND);
        assertEq(usdc.balanceOf(address(verdicts)), 0);
        assertEq(verdicts.finalOutcome(id), PASS);
        assertFalse(verdicts.isDisputed(id));
    }

    function test_resolve_revertsNoOpenDispute() public {
        bytes[] memory sigs = _ruling(PASS);
        vm.expectRevert(VerdictRegistry.NO_OPEN_DISPUTE.selector);
        verdicts.resolve(id, PASS, sigs);

        _submit(FAIL);
        vm.expectRevert(VerdictRegistry.NO_OPEN_DISPUTE.selector);
        verdicts.resolve(id, PASS, sigs);

        _dispute();
        sigs = _ruling(PASS);
        verdicts.resolve(id, PASS, sigs);
        vm.expectRevert(VerdictRegistry.NO_OPEN_DISPUTE.selector);
        verdicts.resolve(id, PASS, sigs);
    }

    function test_resolve_revertsBadOutcome() public {
        _submit(FAIL);
        _dispute();
        bytes[] memory sigs = _ruling(0);
        vm.expectRevert(VerdictRegistry.BAD_OUTCOME.selector);
        verdicts.resolve(id, 0, sigs);
        sigs = _ruling(3);
        vm.expectRevert(VerdictRegistry.BAD_OUTCOME.selector);
        verdicts.resolve(id, 3, sigs);
    }

    function test_resolve_quorumRules() public {
        _submit(FAIL);
        _dispute();
        // evaluators are not arbiters
        uint64 at = _disputedAt(id);
        bytes[] memory sigs = _sigs(verdicts.hashRuling(id, PASS, at), _first(_ek(), 2));
        vm.expectRevert(VerdictRegistry.QUORUM_NOT_MET.selector);
        verdicts.resolve(id, PASS, sigs);
        // a ruling for the other outcome
        sigs = _ruling(FAIL);
        vm.expectRevert(VerdictRegistry.QUORUM_NOT_MET.selector);
        verdicts.resolve(id, PASS, sigs);
        // a ruling for another receivable
        sigs = _sigs(verdicts.hashRuling(keccak256("other"), PASS, at), _first(_arb(), 2));
        vm.expectRevert(VerdictRegistry.QUORUM_NOT_MET.selector);
        verdicts.resolve(id, PASS, sigs);
        // below threshold, unsorted
        sigs = _sigs(verdicts.hashRuling(id, PASS, at), _first(_arb(), 1));
        vm.expectRevert(VerdictRegistry.QUORUM_NOT_MET.selector);
        verdicts.resolve(id, PASS, sigs);
        sigs = _sigsDescending(verdicts.hashRuling(id, PASS, at), _first(_arb(), 2));
        vm.expectRevert(VerdictRegistry.QUORUM_NOT_MET.selector);
        verdicts.resolve(id, PASS, sigs);
        // a ruling under another VerdictRegistry's domain
        VerdictRegistry other = _newVerdicts(WINDOW, TIMEOUT, BOND);
        sigs = _sigs(other.hashRuling(id, PASS, at), _first(_arb(), 2));
        vm.expectRevert(VerdictRegistry.QUORUM_NOT_MET.selector);
        verdicts.resolve(id, PASS, sigs);
        // exactly threshold works
        verdicts.resolve(id, PASS, _ruling(PASS));
    }

    /// @dev Spec 6.4: a ruling is accepted up to `disputedAt + RULING_TIMEOUT` and refused after.
    function test_resolve_refusedAfterTimeout() public {
        _submit(FAIL);
        _dispute();
        uint256 disputedAt = _now();
        bytes[] memory sigs = _ruling(PASS);
        vm.warp(disputedAt + TIMEOUT + 1);
        vm.expectRevert(VerdictRegistry.RULING_TOO_LATE.selector);
        verdicts.resolve(id, PASS, sigs);

        vm.warp(disputedAt + TIMEOUT);
        verdicts.resolve(id, PASS, sigs);
        assertEq(verdicts.finalOutcome(id), PASS);
        vm.expectRevert(VerdictRegistry.NO_OPEN_DISPUTE.selector);
        verdicts.expireDispute(id);
    }

    /// @dev Spec 6.4: a ruling is bound to the dispute's `disputedAt`.
    function test_resolve_rulingBoundToDisputedAt() public {
        _submit(FAIL);
        vm.warp(_now() + 1 hours);
        _dispute();
        uint64 disputedAt = _disputedAt(id);
        bytes[] memory sigs = _sigs(verdicts.hashRuling(id, PASS, disputedAt - 1), _first(_arb(), 2));
        vm.expectRevert(VerdictRegistry.QUORUM_NOT_MET.selector);
        verdicts.resolve(id, PASS, sigs);
        sigs = _sigs(verdicts.hashRuling(id, PASS, 0), _first(_arb(), 2));
        vm.expectRevert(VerdictRegistry.QUORUM_NOT_MET.selector);
        verdicts.resolve(id, PASS, sigs);
        verdicts.resolve(id, PASS, _sigs(verdicts.hashRuling(id, PASS, disputedAt), _first(_arb(), 2)));
        assertEq(verdicts.outcomeOf(id), PASS);
    }

    /// @dev Spec 6.4: past `disputedAt + RULING_TIMEOUT` an unruled dispute is expired in every view, before
    ///      anyone calls `expireDispute`.
    function test_timedOutDispute_expiresByItselfInViews() public {
        _submit(FAIL);
        _dispute();
        uint256 disputedAt = _now();
        vm.warp(disputedAt + TIMEOUT);
        assertTrue(verdicts.isDisputed(id));
        (VerdictRegistry.Status s,) = _status();
        assertEq(uint8(s), uint8(VerdictRegistry.Status.Disputed));
        assertEq(verdicts.finalOutcome(id), 0);

        vm.warp(disputedAt + TIMEOUT + 1);
        assertFalse(verdicts.isDisputed(id));
        uint8 o;
        (s, o) = _status();
        assertEq(uint8(s), uint8(VerdictRegistry.Status.Final));
        assertEq(o, FAIL);
        assertEq(verdicts.finalOutcome(id), FAIL, "the verdict stands");
        assertEq(verdicts.claimable(challenger), 0, "the bond is credited only by expireDispute");

        verdicts.expireDispute(id);
        assertEq(verdicts.claimable(challenger), BOND);
        assertEq(verdicts.finalOutcome(id), FAIL);
    }

    /// @dev Spec 6.4: the ruling timeout runs from `disputedAt`, not from the verdict's submission.
    function test_rulingTimeout_runsFromDisputedAt() public {
        uint64 t = _submit(PASS);
        // Disputed at the very end of the window, a day after the verdict.
        vm.warp(t + WINDOW);
        _dispute();
        uint256 disputedAt = _now();
        assertEq(disputedAt, t + WINDOW);

        // A timeout counted from the verdict would already be over here.
        vm.warp(t + TIMEOUT + 1);
        assertTrue(verdicts.isDisputed(id), "still disputed: the clock started at disputedAt");
        vm.expectRevert(VerdictRegistry.TOO_EARLY.selector);
        verdicts.expireDispute(id);
        verdicts.resolve(id, FAIL, _ruling(FAIL));
        assertEq(verdicts.finalOutcome(id), FAIL);
    }

    function test_rulingTimeout_expiryFromDisputedAt() public {
        uint64 t = _submit(PASS);
        vm.warp(t + WINDOW);
        _dispute();
        vm.warp(t + WINDOW + TIMEOUT);
        vm.expectRevert(VerdictRegistry.TOO_EARLY.selector);
        verdicts.expireDispute(id);
        vm.warp(t + WINDOW + TIMEOUT + 1);
        verdicts.expireDispute(id);
        assertEq(verdicts.finalOutcome(id), PASS);
    }

    // ------------------------------------------------------------------ expireDispute

    function test_expireDispute_afterTimeoutReturnsBondVerdictStands() public {
        _submit(FAIL);
        _dispute();
        uint256 disputedAt = _now();

        vm.warp(disputedAt + TIMEOUT);
        vm.expectRevert(VerdictRegistry.TOO_EARLY.selector);
        verdicts.expireDispute(id);

        vm.warp(disputedAt + TIMEOUT + 1);
        vm.expectEmit(address(verdicts));
        emit VerdictRegistry.DisputeExpired(id);
        vm.expectEmit(address(verdicts));
        emit VerdictRegistry.BondCredited(id, challenger, BOND);
        vm.prank(stranger);
        verdicts.expireDispute(id);

        assertEq(verdicts.claimable(challenger), BOND);
        verdicts.claim(challenger);
        assertEq(usdc.balanceOf(challenger), 10 * BOND);
        assertEq(usdc.balanceOf(address(verdicts)), 0);
        assertEq(usdc.balanceOf(treasury), 0);
        VerdictRegistry.Record memory r = verdicts.verdictOf(id);
        assertEq(r.outcome, FAIL);
        assertTrue(r.resolved);
        (VerdictRegistry.Status s, uint8 o) = _status();
        assertEq(uint8(s), uint8(VerdictRegistry.Status.Final));
        assertEq(o, FAIL);
        assertEq(verdicts.finalOutcome(id), FAIL);
        assertFalse(verdicts.isDisputed(id));

        // a resolved dispute can neither expire again nor be ruled on
        vm.expectRevert(VerdictRegistry.NO_OPEN_DISPUTE.selector);
        verdicts.expireDispute(id);
        bytes[] memory sigs = _ruling(PASS);
        vm.expectRevert(VerdictRegistry.NO_OPEN_DISPUTE.selector);
        verdicts.resolve(id, PASS, sigs);
    }

    function test_expireDispute_revertsNoOpenDispute() public {
        vm.expectRevert(VerdictRegistry.NO_OPEN_DISPUTE.selector);
        verdicts.expireDispute(id);
        _submit(FAIL);
        vm.warp(_now() + 30 days);
        vm.expectRevert(VerdictRegistry.NO_OPEN_DISPUTE.selector);
        verdicts.expireDispute(id);
    }

    // ------------------------------------------------------------------ fuzz

    /// @dev Whatever the verdict and the ruling, the bond leaves the contract exactly once: to the challenger when
    ///      the ruling differs (or the dispute expires), to the treasury when it agrees.
    function testFuzz_disputeBondAccounting(bool verdictPass, bool rulingPass, bool expire) public {
        uint8 outcome = verdictPass ? PASS : FAIL;
        uint8 ruling = rulingPass ? PASS : FAIL;
        _submit(outcome);
        _dispute();
        if (expire) {
            vm.warp(_now() + TIMEOUT + 1);
            verdicts.expireDispute(id);
        } else {
            verdicts.resolve(id, ruling, _ruling(ruling));
        }
        bool challengerWins = expire || ruling != outcome;
        assertEq(verdicts.claimable(challenger), challengerWins ? BOND : 0);
        assertEq(verdicts.claimable(treasury), challengerWins ? 0 : BOND);
        assertEq(usdc.balanceOf(address(verdicts)), BOND, "credited, not pushed");
        verdicts.claim(challengerWins ? challenger : treasury);
        assertEq(usdc.balanceOf(address(verdicts)), 0);
        assertEq(usdc.balanceOf(challenger), challengerWins ? 10 * BOND : 9 * BOND);
        assertEq(usdc.balanceOf(treasury), challengerWins ? 0 : BOND);
        assertEq(verdicts.finalOutcome(id), expire ? outcome : ruling);
    }

    // ------------------------------------------------------------------ claim (bonds are pulled, never pushed)

    function test_claim_paysWholeCreditToRecipient_anyoneMayCall() public {
        _submit(FAIL);
        _dispute();
        verdicts.resolve(id, PASS, _ruling(PASS));

        vm.expectEmit(address(verdicts));
        emit VerdictRegistry.BondClaimed(challenger, BOND);
        vm.prank(stranger);
        verdicts.claim(challenger);
        assertEq(usdc.balanceOf(challenger), 10 * BOND, "paid to the recipient, not the caller");
        assertEq(usdc.balanceOf(stranger), 0);
        assertEq(verdicts.claimable(challenger), 0);

        vm.expectRevert(VerdictRegistry.NOTHING_TO_CLAIM.selector);
        verdicts.claim(challenger);
    }

    function test_claim_revertsNothingToClaim() public {
        vm.expectRevert(VerdictRegistry.NOTHING_TO_CLAIM.selector);
        verdicts.claim(treasury);
        vm.expectRevert(VerdictRegistry.NOTHING_TO_CLAIM.selector);
        verdicts.claim(address(0));
    }

    function test_claim_creditsAccumulateAcrossDisputes() public {
        bytes32 id2 = keccak256("receivable-2");
        _receivable(id2, IReceivableRegistry.State.Financed);
        _submit(PASS);
        VerdictRegistry.Verdict memory v2 = _verdict(PASS);
        v2.id = id2;
        verdicts.submit(v2, _evalSigs(v2));
        _dispute();
        vm.prank(challenger);
        verdicts.dispute(id2);

        verdicts.resolve(id, PASS, _ruling(PASS));
        verdicts.resolve(id2, PASS, _sigs(verdicts.hashRuling(id2, PASS, _disputedAt(id2)), _first(_arb(), 2)));
        assertEq(verdicts.claimable(treasury), 2 * BOND);

        vm.expectEmit(address(verdicts));
        emit VerdictRegistry.BondClaimed(treasury, 2 * BOND);
        verdicts.claim(treasury);
        assertEq(usdc.balanceOf(treasury), 2 * BOND);
        assertEq(usdc.balanceOf(address(verdicts)), 0);
    }

    /// @dev Spec 6.3: a recipient that cannot receive USDC (not associated) never blocks a ruling or an expiry;
    ///      only its own claim fails until it associates.
    function test_unassociatedRecipient_neverBlocksRulings() public {
        address coldTreasury = makeAddr("coldTreasury");
        verdicts = new VerdictRegistry(
            evaluators,
            arbiters,
            IReceivableRegistry(address(registry)),
            IERC20(address(usdc)),
            WINDOW,
            TIMEOUT,
            BOND,
            coldTreasury,
            challenger
        );
        vm.prank(challenger);
        usdc.approve(address(verdicts), 10 * BOND);
        _submit(PASS);
        _dispute();
        verdicts.resolve(id, PASS, _ruling(PASS));
        assertEq(verdicts.finalOutcome(id), PASS, "upheld although the treasury cannot receive USDC");
        assertEq(verdicts.claimable(coldTreasury), BOND);

        vm.expectRevert(abi.encodeWithSelector(MockHtsUsdc.TokenNotAssociatedToAccount.selector, coldTreasury));
        verdicts.claim(coldTreasury);
        assertEq(verdicts.claimable(coldTreasury), BOND, "credit kept after a failed claim");

        vm.prank(coldTreasury);
        usdc.associate();
        verdicts.claim(coldTreasury);
        assertEq(usdc.balanceOf(coldTreasury), BOND);
    }

    function test_dissociatedChallenger_neverBlocksOverturnOrExpiry() public {
        // The seller disputes, then dissociates.
        address cold = seller;
        vm.prank(cold);
        usdc.associate();
        usdc.mint(cold, 2 * BOND);
        vm.prank(cold);
        usdc.approve(address(verdicts), 2 * BOND);
        _submit(FAIL);
        vm.prank(cold);
        verdicts.dispute(id);
        // The challenger dissociates while the dispute is open: it can no longer receive USDC.
        vm.prank(cold);
        usdc.dissociate();
        verdicts.resolve(id, PASS, _ruling(PASS));
        assertEq(verdicts.finalOutcome(id), PASS, "overturned although the challenger cannot receive USDC");
        assertEq(verdicts.claimable(cold), BOND);
    }
}
