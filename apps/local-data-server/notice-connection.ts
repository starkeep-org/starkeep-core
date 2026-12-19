/**
 * A computer's notice connection (STA-353, plan sections "D9. Devices:
 * connect, renew, reconnect" and "D10. The computer").
 *
 * While the computer is signed in and the cloud offers change notices, the
 * connection holds one MQTT subscription per synced channel through AWS IoT
 * Core. It reads the cloud's offer from the deployment settings, asks the
 * ticket route for a ticket naming the computer's channels, connects with the
 * ticket as the password, and subscribes to the channels the ticket names.
 *
 * - Every connect runs one catch-up exchange per channel three seconds after
 *   SUBACK, so a change committed before the subscription held is not lost
 *   (R12).
 * - A renewal starts a random 60 to 180 seconds before the ticket ends. It
 *   opens the new connection with a new client id, subscribes, runs the
 *   catch-up, and only then closes the old connection, so no notice falls
 *   between the two.
 * - A failure (no settings, a refused or throttled ticket request, a refused
 *   CONNECT, a closed socket) waits a jittered, growing delay before the next
 *   attempt (R14). Meanwhile the channels the connection covered fall back to
 *   the supervisor's timer (R13).
 * - A cloud that offers no notices, or answers the ticket route with 404, is
 *   asked again every fifteen minutes, so an updated cloud's notices reach the
 *   computer without a restart (R15, SYNC-407).
 *
 * The connection decides nothing about sync itself: it reports which
 * channels it covers, each notice and each catch-up to its owner, the sync
 * supervisor.
 */
import {
  DEPLOYMENT_SETTINGS_ROUTE,
  NOTICE_TIMING,
  NoticeSubscriber,
  PUSH_TICKET_ROUTE,
  TICKET_LIFETIME_SECONDS,
  noticeChannelOfTopic,
  noticeConnectUsername,
  noticeTopic,
  parseChangeNotice,
  readNoticeTicketPayload,
  reconnectDelayMs,
  renewalLeadMs,
  startupDelayMs,
  type PushSettings,
  type PushTicketResponse,
  type RandomSource,
  type ReceivedChangeNotice,
  type WebSocketFactory,
} from "@starkeep/protocol-primitives";

/** How often a computer asks again whether a cloud without notices offers them now. */
export const NOTICE_OFFER_RECHECK_MS = TICKET_LIFETIME_SECONDS * 1000;

/**
 * The life a computer's ID token keeps when it asks for a ticket. A ticket
 * ends with the token it came from, and the ticket route refuses a token
 * with under five minutes left, so the computer refreshes a token below this
 * first, and each ticket lasts ten to fifteen minutes.
 */
export const TICKET_TOKEN_MIN_REMAINING_MS = 10 * 60_000;

/** What the connection needs from the cloud and from its owner. */
export interface NoticeConnectionOptions {
  /** The settings' `push` block, or null when the cloud offers no notices. Throws when the cloud cannot answer. */
  readPushSettings(): Promise<PushSettings | null>;
  /** A ticket naming `channels`, or null when the cloud answers 404. Throws on any other failure. */
  requestTicket(channels: string[]): Promise<PushTicketResponse | null>;
  /** The channel ids the computer syncs now. */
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

/**
 * The 16 random hexadecimal characters that end every connection's client
 * id. IoT Core closes a connection when another connects with its client id,
 * so every tab, app and renewal draws its own.
 */
function clientIdSuffix(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export class NoticeConnection {
  private readonly random: RandomSource;
  private readonly log: (line: string) => void;
  private stopped = true;
  private live: Live | null = null;
  private attemptTimer: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;
  private attempting = false;
  /** Set while an attempt runs, so a channel change during it renews once more after. */
  private renewAgain = false;
  private coverage: string[] = [];
  /**
   * Connections a renewal replaced, open until the new connection's catch-up
   * runs. They route no notice, so a later renewal or a stop closes them too.
   */
  private readonly retiring = new Set<NoticeSubscriber>();

  constructor(private readonly options: NoticeConnectionOptions) {
    this.random = options.random ?? Math.random;
    this.log = options.log ?? ((line) => console.log(line));
  }

  /** Starts after a random delay of up to ten seconds, so computers that start together spread out. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.failures = 0;
    this.schedule(startupDelayMs(this.random));
  }

  /** Closes the connection and cancels every timer; the channels return to their timers. */
  stop(): void {
    this.stopped = true;
    this.clearAttempt();
    const live = this.live;
    this.live = null;
    live?.subscriber.close();
    for (const subscriber of this.retiring) subscriber.close();
    this.retiring.clear();
    this.setCoverage([]);
  }

  /** The computer's channel set changed: renew soon, so a new channel waits at most a few seconds. */
  channelsChanged(): void {
    if (this.stopped) return;
    if (this.attempting) {
      this.renewAgain = true;
      return;
    }
    // A pending backoff after a failure keeps its delay; the next attempt
    // takes the new channel set anyway.
    if (this.live === null && this.failures > 0) return;
    this.schedule(NOTICE_TIMING.channelChangeRenewalMs);
  }

  /** The channels the connection covers now. */
  covered(): string[] {
    return [...this.coverage];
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

  private setCoverage(channels: string[]): void {
    const same =
      channels.length === this.coverage.length && channels.every((c, i) => c === this.coverage[i]);
    if (same) return;
    this.coverage = [...channels];
    this.options.onCoverage([...channels]);
  }

  /** One connect or renewal. Never throws. */
  private async attempt(): Promise<void> {
    if (this.stopped || this.attempting) return;
    this.attempting = true;
    this.renewAgain = false;
    let next: Live | null = null;
    try {
      const settings = await this.options.readPushSettings();
      if (this.stopped) return;
      const ticket = settings ? await this.options.requestTicket(this.options.channels()) : null;
      if (this.stopped) return;
      if (settings === null || ticket === null) {
        // No offer: the timers carry every channel, and the computer asks again later.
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
      next = { subscriber, prefix: payload.p, libraryId: payload.lib, channels };
      await subscriber.connect();
      const granted = await subscriber.subscribe(
        channels.map((c) => noticeTopic(payload.p, payload.lib, c)),
      );
      if (granted.some((code) => code >= 0x80)) throw new Error("the broker refused a channel");
      if (this.stopped) {
        subscriber.close();
        return;
      }
      // The new connection holds: it takes over notices at once, and the
      // old one closes after the catch-up, so nothing falls between them.
      const old = this.live?.subscriber ?? null;
      if (old) this.retiring.add(old);
      this.live = next;
      next = null;
      this.failures = 0;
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
      // A ticket shorter than the renewal lead, as the tier-3 suite's are,
      // renews at half its life rather than at once and again.
      const untilEndMs = payload.exp * 1000 - Date.now();
      this.schedule(Math.max(untilEndMs / 2, untilEndMs - renewalLeadMs(this.random)));
    } catch (err) {
      next?.subscriber.close();
      if (this.stopped) return;
      this.log(`[notices] the notice connection could not open: ${(err as Error).message}`);
      // An open connection keeps serving until its own end; without one the
      // timers carry the channels until the next attempt.
      if (this.live === null) this.setCoverage([]);
      this.schedule(reconnectDelayMs(this.failures, this.random));
      this.failures += 1;
    } finally {
      this.attempting = false;
      if (this.renewAgain && !this.stopped) this.channelsChanged();
    }
  }

  private dropLive(): void {
    const live = this.live;
    this.live = null;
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
    this.setCoverage([]);
    if (this.attempting) return;
    this.schedule(reconnectDelayMs(this.failures, this.random));
    this.failures += 1;
  }
}

/** A failed answer of the cloud, with its status. */
export class NoticeRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The cloud side of a computer's notice connection, over the Drive channel:
 * the settings' `push` block and the ticket route. `fetch` adds the ID token
 * to every request under `channelUrl`; `ensureFreshToken` refreshes a token
 * with under {@link TICKET_TOKEN_MIN_REMAINING_MS} left before a ticket
 * request.
 */
export function noticeCloudClient(options: {
  channelUrl: string;
  fetch: typeof globalThis.fetch;
  ensureFreshToken: () => Promise<void>;
  timeoutMs?: number;
}): Pick<NoticeConnectionOptions, "readPushSettings" | "requestTicket"> {
  const timeout = () => AbortSignal.timeout(options.timeoutMs ?? 10_000);
  return {
    async readPushSettings() {
      const res = await options.fetch(`${options.channelUrl}${DEPLOYMENT_SETTINGS_ROUTE}`, {
        method: "GET",
        signal: timeout(),
      });
      if (!res.ok) {
        throw new NoticeRequestError(res.status, `the settings answered ${res.status}`);
      }
      const body = (await res.json()) as { push?: PushSettings };
      return body.push && body.push.v === 1 ? body.push : null;
    },
    async requestTicket(channels) {
      await options.ensureFreshToken();
      const res = await options.fetch(`${options.channelUrl}${PUSH_TICKET_ROUTE}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channels }),
        signal: timeout(),
      });
      if (res.status === 404) return null;
      if (!res.ok) {
        throw new NoticeRequestError(res.status, `the ticket route answered ${res.status}`);
      }
      return (await res.json()) as PushTicketResponse;
    },
  };
}
