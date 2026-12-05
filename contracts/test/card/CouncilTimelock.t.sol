// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { IAccessControl } from "@openzeppelin/contracts/access/IAccessControl.sol";
import { TimelockController } from "@openzeppelin/contracts/governance/TimelockController.sol";
import { CouncilBase } from "./Council.t.sol";
import { SignerSet } from "../../src/card/SignerSet.sol";

/// @dev The deployment shape of the card stack: the council is the timelock's only proposer, executor and
///      canceller, the timelock has no admin, and it owns the SignerSet.
contract CouncilTimelockTest is CouncilBase {
    uint256 internal constant DELAY = 2 days;
    bytes32 internal constant SALT = keccak256("rotate-attestors");

    TimelockController internal timelock;
    SignerSet internal attestors;
    Key[] internal attestorKeys;

    function setUp() public override {
        super.setUp();
        address[] memory roles = _one(address(council));
        timelock = new TimelockController(DELAY, roles, roles, address(0));
        Key[] memory k = _keys("attestor", 4);
        for (uint256 i; i < k.length; ++i) {
            attestorKeys.push(k[i]);
        }
        attestors = new SignerSet(_addrs(_first(k, 3)), 2, address(timelock));
    }

    function _rotation() internal view returns (bytes memory) {
        return abi.encodeCall(SignerSet.setSigners, (_one(attestorKeys[3].addr), _one(attestorKeys[0].addr), 3));
    }

    function _schedule() internal {
        bytes memory call =
            abi.encodeCall(TimelockController.schedule, (address(attestors), 0, _rotation(), bytes32(0), SALT, DELAY));
        _exec(address(timelock), 0, call, _first(_m(), 2));
    }

    function _execute() internal {
        bytes memory call =
            abi.encodeCall(TimelockController.execute, (address(attestors), 0, _rotation(), bytes32(0), SALT));
        _exec(address(timelock), 0, call, _first(_m(), 2));
    }

    function test_councilSchedulesAndExecutesSetSigners() public {
        assertTrue(timelock.hasRole(timelock.PROPOSER_ROLE(), address(council)));
        assertTrue(timelock.hasRole(timelock.EXECUTOR_ROLE(), address(council)));
        assertTrue(timelock.hasRole(timelock.CANCELLER_ROLE(), address(council)));
        assertFalse(timelock.hasRole(timelock.DEFAULT_ADMIN_ROLE(), address(this)));

        _schedule();
        bytes32 opId = timelock.hashOperation(address(attestors), 0, _rotation(), bytes32(0), SALT);
        assertTrue(timelock.isOperationPending(opId));

        vm.warp(vm.getBlockTimestamp() + DELAY);
        _execute();

        assertTrue(timelock.isOperationDone(opId));
        assertEq(attestors.threshold(), 3);
        assertTrue(attestors.isSigner(attestorKeys[3].addr));
        assertFalse(attestors.isSigner(attestorKeys[0].addr));
    }

    function test_executeBeforeDelayFails() public {
        _schedule();
        vm.warp(vm.getBlockTimestamp() + DELAY - 1);
        bytes memory call =
            abi.encodeCall(TimelockController.execute, (address(attestors), 0, _rotation(), bytes32(0), SALT));
        uint256 n = council.nonce();
        uint64 dl = _deadline();
        bytes[] memory sigs = _sigs(council.hashCall(address(timelock), 0, call, n, dl), _first(_m(), 2));
        bytes32 opId = timelock.hashOperation(address(attestors), 0, _rotation(), bytes32(0), SALT);
        vm.expectRevert(
            abi.encodeWithSelector(
                TimelockController.TimelockUnexpectedOperationState.selector,
                opId,
                bytes32(1 << uint8(TimelockController.OperationState.Ready))
            )
        );
        council.execute(address(timelock), 0, call, n, dl, sigs);
    }

    function test_directSetSignersFails() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        vm.prank(stranger);
        attestors.setSigners(_one(attestorKeys[3].addr), _none(), 2);

        // a council member acting alone is not the owner either
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, members[0].addr));
        vm.prank(members[0].addr);
        attestors.setSigners(_one(attestorKeys[3].addr), _none(), 2);

        // nor is the council itself: only the timelock is
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(council)));
        vm.prank(address(council));
        attestors.setSigners(_one(attestorKeys[3].addr), _none(), 2);
    }

    function test_directTimelockCallsFail() public {
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, timelock.PROPOSER_ROLE()
            )
        );
        vm.prank(stranger);
        timelock.schedule(address(attestors), 0, _rotation(), bytes32(0), SALT, DELAY);

        _schedule();
        vm.warp(vm.getBlockTimestamp() + DELAY);
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector, members[0].addr, timelock.EXECUTOR_ROLE()
            )
        );
        vm.prank(members[0].addr);
        timelock.execute(address(attestors), 0, _rotation(), bytes32(0), SALT);
        assertEq(attestors.threshold(), 2);
    }

    function test_councilCancelsScheduledOperation() public {
        _schedule();
        bytes32 opId = timelock.hashOperation(address(attestors), 0, _rotation(), bytes32(0), SALT);
        _exec(address(timelock), 0, abi.encodeCall(TimelockController.cancel, (opId)), _first(_m(), 2));
        assertFalse(timelock.isOperation(opId));
    }
}
