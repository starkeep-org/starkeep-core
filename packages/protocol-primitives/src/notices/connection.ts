/**
 * A device's notice connection (STA-353).
 *
 * While a device's owner runs it, the connection holds one MQTT subscription
 * per synced channel through AWS IoT Core. It reads the cloud's offer from
 * the deployment settings when its owner can, asks the ticket route for a
 * ticket naming the device's channels, connects with the ticket as the
 * password, and subscribes to the channels the ticket names. A computer reads
 * the settings first. A browser copy cannot read them, so the ticket route's
 * answer alone tells it whether the cloud offers notices.
 *
 * - Every connect runs one catch-up exchange per channel three seconds after
 *   SUBACK, so a change committed before the subscription held is not lost.
 * - A renewal starts a random 60 to 180 seconds before the ticket ends. It
 *   opens the new connection with a new client id, subscribes, runs the
 *   catch-up, and only then closes the old connection, so no notice falls
 *   between the two.
 * - A failure (unreadable settings, a refused or throttled ticket request, a
 *   refused CONNECT, a closed socket) waits a jittered, growing delay before
 *   the next attempt. Meanwhile the channels the connection covered
 *   fall back to the owner's timer. The delay grows until notices held for
 *   five minutes, so a service that accepts each connection and soon closes
 *   it is asked ever less often.
 * - A cloud that offers no notices, or answers the ticket route with no
 *   ticket, is asked again every fifteen minutes, so an updated cloud's
 *   notices reach the device without a restart (SYNC-407).
 *
 * The connection decides nothing about sync itself: it reports which
 * channels it covers, each notice and each catch-up to its owner, such as a
 * computer's sync supervisor or a browser copy's leader tab.
 */
import { NOTICE_TIMING, reconnectDelayMs, renewalLeadMs, startupDelayMs } from "./backoff.js";
import type { RandomSource } from "./backoff.js";
import { NoticeSubscriber, type WebSocketFactory } from "./mqtt.js";
import { parseChangeNotice, type ReceivedChangeNotice } from "./notice.js";
import {
  TICKET_LIFETIME_SECONDS,
  noticeConnectUsername,
  readNoticeTicketPayload,
  type PushSettings,
  type PushTicketResponse,
} from "./ticket.js";
import { noticeChannelOfTopic, noticeTopic } from "./topics.js";

/** How often a device asks again whether a cloud without notices offers them now. */
export const NOTICE_OFFER_RECHECK_MS = TICKET_LIFETIME_SECONDS * 1000;

/** What the connection needs from the cloud and from its owner. */
export interface NoticeConnectionOptions {
  /**
   * The settings' `push` block, or null when the cloud offers no notices.
   * Throws when the cloud cannot answer. Left out, as a browser copy does,
   * the ticket route's answer alone tells whether the cloud offers notices.
   */
  readPushSettings?(): Promise<PushSettings | null>;
  /**
   * A ticket naming `channels`, or null when the cloud offers no notices, as
   * its 404 says. Throws on any other failure.
   */
  requestTicket(channels: string[]): Promise<PushTicketResponse | null>;
  /** The channel ids the device syncs now. */
  channels(): string[];
  /** A notice arrived on a channel. */
  onNotice(channelId: string, notice: ReceivedChangeNotice): void;
  /** Run one catch-up exchange on each of these channels. */
  onCatchUp(channelIds: string[]): void;
  /** The channels a working connection covers now; empty when none does. */
  onCoverage(channelIds: string[]): void;
  createSocket?: WebSocketFactory;
  /** The broker's address for an endpoint; `wss://<endpoint>/mqtt` unless a test runs its own broker. */
  brokerUrl?: (endpoint: string) => string;
  random?: RandomSource;
  log?: (line: string) => void;
}

interface Live {
  subscriber: NoticeSubscriber;
  prefix: string;
  libraryId: string;
  channels: string[];
}

/** One connect or renewal in progress, with its subscriber once it connects. */
interface Attempt {
  subscriber: NoticeSubscriber | null;
}

/**
 * The 16 random hexadecimal characters that end every connection's client
 * id. An MQTT 3.1.1 broker closes a connection when another connects with
 * its client id (section 3.1.4 of the standard), so every tab, app and
 * renewal draws its own.
 */
function clientIdSuffix(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * How long a ticket lives from its issue, in milliseconds. The cloud's clock
 * wrote both times, so a device whose own clock is wrong reads the same life.
 * Times that make no life count as {@link TICKET_LIFETIME_SECONDS}, the
 * longest a ticket lives.
 */
function ticketLifeMs(ticket: Pick<PushTicketResponse, "iat" | "exp">): number {
  const seconds = ticket.exp - ticket.iat;
  return (
    (seconds > 0 && seconds < TICKET_LIFETIME_SECONDS ? seconds : TICKET_LIFETIME_SECONDS) * 1000
  );
}

export class NoticeConnection {
  private readonly random: RandomSource;
  private readonly log: (line: string) => void;
  private stopped = true;
  private live: Live | null = null;
  private attemptTimer: ReturnType<typeof setTimeout> | null = null;
  /** Failures and drops since notices last held for `steadyAfterMs`. */
  private failures = 0;
  private steadyTimer: ReturnType<typeof setTimeout> | null = null;
  /** The attempt in progress. A stop clears it, and an attempt that is not this one is void. */
  private current: Attempt | null = null;
  /** Set while an attempt runs, so a channel change during it renews once more after. */
  private renewAgain = false;
  private coverage: string[] = [];
  /**
   * Connections a renewal replaced, open until the new connection's catch-up
   * runs. They still deliver notices, so a stop closes them too.
   */
  private readonly retiring = new Set<NoticeSubscriber>();

  constructor(private readonly options: NoticeConnectionOptions) {
    this.random = options.random ?? Math.random;
    this.log = options.log ?? ((line) => console.log(line));
  }

  /** Starts after a random delay of up to ten seconds, so devices that start together spread out. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.failures = 0;
    this.schedule(startupDelayMs(this.random));
  }

  /**
   * Closes the connection and cancels every timer; the channels return to
   * their timers. An attempt in progress becomes void: its socket closes, and
   * a ticket it still waits for opens nothing, even after the next start.
   */
  stop(): void {
    this.stopped = true;
    this.clearAttempt();
    this.clearSteady();
    const current = this.current;
    this.current = null;
    current?.subscriber?.close();
    const live = this.live;
    this.live = null;
    live?.subscriber.close();
    for (const subscriber of this.retiring) subscriber.close();
    this.retiring.clear();
    this.setCoverage([]);
  }

  /** The device's channel set changed: renew soon, so a new channel waits at most a few seconds. */
  channelsChanged(): void {
    if (this.stopped) return;
    if (this.current !== null) {
      this.renewAgain = true;
      return;
    }
    // A pending backoff after a failure keeps its delay; the next attempt
    // takes the new channel set anyway.
    if (this.live === null && this.failures > 0) return;
    this.schedule(NOTICE_TIMING.channelChangeRenewalMs);
  }

  private schedule(delayMs: number): void {
    this.clearAttempt();
    this.attemptTimer = setTimeout(() => {
      this.attemptTimer = null;
      void this.attempt();
    }, delayMs);
  }

  private clearAttempt(): void {
    if (this.attemptTimer !== null) clearTimeout(this.attemptTimer);
    this.attemptTimer = null;
  }

  private clearSteady(): void {
    if (this.steadyTimer !== null) clearTimeout(this.steadyTimer);
    this.steadyTimer = null;
  }

  private setCoverage(channels: string[]): void {
    const same =
      channels.length === this.coverage.length && channels.every((c, i) => c === this.coverage[i]);
    if (same) return;
    this.coverage = [...channels];
    this.options.onCoverage([...channels]);
  }

  /** One connect or renewal. Never throws. */
  private async attempt(): Promise<void> {
    if (this.stopped || this.current !== null) return;
    const attempt: Attempt = { subscriber: null };
    this.current = attempt;
    const voided = () => this.current !== attempt;
    this.renewAgain = false;
    let next: Live | null = null;
    try {
      const settings = this.options.readPushSettings
        ? await this.options.readPushSettings()
        : undefined;
      if (voided()) return;
      const ticket =
        settings === null ? null : await this.options.requestTicket(this.options.channels());
      if (voided()) return;
      if (ticket === null) {
        // No offer: the timers carry every channel, and the device asks again later.
        this.dropLive();
        this.failures = 0;
        this.schedule(NOTICE_OFFER_RECHECK_MS);
        return;
      }
      const payload = readNoticeTicketPayload(ticket.ticket);
      if (payload === null) throw new Error("the cloud answered an unreadable ticket");
      const channels = ticket.channels.filter((c) => payload.ch.includes(c));
      const subscriber: NoticeSubscriber = new NoticeSubscriber({
        url: (this.options.brokerUrl ?? ((host) => `wss://${host}/mqtt`))(ticket.endpoint),
        clientId: ticket.clientIdPrefix + clientIdSuffix(),
        username: noticeConnectUsername(ticket.authorizer),
        password: ticket.ticket,
        onNotice: (topic, body) => this.deliver(subscriber, topic, body),
        onClose: (reason) => this.closed(subscriber, reason),
        ...(this.options.createSocket ? { createSocket: this.options.createSocket } : {}),
      });
      attempt.subscriber = subscriber;
      next = { subscriber, prefix: payload.p, libraryId: payload.lib, channels };
      await subscriber.connect();
      const granted = await subscriber.subscribe(
        channels.map((c) => noticeTopic(payload.p, payload.lib, c)),
      );
      if (voided()) return;
      if (granted.some((code) => code >= 0x80)) throw new Error("the broker refused a channel");
      // The new connection holds: it takes over notices at once, and the
      // old one closes after the catch-up, so nothing falls between them.
      const old = this.live?.subscriber ?? null;
      if (old) this.retiring.add(old);
      this.live = next;
      next = null;
      this.steadyTimer ??= setTimeout(() => {
        this.steadyTimer = null;
        this.failures = 0;
      }, NOTICE_TIMING.steadyAfterMs);
      this.setCoverage(channels);
      setTimeout(() => {
        if (!this.stopped && this.live?.subscriber === subscriber) {
          this.options.onCatchUp([...channels]);
        }
        // The old connection goes even when a later renewal or a drop
        // replaced this one meanwhile, so no replaced connection lingers.
        if (old) {
          this.retiring.delete(old);
          old.close();
        }
      }, NOTICE_TIMING.catchUpAfterSubackMs);
      // The delay never reads the device's clock, because a wrong one would
      // renew in a loop. A ticket shorter than twice the renewal lead, as the
      // tier-3 suite's are, renews at half its life rather than at once.
      const lifeMs = ticketLifeMs(ticket);
      this.schedule(Math.max(lifeMs / 2, lifeMs - renewalLeadMs(this.random)));
    } catch (err) {
      next?.subscriber.close();
      if (voided()) return;
      this.log(`[notices] the notice connection could not open: ${(err as Error).message}`);
      // An open connection keeps serving until its own end; without one the
      // timers carry the channels until the next attempt.
      if (this.live === null) this.setCoverage([]);
      this.schedule(reconnectDelayMs(this.failures, this.random));
      this.failures += 1;
    } finally {
      if (!voided()) {
        this.current = null;
        if (this.renewAgain) this.channelsChanged();
      }
    }
  }

  private dropLive(): void {
    const live = this.live;
    this.live = null;
    this.clearSteady();
    live?.subscriber.close();
    this.setCoverage([]);
  }

  private deliver(subscriber: NoticeSubscriber, topic: string, body: Uint8Array): void {
    const live = this.live;
    // A notice on the old connection during a renewal still counts.
    const source = live?.subscriber === subscriber ? live : null;
    const prefix = source?.prefix ?? live?.prefix;
    const libraryId = source?.libraryId ?? live?.libraryId;
    if (prefix === undefined || libraryId === undefined) return;
    const channel = noticeChannelOfTopic(prefix, libraryId, topic);
    if (channel === null) return;
    this.options.onNotice(channel, parseChangeNotice(body));
  }

  private closed(subscriber: NoticeSubscriber, reason: string): void {
    if (this.stopped || reason === "local") return;
    if (this.live?.subscriber !== subscriber) return;
    this.log(`[notices] the notice connection closed (${reason}); the timers resume`);
    this.live = null;
    this.clearSteady();
    this.setCoverage([]);
    if (this.current !== null) return;
    this.schedule(reconnectDelayMs(this.failures, this.random));
    this.failures += 1;
  }
}
