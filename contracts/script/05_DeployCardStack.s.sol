// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { Script, console } from "forge-std/Script.sol";
import { TimelockController } from "@openzeppelin/contracts/governance/TimelockController.sol";

import { Council } from "../src/card/Council.sol";
import { HoldAttestor } from "../src/card/HoldAttestor.sol";
import { SettlementVault } from "../src/card/SettlementVault.sol";
import { SignerSet } from "../src/card/SignerSet.sol";
import { StakeVaultV2 } from "../src/card/StakeVaultV2.sol";
import { VerdictRegistry } from "../src/card/VerdictRegistry.sol";
import { RepaymentRouter } from "../src/core/RepaymentRouter.sol";
import { IHRC719 } from "../src/hedera/IHRC719.sol";

/// @notice Cash2ETH card governance: deploys the card stack next to the live credit stack in
///         `deployments/testnet/addresses.json` (it only reads `repaymentRouter`; USDC, the facility and the
///         registry come from the router) and writes `deployments/testnet/card-stack.json`. It changes nothing in
///         the existing contracts and does not write `addresses.json`.
///
///   cd contracts && forge script script/05_DeployCardStack.s.sol --rpc-url testnet \
///     --private-key $HEDERA_OPERATOR_KEY --broadcast --legacy --slow --skip-simulation \
///     --gas-estimate-multiplier 130
///
/// Order: `Council`; an OZ `TimelockController(delay, [council], [council], address(0))` (the council is its only
/// proposer, executor and canceller, and it has no admin); three `SignerSet`s (attestors, evaluators, arbiters);
/// `HoldAttestor`; `VerdictRegistry`; `SettlementVault`; `StakeVaultV2`; then `settlement.wire(stakeVault)` by the
/// broadcaster (the settlement's one-shot `WIRER`). Every owned contract takes the timelock as owner and its
/// controller, guardian and caps in the constructor, so no owner transaction follows the deployment. The
/// broadcaster keeps no role anywhere.
///
/// Env (addresses as comma-separated lists): CARD_COUNCIL_MEMBERS, CARD_COUNCIL_THRESHOLD, CARD_TIMELOCK_DELAY
/// (seconds), CARD_ATTESTORS, CARD_ATTESTOR_THRESHOLD, CARD_EVALUATORS, CARD_EVALUATOR_THRESHOLD, CARD_ARBITERS,
/// CARD_ARBITER_THRESHOLD, CARD_CONTROLLER, CARD_GUARDIAN, CARD_TREASURY, CARD_CUSTOMER_RELAY (required), and the
/// numeric parameters (USDC base units unless noted) with their defaults: CARD_WITHDRAW_DELAY (seconds, 7 days),
/// CARD_MIN_LOCK (1_000_000), CARD_MAX_RESERVE_PER_COVER (20_000_000), CARD_MAX_DEBT_PER_OPERATOR (20_000_000),
/// CARD_RESERVE_CAP_LIMIT (100_000_000), CARD_HOLD_MAX_PER_JOB (20_000_000), CARD_HOLD_MAX_PER_CARD (200_000_000),
/// CARD_HOLD_MAX_PER_DAY (1_000_000_000), CARD_HOLD_MAX_OPEN_TOTAL (1_000_000_000), CARD_HOLD_CAP_LIMIT
/// (10_000_000_000), CARD_DISPUTE_WINDOW (seconds, 86_400), CARD_RULING_TIMEOUT (seconds, 259_200),
/// CARD_DISPUTE_BOND (1_000_000), CARD_FEE_BPS (200), CARD_FEE_BPS_LIMIT (1_000), CARD_RESERVE_FEE_SHARE_BPS
/// (5_000), CARD_MAX_PER_SETTLE (50_000_000), CARD_MAX_OUTSTANDING (1_000_000_000), CARD_SETTLEMENT_CAP_LIMIT
/// (10_000_000_000).
///
/// CARD_TREASURY must be able to receive HTS USDC: associate the treasury account with the USDC token
/// (`0.0.429274`) before anyone calls `VerdictRegistry.claim(treasury)`. Bonds are credited and pulled, so an
/// unassociated treasury never blocks a ruling; only its own claim fails until it associates. The same holds for
/// the customer relay and every seller that disputes.
///
/// `VerdictRegistry`, `SettlementVault` and `StakeVaultV2` associate with HTS USDC in their constructors, so, as in
/// `04_DeployStakeVault`, the on-chain simulation is skipped and the facade's `associate()` is mocked for the local
/// run only; the broadcast creations perform the real association. `wire` carries an explicit gas limit.
contract DeployCardStack is Script {
    string internal constant ADDRESSES = "../deployments/testnet/addresses.json";
    string internal constant OUT = "../deployments/testnet/card-stack.json";
    uint256 internal constant WIRE_GAS = 100_000;
    /// @notice Shortest timelock delay the script accepts: a zero delay would let the council act instantly.
    uint256 public constant MIN_TIMELOCK_DELAY = 60;

    struct Config {
        address router;
        address[] councilMembers;
        uint8 councilThreshold;
        uint256 timelockDelay;
        address[] attestors;
        uint8 attestorThreshold;
        address[] evaluators;
        uint8 evaluatorThreshold;
        address[] arbiters;
        uint8 arbiterThreshold;
        address controller;
        address guardian;
        address treasury;
        address customerRelay;
        uint256 withdrawDelay;
        uint256 minLock;
        uint256 lockBufferBps;
        uint256 withdrawHold;
        bool verdictsRequired;
        uint256 maxReservePerCover;
        uint256 maxDebtPerOperator;
        uint256 reserveCapLimit;
        uint256 holdMaxPerJob;
        uint256 holdMaxPerCard;
        uint256 holdMaxPerDay;
        uint256 holdMaxOpenTotal;
        uint256 holdCapLimit;
        uint256 disputeWindow;
        uint256 rulingTimeout;
        uint256 disputeBond;
        uint256 feeBps;
        uint256 feeBpsLimit;
        uint256 reserveFeeShareBps;
        uint256 maxPerSettle;
        uint256 maxOutstanding;
        uint256 settlementCapLimit;
    }

    struct Deployed {
        Council council;
        TimelockController timelock;
        SignerSet attestors;
        SignerSet evaluators;
        SignerSet arbiters;
        HoldAttestor holds;
        VerdictRegistry verdicts;
        SettlementVault settlement;
        StakeVaultV2 stakeVault;
    }

    function run() external {
        Config memory c = loadConfig();
        // revm has no HTS system contract: mock the facade's `associate()` for the local run only.
        address usdc = address(RepaymentRouter(c.router).USDC());
        vm.mockCall(usdc, abi.encodeWithSelector(IHRC719.associate.selector), abi.encode(uint256(22)));

        vm.startBroadcast();
        (, address deployer,) = vm.readCallers();
        Deployed memory d = deploy(c);
        vm.stopBroadcast();

        check(c, d);
        vm.writeJson(json(c, d, deployer), OUT);
        console.log("council", address(d.council));
        console.log("timelock", address(d.timelock));
        console.log("holdAttestor", address(d.holds));
        console.log("verdictRegistry", address(d.verdicts));
        console.log("settlementVault", address(d.settlement));
        console.log("stakeVaultV2", address(d.stakeVault));
        console.log("associate CARD_TREASURY with HTS USDC before claiming its bonds", c.treasury);
    }

    /// @notice The configuration from `addresses.json` and the environment.
    function loadConfig() public view returns (Config memory c) {
        c.router = vm.parseJsonAddress(vm.readFile(ADDRESSES), ".repaymentRouter");
        c.councilMembers = vm.envAddress("CARD_COUNCIL_MEMBERS", ",");
        c.councilThreshold = _u8(vm.envUint("CARD_COUNCIL_THRESHOLD"));
        c.timelockDelay = vm.envUint("CARD_TIMELOCK_DELAY");
        c.attestors = vm.envAddress("CARD_ATTESTORS", ",");
        c.attestorThreshold = _u8(vm.envUint("CARD_ATTESTOR_THRESHOLD"));
        c.evaluators = vm.envAddress("CARD_EVALUATORS", ",");
        c.evaluatorThreshold = _u8(vm.envUint("CARD_EVALUATOR_THRESHOLD"));
        c.arbiters = vm.envAddress("CARD_ARBITERS", ",");
        c.arbiterThreshold = _u8(vm.envUint("CARD_ARBITER_THRESHOLD"));
        c.controller = vm.envAddress("CARD_CONTROLLER");
        c.guardian = vm.envAddress("CARD_GUARDIAN");
        c.treasury = vm.envAddress("CARD_TREASURY");
        c.customerRelay = vm.envAddress("CARD_CUSTOMER_RELAY");
        c.withdrawDelay = vm.envOr("CARD_WITHDRAW_DELAY", uint256(7 days));
        c.minLock = vm.envOr("CARD_MIN_LOCK", uint256(1_000_000));
        c.lockBufferBps = vm.envOr("CARD_LOCK_BUFFER_BPS", uint256(500));
        c.withdrawHold = vm.envOr("CARD_WITHDRAW_HOLD", uint256(600));
        c.verdictsRequired = vm.envOr("CARD_VERDICTS_REQUIRED", false);
        c.maxReservePerCover = vm.envOr("CARD_MAX_RESERVE_PER_COVER", uint256(20_000_000));
        c.maxDebtPerOperator = vm.envOr("CARD_MAX_DEBT_PER_OPERATOR", uint256(20_000_000));
        c.reserveCapLimit = vm.envOr("CARD_RESERVE_CAP_LIMIT", uint256(100_000_000));
        c.holdMaxPerJob = vm.envOr("CARD_HOLD_MAX_PER_JOB", uint256(20_000_000));
        c.holdMaxPerCard = vm.envOr("CARD_HOLD_MAX_PER_CARD", uint256(200_000_000));
        c.holdMaxPerDay = vm.envOr("CARD_HOLD_MAX_PER_DAY", uint256(1_000_000_000));
        c.holdMaxOpenTotal = vm.envOr("CARD_HOLD_MAX_OPEN_TOTAL", uint256(1_000_000_000));
        c.holdCapLimit = vm.envOr("CARD_HOLD_CAP_LIMIT", uint256(10_000_000_000));
        c.disputeWindow = vm.envOr("CARD_DISPUTE_WINDOW", uint256(86_400));
        c.rulingTimeout = vm.envOr("CARD_RULING_TIMEOUT", uint256(259_200));
        c.disputeBond = vm.envOr("CARD_DISPUTE_BOND", uint256(1_000_000));
        c.feeBps = vm.envOr("CARD_FEE_BPS", uint256(200));
        c.feeBpsLimit = vm.envOr("CARD_FEE_BPS_LIMIT", uint256(1_000));
        c.reserveFeeShareBps = vm.envOr("CARD_RESERVE_FEE_SHARE_BPS", uint256(5_000));
        c.maxPerSettle = vm.envOr("CARD_MAX_PER_SETTLE", uint256(50_000_000));
        c.maxOutstanding = vm.envOr("CARD_MAX_OUTSTANDING", uint256(1_000_000_000));
        c.settlementCapLimit = vm.envOr("CARD_SETTLEMENT_CAP_LIMIT", uint256(10_000_000_000));
    }

    /// @notice Deploys and wires the stack; the caller (the broadcaster) becomes the settlement's `WIRER` and uses
    ///         it at once.
    function deploy(Config memory c) public returns (Deployed memory d) {
        require(c.timelockDelay >= MIN_TIMELOCK_DELAY, "timelock delay below 60 s");
        RepaymentRouter router = RepaymentRouter(c.router);
        d.council = new Council(c.councilMembers, c.councilThreshold);
        address[] memory council = new address[](1);
        council[0] = address(d.council);
        d.timelock = new TimelockController(c.timelockDelay, council, council, address(0));
        address owner = address(d.timelock);
        d.attestors = new SignerSet(c.attestors, c.attestorThreshold, owner);
        d.evaluators = new SignerSet(c.evaluators, c.evaluatorThreshold, owner);
        d.arbiters = new SignerSet(c.arbiters, c.arbiterThreshold, owner);
        d.holds = new HoldAttestor(
            d.attestors,
            router.REGISTRY(),
            c.holdCapLimit,
            c.holdMaxPerJob,
            c.holdMaxPerCard,
            c.holdMaxPerDay,
            c.holdMaxOpenTotal,
            owner,
            c.guardian
        );
        d.verdicts = new VerdictRegistry(
            d.evaluators,
            d.arbiters,
            router.REGISTRY(),
            router.USDC(),
            c.disputeWindow,
            c.rulingTimeout,
            c.disputeBond,
            c.treasury,
            c.customerRelay
        );
        d.settlement = _deploySettlement(c, d, owner);
        d.stakeVault = _deployStakeVault(c, d);
        d.settlement.wire{ gas: WIRE_GAS }(address(d.stakeVault));
    }

    /// @notice Reverts unless every contract is wired and configured as `c` says: roles, members, thresholds,
    ///         cross-references and every parameter.
    function check(Config memory c, Deployed memory d) public view {
        _checkGovernance(c, d);
        _checkHolds(c, d);
        _checkVerdicts(c, d);
        _checkSettlement(c, d);
        _checkStakeVault(c, d);
    }

    function _checkGovernance(Config memory c, Deployed memory d) private view {
        TimelockController t = d.timelock;
        require(t.hasRole(t.PROPOSER_ROLE(), address(d.council)), "timelock proposer");
        require(t.hasRole(t.EXECUTOR_ROLE(), address(d.council)), "timelock executor");
        require(t.hasRole(t.CANCELLER_ROLE(), address(d.council)), "timelock canceller");
        require(t.getMinDelay() == c.timelockDelay && c.timelockDelay >= MIN_TIMELOCK_DELAY, "timelock delay");
        require(d.council.threshold() == c.councilThreshold, "council threshold");
        _checkMembers(d.council.members(), c.councilMembers, "council members");
        _checkSet(d.attestors, c.attestors, c.attestorThreshold, address(t), "attestor set");
        _checkSet(d.evaluators, c.evaluators, c.evaluatorThreshold, address(t), "evaluator set");
        _checkSet(d.arbiters, c.arbiters, c.arbiterThreshold, address(t), "arbiter set");
    }

    function _checkHolds(Config memory c, Deployed memory d) private view {
        HoldAttestor h = d.holds;
        require(h.owner() == address(d.timelock) && h.guardian() == c.guardian, "holds owner / guardian");
        require(address(h.ATTESTORS()) == address(d.attestors), "holds.ATTESTORS");
        require(address(h.REGISTRY()) == address(RepaymentRouter(c.router).REGISTRY()), "holds.REGISTRY != router's");
        require(h.CAP_LIMIT() == c.holdCapLimit, "holds.CAP_LIMIT");
        require(h.maxPerJob() == c.holdMaxPerJob && h.maxPerCard() == c.holdMaxPerCard, "holds caps");
        require(h.maxPerDay() == c.holdMaxPerDay && h.maxOpenTotal() == c.holdMaxOpenTotal, "holds caps");
    }

    function _checkVerdicts(Config memory c, Deployed memory d) private view {
        VerdictRegistry v = d.verdicts;
        RepaymentRouter router = RepaymentRouter(c.router);
        require(address(v.EVALUATORS()) == address(d.evaluators), "verdicts.EVALUATORS");
        require(address(v.ARBITERS()) == address(d.arbiters), "verdicts.ARBITERS");
        require(address(v.REGISTRY()) == address(router.REGISTRY()), "verdicts.REGISTRY != router's");
        require(address(v.USDC()) == address(router.USDC()), "verdicts.USDC != router's");
        require(v.TREASURY() == c.treasury, "verdicts.TREASURY");
        require(v.CUSTOMER_RELAY() == c.customerRelay, "verdicts.CUSTOMER_RELAY");
        require(v.DISPUTE_WINDOW() == c.disputeWindow, "verdicts.DISPUTE_WINDOW");
        require(v.RULING_TIMEOUT() == c.rulingTimeout, "verdicts.RULING_TIMEOUT");
        require(v.DISPUTE_BOND() == c.disputeBond, "verdicts.DISPUTE_BOND");
    }

    function _checkSettlement(Config memory c, Deployed memory d) private view {
        SettlementVault s = d.settlement;
        require(s.owner() == address(d.timelock) && s.guardian() == c.guardian, "settlement owner / guardian");
        require(address(s.ROUTER()) == c.router, "settlement.ROUTER");
        require(address(s.ATTESTORS()) == address(d.attestors), "settlement.ATTESTORS");
        require(address(s.VERDICTS()) == address(_verdictsArg(c, d)), "settlement.VERDICTS");
        require(s.stakeVault() == address(d.stakeVault), "settlement not wired");
        require(s.FEE_BPS_LIMIT() == c.feeBpsLimit && s.feeBps() == c.feeBps, "settlement fee");
        require(s.RESERVE_FEE_SHARE_BPS() == c.reserveFeeShareBps, "settlement reserve share");
        require(s.CAP_LIMIT() == c.settlementCapLimit, "settlement.CAP_LIMIT");
        require(s.maxPerSettle() == c.maxPerSettle && s.maxOutstanding() == c.maxOutstanding, "settlement caps");
    }

    function _checkStakeVault(Config memory c, Deployed memory d) private view {
        StakeVaultV2 v = d.stakeVault;
        require(v.owner() == address(d.timelock) && v.guardian() == c.guardian, "stake vault owner / guardian");
        require(v.controller() == c.controller, "stake vault controller");
        require(address(v.ROUTER()) == c.router, "stake vault ROUTER");
        require(address(v.HOLDS()) == address(d.holds), "stake vault HOLDS");
        require(address(v.ATTESTORS()) == address(d.attestors), "stake vault ATTESTORS");
        require(address(v.VERDICTS()) == address(_verdictsArg(c, d)), "stake vault VERDICTS");
        require(v.LOCK_BUFFER_BPS() == c.lockBufferBps && v.WITHDRAW_HOLD() == c.withdrawHold, "stake vault buffer / hold");
        require(address(v.SETTLEMENT()) == address(d.settlement), "stake vault SETTLEMENT");
        require(v.WITHDRAW_DELAY() == c.withdrawDelay && v.MIN_LOCK() == c.minLock, "stake vault delay / min lock");
        require(v.maxReservePerCover() == c.maxReservePerCover, "stake vault maxReservePerCover");
        require(v.maxDebtPerOperator() == c.maxDebtPerOperator, "stake vault maxDebtPerOperator");
        require(v.RESERVE_CAP_LIMIT() == c.reserveCapLimit, "stake vault RESERVE_CAP_LIMIT");
    }

    function _checkSet(SignerSet set, address[] memory want, uint8 threshold, address owner, string memory what)
        private
        view
    {
        require(set.owner() == owner, string.concat(what, " owner"));
        require(set.threshold() == threshold, string.concat(what, " threshold"));
        _checkMembers(set.signers(), want, what);
    }

    /// @dev `got` holds exactly the addresses of `want` (any order, no duplicates by construction).
    function _checkMembers(address[] memory got, address[] memory want, string memory what) private pure {
        require(got.length == want.length, what);
        for (uint256 i; i < want.length; ++i) {
            bool found;
            for (uint256 k; k < got.length; ++k) {
                if (got[k] == want[i]) found = true;
            }
            require(found, what);
        }
    }

    /// @dev The registry is always deployed and recorded; the vaults only use it when verdicts are required.
    function _verdictsArg(Config memory c, Deployed memory d) private pure returns (VerdictRegistry) {
        return c.verdictsRequired ? d.verdicts : VerdictRegistry(address(0));
    }

    function _deploySettlement(Config memory c, Deployed memory d, address owner) private returns (SettlementVault) {
        return new SettlementVault(
            RepaymentRouter(c.router),
            d.attestors,
            _verdictsArg(c, d),
            c.feeBpsLimit,
            c.reserveFeeShareBps,
            c.settlementCapLimit,
            c.feeBps,
            c.maxPerSettle,
            c.maxOutstanding,
            owner,
            c.guardian
        );
    }

    function _deployStakeVault(Config memory c, Deployed memory d) private returns (StakeVaultV2) {
        return new StakeVaultV2(
            RepaymentRouter(c.router),
            d.holds,
            d.attestors,
            _verdictsArg(c, d),
            d.settlement,
            c.withdrawDelay,
            c.minLock,
            StakeVaultV2.Hold({ lockBufferBps: c.lockBufferBps, withdrawHold: c.withdrawHold }),
            c.maxReservePerCover,
            c.maxDebtPerOperator,
            c.reserveCapLimit,
            c.controller,
            address(d.timelock),
            c.guardian
        );
    }

    /// @notice The `card-stack.json` record: addresses, roles, parameters, deployer and block.
    function json(Config memory c, Deployed memory d, address deployer) public returns (string memory) {
        string memory a = "cardStackAddresses";
        vm.serializeAddress(a, "council", address(d.council));
        vm.serializeAddress(a, "timelock", address(d.timelock));
        vm.serializeAddress(a, "attestorSet", address(d.attestors));
        vm.serializeAddress(a, "evaluatorSet", address(d.evaluators));
        vm.serializeAddress(a, "arbiterSet", address(d.arbiters));
        vm.serializeAddress(a, "holdAttestor", address(d.holds));
        vm.serializeAddress(a, "verdictRegistry", address(d.verdicts));
        vm.serializeAddress(a, "settlementVault", address(d.settlement));
        vm.serializeAddress(a, "stakeVaultV2", address(d.stakeVault));
        a = vm.serializeAddress(a, "repaymentRouter", c.router);

        string memory r = "cardStackRoles";
        vm.serializeAddress(r, "councilMembers", c.councilMembers);
        vm.serializeUint(r, "councilThreshold", c.councilThreshold);
        vm.serializeAddress(r, "attestors", c.attestors);
        vm.serializeUint(r, "attestorThreshold", c.attestorThreshold);
        vm.serializeAddress(r, "evaluators", c.evaluators);
        vm.serializeUint(r, "evaluatorThreshold", c.evaluatorThreshold);
        vm.serializeAddress(r, "arbiters", c.arbiters);
        vm.serializeUint(r, "arbiterThreshold", c.arbiterThreshold);
        vm.serializeAddress(r, "controller", c.controller);
        vm.serializeAddress(r, "guardian", c.guardian);
        vm.serializeAddress(r, "treasury", c.treasury);
        r = vm.serializeAddress(r, "customerRelay", c.customerRelay);

        string memory p = _parametersJson(c);

        string memory j = "cardStack";
        vm.serializeUint(j, "chainId", block.chainid);
        vm.serializeString(j, "addresses", a);
        vm.serializeString(j, "roles", r);
        vm.serializeString(j, "parameters", p);
        vm.serializeAddress(j, "deployer", deployer);
        return vm.serializeUint(j, "deployedBlock", block.number);
    }

    function _parametersJson(Config memory c) private returns (string memory p) {
        p = "cardStackParameters";
        vm.serializeUint(p, "timelockDelay", c.timelockDelay);
        vm.serializeUint(p, "withdrawDelay", c.withdrawDelay);
        vm.serializeUint(p, "minLock", c.minLock);
        vm.serializeUint(p, "lockBufferBps", c.lockBufferBps);
        vm.serializeUint(p, "withdrawHold", c.withdrawHold);
        vm.serializeBool(p, "verdictsRequired", c.verdictsRequired);
        vm.serializeUint(p, "maxReservePerCover", c.maxReservePerCover);
        vm.serializeUint(p, "maxDebtPerOperator", c.maxDebtPerOperator);
        vm.serializeUint(p, "reserveCapLimit", c.reserveCapLimit);
        vm.serializeUint(p, "holdMaxPerJob", c.holdMaxPerJob);
        vm.serializeUint(p, "holdMaxPerCard", c.holdMaxPerCard);
        vm.serializeUint(p, "holdMaxPerDay", c.holdMaxPerDay);
        vm.serializeUint(p, "holdMaxOpenTotal", c.holdMaxOpenTotal);
        vm.serializeUint(p, "holdCapLimit", c.holdCapLimit);
        vm.serializeUint(p, "disputeWindow", c.disputeWindow);
        vm.serializeUint(p, "rulingTimeout", c.rulingTimeout);
        vm.serializeUint(p, "disputeBond", c.disputeBond);
        vm.serializeUint(p, "feeBps", c.feeBps);
        vm.serializeUint(p, "feeBpsLimit", c.feeBpsLimit);
        vm.serializeUint(p, "reserveFeeShareBps", c.reserveFeeShareBps);
        vm.serializeUint(p, "maxPerSettle", c.maxPerSettle);
        vm.serializeUint(p, "maxOutstanding", c.maxOutstanding);
        p = vm.serializeUint(p, "settlementCapLimit", c.settlementCapLimit);
    }

    function _u8(uint256 v) private pure returns (uint8) {
        require(v <= type(uint8).max, "threshold above 255");
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint8(v);
    }
}
