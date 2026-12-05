// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { StakeVault } from "../../src/core/StakeVault.sol";
import { RepaymentRouter } from "../../src/core/RepaymentRouter.sol";

/// @dev A real v1 `StakeVault` (its `fundReserve` takes the settlement's reserve share) that also answers
///      `wasCovered` like `StakeVaultV2`, with covers set by the test. For SettlementVault suites that do not need a
///      full V2 card stack.
contract MockCoverableStakeVault is StakeVault {
    mapping(bytes32 => bool) public wasCovered;

    constructor(RepaymentRouter router_, address owner_)
        StakeVault(router_, 7 days, 100_000, 5_000_000, 10_000_000, 100_000_000, owner_)
    { }

    function setCovered(bytes32 id, bool covered) external {
        wasCovered[id] = covered;
    }
}
