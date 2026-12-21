/**
 * Timing of a device's notice connection (STA-353, requirement R14 and plan
 * section "D9. Devices: connect, renew, reconnect").
 *
 * Every delay that spreads devices out takes a random number in [0, 1), so a
 * test passes a fixed value and production passes `Math.random`. The plan's
 * decision "Connect, renewal and reconnect timing" logs the values.
 */

/** The timing values of a notice connection, in milliseconds. */
export const NOTICE_TIMING = {
  /** The first ticket request after start-up waits a random time up to this. */
  startupJitterMs: 10_000,
  /**
   * The first reconnect after a dropped connection waits a random time up to
   * this, and each later attempt's window doubles it (R14).
   */
  firstReconnectJitterMs: 30_000,
  /** The cap on any reconnect delay. */
  reconnectCapMs: 5 * 60_000,
  /**
   * Once notices held this long, the next reconnect draws from the first
   * window again. A service that accepts each connection and soon closes it
   * therefore gets ever fewer attempts.
   */
  steadyAfterMs: 5 * 60_000,
  /** A renewal starts at least this long before the ticket ends. */
  renewalLeadMinMs: 60_000,
  /** A renewal starts at most this long before the ticket ends. */
  renewalLeadMaxMs: 180_000,
  /** The catch-up exchange runs this long after SUBACK. */
  catchUpAfterSubackMs: 3_000,
  /** A change of the channel set renews this long later. */
  channelChangeRenewalMs: 2_000,
  /** A drain that a bytes notice started gets one more drain this long later. */
  bytesTrailingDrainMs: 7_000,
  /**
   * In a burst of bytes notices, such as an import, the first held drain
   * starts this long after the previous drain, and each later one twice as
   * long, up to {@link NOTICE_TIMING.bytesBurstGapCapMs}.
   */
  bytesBurstFirstGapMs: 10_000,
  /** The longest wait between two drains of a burst: the computer's idle timer. */
  bytesBurstGapCapMs: 30_000,
  /** The cloud sends at most one bytes notice per library and channel this often. */
  bytesNoticeThrottleMs: 5_000,
  /** The MQTT keepalive: a PINGREQ this often. */
  keepaliveMs: 60_000,
} as const;

/** A random number in [0, 1). */
export type RandomSource = () => number;

/** The wait before the first ticket request after start-up. */
export function startupDelayMs(random: RandomSource): number {
  return Math.floor(random() * NOTICE_TIMING.startupJitterMs);
}

/**
 * The wait before reconnect attempt `attempt` after a failure: attempt 0 is
 * the first reconnect after a drop. Each attempt draws full jitter from a
 * window that doubles from {@link NOTICE_TIMING.firstReconnectJitterMs}
 * (30, 60, 120, 240 s), capped at {@link NOTICE_TIMING.reconnectCapMs}, so a
 * wave that a mass drop throttled spreads wider on its next try.
 */
export function reconnectDelayMs(attempt: number, random: RandomSource): number {
  const ceiling = Math.min(
    NOTICE_TIMING.reconnectCapMs,
    NOTICE_TIMING.firstReconnectJitterMs * 2 ** Math.min(Math.max(attempt, 0), 30),
  );
  return Math.floor(random() * ceiling);
}

/** How long before a ticket ends its renewal starts. */
export function renewalLeadMs(random: RandomSource): number {
  const { renewalLeadMinMs, renewalLeadMaxMs } = NOTICE_TIMING;
  return renewalLeadMinMs + Math.floor(random() * (renewalLeadMaxMs - renewalLeadMinMs));
}
