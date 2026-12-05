// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { Test } from "forge-std/Test.sol";

/// @dev Deterministic signer keys and quorum signatures for the card-governance tests. Quorum signatures must be
///      in strictly ascending signer-address order, so `_sigs` sorts the keys before signing.
abstract contract CardSigners is Test {
    struct Key {
        address addr;
        uint256 pk;
    }

    /// @dev `n` keys labelled `<label>0` .. `<label>{n-1}`.
    function _keys(string memory label, uint256 n) internal returns (Key[] memory k) {
        k = new Key[](n);
        for (uint256 i; i < n; ++i) {
            (k[i].addr, k[i].pk) = makeAddrAndKey(string.concat(label, vm.toString(i)));
        }
    }

    function _addrs(Key[] memory k) internal pure returns (address[] memory a) {
        a = new address[](k.length);
        for (uint256 i; i < k.length; ++i) {
            a[i] = k[i].addr;
        }
    }

    /// @dev The first `n` keys of `k`.
    function _first(Key[] memory k, uint256 n) internal pure returns (Key[] memory out) {
        out = new Key[](n);
        for (uint256 i; i < n; ++i) {
            out[i] = k[i];
        }
    }

    /// @dev A copy of `k` sorted by ascending address.
    function _sorted(Key[] memory k) internal pure returns (Key[] memory out) {
        out = new Key[](k.length);
        for (uint256 i; i < k.length; ++i) {
            out[i] = k[i];
        }
        for (uint256 i = 1; i < out.length; ++i) {
            Key memory cur = out[i];
            uint256 j = i;
            while (j != 0 && out[j - 1].addr > cur.addr) {
                out[j] = out[j - 1];
                --j;
            }
            out[j] = cur;
        }
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    /// @dev Signatures of every key in `k` over `digest`, in ascending signer order.
    function _sigs(bytes32 digest, Key[] memory k) internal pure returns (bytes[] memory sigs) {
        Key[] memory s = _sorted(k);
        sigs = new bytes[](s.length);
        for (uint256 i; i < s.length; ++i) {
            sigs[i] = _sign(s[i].pk, digest);
        }
    }

    /// @dev Signatures of every key in `k` over `digest`, in descending signer order.
    function _sigsDescending(bytes32 digest, Key[] memory k) internal pure returns (bytes[] memory sigs) {
        Key[] memory s = _sorted(k);
        sigs = new bytes[](s.length);
        for (uint256 i; i < s.length; ++i) {
            sigs[i] = _sign(s[s.length - 1 - i].pk, digest);
        }
    }

    function _one(address a) internal pure returns (address[] memory arr) {
        arr = new address[](1);
        arr[0] = a;
    }

    function _none() internal pure returns (address[] memory arr) {
        arr = new address[](0);
    }
}
