// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { EIP712 } from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import { SignerQuorum } from "./SignerSet.sol";

/// @title Council
/// @notice An M-of-N executor: the only proposer, executor and canceller of the card stack's OZ
///         `TimelockController`, which owns every other card contract. Members sign an EIP-712 `Call` off chain
///         (domain `CardCouncil` / `1`); anyone may submit it with the quorum's signatures.
/// @dev Calls are ordered by a single nonce, so each signed call runs at most once and in order. The nonce is
///      spent before the external call, so a target that calls back cannot replay the same signed call. The
///      council changes its own members only through `execute` (a call to itself).
contract Council is SignerQuorum, EIP712 {
    bytes32 public constant CALL_TYPEHASH =
        keccak256("Call(address target,uint256 value,bytes32 dataHash,uint256 nonce,uint64 deadline)");

    /// @notice The nonce the next executed call must carry.
    uint256 public nonce;

    event Executed(uint256 indexed nonce, address indexed target, uint256 value, bytes32 dataHash);

    error BAD_NONCE(uint256 expected, uint256 given);
    error EXPIRED(uint64 deadline);
    error NOT_COUNCIL();

    /// @param members_ The initial members (non-zero, distinct, at most `MAX_SIGNERS`).
    /// @param threshold_ Signatures needed to execute, 1 to `members_.length`.
    constructor(address[] memory members_, uint8 threshold_) EIP712("CardCouncil", "1") {
        _setSigners(members_, new address[](0), threshold_);
    }

    /// @notice Accepts native value, which `execute` may forward.
    receive() external payable { }

    /// @notice Calls `target` with `value` and `data` when a member quorum signed this exact call at the current
    ///         `nonce` and `block.timestamp <= deadline`. Anyone may submit. Bubbles the target's revert. A zero
    ///         target is refused (a call to it could only burn value).
    /// @return The target's return data.
    function execute(
        address target,
        uint256 value,
        bytes calldata data,
        uint256 nonce_,
        uint64 deadline,
        bytes[] calldata sigs
    ) external payable returns (bytes memory) {
        if (target == address(0)) revert ZERO_ADDRESS();
        if (nonce_ != nonce) revert BAD_NONCE(nonce, nonce_);
        // Deadlines are set in hours; validator drift does not matter.
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp > deadline) revert EXPIRED(deadline);
        bytes32 dataHash = keccak256(data);
        _requireQuorum(_hashTypedDataV4(_structHash(target, value, dataHash, nonce_, deadline)), sigs);

        nonce = nonce_ + 1;
        emit Executed(nonce_, target, value, dataHash);

        // The destination and value are exactly what the member quorum signed.
        // forge-lint: disable-next-line(arbitrary-send-eth)
        (bool ok, bytes memory ret) = target.call{ value: value }(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 0x20), mload(ret))
            }
        }
        return ret;
    }

    /// @notice Removes `remove`, then adds `add`, then sets `threshold_`; only the council itself, i.e. through
    ///         `execute`.
    function setMembers(address[] calldata add, address[] calldata remove, uint8 threshold_) external {
        if (msg.sender != address(this)) revert NOT_COUNCIL();
        _setSigners(add, remove, threshold_);
    }

    /// @notice The members, in no particular order.
    function members() external view returns (address[] memory) {
        return _signerList();
    }

    /// @notice Whether `account` is a member.
    function isMember(address account) external view returns (bool) {
        return _isSigner(account);
    }

    /// @notice Signatures needed to execute.
    function threshold() external view returns (uint8) {
        return _thresholdValue();
    }

    /// @notice The EIP-712 digest members sign for `execute(target, value, data, nonce_, deadline, ...)`.
    function hashCall(address target, uint256 value, bytes calldata data, uint256 nonce_, uint64 deadline)
        external
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(_structHash(target, value, keccak256(data), nonce_, deadline));
    }

    function _structHash(address target, uint256 value, bytes32 dataHash, uint256 nonce_, uint64 deadline)
        private
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(CALL_TYPEHASH, target, value, dataHash, nonce_, deadline));
    }
}
