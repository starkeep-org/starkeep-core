/**
 * The MQTT 3.1.1 notice subscriber (STA-353, plan section "D9"), against a
 * fake socket that records every frame the subscriber sends.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_FILTERS_PER_SUBSCRIBE,
  MqttPacketReader,
  NoticeSubscriber,
  decodeRemainingLength,
  encodeConnect,
  encodeRemainingLength,
  encodeSubscribe,
  utf8Decode,
  utf8Encode,
  type NoticeCloseReason,
  type WebSocketLike,
} from "../src/index.js";

class FakeSocket implements WebSocketLike {
  binaryType = "blob";
  readyState = 0;
  sent: Uint8Array[] = [];
  closed = false;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {}
  send(data: Uint8Array): void {
    this.sent.push(new Uint8Array(data));
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({});
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  deliver(bytes: number[] | Uint8Array): void {
    this.onmessage?.({ data: Uint8Array.from(bytes).buffer });
  }
  dropByPeer(): void {
    this.close();
  }
  lastTypes(): number[] {
    return this.sent.map((p) => p[0]! >> 4);
  }
}

/** A socket whose `close()` does nothing before it opens, as React Native's does. */
class LateSocket extends FakeSocket {
  override close(): void {
    if (this.readyState === 1) super.close();
  }
}

function str(s: string): number[] {
  const b = utf8Encode(s);
  return [b.length >> 8, b.length & 255, ...b];
}

function publishFrame(topic: string, payload: string, packetId: number, qos = 1): number[] {
  const body = [
    ...str(topic),
    ...(qos > 0 ? [packetId >> 8, packetId & 255] : []),
    ...utf8Encode(payload),
  ];
  return [0x30 | (qos << 1), ...encodeRemainingLength(body.length), ...body];
}

function subscribeFilters(frame: Uint8Array): { id: number; filters: string[] } {
  const reader = new MqttPacketReader();
  const [packet] = reader.push(frame);
  const body = packet!.body;
  const id = (body[0]! << 8) | body[1]!;
  const filters: string[] = [];
  let i = 2;
  while (i < body.length) {
    const len = (body[i]! << 8) | body[i + 1]!;
    filters.push(utf8Decode(body.slice(i + 2, i + 2 + len)));
    expect(body[i + 2 + len]).toBe(1);
    i += 3 + len;
  }
  return { id, filters };
}

describe("remaining length", () => {
  it.each([
    [0, [0x00]],
    [127, [0x7f]],
    [128, [0x80, 0x01]],
    [16_383, [0xff, 0x7f]],
    [16_384, [0x80, 0x80, 0x01]],
    [2_097_151, [0xff, 0xff, 0x7f]],
    [2_097_152, [0x80, 0x80, 0x80, 0x01]],
    [268_435_455, [0xff, 0xff, 0xff, 0x7f]],
  ])("encodes and decodes %i", (n, bytes) => {
    expect(encodeRemainingLength(n)).toEqual(bytes);
    expect(decodeRemainingLength(Uint8Array.from([0x30, ...bytes]), 1)).toEqual({
      value: n,
      next: 1 + bytes.length,
    });
  });

  it("refuses a length over the protocol's maximum", () => {
    expect(() => encodeRemainingLength(268_435_456)).toThrow();
  });

  it("asks for more bytes when the length is cut off", () => {
    expect(decodeRemainingLength(Uint8Array.from([0x30, 0x80]), 1)).toBeNull();
  });

  it("refuses a fifth length byte", () => {
    expect(() =>
      decodeRemainingLength(Uint8Array.from([0x30, 0x80, 0x80, 0x80, 0x80, 1]), 1),
    ).toThrow();
  });
});

describe("packet reader", () => {
  it.each([127, 128, 16_383, 16_384])(
    "reassembles a %i-byte packet split across frames",
    (size) => {
      const body = new Uint8Array(size).fill(7);
      const frame = Uint8Array.from([0x30, ...encodeRemainingLength(size), ...body]);
      const reader = new MqttPacketReader();
      const cut = Math.floor(frame.length / 3);
      expect(reader.push(frame.slice(0, 1))).toEqual([]);
      expect(reader.push(frame.slice(1, cut))).toEqual([]);
      const packets = reader.push(frame.slice(cut));
      expect(packets).toHaveLength(1);
      expect(packets[0]!.type).toBe(3);
      expect(packets[0]!.body.length).toBe(size);
    },
  );

  it("reads two packets from one frame", () => {
    const reader = new MqttPacketReader();
    const packets = reader.push(Uint8Array.from([0x20, 2, 0, 0, 0xd0, 0]));
    expect(packets.map((p) => p.type)).toEqual([2, 13]);
  });
});

describe("packet encoding", () => {
  it("encodes CONNECT with a clean session, username, password and keepalive", () => {
    const frame = encodeConnect({
      clientId: "c1",
      username: "?x-amz-customauthorizer-name=a",
      password: "t.s",
      keepaliveSeconds: 60,
    });
    const body = [
      ...str("MQTT"),
      4,
      0xc2,
      0,
      60,
      ...str("c1"),
      ...str("?x-amz-customauthorizer-name=a"),
      ...str("t.s"),
    ];
    expect([...frame]).toEqual([0x10, ...encodeRemainingLength(body.length), ...body]);
  });

  it("encodes SUBSCRIBE at QoS 1", () => {
    const frame = encodeSubscribe(258, ["a/b", "c"]);
    expect([...frame]).toEqual([0x82, 12, 1, 2, ...str("a/b"), 1, ...str("c"), 1]);
  });
});

describe("NoticeSubscriber", () => {
  let socket: FakeSocket;
  let notices: Array<{ topic: string; payload: string }>;
  let closes: NoticeCloseReason[];

  function make(SocketClass: typeof FakeSocket = FakeSocket): NoticeSubscriber {
    return new NoticeSubscriber({
      url: "wss://example-ats.iot.us-west-2.amazonaws.com/mqtt",
      clientId: "sktest-abc-0123456789abcdef",
      username: "?x-amz-customauthorizer-name=sktest-push",
      password: "ticket.sig",
      createSocket: (url, protocols) => {
        socket = new SocketClass(url, protocols);
        return socket;
      },
      onNotice: (topic, payload) => notices.push({ topic, payload: utf8Decode(payload) }),
      onClose: (reason) => closes.push(reason),
    });
  }

  async function connected(): Promise<NoticeSubscriber> {
    const sub = make();
    const done = sub.connect();
    socket.open();
    socket.deliver([0x20, 2, 0, 0]);
    await done;
    return sub;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    notices = [];
    closes = [];
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("opens the socket with the mqtt subprotocol and binary frames, then sends CONNECT", async () => {
    await connected();
    expect(socket.protocols).toEqual(["mqtt"]);
    expect(socket.binaryType).toBe("arraybuffer");
    expect(socket.lastTypes()).toEqual([1]);
  });

  it("rejects connect on a refused CONNACK and reports the close", async () => {
    const sub = make();
    const done = sub.connect();
    socket.open();
    socket.deliver([0x20, 2, 0, 5]);
    await expect(done).rejects.toThrow(/refused/);
    expect(socket.closed).toBe(true);
    expect(closes).toEqual(["refused"]);
  });

  it("rejects connect when the broker closes the socket before CONNACK", async () => {
    const sub = make();
    const done = sub.connect();
    socket.open();
    socket.dropByPeer();
    await expect(done).rejects.toThrow(/refused/);
    expect(closes).toEqual(["refused"]);
  });

  it("rejects connect after the CONNACK timeout", async () => {
    const sub = make();
    const done = sub.connect();
    socket.open();
    const assertion = expect(done).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(30_000);
    await assertion;
    expect(socket.closed).toBe(true);
  });

  it.each([
    [9, [8, 1]],
    [17, [8, 8, 1]],
    [8, [8]],
  ])("subscribes to %i filters in packets of at most 8", async (count, sizes) => {
    const sub = await connected();
    const topics = Array.from({ length: count }, (_, i) => `starkeep/p/lib/L/ch/app${i}`);
    const done = sub.subscribe(topics);
    const frames = socket.sent.slice(1);
    expect(frames.map((f) => subscribeFilters(f).filters.length)).toEqual(sizes);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(MAX_FILTERS_PER_SUBSCRIBE);
    for (const frame of frames) {
      const { id, filters } = subscribeFilters(frame);
      socket.deliver([0x90, 2 + filters.length, id >> 8, id & 255, ...filters.map(() => 1)]);
    }
    await expect(done).resolves.toEqual(topics.map(() => 1));
    expect(frames.flatMap((f) => subscribeFilters(f).filters)).toEqual(topics);
  });

  it("rejects a subscribe when the broker closes the connection instead of SUBACK", async () => {
    const sub = await connected();
    const done = sub.subscribe(["starkeep/p/lib/L/ch/x"]);
    socket.dropByPeer();
    await expect(done).rejects.toThrow(/closed/);
    expect(closes).toEqual(["closed"]);
  });

  it("rejects a subscribe after the SUBACK timeout and closes the connection", async () => {
    const sub = await connected();
    const done = sub.subscribe(["starkeep/p/lib/L/ch/x"]);
    const assertion = expect(done).rejects.toThrow(/SUBACK timed out/);
    await vi.advanceTimersByTimeAsync(20_000);
    await assertion;
    expect(socket.closed).toBe(true);
    expect(closes).toEqual(["closed"]);
  });

  it("keeps a subscribed connection open past the SUBACK timeout", async () => {
    const sub = await connected();
    const done = sub.subscribe(["starkeep/p/lib/L/ch/x"]);
    const { id } = subscribeFilters(socket.sent.at(-1)!);
    socket.deliver([0x90, 3, id >> 8, id & 255, 1]);
    await done;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(closes).toEqual([]);
  });

  it("delivers a QoS 1 notice and acknowledges it with PUBACK", async () => {
    await connected();
    socket.deliver(publishFrame("starkeep/p/lib/L/ch/notes", '{"v":1}', 0x0102));
    expect(notices).toEqual([{ topic: "starkeep/p/lib/L/ch/notes", payload: '{"v":1}' }]);
    expect([...socket.sent.at(-1)!]).toEqual([0x40, 2, 1, 2]);
  });

  it("delivers a QoS 0 notice without PUBACK", async () => {
    await connected();
    socket.deliver(publishFrame("t", "x", 0, 0));
    expect(notices).toEqual([{ topic: "t", payload: "x" }]);
    expect(socket.lastTypes()).toEqual([1]);
  });

  it("sends PINGREQ every 60 s and closes when the broker stops answering", async () => {
    await connected();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socket.lastTypes()).toEqual([1, 12]);
    socket.deliver([0xd0, 0]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socket.lastTypes()).toEqual([1, 12, 12]);
    expect(socket.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socket.closed).toBe(true);
    expect(closes).toEqual(["keepalive"]);
  });

  it("sends DISCONNECT on a local close, reports it once and stops pinging", async () => {
    const sub = await connected();
    sub.close();
    expect(socket.lastTypes()).toEqual([1, 14]);
    expect(socket.closed).toBe(true);
    expect(closes).toEqual(["local"]);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(socket.lastTypes()).toEqual([1, 14]);
    sub.close();
    expect(closes).toEqual(["local"]);
  });

  it("closes a socket that opens after a local close, and sends nothing on it", async () => {
    const sub = make(LateSocket);
    const done = sub.connect();
    sub.close();
    await expect(done).rejects.toThrow(/closed/);
    expect(socket.closed).toBe(false);
    socket.open();
    expect(socket.closed).toBe(true);
    expect(socket.sent).toEqual([]);
    expect(closes).toEqual(["local"]);
  });

  it("closes a socket that opens after the CONNACK timeout, and sends nothing on it", async () => {
    const done = make(LateSocket).connect();
    const refused = expect(done).rejects.toThrow(/timed out/);
    await vi.runOnlyPendingTimersAsync();
    await refused;
    socket.open();
    expect(socket.closed).toBe(true);
    expect(socket.sent).toEqual([]);
    expect(closes).toEqual(["refused"]);
  });

  it("reports a peer close once", async () => {
    await connected();
    socket.dropByPeer();
    expect(closes).toEqual(["closed"]);
  });

  it("closes on a malformed packet", async () => {
    await connected();
    socket.deliver([0x30, 0x80, 0x80, 0x80, 0x80, 0x01]);
    expect(socket.closed).toBe(true);
    expect(closes).toEqual(["protocol"]);
  });

  it("offers no way to publish", () => {
    const sub = make() as unknown as Record<string, unknown>;
    expect(sub.publish).toBeUndefined();
  });
});
