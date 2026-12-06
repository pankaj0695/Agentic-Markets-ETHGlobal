import type { Env } from "@credeth/shared";
import { Client, PrivateKey } from "@hiero-ledger/sdk";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  type Chain,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { retryingFetch } from "./relayRetry.js";

export const hederaTestnet: Chain = defineChain({
  id: 296,
  name: "Hedera Testnet",
  nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
  rpcUrls: { default: { http: ["https://testnet.hashio.io/api"] } },
  blockExplorers: { default: { name: "HashScan", url: "https://hashscan.io/testnet" } },
  testnet: true,
});

/** Hiero SDK client for `env.HEDERA_NETWORK`, paying with the operator (or the given ECDSA account). */
export function hieroClient(
  env: Env,
  operator: { accountId: string; privateKey: string } = {
    accountId: env.HEDERA_OPERATOR_ID,
    privateKey: env.HEDERA_OPERATOR_KEY,
  },
): Client {
  return Client.forName(env.HEDERA_NETWORK).setOperator(
    operator.accountId,
    PrivateKey.fromStringECDSA(operator.privateKey),
  );
}

/** The relay transport's per-attempt timeout, retries after the first attempt, and base retry delay (doubled per retry by viem). */
export const RELAY_TIMEOUT_MS = 60_000;
export const RELAY_RETRY_COUNT = 5;
export const RELAY_RETRY_DELAY_MS = 1_000;
/**
 * The longest one request can keep going, `eth_sendRawTransaction` included: every attempt runs to its timeout
 * (`retryingFetch`'s own retries happen inside an attempt) and viem waits 1, 2, 4, 8 and 16 s between attempts. A
 * signed transaction can reach the relay, and so Hedera, at any point in that window.
 */
export const RELAY_REQUEST_MAX_MS = (RELAY_RETRY_COUNT + 1) * RELAY_TIMEOUT_MS + RELAY_RETRY_DELAY_MS * (2 ** RELAY_RETRY_COUNT - 1);

/** viem clients on chain 296 over `env.HEDERA_JSON_RPC_URL`; a wallet client only when a key is given. */
export function evmClients(
  env: Env,
  privateKey?: Hex,
): { public: PublicClient; wallet?: WalletClient; chain: Chain } {
  const chain = hederaTestnet;
  // Hashio regularly takes longer than viem's 10 s default to answer eth_sendRawTransaction and answers 502 and
  // generic "RPC Request failed" errors now and then; both layers resend the same signed transaction (retrying a
  // response that was OK never happens), so retrying never double-sends.
  const transport = http(env.HEDERA_JSON_RPC_URL, { timeout: RELAY_TIMEOUT_MS, retryCount: RELAY_RETRY_COUNT, retryDelay: RELAY_RETRY_DELAY_MS, fetchFn: retryingFetch() });
  return {
    public: createPublicClient({ chain, transport }),
    wallet: privateKey
      ? createWalletClient({ account: privateKeyToAccount(privateKey), chain, transport })
      : undefined,
    chain,
  };
}
