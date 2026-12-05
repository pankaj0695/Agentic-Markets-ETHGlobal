// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Pausable } from "@openzeppelin/contracts/utils/Pausable.sol";

/// @title Guarded
/// @notice `Ownable2Step` + `Pausable` with a guardian: the guardian (or the owner) can pause new business, only the
///         owner (the governance timelock) can unpause. The guardian has no function that moves funds, so a fast
///         hot key can stop the stack without being able to drain it.
abstract contract Guarded is Ownable2Step, Pausable {
    /// @notice May pause; zero when there is none.
    address public guardian;

    event GuardianSet(address indexed previous, address indexed guardian);

    error NOT_GUARDIAN();
    error RENOUNCE_DISABLED();

    /// @param owner_ The owner (the governance timelock).
    /// @param guardian_ The initial guardian; zero for none.
    // Zero is a valid guardian (none).
    // forge-lint: disable-next-line(missing-zero-check)
    constructor(address owner_, address guardian_) Ownable(owner_) {
        guardian = guardian_;
        emit GuardianSet(address(0), guardian_);
    }

    /// @notice Appoints the guardian; zero removes it.
    // forge-lint: disable-next-line(missing-zero-check)
    function setGuardian(address guardian_) external onlyOwner {
        emit GuardianSet(guardian, guardian_);
        guardian = guardian_;
    }

    /// @notice Stops new business; the guardian or the owner.
    function pause() external {
        if (msg.sender != guardian && msg.sender != owner()) revert NOT_GUARDIAN();
        _pause();
    }

    /// @notice Resumes business; the owner only, so a compromised guardian cannot undo the owner's pause.
    function unpause() external onlyOwner {
        _unpause();
    }

    /// @notice Disabled: without an owner the contract could never be unpaused or reconfigured.
    function renounceOwnership() public view override onlyOwner {
        revert RENOUNCE_DISABLED();
    }
}
