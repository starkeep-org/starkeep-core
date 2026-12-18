/**
 * The notice subscriber against the fake broker (STA-353). The broker runs
 * aedes, an independent MQTT implementation, with hooks that mirror IoT
 * Core's custom authorizer as probe P2 of the plan observed it.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DRIVE_CHANNEL_ID,
  MqttPacketReader,
  NoticeSubscriber,
  encodeNoticeTicket,
  encodeRemainingLength,
  noticeClientIdPrefix,
  noticeConnectUsername,
  noticeTopic,
  utf8Decode,
  utf8Encode,
  type NoticeCloseReason,
} from "@starkeep/protocol-primitives";
import { startFakeNoticeBroker, type FakeNoticeBroker } from "../../src/fake-notice-broker.js";

const KEY = "fake-broker-key";
const PREFIX = "sktest";
const SUB = "6b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8";
const CHANNELS = [DRIVE_CHANNEL_ID, "notes"];

function ticket(overrides: { exp?: number; ch?: string[]; key?: string; p?: string } = {}): string {
  return encodeNoticeTicket(
    {
      v: 1,
      p: overrides.p ?? PREFIX,
      lib: SUB,
      ch: overrides.ch ?? CHANNELS,
      cid: noticeClientIdPrefix(PREFIX, SUB),
      exp: overrides.exp ?? Math.floor(Date.now() / 1000) + 900,
    },
    overrides.key ?? KEY,
  );
}

function waitFor(check: () => boolean, ms = 5_000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = (): void => {
      if (check()) return resolve();
      if (Date.now() - start > ms) return reject(new Error("waitFor timed out"));
      setTimeout(tick, 20);
    };
    tick();
  });
}

describe("fake notice broker", () => {
  let broker: FakeNoticeBroker;
  let notices: Array<{ topic: string; body: string }>;
  let closes: NoticeCloseReason[];

  function subscriber(
    options: { password?: string; clientId?: string; username?: string } = {},
  ): NoticeSubscriber {
    const seen = notices;
    const ended = closes;
    return new NoticeSubscriber({
      url: broker.url,
      clientId: options.clientId ?? `${noticeClientIdPrefix(PREFIX, SUB)}0123456789abcdef`,
      username: options.username ?? noticeConnectUsername(broker.authorizer),
      password: options.password ?? ticket(),
      onNotice: (topic, payload) => seen.push({ topic, body: utf8Decode(payload) }),
      onClose: (reason) => ended.push(reason),
    });
  }

  beforeEach(async () => {
    broker = await startFakeNoticeBroker({ key: KEY, prefix: PREFIX });
    notices = [];
    closes = [];
  });
  afterEach(async () => {
    await broker.close();
  });

  it("accepts a valid ticket, grants its topics and delivers a notice", async () => {
    const sub = subscriber();
    await sub.connect();
    const topics = CHANNELS.map((ch) => noticeTopic(PREFIX, SUB, ch));
    await expect(sub.subscribe(topics)).resolves.toEqual([1, 1]);
    await broker.publish(topics[1]!, '{"v":1,"kind":"rows","hlc":null,"origin":null}');
    await waitFor(() => notices.length === 1);
    expect(notices[0]).toEqual({
      topic: topics[1],
      body: '{"v":1,"kind":"rows","hlc":null,"origin":null}',
    });
    sub.close();
    expect(closes).toEqual(["local"]);
  });

  it.each([
    ["an altered ticket", { password: `${ticket()}x` }],
    ["a ticket under a foreign key", { password: ticket({ key: "other" }) }],
    ["a ticket for another prefix", { password: ticket({ p: "sktest95" }) }],
    ["an expired ticket", { password: ticket({ exp: Math.floor(Date.now() / 1000) - 1 }) }],
    ["a client id outside the ticket's prefix", { clientId: "sktest-someoneelse-0001" }],
    ["another authorizer's name", { username: noticeConnectUsername("other-push") }],
  ])("refuses %s with no CONNACK", async (_name, options) => {
    const sub = subscriber(options);
    await expect(sub.connect()).rejects.toThrow(/refused/);
    expect(closes).toEqual(["refused"]);
  });

  it("refuses every connect while connects are refused", async () => {
    broker.setRefuseConnects(true);
    await expect(subscriber().connect()).rejects.toThrow(/refused/);
    broker.setRefuseConnects(false);
    await expect(subscriber().connect()).resolves.toBeUndefined();
    expect(broker.connectAttempts()).toBe(2);
  });

  it("closes the connection on a subscription the ticket does not name", async () => {
    const sub = subscriber();
    await sub.connect();
    const other = noticeTopic(PREFIX, "0000-other-library", DRIVE_CHANNEL_ID);
    await expect(
      sub.subscribe([noticeTopic(PREFIX, SUB, DRIVE_CHANNEL_ID), other]),
    ).rejects.toThrow(/closed/);
    expect(closes).toEqual(["closed"]);
  });

  it("closes the connection on a SUBSCRIBE with more than 8 filters", async () => {
    const many = Array.from({ length: 9 }, (_, i) => `app${i}`);
    const ws = await rawConnection(ticket({ ch: many }));
    const filters = many.map((ch) => noticeTopic(PREFIX, SUB, ch));
    const body = [0, 1, ...filters.flatMap((f) => [...field(f), 1])];
    ws.send(Uint8Array.from([0x82, ...encodeRemainingLength(body.length), ...body]));
    await waitForClose(ws);
  });

  it("closes the connection on any publish from a client", async () => {
    const ws = await rawConnection(ticket());
    const body = [...field(noticeTopic(PREFIX, SUB, DRIVE_CHANNEL_ID)), 0, 1, ...utf8Encode("{}")];
    ws.send(Uint8Array.from([0x32, ...encodeRemainingLength(body.length), ...body]));
    await waitForClose(ws);
  });

  it("ends a connection when its ticket ends", async () => {
    const sub = subscriber({ password: ticket({ exp: Math.floor(Date.now() / 1000) + 2 }) });
    await sub.connect();
    await waitFor(() => closes.length === 1, 4_000);
    expect(closes).toEqual(["closed"]);
  });

  it("drops every connection on demand", async () => {
    const a = subscriber();
    const b = subscriber({ clientId: `${noticeClientIdPrefix(PREFIX, SUB)}fedcba9876543210` });
    await a.connect();
    await b.connect();
    await waitFor(() => broker.connectedCount() === 2);
    broker.dropAll();
    await waitFor(() => closes.length === 2);
    expect(closes).toEqual(["closed", "closed"]);
  });

  function field(text: string): number[] {
    const bytes = utf8Encode(text);
    return [bytes.length >> 8, bytes.length & 255, ...bytes];
  }

  async function rawConnection(password: string): Promise<WebSocket> {
    const ws = new WebSocket(broker.url, ["mqtt"]);
    ws.binaryType = "arraybuffer";
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = reject;
    });
    const body = [
      ...field("MQTT"),
      4,
      0xc2,
      0,
      60,
      ...field(`${noticeClientIdPrefix(PREFIX, SUB)}raw0000000000000`),
      ...field(noticeConnectUsername(broker.authorizer)),
      ...field(password),
    ];
    const reader = new MqttPacketReader();
    const connack = new Promise<number[]>((resolve) => {
      ws.onmessage = (ev) => {
        const [packet] = reader.push(new Uint8Array(ev.data as ArrayBuffer));
        if (packet !== undefined) resolve([packet.type, ...packet.body]);
      };
    });
    ws.send(Uint8Array.from([0x10, ...encodeRemainingLength(body.length), ...body]));
    expect(await connack).toEqual([2, 0, 0]);
    return ws;
  }

  function waitForClose(ws: WebSocket): Promise<void> {
    return new Promise((resolve) => {
      if (ws.readyState === WebSocket.CLOSED) return resolve();
      ws.onclose = () => resolve();
    });
  }
});
