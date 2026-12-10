/**
 * The install's DDL retry, for errors that a migration wraps.
 *
 * The cloud runner reports a failed migration as a `MigrationError` whose
 * cause is the database's error (STA-295). A socket error that the install
 * retried before the ledger must stay retryable inside that wrapper.
 */
import { describe, expect, it, vi } from "vitest";
import { MigrationError } from "@starkeep/storage-adapter";
import { isTransientConnectionError, retryOnTransientDbError } from "../src/retry-on-access-denied";

function wrapped(cause: Error): MigrationError {
  return new MigrationError("FAILED", `Upgrade 0002_keys failed: ${cause.message}.`, "0002_keys", {
    cause,
  });
}

describe("a transient error inside a failed migration", () => {
  it("counts as transient by the code of its cause", () => {
    const pipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    expect(isTransientConnectionError(wrapped(pipe))).toBe(true);
  });

  it("does not count as transient when its cause is not", () => {
    const missing = Object.assign(new Error('column "x" does not exist'), { code: "42703" });
    expect(isTransientConnectionError(wrapped(missing))).toBe(false);
  });

  it("is retried, and the retry finishes the run", async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const run = retryOnTransientDbError("shared schema DDL", async () => {
        attempts++;
        if (attempts === 1) {
          throw wrapped(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
        }
        return "done";
      });
      await vi.runAllTimersAsync();
      await expect(run).resolves.toBe("done");
      expect(attempts).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
