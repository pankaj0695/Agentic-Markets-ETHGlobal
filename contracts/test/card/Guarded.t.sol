// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { Test } from "forge-std/Test.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Pausable } from "@openzeppelin/contracts/utils/Pausable.sol";
import { Guarded } from "../../src/card/Guarded.sol";

contract GuardedHarness is Guarded {
    uint256 public calls;

    constructor(address owner_, address guardian_) Guarded(owner_, guardian_) { }

    function business() external whenNotPaused {
        ++calls;
    }
}

contract GuardedTest is Test {
    address internal owner = makeAddr("owner");
    address internal guardian = makeAddr("guardian");
    address internal stranger = makeAddr("stranger");

    GuardedHarness internal g;

    function setUp() public {
        g = new GuardedHarness(owner, guardian);
    }

    function test_constructor_setsOwnerAndGuardian() public {
        vm.expectEmit();
        emit Guarded.GuardianSet(address(0), guardian);
        GuardedHarness h = new GuardedHarness(owner, guardian);
        assertEq(h.owner(), owner);
        assertEq(h.guardian(), guardian);
        assertFalse(h.paused());
    }

    function test_constructor_allowsNoGuardian() public {
        GuardedHarness h = new GuardedHarness(owner, address(0));
        assertEq(h.guardian(), address(0));
    }

    function test_constructor_revertsOnZeroOwner() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new GuardedHarness(address(0), guardian);
    }

    function test_setGuardian_onlyOwnerAndEmits() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian));
        vm.prank(guardian);
        g.setGuardian(stranger);

        vm.expectEmit(address(g));
        emit Guarded.GuardianSet(guardian, stranger);
        vm.prank(owner);
        g.setGuardian(stranger);
        assertEq(g.guardian(), stranger);

        vm.prank(owner);
        g.setGuardian(address(0));
        assertEq(g.guardian(), address(0));
    }

    function test_pause_byGuardianStopsBusiness() public {
        vm.expectEmit(address(g));
        emit Pausable.Paused(guardian);
        vm.prank(guardian);
        g.pause();
        assertTrue(g.paused());

        vm.expectRevert(Pausable.EnforcedPause.selector);
        g.business();
    }

    function test_pause_byOwner() public {
        vm.prank(owner);
        g.pause();
        assertTrue(g.paused());
    }

    function test_pause_refusedForStranger() public {
        vm.expectRevert(Guarded.NOT_GUARDIAN.selector);
        vm.prank(stranger);
        g.pause();
    }

    function test_pause_refusedForFormerGuardian() public {
        vm.prank(owner);
        g.setGuardian(address(0));
        vm.expectRevert(Guarded.NOT_GUARDIAN.selector);
        vm.prank(guardian);
        g.pause();
    }

    function test_pause_whenPausedReverts() public {
        vm.prank(guardian);
        g.pause();
        vm.expectRevert(Pausable.EnforcedPause.selector);
        vm.prank(owner);
        g.pause();
    }

    function test_unpause_ownerOnly() public {
        vm.prank(guardian);
        g.pause();

        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian));
        vm.prank(guardian);
        g.unpause();

        vm.expectEmit(address(g));
        emit Pausable.Unpaused(owner);
        vm.prank(owner);
        g.unpause();
        assertFalse(g.paused());
        g.business();
        assertEq(g.calls(), 1);
    }

    function test_renounceOwnership_disabled() public {
        vm.expectRevert(Guarded.RENOUNCE_DISABLED.selector);
        vm.prank(owner);
        g.renounceOwnership();

        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        vm.prank(stranger);
        g.renounceOwnership();
    }

    function test_ownershipTransferIsTwoStep() public {
        vm.prank(owner);
        g.transferOwnership(stranger);
        assertEq(g.owner(), owner);
        vm.prank(stranger);
        g.acceptOwnership();
        assertEq(g.owner(), stranger);
    }
}
