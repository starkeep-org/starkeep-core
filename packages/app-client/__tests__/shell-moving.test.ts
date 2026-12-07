/**
 * The moving page's steps (STA-95, F4): when it moves the waiting changes,
 * when it asks the member to sign in or try again, and when it deletes them.
 */
import { describe, expect, it, vi } from "vitest";
import { drainForMove, type DrainResult } from "../src/shell/drain.js";

const DAY = 24 * 60 * 60;
/** Seconds since the epoch, as the edge's window end. */
const NOW = 1_800_000_000;
const inside = NOW + DAY;
const past = NOW - DAY;
/** The browser's clock, in milliseconds. */
const clock = () => NOW * 1000;

/** A drain that answers `results` in turn, and records whether each call discarded. */
function drains(...results: Array<DrainResult | null>) {
  const calls: boolean[] = [];
  const drain = vi.fn(async (discardPending: boolean) => {
    calls.push(discardPending);
    return results[calls.length - 1] ?? null;
  });
  return { drain, calls };
}

const failed: DrainResult = { wiped: false, pending: 2 };
const signedOut: DrainResult = { wiped: false, pending: 2, signedOut: true };
const wiped: DrainResult = { wiped: true, pending: 0 };

describe("drainForMove", () => {
  it("leaves without a drain when no window is known", async () => {
    const { drain, calls } = drains();
    expect(await drainForMove(null, drain, clock)).toBe("leave");
    expect(calls).toEqual([]);
  });

  it("leaves when the browser remembers no member", async () => {
    const { drain, calls } = drains(null);
    expect(await drainForMove(inside, drain, clock)).toBe("leave");
    expect(calls).toEqual([false]);
  });

  it("leaves once the changes moved, without discarding (APP-LIFE-293)", async () => {
    const { drain, calls } = drains(wiped);
    expect(await drainForMove(inside, drain, clock)).toBe("leave");
    expect(calls).toEqual([false]);
  });

  it("moves the changes first, though the browser's clock puts the window behind it (APP-LIFE-293)", async () => {
    const { drain, calls } = drains(wiped);
    expect(await drainForMove(past, drain, clock)).toBe("leave");
    expect(calls).toEqual([false]);
  });

  it("offers Try again and keeps the changes after a failed round inside the window (APP-LIFE-314)", async () => {
    const { drain, calls } = drains(failed);
    expect(await drainForMove(inside, drain, clock)).toBe("try-again");
    expect(calls).toEqual([false]);
  });

  it("asks a signed-out member to sign in inside the window (APP-LIFE-315)", async () => {
    const { drain, calls } = drains(signedOut);
    expect(await drainForMove(inside, drain, clock)).toBe("sign-in");
    expect(calls).toEqual([false]);
  });

  it("discards only after a drain that keeps the changes fails past the window (APP-LIFE-317)", async () => {
    for (const first of [failed, signedOut]) {
      const { drain, calls } = drains(first, wiped);
      expect(await drainForMove(past, drain, clock)).toBe("leave");
      expect(calls).toEqual([false, true]);
    }
  });

  it("reads the clock after the first drain, which may take up to 30 seconds", async () => {
    let now = NOW;
    const drain = vi.fn(async (discard: boolean) => {
      now = NOW + 2 * DAY;
      return discard ? wiped : failed;
    });
    expect(await drainForMove(inside, drain, () => now * 1000)).toBe("leave");
    expect(drain.mock.calls.map(([d]) => d)).toEqual([false, true]);
  });

  it("offers Try again when the discarding drain fails too", async () => {
    const { drain } = drains(failed, failed);
    expect(await drainForMove(past, drain, clock)).toBe("try-again");
  });
});
