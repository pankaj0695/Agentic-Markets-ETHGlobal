/**
 * The card service's SQLite database (`CARD_DB_FILE`, default `data/card.db`): jobs, handled webhook events and the
 * reserve ledger, through Node's built-in `node:sqlite` (no native dependency). WAL journal, `synchronous = FULL`, and
 * every multi-statement write in one transaction. On the first open of an empty database the legacy JSON files
 * (`CARD_DATA_FILE` and its sibling `reserve.json`) are imported once, in the same transaction that creates the schema;
 * they are left in place and never read again. Each imported file gets a marker beside it (`<file>.imported`, written
 * before the import commits), and any later new database beside a marker refuses to open: it would bring back state
 * that may be weeks old, and the sweep would repay and pay tips again. A corrupt database, or one written by a newer schema, refuses to open
 * with an error that names the file.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const SCHEMA_VERSION = 8;
export const MEMORY = ":memory:";

export type LegacyFiles = { jobsFile?: string; reserveFile?: string };
/** What the one-time import took from the legacy JSON files (recorded in `meta` as `legacy_import`). */
export type LegacyImport = { at: number; jobsFile?: string; reserveFile?: string; jobs: number; events: number; ledgerEntries: number };

/** Schema 2: the operators that run catalogue agents (`operators.ts`); the token is stored only as its SHA-256. */
const OPERATORS = `
CREATE TABLE operators (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  seller_address TEXT,
  identity_prefix TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'suspended')),
  token_hash TEXT,
  created_at INTEGER NOT NULL
);
`;

/** Schema 3: when an operator left the configuration (its token is then cleared); NULL while it is configured. */
const OPERATORS_REMOVED = `ALTER TABLE operators ADD COLUMN removed_at INTEGER;`;

/**
 * Schema 4: the per-agent revenue and cost ledger (`agentLedger.ts`): one row per finished job (and per lost
 * chargeback), its canonical JSON's keccak256, and the HCS message that published it once it is sent.
 */
const AGENT_LEDGER = `
CREATE TABLE agent_ledger (
  entry_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  digest TEXT NOT NULL,
  data TEXT NOT NULL CHECK (json_valid(data)),
  hcs_seq INTEGER,
  hcs_tx TEXT
);
CREATE INDEX agent_ledger_agent ON agent_ledger (agent_id, at);
`;

/** Schema 5: the reconciliation and proof-of-reserves reports (`reconcile.ts`), each with its digest and HCS message. */
const REPORTS = `
CREATE TABLE reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  digest TEXT NOT NULL,
  data TEXT NOT NULL CHECK (json_valid(data)),
  hcs_seq INTEGER,
  hcs_tx TEXT
);
CREATE INDEX reports_at ON reports (at);
`;

/**
 * Schema 6: a write-ahead marker of each HCS publication (`hcs_pending_at`, set before the message is sent), so a
 * restart after a send whose answer was lost looks for the message on the topic instead of sending it again.
 */
const HCS_PENDING = `
ALTER TABLE agent_ledger ADD COLUMN hcs_pending_at INTEGER;
ALTER TABLE reports ADD COLUMN hcs_pending_at INTEGER;
`;

/** Schema 7: the card job's money events for the HCS audit trail (`hcsEvents.ts`), once per job and event, and their publication. */
const CARD_EVENTS = `
CREATE TABLE card_events (
  key TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  type TEXT NOT NULL,
  at INTEGER NOT NULL,
  message TEXT NOT NULL CHECK (json_valid(message)),
  hcs_seq INTEGER,
  hcs_tx TEXT,
  hcs_pending_at INTEGER,
  published_at INTEGER
);
CREATE INDEX card_events_job ON card_events (job_id);
`;

/** Schema 8: the rules an operator set for its agent through `PUT /operator/agents/:id/rules` (`CustomerRules` as JSON). */
const AGENT_RULES = `
CREATE TABLE agent_rules (
  agent_id TEXT PRIMARY KEY,
  rules TEXT NOT NULL CHECK (json_valid(rules)),
  updated_at INTEGER NOT NULL
);
`;

/** Each step takes a database at version `from` to `from + 1`. */
const MIGRATIONS: { from: number; sql: string }[] = [
  { from: 1, sql: OPERATORS },
  { from: 2, sql: OPERATORS_REMOVED },
  { from: 3, sql: AGENT_LEDGER },
  { from: 4, sql: REPORTS },
  { from: 5, sql: HCS_PENDING },
  { from: 6, sql: CARD_EVENTS },
  { from: 7, sql: AGENT_RULES },
];

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  payment_intent TEXT UNIQUE,
  card_fingerprint TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  data TEXT NOT NULL CHECK (json_valid(data))
);
CREATE INDEX jobs_fingerprint_state ON jobs (card_fingerprint, state);
CREATE INDEX jobs_state ON jobs (state);
CREATE TABLE events (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE ledger_reserve (id INTEGER PRIMARY KEY CHECK (id = 1), usdc TEXT NOT NULL);
CREATE TABLE ledger_stakes (seller TEXT PRIMARY KEY, usdc TEXT NOT NULL);
CREATE TABLE ledger_lender_bonus (receivable_id TEXT PRIMARY KEY, usdc TEXT NOT NULL);
CREATE TABLE ledger_entries (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  memo TEXT NOT NULL,
  amounts TEXT NOT NULL CHECK (json_valid(amounts))
);
-- Per-memo idempotency: a reserve credit, a lender bonus or a cover applies once per memo (stake entries repeat).
CREATE UNIQUE INDEX ledger_entries_once ON ledger_entries (kind, memo) WHERE kind <> 'stake';
${OPERATORS}
${OPERATORS_REMOVED}
${AGENT_LEDGER}
${REPORTS}
${HCS_PENDING}
${CARD_EVENTS}
${AGENT_RULES}`;

/** The row of a job: indexed columns beside the whole record as JSON. */
export type JobRow = { id: string; state: string; paymentIntentId?: string; cardFingerprint?: string; createdAt: number };

export class CardDbError extends Error {
  constructor(
    readonly file: string,
    detail: string,
  ) {
    super(`card database ${file}: ${detail}`);
    this.name = "CardDbError";
  }
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class CardDb {
  /** Nesting depth of `tx`: only the outermost call begins and commits. */
  private depth = 0;

  private constructor(
    readonly sql: DatabaseSync,
    readonly file: string,
    /** Set when this open imported the legacy JSON files. */
    readonly imported: LegacyImport | undefined,
  ) {}

  /** Opens (or creates) the database; no `file` means an in-memory one. `now` is unix seconds for the import record. */
  /**
   * Opens (or creates) the database; no `file` means an in-memory one. `now` is unix seconds for the import record.
   * `migrate: false` (a tool beside the running service) refuses a new or older-schema database instead of creating or
   * migrating it, so the service is always the one that upgrades its own database.
   */
  static open(o: { file?: string; legacy?: LegacyFiles; now?: () => number; migrate?: boolean } = {}): CardDb {
    const file = o.file?.trim() ? o.file.trim() : MEMORY;
    const now = o.now ?? (() => Math.floor(Date.now() / 1000));
    if (o.migrate === false && file !== MEMORY && !existsSync(file)) throw new CardDbError(file, "does not exist: start the card service once so it creates its database");
    let sql: DatabaseSync | undefined;
    try {
      if (file !== MEMORY) mkdirSync(dirname(file), { recursive: true });
      sql = new DatabaseSync(file);
      sql.exec("PRAGMA busy_timeout = 5000");
      sql.prepare("PRAGMA journal_mode = WAL").get();
      sql.exec("PRAGMA synchronous = FULL");
      const check = sql.prepare("PRAGMA quick_check").get() as { quick_check?: string } | undefined;
      if (check?.quick_check !== "ok") throw new CardDbError(file, `integrity check failed: ${check?.quick_check ?? "no answer"}`);
      const db = new CardDb(sql, file, undefined);
      if (o.migrate === false) db.requireCurrent();
      const imported = db.prepareSchema(o.legacy ?? {}, now);
      return imported ? new CardDb(sql, file, imported) : db;
    } catch (err) {
      try {
        sql?.close();
      } catch {
        // already failing; the open error is the one to report
      }
      if (err instanceof CardDbError) throw err;
      throw new CardDbError(file, message(err));
    }
  }

  /** Runs `fn` in one transaction (nested calls join the outer one); a throw rolls everything back. */
  tx<T>(fn: () => T): T {
    if (this.depth > 0) {
      this.depth++;
      try {
        return fn();
      } finally {
        this.depth--;
      }
    }
    this.sql.exec("BEGIN IMMEDIATE");
    this.depth = 1;
    try {
      const out = fn();
      this.sql.exec("COMMIT");
      return out;
    } catch (err) {
      try {
        this.sql.exec("ROLLBACK");
      } catch {
        // A failed COMMIT (an I/O error) may already have rolled back: the original error is the one to report.
      }
      throw err;
    } finally {
      this.depth = 0;
    }
  }

  meta(key: string): string | undefined {
    const row = this.sql.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value;
  }

  setMeta(key: string, value: string): void {
    this.sql.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  close(): void {
    this.sql.close();
  }

  /** Inserts or replaces a job's row. */
  writeJob(row: JobRow, data: string, updatedAt: number): void {
    this.sql
      .prepare(
        `INSERT INTO jobs (id, state, payment_intent, card_fingerprint, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET state = excluded.state, payment_intent = excluded.payment_intent,
           card_fingerprint = excluded.card_fingerprint, updated_at = excluded.updated_at, data = excluded.data`,
      )
      .run(row.id, row.state, row.paymentIntentId ?? null, row.cardFingerprint ?? null, row.createdAt, updatedAt, data);
  }

  /**
   * An empty database gets the schema (and the legacy import) in one transaction; an existing one must be this
   * service's, at a schema version it knows.
   */
  /** Throws unless this is a card database at exactly `SCHEMA_VERSION`. */
  private requireCurrent(): void {
    const tables = (this.sql.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'").all() as { name: string }[]).length;
    const version = tables ? Number(this.meta("schema_version")) : 0;
    if (version !== SCHEMA_VERSION) {
      throw new CardDbError(this.file, `is at schema version ${version || "none"}, this tool needs ${SCHEMA_VERSION}: start the upgraded card service once so it migrates its own database (back it up first), then run this again`);
    }
  }

  private prepareSchema(legacy: LegacyFiles, now: () => number): LegacyImport | undefined {
    const tables = (this.sql.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((t) => t.name);
    if (tables.length > 0) {
      if (!tables.includes("meta")) throw new CardDbError(this.file, `not a card service database (tables: ${tables.join(", ")})`);
      const version = Number(this.meta("schema_version"));
      if (!Number.isInteger(version) || version < 1) throw new CardDbError(this.file, `no valid schema_version in meta (${this.meta("schema_version") ?? "missing"})`);
      if (version > SCHEMA_VERSION) {
        throw new CardDbError(this.file, `schema version ${version} is newer than this service's ${SCHEMA_VERSION}: run a newer card service or restore a backup`);
      }
      this.migrate(version);
      return undefined;
    }
    this.refuseReimport(legacy);
    return this.tx(() => {
      this.sql.exec(SCHEMA);
      this.setMeta("schema_version", String(SCHEMA_VERSION));
      this.setMeta("created_at", String(now()));
      const imported = this.importLegacy(legacy, now());
      if (imported) this.setMeta("legacy_import", JSON.stringify(imported));
      return imported;
    });
  }

  /** A new, empty database beside an import marker would resurrect the frozen legacy state: refused, naming both files. */
  private refuseReimport(legacy: LegacyFiles): void {
    for (const f of [legacy.jobsFile, legacy.reserveFile]) {
      if (!f || !existsSync(markerOf(f))) continue;
      let into = "another database";
      try {
        const m = JSON.parse(readFileSync(markerOf(f), "utf8")) as { database?: unknown };
        if (typeof m.database === "string") into = m.database;
      } catch {
        // an unreadable marker still marks the file as imported
      }
      throw new CardDbError(
        this.file,
        `is a new, empty database, but the legacy file ${f} was already imported into ${into} (marker ${markerOf(f)}). ` +
          `Importing it again would bring back stale jobs and ledger entries. Restore that database (or point CARD_DB_FILE at it); ` +
          `to start empty instead, move the legacy files and their markers away`,
      );
    }
  }

  /** The rules an operator set for `agentId`, or undefined when it never set any (the configuration's then apply). */
  agentRules(agentId: string): unknown {
    const row = this.sql.prepare("SELECT rules FROM agent_rules WHERE agent_id = ?").get(agentId) as { rules: string } | undefined;
    return row ? JSON.parse(row.rules) : undefined;
  }

  setAgentRules(agentId: string, rules: object, at: number): void {
    this.sql
      .prepare("INSERT INTO agent_rules (agent_id, rules, updated_at) VALUES (?, ?, ?) ON CONFLICT (agent_id) DO UPDATE SET rules = excluded.rules, updated_at = excluded.updated_at")
      .run(agentId, JSON.stringify(rules), at);
  }

  /** Brings an older schema up to `SCHEMA_VERSION`, one step per transaction. */
  private migrate(version: number): void {
    for (let v = version; v < SCHEMA_VERSION; v++) {
      const step = MIGRATIONS.find((m) => m.from === v);
      if (!step) throw new CardDbError(this.file, `no migration from schema version ${v}`);
      this.tx(() => {
        this.sql.exec(step.sql);
        this.setMeta("schema_version", String(v + 1));
      });
    }
  }

  private importLegacy(legacy: LegacyFiles, at: number): LegacyImport | undefined {
    const jobsFile = legacy.jobsFile && existsSync(legacy.jobsFile) ? legacy.jobsFile : undefined;
    const reserveFile = legacy.reserveFile && existsSync(legacy.reserveFile) ? legacy.reserveFile : undefined;
    if (!jobsFile && !reserveFile) return undefined;
    const out: LegacyImport = { at, jobs: 0, events: 0, ledgerEntries: 0, ...(jobsFile ? { jobsFile } : {}), ...(reserveFile ? { reserveFile } : {}) };
    if (jobsFile) {
      const state = readJson(jobsFile) as { jobs?: Record<string, LegacyJob>; events?: string[] };
      for (const job of Object.values(state.jobs ?? {})) {
        this.writeJob(
          { id: job.id, state: job.state, paymentIntentId: job.paymentIntentId, cardFingerprint: job.cardFingerprint, createdAt: job.createdAt },
          JSON.stringify(job),
          at,
        );
        out.jobs++;
      }
      const insert = this.sql.prepare("INSERT OR IGNORE INTO events (id, at) VALUES (?, ?)");
      for (const id of state.events ?? []) out.events += Number(insert.run(id, at).changes);
    }
    if (reserveFile) {
      const state = readJson(reserveFile) as LegacyLedger;
      this.sql.prepare("INSERT INTO ledger_reserve (id, usdc) VALUES (1, ?)").run(decimal(state.reserveUsdc ?? "0", "reserveUsdc"));
      const stake = this.sql.prepare("INSERT INTO ledger_stakes (seller, usdc) VALUES (?, ?)");
      for (const [seller, usdc] of Object.entries(state.stakes ?? {})) stake.run(seller.toLowerCase(), decimal(usdc, `stake of ${seller}`));
      const bonus = this.sql.prepare("INSERT INTO ledger_lender_bonus (receivable_id, usdc) VALUES (?, ?)");
      for (const [id, usdc] of Object.entries(state.lenderBonus ?? {})) bonus.run(id.toLowerCase(), decimal(usdc, `lender bonus of ${id}`));
      const entry = this.sql.prepare("INSERT OR IGNORE INTO ledger_entries (at, kind, memo, amounts) VALUES (?, ?, ?, ?)");
      for (const e of state.entries ?? []) out.ledgerEntries += Number(entry.run(e.at, e.kind, e.memo, JSON.stringify(e.amounts)).changes);
      this.setMeta("ledger_initialised", "1");
    }
    // Inside the transaction: a marker that cannot be written rolls the import back. A crash after the marker but
    // before the commit leaves a marker and an empty database, which then refuses to open (the safe side).
    const written: string[] = [];
    for (const f of [jobsFile, reserveFile]) {
      if (!f) continue;
      try {
        writeFileSync(markerOf(f), `${JSON.stringify({ at, database: this.file })}\n`, { flag: "wx" });
        written.push(markerOf(f));
      } catch (err) {
        for (const w of written) rmSync(w, { force: true });
        throw new Error(`the import marker ${markerOf(f)} cannot be written, so the import was rolled back: ${message(err)}`);
      }
    }
    return out;
  }
}

type LegacyJob = { id: string; state: string; paymentIntentId?: string; cardFingerprint?: string; createdAt: number };
type LegacyLedger = {
  reserveUsdc?: string;
  stakes?: Record<string, string>;
  lenderBonus?: Record<string, string>;
  entries?: { at: number; kind: string; memo: string; amounts: Record<string, string> }[];
};

/** The marker written beside a legacy file once it is imported. */
export const markerOf = (legacyFile: string): string => `${legacyFile}.imported`;

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`legacy file ${file} cannot be imported: ${message(err)}`);
  }
}

function decimal(v: unknown, what: string): string {
  if (typeof v !== "string" || !/^\d+$/.test(v)) throw new Error(`legacy ${what} is not a decimal amount: ${String(v)}`);
  return v;
}
