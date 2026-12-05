// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { CardSigners } from "./CardSigners.sol";
import { HoldAttestor } from "../../src/card/HoldAttestor.sol";
import { IReceivableRegistry } from "../../src/core/interfaces/IReceivableRegistry.sol";
import { MockReceivableRegistry } from "../mocks/MockReceivableRegistry.sol";

/// @dev Drives a HoldAttestor: attests holds (quorum-signed) on three cards, closes them, moves receivables
///      between registry states, voids holds (attestor-signed), lowers and raises caps as the owner, and warps. After every successful attest it
///      checks, at attest time, that the card's open sum, the day's sum and the open total are within their caps.
contract HoldAttestorHandler is CardSigners {
    uint256 internal constant CAP_RANGE = 200_000_000;

    HoldAttestor internal immutable HOLDS;
    MockReceivableRegistry internal immutable REGISTRY;
    address internal immutable OWNER;
    Key[] internal signers;

    bytes32[3] public cards = [keccak256("card:a"), keccak256("card:b"), keccak256("card:c")];
    bytes32[] public ids;
    uint256 internal nextHold;

    /// @dev Sum attested per day, as seen by the handler.
    mapping(uint256 => uint256) public ghostAttestedOn;
    uint256[] public days_;
    mapping(uint256 => bool) internal _daySeen;

    /// @dev Set when a successful attest left a sum above its cap.
    bool public capBreached;
    uint256 public attests;
    uint256 public closes;
    uint256 public voids;

    constructor(HoldAttestor holds, MockReceivableRegistry registry, address owner, Key[] memory signers_) {
        HOLDS = holds;
        REGISTRY = registry;
        OWNER = owner;
        for (uint256 i; i < signers_.length; ++i) {
            signers.push(signers_[i]);
        }
    }

    function idCount() external view returns (uint256) {
        return ids.length;
    }

    function dayCount() external view returns (uint256) {
        return days_.length;
    }

    function attest(uint256 cardSeed, uint256 amount, uint256 expirySeed) external {
        bytes32 card = cards[cardSeed % 3];
        amount = bound(amount, 1, 60_000_000);
        uint256 nowTs = vm.getBlockTimestamp();
        uint256 n = nextHold++;
        HoldAttestor.Hold memory h = HoldAttestor.Hold({
            id: keccak256(abi.encode("inv-receivable", n)),
            holdHash: keccak256(abi.encode("inv-pi", n)),
            cardHash: card,
            operator: address(uint160(0x1000 + (n % 7))),
            amount: amount,
            holdExpiry: uint64(nowTs + bound(expirySeed, 1 hours, 7 days)),
            deadline: uint64(nowTs + 1 hours)
        });
        bytes[] memory sigs = _sigs(HOLDS.hashHold(h), signers);
        try HOLDS.attest(h, sigs) {
            ++attests;
            ids.push(h.id);
            uint256 day = nowTs / 1 days;
            ghostAttestedOn[day] += amount;
            if (!_daySeen[day]) {
                _daySeen[day] = true;
                days_.push(day);
            }
            if (
                amount > HOLDS.maxPerJob() || HOLDS.openByCard(card) > HOLDS.maxPerCard()
                    || HOLDS.attestedOn(day) > HOLDS.maxPerDay() || HOLDS.openTotal() > HOLDS.maxOpenTotal()
            ) capBreached = true;
        } catch { }
    }

    function close(uint256 idSeed) external {
        if (ids.length == 0) return;
        bytes32 id = ids[idSeed % ids.length];
        try HOLDS.close(id) {
            ++closes;
        } catch { }
    }

    /// @dev An attestor-signed void notice for a random attested hold (open or not, void or not).
    function voidHold(uint256 idSeed) external {
        if (ids.length == 0) return;
        bytes32 id = ids[idSeed % ids.length];
        (,, bytes32 holdHash,,,,) = HOLDS.holdOf(id);
        uint64 issuedAt = uint64(vm.getBlockTimestamp());
        bytes[] memory sigs = _sigs(HOLDS.hashVoid(id, holdHash, issuedAt), signers);
        try HOLDS.voidHold(id, issuedAt, sigs) {
            ++voids;
        } catch { }
    }

    function setState(uint256 idSeed, uint8 stateSeed) external {
        if (ids.length == 0) return;
        REGISTRY.setState(ids[idSeed % ids.length], IReceivableRegistry.State(stateSeed % 7));
    }

    function setCap(uint8 which, uint256 value) external {
        value = bound(value, 0, CAP_RANGE);
        vm.startPrank(OWNER);
        which %= 4;
        if (which == 0) HOLDS.setMaxPerJob(value);
        else if (which == 1) HOLDS.setMaxPerCard(value);
        else if (which == 2) HOLDS.setMaxPerDay(value);
        else HOLDS.setMaxOpenTotal(value);
        vm.stopPrank();
    }

    function warp(uint256 secs) external {
        vm.warp(vm.getBlockTimestamp() + bound(secs, 1, 3 days));
    }
}
