// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { CardSigners } from "./CardSigners.sol";
import { Council } from "../../src/card/Council.sol";
import { SignerQuorum } from "../../src/card/SignerSet.sol";

/// @dev Records every call it receives; `boom` reverts with a custom error, `boomEmpty` with no data.
contract CallTarget {
    error BOOM(uint256 code);

    address public lastSender;
    uint256 public lastValue;
    uint256 public stored;

    function store(uint256 x) external payable returns (uint256) {
        lastSender = msg.sender;
        lastValue = msg.value;
        stored = x;
        return x * 2;
    }

    function boom() external pure {
        revert BOOM(42);
    }

    function boomEmpty() external pure {
        revert();
    }
}

abstract contract CouncilBase is CardSigners {
    address internal stranger = makeAddr("stranger");
    Key[] internal members;
    Council internal council;
    CallTarget internal target;

    function setUp() public virtual {
        Key[] memory k = _keys("member", 5);
        for (uint256 i; i < k.length; ++i) {
            members.push(k[i]);
        }
        council = new Council(_addrs(_first(k, 3)), 2);
        target = new CallTarget();
    }

    function _m() internal view returns (Key[] memory) {
        return members;
    }

    function _deadline() internal view returns (uint64) {
        return uint64(vm.getBlockTimestamp() + 1 hours);
    }

    /// @dev Signs and submits `data` to `to` with `value` at the council's current nonce, by `signers`.
    function _exec(address to, uint256 value, bytes memory data, Key[] memory signers) internal returns (bytes memory) {
        uint256 n = council.nonce();
        uint64 dl = _deadline();
        bytes[] memory sigs = _sigs(council.hashCall(to, value, data, n, dl), signers);
        return council.execute(to, value, data, n, dl, sigs);
    }
}

contract CouncilTest is CouncilBase {
    // ------------------------------------------------------------------ constructor and views

    function test_constructor_setsMembers() public view {
        assertEq(council.threshold(), 2);
        assertEq(council.nonce(), 0);
        address[] memory got = council.members();
        assertEq(got.length, 3);
        for (uint256 i; i < 3; ++i) {
            assertTrue(council.isMember(members[i].addr));
        }
        assertFalse(council.isMember(members[3].addr));
        assertEq(
            council.CALL_TYPEHASH(),
            keccak256("Call(address target,uint256 value,bytes32 dataHash,uint256 nonce,uint64 deadline)")
        );
    }

    function test_constructor_setRules() public {
        vm.expectRevert(abi.encodeWithSelector(SignerQuorum.BAD_THRESHOLD.selector, 0, 3));
        new Council(_addrs(_first(_m(), 3)), 0);
        vm.expectRevert(abi.encodeWithSelector(SignerQuorum.BAD_THRESHOLD.selector, 4, 3));
        new Council(_addrs(_first(_m(), 3)), 4);
        vm.expectRevert(abi.encodeWithSelector(SignerQuorum.TOO_MANY_SIGNERS.selector, 17));
        new Council(_addrs(_keys("many", 17)), 1);
        address[] memory dup = new address[](2);
        dup[0] = members[0].addr;
        dup[1] = members[0].addr;
        vm.expectRevert(abi.encodeWithSelector(SignerQuorum.ALREADY_SIGNER.selector, members[0].addr));
        new Council(dup, 1);
        vm.expectRevert(SignerQuorum.ZERO_ADDRESS.selector);
        new Council(_one(address(0)), 1);
    }

    function test_hashCall_isEip712UnderCardCouncilDomain() public view {
        bytes memory data = abi.encodeCall(CallTarget.store, (7));
        uint64 dl = 1000;
        bytes32 structHash = keccak256(abi.encode(council.CALL_TYPEHASH(), address(target), 5, keccak256(data), 3, dl));
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("CardCouncil"),
                keccak256("1"),
                block.chainid,
                address(council)
            )
        );
        assertEq(
            council.hashCall(address(target), 5, data, 3, dl),
            keccak256(abi.encodePacked("\x19\x01", domain, structHash))
        );
    }

    // ------------------------------------------------------------------ execute

    function test_execute_callsTargetAndEmits() public {
        bytes memory data = abi.encodeCall(CallTarget.store, (21));
        uint64 dl = _deadline();
        bytes[] memory sigs = _sigs(council.hashCall(address(target), 0, data, 0, dl), _first(_m(), 2));

        vm.expectEmit(address(council));
        emit Council.Executed(0, address(target), 0, keccak256(data));
        vm.prank(stranger);
        bytes memory ret = council.execute(address(target), 0, data, 0, dl, sigs);

        assertEq(abi.decode(ret, (uint256)), 42);
        assertEq(target.stored(), 21);
        assertEq(target.lastSender(), address(council));
        assertEq(council.nonce(), 1);
    }

    function test_execute_forwardsValueFromMsgValueAndBalance() public {
        vm.deal(address(this), 3 ether);
        (bool ok,) = address(council).call{ value: 1 ether }("");
        assertTrue(ok);
        assertEq(address(council).balance, 1 ether);

        bytes memory data = abi.encodeCall(CallTarget.store, (1));
        uint64 dl = _deadline();
        bytes[] memory sigs = _sigs(council.hashCall(address(target), 2 ether, data, 0, dl), _first(_m(), 2));
        council.execute{ value: 1 ether }(address(target), 2 ether, data, 0, dl, sigs);
        assertEq(target.lastValue(), 2 ether);
        assertEq(address(target).balance, 2 ether);
        assertEq(address(council).balance, 0);
    }

    function test_execute_replayRevertsBadNonce() public {
        bytes memory data = abi.encodeCall(CallTarget.store, (1));
        uint64 dl = _deadline();
        bytes[] memory sigs = _sigs(council.hashCall(address(target), 0, data, 0, dl), _first(_m(), 2));
        council.execute(address(target), 0, data, 0, dl, sigs);

        vm.expectRevert(abi.encodeWithSelector(Council.BAD_NONCE.selector, 1, 0));
        council.execute(address(target), 0, data, 0, dl, sigs);
    }

    function test_execute_futureNonceReverts() public {
        bytes memory data = abi.encodeCall(CallTarget.store, (1));
        uint64 dl = _deadline();
        bytes[] memory sigs = _sigs(council.hashCall(address(target), 0, data, 1, dl), _first(_m(), 2));
        vm.expectRevert(abi.encodeWithSelector(Council.BAD_NONCE.selector, 0, 1));
        council.execute(address(target), 0, data, 1, dl, sigs);
    }

    function test_execute_deadlineBoundary() public {
        bytes memory data = abi.encodeCall(CallTarget.store, (1));
        uint64 dl = uint64(vm.getBlockTimestamp() + 100);
        bytes[] memory sigs = _sigs(council.hashCall(address(target), 0, data, 0, dl), _first(_m(), 2));

        vm.warp(dl + 1);
        vm.expectRevert(abi.encodeWithSelector(Council.EXPIRED.selector, dl));
        council.execute(address(target), 0, data, 0, dl, sigs);

        vm.warp(dl);
        council.execute(address(target), 0, data, 0, dl, sigs);
        assertEq(council.nonce(), 1);
    }

    function test_execute_belowThresholdReverts() public {
        bytes memory data = abi.encodeCall(CallTarget.store, (1));
        uint64 dl = _deadline();
        bytes[] memory sigs = _sigs(council.hashCall(address(target), 0, data, 0, dl), _first(_m(), 1));
        vm.expectRevert(SignerQuorum.QUORUM_NOT_MET.selector);
        council.execute(address(target), 0, data, 0, dl, sigs);
    }

    function test_execute_unsortedReverts() public {
        bytes memory data = abi.encodeCall(CallTarget.store, (1));
        uint64 dl = _deadline();
        bytes[] memory sigs = _sigsDescending(council.hashCall(address(target), 0, data, 0, dl), _first(_m(), 2));
        vm.expectRevert(SignerQuorum.QUORUM_NOT_MET.selector);
        council.execute(address(target), 0, data, 0, dl, sigs);
    }

    function test_execute_nonMemberReverts() public {
        bytes memory data = abi.encodeCall(CallTarget.store, (1));
        uint64 dl = _deadline();
        Key[] memory k = new Key[](2);
        k[0] = members[0];
        k[1] = members[4];
        bytes[] memory sigs = _sigs(council.hashCall(address(target), 0, data, 0, dl), k);
        vm.expectRevert(SignerQuorum.QUORUM_NOT_MET.selector);
        council.execute(address(target), 0, data, 0, dl, sigs);
    }

    function test_execute_duplicateMemberReverts() public {
        bytes memory data = abi.encodeCall(CallTarget.store, (1));
        uint64 dl = _deadline();
        bytes32 digest = council.hashCall(address(target), 0, data, 0, dl);
        bytes[] memory sigs = new bytes[](2);
        sigs[0] = _sign(members[0].pk, digest);
        sigs[1] = sigs[0];
        vm.expectRevert(SignerQuorum.QUORUM_NOT_MET.selector);
        council.execute(address(target), 0, data, 0, dl, sigs);
    }

    function test_execute_malformedSignatureReverts() public {
        bytes memory data = abi.encodeCall(CallTarget.store, (1));
        uint64 dl = _deadline();
        bytes[] memory sigs = _sigs(council.hashCall(address(target), 0, data, 0, dl), _first(_m(), 2));
        sigs[1] = hex"deadbeef";
        vm.expectRevert(SignerQuorum.QUORUM_NOT_MET.selector);
        council.execute(address(target), 0, data, 0, dl, sigs);
    }

    function test_execute_signatureForAnotherCouncilReverts() public {
        Council other = new Council(_addrs(_first(_m(), 3)), 2);
        bytes memory data = abi.encodeCall(CallTarget.store, (1));
        uint64 dl = _deadline();
        bytes[] memory sigs = _sigs(other.hashCall(address(target), 0, data, 0, dl), _first(_m(), 2));
        vm.expectRevert(SignerQuorum.QUORUM_NOT_MET.selector);
        council.execute(address(target), 0, data, 0, dl, sigs);
        other.execute(address(target), 0, data, 0, dl, sigs);
    }

    function test_execute_tamperedCallReverts() public {
        bytes memory data = abi.encodeCall(CallTarget.store, (1));
        uint64 dl = _deadline();
        bytes[] memory sigs = _sigs(council.hashCall(address(target), 0, data, 0, dl), _first(_m(), 2));
        vm.expectRevert(SignerQuorum.QUORUM_NOT_MET.selector);
        council.execute(address(target), 0, abi.encodeCall(CallTarget.store, (2)), 0, dl, sigs);
        vm.expectRevert(SignerQuorum.QUORUM_NOT_MET.selector);
        council.execute(stranger, 0, data, 0, dl, sigs);
        vm.expectRevert(SignerQuorum.QUORUM_NOT_MET.selector);
        council.execute(address(target), 0, data, 0, dl + 1, sigs);
    }

    function test_execute_zeroTargetReverts() public {
        uint64 dl = _deadline();
        bytes[] memory sigs = _sigs(council.hashCall(address(0), 0, "", 0, dl), _first(_m(), 2));
        vm.expectRevert(SignerQuorum.ZERO_ADDRESS.selector);
        council.execute(address(0), 0, "", 0, dl, sigs);
    }

    function test_execute_bubblesTargetRevert() public {
        bytes memory data = abi.encodeCall(CallTarget.boom, ());
        uint64 dl = _deadline();
        bytes[] memory sigs = _sigs(council.hashCall(address(target), 0, data, 0, dl), _first(_m(), 2));
        vm.expectRevert(abi.encodeWithSelector(CallTarget.BOOM.selector, 42));
        council.execute(address(target), 0, data, 0, dl, sigs);
        assertEq(council.nonce(), 0);
    }

    function test_execute_bubblesEmptyRevert() public {
        bytes memory data = abi.encodeCall(CallTarget.boomEmpty, ());
        uint64 dl = _deadline();
        bytes[] memory sigs = _sigs(council.hashCall(address(target), 0, data, 0, dl), _first(_m(), 2));
        vm.expectRevert(bytes(""));
        council.execute(address(target), 0, data, 0, dl, sigs);
    }

    function test_execute_reentryWithSameSignaturesFails() public {
        Reenterer r = new Reenterer(council);
        bytes memory data = abi.encodeCall(Reenterer.reenter, ());
        uint64 dl = _deadline();
        bytes[] memory sigs = _sigs(council.hashCall(address(r), 0, data, 0, dl), _first(_m(), 2));
        r.arm(address(r), data, dl, sigs);
        vm.expectRevert(abi.encodeWithSelector(Council.BAD_NONCE.selector, 1, 0));
        council.execute(address(r), 0, data, 0, dl, sigs);
    }

    // ------------------------------------------------------------------ setMembers

    function test_setMembers_onlyThroughExecute() public {
        vm.expectRevert(Council.NOT_COUNCIL.selector);
        council.setMembers(_one(members[3].addr), _none(), 2);
        vm.expectRevert(Council.NOT_COUNCIL.selector);
        vm.prank(members[0].addr);
        council.setMembers(_one(members[3].addr), _none(), 2);
    }

    function test_setMembers_viaExecute() public {
        bytes memory data = abi.encodeCall(Council.setMembers, (_one(members[3].addr), _one(members[0].addr), uint8(3)));
        vm.expectEmit(address(council));
        emit SignerQuorum.SignersChanged(_one(members[3].addr), _one(members[0].addr), 3);
        _exec(address(council), 0, data, _first(_m(), 2));

        assertEq(council.threshold(), 3);
        assertTrue(council.isMember(members[3].addr));
        assertFalse(council.isMember(members[0].addr));

        // the removed member no longer counts; the new set needs three signatures
        Key[] memory k = new Key[](3);
        k[0] = members[0];
        k[1] = members[1];
        k[2] = members[2];
        bytes memory call = abi.encodeCall(CallTarget.store, (5));
        uint256 n = council.nonce();
        uint64 dl = _deadline();
        bytes[] memory bad = _sigs(council.hashCall(address(target), 0, call, n, dl), k);
        vm.expectRevert(SignerQuorum.QUORUM_NOT_MET.selector);
        council.execute(address(target), 0, call, n, dl, bad);

        k[0] = members[3];
        _exec(address(target), 0, call, k);
        assertEq(target.stored(), 5);
    }

    function test_setMembers_badRulesBubble() public {
        bytes memory data = abi.encodeCall(Council.setMembers, (_none(), _none(), uint8(4)));
        uint256 n = council.nonce();
        uint64 dl = _deadline();
        bytes[] memory sigs = _sigs(council.hashCall(address(council), 0, data, n, dl), _first(_m(), 2));
        vm.expectRevert(abi.encodeWithSelector(SignerQuorum.BAD_THRESHOLD.selector, 4, 3));
        council.execute(address(council), 0, data, n, dl, sigs);
    }
}

/// @dev When called by the council, calls `execute` again with the same signed call.
contract Reenterer {
    Council internal immutable COUNCIL;
    address internal to;
    bytes internal data;
    uint64 internal dl;
    bytes[] internal sigs;

    constructor(Council c) {
        COUNCIL = c;
    }

    function arm(address to_, bytes calldata data_, uint64 dl_, bytes[] calldata sigs_) external {
        to = to_;
        data = data_;
        dl = dl_;
        for (uint256 i; i < sigs_.length; ++i) {
            sigs.push(sigs_[i]);
        }
    }

    function reenter() external {
        COUNCIL.execute(to, 0, data, 0, dl, sigs);
    }
}
