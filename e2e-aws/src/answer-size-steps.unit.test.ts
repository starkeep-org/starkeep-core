import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_REQUEST_BYTES } from "../../packages/sync-engine/src/answer-size.js";
import {
  clear,
  expectFunctionFailed,
  expectNothingLost,
  expectSentWithinGoals,
  expectSteadyMemory,
  expectTooLarge,
  plant,
  stepsToTheEnd,
  writer,
  type Cloud,
} from "./answer-size-steps.js";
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

describe("the requests of a computer that sends long rows", () => {
  const request = {
    status: 200,
    ms: 1_000,
    bytes: 200,
    sent: 400,
    sentBytes: MAX_REQUEST_BYTES - 100,
  };

  it("pass within the limit and the time, and fail above either", () => {
    expect(() => expectSentWithinGoals([request])).not.toThrow();
    for (const [broken, reason] of [
      [{ sentBytes: MAX_REQUEST_BYTES + 100 }, "bytes of rows"],
      [{ ms: 20_001 }, "took 20001 ms"],
      [{ status: 413 }, "413"],
      [{ sent: 0, sentBytes: 0 }, "no request carried a row"],
    ] as const) {
      expect(() => expectSentWithinGoals([{ ...request, ...broken }])).toThrow(reason);
    }
  });

  it("count as too large only by the status 413", () => {
    expect(() => expectTooLarge([{ status: 200 }, { status: 413 }])).not.toThrow();
    for (const status of [200, 401, 403, 429, 500, 502, 503]) {
      expect(() => expectTooLarge([{ status }])).toThrow();
    }
  });
});

describe("the memory under a load", () => {
  const uses = (count: number, mb: (i: number) => number, container = "a") =>
    Array.from({ length: count }, (_, i) => ({ mb: mb(i), container }));

  it("passes at any height once it stands still", () => {
    expect(() => expectSteadyMemory(uses(60, (i) => Math.min(250, 200 + 2 * i)))).not.toThrow();
  });

  it("fails when it rises in the second half, also with the last request alone", () => {
    expect(() => expectSteadyMemory(uses(60, (i) => 180 + i))).toThrow("rose from 209 to 239 MB");
    expect(() => expectSteadyMemory(uses(60, (i) => (i === 59 ? 201 : 200)))).toThrow("rose from");
  });

  it("fails when the function ended, although the memory stands still", () => {
    const ended = { mb: 200, container: "b", failure: "Runtime.OutOfMemory" };
    expect(() => expectSteadyMemory([...uses(60, () => 200), ended])).toThrow("OutOfMemory");
  });

  it("fails with fewer than 60 requests on one container", () => {
    for (const few of [
      [],
      uses(59, () => 200),
      [...uses(40, () => 200), ...uses(40, () => 200, "b")],
      [...uses(59, () => 200), undefined],
    ]) {
      expect(() => expectSteadyMemory(few)).toThrow("the check needs 60");
    }
  });
});

describe("the entries of a computer of the last release", () => {
  it("count as lost when the computer or the cloud lacks one, and not while they wait", () => {
    const whole = { added: 70, sentWhole: 70, arrived: 70, kept: 70 };
    expect(() => expectNothingLost(whole)).not.toThrow();
    expect(() => expectNothingLost({ ...whole, sentWhole: 60, arrived: 63 })).not.toThrow();
    expect(() => expectNothingLost({ ...whole, arrived: 69 })).toThrow("holds 69 of 70 sent");
    expect(() => expectNothingLost({ ...whole, kept: 69 })).toThrow("holds 69 of 70 entries");
  });
});

describe("the steps of a phase that runs to its end", () => {
  afterEach(() => vi.restoreAllMocks());

  it("all run after a failure, and the end names each one that failed", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const ran: string[] = [];
    const { step, end } = stepsToTheEnd();
    for (const name of ["memory", "arrival", "units"]) {
      await step(name, async () => {
        ran.push(name);
        if (name !== "arrival") throw new Error(name);
      });
    }
    expect(ran).toEqual(["memory", "arrival", "units"]);
    expect(end).toThrow("2 steps failed: memory; units");
  });

  it("end without an error when each step passed", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { step, end } = stepsToTheEnd();
    await step("arrival", async () => {});
    expect(end).not.toThrow();
  });
});
