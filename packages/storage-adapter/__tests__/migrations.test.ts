/**
 * The store-agnostic migration core (STA-295, plan D1 to D3, D10): step
 * kinds, the breaking judgment, the required declaration of what a breaking
 * migration does with changes not yet synced, the ledger comparison, and the
 * messages every consumer prints.
 */
import { describe, expect, it } from "vitest";
import {
  CLOUD_STORE,
  LOCAL_STORE,
  aheadMessage,
  behindMessage,
  compareLedger,
  createdLine,
  currentLine,
  defineMigration,
  failedMessage,
  isBreaking,
  newestKnown,
  recordedLine,
  unknownLayoutMessage,
  upgradedLine,
  type LedgerRow,
  type Migration,
} from "../src/migrations/index.js";

const row = (id: string, kind: "additive" | "breaking" = "additive"): LedgerRow => ({
  id,
  kind,
  startedAt: "2026-12-09T00:00:00.000Z",
  finishedAt: "2026-12-09T00:00:01.000Z",
  build: "abc1234",
});

const additive = (id: string): Migration =>
  defineMigration({ id, steps: [{ kind: "addColumn", table: "t", column: "c", type: "TEXT" }] });
const breaking = (id: string): Migration =>
  defineMigration({
    id,
    pendingChanges: "carried",
    steps: [{ kind: "renameColumn", table: "t", from: "a", to: "b" }],
  });

describe("isBreaking", () => {
  it("judges a migration breaking when any step renames or rewrites stored data", () => {
    expect(isBreaking(additive("0002_x"))).toBe(false);
    expect(isBreaking(breaking("0002_x"))).toBe(true);
    for (const step of [
      { kind: "renameTable", from: "a", to: "b" },
      { kind: "rewriteKeyPrefix", table: "t", column: "k", key: "id", from: "a/", to: "b/" },
      { kind: "renameSchema", from: "a", to: "b" },
      { kind: "gatherAppTables", from: "a_", to: "a", via: "b" },
      { kind: "renameIndex", from: "a", to: "b" },
      { kind: "moveObjects", from: "a/", to: "b/" },
    ] as const) {
      expect(isBreaking({ id: "0003_y", steps: [step], pendingChanges: "carried" })).toBe(true);
    }
  });

  it("judges the baseline, tables, indexes, columns, backfills and grants additive", () => {
    const m = defineMigration({
      id: "0002_all",
      steps: [
        { kind: "baseline" },
        { kind: "createTable", table: "t", sql: "CREATE TABLE IF NOT EXISTS t (id TEXT)" },
        { kind: "createIndex", name: "t_c", table: "t", columns: ["c"] },
        { kind: "addColumn", table: "t", column: "c", type: "TEXT" },
        { kind: "backfill", table: "t", set: "c = 'x'", where: "c IS NULL" },
        { kind: "grant", sql: "GRANT SELECT ON t TO PUBLIC" },
      ],
    });
    expect(isBreaking(m)).toBe(false);
  });
});

describe("defineMigration", () => {
  it("refuses a breaking migration that does not state what it does with changes not yet synced (R58)", () => {
    expect(() =>
      defineMigration({ id: "0002_x", steps: [{ kind: "renameTable", from: "a", to: "b" }] }),
    ).toThrow(/0002_x changes stored data but does not declare pendingChanges/);
  });

  it("refuses a breaking migration that waits for the deploy", () => {
    expect(() =>
      defineMigration({
        id: "0002_x",
        afterDeploy: true,
        pendingChanges: "carried",
        steps: [{ kind: "renameTable", from: "a", to: "b" }],
      }),
    ).toThrow(/0002_x changes stored data, so the code that reads the result cannot serve before/);
  });

  it("accepts a breaking migration that drops named kinds of changes", () => {
    const m = defineMigration({
      id: "0002_x",
      pendingChanges: { drops: [{ kind: "label-edit", label: "label edits" }] },
      steps: [{ kind: "renameTable", from: "a", to: "b" }],
    });
    expect(m.pendingChanges).toEqual({ drops: [{ kind: "label-edit", label: "label edits" }] });
  });

  it("refuses a malformed ID", () => {
    expect(() => defineMigration({ id: "baseline", steps: [{ kind: "baseline" }] })).toThrow(
      /baseline is not a migration ID/,
    );
    expect(() =>
      defineMigration({ id: "example/0001", steps: [{ kind: "baseline" }] }),
    ).not.toThrow();
  });
});

describe("compareLedger", () => {
  const known = [additive("0001_baseline"), additive("0002_a"), breaking("0003_b")];

  it("is current when the ledger holds every known migration", () => {
    const r = compareLedger(known, [
      row("0001_baseline"),
      row("0002_a"),
      row("0003_b", "breaking"),
    ]);
    expect(r.state).toBe("current");
    expect(r.head).toBe("0003_b");
    expect(r.pending).toEqual([]);
  });

  it("is behind with the pending migrations in order", () => {
    const r = compareLedger(known, [row("0001_baseline")]);
    expect(r.state).toBe("behind");
    expect(r.pending.map((m) => m.id)).toEqual(["0002_a", "0003_b"]);
    expect(r.pendingBreaking).toBe(true);
    expect(r.head).toBe("0001_baseline");
  });

  it("is unstamped when the ledger is empty", () => {
    const r = compareLedger(known, []);
    expect(r.state).toBe("behind");
    expect(r.head).toBeNull();
    expect(r.pending).toHaveLength(3);
  });

  it("passes a store ahead by additive migrations only", () => {
    const r = compareLedger(known, [
      row("0001_baseline"),
      row("0002_a"),
      row("0003_b", "breaking"),
      row("0004_c"),
    ]);
    expect(r.state).toBe("aheadAdditive");
    expect(r.unknown.map((u) => u.id)).toEqual(["0004_c"]);
  });

  it("refuses a store ahead by any breaking migration, even when it is behind too", () => {
    const r = compareLedger(known, [row("0001_baseline"), row("0004_c", "breaking")]);
    expect(r.state).toBe("aheadBreaking");
    expect(r.unknownBreaking?.id).toBe("0004_c");
  });

  it("runs pending migrations when the store is also ahead by an additive one", () => {
    const r = compareLedger(known, [row("0001_baseline"), row("0004_c")]);
    expect(r.state).toBe("behind");
    expect(r.pending.map((m) => m.id)).toEqual(["0002_a", "0003_b"]);
  });

  it("leaves another namespace's migrations out of the comparison", () => {
    const r = compareLedger(known, [
      row("0001_baseline"),
      row("0002_a"),
      row("0003_b", "breaking"),
      row("example/0001", "breaking"),
      row("cleanup/0002_a"),
    ]);
    expect(r.state).toBe("current");
    const app = compareLedger(
      [additive("example/0001"), additive("example/0002")],
      [row("0001_baseline"), row("example/0001")],
    );
    expect(app.pending.map((m) => m.id)).toEqual(["example/0002"]);
  });

  it("reports a migration that started and never finished", () => {
    const r = compareLedger(known, [
      row("0001_baseline"),
      row("0002_a"),
      { ...row("0003_b", "breaking"), finishedAt: null },
    ]);
    expect(r.state).toBe("behind");
    expect(r.unfinished?.id).toBe("0003_b");
    expect(r.pending.map((m) => m.id)).toEqual(["0003_b"]);
  });

  it("names the newest known migration", () => {
    expect(newestKnown(known)).toBe("0003_b");
  });
});

describe("messages", () => {
  it("names the command for a store behind its code (MIGRATE-019, MIGRATE-021)", () => {
    expect(behindMessage(CLOUD_STORE, "0001_baseline", "0002_a")).toBe(
      "The cloud database is at 0001_baseline and this build needs 0002_a. Run `starkeep update --platform`.",
    );
    expect(behindMessage(CLOUD_STORE, null, "0001_baseline")).toBe(
      "The cloud database needs its first upgrade. Run `starkeep update --platform`.",
    );
  });

  it("names the unknown upgrade for a store ahead of its code (MIGRATE-012, MIGRATE-018)", () => {
    expect(aheadMessage(LOCAL_STORE, "0004_c", "this build")).toBe(
      "data.db holds upgrade 0004_c, which this build does not know. Run `starkeep update --platform`.",
    );
    expect(aheadMessage(CLOUD_STORE, "0004_c", "this checkout")).toBe(
      "The cloud database holds upgrade 0004_c, which this checkout does not know. Run `starkeep update --platform`.",
    );
  });

  it("says that an unknown layout stays unchanged (MIGRATE-005, MIGRATE-006)", () => {
    expect(unknownLayoutMessage(LOCAL_STORE)).toBe(
      "data.db matches no known Starkeep layout. Nothing was changed.",
    );
    expect(unknownLayoutMessage(CLOUD_STORE)).toBe(
      "The cloud database matches no known Starkeep layout. Nothing was changed.",
    );
  });

  it("gives the progress lines of each outcome", () => {
    expect(recordedLine(LOCAL_STORE)).toBe("data.db: recorded at 0001_baseline.");
    expect(createdLine(CLOUD_STORE, "0002_a")).toBe("Cloud database: created at 0002_a.");
    expect(upgradedLine(LOCAL_STORE, "0001_baseline", "0002_a")).toBe(
      "data.db: upgraded 0001_baseline → 0002_a.",
    );
    expect(currentLine(CLOUD_STORE, "0002_a")).toBe("Cloud database: current, 0002_a.");
    expect(failedMessage("0002_a", "disk full")).toBe("Upgrade 0002_a failed: disk full.");
  });
});
