/**
 * A minimal MQTT 3.1.1 subscriber over the platform `WebSocket` (STA-353).
 *
 * Devices only listen for change notices, so this client speaks the small,
 * fixed part of the protocol they need: CONNECT with a username and password,
 * SUBSCRIBE at QoS 1, PUBLISH receipt with PUBACK, PINGREQ and DISCONNECT.
 * It never publishes, and has no function that could: a device never sends a
 * notice (ACCESS-417).
 *
 * The client runs on Node 22 and later, in browsers and on React Native, which
 * all provide a `WebSocket`. It opens the socket with the `mqtt` subprotocol
 * and binary frames, as AWS IoT Core requires. AWS IoT Core accepts at most
 * {@link MAX_FILTERS_PER_SUBSCRIBE} filters per SUBSCRIBE packet, so
 * {@link NoticeSubscriber.subscribe} batches. IoT closes the whole connection
 * when one filter is not granted, so a caller subscribes only to the topics
 * its ticket names.
 */

import { utf8Decode, utf8Encode } from "../encoding/bytes.js";
import { NOTICE_TIMING } from "./backoff.js";

/** AWS IoT Core's limit on filters per SUBSCRIBE packet. */
export const MAX_FILTERS_PER_SUBSCRIBE = 8;

/** The longest remaining length MQTT can express in four bytes. */
const MAX_REMAINING_LENGTH = 268_435_455;

/** How long the subscriber waits for CONNACK or SUBACK. */
const ACK_TIMEOUT_MS = 20_000;

const CONNECT = 1;
const CONNACK = 2;
const PUBLISH = 3;
const PUBACK = 4;
const SUBSCRIBE = 8;
const SUBACK = 9;
const PINGREQ = 12;
const PINGRESP = 13;
const DISCONNECT = 14;

/** Encodes MQTT's variable-length remaining length. */
export function encodeRemainingLength(length: number): number[] {
  if (!Number.isInteger(length) || length < 0 || length > MAX_REMAINING_LENGTH) {
    throw new Error(`mqtt: remaining length ${length} out of range`);
  }
  const out: number[] = [];
  let n = length;
  do {
    let digit = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) digit |= 0x80;
    out.push(digit);
  } while (n > 0);
  return out;
}

/**
 * Decodes the remaining length that starts at `offset`. Returns null when the
 * bytes end before the length does; throws on a fifth length byte.
 */
export function decodeRemainingLength(
  bytes: Uint8Array,
  offset: number,
): { value: number; next: number } | null {
  let value = 0;
  let multiplier = 1;
  for (let i = 0; i < 4; i += 1) {
    const at = offset + i;
    if (at >= bytes.length) return null;
    const byte = bytes[at]!;
    value += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) return { value, next: at + 1 };
    multiplier *= 128;
  }
  throw new Error("mqtt: malformed remaining length");
}

function utf8Field(text: string): number[] {
  const bytes = utf8Encode(text);
  if (bytes.length > 0xffff) throw new Error("mqtt: string field too long");
  return [bytes.length >> 8, bytes.length & 0xff, ...bytes];
}

function packet(firstByte: number, body: number[]): Uint8Array {
  return Uint8Array.from([firstByte, ...encodeRemainingLength(body.length), ...body]);
}

/** CONNECT with a clean session, a username and a password. */
export function encodeConnect(options: {
  clientId: string;
  username: string;
  password: string;
  keepaliveSeconds: number;
}): Uint8Array {
  const flags = 0x80 | 0x40 | 0x02;
  return packet(CONNECT << 4, [
    ...utf8Field("MQTT"),
    4,
    flags,
    options.keepaliveSeconds >> 8,
    options.keepaliveSeconds & 0xff,
    ...utf8Field(options.clientId),
    ...utf8Field(options.username),
    ...utf8Field(options.password),
  ]);
}

/** SUBSCRIBE to `filters` at QoS 1. */
export function encodeSubscribe(packetId: number, filters: string[]): Uint8Array {
  return packet((SUBSCRIBE << 4) | 0x02, [
    packetId >> 8,
    packetId & 0xff,
    ...filters.flatMap((filter) => [...utf8Field(filter), 1]),
  ]);
}

/** One MQTT control packet. */
export interface MqttPacket {
  type: number;
  flags: number;
  body: Uint8Array;
}

/** Reassembles MQTT packets from WebSocket frames, which may split or join them. */
export class MqttPacketReader {
  private buffer = new Uint8Array(0);

  /** Adds a frame's bytes and returns every packet now complete. Throws on malformed input. */
  push(bytes: Uint8Array): MqttPacket[] {
    const joined = new Uint8Array(this.buffer.length + bytes.length);
    joined.set(this.buffer);
    joined.set(bytes, this.buffer.length);
    this.buffer = joined;
    const packets: MqttPacket[] = [];
    for (;;) {
      if (this.buffer.length < 2) break;
      const length = decodeRemainingLength(this.buffer, 1);
      if (length === null) break;
      const end = length.next + length.value;
      if (this.buffer.length < end) break;
      const first = this.buffer[0]!;
      packets.push({
        type: first >> 4,
        flags: first & 0x0f,
        body: this.buffer.slice(length.next, end),
      });
      this.buffer = this.buffer.slice(end);
    }
    return packets;
  }
}

/** The part of the platform `WebSocket` the subscriber uses. */
export interface WebSocketLike {
  binaryType: string;
  readyState: number;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

/** Opens a socket; the default uses the platform's global `WebSocket`. */
export type WebSocketFactory = (url: string, protocols: string[]) => WebSocketLike;

/**
 * Why a connection ended: `refused` before CONNACK accepted it, `closed` by
 * the broker or the network afterwards, `keepalive` when the broker stopped
 * answering pings, `protocol` on a malformed packet, `local` on
 * {@link NoticeSubscriber.close}.
 */
export type NoticeCloseReason = "refused" | "closed" | "keepalive" | "protocol" | "local";

/** Options of a {@link NoticeSubscriber}. */
export interface NoticeSubscriberOptions {
  /** `wss://<endpoint>/mqtt`. */
  url: string;
  clientId: string;
  username: string;
  password: string;
  /** Called for every PUBLISH the broker delivers. */
  onNotice: (topic: string, payload: Uint8Array) => void;
  /** Called once when the connection ends, for any reason. */
  onClose: (reason: NoticeCloseReason) => void;
  createSocket?: WebSocketFactory;
  keepaliveMs?: number;
}

function defaultSocket(url: string, protocols: string[]): WebSocketLike {
  const Ctor = (
    globalThis as { WebSocket?: new (url: string, protocols: string[]) => WebSocketLike }
  ).WebSocket;
  if (Ctor === undefined) throw new Error("mqtt: this platform has no WebSocket");
  return new Ctor(url, protocols);
}

function frameBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

interface Waiter {
  resolve: (codes: number[]) => void;
  reject: (error: Error) => void;
}

/** One notice connection: connect, subscribe, receive, close. */
export class NoticeSubscriber {
  private socket: WebSocketLike | null = null;
  private readonly reader = new MqttPacketReader();
  private connected = false;
  private ended = false;
  private nextPacketId = 1;
  private readonly subacks = new Map<number, Waiter>();
  private connack: { resolve: () => void; reject: (error: Error) => void } | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private ackTimer: ReturnType<typeof setTimeout> | null = null;
  private pingOutstanding = false;

  constructor(private readonly options: NoticeSubscriberOptions) {}

  /** Opens the socket and sends CONNECT. Resolves on an accepting CONNACK. */
  connect(): Promise<void> {
    if (this.socket !== null) throw new Error("mqtt: connect called twice");
    return new Promise<void>((resolve, reject) => {
      this.connack = { resolve, reject };
      const socket = (this.options.createSocket ?? defaultSocket)(this.options.url, ["mqtt"]);
      this.socket = socket;
      socket.binaryType = "arraybuffer";
      socket.onopen = () => {
        const keepaliveMs = this.options.keepaliveMs ?? NOTICE_TIMING.keepaliveMs;
        socket.send(
          encodeConnect({
            clientId: this.options.clientId,
            username: this.options.username,
            password: this.options.password,
            keepaliveSeconds: Math.round(keepaliveMs / 1000),
          }),
        );
      };
      socket.onmessage = (ev) => this.receive(ev.data);
      socket.onclose = () => this.end(this.connected ? "closed" : "refused");
      socket.onerror = () => undefined;
      this.ackTimer = setTimeout(
        () => this.end("refused", "mqtt: CONNACK timed out"),
        ACK_TIMEOUT_MS,
      );
    });
  }

  /**
   * Subscribes to `topics` at QoS 1, in packets of at most
   * {@link MAX_FILTERS_PER_SUBSCRIBE} filters. Resolves with the granted QoS
   * per topic, in order; rejects when the connection closes first, and closes
   * it when the broker leaves a packet without an answer.
   */
  async subscribe(topics: string[]): Promise<number[]> {
    if (!this.connected || this.socket === null) throw new Error("mqtt: not connected");
    const batches: Promise<number[]>[] = [];
    for (let i = 0; i < topics.length; i += MAX_FILTERS_PER_SUBSCRIBE) {
      const filters = topics.slice(i, i + MAX_FILTERS_PER_SUBSCRIBE);
      const id = this.takePacketId();
      batches.push(new Promise((resolve, reject) => this.subacks.set(id, { resolve, reject })));
      this.socket.send(encodeSubscribe(id, filters));
    }
    if (batches.length > 0) {
      this.ackTimer ??= setTimeout(
        () => this.end("closed", "mqtt: SUBACK timed out"),
        ACK_TIMEOUT_MS,
      );
    }
    return (await Promise.all(batches)).flat();
  }

  /** Sends DISCONNECT and closes the socket. Safe to call more than once. */
  close(): void {
    if (this.ended) return;
    if (this.connected && this.socket !== null && this.socket.readyState === 1) {
      this.socket.send(Uint8Array.from([DISCONNECT << 4, 0]));
    }
    this.end("local");
  }

  private takePacketId(): number {
    const id = this.nextPacketId;
    this.nextPacketId = id >= 0xffff ? 1 : id + 1;
    return id;
  }

  private receive(data: unknown): void {
    if (this.ended) return;
    const bytes = frameBytes(data);
    if (bytes === null) return this.end("protocol");
    let packets: MqttPacket[];
    try {
      packets = this.reader.push(bytes);
    } catch {
      return this.end("protocol");
    }
    for (const p of packets) {
      if (this.ended) return;
      this.handle(p);
    }
  }

  private handle(p: MqttPacket): void {
    switch (p.type) {
      case CONNACK: {
        if (this.ackTimer !== null) clearTimeout(this.ackTimer);
        this.ackTimer = null;
        const code = p.body[1];
        if (code !== 0) return this.end("refused", `mqtt: connection refused (${code})`);
        this.connected = true;
        this.startKeepalive();
        this.connack?.resolve();
        this.connack = null;
        return;
      }
      case SUBACK: {
        const id = (p.body[0]! << 8) | p.body[1]!;
        const waiter = this.subacks.get(id);
        this.subacks.delete(id);
        if (this.subacks.size === 0 && this.ackTimer !== null) {
          clearTimeout(this.ackTimer);
          this.ackTimer = null;
        }
        waiter?.resolve([...p.body.slice(2)]);
        return;
      }
      case PUBLISH:
        return this.handlePublish(p);
      case PINGRESP:
        this.pingOutstanding = false;
        return;
      default:
        return;
    }
  }

  private handlePublish(p: MqttPacket): void {
    const qos = (p.flags >> 1) & 0x03;
    const topicLength = (p.body[0]! << 8) | p.body[1]!;
    const topic = utf8Decode(p.body.slice(2, 2 + topicLength));
    let offset = 2 + topicLength;
    if (qos > 0) {
      const hi = p.body[offset]!;
      const lo = p.body[offset + 1]!;
      offset += 2;
      this.socket?.send(Uint8Array.from([PUBACK << 4, 2, hi, lo]));
    }
    this.options.onNotice(topic, p.body.slice(offset));
  }

  private startKeepalive(): void {
    const keepaliveMs = this.options.keepaliveMs ?? NOTICE_TIMING.keepaliveMs;
    this.pingTimer = setInterval(() => {
      if (this.pingOutstanding) return this.end("keepalive");
      this.pingOutstanding = true;
      this.socket?.send(Uint8Array.from([PINGREQ << 4, 0]));
    }, keepaliveMs);
  }

  private end(reason: NoticeCloseReason, message?: string): void {
    if (this.ended) return;
    this.ended = true;
    this.connected = false;
    if (this.pingTimer !== null) clearInterval(this.pingTimer);
    if (this.ackTimer !== null) clearTimeout(this.ackTimer);
    this.pingTimer = null;
    this.ackTimer = null;
    const socket = this.socket;
    if (socket !== null) {
      socket.onclose = null;
      socket.onmessage = null;
      // On Android, React Native's `close()` does nothing before the socket
      // opens (`close` in its `WebSocketModule.kt`), so a socket that opens
      // later closes then, without sending CONNECT.
      socket.onopen = () => socket.close();
      try {
        socket.close();
      } catch {
        // The socket is gone either way.
      }
    }
    const error = new Error(
      message ?? `mqtt: connection ${reason === "refused" ? "refused" : "closed"}`,
    );
    this.connack?.reject(error);
    this.connack = null;
    for (const waiter of this.subacks.values()) waiter.reject(error);
    this.subacks.clear();
    this.options.onClose(reason);
  }
}
