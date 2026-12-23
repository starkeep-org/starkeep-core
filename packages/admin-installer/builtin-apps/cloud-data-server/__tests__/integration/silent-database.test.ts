/**
 * The real `pg` client against a database that goes silent (STA-492, STA-449).
 * A small server stands in for DSQL on loopback and stops answering at a
 * chosen point: at once, inside the TLS handshake, after the sign-in, or at
 * the close. The limits run on the real clock, so each test takes seconds.
 */
import net from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { appCall, context, setCloudEnv, standInAws } from "../app-calls.js";
import { installUserTokenFixture } from "../user-token.js";
import { __setPlatformStateReaderForTests } from "../../src/platform-state.js";

/** Where `pg` connects instead of DSQL, and whether it asks for TLS. */
const target = vi.hoisted(() => ({ port: 0, tls: false }));

vi.mock("pg", async (importOriginal) => {
  const actual = await importOriginal<typeof import("pg")>();
  class LoopbackClient extends actual.default.Client {
    constructor(config: import("pg").ClientConfig) {
      super({
        ...config,
        host: "127.0.0.1",
        port: target.port,
        ssl: target.tls ? config.ssl : false,
      });
    }
  }
  return { ...actual, default: { ...actual.default, Client: LoopbackClient } };
});

/** One message of the PostgreSQL protocol: a type, a length and a body. */
function message(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.write(type);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}
const SIGNED_IN = message("R", Buffer.from([0, 0, 0, 0]));
const READY = message("Z", Buffer.from("I"));
const DONE = message("C", Buffer.from("SELECT 0\0"));

type Connection = (socket: net.Socket) => void;
const silent: Connection = () => {};
/** Agrees to TLS, and never answers the handshake. */
const silentInTls: Connection = (socket) => {
  socket.once("data", () => socket.write("S"));
};
/** Signs the client in, and hands each later message to `then`. */
const signsIn =
  (then: Connection): Connection =>
  (socket) => {
    socket.once("data", () => {
      socket.write(Buffer.concat([SIGNED_IN, READY]));
      then(socket);
    });
  };
/** Answers each statement, and ignores the client's goodbye. */
const neverCloses = signsIn((socket) => {
  socket.on("data", (data) => {
    if (data.toString("latin1", 0, 1) === "Q") socket.write(Buffer.concat([DONE, READY]));
  });
});

let server: net.Server;
let sockets: net.Socket[];
/** How many connections the data server closed. */
let closed = 0;
let handler: (typeof import("../../src/api-handler.js"))["handler"];
let userToken = "";

/** Serve the first connection with the first script, and so on; the last one repeats. */
async function listen(...scripts: Connection[]): Promise<void> {
  server = net.createServer({ allowHalfOpen: true }, (socket) => {
    socket.on("error", () => {});
    socket.on("end", () => (closed += 1));
    const script = scripts[Math.min(sockets.length, scripts.length - 1)]!;
    sockets.push(socket);
    script(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  target.port = (server.address() as AddressInfo).port;
}

async function timed<T>(work: () => Promise<T>): Promise<{ result: T; seconds: number }> {
  const start = performance.now();
  const result = await work();
  return { result, seconds: (performance.now() - start) / 1000 };
}

beforeAll(async () => {
  setCloudEnv();
  process.env.STARKEEP_DEVICE_USER_POOL_CLIENT_ID = "test-device-client";
  ({ token: userToken } = await installUserTokenFixture());
  ({ handler } = await import("../../src/api-handler.js"));
});

beforeEach(() => {
  standInAws();
  sockets = [];
  closed = 0;
  target.tls = false;
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});

afterEach(() => {
  for (const socket of sockets) socket.destroy();
  server.close();
});

const health = () => handler(appCall("photos", "GET", "/health", userToken), context);

describe("a database that accepts connections and goes silent", () => {
  it("costs a request two connections of 5 seconds, before and inside TLS, and ends in a 503 (CLOUD-RUN-102)", async () => {
    target.tls = true;
    await listen(silent, silentInTls);
    const { result, seconds } = await timed(health);
    expect(result.statusCode).toBe(503);
    expect(sockets).toHaveLength(2);
    expect(seconds).toBeGreaterThan(9.5);
    expect(seconds).toBeLessThan(15);
  });

  it("answers a data request within 20 seconds, the check for an upgrade included (CLOUD-RUN-102)", async () => {
    __setPlatformStateReaderForTests(null);
    await listen(silent);
    const { result, seconds } = await timed(() =>
      handler(appCall("photos", "GET", "/data/types", userToken), context),
    );
    expect(result.statusCode).toBe(503);
    expect(seconds).toBeGreaterThan(14);
    expect(seconds).toBeLessThan(20);
  });

  it("costs a request one connection of 5 seconds when the next one opens (CLOUD-RUN-101)", async () => {
    await listen(silent, neverCloses);
    const { result, seconds } = await timed(health);
    expect(result.statusCode).toBe(200);
    expect(sockets).toHaveLength(2);
    // The second connection never finishes its close, which ends after 2 seconds.
    expect(seconds).toBeLessThan(9.5);
  });

  it("holds the sign-in configuration for 5 seconds, and leaves no connection open (CLOUD-RUN-104)", async () => {
    __setPlatformStateReaderForTests(null);
    await listen(signsIn(silent));
    const { result, seconds } = await timed(() =>
      handler({ rawPath: "/auth/config", requestContext: { http: { method: "GET" } } }, context),
    );
    expect(result.statusCode).toBe(200);
    expect(seconds).toBeGreaterThan(4.5);
    expect(seconds).toBeLessThan(8);
    await vi.waitFor(() => expect(closed).toBe(1));
  });
});
