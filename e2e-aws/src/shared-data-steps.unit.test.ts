import { describe, expect, it } from "vitest";
import type { Sql } from "./cloud-database.js";
import { clearMadeUpFiles } from "./shared-data-steps.js";

describe("the step that measures a start beside many files", () => {
  it("removes all of its rows, in transactions of at most 3,000 rows each", async () => {
    let left = 5_000;
    const sql = (async (text: string) => {
      const rows = Math.min(left, Number(/LIMIT (\d+)/.exec(text)?.[1] ?? left));
      if (rows > 3_000) {
        throw Object.assign(new Error("transaction row limit exceeded"), { code: "54000" });
      }
      left -= rows;
      return Array.from({ length: rows }, () => ({}));
    }) as Sql;
    await clearMadeUpFiles(sql);
    expect(left).toBe(0);
  });
});
