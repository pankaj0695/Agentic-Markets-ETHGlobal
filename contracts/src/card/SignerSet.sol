// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { ECDSA } from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// @title SignerQuorum
/// @notice A set of at most `MAX_SIGNERS` addresses with a threshold, and the M-of-N check over a digest. Shared by
///         `SignerSet` (owner-managed) and `Council` (self-managed).
/// @dev A quorum is a list of signatures that ALL recover to signers, in strictly ascending signer order (which is
///      the duplicate check), with at least `threshold` of them. One bad signature fails the whole list: a relayer
///      cannot pad a quorum with junk, and an off-chain tool that sends a wrong signature learns about it.
abstract contract SignerQuorum {
    uint256 public constant MAX_SIGNERS = 16;

    address[] private _signers;
    /// @dev 1-based position of each signer in `_signers`; zero for a non-signer.
    mapping(address => uint256) private _slot;
    uint8 private _threshold;

    event SignersChanged(address[] add, address[] remove, uint8 threshold);

    error ZERO_ADDRESS();
    error ALREADY_SIGNER(address signer);
    error NOT_SIGNER(address signer);
    error TOO_MANY_SIGNERS(uint256 count);
    error BAD_THRESHOLD(uint8 threshold, uint256 count);
    error QUORUM_NOT_MET();

    /// @dev Removes `remove`, then adds `add`, then checks the size and sets `threshold_` (1 to the new count).
    function _setSigners(address[] memory add, address[] memory remove, uint8 threshold_) internal {
        for (uint256 i; i < remove.length; ++i) {
            _remove(remove[i]);
        }
        for (uint256 i; i < add.length; ++i) {
            _add(add[i]);
        }
        uint256 count = _signers.length;
        if (count > MAX_SIGNERS) revert TOO_MANY_SIGNERS(count);
        if (threshold_ == 0 || threshold_ > count) revert BAD_THRESHOLD(threshold_, count);
        _threshold = threshold_;
        emit SignersChanged(add, remove, threshold_);
    }

    function _add(address signer) private {
        // A bad entry must fail the whole change, so the revert inside the caller's loop is intended.
        // forge-lint: disable-next-line(require-revert-in-loop)
        if (signer == address(0)) revert ZERO_ADDRESS();
        // forge-lint: disable-next-line(require-revert-in-loop)
        if (_slot[signer] != 0) revert ALREADY_SIGNER(signer);
        _signers.push(signer);
        _slot[signer] = _signers.length;
    }

    function _remove(address signer) private {
        uint256 slot = _slot[signer];
        // forge-lint: disable-next-line(require-revert-in-loop)
        if (slot == 0) revert NOT_SIGNER(signer);
        uint256 last = _signers.length;
        if (slot != last) {
            address moved = _signers[last - 1];
            _signers[slot - 1] = moved;
            _slot[moved] = slot;
        }
        _signers.pop();
        delete _slot[signer];
    }

    function _isSigner(address account) internal view returns (bool) {
        return _slot[account] != 0;
    }

    function _signerList() internal view returns (address[] memory) {
        return _signers;
    }

    function _signerCount() internal view returns (uint256) {
        return _signers.length;
    }

    function _thresholdValue() internal view returns (uint8) {
        return _threshold;
    }

    /// @dev True when `sigs` holds at least `threshold` signatures, every one of which recovers to a signer, in
    ///      strictly ascending signer order.
    function _isQuorum(bytes32 digest, bytes[] calldata sigs) internal view returns (bool) {
        uint256 n = sigs.length;
        // More signatures than signers can never be distinct and ascending; bail out before any ecrecover.
        if (n < _threshold || n > _signers.length) return false;
        address previous = address(0);
        for (uint256 i; i < n; ++i) {
            (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecoverCalldata(digest, sigs[i]);
            if (err != ECDSA.RecoverError.NoError) return false;
            if (signer <= previous || _slot[signer] == 0) return false;
            previous = signer;
        }
        return true;
    }

    function _requireQuorum(bytes32 digest, bytes[] calldata sigs) internal view {
        if (!_isQuorum(digest, sigs)) revert QUORUM_NOT_MET();
    }
}

/// @title SignerSet
/// @notice An owner-managed set of signers with a threshold (attestors, evaluators, arbiters). Consuming contracts
///         build an EIP-712 digest under their own domain and ask `isQuorum` / `requireQuorum`, so a signature
///         made for one contract is useless at another.
contract SignerSet is SignerQuorum, Ownable2Step {
    error RENOUNCE_DISABLED();

    /// @param signers_ The initial signers (non-zero, distinct, at most `MAX_SIGNERS`).
    /// @param threshold_ Signatures needed for a quorum, 1 to `signers_.length`.
    /// @param owner_ The only account that may change the set (the governance timelock).
    constructor(address[] memory signers_, uint8 threshold_, address owner_) Ownable(owner_) {
        _setSigners(signers_, new address[](0), threshold_);
    }

    /// @notice Removes `remove`, then adds `add`, then sets `threshold_` (1 to the new signer count).
    function setSigners(address[] calldata add, address[] calldata remove, uint8 threshold_) external onlyOwner {
        _setSigners(add, remove, threshold_);
    }

    /// @notice Disabled: a set without an owner could never replace a lost or compromised signer.
    function renounceOwnership() public view override onlyOwner {
        revert RENOUNCE_DISABLED();
    }

    /// @notice Whether `account` is a signer.
    function isSigner(address account) external view returns (bool) {
        return _isSigner(account);
    }

    /// @notice The signers, in no particular order.
    function signers() external view returns (address[] memory) {
        return _signerList();
    }

    /// @notice The number of signers.
    function signerCount() external view returns (uint256) {
        return _signerCount();
    }

    /// @notice Signatures needed for a quorum.
    function threshold() external view returns (uint8) {
        return _thresholdValue();
    }

    /// @notice True when at least `threshold` signatures over `digest` are given, every one recovers to a signer,
    ///         and the signers are in strictly ascending address order.
    function isQuorum(bytes32 digest, bytes[] calldata sigs) external view returns (bool) {
        return _isQuorum(digest, sigs);
    }

    /// @notice Reverts `QUORUM_NOT_MET` unless `isQuorum(digest, sigs)`.
    function requireQuorum(bytes32 digest, bytes[] calldata sigs) external view {
        _requireQuorum(digest, sigs);
    }
}
