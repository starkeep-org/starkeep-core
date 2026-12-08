/**
 * `createDsqlPool` against a server that never closes its side (STA-102).
 *
 * The fake server answers the startup handshake, then ignores everything,
 * including the Terminate message. Half-open mode keeps its side of the socket
 * open after the client's FIN, which is how a dead DSQL socket looks from the
 * client: `pool.end()` resolves, but the client's close never finishes.
 *
 * A connect or a statement that the server never answers fails within its
 * timeout, as an error the installer's retries take (STA-308).
 *
 * The test drives the real pg-pool and pg client.
 */
import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDsqlPool,
  DSQL_CLOSE_GRACE_MS,
  DSQL_CONNECT_TIMEOUT_MS,
  DSQL_QUERY_TIMEOUT_MS,
} from "../src/dsql-pool";
import { isTransientConnectionError } from "../src/retry-on-access-denied";

// AuthenticationOk ('R', length 8, code 0), then ReadyForQuery ('Z', length 5, idle).
const HANDSHAKE = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0, 0x5a, 0, 0, 0, 5, 0x49]);

const sockets = new Set<net.Socket>();

/**
 * A server that answers nothing after the handshake. With `handshake: false`
 * it answers nothing at all: the TCP connection opens and the startup message
 * gets no reply, as in the uninstall that hung for 30 minutes.
 */
async function startSilentServer(
  { handshake }: { handshake: boolean } = { handshake: true },
): Promise<{ server: net.Server; port: number }> {
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    if (handshake) socket.once("data", () => socket.write(HANDSHAKE));
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as net.AddressInfo).port };
}

describe("createDsqlPool", () => {
  let server: net.Server | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  async function endedPoolClient(closeGraceMs: number) {
    const started = await startSilentServer();
    server = started.server;
    const pool = createDsqlPool(
      { host: "127.0.0.1", port: started.port, user: "admin", database: "postgres", max: 1 },
      { label: "fake-cluster", closeGraceMs },
    );
    const client = await pool.connect();
    client.release();
    const closed = new Promise<void>((resolve) => client.once("end", () => resolve()));
    await pool.end();
    const stream = (client as unknown as { connection: { stream: net.Socket } }).connection.stream;
    return { stream, closed };
  }

  it("downgrades a socket error on a client the pool has already ended to a warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { stream } = await endedPoolClient(DSQL_CLOSE_GRACE_MS);

    // pg-pool leaves its idle listener on the ending client, so this error
    // reaches the pool. Without a pool listener, emit() throws and, outside a
    // test, crashes the process.
    const timeout = Object.assign(new Error("read ETIMEDOUT"), { code: "ETIMEDOUT" });
    expect(() => stream.emit("error", timeout)).not.toThrow();
    expect(warn).toHaveBeenCalledWith(
      "[diag] idle DSQL connection error (fake-cluster): read ETIMEDOUT",
    );
  });

  it("destroys a closing socket the server never closes once the grace period passes", async () => {
    const { stream, closed } = await endedPoolClient(50);

    // pool.end() has resolved, yet the socket is still open: the server
    // ignored Terminate and kept its side open.
    expect(stream.destroyed).toBe(false);
    await closed;
    expect(stream.destroyed).toBe(true);
  });
});

describe("createDsqlPool timeouts (STA-308)", () => {
  let server: net.Server | undefined;

  afterEach(async () => {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  async function poolOn(
    handshake: boolean,
    timeouts: { connectTimeoutMs?: number; queryTimeoutMs?: number },
  ) {
    const started = await startSilentServer({ handshake });
    server = started.server;
    return createDsqlPool(
      { host: "127.0.0.1", port: started.port, user: "admin", database: "postgres", max: 1 },
      { label: "fake-cluster", closeGraceMs: 50, ...timeouts },
    );
  }

  it(
    "fails a connect the server never answers within the connect timeout, as a retryable error (APP-LIFE-319)",
    { timeout: 5_000 },
    async () => {
      const pool = await poolOn(false, { connectTimeoutMs: 100 });
      const err = await pool.query("SELECT 1").then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(Error);
      expect(isTransientConnectionError(err)).toBe(true);
      await pool.end();
    },
  );

  it(
    "fails a statement the server never answers within the query timeout, as a retryable error (APP-LIFE-319)",
    { timeout: 5_000 },
    async () => {
      const pool = await poolOn(true, { queryTimeoutMs: 100 });
      const err = await pool.query("SELECT 1").then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(Error);
      expect(isTransientConnectionError(err)).toBe(true);
      await pool.end();
    },
  );

  it("sets both timeouts on every pool, with a statement limit above DSQL's own five-minute transaction limit", () => {
    const pool = createDsqlPool({ host: "127.0.0.1", max: 1 }, { label: "fake-cluster" });
    const options = (pool as unknown as { options: Record<string, unknown> }).options;
    expect(options.connectionTimeoutMillis).toBe(DSQL_CONNECT_TIMEOUT_MS);
    expect(options.query_timeout).toBe(DSQL_QUERY_TIMEOUT_MS);
    expect(DSQL_QUERY_TIMEOUT_MS).toBeGreaterThan(5 * 60_000);
    void pool.end();
  });
});
