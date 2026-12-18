/**
 * A fake AWS IoT Core notice broker for integration tests (STA-353).
 *
 * The broker runs aedes behind a `ws` server on loopback, so the notice
 * subscriber meets an independent MQTT implementation (plan decision "The
 * fake broker runs aedes"). Hooks mirror the behaviour of IoT Core with the
 * deployment's custom authorizer, as probe P2 of the plan observed it:
 *
 * - CONNECT needs the username `?x-amz-customauthorizer-name=<authorizer>`, a
 *   ticket that verifies under the deployment's key and prefix, and a client
 *   id that starts with the ticket's prefix. Anything else closes the socket
 *   with no CONNACK.
 * - A SUBSCRIBE for a topic the ticket does not name closes the connection.
 * - A SUBSCRIBE with more than 8 filters closes the connection.
 * - Any PUBLISH from a client closes the connection: the authorizer grants no
 *   Publish.
 * - A connection ends when its ticket ends.
 *
 * Tests publish notices with {@link FakeNoticeBroker.publish}, drop every
 * connection with {@link FakeNoticeBroker.dropAll}, and make every CONNECT
 * fail, as a throttled authorizer does, with
 * {@link FakeNoticeBroker.setRefuseConnects}.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Duplex } from "node:stream";
import { Aedes, type Client } from "aedes";
import { WebSocketServer, type WebSocket } from "ws";
import {
  MAX_FILTERS_PER_SUBSCRIBE,
  MqttPacketReader,
  noticeConnectUsername,
  noticeTopic,
  verifyNoticeTicket,
  utf8Encode,
  type NoticeTicketPayload,
} from "@starkeep/protocol-primitives";

/** Options of {@link startFakeNoticeBroker}. */
export interface FakeNoticeBrokerOptions {
  /** The ticket key, as the cloud data server holds it. */
  key: string;
  /** The deployment's stack prefix. */
  prefix: string;
  /** The custom authorizer's name. Defaults to `<prefix>-push`. */
  authorizer?: string;
  /** The current time in epoch seconds. Defaults to the wall clock. */
  nowSeconds?: () => number;
}

/** A running fake broker. */
export interface FakeNoticeBroker {
  /** `ws://127.0.0.1:<port>/mqtt`. */
  url: string;
  /** `127.0.0.1:<port>`, what the cloud would name as its endpoint. */
  endpoint: string;
  authorizer: string;
  /** Publishes a notice at QoS 1 to every subscriber of `topic`. */
  publish(topic: string, body: Uint8Array | string): Promise<void>;
  /** Closes every client connection, as the service does during maintenance. */
  dropAll(): void;
  /** While on, every CONNECT closes with no CONNACK. */
  setRefuseConnects(refuse: boolean): void;
  /** The number of open, accepted connections. */
  connectedCount(): number;
  /** Every CONNECT attempt so far, accepted or not. */
  connectAttempts(): number;
  /** Every topic each accepted subscription named, in order. */
  subscriptions(): string[];
  close(): Promise<void>;
}

function countFilters(body: Uint8Array): number {
  let count = 0;
  let i = 2;
  while (i + 1 < body.length) {
    const length = (body[i]! << 8) | body[i + 1]!;
    i += 2 + length + 1;
    count += 1;
  }
  return count;
}

/** Starts a fake broker on a free loopback port. */
export async function startFakeNoticeBroker(
  options: FakeNoticeBrokerOptions,
): Promise<FakeNoticeBroker> {
  const authorizer = options.authorizer ?? `${options.prefix}-push`;
  const now = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const tickets = new WeakMap<Client, NoticeTicketPayload>();
  const sockets = new WeakMap<Duplex, WebSocket>();
  const endTimers = new Map<Client, ReturnType<typeof setTimeout>>();
  const clients = new Set<Client>();
  const subscribed: string[] = [];
  let refuseConnects = false;
  let attempts = 0;

  const terminate = (client: Client): void => {
    sockets.get(client.conn as Duplex)?.terminate();
  };

  const broker = await Aedes.createBroker({
    authenticate(client, username, password, done) {
      attempts += 1;
      const refuse = (): void => {
        terminate(client);
        done(null, false);
      };
      if (refuseConnects || username !== noticeConnectUsername(authorizer) || !password) {
        return refuse();
      }
      const check = verifyNoticeTicket(password.toString("utf8"), options.key, {
        nowSeconds: now(),
        prefix: options.prefix,
      });
      if (!check.ok || !client.id.startsWith(check.payload.cid)) return refuse();
      tickets.set(client, check.payload);
      const lifeMs = (check.payload.exp - now()) * 1000;
      endTimers.set(
        client,
        setTimeout(() => client.close(), lifeMs),
      );
      done(null, true);
    },
    authorizeSubscribe(client, subscription, done) {
      const ticket = tickets.get(client);
      const granted =
        ticket !== undefined &&
        ticket.ch.some((ch) => noticeTopic(ticket.p, ticket.lib, ch) === subscription.topic);
      if (!granted) {
        terminate(client);
        return done(new Error("subscription not granted"));
      }
      subscribed.push(subscription.topic);
      done(null, { ...subscription, qos: Math.min(subscription.qos, 1) as 0 | 1 });
    },
    authorizePublish(client, _packet, done) {
      if (client !== null) {
        terminate(client);
        return done(new Error("publish not granted"));
      }
      done(null);
    },
  });

  broker.on("clientReady", (client) => clients.add(client));
  broker.on("clientDisconnect", (client) => {
    clients.delete(client);
    const timer = endTimers.get(client);
    if (timer !== undefined) clearTimeout(timer);
    endTimers.delete(client);
  });

  const http: Server = createServer();
  const wss = new WebSocketServer({
    server: http,
    path: "/mqtt",
    handleProtocols: (protocols) => (protocols.has("mqtt") ? "mqtt" : false),
  });

  wss.on("connection", (ws) => {
    const reader = new MqttPacketReader();
    const stream = new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, callback) {
        if (ws.readyState === ws.OPEN) ws.send(chunk, callback);
        else callback();
      },
      final(callback) {
        ws.close();
        callback();
      },
      destroy(error, callback) {
        ws.terminate();
        callback(error);
      },
    });
    sockets.set(stream, ws);
    ws.on("message", (data: Buffer) => {
      let packets;
      try {
        packets = reader.push(new Uint8Array(data));
      } catch {
        ws.terminate();
        return;
      }
      for (const p of packets) {
        const tooMany = p.type === 8 && countFilters(p.body) > MAX_FILTERS_PER_SUBSCRIBE;
        if (p.type === 3 || tooMany) {
          ws.terminate();
          return;
        }
      }
      stream.push(data);
    });
    ws.on("close", () => stream.destroy());
    ws.on("error", () => stream.destroy());
    broker.handle(stream);
  });

  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as AddressInfo;
  const endpoint = `127.0.0.1:${port}`;

  return {
    url: `ws://${endpoint}/mqtt`,
    endpoint,
    authorizer,
    publish(topic, body) {
      const payload = Buffer.from(typeof body === "string" ? utf8Encode(body) : body);
      return new Promise((resolve, reject) =>
        broker.publish(
          { cmd: "publish", topic, payload, qos: 1, retain: false, dup: false },
          (error) => (error ? reject(error) : resolve()),
        ),
      );
    },
    dropAll() {
      for (const ws of wss.clients) ws.terminate();
    },
    setRefuseConnects(refuse) {
      refuseConnects = refuse;
    },
    connectedCount: () => clients.size,
    connectAttempts: () => attempts,
    subscriptions: () => [...subscribed],
    async close() {
      for (const timer of endTimers.values()) clearTimeout(timer);
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => http.close(() => resolve()));
      await new Promise<void>((resolve) => broker.close(() => resolve()));
    },
  };
}
