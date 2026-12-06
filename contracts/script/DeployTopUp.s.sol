// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { Script, console } from "forge-std/Script.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import { CredEthTopUp } from "../src/treasury/CredEthTopUp.sol";

/// @notice CredETH: deploys `CredEthTopUp` on Base Sepolia for the lender's Bloxchain treasury account, which
///         must exist first (`pnpm treasury:provision`), and writes
///         `deployments/base-sepolia/topup.json`.
///
///   cd contracts && forge script script/DeployTopUp.s.sol --rpc-url $BASE_SEPOLIA_RPC \
///     --private-key $TREASURY_BROADCASTER_KEY --broadcast
///
/// Env: ACCOUNT (default: `account` in deployments/base-sepolia/treasury.json), RESERVE (bridge custody address on
/// Base Sepolia), HEDERA_RECIPIENT (the officer's lender wallet EVM address on Hedera), BASE_USDC, and the caps as
/// decimal USDC: TOPUP_SMALL_CAP_USDC (default 2), TOPUP_DAILY_CAP_USDC (6), TOPUP_LARGE_CAP_USDC (20).
contract DeployTopUp is Script {
    string internal constant TREASURY = "../deployments/base-sepolia/treasury.json";
    string internal constant OUT = "../deployments/base-sepolia/topup.json";

    error BAD_USDC_AMOUNT(string value);

    function run() external {
        address account = vm.envOr("ACCOUNT", address(0));
        if (account == address(0)) account = vm.parseJsonAddress(vm.readFile(TREASURY), ".account");
        address reserve = vm.envAddress("RESERVE");
        address hederaRecipient = vm.envAddress("HEDERA_RECIPIENT");
        address usdc = vm.envAddress("BASE_USDC");
        uint256 small = parseUsdc(vm.envOr("TOPUP_SMALL_CAP_USDC", string("2")));
        uint256 daily = parseUsdc(vm.envOr("TOPUP_DAILY_CAP_USDC", string("6")));
        uint256 large = parseUsdc(vm.envOr("TOPUP_LARGE_CAP_USDC", string("20")));

        vm.startBroadcast();
        CredEthTopUp topUp = new CredEthTopUp(IERC20(usdc), account, reserve, hederaRecipient, small, daily, large);
        vm.stopBroadcast();

        string memory caps = "caps";
        vm.serializeUint(caps, "small", small);
        vm.serializeUint(caps, "daily", daily);
        caps = vm.serializeUint(caps, "large", large);
        string memory j = "topup";
        vm.serializeUint(j, "chainId", block.chainid);
        vm.serializeAddress(j, "account", account);
        vm.serializeAddress(j, "topUp", address(topUp));
        vm.serializeAddress(j, "usdc", usdc);
        vm.serializeAddress(j, "reserve", reserve);
        vm.serializeAddress(j, "hederaRecipient", hederaRecipient);
        vm.serializeString(j, "caps", caps);
        j = vm.serializeUint(j, "deployedBlock", block.number);
        vm.writeJson(j, OUT);
        console.log("CredEthTopUp", address(topUp));
    }

    /// @dev Decimal USDC ("2", "0.5") to 6-decimal units.
    function parseUsdc(string memory value) public pure returns (uint256 units) {
        bytes memory b = bytes(value);
        if (b.length == 0) revert BAD_USDC_AMOUNT(value);
        uint256 decimals;
        bool point;
        for (uint256 i = 0; i < b.length; i++) {
            bytes1 c = b[i];
            if (c == ".") {
                if (point || i == 0 || i == b.length - 1) revert BAD_USDC_AMOUNT(value);
                point = true;
                continue;
            }
            if (c < "0" || c > "9") revert BAD_USDC_AMOUNT(value);
            if (point && ++decimals > 6) revert BAD_USDC_AMOUNT(value);
            units = units * 10 + uint8(c) - 48;
        }
        units *= 10 ** (6 - decimals);
    }
}
