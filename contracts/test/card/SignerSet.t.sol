// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { CardSigners } from "./CardSigners.sol";
import { SignerSet, SignerQuorum } from "../../src/card/SignerSet.sol";

contract SignerSetTest is CardSigners {
    address internal owner = makeAddr("owner");
    address internal stranger = makeAddr("stranger");
    bytes32 internal constant DIGEST = keccak256("digest");

    Key[] internal keys;
    SignerSet internal set;

    function setUp() public {
        Key[] memory k = _keys("attestor", 5);
        for (uint256 i; i < k.length; ++i) {
            keys.push(k[i]);
        }
        set = new SignerSet(_addrs(_first(k, 3)), 2, owner);
    }

    function _k() internal view returns (Key[] memory) {
        return keys;
    }

    // ------------------------------------------------------------------ constructor

    function test_constructor_storesSetAndEmits() public {
        address[] memory initial = _addrs(_first(_k(), 3));
        vm.expectEmit();
        emit SignerQuorum.SignersChanged(initial, _none(), 2);
        SignerSet s = new SignerSet(initial, 2, owner);

        assertEq(s.owner(), owner);
        assertEq(s.threshold(), 2);
        assertEq(s.signerCount(), 3);
        assertEq(s.MAX_SIGNERS(), 16);
        address[] memory got = s.signers();
        assertEq(got.length, 3);
        for (uint256 i; i < 3; ++i) {
            assertEq(got[i], initial[i]);
            assertTrue(s.isSigner(initial[i]));
        }
        assertFalse(s.isSigner(keys[3].addr));
        assertFalse(s.isSigner(address(0)));
    }

    function test_constructor_revertsOnZeroSigner() public {
        address[] memory a = new address[](2);
        a[0] = keys[0].addr;
        vm.expectRevert(SignerQuorum.ZERO_ADDRESS.selector);
        new SignerSet(a, 1, owner);
    }

    function test_constructor_revertsOnDuplicate() public {
        address[] memory a = new address[](2);
        a[0] = keys[0].addr;
        a[1] = keys[0].addr;
        vm.expectRevert(abi.encodeWithSelector(SignerQuorum.ALREADY_SIGNER.selector, keys[0].addr));
        new SignerSet(a, 1, owner);
    }

    function test_constructor_revertsAboveMaxSigners() public {
        address[] memory a = _addrs(_keys("many", 17));
        vm.expectRevert(abi.encodeWithSelector(SignerQuorum.TOO_MANY_SIGNERS.selector, 17));
        new SignerSet(a, 1, owner);
    }

    function test_constructor_acceptsExactlyMaxSigners() public {
        SignerSet s = new SignerSet(_addrs(_keys("many", 16)), 16, owner);
        assertEq(s.signerCount(), 16);
        assertEq(s.threshold(), 16);
    }

    function test_constructor_revertsOnBadThreshold() public {
        address[] memory a = _addrs(_first(_k(), 3));
        vm.expectRevert(abi.encodeWithSelector(SignerQuorum.BAD_THRESHOLD.selector, 0, 3));
        new SignerSet(a, 0, owner);
        vm.expectRevert(abi.encodeWithSelector(SignerQuorum.BAD_THRESHOLD.selector, 4, 3));
        new SignerSet(a, 4, owner);
        vm.expectRevert(abi.encodeWithSelector(SignerQuorum.BAD_THRESHOLD.selector, 1, 0));
        new SignerSet(_none(), 1, owner);
    }

    function test_constructor_revertsOnZeroOwner() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new SignerSet(_addrs(_first(_k(), 3)), 2, address(0));
    }

    // ------------------------------------------------------------------ setSigners

    function test_setSigners_onlyOwner() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        vm.prank(stranger);
        set.setSigners(_one(keys[3].addr), _none(), 2);
    }

    function test_setSigners_removesThenAddsAndEmits() public {
        address[] memory add = new address[](2);
        add[0] = keys[3].addr;
        add[1] = keys[4].addr;
        address[] memory remove = _one(keys[0].addr);

        vm.expectEmit(address(set));
        emit SignerQuorum.SignersChanged(add, remove, 3);
        vm.prank(owner);
        set.setSigners(add, remove, 3);

        assertEq(set.signerCount(), 4);
        assertEq(set.threshold(), 3);
        assertFalse(set.isSigner(keys[0].addr));
        for (uint256 i = 1; i < 5; ++i) {
            assertTrue(set.isSigner(keys[i].addr));
        }
        address[] memory got = set.signers();
        assertEq(got.length, 4);
        for (uint256 i; i < got.length; ++i) {
            assertTrue(set.isSigner(got[i]));
            assertTrue(got[i] != keys[0].addr);
        }
    }

    function test_setSigners_removeThenReAddSameAddress() public {
        vm.prank(owner);
        set.setSigners(_one(keys[0].addr), _one(keys[0].addr), 2);
        assertTrue(set.isSigner(keys[0].addr));
        assertEq(set.signerCount(), 3);
    }

    function test_setSigners_removeEverySignerSwapAndPop() public {
        address[] memory remove = new address[](2);
        remove[0] = keys[0].addr;
        remove[1] = keys[2].addr;
        vm.prank(owner);
        set.setSigners(_none(), remove, 1);
        address[] memory got = set.signers();
        assertEq(got.length, 1);
        assertEq(got[0], keys[1].addr);
        assertFalse(set.isSigner(keys[0].addr));
        assertFalse(set.isSigner(keys[2].addr));
    }

    function test_setSigners_thresholdOnlyChange() public {
        vm.prank(owner);
        set.setSigners(_none(), _none(), 3);
        assertEq(set.threshold(), 3);
    }

    function test_setSigners_revertsOnUnknownRemove() public {
        vm.expectRevert(abi.encodeWithSelector(SignerQuorum.NOT_SIGNER.selector, keys[4].addr));
        vm.prank(owner);
        set.setSigners(_none(), _one(keys[4].addr), 2);
    }

    function test_setSigners_revertsOnDoubleRemove() public {
        address[] memory remove = new address[](2);
        remove[0] = keys[0].addr;
        remove[1] = keys[0].addr;
        vm.expectRevert(abi.encodeWithSelector(SignerQuorum.NOT_SIGNER.selector, keys[0].addr));
        vm.prank(owner);
        set.setSigners(_none(), remove, 1);
    }

    function test_setSigners_revertsOnDuplicateAdd() public {
        vm.expectRevert(abi.encodeWithSelector(SignerQuorum.ALREADY_SIGNER.selector, keys[1].addr));
        vm.prank(owner);
        set.setSigners(_one(keys[1].addr), _none(), 2);

        address[] memory add = new address[](2);
        add[0] = keys[3].addr;
        add[1] = keys[3].addr;
        vm.expectRevert(abi.encodeWithSelector(SignerQuorum.ALREADY_SIGNER.selector, keys[3].addr));
        vm.prank(owner);
        set.setSigners(add, _none(), 2);
    }

    function test_setSigners_revertsOnZeroAdd() public {
        vm.expectRevert(SignerQuorum.ZERO_ADDRESS.selector);
        vm.prank(owner);
        set.setSigners(_one(address(0)), _none(), 2);
    }

    function test_setSigners_revertsAboveMaxSigners() public {
        vm.expectRevert(abi.encodeWithSelector(SignerQuorum.TOO_MANY_SIGNERS.selector, 17));
        vm.prank(owner);
        set.setSigners(_addrs(_keys("more", 14)), _none(), 2);
    }

    function test_setSigners_revertsOnBadThreshold() public {
        vm.expectRevert(abi.encodeWithSelector(SignerQuorum.BAD_THRESHOLD.selector, 0, 3));
        vm.prank(owner);
        set.setSigners(_none(), _none(), 0);

        vm.expectRevert(abi.encodeWithSelector(SignerQuorum.BAD_THRESHOLD.selector, 3, 2));
        vm.prank(owner);
        set.setSigners(_none(), _one(keys[0].addr), 3);
    }

    // ------------------------------------------------------------------ ownership

    function test_renounceOwnership_disabled() public {
        vm.expectRevert(SignerSet.RENOUNCE_DISABLED.selector);
        vm.prank(owner);
        set.renounceOwnership();
        assertEq(set.owner(), owner);
    }

    function test_ownershipTransferIsTwoStep() public {
        vm.prank(owner);
        set.transferOwnership(stranger);
        assertEq(set.owner(), owner);
        assertEq(set.pendingOwner(), stranger);
        vm.prank(stranger);
        set.acceptOwnership();
        assertEq(set.owner(), stranger);
    }

    // ------------------------------------------------------------------ isQuorum

    function test_isQuorum_exactlyThreshold() public view {
        bytes[] memory sigs = _sigs(DIGEST, _first(_k(), 2));
        assertTrue(set.isQuorum(DIGEST, sigs));
        set.requireQuorum(DIGEST, sigs);
    }

    function test_isQuorum_everySigner() public view {
        assertTrue(set.isQuorum(DIGEST, _sigs(DIGEST, _first(_k(), 3))));
    }

    function test_isQuorum_belowThreshold() public {
        bytes[] memory sigs = _sigs(DIGEST, _first(_k(), 1));
        assertFalse(set.isQuorum(DIGEST, sigs));
        vm.expectRevert(SignerQuorum.QUORUM_NOT_MET.selector);
        set.requireQuorum(DIGEST, sigs);
    }

    function test_isQuorum_empty() public view {
        assertFalse(set.isQuorum(DIGEST, new bytes[](0)));
    }

    function test_isQuorum_unsorted() public {
        bytes[] memory sigs = _sigsDescending(DIGEST, _first(_k(), 2));
        assertFalse(set.isQuorum(DIGEST, sigs));
        vm.expectRevert(SignerQuorum.QUORUM_NOT_MET.selector);
        set.requireQuorum(DIGEST, sigs);
    }

    function test_isQuorum_duplicateSigner() public view {
        bytes[] memory sigs = new bytes[](2);
        sigs[0] = _sign(keys[0].pk, DIGEST);
        sigs[1] = _sign(keys[0].pk, DIGEST);
        assertFalse(set.isQuorum(DIGEST, sigs));
    }

    /// @dev Two valid signer signatures plus one by a stranger: the spec refuses the whole set, even though the
    ///      threshold is met without the stranger.
    function test_isQuorum_nonSignerAmongSignersFails() public view {
        Key[] memory k = new Key[](3);
        k[0] = keys[0];
        k[1] = keys[1];
        k[2] = keys[4];
        assertFalse(set.isQuorum(DIGEST, _sigs(DIGEST, k)));
    }

    function test_isQuorum_onlyNonSigners() public view {
        Key[] memory k = new Key[](2);
        k[0] = keys[3];
        k[1] = keys[4];
        assertFalse(set.isQuorum(DIGEST, _sigs(DIGEST, k)));
    }

    function test_isQuorum_malformedSignatureFails() public view {
        bytes[] memory sigs = _sigs(DIGEST, _first(_k(), 3));
        // wrong length
        bytes[] memory bad = _copy(sigs);
        bad[2] = new bytes(64);
        assertFalse(set.isQuorum(DIGEST, bad));
        // zero r and s: ecrecover yields address(0)
        bad = _copy(sigs);
        bad[2] = abi.encodePacked(bytes32(0), bytes32(0), uint8(27));
        assertFalse(set.isQuorum(DIGEST, bad));
        // high s (malleable twin of a valid signature)
        bad = _copy(sigs);
        bad[2] = _malleable(sigs[2]);
        assertFalse(set.isQuorum(DIGEST, bad));
        // empty bytes
        bad = _copy(sigs);
        bad[0] = "";
        assertFalse(set.isQuorum(DIGEST, bad));
    }

    function test_isQuorum_otherDigestFails() public view {
        bytes[] memory sigs = _sigs(keccak256("other"), _first(_k(), 2));
        assertFalse(set.isQuorum(DIGEST, sigs));
    }

    function test_isQuorum_removedSignerFails() public {
        bytes[] memory sigs = _sigs(DIGEST, _first(_k(), 2));
        vm.prank(owner);
        set.setSigners(_none(), _one(keys[0].addr), 1);
        assertFalse(set.isQuorum(DIGEST, sigs));
        Key[] memory k = new Key[](1);
        k[0] = keys[1];
        assertTrue(set.isQuorum(DIGEST, _sigs(DIGEST, k)));
    }

    function test_isQuorum_moreSignaturesThanSigners() public view {
        bytes[] memory three = _sigs(DIGEST, _first(_k(), 3));
        bytes[] memory four = new bytes[](4);
        for (uint256 i; i < 3; ++i) {
            four[i] = three[i];
        }
        four[3] = three[2];
        assertFalse(set.isQuorum(DIGEST, four));
    }

    /// @dev Any subset of the three signers, signed in ascending order, is a quorum exactly when it has at least
    ///      `threshold` members.
    function testFuzz_isQuorum_subsetSize(uint8 mask, uint8 threshold) public {
        mask = uint8(bound(mask, 0, 7));
        threshold = uint8(bound(threshold, 1, 3));
        vm.prank(owner);
        set.setSigners(_none(), _none(), threshold);
        uint256 n;
        for (uint256 i; i < 3; ++i) {
            if (mask & (1 << i) != 0) ++n;
        }
        Key[] memory k = new Key[](n);
        uint256 j;
        for (uint256 i; i < 3; ++i) {
            if (mask & (1 << i) != 0) k[j++] = keys[i];
        }
        assertEq(set.isQuorum(DIGEST, _sigs(DIGEST, k)), n >= threshold);
    }

    // ------------------------------------------------------------------ helpers

    function _copy(bytes[] memory a) internal pure returns (bytes[] memory b) {
        b = new bytes[](a.length);
        for (uint256 i; i < a.length; ++i) {
            b[i] = a[i];
        }
    }

    /// @dev The (r, n - s, v ^ 1) twin of a 65-byte signature, which ecrecover accepts but OZ rejects.
    function _malleable(bytes memory sig) internal pure returns (bytes memory) {
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := mload(add(sig, 32))
            s := mload(add(sig, 64))
            v := byte(0, mload(add(sig, 96)))
        }
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        return abi.encodePacked(r, bytes32(n - uint256(s)), v == 27 ? uint8(28) : uint8(27));
    }
}
