/**
 * `whenStaying` (STA-294): a page that the browser is leaving holds back what
 * would replace the member's navigation (APP-LIFE-500).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let leave: () => void;
let whenStaying: typeof import("../src/browser/leaving.js").whenStaying;
let wait: number;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  const page = new EventTarget();
  vi.stubGlobal("window", page);
  const leaving = await import("../src/browser/leaving.js");
  ({ whenStaying } = leaving);
  wait = leaving.LEAVING_WAIT_MS;
  leaving.watchLeaving();
  leave = () => void page.dispatchEvent(new Event("beforeunload"));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("whenStaying", () => {
  it("runs the action at once on a page that stays", () => {
    const action = vi.fn();
    expect(whenStaying(action)).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("holds the action on a page the browser is leaving, and runs it when the page is still there after ten seconds (APP-LIFE-500)", () => {
    const action = vi.fn();
    leave();
    vi.advanceTimersByTime(3_000);
    whenStaying(action);
    vi.advanceTimersByTime(wait - 3_100);
    expect(action).not.toHaveBeenCalled();
    vi.advanceTimersByTime(200);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("holds the action longer when the member opens another page meanwhile", () => {
    const action = vi.fn();
    leave();
    whenStaying(action);
    vi.advanceTimersByTime(wait - 1_000);
    leave();
    vi.advanceTimersByTime(wait - 100);
    expect(action).not.toHaveBeenCalled();
    vi.advanceTimersByTime(200);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("drops a held action that the caller cancels", () => {
    const action = vi.fn();
    leave();
    whenStaying(action)!();
    vi.advanceTimersByTime(2 * wait);
    expect(action).not.toHaveBeenCalled();
  });

  it("runs the action at once again after the wait, as after a download", () => {
    const action = vi.fn();
    leave();
    vi.advanceTimersByTime(wait);
    whenStaying(action);
    expect(action).toHaveBeenCalledTimes(1);
  });
});
