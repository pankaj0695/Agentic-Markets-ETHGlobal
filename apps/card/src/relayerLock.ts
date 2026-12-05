/**
 * One signing key, one transaction at a time. Every write the card service sends from a key (the stake port's and
 * governed mode's chain ports alike) holds this key's turn from preparing the transaction (which reads the nonce)
 * through its receipt, so concurrent paths (the sweep, a request's accept or dispute, a webhook's failure path, the
 * background financing) never sign two transactions with one nonce. Hedera's relay counts a nonce only once the
 * transaction reached consensus, so the turn is held until the receipt.
 */
const tails = new Map<string, Promise<void>>();

export async function withSignerTurn<T>(address: string, fn: () => Promise<T>): Promise<T> {
  const key = address.toLowerCase();
  const before = tails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = before.then(() => mine);
  tails.set(key, tail);
  await before;
  try {
    return await fn();
  } finally {
    release();
    if (tails.get(key) === tail) tails.delete(key);
  }
}
