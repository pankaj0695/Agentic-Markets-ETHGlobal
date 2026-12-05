/** In-memory per-client token buckets for the public routes. State is lost on restart, which only resets the limits. */

export class TokenBucket {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  /** Tokens per millisecond. */
  private readonly rate: number;
  private readonly maxTracked: number;

  /** `perMinute` tokens per client, refilled continuously; `now` is in milliseconds. */
  constructor(
    private readonly perMinute: number,
    private readonly now: () => number = Date.now,
    o: { maxTracked?: number } = {},
  ) {
    if (!(perMinute > 0)) throw new RangeError(`a rate limit needs a positive rate, got ${perMinute}`);
    this.rate = perMinute / 60_000;
    this.maxTracked = o.maxTracked ?? 10_000;
  }

  /** Takes a token for `client`: 0 when allowed, otherwise the whole seconds until the next token. */
  take(client: string): number {
    const t = this.now();
    const b = this.buckets.get(client) ?? { tokens: this.perMinute, at: t };
    b.tokens = Math.min(this.perMinute, b.tokens + (t - b.at) * this.rate);
    b.at = t;
    this.buckets.set(client, b);
    if (b.tokens >= 1) {
      b.tokens -= 1;
      this.prune(t);
      return 0;
    }
    return Math.max(1, Math.ceil((1 - b.tokens) / this.rate / 1000));
  }

  /** The number of clients tracked. */
  get size(): number {
    return this.buckets.size;
  }

  /** Bounds memory: past `maxTracked` clients, buckets that have refilled completely are dropped (they restart full). */
  private prune(t: number): void {
    if (this.buckets.size <= this.maxTracked) return;
    for (const [client, b] of this.buckets) {
      if (b.tokens + (t - b.at) * this.rate >= this.perMinute) this.buckets.delete(client);
    }
  }
}
