/**
 * When a channel drains after bytes notices (STA-353, owner question A171):
 * a lone notice drains at once and once more after it, and a burst of
 * notices, such as an import, drains at a slowing pace up to the computer's
 * idle timer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BytesDrainScheduler, NOTICE_TIMING } from "@starkeep/protocol-primitives";

const DRAIN_MS = 200;

function setup(drainMs = DRAIN_MS) {
  const starts: number[] = [];
  let active = true;
  const scheduler = new BytesDrainScheduler({
    drain: async () => {
      starts.push(Date.now());
      await new Promise((r) => setTimeout(r, drainMs));
    },
    active: () => active,
  });
  return {
    scheduler,
    starts,
    deactivate: () => {
      active = false;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a channel's drains after bytes notices", () => {
  it("drains at once on a lone notice, and once more a few seconds after that drain ends", async () => {
    const env = setup();
    env.scheduler.onBytesNotice();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.starts).toEqual([0]);
    await vi.advanceTimersByTimeAsync(DRAIN_MS + NOTICE_TIMING.bytesTrailingDrainMs);
    expect(env.starts).toEqual([0, DRAIN_MS + NOTICE_TIMING.bytesTrailingDrainMs]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(env.starts).toHaveLength(2);
  });

  it("starts no second drain for a notice that arrives while a drain runs", async () => {
    const env = setup(3_000);
    env.scheduler.onBytesNotice();
    await vi.advanceTimersByTimeAsync(1_000);
    env.scheduler.onBytesNotice();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(env.starts).toEqual([0]);
    // The trailing drain after the running one fetches the second notice's files.
    await vi.advanceTimersByTimeAsync(1_000 + NOTICE_TIMING.bytesTrailingDrainMs);
    expect(env.starts).toEqual([0, 3_000 + NOTICE_TIMING.bytesTrailingDrainMs]);
  });

  it("drains once more after a held drain during which a notice arrived", async () => {
    const env = setup(3_000);
    env.scheduler.onBytesNotice();
    await vi.advanceTimersByTimeAsync(4_000);
    // A notice before the trailing drain holds the next drain until 10 s,
    // more than the cloud's throttle window after this notice.
    env.scheduler.onBytesNotice();
    await vi.advanceTimersByTimeAsync(7_000);
    expect(env.starts).toEqual([0, NOTICE_TIMING.bytesBurstFirstGapMs]);
    // A notice while the held drain runs: its held-back files may land after
    // that drain read the cloud, so a trailing drain follows.
    env.scheduler.onBytesNotice();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(env.starts).toEqual([
      0,
      NOTICE_TIMING.bytesBurstFirstGapMs,
      NOTICE_TIMING.bytesBurstFirstGapMs + 3_000 + NOTICE_TIMING.bytesTrailingDrainMs,
    ]);
  });

  it("holds the drains of a burst, each twice as far apart up to the idle timer", async () => {
    const env = setup();
    // An import: the cloud's throttle sends a notice every five seconds for
    // five minutes.
    for (let t = 0; t < 300_000; t += 5_000) {
      env.scheduler.onBytesNotice();
      await vi.advanceTimersByTimeAsync(5_000);
    }
    const gaps = env.starts.slice(1).map((at, i) => at - env.starts[i]!);
    expect(gaps.slice(0, 3)).toEqual([10_000, 20_000, 30_000]);
    for (const gap of gaps) expect(gap).toBeLessThanOrEqual(NOTICE_TIMING.bytesBurstGapCapMs);
    // Sixty notices, about a dozen drains.
    expect(env.starts.length).toBeLessThanOrEqual(12);
  });

  it("starts no second drain at once for a notice that arrives while the trailing drain runs", async () => {
    const env = setup(3_000);
    env.scheduler.onBytesNotice();
    const trailingAt = 3_000 + NOTICE_TIMING.bytesTrailingDrainMs;
    await vi.advanceTimersByTimeAsync(trailingAt);
    expect(env.starts).toEqual([0, trailingAt]);
    await vi.advanceTimersByTimeAsync(1_000);
    env.scheduler.onBytesNotice();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(env.starts).toEqual([0, trailingAt]);
    // The notice's file may have landed after the trailing drain read the
    // cloud, so a held drain follows, a burst's first gap after that drain.
    await vi.advanceTimersByTimeAsync(NOTICE_TIMING.bytesBurstFirstGapMs);
    expect(env.starts).toEqual([0, trailingAt, trailingAt + NOTICE_TIMING.bytesBurstFirstGapMs]);
  });

  it("damps an import whose files land ten seconds apart, slower than the trailing drain", async () => {
    const env = setup();
    // A slow upload: the cloud sends a notice every ten seconds for five
    // minutes, each after the trailing drain of the one before.
    for (let t = 0; t < 300_000; t += 10_000) {
      env.scheduler.onBytesNotice();
      await vi.advanceTimersByTimeAsync(10_000);
    }
    // Thirty notices, at most about two drains per idle period rather than
    // two per notice.
    expect(env.starts.length).toBeLessThanOrEqual(20);
    const gaps = env.starts.slice(1).map((at, i) => at - env.starts[i]!);
    for (const gap of gaps) expect(gap).toBeLessThanOrEqual(NOTICE_TIMING.bytesBurstGapCapMs);
  });

  it("drains after the last notice of a burst, so no file waits for another notice", async () => {
    const env = setup();
    let last = 0;
    for (let t = 0; t < 120_000; t += 5_000) {
      last = Date.now();
      env.scheduler.onBytesNotice();
      await vi.advanceTimersByTimeAsync(5_000);
    }
    await vi.advanceTimersByTimeAsync(120_000);
    const final = env.starts.at(-1)!;
    // The cloud holds back the notices of files that land within five seconds
    // after a notice it sent; the final drain starts after those files landed.
    expect(final).toBeGreaterThan(last + 5_000);
    expect(final - last).toBeLessThanOrEqual(
      NOTICE_TIMING.bytesBurstGapCapMs + DRAIN_MS + NOTICE_TIMING.bytesTrailingDrainMs,
    );
  });

  it("starts no drain that can fetch nothing new, at notice paces from 5 to 40 seconds", async () => {
    for (const paceMs of [5_000, 10_000, 20_000, 31_000, 40_000]) {
      vi.setSystemTime(0);
      const env = setup();
      const notices: number[] = [];
      for (let t = 0; t < 600_000; t += paceMs) {
        notices.push(Date.now());
        env.scheduler.onBytesNotice();
        await vi.advanceTimersByTimeAsync(paceMs);
      }
      await vi.advanceTimersByTimeAsync(120_000);
      const last = notices.at(-1)!;
      const final = env.starts.at(-1)!;
      // Every drain follows a notice that arrived since the previous drain
      // started, or less than the cloud's throttle window before that start:
      // the cloud held back the notices of that notice's later files, which
      // may have landed after the previous drain started.
      env.starts.slice(1).forEach((at, i) => {
        const previous = env.starts[i]!;
        expect(
          notices.some((n) => n >= previous - NOTICE_TIMING.bytesNoticeThrottleMs && n <= at),
          `pace ${paceMs} ms, drain at ${at} ms`,
        ).toBe(true);
      });
      // SYNC-423: the final drain starts after the cloud's throttle window of
      // the last notice closed.
      expect(final, `pace ${paceMs} ms`).toBeGreaterThan(
        last + NOTICE_TIMING.bytesNoticeThrottleMs,
      );
      expect(final - last, `pace ${paceMs} ms`).toBeLessThanOrEqual(
        NOTICE_TIMING.bytesBurstGapCapMs + DRAIN_MS + NOTICE_TIMING.bytesTrailingDrainMs,
      );
    }
  });

  it("drains at once again on the first notice after a quiet spell", async () => {
    const env = setup();
    for (let t = 0; t < 30_000; t += 5_000) {
      env.scheduler.onBytesNotice();
      await vi.advanceTimersByTimeAsync(5_000);
    }
    await vi.advanceTimersByTimeAsync(120_000);
    const before = env.starts.length;
    const at = Date.now();
    env.scheduler.onBytesNotice();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.starts).toHaveLength(before + 1);
    expect(env.starts.at(-1)).toBe(at);
  });

  it("drains nothing more once the channel stops", async () => {
    const env = setup();
    env.scheduler.onBytesNotice();
    await vi.advanceTimersByTimeAsync(1_000);
    env.scheduler.onBytesNotice();
    env.deactivate();
    env.scheduler.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(env.starts).toEqual([0]);
  });

  it("keeps the burst's pace when the device's clock goes back an hour", async () => {
    vi.setSystemTime(3_600_000);
    const drains: number[] = [];
    const startedAt = performance.now();
    const scheduler = new BytesDrainScheduler({
      drain: async () => void drains.push(performance.now() - startedAt),
      active: () => true,
    });
    scheduler.onBytesNotice();
    await vi.advanceTimersByTimeAsync(2_000);
    vi.setSystemTime(0);
    scheduler.onBytesNotice();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(drains).toEqual([0, NOTICE_TIMING.bytesBurstFirstGapMs]);
  });
});
