/**
 * A signer's durable record of what it decided (`<ROLE>_DATA_FILE`, SQLite through `node:sqlite`): one decision per
 * question (the evaluator per receivable id, the arbiter per id and `disputedAt`, the attestor per route and id). The
 * same question gets the same signed answer back; a different one (another deliverable, other terms) is refused
 * `ALREADY_DECIDED`, so a caller cannot shop for answers by asking again. Each row holds the decision's terms (what
 * was decided, without timestamps) and the answer that was sent.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Decision = { terms: string; response: Record<string, unknown>; at: number };

type Row = { terms: string; response: string; at: number };

export class DecisionStore {
  /** The tail of each key's queue: requests for one question in this process run one after another. */
  private readonly queues = new Map<string, Promise<unknown>>();

  private constructor(private readonly db: DatabaseSync) {}

  /**
   * Runs `fn` alone for `key` in this process: concurrent requests for one question wait for the one in front, so the
   * first decides (one judging run) and the others find its decision stored.
   */
  exclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.queues.set(key, tail);
    void tail.then(() => {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    });
    return run;
  }

  /** Opens (creating it and its directory when missing) the decision file; `:memory:` only for tests. */
  static open(file: string): DecisionStore {
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;");
    db.exec("CREATE TABLE IF NOT EXISTS decisions (key TEXT PRIMARY KEY, terms TEXT NOT NULL, response TEXT NOT NULL, at INTEGER NOT NULL)");
    return new DecisionStore(db);
  }

  get(key: string): Decision | undefined {
    const row = this.db.prepare("SELECT terms, response, at FROM decisions WHERE key = ?").get(key) as Row | undefined;
    return row && { terms: row.terms, response: JSON.parse(row.response) as Record<string, unknown>, at: Number(row.at) };
  }

  /** Stores the decision unless one exists for the key; returns the decision now stored (the earlier one, if any). */
  putIfAbsent(key: string, terms: string, response: Record<string, unknown>, at: number): Decision {
    this.db.prepare("INSERT INTO decisions (key, terms, response, at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO NOTHING").run(key, terms, JSON.stringify(response), at);
    return this.get(key)!;
  }

  /** Replaces the answer of a decision with the same terms (a re-signed, fresher timestamp); false for other terms. */
  refresh(key: string, terms: string, response: Record<string, unknown>, at: number): boolean {
    const r = this.db.prepare("UPDATE decisions SET response = ?, at = ? WHERE key = ? AND terms = ?").run(JSON.stringify(response), at, key, terms);
    return Number(r.changes) === 1;
  }

  /** Replaces a decision only while it still has `oldTerms` (a stale, never-used decision giving way); false otherwise. */
  replace(key: string, oldTerms: string, terms: string, response: Record<string, unknown>, at: number): boolean {
    const r = this.db.prepare("UPDATE decisions SET terms = ?, response = ?, at = ? WHERE key = ? AND terms = ?").run(terms, JSON.stringify(response), at, key, oldTerms);
    return Number(r.changes) === 1;
  }

  /** How many decisions the record holds (logged at start). */
  count(): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM decisions").get() as { n: number }).n);
  }

  close(): void {
    this.db.close();
  }
}
