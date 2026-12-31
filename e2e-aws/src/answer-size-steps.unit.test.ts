import { describe, expect, it } from "vitest";
import { clear, expectFunctionFailed, plant, writer, type Cloud } from "./answer-size-steps.js";
import type { Sql } from "./cloud-database.js";

/** What Aurora DSQL changes in one transaction. */
const TRANSACTION_LIMIT = 10_000_000;

/** A database that counts the notes, and refuses a transaction above the limit. */
function countingCloud(noteBytes: number) {
  let notes = 0;
  const change = (rows: number) => {
    if (rows * noteBytes > TRANSACTION_LIMIT) {
      throw Object.assign(new Error("transaction size limit exceeded"), { code: "54000" });
    }
    return Array.from({ length: rows }, () => ({}));
  };
  const sql = (async (text: string, values: unknown[] = []) => {
    if (/INSERT INTO app_data.probe__probe_notes /.test(text)) {
      const stamps = values.at(-1) as string[];
      notes += stamps.length;
      return change(stamps.length);
    }
    if (/DELETE FROM app_data.probe__probe_notes /.test(text)) {
      const rows = Math.min(notes, Number(/LIMIT (\d+)/.exec(text)?.[1] ?? notes));
      notes -= rows;
      return change(rows);
    }
    return [];
  }) as Sql;
  const cloud: Cloud = {
    sub: "u",
    exchange: () => Promise.reject(new Error("no exchange")),
    database: (work) => work(sql),
  };
  return { cloud, notes: () => notes };
}

describe("the rows of the answer size steps", () => {
  it("stores and removes the longest notes within the limit of one transaction", async () => {
    const text = "z".repeat(950_000);
    const { cloud, notes } = countingCloud(text.length);
    await plant(cloud, writer("e2e"), 25, text);
    expect(notes()).toBe(25);
    await clear(cloud);
    expect(notes()).toBe(0);
  });
});

describe("the failure that the steps show before the update", () => {
  it("is the function's own, and no refused sign-in or throttle", () => {
    expect(() => expectFunctionFailed([{ status: 200 }, { status: 502 }])).not.toThrow();
    for (const status of [200, 401, 403, 429, 503]) {
      expect(() => expectFunctionFailed([{ status }])).toThrow(`status ${status}`);
    }
    expect(() => expectFunctionFailed([])).toThrow();
  });
});
