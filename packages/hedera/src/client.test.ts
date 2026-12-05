import { describe, expect, it } from "vitest";
import { RELAY_REQUEST_MAX_MS, RELAY_RETRY_COUNT, RELAY_RETRY_DELAY_MS, RELAY_TIMEOUT_MS } from "./client.js";

describe("relay transport limits", () => {
  it("bounds how long one request can keep resending: every attempt to its timeout, plus viem's doubling delays", () => {
    expect([RELAY_TIMEOUT_MS, RELAY_RETRY_COUNT, RELAY_RETRY_DELAY_MS]).toEqual([60_000, 5, 1_000]);
    // 6 attempts of 60 s, and 1 + 2 + 4 + 8 + 16 s between them.
    expect(RELAY_REQUEST_MAX_MS).toBe(6 * 60_000 + 31_000);
  });
});
