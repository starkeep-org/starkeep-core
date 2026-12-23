/**
 * A computer's notice connection (STA-353):
 * discovery through the settings, the ticket, connect and subscribe, the
 * catch-up after SUBACK, the overlapping renewal, the backoff after a
 * failure and the fallback to the timers. The socket is a fake that answers
 * as IoT Core does; the integration tests run the real broker.
 *
 * The connection itself lives in protocol-primitives, because a browser
 * copy's worker runs it too, without a settings reader. The last describe
 * block covers that use.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MqttPacketReader,
  NOTICE_OFFER_RECHECK_MS,
  NOTICE_TIMING,
  NoticeConnection,
  encodeNoticeTicket,
  encodeRemainingLength,
  noticeClientIdPrefix,
  reconnectDelayMs,
  renewalLeadMs,
  utf8Decode,
  utf8Encode,
  type PushSettings,
  type PushTicketResponse,
  type ReceivedChangeNotice,
  type WebSocketLike,
} from "@starkeep/protocol-primitives";
import { noticeCloudClient } from "../notice-connection.js";

const T0 = Date.UTC(2026, 11, 18, 12, 0, 0);
const LIB = "6b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8";
const PREFIX = "sktest";
const SETTINGS: PushSettings = {
  v: 1,
  endpoint: "abc-ats.iot.us-east-2.amazonaws.com",
  authorizer: "sktest-push",
  topicPrefix: "starkeep/sktest",
};
const RANDOM = 0.5;
const topicOf = (ch: string) => `starkeep/${PREFIX}/lib/${LIB}/ch/${ch}`;

/** A socket that answers CONNECT and SUBSCRIBE as IoT Core does for a valid ticket. */
class BrokerSocket implements WebSocketLike {
  binaryType = "blob";
  readyState = 0;
  closed = false;
  clientId = "";
  password = "";
  filters: string[] = [];
  refuse = false;
  /** Leaves CONNECT without an answer, as a broker that has not answered yet. */
  mute = false;
  /** Leaves SUBSCRIBE without an answer, as a broker that accepted the connection and then hung. */
  muteSubscribe = false;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  private readonly reader = new MqttPacketReader();
  constructor(readonly url: string) {
    queueMicrotask(() => {
      this.readyState = 1;
      this.onopen?.({});
    });
  }
  send(data: Uint8Array): void {
    for (const p of this.reader.push(new Uint8Array(data))) {
      if (p.type === 1) {
        const fields = readStrings(p.body.slice(10));
        this.clientId = fields[0] ?? "";
        this.password = fields[2] ?? "";
        if (this.mute) continue;
        if (this.refuse) return void queueMicrotask(() => this.close());
        queueMicrotask(() => this.deliver([0x20, 2, 0, 0]));
      } else if (p.type === 12) {
        queueMicrotask(() => this.deliver([0xd0, 0]));
      } else if (p.type === 8) {
        const filters = readStrings(p.body.slice(2), true);
        this.filters.push(...filters);
        if (this.muteSubscribe) continue;
        queueMicrotask(() =>
          this.deliver([0x90, 2 + filters.length, p.body[0]!, p.body[1]!, ...filters.map(() => 1)]),
        );
      }
    }
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({});
  }
  deliver(bytes: number[]): void {
    this.onmessage?.({ data: Uint8Array.from(bytes).buffer });
  }
  publish(topic: string, body: string, packetId = 7): void {
    const t = utf8Encode(topic);
    const rest = [
      t.length >> 8,
      t.length & 255,
      ...t,
      packetId >> 8,
      packetId & 255,
      ...utf8Encode(body),
    ];
    this.deliver([0x32, ...encodeRemainingLength(rest.length), ...rest]);
  }
}

/** The length-prefixed strings of an MQTT body; `withQos` skips each SUBSCRIBE filter's QoS byte. */
function readStrings(body: Uint8Array, withQos = false): string[] {
  const out: string[] = [];
  let i = 0;
  while (i + 1 < body.length) {
    const len = (body[i]! << 8) | body[i + 1]!;
    out.push(utf8Decode(body.slice(i + 2, i + 2 + len)));
    i += 2 + len + (withQos ? 1 : 0);
  }
  return out;
}

/** A ticket from a cloud whose clock reads `cloudAheadMs` later than the computer's. */
function ticketFor(channels: string[], lifeSeconds = 900, cloudAheadMs = 0): PushTicketResponse {
  const iat = Math.floor((Date.now() + cloudAheadMs) / 1000);
  const exp = iat + lifeSeconds;
  const cid = noticeClientIdPrefix(PREFIX, LIB);
  return {
    ticket: encodeNoticeTicket({ v: 1, p: PREFIX, lib: LIB, ch: channels, cid, exp }, "key"),
    iat,
    exp,
    channels,
    endpoint: SETTINGS.endpoint,
    authorizer: SETTINGS.authorizer,
    clientIdPrefix: cid,
  };
}

function setup(
  over: {
    settings?: () => Promise<PushSettings | null>;
    ticket?: (channels: string[]) => Promise<PushTicketResponse | null>;
    refuse?: () => boolean;
    mute?: () => boolean;
    muteSubscribe?: () => boolean;
    /** Leave the settings reader out, as a browser copy does. */
    noSettings?: true;
  } = {},
) {
  const sockets: BrokerSocket[] = [];
  let channels = ["starkeep-drive", "notes"];
  const coverage: string[][] = [];
  const catchUps: string[][] = [];
  const logs: string[] = [];
  const notices: Array<{ channel: string; notice: ReceivedChangeNotice }> = [];
  const readPushSettings = vi.fn(over.settings ?? (async () => SETTINGS));
  const requestTicket = vi.fn(over.ticket ?? (async (asked: string[]) => ticketFor(asked)));
  const connection = new NoticeConnection({
    ...(over.noSettings ? {} : { readPushSettings }),
    requestTicket,
    channels: () => channels,
    onNotice: (channel, notice) => notices.push({ channel, notice }),
    onCatchUp: (ids) => catchUps.push(ids),
    onCoverage: (ids) => coverage.push(ids),
    createSocket: (url) => {
      const socket = new BrokerSocket(url);
      socket.refuse = over.refuse?.() ?? false;
      socket.mute = over.mute?.() ?? false;
      socket.muteSubscribe = over.muteSubscribe?.() ?? false;
      sockets.push(socket);
      return socket;
    },
    random: () => RANDOM,
    log: (line) => logs.push(line),
  });
  return {
    connection,
    sockets,
    coverage,
    catchUps,
    logs,
    notices,
    readPushSettings,
    requestTicket,
    setChannels(next: string[]) {
      channels = next;
    },
  };
}

const startupMs = Math.floor(RANDOM * NOTICE_TIMING.startupJitterMs);
/** How long the subscriber waits for CONNACK, and then for SUBACK, before it closes. */
const SUBACK_LIMIT_MS = 20_000;
const HOUR_MS = 60 * 60_000;
/** When a full-length ticket renews, counted from its connection. */
const fullRenewalMs = 900_000 - renewalLeadMs(() => RANDOM);

/** Refuses the eleventh ticket, because a renewal loop would never let the fake clock advance. */
function limited(ticket: (channels: string[]) => PushTicketResponse) {
  let issued = 0;
  return async (channels: string[]): Promise<PushTicketResponse> => {
    issued += 1;
    if (issued > 10) throw new Error("the connection renews in a loop");
    return ticket(channels);
  };
}

/** Runs four full-length tickets from a cloud whose clock differs, and expects one renewal each. */
async function expectOneRenewalPerTicket(cloudAheadMs: number): Promise<void> {
  const env = setup({ ticket: limited((asked) => ticketFor(asked, 900, cloudAheadMs)) });
  env.connection.start();
  await vi.advanceTimersByTimeAsync(startupMs);
  for (let renewal = 1; renewal <= 4; renewal += 1) {
    await vi.advanceTimersByTimeAsync(fullRenewalMs - 1);
    expect(env.requestTicket).toHaveBeenCalledTimes(renewal);
    await vi.advanceTimersByTimeAsync(1);
    expect(env.requestTicket).toHaveBeenCalledTimes(renewal + 1);
  }
  // The connection held throughout.
  expect(env.coverage).toEqual([["starkeep-drive", "notes"]]);
  env.connection.stop();
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a computer's notice connection", () => {
  it("waits a random start-up delay, then connects and subscribes to the ticket's channels", async () => {
    const env = setup();
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs - 1);
    expect(env.readPushSettings).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(env.requestTicket).toHaveBeenCalledWith(["starkeep-drive", "notes"]);
    expect(env.sockets).toHaveLength(1);
    const socket = env.sockets[0]!;
    expect(socket.url).toBe(`wss://${SETTINGS.endpoint}/mqtt`);
    expect(socket.clientId).toMatch(
      new RegExp(`^${noticeClientIdPrefix(PREFIX, LIB)}[0-9a-f]{16}$`),
    );
    expect(socket.filters).toEqual([topicOf("starkeep-drive"), topicOf("notes")]);
    expect(env.coverage).toEqual([["starkeep-drive", "notes"]]);
    env.connection.stop();
  });

  it("runs one catch-up exchange per channel three seconds after SUBACK", async () => {
    const env = setup();
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    await vi.advanceTimersByTimeAsync(NOTICE_TIMING.catchUpAfterSubackMs - 1);
    expect(env.catchUps).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(env.catchUps).toEqual([["starkeep-drive", "notes"]]);
    env.connection.stop();
  });

  it("routes a notice to its channel, whatever its body holds", async () => {
    const env = setup();
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    env.sockets[0]!.publish(topicOf("notes"), '{"v":1,"kind":"rows","hlc":null,"origin":"n1"}');
    env.sockets[0]!.publish(topicOf("starkeep-drive"), "not json", 8);
    expect(env.notices).toEqual([
      { channel: "notes", notice: { v: 1, kind: "rows", hlc: null, origin: "n1" } },
      { channel: "starkeep-drive", notice: { v: null, kind: null, hlc: null, origin: null } },
    ]);
    env.connection.stop();
  });

  it("subscribes only to the channels the ticket names", async () => {
    const env = setup({ ticket: async () => ticketFor(["starkeep-drive"]) });
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    expect(env.sockets[0]!.filters).toEqual([topicOf("starkeep-drive")]);
    expect(env.coverage).toEqual([["starkeep-drive"]]);
    env.connection.stop();
  });

  it("renews before the ticket ends and closes the old connection only after the new one's catch-up", async () => {
    const env = setup();
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    const renewAt = 900_000 - renewalLeadMs(() => RANDOM);
    await vi.advanceTimersByTimeAsync(renewAt - 1);
    expect(env.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(env.sockets).toHaveLength(2);
    const [old, renewed] = env.sockets as [BrokerSocket, BrokerSocket];
    expect(renewed.clientId).not.toBe(old.clientId);
    expect(old.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(NOTICE_TIMING.catchUpAfterSubackMs);
    expect(old.closed).toBe(true);
    expect(env.catchUps).toHaveLength(2);
    // Coverage never lapsed during the renewal.
    expect(env.coverage).toEqual([["starkeep-drive", "notes"]]);
    env.connection.stop();
  });

  it("keeps the open connection when a renewal's ticket request gets a 503, and renews on its next try", async () => {
    let unavailable = false;
    const cloud = noticeCloudClient({
      channelUrl: "https://gw.test/apps/starkeep-drive",
      fetch: (async (_url: string, init?: RequestInit) => {
        if (unavailable)
          return Response.json({ code: "ACCOUNT_APPS_UNAVAILABLE" }, { status: 503 });
        const { channels } = JSON.parse(String(init!.body)) as { channels: string[] };
        return Response.json(ticketFor(channels));
      }) as typeof globalThis.fetch,
      ensureFreshToken: async () => {},
    });
    const env = setup({ ticket: (channels) => cloud.requestTicket(channels) });
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    unavailable = true;
    await vi.advanceTimersByTimeAsync(fullRenewalMs);
    expect(env.requestTicket).toHaveBeenCalledTimes(2);
    expect(env.sockets).toHaveLength(1);
    expect(env.sockets[0]!.closed).toBe(false);
    env.sockets[0]!.publish(topicOf("notes"), '{"v":1,"kind":"rows","hlc":null,"origin":"n1"}');
    expect(env.notices.map((n) => n.channel)).toEqual(["notes"]);

    unavailable = false;
    await vi.advanceTimersByTimeAsync(reconnectDelayMs(0, () => RANDOM));
    expect(env.requestTicket).toHaveBeenCalledTimes(3);
    expect(env.sockets).toHaveLength(2);
    expect(env.sockets[1]!.filters).toEqual([topicOf("starkeep-drive"), topicOf("notes")]);
    // No channel went back to its timer.
    expect(env.coverage).toEqual([["starkeep-drive", "notes"]]);
    env.connection.stop();
  });

  it("renews a ticket shorter than the renewal lead at half its life", async () => {
    const env = setup({ ticket: async (asked) => ticketFor(asked, 20) });
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    await vi.advanceTimersByTimeAsync(10_000 - 1);
    expect(env.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(env.sockets).toHaveLength(2);
    env.connection.stop();
  });

  it("renews once per ticket when the computer's clock runs an hour ahead (SYNC-424)", async () => {
    await expectOneRenewalPerTicket(-HOUR_MS);
  });

  it("renews once per ticket when the computer's clock runs twenty minutes ahead", async () => {
    await expectOneRenewalPerTicket(-20 * 60_000);
  });

  it("renews once per ticket when the computer's clock runs an hour behind", async () => {
    await expectOneRenewalPerTicket(HOUR_MS);
  });

  it("renews once per ticket when the computer's clock runs sixty days behind", async () => {
    // Longer than the longest delay a timer takes, which would fire at once.
    await expectOneRenewalPerTicket(60 * 24 * HOUR_MS);
  });

  it("renews a short ticket at half its life when the computer's clock is wrong", async () => {
    const env = setup({ ticket: limited((asked) => ticketFor(asked, 20, -HOUR_MS)) });
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    await vi.advanceTimersByTimeAsync(10_000 - 1);
    expect(env.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(env.sockets).toHaveLength(2);
    env.connection.stop();
  });

  it("takes a ticket whose times make no life as a full-length one, so it never renews in a loop", async () => {
    for (const times of [{ iat: undefined }, { iat: T0 }, { exp: Number.MAX_SAFE_INTEGER }]) {
      const env = setup({
        ticket: limited((asked) => ({ ...ticketFor(asked), ...times }) as PushTicketResponse),
      });
      env.connection.start();
      await vi.advanceTimersByTimeAsync(startupMs + fullRenewalMs - 1);
      expect(env.sockets, JSON.stringify(times)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(env.sockets, JSON.stringify(times)).toHaveLength(2);
      env.connection.stop();
    }
  });

  it("leaves every channel on its timer, and asks again later, when the cloud offers no notices", async () => {
    const env = setup({ settings: async () => null });
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    expect(env.requestTicket).not.toHaveBeenCalled();
    expect(env.sockets).toEqual([]);
    expect(env.coverage).toEqual([]);
    await vi.advanceTimersByTimeAsync(NOTICE_OFFER_RECHECK_MS);
    expect(env.readPushSettings).toHaveBeenCalledTimes(2);
    env.connection.stop();
  });

  it("treats a ticket route that answers 404 as a cloud without notices", async () => {
    const env = setup({ ticket: async () => null });
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    expect(env.sockets).toEqual([]);
    await vi.advanceTimersByTimeAsync(NOTICE_OFFER_RECHECK_MS);
    expect(env.requestTicket).toHaveBeenCalledTimes(2);
    env.connection.stop();
  });

  it("connects once a cloud starts offering notices, without a restart (SYNC-407)", async () => {
    let offered = false;
    const env = setup({ settings: async () => (offered ? SETTINGS : null) });
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    offered = true;
    await vi.advanceTimersByTimeAsync(NOTICE_OFFER_RECHECK_MS);
    expect(env.coverage).toEqual([["starkeep-drive", "notes"]]);
    env.connection.stop();
  });

  it("backs off with growing random delays after throttled ticket requests", async () => {
    const env = setup({
      ticket: async () => {
        throw new Error("the ticket route answered 503");
      },
    });
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    expect(env.requestTicket).toHaveBeenCalledTimes(1);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const delay = reconnectDelayMs(attempt, () => RANDOM);
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(env.requestTicket).toHaveBeenCalledTimes(attempt + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(env.requestTicket).toHaveBeenCalledTimes(attempt + 2);
    }
    expect(env.coverage).toEqual([]);
    env.connection.stop();
  });

  it("returns the channels to their timers when the connection drops, and reconnects after a random delay", async () => {
    const env = setup();
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    env.sockets[0]!.close();
    expect(env.coverage).toEqual([["starkeep-drive", "notes"], []]);
    await vi.advanceTimersByTimeAsync(reconnectDelayMs(0, () => RANDOM));
    expect(env.sockets).toHaveLength(2);
    expect(env.coverage.at(-1)).toEqual(["starkeep-drive", "notes"]);
    env.connection.stop();
  });

  it("waits longer before each reconnect while the service keeps closing new connections (SYNC-428)", async () => {
    const env = setup();
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    for (let drop = 0; drop < 4; drop += 1) {
      // Each connection runs its catch-up, then ends.
      await vi.advanceTimersByTimeAsync(NOTICE_TIMING.catchUpAfterSubackMs);
      expect(env.catchUps).toHaveLength(drop + 1);
      env.sockets[drop]!.close();
      await vi.advanceTimersByTimeAsync(reconnectDelayMs(drop, () => RANDOM) - 1);
      expect(env.sockets).toHaveLength(drop + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(env.sockets).toHaveLength(drop + 2);
    }
    env.connection.stop();
  });

  it("waits longer before each reconnect while the broker leaves every subscription unanswered (SYNC-429)", async () => {
    const env = setup({ muteSubscribe: () => true });
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      expect(env.sockets).toHaveLength(attempt + 1);
      await vi.advanceTimersByTimeAsync(SUBACK_LIMIT_MS);
      expect(env.sockets[attempt]!.closed).toBe(true);
      // A SUBACK after the limit reaches a closed subscriber and opens nothing.
      env.sockets[attempt]!.deliver([0x90, 3, 0, 1, 1]);
      await vi.advanceTimersByTimeAsync(reconnectDelayMs(attempt, () => RANDOM) - 1);
      expect(env.sockets).toHaveLength(attempt + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(env.sockets).toHaveLength(attempt + 2);
    }
    expect([env.coverage, env.catchUps]).toEqual([[], []]);
    env.connection.stop();
    expect(env.sockets.at(-1)!.closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reconnects within the first window again after a connection that held", async () => {
    const env = setup();
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    env.sockets[0]!.close();
    await vi.advanceTimersByTimeAsync(reconnectDelayMs(0, () => RANDOM));
    await vi.advanceTimersByTimeAsync(NOTICE_TIMING.steadyAfterMs);
    expect(env.sockets).toHaveLength(2);
    env.sockets[1]!.close();
    await vi.advanceTimersByTimeAsync(reconnectDelayMs(0, () => RANDOM));
    expect(env.sockets).toHaveLength(3);
    env.connection.stop();
  });

  it("counts a refused CONNECT as a failure and tries again after a random delay", async () => {
    let refuse = true;
    const env = setup({ refuse: () => refuse });
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    expect(env.sockets).toHaveLength(1);
    expect(env.sockets[0]!.closed).toBe(true);
    expect(env.coverage).toEqual([]);
    refuse = false;
    await vi.advanceTimersByTimeAsync(reconnectDelayMs(0, () => RANDOM));
    expect(env.sockets).toHaveLength(2);
    expect(env.coverage).toEqual([["starkeep-drive", "notes"]]);
    env.connection.stop();
  });

  it("renews two seconds after the channel set changes, naming the new channels", async () => {
    const env = setup();
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    env.setChannels(["starkeep-drive", "notes", "photos"]);
    env.connection.channelsChanged();
    await vi.advanceTimersByTimeAsync(NOTICE_TIMING.channelChangeRenewalMs);
    expect(env.requestTicket).toHaveBeenLastCalledWith(["starkeep-drive", "notes", "photos"]);
    expect(env.sockets[1]!.filters).toContain(topicOf("photos"));
    env.connection.stop();
  });

  it("closes the connection and returns every channel to its timer on stop", async () => {
    const env = setup();
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    env.connection.stop();
    expect(env.sockets[0]!.closed).toBe(true);
    expect(env.coverage.at(-1)).toEqual([]);
    await vi.advanceTimersByTimeAsync(NOTICE_OFFER_RECHECK_MS);
    expect(env.readPushSettings).toHaveBeenCalledTimes(1);
  });

  it("closes the replaced connection when another renewal starts during the catch-up wait", async () => {
    const env = setup();
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    env.connection.channelsChanged();
    await vi.advanceTimersByTimeAsync(NOTICE_TIMING.channelChangeRenewalMs);
    expect(env.sockets).toHaveLength(2);
    // A second channel change lands before the first renewal's catch-up.
    env.connection.channelsChanged();
    await vi.advanceTimersByTimeAsync(NOTICE_TIMING.channelChangeRenewalMs);
    expect(env.sockets).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(NOTICE_TIMING.catchUpAfterSubackMs);
    const [first, second, third] = env.sockets as [BrokerSocket, BrokerSocket, BrokerSocket];
    expect(first.closed).toBe(true);
    expect(second.closed).toBe(true);
    expect(third.closed).toBe(false);
    env.connection.stop();
  });

  it("closes the replaced connection too when it stops during a renewal's catch-up wait", async () => {
    const env = setup();
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    env.connection.channelsChanged();
    await vi.advanceTimersByTimeAsync(NOTICE_TIMING.channelChangeRenewalMs);
    expect(env.sockets).toHaveLength(2);
    env.connection.stop();
    expect(env.sockets.every((socket) => socket.closed)).toBe(true);
  });
});

describe("a stop while the notice connection opens (ACCESS-425)", () => {
  /** A ticket route that answers each request only when the test says so. */
  function heldTickets() {
    const held: Array<{ answer: () => void; fail: () => void }> = [];
    const ticket = (asked: string[]) =>
      new Promise<PushTicketResponse>((resolve, reject) => {
        // The ticket belongs to the moment the device asked for it.
        const issued = ticketFor(asked);
        held.push({
          answer: () => resolve(issued),
          fail: () => reject(new Error("the ticket route answered 503")),
        });
      });
    return { held, ticket };
  }

  /** Long enough for a start-up delay, a connect, a catch-up and a first reconnect. */
  const SETTLE_MS = 60_000;

  it("asks for no ticket when it stops while the settings load", async () => {
    let answer: (settings: PushSettings) => void = () => {};
    const env = setup({ settings: () => new Promise((resolve) => (answer = resolve)) });
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    env.connection.stop();
    answer(SETTINGS);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(env.readPushSettings).toHaveBeenCalledTimes(1);
    expect(env.requestTicket).not.toHaveBeenCalled();
  });

  it("opens no connection when it stops while it waits for a ticket", async () => {
    const { held, ticket } = heldTickets();
    const env = setup({ ticket });
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    env.connection.stop();
    held[0]!.answer();
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(env.sockets).toEqual([]);
    expect([env.coverage, env.catchUps, env.logs]).toEqual([[], [], []]);
  });

  it("closes the connecting socket at once when it stops before the broker answers", async () => {
    const env = setup({ mute: () => true });
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    expect(env.sockets).toHaveLength(1);
    env.connection.stop();
    expect(env.sockets[0]!.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(env.sockets).toHaveLength(1);
    expect([env.coverage, env.catchUps, env.logs]).toEqual([[], [], []]);
  });

  it("covers no channel when it stops as the broker grants the subscription", async () => {
    const env = setup({ mute: () => true });
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    const socket = env.sockets[0]!;
    const receive = socket.onmessage!;
    socket.onmessage = (ev) => {
      receive(ev);
      const type = new Uint8Array(ev.data as ArrayBuffer)[0]! >> 4;
      if (type === 9) env.connection.stop();
    };
    socket.deliver([0x20, 2, 0, 0]);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(socket.filters).not.toEqual([]);
    expect(socket.closed).toBe(true);
    expect(env.sockets).toHaveLength(1);
    expect([env.coverage, env.catchUps, env.logs]).toEqual([[], [], []]);
  });

  it("connects with a ticket asked after the restart when it stops and starts while it waits for one", async () => {
    const { held, ticket } = heldTickets();
    const env = setup({ ticket });
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    env.connection.stop();
    env.connection.start();
    // The first request stays unanswered and does not hold the second back.
    await vi.advanceTimersByTimeAsync(startupMs);
    expect(held).toHaveLength(2);
    held[0]!.answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.sockets).toEqual([]);
    const second = ticketFor(["starkeep-drive", "notes"]);
    held[1]!.answer();
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(env.sockets).toHaveLength(1);
    expect(env.sockets[0]!.password).toBe(second.ticket);
    expect(env.coverage).toEqual([["starkeep-drive", "notes"]]);
    expect(env.catchUps).toHaveLength(1);
    env.connection.stop();
  });

  it("keeps the restarted connection when the stopped attempt's ticket request fails late", async () => {
    const { held, ticket } = heldTickets();
    const env = setup({ ticket });
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    env.connection.stop();
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    expect(held).toHaveLength(2);
    held[1]!.answer();
    await vi.advanceTimersByTimeAsync(0);
    held[0]!.fail();
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(held).toHaveLength(2);
    expect(env.coverage).toEqual([["starkeep-drive", "notes"]]);
    expect(env.logs).toEqual([]);
    env.connection.stop();
  });

  it("connects again after the start-up delay when it stops and starts before the broker answers", async () => {
    let connects = 0;
    const env = setup({ mute: () => (connects += 1) === 1 });
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    env.connection.stop();
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    expect(env.sockets.map((socket) => socket.closed)).toEqual([true, false]);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(env.sockets).toHaveLength(2);
    expect(env.coverage).toEqual([["starkeep-drive", "notes"]]);
    expect(env.logs).toEqual([]);
    env.connection.stop();
  });
});

describe("the notice connection's cloud client", () => {
  const CHANNEL_URL = "https://cloud.example/apps/starkeep-drive";

  function client(answer: (url: string, init?: RequestInit) => Response) {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const order: string[] = [];
    const api = noticeCloudClient({
      channelUrl: CHANNEL_URL,
      fetch: async (input, init) => {
        const url = String(input);
        calls.push({ url, ...(init ? { init } : {}) });
        order.push(url);
        return answer(url, init);
      },
      ensureFreshToken: async () => {
        order.push("refresh");
      },
    });
    return { api, calls, order };
  }

  it("reads the push block of the settings, and null when the cloud offers none", async () => {
    const offered = client(() => Response.json({ settings: null, push: SETTINGS }));
    expect(await offered.api.readPushSettings()).toEqual(SETTINGS);
    expect(offered.calls[0]!.url).toBe(`${CHANNEL_URL}/deployment/settings`);
    const none = client(() => Response.json({ settings: { a: 1 } }));
    expect(await none.api.readPushSettings()).toBeNull();
  });

  it("refreshes the token, then asks for a ticket naming the channels", async () => {
    const ticket = ticketFor(["starkeep-drive"]);
    const env = client(() => Response.json(ticket));
    expect(await env.api.requestTicket(["starkeep-drive", "notes"])).toEqual(ticket);
    expect(env.order).toEqual(["refresh", `${CHANNEL_URL}/push/ticket`]);
    expect(env.calls[0]!.init?.method).toBe("POST");
    expect(JSON.parse(String(env.calls[0]!.init?.body))).toEqual({
      channels: ["starkeep-drive", "notes"],
    });
  });

  it("answers null for a cloud without the ticket route, and throws on a throttled one", async () => {
    const old = client(() => new Response("{}", { status: 404 }));
    expect(await old.api.requestTicket(["starkeep-drive"])).toBeNull();
    for (const status of [429, 503]) {
      const throttled = client(() => new Response("{}", { status }));
      await expect(throttled.api.requestTicket(["starkeep-drive"])).rejects.toMatchObject({
        status,
      });
      const settings = client(() => new Response("{}", { status }));
      await expect(settings.api.readPushSettings()).rejects.toMatchObject({ status });
    }
  });
});

describe("many computers after the notice service drops every connection (SYNC-406)", () => {
  /** A small seeded generator, so each simulated computer draws its own delays. */
  function seeded(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  it("spreads fifty computers' reconnects over the first-reconnect window", async () => {
    const reconnectAt: number[] = [];
    const sockets: BrokerSocket[] = [];
    const connections = Array.from({ length: 50 }, (_, i) => {
      let connects = 0;
      return new NoticeConnection({
        readPushSettings: async () => SETTINGS,
        requestTicket: async (asked) => ticketFor(asked),
        channels: () => ["starkeep-drive"],
        onNotice: () => {},
        onCatchUp: () => {},
        onCoverage: () => {},
        createSocket: (url) => {
          connects += 1;
          if (connects === 2) reconnectAt.push(Date.now());
          const socket = new BrokerSocket(url);
          sockets.push(socket);
          return socket;
        },
        random: seeded(i + 1),
        log: () => {},
      });
    });
    for (const c of connections) c.start();
    await vi.advanceTimersByTimeAsync(NOTICE_TIMING.startupJitterMs);
    const droppedAt = Date.now();
    for (const s of [...sockets]) s.close();
    await vi.advanceTimersByTimeAsync(NOTICE_TIMING.firstReconnectJitterMs);
    expect(reconnectAt).toHaveLength(50);
    const perSecond = new Map<number, number>();
    for (const at of reconnectAt) {
      const second = Math.floor((at - droppedAt) / 1000);
      perSecond.set(second, (perSecond.get(second) ?? 0) + 1);
    }
    // Fifty reconnects over thirty seconds average under two a second; no
    // second takes more than the account's Lambda concurrency of 10.
    expect(Math.max(...perSecond.values())).toBeLessThanOrEqual(6);
    expect(perSecond.size).toBeGreaterThanOrEqual(20);
    for (const c of connections) c.stop();
  });
});

describe("a notice connection without a settings reader, as a browser copy's", () => {
  it("asks the ticket route alone, then connects and subscribes to the ticket's channels", async () => {
    const env = setup({ noSettings: true });
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    expect(env.readPushSettings).not.toHaveBeenCalled();
    expect(env.requestTicket).toHaveBeenCalledWith(["starkeep-drive", "notes"]);
    expect(env.sockets[0]!.filters).toEqual([topicOf("starkeep-drive"), topicOf("notes")]);
    expect(env.coverage).toEqual([["starkeep-drive", "notes"]]);
    await vi.advanceTimersByTimeAsync(NOTICE_TIMING.catchUpAfterSubackMs);
    expect(env.catchUps).toEqual([["starkeep-drive", "notes"]]);
    env.connection.stop();
  });

  it("asks the ticket route again only after fifteen minutes when it offers no notices", async () => {
    const env = setup({ noSettings: true, ticket: async () => null });
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    expect(env.requestTicket).toHaveBeenCalledTimes(1);
    expect(env.sockets).toEqual([]);
    await vi.advanceTimersByTimeAsync(NOTICE_OFFER_RECHECK_MS - 1);
    expect(env.requestTicket).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(env.requestTicket).toHaveBeenCalledTimes(2);
    expect(env.coverage).toEqual([]);
    env.connection.stop();
  });

  it("connects again after a stop, as a copy whose tab shows again", async () => {
    const env = setup({ noSettings: true });
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    env.connection.stop();
    expect(env.sockets[0]!.closed).toBe(true);
    env.connection.start();
    await vi.advanceTimersByTimeAsync(startupMs);
    expect(env.sockets).toHaveLength(2);
    expect(env.coverage).toEqual([["starkeep-drive", "notes"], [], ["starkeep-drive", "notes"]]);
    env.connection.stop();
  });
});
