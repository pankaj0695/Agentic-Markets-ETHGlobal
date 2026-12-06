// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title CredEthTopUp
/// @notice The only contract the Cash2ETH Credit Officer may call from the lender's governed treasury (a Bloxchain
///         `BasicAccount` on Base Sepolia). It moves USDC from the account to the bridge reserve and emits `TopUp`
///         for a fixed Hedera recipient (the officer's lender wallet); the bridge relayer pays the same amount out on
///         Hedera once per event.
/// @dev    A Bloxchain whitelist is not a spend limit, so the limits live here: `SMALL_CAP` per instant top-up and
///         `DAILY_CAP` of instant top-ups per UTC day (the officer's request-and-approve path), `LARGE_CAP` per
///         reviewed top-up (the time-locked path the owner approves or cancels). The account's exact USDC allowance
///         to this contract is the total the officer can ever move. Each `ref` (the officer's decision reference)
///         is usable once.
contract CredEthTopUp {
    using SafeERC20 for IERC20;

    IERC20 public immutable USDC;
    /// @notice The Bloxchain `BasicAccount`: the only caller.
    address public immutable ACCOUNT;
    /// @notice Bridge custody address on Base Sepolia.
    address public immutable RESERVE;
    /// @notice The officer's lender wallet EVM address on Hedera (fixed: the event can name nothing else).
    address public immutable HEDERA_RECIPIENT;
    /// @notice Per instant top-up (USDC units).
    uint256 public immutable SMALL_CAP;
    /// @notice Instant top-ups per UTC day (USDC units).
    uint256 public immutable DAILY_CAP;
    /// @notice Per reviewed top-up (USDC units).
    uint256 public immutable LARGE_CAP;

    /// @notice Instant top-ups so far per UTC day (`block.timestamp / 1 days`).
    mapping(uint256 day => uint256) public instantSpent;
    mapping(bytes32 ref => bool) public usedRef;

    event TopUp(bytes32 indexed ref, address indexed hederaRecipient, uint256 amount, bool reviewed);

    error NOT_ACCOUNT();
    error ZERO_AMOUNT();
    error OVER_SMALL_CAP();
    error OVER_DAILY_CAP();
    error OVER_LARGE_CAP();
    error REF_USED();
    error ZERO_ADDRESS();
    error BAD_CAPS();

    constructor(
        IERC20 usdc,
        address account,
        address reserve,
        address hederaRecipient,
        uint256 smallCap,
        uint256 dailyCap,
        uint256 largeCap
    ) {
        if (address(usdc) == address(0) || account == address(0) || reserve == address(0) || hederaRecipient == address(0)) {
            revert ZERO_ADDRESS();
        }
        if (smallCap == 0 || dailyCap < smallCap || largeCap < smallCap) revert BAD_CAPS();
        USDC = usdc;
        ACCOUNT = account;
        RESERVE = reserve;
        HEDERA_RECIPIENT = hederaRecipient;
        SMALL_CAP = smallCap;
        DAILY_CAP = dailyCap;
        LARGE_CAP = largeCap;
    }

    /// @notice Instant top-up: at most `SMALL_CAP`, and at most `DAILY_CAP` of instant top-ups per UTC day.
    function topUpInstant(uint256 amount, bytes32 ref) external {
        _check(amount, ref);
        if (amount > SMALL_CAP) revert OVER_SMALL_CAP();
        uint256 day = block.timestamp / 1 days;
        uint256 spent = instantSpent[day] + amount;
        if (spent > DAILY_CAP) revert OVER_DAILY_CAP();
        instantSpent[day] = spent;
        _pull(amount, ref, false);
    }

    /// @notice Reviewed top-up (time-locked in the account, approved by the owner): at most `LARGE_CAP`.
    function topUpReviewed(uint256 amount, bytes32 ref) external {
        _check(amount, ref);
        if (amount > LARGE_CAP) revert OVER_LARGE_CAP();
        _pull(amount, ref, true);
    }

    function _check(uint256 amount, bytes32 ref) private view {
        if (msg.sender != ACCOUNT) revert NOT_ACCOUNT();
        if (amount == 0) revert ZERO_AMOUNT();
        if (usedRef[ref]) revert REF_USED();
    }

    function _pull(uint256 amount, bytes32 ref, bool reviewed) private {
        usedRef[ref] = true;
        USDC.safeTransferFrom(ACCOUNT, RESERVE, amount);
        emit TopUp(ref, HEDERA_RECIPIENT, amount, reviewed);
    }
}
