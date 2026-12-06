import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type { Address, Hex } from "viem";
import { describe, expect, it } from "vitest";
import { CardDb, CardDbError, SCHEMA_VERSION } from "./db.js";
import { LEDGER_APPLIED_SQL, ReserveLedger } from "./reserve.js";
import { JobStore } from "./store.js";

const fixture = (name: string) => fileURLToPath(new URL(`./test/fixtures/${name}`, import.meta.url));
const tempDir = () => mkdtempSync(join(tmpdir(), "card-db-"));
const seller: Address = "0x1111111111111111111111111111111111111111";
const receivable: Hex = "0x5d2c9a58e0f1d1a1d0a8f3d0f9c0f1e2d3c4b5a69788796a5b4c3d2e1f0a9b8c";

describe("CardDb", () => {
  it("creates the schema at the current version, in WAL mode with synchronous FULL", () => {
    const file = join(tempDir(), "nested", "card.db");
    const db = CardDb.open({ file, now: () => 1_800_000_000 });
    expect(db.meta("schema_version")).toBe(String(SCHEMA_VERSION));
    expect(db.meta("created_at")).toBe("1800000000");
    expect(db.imported).toBeUndefined();
    expect(db.sql.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(db.sql.prepare("PRAGMA synchronous").get()).toEqual({ synchronous: 2 });
    const tables = (db.sql.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((t) => t.name);
    expect(tables).toEqual(["agent_ledger", "agent_rules", "card_events", "events", "jobs", "ledger_entries", "ledger_lender_bonus", "ledger_reserve", "ledger_stakes", "meta", "operators", "reports"]);
    db.close();
  });

  it("migrates a schema 1 database to the current version: the operators table is added, nothing else changes", () => {
    const file = join(tempDir(), "card.db");
    const raw = new DatabaseSync(file);
    raw.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE jobs (id TEXT PRIMARY KEY, state TEXT NOT NULL, payment_intent TEXT UNIQUE, card_fingerprint TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, data TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '1');
      INSERT INTO jobs VALUES ('job_1', 'settled', NULL, NULL, 1, 1, '{"id":"job_1"}');`);
    raw.close();
    const db = CardDb.open({ file });
    expect(SCHEMA_VERSION).toBe(8);
    expect(db.meta("schema_version")).toBe("8");
    expect(db.sql.prepare("SELECT COUNT(*) AS n FROM operators").get()).toEqual({ n: 0 });
    expect(db.sql.prepare("SELECT id FROM jobs").all()).toEqual([{ id: "job_1" }]);
    db.close();
    expect(CardDb.open({ file }).meta("schema_version")).toBe("8");
  });

  it("migrates a schema 2 database: operators gain removed_at, their rows kept", () => {
    const file = join(tempDir(), "card.db");
    const raw = new DatabaseSync(file);
    raw.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE jobs (id TEXT PRIMARY KEY, state TEXT NOT NULL, payment_intent TEXT UNIQUE, card_fingerprint TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE operators (id TEXT PRIMARY KEY, name TEXT NOT NULL, seller_address TEXT, identity_prefix TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'suspended')), token_hash TEXT, created_at INTEGER NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '2');
      INSERT INTO operators VALUES ('acme', 'Acme', NULL, 'SELLER', 'suspended', NULL, 1);`);
    raw.close();
    const db = CardDb.open({ file });
    expect(db.meta("schema_version")).toBe("8");
    expect(db.sql.prepare("SELECT id, status, removed_at FROM operators").all()).toEqual([{ id: "acme", status: "suspended", removed_at: null }]);
    db.close();
  });

  it("migrates a schema 3 database: the agent_ledger and reports tables are added, the jobs kept", () => {
    const file = join(tempDir(), "card.db");
    const raw = new DatabaseSync(file);
    raw.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE jobs (id TEXT PRIMARY KEY, state TEXT NOT NULL, payment_intent TEXT UNIQUE, card_fingerprint TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, data TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '3');
      INSERT INTO jobs VALUES ('job_1', 'settled', NULL, NULL, 1, 1, '{"id":"job_1"}');`);
    raw.close();
    const db = CardDb.open({ file });
    expect(db.meta("schema_version")).toBe("8");
    expect(db.sql.prepare("SELECT COUNT(*) AS n FROM agent_ledger").get()).toEqual({ n: 0 });
    expect(db.sql.prepare("SELECT COUNT(*) AS n FROM reports").get()).toEqual({ n: 0 });
    expect(db.sql.prepare("SELECT id FROM jobs").all()).toEqual([{ id: "job_1" }]);
    db.close();
  });

  it("migrate: false (a tool beside the service) refuses a new or older database instead of creating or migrating it", () => {
    const dir = tempDir();
    expect(() => CardDb.open({ file: join(dir, "new.db"), migrate: false })).toThrow(/does not exist/);
    expect(existsSync(join(dir, "new.db"))).toBe(false);
    const file = join(dir, "old.db");
    const raw = new DatabaseSync(file);
    raw.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta (key, value) VALUES ('schema_version', '5');`);
    raw.close();
    expect(() => CardDb.open({ file, migrate: false })).toThrow(/schema version 5, this tool needs 8: start the upgraded card service/);
    const current = join(dir, "current.db");
    CardDb.open({ file: current }).close();
    expect(CardDb.open({ file: current, migrate: false }).meta("schema_version")).toBe("8");
  });

  it("serves byPaymentIntent and openByFingerprint from indexes, not scans", () => {
    const db = CardDb.open();
    const plan = (q: string, ...args: string[]) =>
      (db.sql.prepare(`EXPLAIN QUERY PLAN ${q}`).all(...args) as { detail: string }[]).map((r) => r.detail).join("; ");
    expect(plan("SELECT data FROM jobs WHERE payment_intent = ?", "pi_1")).toMatch(/USING INDEX/);
    expect(plan("SELECT data FROM jobs WHERE card_fingerprint = ? AND state IN ('held', 'financed')", "fp")).toMatch(/USING INDEX jobs_fingerprint_state/);
  });

  it("serves the ledger's per-memo lookup from the idempotency index, not a scan", () => {
    const db = CardDb.open();
    const plan = (db.sql.prepare(`EXPLAIN QUERY PLAN ${LEDGER_APPLIED_SQL}`).all("cover", "cover:job_1") as { detail: string }[]).map((r) => r.detail).join("; ");
    expect(plan).toMatch(/USING INDEX ledger_entries_once/);
  });

  it("rolls back every statement of a failed transaction", () => {
    const db = CardDb.open();
    expect(() =>
      db.tx(() => {
        db.setMeta("a", "1");
        db.tx(() => db.setMeta("b", "2"));
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(db.meta("a")).toBeUndefined();
    expect(db.meta("b")).toBeUndefined();
  });

  it("reports the original error when the transaction was already rolled back", () => {
    const db = CardDb.open();
    expect(() =>
      db.tx(() => {
        db.sql.exec("ROLLBACK"); // as a failed COMMIT can leave it
        throw new Error("the real failure");
      }),
    ).toThrow("the real failure");
    db.tx(() => db.setMeta("after", "1"));
    expect(db.meta("after")).toBe("1");
  });

  it("reopens an existing database without importing again", () => {
    const dir = tempDir();
    const file = join(dir, "card.db");
    CardDb.open({ file }).close();
    const jobsFile = join(dir, "card.json");
    copyFileSync(fixture("legacy-card.json"), jobsFile);
    const again = CardDb.open({ file, legacy: { jobsFile } });
    expect(again.imported).toBeUndefined();
    expect(new JobStore(again).list()).toEqual([]);
  });

  it("refuses a corrupt file, naming it", () => {
    const file = join(tempDir(), "card.db");
    writeFileSync(file, "this is not a database, just text that is long enough to fill a header ".repeat(20));
    expect(() => CardDb.open({ file })).toThrow(CardDbError);
    expect(() => CardDb.open({ file })).toThrow(file);
  });

  it("refuses a database written by a newer schema, naming the file", () => {
    const file = join(tempDir(), "card.db");
    CardDb.open({ file }).close();
    const raw = new DatabaseSync(file);
    raw.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(String(SCHEMA_VERSION + 1));
    raw.close();
    expect(() => CardDb.open({ file })).toThrow(new RegExp(`${file}.*schema version ${SCHEMA_VERSION + 1} is newer`));
  });

  it("refuses an SQLite file that is not the card service's", () => {
    const file = join(tempDir(), "other.db");
    const raw = new DatabaseSync(file);
    raw.exec("CREATE TABLE things (a)");
    raw.close();
    expect(() => CardDb.open({ file })).toThrow(/not a card service database/);
  });
});

describe("the one-time import of the legacy JSON files", () => {
  function legacyDir() {
    const dir = tempDir();
    const jobsFile = join(dir, "card.json");
    const reserveFile = join(dir, "reserve.json");
    copyFileSync(fixture("legacy-card.json"), jobsFile);
    copyFileSync(fixture("legacy-reserve.json"), reserveFile);
    return { dir, jobsFile, reserveFile, file: join(dir, "card.db") };
  }

  it("imports every job, event and ledger balance and entry in one go, records it in meta and leaves the files in place", () => {
    const l = legacyDir();
    const before = { jobs: readFileSync(l.jobsFile, "utf8"), reserve: readFileSync(l.reserveFile, "utf8") };
    const db = CardDb.open({ file: l.file, legacy: { jobsFile: l.jobsFile, reserveFile: l.reserveFile }, now: () => 1_800_100_000 });
    expect(db.imported).toEqual({ at: 1_800_100_000, jobsFile: l.jobsFile, reserveFile: l.reserveFile, jobs: 3, events: 3, ledgerEntries: 2 });
    expect(JSON.parse(db.meta("legacy_import")!)).toEqual(db.imported);

    const legacy = JSON.parse(before.jobs) as { jobs: Record<string, unknown> };
    const store = new JobStore(db);
    expect(store.list().sort((a, b) => a.id.localeCompare(b.id))).toEqual(Object.values(legacy.jobs));
    expect(store.byPaymentIntent("pi_2")?.id).toBe("job_0202020202020202");
    expect(store.openByFingerprint("fp_card_1").map((j) => j.id)).toEqual(["job_0202020202020202"]);
    for (const e of ["evt_1", "evt_2", "evt_3"]) expect(store.seenEvent(e)).toBe(true);

    // The seed is ignored: the imported ledger is the ledger.
    const ledger = new ReserveLedger(db, { reserveUsdc: 1n, stakes: { [seller]: 1n } });
    expect(ledger.reserve()).toBe(50_600_000n);
    expect(ledger.stakeOf(seller)).toBe(3_000_000n);
    expect(ledger.lenderBonus(receivable)).toBe(600_000n);
    expect(ledger.entries().map((e) => [e.kind, e.memo])).toEqual([
      ["reserve", "tip:job_0101010101010101"],
      ["lenderBonus", "tip:job_0101010101010101"],
    ]);
    // Per-memo idempotency carries over.
    ledger.creditReserve(600_000n, "tip:job_0101010101010101");
    expect(ledger.reserve()).toBe(50_600_000n);

    expect(readFileSync(l.jobsFile, "utf8")).toBe(before.jobs);
    expect(readFileSync(l.reserveFile, "utf8")).toBe(before.reserve);
    db.close();

    // Never read again: a later change to the JSON is not imported.
    writeFileSync(l.jobsFile, JSON.stringify({ jobs: {}, events: ["evt_new"] }));
    const reopened = CardDb.open({ file: l.file, legacy: { jobsFile: l.jobsFile, reserveFile: l.reserveFile } });
    expect(reopened.imported).toBeUndefined();
    expect(new JobStore(reopened).list()).toHaveLength(3);
    expect(new JobStore(reopened).seenEvent("evt_new")).toBe(false);
  });

  it("marks each imported file with a marker beside it, and refuses to import again into any other new database", () => {
    const l = legacyDir();
    CardDb.open({ file: l.file, legacy: { jobsFile: l.jobsFile, reserveFile: l.reserveFile }, now: () => 1_800_100_000 }).close();
    for (const f of [l.jobsFile, l.reserveFile]) {
      expect(JSON.parse(readFileSync(`${f}.imported`, "utf8"))).toEqual({ at: 1_800_100_000, database: l.file });
    }
    // The database is lost, moved or replaced: a new empty one must not bring the stale JSON back.
    for (const file of [join(l.dir, "elsewhere.db"), undefined]) {
      expect(() => CardDb.open({ ...(file ? { file } : {}), legacy: { jobsFile: l.jobsFile, reserveFile: l.reserveFile } })).toThrow(
        new RegExp(`${l.jobsFile}.*already imported into ${l.file}.*${l.jobsFile}\\.imported`),
      );
    }
    // The database that did the import opens as before.
    expect(new JobStore(CardDb.open({ file: l.file, legacy: { jobsFile: l.jobsFile, reserveFile: l.reserveFile } })).list()).toHaveLength(3);
  });

  it("rolls the import back and stops, naming the marker, when the marker cannot be written", () => {
    const l = legacyDir();
    const file = join(tempDir(), "card.db");
    chmodSync(l.dir, 0o555);
    try {
      expect(() => CardDb.open({ file, legacy: { jobsFile: l.jobsFile, reserveFile: l.reserveFile } })).toThrow(new RegExp(`${l.jobsFile}\\.imported`));
    } finally {
      chmodSync(l.dir, 0o755);
    }
    expect(existsSync(`${l.jobsFile}.imported`)).toBe(false);
    const raw = new DatabaseSync(file);
    expect(raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([]);
    raw.close();
    expect(CardDb.open({ file, legacy: { jobsFile: l.jobsFile, reserveFile: l.reserveFile } }).imported).toMatchObject({ jobs: 3 });
  });

  it("removes a marker it wrote when the next one fails, so a rolled-back import leaves no marker behind", () => {
    const l = legacyDir();
    const other = tempDir();
    const reserveFile = join(other, "reserve.json");
    copyFileSync(fixture("legacy-reserve.json"), reserveFile);
    const file = join(tempDir(), "card.db");
    chmodSync(other, 0o555);
    try {
      expect(() => CardDb.open({ file, legacy: { jobsFile: l.jobsFile, reserveFile } })).toThrow(/reserve\.json\.imported/);
    } finally {
      chmodSync(other, 0o755);
    }
    expect(existsSync(`${l.jobsFile}.imported`)).toBe(false);
  });

  it("imports only the jobs file when there is no reserve.json; the ledger is then seeded as on a first start", () => {
    const l = legacyDir();
    const db = CardDb.open({ file: l.file, legacy: { jobsFile: l.jobsFile, reserveFile: join(l.dir, "missing.json") } });
    expect(db.imported).toMatchObject({ jobs: 3, events: 3, ledgerEntries: 0 });
    expect(db.imported?.reserveFile).toBeUndefined();
    const ledger = new ReserveLedger(db, { reserveUsdc: 7n, stakes: { [seller]: 5n } });
    expect(ledger.reserve()).toBe(7n);
    expect(ledger.stakeOf(seller)).toBe(5n);
  });

  it("an unreadable legacy file aborts the open with nothing written, naming both files", () => {
    const l = legacyDir();
    writeFileSync(l.reserveFile, "{ not json");
    expect(() => CardDb.open({ file: l.file, legacy: { jobsFile: l.jobsFile, reserveFile: l.reserveFile } })).toThrow(
      new RegExp(`${l.file}.*${l.reserveFile}`),
    );
    copyFileSync(fixture("legacy-reserve.json"), l.reserveFile);
    const db = CardDb.open({ file: l.file, legacy: { jobsFile: l.jobsFile, reserveFile: l.reserveFile } });
    expect(db.imported).toMatchObject({ jobs: 3, ledgerEntries: 2 });
  });
});
