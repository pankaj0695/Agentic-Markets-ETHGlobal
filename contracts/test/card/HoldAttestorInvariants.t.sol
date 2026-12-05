// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { HoldAttestorBase } from "./HoldAttestor.t.sol";
import { HoldAttestorHandler } from "./HoldAttestorHandler.sol";

/// @title HoldAttestor invariants
/// @notice `HoldAttestorBase` (2-of-3 attestors, a settable registry) driven by `HoldAttestorHandler`: attests on
///         three cards, closes, voids, registry state changes, owner cap changes (0 to 200 USDC) and warps.
///
///  1. invariant_openTotalIsSumOfOpenHolds
///       openTotal() == sum of amounts of the holds that are open
///  2. invariant_openByCardIsSumOfOpenHoldsPerCard
///       openByCard(card) == sum of amounts of the open holds on that card, for each of the three cards
///  3. invariant_capsHeldAtAttestTime
///       no successful attest left the job amount, the card's open sum, the day's sum or the open total above its
///       cap at that moment (caps lowered later may sit below the current sums; that is allowed)
///  4. invariant_dayCounterMatchesAttestations
///       attestedOn(day) == the sum the handler attested that day (closing never reduces it)
///  5. invariant_voidHoldsAreClosed
///       a void hold is never open (voiding closes it, and nothing reopens a hold)
contract HoldAttestorInvariantsTest is HoldAttestorBase {
    HoldAttestorHandler internal handler;

    function setUp() public override {
        super.setUp();
        handler = new HoldAttestorHandler(holds, registry, owner, _first(_ak(), 2));
        bytes4[] memory selectors = new bytes4[](6);
        selectors[0] = HoldAttestorHandler.attest.selector;
        selectors[1] = HoldAttestorHandler.close.selector;
        selectors[2] = HoldAttestorHandler.setState.selector;
        selectors[3] = HoldAttestorHandler.setCap.selector;
        selectors[4] = HoldAttestorHandler.warp.selector;
        selectors[5] = HoldAttestorHandler.voidHold.selector;
        targetSelector(FuzzSelector({ addr: address(handler), selectors: selectors }));
        targetContract(address(handler));
    }

    function invariant_openTotalIsSumOfOpenHolds() public view {
        uint256 sum;
        uint256 n = handler.idCount();
        for (uint256 i; i < n; ++i) {
            (,,, uint256 amount,, bool open,) = holds.holdOf(handler.ids(i));
            if (open) sum += amount;
        }
        assertEq(holds.openTotal(), sum);
    }

    function invariant_openByCardIsSumOfOpenHoldsPerCard() public view {
        uint256 n = handler.idCount();
        for (uint256 c; c < 3; ++c) {
            bytes32 card = handler.cards(c);
            uint256 sum;
            for (uint256 i; i < n; ++i) {
                (, bytes32 cardHash,, uint256 amount,, bool open,) = holds.holdOf(handler.ids(i));
                if (open && cardHash == card) sum += amount;
            }
            assertEq(holds.openByCard(card), sum);
        }
    }

    function invariant_capsHeldAtAttestTime() public view {
        assertFalse(handler.capBreached());
    }

    function invariant_dayCounterMatchesAttestations() public view {
        uint256 n = handler.dayCount();
        for (uint256 i; i < n; ++i) {
            uint256 day = handler.days_(i);
            assertEq(holds.attestedOn(day), handler.ghostAttestedOn(day));
        }
    }

    function invariant_voidHoldsAreClosed() public view {
        uint256 n = handler.idCount();
        for (uint256 i; i < n; ++i) {
            bytes32 rid = handler.ids(i);
            if (holds.isVoid(rid)) assertFalse(holds.isOpen(rid), "a void hold is open");
        }
    }
}
