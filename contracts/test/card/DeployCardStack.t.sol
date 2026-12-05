// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { TimelockController } from "@openzeppelin/contracts/governance/TimelockController.sol";
import { CreditFacilityBase } from "../CreditFacility.t.sol";
import { CardSigners } from "./CardSigners.sol";
import { DeployCardStack } from "../../script/05_DeployCardStack.s.sol";
import { HoldAttestor } from "../../src/card/HoldAttestor.sol";
import { SettlementVault } from "../../src/card/SettlementVault.sol";
import { VerdictRegistry } from "../../src/card/VerdictRegistry.sol";
import { RepaymentRouter } from "../../src/core/RepaymentRouter.sol";
import { ICreditFacility } from "../../src/core/interfaces/ICreditFacility.sol";
import { IReceivableRegistry } from "../../src/core/interfaces/IReceivableRegistry.sol";
import { IKYARegistry } from "../../src/core/interfaces/IKYARegistry.sol";
import { IReceivableCreditNote } from "../../src/core/interfaces/IReceivableCreditNote.sol";

/// @dev Runs `05_DeployCardStack`'s `deploy` against the facility suites' local stack (real registry, facility and
///      RepaymentRouter) and proves the result is wired: every owner is the timelock, the council is its only
///      proposer / executor / canceller, the settlement feeds the stake vault, and a card job runs end to end
///      (attested hold, lock, Pass verdict, settlement into the reserve) and a parameter change goes through
///      council -> timelock.
contract DeployCardStackTest is CreditFacilityBase, CardSigners {
    uint256 internal constant DELAY = 2 days;

    RepaymentRouter internal router;
    DeployCardStack internal script;
    Key[] internal members;
    Key[] internal attestorKeys;
    Key[] internal evaluatorKeys;
    Key[] internal arbiterKeys;
    address internal controller = makeAddr("controller");
    address internal guardian = makeAddr("guardian");
    address internal treasury = makeAddr("treasury");
    address internal customerRelay = makeAddr("customerRelay");

    DeployCardStack.Config internal cfg;
    DeployCardStack.Deployed internal d;

    function _deployRepaymentRouter() internal override returns (address) {
        router = new RepaymentRouter(
            IReceivableRegistry(address(registry)),
            IKYARegistry(address(kya)),
            ICreditFacility(address(facility)),
            IReceivableCreditNote(address(rcn)),
            address(usdc)
        );
        return address(router);
    }

    function setUp() public override {
        super.setUp();
        _push(members, _keys("member", 3));
        _push(attestorKeys, _keys("attestor", 3));
        _push(evaluatorKeys, _keys("evaluator", 3));
        _push(arbiterKeys, _keys("arbiter", 3));
        script = new DeployCardStack();
        cfg = _config();
        d = script.deploy(cfg);
    }

    function test_deploy_passesTheScriptsOwnCheck() public view {
        script.check(cfg, d);
    }

    function test_deploy_timelockOwnsEverything_councilIsItsOnlyOperator() public view {
        TimelockController t = d.timelock;
        address owner = address(t);
        assertEq(d.attestors.owner(), owner);
        assertEq(d.evaluators.owner(), owner);
        assertEq(d.arbiters.owner(), owner);
        assertEq(d.holds.owner(), owner);
        assertEq(d.settlement.owner(), owner);
        assertEq(d.stakeVault.owner(), owner);
        assertTrue(t.hasRole(t.PROPOSER_ROLE(), address(d.council)));
        assertTrue(t.hasRole(t.EXECUTOR_ROLE(), address(d.council)));
        assertTrue(t.hasRole(t.CANCELLER_ROLE(), address(d.council)));
        assertEq(t.getMinDelay(), DELAY);
        // the deployer keeps nothing
        assertFalse(t.hasRole(t.DEFAULT_ADMIN_ROLE(), address(script)));
        assertFalse(t.hasRole(t.PROPOSER_ROLE(), address(script)));
        assertFalse(t.hasRole(t.EXECUTOR_ROLE(), address(script)));
        assertTrue(t.hasRole(t.DEFAULT_ADMIN_ROLE(), owner), "the timelock administers itself");
    }

    function test_deploy_wiresTheStack() public view {
        assertEq(address(d.holds.ATTESTORS()), address(d.attestors));
        assertEq(address(d.holds.REGISTRY()), address(registry));
        assertEq(address(d.verdicts.EVALUATORS()), address(d.evaluators));
        assertEq(address(d.verdicts.ARBITERS()), address(d.arbiters));
        assertEq(address(d.verdicts.REGISTRY()), address(router.REGISTRY()));
        assertEq(address(d.verdicts.USDC()), address(router.USDC()));
        assertEq(d.verdicts.TREASURY(), treasury);
        assertEq(d.verdicts.CUSTOMER_RELAY(), customerRelay);
        assertEq(d.verdicts.RULING_TIMEOUT(), 259_200);
        assertEq(address(d.settlement.ROUTER()), address(router));
        assertEq(address(d.settlement.ATTESTORS()), address(d.attestors));
        assertEq(address(d.settlement.VERDICTS()), address(d.verdicts));
        assertEq(d.settlement.WIRER(), address(script));
        assertEq(d.settlement.stakeVault(), address(d.stakeVault));
        assertEq(address(d.stakeVault.ROUTER()), address(router));
        assertEq(address(d.stakeVault.HOLDS()), address(d.holds));
        assertEq(address(d.stakeVault.ATTESTORS()), address(d.attestors));
        assertEq(address(d.stakeVault.VERDICTS()), address(d.verdicts));
        assertEq(address(d.stakeVault.SETTLEMENT()), address(d.settlement));
        assertEq(d.stakeVault.controller(), controller);
        assertEq(d.stakeVault.guardian(), guardian);
        assertEq(d.holds.guardian(), guardian);
        assertEq(d.settlement.guardian(), guardian);
        assertEq(d.council.threshold(), 2);
        assertEq(d.attestors.threshold(), 2);
        assertEq(d.settlement.feeBps(), 200);
        assertEq(d.holds.maxPerJob(), 20_000_000);
        assertEq(d.stakeVault.MIN_LOCK(), 1_000_000);
    }

    function test_deploy_checkRejectsAMismatch() public {
        DeployCardStack.Config memory other = cfg;
        other.treasury = makeAddr("anotherTreasury");
        vm.expectRevert(bytes("verdicts.TREASURY"));
        script.check(other, d);
    }

    /// @dev Spec 6.5.7: `check` covers every parameter, member list and cross-reference.
    function test_deploy_checkRejectsEachKindOfMismatch() public {
        DeployCardStack.Config memory o = _config();
        o.minLock = 2;
        _expectCheck(o, "stake vault delay / min lock");
        o = _config();
        o.feeBps = 201;
        _expectCheck(o, "settlement fee");
        o = _config();
        o.rulingTimeout = 1 days;
        _expectCheck(o, "verdicts.RULING_TIMEOUT");
        o = _config();
        o.holdMaxPerCard = 1;
        _expectCheck(o, "holds caps");
        o = _config();
        o.attestors[0] = makeAddr("impostor");
        _expectCheck(o, "attestor set");
        o = _config();
        o.arbiterThreshold = 3;
        _expectCheck(o, "arbiter set threshold");
        o = _config();
        o.councilMembers[2] = makeAddr("impostor");
        _expectCheck(o, "council members");
        o = _config();
        o.controller = makeAddr("otherController");
        _expectCheck(o, "stake vault controller");
        o = _config();
        o.router = makeAddr("otherRouter");
        vm.expectRevert();
        script.check(o, d);
    }

    function test_deploy_refusesATimelockDelayBelow60s() public {
        DeployCardStack.Config memory o = _config();
        o.timelockDelay = 59;
        vm.expectRevert(bytes("timelock delay below 60 s"));
        script.deploy(o);
        o.timelockDelay = 60;
        DeployCardStack.Deployed memory d2 = script.deploy(o);
        assertEq(d2.timelock.getMinDelay(), 60);
    }

    function _expectCheck(DeployCardStack.Config memory o, string memory reason) internal {
        vm.expectRevert(bytes(reason));
        script.check(o, d);
    }

    /// @dev A card job through the deployed stack: attested hold, lock by the controller, a Pass verdict, and an
    ///      attestor-signed settlement whose reserve share lands in the stake vault.
    function test_deployedStack_runsACardJobEndToEnd() public {
        swapRouter.fund(address(usdc), FILL_A + FILL_B);
        vm.prank(coordinator);
        facility.openAndFund(id, _fillsBoth(), ADVANCE_BPS, LIMIT);

        HoldAttestor.Hold memory h = HoldAttestor.Hold({
            id: id,
            holdHash: keccak256("pi_1"),
            cardHash: keccak256("card_1"),
            operator: seller,
            amount: AMOUNT,
            holdExpiry: uint64(vm.getBlockTimestamp() + 7 days),
            deadline: uint64(vm.getBlockTimestamp() + 1 hours)
        });
        d.holds.attest(h, _sigs(d.holds.hashHold(h), _first(attestorKeys, 2)));

        usdc.mint(seller, 2_000_000);
        vm.startPrank(seller);
        usdc.approve(address(d.stakeVault), 2_000_000);
        d.stakeVault.bond(seller, 2_000_000);
        usdc.approve(address(d.stakeVault), FILL_A + FILL_B);
        vm.stopPrank();
        vm.prank(controller);
        d.stakeVault.lock(id, seller, 2_000_000);

        VerdictRegistry.Verdict memory v = VerdictRegistry.Verdict({
            id: id,
            specHash: keccak256("doc"),
            deliverableHash: keccak256("report"),
            outcome: 1,
            reason: 0,
            issuedAt: uint64(vm.getBlockTimestamp())
        });
        d.verdicts.submit(v, _sigs(d.verdicts.hashVerdict(v), _first(evaluatorKeys, 2)));

        usdc.mint(address(this), 20_000_000);
        usdc.approve(address(d.settlement), 20_000_000);
        d.settlement.fundFloat(20_000_000, bytes32("payout"));
        SettlementVault.Capture memory c = SettlementVault.Capture({
            id: id,
            chargeHash: keccak256("pi_1"),
            priceUsdc: AMOUNT,
            tipUsdc: 1_000_000,
            capturedAt: uint64(vm.getBlockTimestamp()),
            vault: address(d.settlement)
        });
        d.settlement.settle(c, _sigs(d.settlement.hashCapture(c), _first(attestorKeys, 2)));

        assertEq(uint8(registry.state(id)), uint8(IReceivableRegistry.State.Repaid));
        assertEq(d.stakeVault.reserve(), 200_000, "tip reserve share + half the fee");
        d.stakeVault.release(id);
        assertEq(d.stakeVault.lockedOf(seller), 0);
        d.holds.close(id);
        assertFalse(d.holds.isOpen(id));
    }

    /// @dev Only council -> timelock can change a parameter, and only after the delay.
    function test_deployedStack_councilChangesAParameterThroughTheTimelock() public {
        bytes memory setFee = abi.encodeCall(SettlementVault.setFeeBps, (300));
        bytes32 salt = keccak256("fee-300");
        bytes memory schedule =
            abi.encodeCall(TimelockController.schedule, (address(d.settlement), 0, setFee, bytes32(0), salt, DELAY));
        _councilExec(address(d.timelock), schedule);
        bytes32 op = d.timelock.hashOperation(address(d.settlement), 0, setFee, bytes32(0), salt);
        assertFalse(d.timelock.isOperationReady(op));

        vm.warp(vm.getBlockTimestamp() + DELAY);
        assertTrue(d.timelock.isOperationReady(op));
        bytes memory execute =
            abi.encodeCall(TimelockController.execute, (address(d.settlement), 0, setFee, bytes32(0), salt));
        _councilExec(address(d.timelock), execute);
        assertEq(d.settlement.feeBps(), 300);
    }

    function test_json_recordsAddressesRolesAndParameters() public {
        string memory j = script.json(cfg, d, address(this));
        assertEq(vm.parseJsonAddress(j, ".addresses.stakeVaultV2"), address(d.stakeVault));
        assertEq(vm.parseJsonAddress(j, ".addresses.settlementVault"), address(d.settlement));
        assertEq(vm.parseJsonAddress(j, ".addresses.timelock"), address(d.timelock));
        assertEq(vm.parseJsonAddress(j, ".addresses.repaymentRouter"), address(router));
        assertEq(vm.parseJsonAddress(j, ".roles.treasury"), treasury);
        assertEq(vm.parseJsonAddress(j, ".roles.customerRelay"), customerRelay);
        assertEq(vm.parseJsonAddressArray(j, ".roles.attestors").length, 3);
        assertEq(vm.parseJsonUint(j, ".parameters.rulingTimeout"), 259_200);
        assertEq(vm.parseJsonUint(j, ".parameters.settlementCapLimit"), 10_000_000_000);
        assertEq(vm.parseJsonAddress(j, ".deployer"), address(this));
    }

    function test_loadConfig_readsEnvAndAppliesTheSpecDefaults() public {
        // The repository's addresses.json supplies the router. Outside the repository (an exported copy) the file
        // is missing and the cheatcode reverts rather than answering false, so probe it with try/catch.
        try vm.readFile("../deployments/testnet/addresses.json") returns (string memory) { }
        catch {
            return;
        }
        vm.setEnv("CARD_COUNCIL_MEMBERS", _csv(_addrs(members)));
        vm.setEnv("CARD_COUNCIL_THRESHOLD", "2");
        vm.setEnv("CARD_TIMELOCK_DELAY", "172800");
        vm.setEnv("CARD_ATTESTORS", _csv(_addrs(attestorKeys)));
        vm.setEnv("CARD_ATTESTOR_THRESHOLD", "2");
        vm.setEnv("CARD_EVALUATORS", _csv(_addrs(evaluatorKeys)));
        vm.setEnv("CARD_EVALUATOR_THRESHOLD", "2");
        vm.setEnv("CARD_ARBITERS", _csv(_addrs(arbiterKeys)));
        vm.setEnv("CARD_ARBITER_THRESHOLD", "3");
        vm.setEnv("CARD_CONTROLLER", vm.toString(controller));
        vm.setEnv("CARD_GUARDIAN", vm.toString(guardian));
        vm.setEnv("CARD_TREASURY", vm.toString(treasury));
        vm.setEnv("CARD_CUSTOMER_RELAY", vm.toString(customerRelay));
        DeployCardStack.Config memory c = script.loadConfig();
        assertTrue(c.router != address(0), "router read from addresses.json");
        assertEq(c.councilMembers.length, 3);
        assertEq(c.arbiterThreshold, 3);
        assertEq(c.timelockDelay, 172_800);
        assertEq(c.customerRelay, customerRelay);
        assertEq(c.withdrawDelay, 7 days);
        assertEq(c.minLock, 1_000_000);
        assertEq(c.lockBufferBps, 500);
        assertEq(c.withdrawHold, 600);
        assertFalse(c.verdictsRequired);
        assertEq(c.maxReservePerCover, 20_000_000);
        assertEq(c.maxDebtPerOperator, 20_000_000);
        assertEq(c.reserveCapLimit, 100_000_000);
        assertEq(c.holdMaxPerJob, 20_000_000);
        assertEq(c.holdMaxPerCard, 200_000_000);
        assertEq(c.holdMaxPerDay, 1_000_000_000);
        assertEq(c.holdMaxOpenTotal, 1_000_000_000);
        assertEq(c.holdCapLimit, 10_000_000_000);
        assertEq(c.disputeWindow, 86_400);
        assertEq(c.rulingTimeout, 259_200);
        assertEq(c.disputeBond, 1_000_000);
        assertEq(c.feeBps, 200);
        assertEq(c.feeBpsLimit, 1_000);
        assertEq(c.reserveFeeShareBps, 5_000);
        assertEq(c.maxPerSettle, 50_000_000);
        assertEq(c.maxOutstanding, 1_000_000_000);
        assertEq(c.settlementCapLimit, 10_000_000_000);
    }

    // ------------------------------------------------------------------ helpers

    function _config() internal view returns (DeployCardStack.Config memory c) {
        c.router = address(router);
        c.councilMembers = _addrs(members);
        c.councilThreshold = 2;
        c.timelockDelay = DELAY;
        c.attestors = _addrs(attestorKeys);
        c.attestorThreshold = 2;
        c.evaluators = _addrs(evaluatorKeys);
        c.evaluatorThreshold = 2;
        c.arbiters = _addrs(arbiterKeys);
        c.arbiterThreshold = 2;
        c.controller = controller;
        c.guardian = guardian;
        c.treasury = treasury;
        c.customerRelay = customerRelay;
        c.withdrawDelay = 7 days;
        c.minLock = 1_000_000;
        c.lockBufferBps = 500;
        c.withdrawHold = 600;
        c.verdictsRequired = true;
        c.maxReservePerCover = 20_000_000;
        c.maxDebtPerOperator = 20_000_000;
        c.reserveCapLimit = 100_000_000;
        c.holdMaxPerJob = 20_000_000;
        c.holdMaxPerCard = 200_000_000;
        c.holdMaxPerDay = 1_000_000_000;
        c.holdMaxOpenTotal = 1_000_000_000;
        c.holdCapLimit = 10_000_000_000;
        c.disputeWindow = 86_400;
        c.rulingTimeout = 259_200;
        c.disputeBond = 1_000_000;
        c.feeBps = 200;
        c.feeBpsLimit = 1_000;
        c.reserveFeeShareBps = 5_000;
        c.maxPerSettle = 50_000_000;
        c.maxOutstanding = 1_000_000_000;
        c.settlementCapLimit = 10_000_000_000;
    }

    function _councilExec(address target, bytes memory data) internal {
        uint256 n = d.council.nonce();
        uint64 deadline = uint64(vm.getBlockTimestamp() + 1 hours);
        bytes[] memory sigs = _sigs(d.council.hashCall(target, 0, data, n, deadline), _first(members, 2));
        d.council.execute(target, 0, data, n, deadline, sigs);
    }

    function _push(Key[] storage dst, Key[] memory src) internal {
        for (uint256 i; i < src.length; ++i) {
            dst.push(src[i]);
        }
    }

    function _csv(address[] memory a) internal pure returns (string memory s) {
        for (uint256 i; i < a.length; ++i) {
            s = i == 0 ? vm.toString(a[i]) : string.concat(s, ",", vm.toString(a[i]));
        }
    }
}
