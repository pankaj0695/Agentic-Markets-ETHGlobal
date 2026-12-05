// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { EIP712 } from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import { ReentrancyGuardTransient } from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import { Guarded } from "./Guarded.sol";
import { SignerSet } from "./SignerSet.sol";
import { VerdictRegistry } from "./VerdictRegistry.sol";
import { RepaymentRouter } from "../core/RepaymentRouter.sol";
import { ICreditFacility } from "../core/interfaces/ICreditFacility.sol";
import { IReceivableRegistry } from "../core/interfaces/IReceivableRegistry.sol";
import { IHRC719 } from "../hedera/IHRC719.sol";
import { HederaResponseCodes } from "../hedera/HederaResponseCodes.sol";

/// @notice The loss reserve a settlement feeds (`StakeVaultV2`): it takes the reserve share and reports covers.
interface IStakeReserve {
    function fundReserve(uint256 amount) external;
    function wasCovered(bytes32 id) external view returns (bool);
}

/// @title SettlementVault
/// @notice A capped, platform-funded USDC float that repays a card-backed receivable's lenders when the customer's
///         card is captured, so card dollars visibly repay the loan. An attestor quorum signs a `Capture` (domain
///         `CardSettlement` / `1`) of a job whose verdict is Pass and undisputed; anyone may submit it. The vault
///         repays through the `RepaymentRouter` (lenders first, the seller the rest and the facility's undrawn
///         advance), splits the tip between the seller, the lenders and the loss reserve, keeps the platform fee
///         (part of it to the reserve), and counts what it fronted as `outstanding` until the platform tops the
///         float back up.
/// @dev USDC leaves the vault only through `ROUTER.repay`, tip transfers to the seller and the makers of the
///      settled receivable, `fundReserve` on the wired stake vault, and the owner's `withdrawFloat`. Every
///      approval is exact and used up in the same call. Each receivable and each captured charge settles once,
///      and a receivable the wired stake vault has covered never settles (the cover already paid its lenders,
///      and the router would hand the card dollars to the seller). A lender-tip transfer that fails never blocks
///      a settlement: the share goes to the seller, or stays in the vault as revenue. This protects the tip only:
///      `ROUTER.repay` itself pushes each maker's repayment, so a maker that cannot receive USDC and is still owed
///      something makes the repayment, and so the settlement, revert.
///      The guardian can pause settlements; funding the float is never paused.
contract SettlementVault is Guarded, EIP712, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    struct Capture {
        bytes32 id;
        bytes32 chargeHash;
        uint256 priceUsdc;
        uint256 tipUsdc;
        uint64 capturedAt;
        address vault;
    }

    /// @dev The money of one settlement, worked out before any USDC moves.
    struct Split {
        uint256 due;
        uint256 repayAmount;
        uint256 feeKept;
        uint256 feeShare;
        uint256 lenderTip;
        uint256 operatorTip;
        uint256 reserveIn;
        address seller;
        bool toReserve;
    }

    bytes32 public constant CAPTURE_TYPEHASH = keccak256(
        "Capture(bytes32 id,bytes32 chargeHash,uint256 priceUsdc,uint256 tipUsdc,uint64 capturedAt,address vault)"
    );
    /// @notice How long after `capturedAt` a capture may still be settled; a signed capture cannot be kept for later.
    uint256 public constant MAX_CAPTURE_AGE = 6 hours;
    /// @notice How far `capturedAt` (the processor's clock) may run ahead of `block.timestamp`.
    uint256 public constant MAX_CAPTURE_SKEW = 120;
    /// @notice Largest tip, in bps of the price.
    uint256 public constant TIP_LIMIT_BPS = 3_000;
    /// @notice Share of the tip paid to the lenders, pro rata of their principal.
    uint256 public constant TIP_LENDER_BPS = 1_000;
    /// @notice Share of the tip paid into the loss reserve.
    uint256 public constant TIP_RESERVE_BPS = 1_000;
    uint256 private constant _BPS = 10_000;
    uint256 private constant _MAX_FEE_BPS_LIMIT = 2_000;
    uint256 private constant _TOKEN_ALREADY_ASSOCIATED_TO_ACCOUNT = 194;

    RepaymentRouter public immutable ROUTER;
    IERC20 public immutable USDC;
    ICreditFacility public immutable FACILITY;
    IReceivableRegistry public immutable REGISTRY;
    SignerSet public immutable ATTESTORS;
    VerdictRegistry public immutable VERDICTS;
    /// @notice The deployer: may call `wire` once.
    address public immutable WIRER;
    /// @notice Highest `feeBps` the owner may set, at most 2_000.
    uint256 public immutable FEE_BPS_LIMIT;
    /// @notice Share of the kept fee sent to the loss reserve, in bps.
    uint256 public immutable RESERVE_FEE_SHARE_BPS;
    /// @notice Hard ceiling for `maxPerSettle` and `maxOutstanding`.
    uint256 public immutable CAP_LIMIT;

    /// @notice Platform fee, in bps of the price.
    uint256 public feeBps;
    /// @notice Largest `priceUsdc + tipUsdc` of one settlement.
    uint256 public maxPerSettle;
    /// @notice Largest `outstanding`.
    uint256 public maxOutstanding;
    /// @notice Captured card dollars (price plus tip) the float has fronted and the platform has not topped back up.
    uint256 public outstanding;
    /// @notice Fees (and, while no stake vault is wired, reserve parts) kept in the vault.
    uint256 public revenue;
    /// @notice The loss reserve fed by settlements; set once by `wire`.
    address public stakeVault;
    mapping(bytes32 => bool) public settled;
    mapping(bytes32 => bool) public chargeUsed;
    /// @notice When the card behind receivable `id` was captured (zero: not yet noted); set by `noteCapture` or
    ///         `settle`. The stake vault treats a captured receivable like a passed one.
    mapping(bytes32 => uint64) public capturedAt;

    event FeeBpsSet(uint256 previous, uint256 feeBps);
    event MaxPerSettleSet(uint256 previous, uint256 max);
    event MaxOutstandingSet(uint256 previous, uint256 max);
    event Wired(address indexed stakeVault);
    event FloatFunded(address indexed payer, uint256 amount, bytes32 indexed ref, uint256 outstanding);
    event FloatWithdrawn(address indexed to, uint256 amount);
    /// @notice `amount` of the tip could not be sent to `to`; it went on to the seller, or stayed as revenue.
    event TipUndelivered(bytes32 indexed id, address indexed to, uint256 amount);
    /// @notice Receivable `id` was settled from captured charge `chargeHash`: `toLenders` of the price repaid the
    ///         lenders, `feeKept` stayed as the platform fee, `lenderTip` of the tip went to the lenders and
    ///         `reserveIn` to the loss reserve (or stayed as revenue while none is wired).
    event Settled(
        bytes32 indexed id,
        bytes32 indexed chargeHash,
        uint256 priceUsdc,
        uint256 tipUsdc,
        uint256 toLenders,
        uint256 feeKept,
        uint256 lenderTip,
        uint256 reserveIn
    );

    /// @notice Capture `chargeHash` of receivable `id` was recorded without moving money.
    event CaptureNoted(bytes32 indexed id, bytes32 chargeHash, uint256 priceUsdc, uint256 tipUsdc);

    error ZERO_ADDRESS();
    error ZERO_AMOUNT();
    error BAD_BPS(uint256 bps);
    error ABOVE_FEE_LIMIT(uint256 value, uint256 limit);
    error ABOVE_CAP_LIMIT(uint256 value, uint256 limit);
    error ASSOCIATION_FAILED(uint256 responseCode);
    error NOT_WIRER();
    error ALREADY_WIRED();
    error WRONG_VAULT();
    error ALREADY_SETTLED();
    error ALREADY_COVERED();
    error STALE_CAPTURE();
    error CHARGE_USED();
    error NOT_PASSED();
    error NOT_FINANCED();
    error PRICE_MISMATCH();
    error TIP_TOO_HIGH();
    error ABOVE_SETTLE_CAP();
    error ABOVE_OUTSTANDING_CAP();
    error FLOAT_TOO_LOW();
    error QUORUM_NOT_MET();

    /// @param router_ The live `RepaymentRouter`; USDC, the facility and the registry are read from it.
    /// @param attestors_ The attestor set whose quorum signs captures.
    /// @param verdicts_ The verdict registry a job must have passed in; zero for none (no verdict or dispute check).
    /// @param feeBpsLimit_ Highest platform fee the owner may set, at most 2_000 bps.
    /// @param reserveFeeShareBps_ Share of the kept fee sent to the loss reserve, at most 10_000 bps.
    /// @param capLimit_ Hard ceiling for both caps, now and after any owner change.
    /// @param feeBps_ Initial platform fee.
    /// @param maxPerSettle_ Initial `maxPerSettle`.
    /// @param maxOutstanding_ Initial `maxOutstanding`.
    /// @param owner_ The owner (the governance timelock).
    /// @param guardian_ May pause settlements; zero for none.
    constructor(
        RepaymentRouter router_,
        SignerSet attestors_,
        VerdictRegistry verdicts_,
        uint256 feeBpsLimit_,
        uint256 reserveFeeShareBps_,
        uint256 capLimit_,
        uint256 feeBps_,
        uint256 maxPerSettle_,
        uint256 maxOutstanding_,
        address owner_,
        address guardian_
    ) Guarded(owner_, guardian_) EIP712("CardSettlement", "1") {
        if (address(router_) == address(0) || address(attestors_) == address(0)) {
            revert ZERO_ADDRESS();
        }
        if (feeBpsLimit_ > _MAX_FEE_BPS_LIMIT) revert BAD_BPS(feeBpsLimit_);
        if (reserveFeeShareBps_ > _BPS) revert BAD_BPS(reserveFeeShareBps_);
        ROUTER = router_;
        USDC = router_.USDC();
        FACILITY = router_.FACILITY();
        REGISTRY = router_.REGISTRY();
        ATTESTORS = attestors_;
        VERDICTS = verdicts_;
        WIRER = msg.sender;
        FEE_BPS_LIMIT = feeBpsLimit_;
        RESERVE_FEE_SHARE_BPS = reserveFeeShareBps_;
        CAP_LIMIT = capLimit_;
        _setFeeBps(feeBps_);
        _setMaxPerSettle(maxPerSettle_);
        _setMaxOutstanding(maxOutstanding_);

        uint256 rc = IHRC719(address(USDC)).associate();
        // SUCCESS is the positive constant 22, so both casts are lossless (as in StakeVault).
        // forge-lint: disable-next-line(unsafe-typecast)
        if (rc != uint256(uint64(HederaResponseCodes.SUCCESS)) && rc != _TOKEN_ALREADY_ASSOCIATED_TO_ACCOUNT) {
            revert ASSOCIATION_FAILED(rc);
        }
    }

    // ------------------------------------------------------------------ owner

    /// @notice Sets the platform fee, at most `FEE_BPS_LIMIT`.
    function setFeeBps(uint256 feeBps_) external onlyOwner {
        _setFeeBps(feeBps_);
    }

    /// @notice Sets the largest `priceUsdc + tipUsdc` of one settlement, at most `CAP_LIMIT`.
    function setMaxPerSettle(uint256 max) external onlyOwner {
        _setMaxPerSettle(max);
    }

    /// @notice Sets the largest `outstanding`, at most `CAP_LIMIT`.
    function setMaxOutstanding(uint256 max) external onlyOwner {
        _setMaxOutstanding(max);
    }

    /// @notice Pays `amount` of the float to `to`.
    function withdrawFloat(address to, uint256 amount) external nonReentrant onlyOwner {
        if (to == address(0)) revert ZERO_ADDRESS();
        if (amount == 0) revert ZERO_AMOUNT();
        emit FloatWithdrawn(to, amount);
        USDC.safeTransfer(to, amount);
    }

    /// @notice Sets the loss reserve that settlements feed: once, by the deployer, to a non-zero address.
    function wire(address stakeVault_) external {
        if (msg.sender != WIRER) revert NOT_WIRER();
        if (stakeVault != address(0)) revert ALREADY_WIRED();
        if (stakeVault_ == address(0)) revert ZERO_ADDRESS();
        stakeVault = stakeVault_;
        emit Wired(stakeVault_);
    }

    // ------------------------------------------------------------------ float

    /// @notice Pays `amount` USDC from the caller into the float; it first reduces `outstanding` (floored at
    ///         zero). `ref` names the top-up (a card payout or a lost chargeback's id). Never paused.
    function fundFloat(uint256 amount, bytes32 ref) external nonReentrant {
        if (amount == 0) revert ZERO_AMOUNT();
        uint256 o = outstanding;
        o = amount < o ? o - amount : 0;
        outstanding = o;
        emit FloatFunded(msg.sender, amount, ref, o);
        USDC.safeTransferFrom(msg.sender, address(this), amount);
    }

    // ------------------------------------------------------------------ settle

    /// @notice Settles the captured card charge `c` against its receivable: repays the router (lenders first),
    ///         pays the tip (seller, lenders pro rata of principal, loss reserve), feeds the reserve its share of
    ///         the fee, and adds `priceUsdc + tipUsdc` to `outstanding`. The receivable must be Financed, Overdue
    ///         or Defaulted with a Pass verdict and no open dispute, not covered by the stake vault, and `priceUsdc`
    ///         must be its amount; the capture must be at most `MAX_CAPTURE_AGE` old and at most
    ///         `MAX_CAPTURE_SKEW` ahead of the block's clock. Anyone may submit an
    ///         attestor-signed capture.
    /// @dev Effects and the event first, then the external calls (repay, tip transfers, `fundReserve`).
    function settle(Capture calldata c, bytes[] calldata sigs) external nonReentrant whenNotPaused {
        _checkCapture(c);
        Split memory s = _split(c);
        if (USDC.balanceOf(address(this)) < _outflow(s)) revert FLOAT_TOO_LOW();
        if (!ATTESTORS.isQuorum(hashCapture(c), sigs)) revert QUORUM_NOT_MET();

        settled[c.id] = true;
        chargeUsed[c.chargeHash] = true;
        if (capturedAt[c.id] == 0) capturedAt[c.id] = c.capturedAt;
        outstanding += c.priceUsdc + c.tipUsdc;
        revenue += s.feeKept - s.feeShare + (s.toReserve ? 0 : s.reserveIn);
        emit Settled(
            c.id,
            c.chargeHash,
            c.priceUsdc,
            c.tipUsdc,
            s.due < s.repayAmount ? s.due : s.repayAmount,
            s.feeKept,
            s.lenderTip,
            s.reserveIn
        );

        USDC.forceApprove(address(ROUTER), s.repayAmount);
        // nonReentrant; only a lender tip that cannot be delivered anywhere touches `revenue` after this call.
        // forge-lint: disable-next-line(reentrancy-no-eth)
        ROUTER.repay(c.id, s.repayAmount);
        if (s.operatorTip != 0) USDC.safeTransfer(s.seller, s.operatorTip);
        if (s.lenderTip != 0) _payLenderTip(c.id, s.lenderTip, s.seller);
        if (s.toReserve) {
            USDC.forceApprove(stakeVault, s.reserveIn);
            IStakeReserve(stakeVault).fundReserve(s.reserveIn);
        }
    }

    /// @notice Records that the card of receivable `id` was captured, without moving money: the same attestor
    ///         quorum, freshness, verdict (Pass, undisputed, when a registry is set), state, price and tip checks as `settle`, none of its float checks. Sets
    ///         `capturedAt[id]`, which shields the operator's stake from a cover. Idempotent (a second call does
    ///         nothing); anyone may submit; never paused.
    function noteCapture(Capture calldata c, bytes[] calldata sigs) external {
        if (capturedAt[c.id] != 0) return;
        if (c.vault != address(this)) revert WRONG_VAULT();
        _checkTiming(c);
        _checkVerdict(c.id);
        _checkReceivable(c);
        if (!ATTESTORS.isQuorum(hashCapture(c), sigs)) revert QUORUM_NOT_MET();
        capturedAt[c.id] = c.capturedAt;
        emit CaptureNoted(c.id, c.chargeHash, c.priceUsdc, c.tipUsdc);
    }

    // ------------------------------------------------------------------ views

    /// @return The vault's USDC balance.
    function available() external view returns (uint256) {
        return USDC.balanceOf(address(this));
    }

    /// @notice The EIP-712 digest attestors sign for capture `c`.
    function hashCapture(Capture calldata c) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(abi.encode(CAPTURE_TYPEHASH, c.id, c.chargeHash, c.priceUsdc, c.tipUsdc, c.capturedAt, c.vault))
        );
    }

    // ------------------------------------------------------------------ internal

    function _checkCapture(Capture calldata c) private view {
        if (c.vault != address(this)) revert WRONG_VAULT();
        if (settled[c.id]) revert ALREADY_SETTLED();
        if (chargeUsed[c.chargeHash]) revert CHARGE_USED();
        address sv = stakeVault;
        if (sv != address(0) && IStakeReserve(sv).wasCovered(c.id)) revert ALREADY_COVERED();
        _checkTiming(c);
        _checkVerdict(c.id);
        _checkReceivable(c);
        uint256 total = c.priceUsdc + c.tipUsdc;
        if (total > maxPerSettle) revert ABOVE_SETTLE_CAP();
        if (outstanding + total > maxOutstanding) revert ABOVE_OUTSTANDING_CAP();
    }

    /// @dev With a verdict registry: the job must have a Pass and no open dispute. Without one: nothing.
    function _checkVerdict(bytes32 id) private view {
        if (address(VERDICTS) != address(0) && (VERDICTS.outcomeOf(id) != VERDICTS.PASS() || VERDICTS.isDisputed(id))) {
            revert NOT_PASSED();
        }
    }

    function _checkTiming(Capture calldata c) private view {
        // Six hours dwarf any timestamp drift.
        // forge-lint: disable-next-line(block-timestamp)
        if (c.capturedAt > block.timestamp + MAX_CAPTURE_SKEW || c.capturedAt + MAX_CAPTURE_AGE < block.timestamp) {
            revert STALE_CAPTURE();
        }
    }

    function _checkReceivable(Capture calldata c) private view {
        IReceivableRegistry.State st = REGISTRY.state(c.id);
        if (
            st != IReceivableRegistry.State.Financed && st != IReceivableRegistry.State.Overdue
                && st != IReceivableRegistry.State.Defaulted
        ) revert NOT_FINANCED();
        if (c.priceUsdc != REGISTRY.get(c.id).amount) revert PRICE_MISMATCH();
        if (c.tipUsdc > c.priceUsdc * TIP_LIMIT_BPS / _BPS) revert TIP_TOO_HIGH();
    }

    /// @dev `repayAmount = min(price, max(due, price - fee))`: the fee only shrinks when the lenders would
    ///      otherwise be short. The tip splits into lender, reserve and operator parts (operator takes the
    ///      rounding). `price = repayAmount + feeKept` and `tip = lenderTip + reserveTip + operatorTip` exactly.
    function _split(Capture calldata c) private view returns (Split memory s) {
        uint256 price = c.priceUsdc;
        uint256 fee = price * feeBps / _BPS;
        s.due = ROUTER.lenderDue(c.id);
        uint256 floor = price - fee;
        uint256 repay = s.due > floor ? s.due : floor;
        s.repayAmount = repay < price ? repay : price;
        s.feeKept = price - s.repayAmount;
        s.feeShare = s.feeKept * RESERVE_FEE_SHARE_BPS / _BPS;
        s.lenderTip = c.tipUsdc * TIP_LENDER_BPS / _BPS;
        uint256 reserveTip = c.tipUsdc * TIP_RESERVE_BPS / _BPS;
        s.operatorTip = c.tipUsdc - s.lenderTip - reserveTip;
        s.reserveIn = reserveTip + s.feeShare;
        s.seller = REGISTRY.get(c.id).seller;
        s.toReserve = stakeVault != address(0) && s.reserveIn != 0;
    }

    /// @dev What leaves the vault in a settlement: the repayment, both tip transfers and, when wired, the reserve.
    function _outflow(Split memory s) private pure returns (uint256) {
        return s.repayAmount + s.operatorTip + s.lenderTip + (s.toReserve ? s.reserveIn : 0);
    }

    /// @dev Splits `amount` over the receivable's makers pro rata of their original principal (floor; the last
    ///      maker takes the remainder); to `seller` when there are no makers or no principal. A share a maker
    ///      cannot receive goes to the seller; one the seller cannot receive either stays as revenue.
    function _payLenderTip(bytes32 id, uint256 amount, address seller) private {
        address[] memory makers = FACILITY.makers(id);
        uint256 n = makers.length;
        uint256[] memory principal = new uint256[](n);
        uint256 total = 0;
        for (uint256 i; i < n; ++i) {
            // The makers of one receivable: a short list the facility bounds, as the router's own loops are.
            // forge-lint: disable-next-line(calls-loop)
            principal[i] = FACILITY.position(id, makers[i]).principal;
            total += principal[i];
        }
        uint256 undelivered = 0;
        if (total == 0) {
            undelivered = amount;
        } else {
            uint256 paid = 0;
            uint256 last = n - 1;
            for (uint256 i; i < last; ++i) {
                uint256 share = amount * principal[i] / total;
                paid += share;
                undelivered += _tryPay(id, makers[i], share);
            }
            undelivered += _tryPay(id, makers[last], amount - paid);
        }
        if (undelivered != 0 && _tryPay(id, seller, undelivered) != 0) revenue += undelivered;
    }

    /// @dev Sends `amount` to `to`; returns what could not be delivered (all of it, or zero).
    function _tryPay(bytes32 id, address to, uint256 amount) private returns (uint256) {
        if (amount == 0 || USDC.trySafeTransfer(to, amount)) return 0;
        // forge-lint: disable-next-line(reentrancy-events)
        emit TipUndelivered(id, to, amount);
        return amount;
    }

    function _setFeeBps(uint256 feeBps_) private {
        if (feeBps_ > FEE_BPS_LIMIT) revert ABOVE_FEE_LIMIT(feeBps_, FEE_BPS_LIMIT);
        uint256 previous = feeBps;
        feeBps = feeBps_;
        emit FeeBpsSet(previous, feeBps_);
    }

    function _setMaxPerSettle(uint256 max) private {
        _checkCapLimit(max);
        emit MaxPerSettleSet(maxPerSettle, max);
        maxPerSettle = max;
    }

    function _setMaxOutstanding(uint256 max) private {
        _checkCapLimit(max);
        emit MaxOutstandingSet(maxOutstanding, max);
        maxOutstanding = max;
    }

    function _checkCapLimit(uint256 value) private view {
        if (value > CAP_LIMIT) revert ABOVE_CAP_LIMIT(value, CAP_LIMIT);
    }
}
