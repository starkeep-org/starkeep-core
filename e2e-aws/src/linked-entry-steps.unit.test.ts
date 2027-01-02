import { describe, expect, it } from "vitest";
import { largestBatch, type Batch } from "./linked-entry-steps.js";

/** A database whose transactions hold at most `most` comments of 17 KiB. */
const holding = (most: number) => {
  const tried: number[] = [];
  const attempt = async (comments: number): Promise<Batch> => {
    tried.push(comments);
    const held = comments <= most;
    return {
      comments,
      valueBytes: comments * 16 * 1024,
      rowBytes: comments * 17 * 1024,
      ms: 900,
      commitMs: 300,
      ...(held ? {} : { failure: "54000: transaction size limit 10mb exceeded" }),
    };
  };
  return { tried, attempt };
};

describe("the step that deletes the longest comments in one transaction", () => {
  it("says the size and the time of a transaction that holds", async () => {
    const { tried, attempt } = holding(500);
    await expect(largestBatch(500, attempt)).resolves.toBe(
      "500 comments with 7.81 MiB of values and 8.30 MiB in their rows went in 900 ms, " +
        "of which COMMIT took 300 ms",
    );
    expect(tried).toEqual([500]);
  });

  it("fails with the numbers of each try, and names the count that holds", async () => {
    const { tried, attempt } = holding(420);
    const failure = await largestBatch(500, attempt).catch((err: Error) => err.message);
    expect(tried).toEqual([500, 450, 400]);
    expect(failure).toContain("cannot delete 500 of the longest comments. It holds 400,");
    expect(failure).toContain(
      "450 comments with 7.03 MiB of values and 7.47 MiB in their rows failed",
    );
    expect(failure).toContain("(54000: transaction size limit 10mb exceeded)");
  });

  it("says so when no try holds", async () => {
    const failure = await largestBatch(100, holding(0).attempt).catch((err: Error) => err.message);
    expect(failure).toContain("It holds fewer than 50,");
  });
});
