export const ERROR_CODES = [
  "DUPLICATE_RECEIVABLE",
  "BAD_BUYER_SIG",
  "WRONG_PAYEE",
  "BAD_NONCE",
  "TERM_INELIGIBLE",
  "KYA_FAIL",
  "SELF_DEALING",
  "NOT_CONFIRMED",
  "BORROWING_BASE_EXCEEDED",
  "NOT_CHEAPEST_FIRST",
  "AGENT_BUDGET_EXCEEDED",
  "TX_LIMIT_EXCEEDED",
  "DAILY_LIMIT_EXCEEDED",
  "MERCHANT_NOT_ALLOWED",
  "GLOBAL_CREDIT_LIMIT_EXCEEDED",
  "RESERVATION_EXPIRED",
  "FACILITY_NOT_ACTIVE",
  "PAUSED",
  "INSUFFICIENT_SCOPE",
  "KYA_LEVEL_TOO_LOW",
  /** Auth server: the assertion's UAID is not the one `KYARegistry` holds for the agent. */
  "UAID_MISMATCH",
  "BAD_CURRENCY",
  "BAD_STATE",
  "FILL_MISMATCH",
  "SCHEDULE_FAILED",
  "RCN_TRANSFER_RESTRICTED",
  "SELLER_NOT_FUNDED_BY_LENDER",
  "LENDER_RESERVE_TOO_LOW",
  "NOT_PARTY",
  "WALLET_BUSY",
  "BUDGET_BELOW_USED",
  "BUDGETS_EXCEED_FUNDED",
  "RESERVATION_EXISTS",
  "RESERVATION_NOT_OPEN",
  "NOT_DUE",
  "NOT_FINANCED",
  "ZERO_AMOUNT",
  /** CredETH: a lender's hold blocks new spend reservations on the facility. */
  "FACILITY_ON_HOLD",
  /** CredETH: only a lender with a position in the facility (or the lender that placed it) may place or release a hold. */
  "HOLD_NOT_ALLOWED",
  /** CredETH: the credit officer's action broke its mandate. */
  "OFFICER_POLICY_REJECTED",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

const codes: ReadonlySet<string> = new Set(ERROR_CODES);

export function isErrorCode(s: string): s is ErrorCode {
  return codes.has(s);
}
