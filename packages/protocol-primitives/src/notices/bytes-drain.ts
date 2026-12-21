/**
 * When a channel drains after bytes notices (STA-353, plan sections "D10. The
 * computer" and "D11. The browser offline copy", and owner question A171).
 * A computer runs one scheduler per channel; a browser copy runs one for its
 * rounds, which cover both its channels.
 *
 * The cloud sends at most one bytes notice per channel every five seconds and
 * one instance, so an import of many files sends a notice every few seconds
 * for as long as it runs. Each notice used to start a drain at once, so every
 * connected computer exchanged about every five seconds during an import,
 * against every 30 seconds without notices. The scheduler damps that:
 *
 * - A lone bytes notice drains at once, and once more a few seconds after that
 *   drain ends. The second drain fetches the files whose notices the cloud's
 *   throttle held back.
 * - A bytes notice that arrives while a bytes drain is still to come or still
 *   running starts nothing: that drain, or the trailing drain after it, fetches
 *   the notice's files too.
 * - A bytes notice that arrives before the trailing drain ends, or less than
 *   30 seconds after the previous drain started, marks a burst. A pending
 *   trailing drain gives way to a held drain, and each held drain of the burst
 *   starts twice as long after the previous drain's start, the trailing
 *   drain's included, from 10 seconds up to 30 seconds, the computer's idle
 *   timer. An import therefore never reaches a computer later than it would
 *   without notices.
 * - A drain that starts more than the cloud's throttle window after the last
 *   notice gets no trailing drain: the files whose notices the cloud held back
 *   landed before that drain started. An import whose files land 10 or
 *   20 seconds apart therefore drains about once per idle period, and every
 *   drain but a burst's final one follows a notice since the previous drain.
 *
 * No file whose notice the cloud held back waits for the next catch-up
 * exchange: the cloud holds back only the notices of files whose events reach
 * its throttle less than five seconds after a notice it sent, each such file
 * landed before its event, and the drain or trailing drain that follows each
 * notice starts more than five seconds after the last notice. A file whose
 * event or notice the cloud drops waits for a later drain or that catch-up.
 */
import { NOTICE_TIMING } from "./backoff.js";

export interface BytesDrainSchedulerOptions {
  /** Runs the channel's drain, and resolves once that drain has ended. */
  readonly drain: () => Promise<void>;
  /** False while the channel is stopped or sync is paused. */
  readonly active: () => boolean;
  /** A clock that never goes back, in milliseconds; `performance.now` unless a test passes its own. */
  readonly now?: () => number;
}

export class BytesDrainScheduler {
  private heldTimer: ReturnType<typeof setTimeout> | null = null;
  private trailingTimer: ReturnType<typeof setTimeout> | null = null;
  private draining = false;
  private trailingDraining = false;
  private lastStartMs = Number.NEGATIVE_INFINITY;
  private lastNoticeMs = Number.NEGATIVE_INFINITY;
  /** The wait between drains of the current burst, or 0 outside a burst. */
  private gapMs = 0;
  private readonly now: () => number;

  constructor(private readonly options: BytesDrainSchedulerOptions) {
    // The device's wall clock can go back, which would hold a burst's next
    // drain for as long as the clock went back.
    this.now = options.now ?? (() => performance.now());
  }

  /** A bytes notice arrived on the channel. */
  onBytesNotice(): void {
    if (!this.options.active()) return;
    this.lastNoticeMs = this.now();
    if (this.heldTimer !== null || this.draining) return;
    const inBurst =
      this.trailingTimer !== null ||
      this.trailingDraining ||
      this.now() - this.lastStartMs < NOTICE_TIMING.bytesBurstGapCapMs;
    if (inBurst) {
      if (this.trailingTimer !== null) clearTimeout(this.trailingTimer);
      this.trailingTimer = null;
      this.gapMs =
        this.gapMs === 0
          ? NOTICE_TIMING.bytesBurstFirstGapMs
          : Math.min(this.gapMs * 2, NOTICE_TIMING.bytesBurstGapCapMs);
      const waitMs = Math.max(0, this.lastStartMs + this.gapMs - this.now());
      this.heldTimer = setTimeout(() => {
        this.heldTimer = null;
        void this.run();
      }, waitMs);
      return;
    }
    this.gapMs = 0;
    void this.run();
  }

  /** Clears every timer, for a stopped channel or a paused sync. */
  stop(): void {
    if (this.heldTimer) clearTimeout(this.heldTimer);
    if (this.trailingTimer) clearTimeout(this.trailingTimer);
    this.heldTimer = null;
    this.trailingTimer = null;
    this.gapMs = 0;
  }

  private async run(): Promise<void> {
    if (!this.options.active()) return;
    this.draining = true;
    const startMs = this.now();
    this.lastStartMs = startMs;
    try {
      await this.options.drain();
    } catch {
      // The drain records its own error and backs off on the channel's timer.
    } finally {
      this.draining = false;
    }
    if (!this.options.active() || this.heldTimer !== null) return;
    // The cloud holds back the notices of files whose events reach its
    // throttle less than its window after a notice it sent, each such file
    // landed before its event, and the computer receives that notice after the
    // cloud sent it. A drain that started more than the window after the last
    // notice has already fetched those files.
    if (startMs - this.lastNoticeMs > NOTICE_TIMING.bytesNoticeThrottleMs) return;
    this.trailingTimer = setTimeout(() => {
      this.trailingTimer = null;
      if (!this.options.active()) return;
      this.trailingDraining = true;
      this.lastStartMs = this.now();
      void this.options
        .drain()
        .catch(() => undefined)
        .finally(() => {
          this.trailingDraining = false;
        });
    }, NOTICE_TIMING.bytesTrailingDrainMs);
  }
}
