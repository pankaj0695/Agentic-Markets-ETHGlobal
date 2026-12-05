// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Pausable } from "@openzeppelin/contracts/utils/Pausable.sol";
import { CardSigners } from "./CardSigners.sol";
import { HoldAttestor } from "../../src/card/HoldAttestor.sol";
import { SignerSet } from "../../src/card/SignerSet.sol";
import { IReceivableRegistry } from "../../src/core/interfaces/IReceivableRegistry.sol";
import { MockReceivableRegistry } from "../mocks/MockReceivableRegistry.sol";

abstract contract HoldAttestorBase is CardSigners {
    uint256 internal constant CAP_LIMIT = 10_000_000_000;
    uint256 internal constant PER_JOB = 20_000_000;
    uint256 internal constant PER_CARD = 50_000_000;
    uint256 internal constant PER_DAY = 100_000_000;
    uint256 internal constant OPEN_TOTAL = 150_000_000;
    bytes32 internal constant CARD = keccak256("card:fingerprint-1");

    address internal owner = makeAddr("owner");
    address internal guardian = makeAddr("guardian");
    address internal operator = makeAddr("operator");
    address internal stranger = makeAddr("stranger");

    Key[] internal attestorKeys;
    SignerSet internal attestors;
    MockReceivableRegistry internal registry;
    HoldAttestor internal holds;

    function setUp() public virtual {
        // A fixed start, well inside a UTC day, so day arithmetic is predictable.
        vm.warp(1_800_000_000);
        Key[] memory k = _keys("attestor", 4);
        for (uint256 i; i < k.length; ++i) {
            attestorKeys.push(k[i]);
        }
        attestors = new SignerSet(_addrs(_first(k, 3)), 2, owner);
        registry = new MockReceivableRegistry();
        holds = _newHolds();
    }

    function _newHolds() internal returns (HoldAttestor) {
        return new HoldAttestor(
            attestors,
            IReceivableRegistry(address(registry)),
            CAP_LIMIT,
            PER_JOB,
            PER_CARD,
            PER_DAY,
            OPEN_TOTAL,
            owner,
            guardian
        );
    }

    function _ak() internal view returns (Key[] memory) {
        return attestorKeys;
    }

    function _now() internal view returns (uint256) {
        return vm.getBlockTimestamp();
    }

    /// @dev A hold `n` on `card` for `amount`, capturable for 7 days, attestable for 1 hour.
    function _hold(uint256 n, bytes32 card, uint256 amount) internal view returns (HoldAttestor.Hold memory) {
        return HoldAttestor.Hold({
            id: keccak256(abi.encode("receivable", n)),
            holdHash: keccak256(abi.encode("pi_", n)),
            cardHash: card,
            operator: operator,
            amount: amount,
            holdExpiry: uint64(_now() + 7 days),
            deadline: uint64(_now() + 1 hours)
        });
    }

    function _quorum(HoldAttestor.Hold memory h) internal view returns (bytes[] memory) {
        return _sigs(holds.hashHold(h), _first(_ak(), 2));
    }

    function _attest(HoldAttestor.Hold memory h) internal {
        holds.attest(h, _quorum(h));
    }

    function _setState(bytes32 id, IReceivableRegistry.State s) internal {
        registry.setState(id, s);
    }
}

contract HoldAttestorTest is HoldAttestorBase {
    // ------------------------------------------------------------------ constructor

    function test_constructor_storesParameters() public view {
        assertEq(address(holds.ATTESTORS()), address(attestors));
        assertEq(address(holds.REGISTRY()), address(registry));
        assertEq(holds.CAP_LIMIT(), CAP_LIMIT);
        assertEq(holds.CLOSE_GRACE(), 1 days);
        assertEq(holds.maxPerJob(), PER_JOB);
        assertEq(holds.maxPerCard(), PER_CARD);
        assertEq(holds.maxPerDay(), PER_DAY);
        assertEq(holds.maxOpenTotal(), OPEN_TOTAL);
        assertEq(holds.owner(), owner);
        assertEq(holds.guardian(), guardian);
        assertEq(
            holds.HOLD_TYPEHASH(),
            keccak256(
                "Hold(bytes32 id,bytes32 holdHash,bytes32 cardHash,address operator,uint256 amount,uint64 holdExpiry,uint64 deadline)"
            )
        );
    }

    function test_constructor_emitsCaps() public {
        vm.expectEmit();
        emit HoldAttestor.MaxPerJobSet(0, PER_JOB);
        vm.expectEmit();
        emit HoldAttestor.MaxPerCardSet(0, PER_CARD);
        vm.expectEmit();
        emit HoldAttestor.MaxPerDaySet(0, PER_DAY);
        vm.expectEmit();
        emit HoldAttestor.MaxOpenTotalSet(0, OPEN_TOTAL);
        _newHolds();
    }

    function test_constructor_revertsOnZeroAddresses() public {
        IReceivableRegistry reg = IReceivableRegistry(address(registry));
        vm.expectRevert(HoldAttestor.ZERO_ADDRESS.selector);
        new HoldAttestor(SignerSet(address(0)), reg, CAP_LIMIT, 1, 1, 1, 1, owner, guardian);
        vm.expectRevert(HoldAttestor.ZERO_ADDRESS.selector);
        new HoldAttestor(attestors, IReceivableRegistry(address(0)), CAP_LIMIT, 1, 1, 1, 1, owner, guardian);
    }

    function test_constructor_revertsOnCapAboveLimit() public {
        IReceivableRegistry reg = IReceivableRegistry(address(registry));
        uint256 over = CAP_LIMIT + 1;
        bytes memory err = abi.encodeWithSelector(HoldAttestor.ABOVE_CAP_LIMIT.selector, over, CAP_LIMIT);
        vm.expectRevert(err);
        new HoldAttestor(attestors, reg, CAP_LIMIT, over, 1, 1, 1, owner, guardian);
        vm.expectRevert(err);
        new HoldAttestor(attestors, reg, CAP_LIMIT, 1, over, 1, 1, owner, guardian);
        vm.expectRevert(err);
        new HoldAttestor(attestors, reg, CAP_LIMIT, 1, 1, over, 1, owner, guardian);
        vm.expectRevert(err);
        new HoldAttestor(attestors, reg, CAP_LIMIT, 1, 1, 1, over, owner, guardian);
        // exactly the limit is fine
        new HoldAttestor(attestors, reg, CAP_LIMIT, CAP_LIMIT, CAP_LIMIT, CAP_LIMIT, CAP_LIMIT, owner, guardian);
    }

    function test_hashHold_isEip712UnderCardHoldAttestorDomain() public view {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        bytes32 structHash = keccak256(
            abi.encode(
                holds.HOLD_TYPEHASH(), h.id, h.holdHash, h.cardHash, h.operator, h.amount, h.holdExpiry, h.deadline
            )
        );
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("CardHoldAttestor"),
                keccak256("1"),
                block.chainid,
                address(holds)
            )
        );
        assertEq(holds.hashHold(h), keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
    }

    // ------------------------------------------------------------------ attest

    function test_attest_storesHoldAndEmits() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        bytes[] memory sigs = _quorum(h);

        vm.expectEmit(address(holds));
        emit HoldAttestor.HoldAttested(h.id, h.holdHash, h.cardHash, h.operator, h.amount, h.holdExpiry);
        vm.prank(stranger);
        holds.attest(h, sigs);

        (address op, bytes32 card, bytes32 holdHash, uint256 amount, uint64 expiry, bool open, bool void_) =
            holds.holdOf(h.id);
        assertFalse(void_);
        assertEq(op, operator);
        assertEq(card, CARD);
        assertEq(holdHash, h.holdHash);
        assertEq(amount, 5_000_000);
        assertEq(expiry, h.holdExpiry);
        assertTrue(open);
        assertTrue(holds.isOpen(h.id));
        assertEq(holds.openByCard(CARD), 5_000_000);
        assertEq(holds.openTotal(), 5_000_000);
        assertEq(holds.attestedOn(_now() / 1 days), 5_000_000);
    }

    function test_attest_revertsAlreadyAttested() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        _attest(h);
        h.holdHash = keccak256("another intent");
        bytes[] memory sigs = _quorum(h);
        vm.expectRevert(HoldAttestor.ALREADY_ATTESTED.selector);
        holds.attest(h, sigs);
    }

    function test_attest_revertsHoldUsed() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        _attest(h);
        HoldAttestor.Hold memory h2 = _hold(2, CARD, 5_000_000);
        h2.holdHash = h.holdHash;
        bytes[] memory sigs = _quorum(h2);
        vm.expectRevert(HoldAttestor.HOLD_USED.selector);
        holds.attest(h2, sigs);
    }

    function test_attest_revertsZeroOperator() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        h.operator = address(0);
        bytes[] memory sigs = _quorum(h);
        vm.expectRevert(HoldAttestor.ZERO_ADDRESS.selector);
        holds.attest(h, sigs);
    }

    function test_attest_revertsZeroAmount() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 0);
        bytes[] memory sigs = _quorum(h);
        vm.expectRevert(HoldAttestor.ZERO_AMOUNT.selector);
        holds.attest(h, sigs);
    }

    function test_attest_deadlineBoundary() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        bytes[] memory sigs = _quorum(h);
        vm.warp(h.deadline + 1);
        vm.expectRevert(HoldAttestor.EXPIRED.selector);
        holds.attest(h, sigs);
        vm.warp(h.deadline);
        holds.attest(h, sigs);
        assertTrue(holds.isOpen(h.id));
    }

    function test_attest_holdExpiryBoundary() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        h.holdExpiry = uint64(_now());
        bytes[] memory sigs = _quorum(h);
        vm.expectRevert(HoldAttestor.EXPIRED.selector);
        holds.attest(h, sigs);

        h.holdExpiry = uint64(_now() - 1);
        sigs = _quorum(h);
        vm.expectRevert(HoldAttestor.EXPIRED.selector);
        holds.attest(h, sigs);

        h.holdExpiry = uint64(_now() + 1);
        _attest(h);
        assertTrue(holds.isOpen(h.id));
    }

    /// @dev Spec 6.4: a hold may expire at most 31 days after the attestation.
    function test_attest_holdTooLongBoundary() public {
        assertEq(holds.MAX_HOLD_TERM(), 31 days);
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        h.holdExpiry = uint64(_now() + 31 days + 1);
        bytes[] memory sigs = _quorum(h);
        vm.expectRevert(HoldAttestor.HOLD_TOO_LONG.selector);
        holds.attest(h, sigs);

        h.holdExpiry = uint64(_now() + 31 days);
        _attest(h);
        assertTrue(holds.isOpen(h.id));
    }

    /// @dev Spec 6.4: the day bucket is `block.timestamp / 1 days` at attest time. Two attests one second apart
    ///      across UTC midnight land in different buckets, and the second is checked against its own day only.
    function test_attest_dayBucketAcrossMidnight() public {
        uint256 day = _now() / 1 days;
        uint256 midnight = (day + 1) * 1 days;
        vm.warp(midnight - 1);
        for (uint256 i; i < 5; ++i) {
            _attest(_hold(i, keccak256(abi.encode("card", i)), 20_000_000));
        }
        assertEq(holds.attestedOn(day), PER_DAY, "the last second of the day fills the day");

        vm.warp(midnight);
        HoldAttestor.Hold memory h = _hold(9, keccak256("card:9"), 20_000_000);
        _attest(h);
        assertEq(holds.attestedOn(day), PER_DAY, "yesterday unchanged");
        assertEq(holds.attestedOn(day + 1), 20_000_000, "midnight opens a new bucket");
    }

    function test_attest_jobCapBoundary() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, PER_JOB + 1);
        bytes[] memory sigs = _quorum(h);
        vm.expectRevert(HoldAttestor.ABOVE_JOB_CAP.selector);
        holds.attest(h, sigs);

        h.amount = PER_JOB;
        _attest(h);
        assertEq(holds.openTotal(), PER_JOB);
    }

    function test_attest_cardCapBoundary() public {
        // 20 + 20 + 10 = 50 = PER_CARD
        _attest(_hold(1, CARD, 20_000_000));
        _attest(_hold(2, CARD, 20_000_000));
        HoldAttestor.Hold memory h = _hold(3, CARD, 10_000_001);
        bytes[] memory sigs = _quorum(h);
        vm.expectRevert(HoldAttestor.ABOVE_CARD_CAP.selector);
        holds.attest(h, sigs);

        h.amount = 10_000_000;
        _attest(h);
        assertEq(holds.openByCard(CARD), PER_CARD);
        // another card is unaffected
        _attest(_hold(4, keccak256("card:2"), 20_000_000));
        assertEq(holds.openByCard(keccak256("card:2")), 20_000_000);
    }

    function test_attest_cardCapFreedByClose() public {
        HoldAttestor.Hold memory a = _hold(1, CARD, 20_000_000);
        _attest(a);
        _attest(_hold(2, CARD, 20_000_000));
        _attest(_hold(3, CARD, 10_000_000));
        HoldAttestor.Hold memory h = _hold(4, CARD, 20_000_000);
        bytes[] memory sigs = _quorum(h);
        vm.expectRevert(HoldAttestor.ABOVE_CARD_CAP.selector);
        holds.attest(h, sigs);

        _setState(a.id, IReceivableRegistry.State.Repaid);
        holds.close(a.id);
        holds.attest(h, sigs);
        assertEq(holds.openByCard(CARD), PER_CARD);
    }

    function test_attest_dayCapBoundaryAndRollover() public {
        // five 20 USDC holds on five cards fill the 100 USDC day exactly
        for (uint256 i; i < 5; ++i) {
            _attest(_hold(i, keccak256(abi.encode("card", i)), 20_000_000));
        }
        uint256 day = _now() / 1 days;
        assertEq(holds.attestedOn(day), PER_DAY);
        HoldAttestor.Hold memory h = _hold(9, keccak256("card:9"), 1);
        bytes[] memory sigs = _quorum(h);
        vm.expectRevert(HoldAttestor.ABOVE_DAY_CAP.selector);
        holds.attest(h, sigs);

        // closing does not give the day back
        _setState(_hold(0, CARD, 0).id, IReceivableRegistry.State.Repaid);
        holds.close(_hold(0, CARD, 0).id);
        assertEq(holds.attestedOn(day), PER_DAY);
        vm.expectRevert(HoldAttestor.ABOVE_DAY_CAP.selector);
        holds.attest(h, sigs);

        // the next UTC day starts empty
        vm.warp((day + 1) * 1 days);
        h = _hold(9, keccak256("card:9"), 1);
        _attest(h);
        assertEq(holds.attestedOn(day + 1), 1);
        assertEq(holds.attestedOn(day), PER_DAY);
    }

    function test_attest_totalCapBoundary() public {
        // 7 holds of 20 = 140 over two days (day cap 100), then 10 more = 150 = OPEN_TOTAL
        for (uint256 i; i < 5; ++i) {
            _attest(_hold(i, keccak256(abi.encode("card", i)), 20_000_000));
        }
        vm.warp((_now() / 1 days + 1) * 1 days);
        _attest(_hold(5, keccak256("card:5"), 20_000_000));
        _attest(_hold(6, keccak256("card:6"), 20_000_000));
        HoldAttestor.Hold memory h = _hold(7, keccak256("card:7"), 10_000_001);
        bytes[] memory sigs = _quorum(h);
        vm.expectRevert(HoldAttestor.ABOVE_TOTAL_CAP.selector);
        holds.attest(h, sigs);
        h.amount = 10_000_000;
        _attest(h);
        assertEq(holds.openTotal(), OPEN_TOTAL);
    }

    function test_attest_quorumBelowThreshold() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        bytes[] memory sigs = _sigs(holds.hashHold(h), _first(_ak(), 1));
        vm.expectRevert(HoldAttestor.QUORUM_NOT_MET.selector);
        holds.attest(h, sigs);
    }

    function test_attest_quorumExactlyThresholdAndAll() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        holds.attest(h, _sigs(holds.hashHold(h), _first(_ak(), 2)));
        HoldAttestor.Hold memory h2 = _hold(2, CARD, 5_000_000);
        holds.attest(h2, _sigs(holds.hashHold(h2), _first(_ak(), 3)));
        assertEq(holds.openTotal(), 10_000_000);
    }

    function test_attest_quorumUnsorted() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        bytes[] memory sigs = _sigsDescending(holds.hashHold(h), _first(_ak(), 2));
        vm.expectRevert(HoldAttestor.QUORUM_NOT_MET.selector);
        holds.attest(h, sigs);
    }

    function test_attest_quorumDuplicateSigner() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        bytes[] memory sigs = new bytes[](2);
        sigs[0] = _sign(attestorKeys[0].pk, holds.hashHold(h));
        sigs[1] = sigs[0];
        vm.expectRevert(HoldAttestor.QUORUM_NOT_MET.selector);
        holds.attest(h, sigs);
    }

    function test_attest_quorumNonSigner() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        Key[] memory k = new Key[](2);
        k[0] = attestorKeys[0];
        k[1] = attestorKeys[3];
        bytes[] memory sigs = _sigs(holds.hashHold(h), k);
        vm.expectRevert(HoldAttestor.QUORUM_NOT_MET.selector);
        holds.attest(h, sigs);
    }

    function test_attest_quorumMalformed() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        bytes[] memory sigs = _quorum(h);
        sigs[0] = new bytes(65);
        vm.expectRevert(HoldAttestor.QUORUM_NOT_MET.selector);
        holds.attest(h, sigs);
    }

    function test_attest_quorumForAnotherContractDomain() public {
        HoldAttestor other = _newHolds();
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        bytes[] memory sigs = _sigs(other.hashHold(h), _first(_ak(), 2));
        vm.expectRevert(HoldAttestor.QUORUM_NOT_MET.selector);
        holds.attest(h, sigs);
        other.attest(h, sigs);
    }

    function test_attest_quorumOverTamperedHold() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        bytes[] memory sigs = _quorum(h);
        h.amount = 6_000_000;
        vm.expectRevert(HoldAttestor.QUORUM_NOT_MET.selector);
        holds.attest(h, sigs);
    }

    function test_attest_followsSignerRotation() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        bytes[] memory sigs = _quorum(h);
        vm.prank(owner);
        attestors.setSigners(_none(), _one(attestorKeys[0].addr), 2);
        vm.expectRevert(HoldAttestor.QUORUM_NOT_MET.selector);
        holds.attest(h, sigs);
    }

    function test_attest_whenPausedReverts() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        bytes[] memory sigs = _quorum(h);
        vm.prank(guardian);
        holds.pause();
        vm.expectRevert(Pausable.EnforcedPause.selector);
        holds.attest(h, sigs);
        vm.prank(owner);
        holds.unpause();
        holds.attest(h, sigs);
    }

    // ------------------------------------------------------------------ close

    function test_close_revertsNotOpen() public {
        bytes32 unknown = keccak256("unknown");
        vm.expectRevert(HoldAttestor.NOT_OPEN.selector);
        holds.close(unknown);

        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        _attest(h);
        _setState(h.id, IReceivableRegistry.State.Repaid);
        holds.close(h.id);
        vm.expectRevert(HoldAttestor.NOT_OPEN.selector);
        holds.close(h.id);
    }

    function test_close_whenRepaid() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        _attest(h);
        _attest(_hold(2, CARD, 3_000_000));
        _setState(h.id, IReceivableRegistry.State.Repaid);

        vm.expectEmit(address(holds));
        emit HoldAttestor.HoldClosed(h.id, 5_000_000);
        vm.prank(stranger);
        holds.close(h.id);

        assertFalse(holds.isOpen(h.id));
        (,,, uint256 amount,, bool open,) = holds.holdOf(h.id);
        assertEq(amount, 5_000_000);
        assertFalse(open);
        assertEq(holds.openByCard(CARD), 3_000_000);
        assertEq(holds.openTotal(), 3_000_000);
        assertEq(holds.attestedOn(_now() / 1 days), 8_000_000);
    }

    function test_close_whenCancelled() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        _attest(h);
        _setState(h.id, IReceivableRegistry.State.Cancelled);
        holds.close(h.id);
        assertFalse(holds.isOpen(h.id));
    }

    function test_close_refusedInOtherStatesBeforeGrace() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        _attest(h);
        IReceivableRegistry.State[5] memory refused = [
            IReceivableRegistry.State.None,
            IReceivableRegistry.State.Confirmed,
            IReceivableRegistry.State.Financed,
            IReceivableRegistry.State.Overdue,
            IReceivableRegistry.State.Defaulted
        ];
        vm.warp(h.holdExpiry + 1 days);
        for (uint256 i; i < refused.length; ++i) {
            _setState(h.id, refused[i]);
            vm.expectRevert(HoldAttestor.NOT_CLOSABLE.selector);
            holds.close(h.id);
        }
    }

    function test_close_afterGraceInAnyState() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        _attest(h);
        _setState(h.id, IReceivableRegistry.State.Financed);
        vm.warp(h.holdExpiry + 1 days);
        vm.expectRevert(HoldAttestor.NOT_CLOSABLE.selector);
        holds.close(h.id);
        vm.warp(h.holdExpiry + 1 days + 1);
        holds.close(h.id);
        assertEq(holds.openTotal(), 0);
    }

    function test_close_worksWhilePaused() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        _attest(h);
        vm.prank(guardian);
        holds.pause();
        _setState(h.id, IReceivableRegistry.State.Repaid);
        holds.close(h.id);
        assertFalse(holds.isOpen(h.id));
    }

    function test_close_idAndHoldCannotBeReused() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        _attest(h);
        _setState(h.id, IReceivableRegistry.State.Cancelled);
        holds.close(h.id);

        bytes[] memory sigs = _quorum(h);
        vm.expectRevert(HoldAttestor.ALREADY_ATTESTED.selector);
        holds.attest(h, sigs);

        HoldAttestor.Hold memory h2 = _hold(2, CARD, 5_000_000);
        h2.holdHash = h.holdHash;
        sigs = _quorum(h2);
        vm.expectRevert(HoldAttestor.HOLD_USED.selector);
        holds.attest(h2, sigs);
    }

    // ------------------------------------------------------------------ caps

    function test_setCaps_onlyOwnerWithinLimitAndEmit() public {
        bytes memory unauthorized = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian);
        vm.startPrank(guardian);
        vm.expectRevert(unauthorized);
        holds.setMaxPerJob(1);
        vm.expectRevert(unauthorized);
        holds.setMaxPerCard(1);
        vm.expectRevert(unauthorized);
        holds.setMaxPerDay(1);
        vm.expectRevert(unauthorized);
        holds.setMaxOpenTotal(1);
        vm.stopPrank();

        bytes memory over = abi.encodeWithSelector(HoldAttestor.ABOVE_CAP_LIMIT.selector, CAP_LIMIT + 1, CAP_LIMIT);
        vm.startPrank(owner);
        vm.expectRevert(over);
        holds.setMaxPerJob(CAP_LIMIT + 1);
        vm.expectRevert(over);
        holds.setMaxPerCard(CAP_LIMIT + 1);
        vm.expectRevert(over);
        holds.setMaxPerDay(CAP_LIMIT + 1);
        vm.expectRevert(over);
        holds.setMaxOpenTotal(CAP_LIMIT + 1);

        vm.expectEmit(address(holds));
        emit HoldAttestor.MaxPerJobSet(PER_JOB, 1);
        holds.setMaxPerJob(1);
        vm.expectEmit(address(holds));
        emit HoldAttestor.MaxPerCardSet(PER_CARD, 2);
        holds.setMaxPerCard(2);
        vm.expectEmit(address(holds));
        emit HoldAttestor.MaxPerDaySet(PER_DAY, 3);
        holds.setMaxPerDay(3);
        vm.expectEmit(address(holds));
        emit HoldAttestor.MaxOpenTotalSet(OPEN_TOTAL, CAP_LIMIT);
        holds.setMaxOpenTotal(CAP_LIMIT);
        vm.stopPrank();

        assertEq(holds.maxPerJob(), 1);
        assertEq(holds.maxPerCard(), 2);
        assertEq(holds.maxPerDay(), 3);
        assertEq(holds.maxOpenTotal(), CAP_LIMIT);
    }

    function test_setCaps_zeroStopsAttestations() public {
        vm.prank(owner);
        holds.setMaxPerJob(0);
        HoldAttestor.Hold memory h = _hold(1, CARD, 1);
        bytes[] memory sigs = _quorum(h);
        vm.expectRevert(HoldAttestor.ABOVE_JOB_CAP.selector);
        holds.attest(h, sigs);
    }

    function test_setCaps_loweringBelowOpenBlocksNewHoldsOnly() public {
        HoldAttestor.Hold memory a = _hold(1, CARD, 20_000_000);
        _attest(a);
        vm.prank(owner);
        holds.setMaxPerCard(10_000_000);
        HoldAttestor.Hold memory h = _hold(2, CARD, 1);
        bytes[] memory sigs = _quorum(h);
        vm.expectRevert(HoldAttestor.ABOVE_CARD_CAP.selector);
        holds.attest(h, sigs);
        // the open hold still closes normally
        _setState(a.id, IReceivableRegistry.State.Repaid);
        holds.close(a.id);
        holds.attest(h, sigs);
    }

    // ------------------------------------------------------------------ fuzz

    /// @dev A single hold on a fresh contract succeeds exactly when it fits every cap, and then every counter
    ///      equals its amount.
    function testFuzz_attest_singleHoldAgainstCaps(
        uint256 amount,
        uint256 job,
        uint256 card,
        uint256 day,
        uint256 total
    ) public {
        amount = bound(amount, 1, CAP_LIMIT);
        job = bound(job, 0, CAP_LIMIT);
        card = bound(card, 0, CAP_LIMIT);
        day = bound(day, 0, CAP_LIMIT);
        total = bound(total, 0, CAP_LIMIT);
        vm.startPrank(owner);
        holds.setMaxPerJob(job);
        holds.setMaxPerCard(card);
        holds.setMaxPerDay(day);
        holds.setMaxOpenTotal(total);
        vm.stopPrank();

        HoldAttestor.Hold memory h = _hold(1, CARD, amount);
        bytes[] memory sigs = _quorum(h);
        bytes4 expected;
        if (amount > job) expected = HoldAttestor.ABOVE_JOB_CAP.selector;
        else if (amount > card) expected = HoldAttestor.ABOVE_CARD_CAP.selector;
        else if (amount > day) expected = HoldAttestor.ABOVE_DAY_CAP.selector;
        else if (amount > total) expected = HoldAttestor.ABOVE_TOTAL_CAP.selector;

        if (expected != bytes4(0)) {
            vm.expectRevert(expected);
            holds.attest(h, sigs);
            assertEq(holds.openTotal(), 0);
        } else {
            holds.attest(h, sigs);
            assertEq(holds.openByCard(CARD), amount);
            assertEq(holds.openTotal(), amount);
            assertEq(holds.attestedOn(_now() / 1 days), amount);
        }
    }

    /// @dev Two holds on one card: the second succeeds exactly when the card's open sum stays within the cap, and
    ///      closing the first gives exactly its amount back.
    function testFuzz_attest_cardCapAccounting(uint256 a, uint256 b) public {
        a = bound(a, 1, PER_JOB);
        b = bound(b, 1, PER_JOB);
        vm.prank(owner);
        holds.setMaxPerCard(30_000_000);
        HoldAttestor.Hold memory first = _hold(1, CARD, a);
        _attest(first);
        HoldAttestor.Hold memory second = _hold(2, CARD, b);
        bytes[] memory sigs = _quorum(second);
        if (a + b > 30_000_000) {
            vm.expectRevert(HoldAttestor.ABOVE_CARD_CAP.selector);
            holds.attest(second, sigs);
            assertEq(holds.openByCard(CARD), a);
        } else {
            holds.attest(second, sigs);
            assertEq(holds.openByCard(CARD), a + b);
        }
        _setState(first.id, IReceivableRegistry.State.Repaid);
        uint256 before = holds.openByCard(CARD);
        holds.close(first.id);
        assertEq(holds.openByCard(CARD), before - a);
        assertEq(holds.openTotal(), before - a);
    }

    // ------------------------------------------------------------------ voidHold (spec 6.1)

    function _voidSigs(bytes32 rid, bytes32 holdHash, uint64 issuedAt) internal view returns (bytes[] memory) {
        return _sigs(holds.hashVoid(rid, holdHash, issuedAt), _first(_ak(), 2));
    }

    function test_voidHold_typehashAndDigest() public view {
        assertEq(holds.VOID_TYPEHASH(), keccak256("VoidHold(bytes32 id,bytes32 holdHash,uint64 issuedAt)"));
        bytes32 rid = keccak256("r");
        bytes32 hh = keccak256("pi");
        uint64 at = 123;
        bytes32 structHash = keccak256(abi.encode(holds.VOID_TYPEHASH(), rid, hh, at));
        (, string memory name, string memory version, uint256 chainId, address verifying,,) = holds.eip712Domain();
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256(bytes(name)),
                keccak256(bytes(version)),
                chainId,
                verifying
            )
        );
        assertEq(holds.hashVoid(rid, hh, at), keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
    }

    function test_voidHold_openHold_closesAndMarksVoid() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        _attest(h);
        _attest(_hold(2, CARD, 3_000_000));
        uint64 at = uint64(_now());
        bytes[] memory sigs = _voidSigs(h.id, h.holdHash, at);

        vm.expectEmit(address(holds));
        emit HoldAttestor.HoldVoided(h.id);
        vm.expectEmit(address(holds));
        emit HoldAttestor.HoldClosed(h.id, 5_000_000);
        vm.prank(stranger);
        holds.voidHold(h.id, at, sigs);

        assertTrue(holds.isVoid(h.id));
        assertFalse(holds.isOpen(h.id));
        (,,, uint256 amount,, bool open, bool void_) = holds.holdOf(h.id);
        assertEq(amount, 5_000_000);
        assertFalse(open);
        assertTrue(void_);
        assertEq(holds.openByCard(CARD), 3_000_000, "closed exactly as close does");
        assertEq(holds.openTotal(), 3_000_000);
        assertEq(holds.attestedOn(_now() / 1 days), 8_000_000, "the day counter is never reduced");
    }

    function test_voidHold_closedHold_marksVoidOnly() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        _attest(h);
        _attest(_hold(2, CARD, 3_000_000));
        _setState(h.id, IReceivableRegistry.State.Cancelled);
        holds.close(h.id);
        uint64 at = uint64(_now());

        vm.recordLogs();
        holds.voidHold(h.id, at, _voidSigs(h.id, h.holdHash, at));
        assertEq(vm.getRecordedLogs().length, 1, "only HoldVoided: nothing to close");
        assertTrue(holds.isVoid(h.id));
        assertEq(holds.openTotal(), 3_000_000, "not subtracted twice");
        assertEq(holds.openByCard(CARD), 3_000_000);
    }

    function test_voidHold_staysVoidAfterGraceAndCloseRefusesIt() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        _attest(h);
        uint64 at = uint64(_now());
        holds.voidHold(h.id, at, _voidSigs(h.id, h.holdHash, at));
        vm.warp(h.holdExpiry + 2 days);
        vm.expectRevert(HoldAttestor.NOT_OPEN.selector);
        holds.close(h.id);
        assertTrue(holds.isVoid(h.id));
    }

    function test_voidHold_revertsNotAttested() public {
        bytes32 rid = keccak256("never attested");
        uint64 at = uint64(_now());
        bytes[] memory sigs = _voidSigs(rid, bytes32(0), at);
        vm.expectRevert(HoldAttestor.NOT_ATTESTED.selector);
        holds.voidHold(rid, at, sigs);
    }

    function test_voidHold_revertsAlreadyVoid() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        _attest(h);
        uint64 at = uint64(_now());
        bytes[] memory sigs = _voidSigs(h.id, h.holdHash, at);
        holds.voidHold(h.id, at, sigs);
        vm.expectRevert(HoldAttestor.ALREADY_VOID.selector);
        holds.voidHold(h.id, at, sigs);
    }

    function test_voidHold_staleBoundaries() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        _attest(h);
        uint64 nowTs = uint64(_now());

        bytes[] memory sigs = _voidSigs(h.id, h.holdHash, nowTs + 1);
        vm.expectRevert(HoldAttestor.STALE_NOTICE.selector);
        holds.voidHold(h.id, nowTs + 1, sigs);

        uint64 old = nowTs - 1 days - 1;
        sigs = _voidSigs(h.id, h.holdHash, old);
        vm.expectRevert(HoldAttestor.STALE_NOTICE.selector);
        holds.voidHold(h.id, old, sigs);

        // exactly one day old is accepted
        uint64 edge = nowTs - 1 days;
        holds.voidHold(h.id, edge, _voidSigs(h.id, h.holdHash, edge));
        assertTrue(holds.isVoid(h.id));
    }

    function test_voidHold_quorumRules() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        _attest(h);
        uint64 at = uint64(_now());
        bytes32 digest = holds.hashVoid(h.id, h.holdHash, at);

        // below threshold
        bytes[] memory sigs = _sigs(digest, _first(_ak(), 1));
        vm.expectRevert(HoldAttestor.QUORUM_NOT_MET.selector);
        holds.voidHold(h.id, at, sigs);
        // unsorted
        sigs = _sigsDescending(digest, _first(_ak(), 2));
        vm.expectRevert(HoldAttestor.QUORUM_NOT_MET.selector);
        holds.voidHold(h.id, at, sigs);
        // a non-attestor (key 3 is not in the set)
        Key[] memory mixed = new Key[](2);
        mixed[0] = attestorKeys[0];
        mixed[1] = attestorKeys[3];
        sigs = _sigs(digest, mixed);
        vm.expectRevert(HoldAttestor.QUORUM_NOT_MET.selector);
        holds.voidHold(h.id, at, sigs);
        // signed over another holdHash: the stored one is what counts
        sigs = _voidSigs(h.id, keccak256("pi_other"), at);
        vm.expectRevert(HoldAttestor.QUORUM_NOT_MET.selector);
        holds.voidHold(h.id, at, sigs);
        // a hold attestation signature is not a void notice
        sigs = _quorum(h);
        vm.expectRevert(HoldAttestor.QUORUM_NOT_MET.selector);
        holds.voidHold(h.id, at, sigs);
        // under another HoldAttestor's domain
        HoldAttestor other = _newHolds();
        sigs = _sigs(other.hashVoid(h.id, h.holdHash, at), _first(_ak(), 2));
        vm.expectRevert(HoldAttestor.QUORUM_NOT_MET.selector);
        holds.voidHold(h.id, at, sigs);

        holds.voidHold(h.id, at, _voidSigs(h.id, h.holdHash, at));
        assertTrue(holds.isVoid(h.id));
    }

    function test_voidHold_worksWhilePaused() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        _attest(h);
        vm.prank(guardian);
        holds.pause();
        uint64 at = uint64(_now());
        holds.voidHold(h.id, at, _voidSigs(h.id, h.holdHash, at));
        assertTrue(holds.isVoid(h.id));
        assertEq(holds.openTotal(), 0);
    }

    function test_isVoid_falseByDefault() public {
        HoldAttestor.Hold memory h = _hold(1, CARD, 5_000_000);
        assertFalse(holds.isVoid(h.id));
        _attest(h);
        assertFalse(holds.isVoid(h.id));
    }
}
