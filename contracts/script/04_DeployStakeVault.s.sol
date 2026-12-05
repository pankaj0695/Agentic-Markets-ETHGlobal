// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { Script, console } from "forge-std/Script.sol";

import { StakeVault } from "../src/core/StakeVault.sol";
import { RepaymentRouter } from "../src/core/RepaymentRouter.sol";
import { IHRC719 } from "../src/hedera/IHRC719.sol";

/// @notice Cash2ETH: deploys `StakeVault` (on-chain operator stake, reserve and loss cover for card-backed jobs)
///         on top of the live stack in `deployments/testnet/addresses.json`, sets its controller when the
///         broadcaster is the owner, and writes `deployments/testnet/stake-vault.json`. It changes nothing in the
///         existing contracts and does not write `addresses.json`.
///
///   cd contracts && forge script script/04_DeployStakeVault.s.sol --rpc-url testnet \
///     --private-key $HEDERA_OPERATOR_KEY --broadcast --legacy --slow --skip-simulation \
///     --gas-estimate-multiplier 130
///
/// Env: STAKE_VAULT_OWNER, STAKE_VAULT_CONTROLLER (required), STAKE_WITHDRAW_DELAY (seconds, default 7 days,
/// 1 to 30 days), STAKE_MIN_LOCK (USDC base units, default 1_000_000 = 1 USDC), STAKE_MAX_RESERVE_PER_COVER (USDC
/// base units the reserve may pay towards one receivable, default 20_000_000 = 20 USDC), STAKE_MAX_DEBT_PER_OPERATOR
/// (USDC base units one operator may owe the reserve, default 20_000_000 = 20 USDC) and STAKE_RESERVE_CAP_LIMIT
/// (immutable hard ceiling for both, default 100_000_000 = 100 USDC). The owner can change the two caps, never above
/// the limit. The router, facility, registry and USDC come from `addresses.json` (`repaymentRouter`,
/// `creditFacility`, `receivableRegistry`, `usdc`); the vault reads the last three from the router, and the script
/// checks they match the file. When the owner is not the broadcaster, the owner must call `setController`.
///
/// The vault's constructor associates with HTS USDC, so, as in `02_DeployFacility`, the on-chain simulation is
/// skipped and the facade's `associate()` is mocked for the local run only; the broadcast creation performs the
/// real association (the relay's estimate times `--gas-estimate-multiplier` covers it). `setController` carries
/// an explicit gas limit, so nothing depends on estimating a call against a contract created in the same broadcast.
contract DeployStakeVault is Script {
    string internal constant ADDRESSES = "../deployments/testnet/addresses.json";
    string internal constant OUT = "../deployments/testnet/stake-vault.json";
    uint256 internal constant DEFAULT_DELAY = 7 days;
    uint256 internal constant DEFAULT_MIN_LOCK = 1_000_000;
    uint256 internal constant DEFAULT_MAX_RESERVE_PER_COVER = 20_000_000;
    uint256 internal constant DEFAULT_MAX_DEBT_PER_OPERATOR = 20_000_000;
    uint256 internal constant DEFAULT_RESERVE_CAP_LIMIT = 100_000_000;
    uint256 internal constant CONTROLLER_GAS = 100_000;

    function run() external {
        string memory addrs = vm.readFile(ADDRESSES);
        address router = vm.parseJsonAddress(addrs, ".repaymentRouter");
        address facility = vm.parseJsonAddress(addrs, ".creditFacility");
        address registry = vm.parseJsonAddress(addrs, ".receivableRegistry");
        address usdc = vm.parseJsonAddress(addrs, ".usdc");
        address owner = vm.envAddress("STAKE_VAULT_OWNER");
        address controller = vm.envAddress("STAKE_VAULT_CONTROLLER");
        uint256 delay = vm.envOr("STAKE_WITHDRAW_DELAY", DEFAULT_DELAY);
        uint256 minLock = vm.envOr("STAKE_MIN_LOCK", DEFAULT_MIN_LOCK);
        uint256 maxReservePerCover = vm.envOr("STAKE_MAX_RESERVE_PER_COVER", DEFAULT_MAX_RESERVE_PER_COVER);
        uint256 maxDebtPerOperator = vm.envOr("STAKE_MAX_DEBT_PER_OPERATOR", DEFAULT_MAX_DEBT_PER_OPERATOR);
        uint256 reserveCapLimit = vm.envOr("STAKE_RESERVE_CAP_LIMIT", DEFAULT_RESERVE_CAP_LIMIT);

        // revm has no HTS system contract: mock the facade's `associate()` for the local run only; the broadcast
        // creation performs the real association on-chain.
        vm.mockCall(usdc, abi.encodeWithSelector(IHRC719.associate.selector), abi.encode(uint256(22)));

        vm.startBroadcast();
        (, address deployer,) = vm.readCallers();
        StakeVault vault = new StakeVault(
            RepaymentRouter(router), delay, minLock, maxReservePerCover, maxDebtPerOperator, reserveCapLimit, owner
        );
        bool controllerSet = deployer == owner;
        if (controllerSet) vault.setController{ gas: CONTROLLER_GAS }(controller);
        vm.stopBroadcast();

        require(address(vault.USDC()) == usdc, "vault.USDC != addresses.usdc");
        require(address(vault.FACILITY()) == facility, "vault.FACILITY != addresses.creditFacility");
        require(address(vault.REGISTRY()) == registry, "vault.REGISTRY != addresses.receivableRegistry");
        require(vault.owner() == owner, "vault.owner");
        require(vault.MIN_LOCK() == minLock, "vault.MIN_LOCK");
        require(vault.maxReservePerCover() == maxReservePerCover, "vault.maxReservePerCover");
        require(vault.maxDebtPerOperator() == maxDebtPerOperator, "vault.maxDebtPerOperator");
        require(vault.RESERVE_CAP_LIMIT() == reserveCapLimit, "vault.RESERVE_CAP_LIMIT");
        if (controllerSet) require(vault.controller() == controller, "vault.controller");

        string memory j = "stakeVault";
        vm.serializeUint(j, "chainId", block.chainid);
        vm.serializeAddress(j, "stakeVault", address(vault));
        vm.serializeAddress(j, "owner", owner);
        vm.serializeAddress(j, "controller", controller);
        vm.serializeBool(j, "controllerSet", controllerSet);
        vm.serializeUint(j, "withdrawDelay", delay);
        vm.serializeUint(j, "minLock", minLock);
        vm.serializeUint(j, "maxReservePerCover", maxReservePerCover);
        vm.serializeUint(j, "maxDebtPerOperator", maxDebtPerOperator);
        vm.serializeUint(j, "reserveCapLimit", reserveCapLimit);
        vm.serializeAddress(j, "repaymentRouter", router);
        vm.serializeAddress(j, "creditFacility", facility);
        vm.serializeAddress(j, "receivableRegistry", registry);
        vm.serializeAddress(j, "usdc", usdc);
        vm.serializeAddress(j, "deployer", deployer);
        j = vm.serializeUint(j, "deployedBlock", block.number);
        vm.writeJson(j, OUT);

        console.log("stakeVault", address(vault));
        if (!controllerSet) console.log("owner is not the broadcaster: the owner must call setController", controller);
    }
}
