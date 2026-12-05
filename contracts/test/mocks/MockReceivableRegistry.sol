// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { IReceivableRegistry } from "../../src/core/interfaces/IReceivableRegistry.sol";

/// @dev Settable stand-in for the read side of `ReceivableRegistry` (`state`, `get`). Cast its address to
///      `IReceivableRegistry`; the write functions of the real registry are not implemented.
contract MockReceivableRegistry {
    mapping(bytes32 => IReceivableRegistry.Receivable) internal _r;

    function set(bytes32 id, IReceivableRegistry.Receivable calldata r) external {
        _r[id] = r;
    }

    function setState(bytes32 id, IReceivableRegistry.State s) external {
        _r[id].state = s;
    }

    function state(bytes32 id) external view returns (IReceivableRegistry.State) {
        return _r[id].state;
    }

    function get(bytes32 id) external view returns (IReceivableRegistry.Receivable memory) {
        return _r[id];
    }
}
