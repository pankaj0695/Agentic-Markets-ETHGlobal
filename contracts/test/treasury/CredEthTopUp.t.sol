// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { Test } from "forge-std/Test.sol";
import { IERC20Errors } from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";

import { CredEthTopUp } from "../../src/treasury/CredEthTopUp.sol";
import { MockUSDC } from "../mocks/MockUSDC.sol";
import { DeployTopUp } from "../../script/DeployTopUp.s.sol";

contract CredEthTopUpTest is Test {
    event TopUp(bytes32 indexed ref, address indexed hederaRecipient, uint256 amount, bool reviewed);

    uint256 internal constant SMALL = 2e6;
    uint256 internal constant DAILY = 6e6;
    uint256 internal constant LARGE = 20e6;
    uint256 internal constant BUDGET = 40e6;

    address internal account = makeAddr("bloxchainAccount");
    address internal reserve = makeAddr("bridgeReserve");
    address internal hederaRecipient = makeAddr("officerLenderWallet");
    address internal officer = makeAddr("officer");

    MockUSDC internal usdc;
    CredEthTopUp internal topUp;

    function setUp() public {
        vm.warp(1_800_000_000);
        usdc = new MockUSDC();
        topUp = new CredEthTopUp(usdc, account, reserve, hederaRecipient, SMALL, DAILY, LARGE);
        usdc.mint(account, 100e6);
        vm.prank(account);
        usdc.approve(address(topUp), BUDGET);
    }

    function test_constructorSetsImmutables() public view {
        assertEq(address(topUp.USDC()), address(usdc));
        assertEq(topUp.ACCOUNT(), account);
        assertEq(topUp.RESERVE(), reserve);
        assertEq(topUp.HEDERA_RECIPIENT(), hederaRecipient);
        assertEq(topUp.SMALL_CAP(), SMALL);
        assertEq(topUp.DAILY_CAP(), DAILY);
        assertEq(topUp.LARGE_CAP(), LARGE);
    }

    function test_constructorRejectsZeroAddressesAndBadCaps() public {
        vm.expectRevert(CredEthTopUp.ZERO_ADDRESS.selector);
        new CredEthTopUp(usdc, address(0), reserve, hederaRecipient, SMALL, DAILY, LARGE);
        vm.expectRevert(CredEthTopUp.ZERO_ADDRESS.selector);
        new CredEthTopUp(usdc, account, reserve, address(0), SMALL, DAILY, LARGE);
        vm.expectRevert(CredEthTopUp.BAD_CAPS.selector);
        new CredEthTopUp(usdc, account, reserve, hederaRecipient, 0, DAILY, LARGE);
        vm.expectRevert(CredEthTopUp.BAD_CAPS.selector);
        new CredEthTopUp(usdc, account, reserve, hederaRecipient, SMALL, SMALL - 1, LARGE);
        vm.expectRevert(CredEthTopUp.BAD_CAPS.selector);
        new CredEthTopUp(usdc, account, reserve, hederaRecipient, SMALL, DAILY, SMALL - 1);
    }

    function test_onlyTheAccountMayCall() public {
        vm.prank(officer);
        vm.expectRevert(CredEthTopUp.NOT_ACCOUNT.selector);
        topUp.topUpInstant(1e6, "r1");
        vm.prank(officer);
        vm.expectRevert(CredEthTopUp.NOT_ACCOUNT.selector);
        topUp.topUpReviewed(1e6, "r2");
    }

    function test_instantMovesUsdcToTheReserveAndEmits() public {
        vm.expectEmit(true, true, false, true, address(topUp));
        emit TopUp("ref-1", hederaRecipient, SMALL, false);
        vm.prank(account);
        topUp.topUpInstant(SMALL, "ref-1");
        assertEq(usdc.balanceOf(reserve), SMALL);
        assertEq(usdc.balanceOf(account), 100e6 - SMALL);
        assertEq(topUp.instantSpent(block.timestamp / 1 days), SMALL);
        assertTrue(topUp.usedRef("ref-1"));
    }

    function test_reviewedMovesUsdcAndEmitsReviewed() public {
        vm.expectEmit(true, true, false, true, address(topUp));
        emit TopUp("ref-r", hederaRecipient, 15e6, true);
        vm.prank(account);
        topUp.topUpReviewed(15e6, "ref-r");
        assertEq(usdc.balanceOf(reserve), 15e6);
        assertEq(topUp.instantSpent(block.timestamp / 1 days), 0);
    }

    function test_zeroAmountReverts() public {
        vm.startPrank(account);
        vm.expectRevert(CredEthTopUp.ZERO_AMOUNT.selector);
        topUp.topUpInstant(0, "z1");
        vm.expectRevert(CredEthTopUp.ZERO_AMOUNT.selector);
        topUp.topUpReviewed(0, "z2");
        vm.stopPrank();
    }

    function test_instantAboveSmallCapReverts() public {
        vm.prank(account);
        vm.expectRevert(CredEthTopUp.OVER_SMALL_CAP.selector);
        topUp.topUpInstant(SMALL + 1, "big");
    }

    function test_reviewedAboveLargeCapReverts() public {
        vm.prank(account);
        vm.expectRevert(CredEthTopUp.OVER_LARGE_CAP.selector);
        topUp.topUpReviewed(LARGE + 1, "huge");
    }

    function test_dailyCapAndResetAfterOneDay() public {
        vm.startPrank(account);
        topUp.topUpInstant(SMALL, "d1");
        topUp.topUpInstant(SMALL, "d2");
        topUp.topUpInstant(SMALL, "d3");
        vm.expectRevert(CredEthTopUp.OVER_DAILY_CAP.selector);
        topUp.topUpInstant(1, "d4");
        vm.warp(block.timestamp + 1 days);
        topUp.topUpInstant(SMALL, "d5");
        vm.stopPrank();
        assertEq(usdc.balanceOf(reserve), 4 * SMALL);
    }

    function test_reviewedDoesNotCountTowardTheDailyCap() public {
        vm.startPrank(account);
        topUp.topUpInstant(SMALL, "i1");
        topUp.topUpInstant(SMALL, "i2");
        topUp.topUpInstant(SMALL, "i3");
        topUp.topUpReviewed(10e6, "r1");
        vm.stopPrank();
        assertEq(usdc.balanceOf(reserve), 16e6);
    }

    function test_refReplayReverts() public {
        vm.startPrank(account);
        topUp.topUpInstant(1e6, "same");
        vm.expectRevert(CredEthTopUp.REF_USED.selector);
        topUp.topUpInstant(1e6, "same");
        vm.expectRevert(CredEthTopUp.REF_USED.selector);
        topUp.topUpReviewed(1e6, "same");
        vm.stopPrank();
    }

    function test_allowanceExhaustionReverts() public {
        vm.startPrank(account);
        topUp.topUpReviewed(LARGE, "a1");
        topUp.topUpReviewed(LARGE, "a2"); // 40 of the 40 USDC budget
        vm.expectRevert(abi.encodeWithSelector(IERC20Errors.ERC20InsufficientAllowance.selector, address(topUp), 0, 1e6));
        topUp.topUpInstant(1e6, "a3");
        vm.stopPrank();
        assertEq(usdc.balanceOf(reserve), BUDGET);
    }

    function testFuzz_instantNeverExceedsTheDailyCap(uint256[8] memory amounts) public {
        vm.startPrank(account);
        uint256 day = block.timestamp / 1 days;
        for (uint256 i = 0; i < amounts.length; i++) {
            uint256 amount = bound(amounts[i], 1, SMALL);
            if (topUp.instantSpent(day) + amount > DAILY) {
                vm.expectRevert(CredEthTopUp.OVER_DAILY_CAP.selector);
            }
            topUp.topUpInstant(amount, bytes32(i + 1));
        }
        vm.stopPrank();
        assertLe(topUp.instantSpent(day), DAILY);
        assertEq(usdc.balanceOf(reserve), topUp.instantSpent(day));
    }
}

contract DeployTopUpParseTest is Test {
    DeployTopUp internal s = new DeployTopUp();

    function test_parseUsdc() public view {
        assertEq(s.parseUsdc("2"), 2e6);
        assertEq(s.parseUsdc("0.5"), 5e5);
        assertEq(s.parseUsdc("20.000001"), 20_000_001);
    }

    function test_parseUsdcRejectsJunk() public {
        vm.expectRevert(abi.encodeWithSelector(DeployTopUp.BAD_USDC_AMOUNT.selector, "1.0000001"));
        s.parseUsdc("1.0000001");
        vm.expectRevert(abi.encodeWithSelector(DeployTopUp.BAD_USDC_AMOUNT.selector, "-1"));
        s.parseUsdc("-1");
        vm.expectRevert(abi.encodeWithSelector(DeployTopUp.BAD_USDC_AMOUNT.selector, ""));
        s.parseUsdc("");
    }
}
