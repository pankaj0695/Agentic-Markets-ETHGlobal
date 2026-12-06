import { loadEnv } from "@credeth/shared";
import { startMerchant } from "./server.js";

const env = loadEnv();
const port = Number(process.env.MERCHANT_PORT ?? 4021);
// MERCHANT_PUBLIC_URL: the base the catalogue lists when the merchant is served behind a public host.
const publicUrl = process.env.MERCHANT_PUBLIC_URL?.trim();
await startMerchant(env, port, publicUrl ? { publicUrl } : {});
console.log(`merchant listening on http://localhost:${port}${publicUrl ? `, public at ${publicUrl}` : ""} (payTo ${env.MERCHANT_ACCOUNT_ID}, facilitator ${env.X402_FACILITATOR_URL})`);
