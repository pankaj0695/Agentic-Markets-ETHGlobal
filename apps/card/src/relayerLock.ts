/**
 * One signing key, one transaction at a time. Every write the card service sends from a key (the stake port's and
 * governed mode's chain ports alike) holds this key's turn from preparing the transaction (which reads the nonce)
 * through its receipt, so concurrent paths (the sweep, a request's accept or dispute, a webhook's failure path, the
 * background financing) never sign two transactions with one nonce. Hedera's relay counts a nonce only once the
 * transaction reached consensus, so the turn is held until the receipt.
 */
/** A set of keyed turns: for each key, one `fn` at a time, in arrival order; a throw releases the turn. */
export type KeyedTurns = (<T>(key: string, fn: () => Promise<T>) => Promise<T>) & {
  /** Whether a turn for `key` is running or queued now. */
  busy(key: string): boolean;
};

export function keyedTurns(): KeyedTurns {
  const tails = new Map<string, Promise<void>>();
  const turn = async <T,>(rawKey: string, fn: () => Promise<T>): Promise<T> => {
    const key = rawKey.toLowerCase();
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
  };
  return Object.assign(turn, { busy: (key: string) => tails.has(key.toLowerCase()) });
}

const signerTurn = keyedTurns();

export function withSignerTurn<T>(address: string, fn: () => Promise<T>): Promise<T> {
  return signerTurn(address, fn);
}
