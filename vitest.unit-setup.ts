/**
 * The first setup file of every unit project (see `unitProject()` in
 * vitest.shared.ts). A unit test never reaches the network or an AWS account:
 *
 * - Every `AWS_*` variable goes, `AWS_PROFILE` included, before a test file
 *   loads. A test that needs one sets it itself. Processes a test starts
 *   inherit the cleared environment.
 * - A TCP connection or a UDP datagram to any host other than loopback fails
 *   at once, as a refused connection does, and fails the test that opened it,
 *   even when the code under test swallows the error. `net`, `tls`, `http`,
 *   `https`, `http2` and `fetch` all connect through
 *   `net.Socket.prototype.connect`, and `dgram` sends through
 *   `dgram.Socket.prototype.send` and `connect`. A host name is refused before
 *   any DNS lookup. Unix sockets and named pipes pass.
 * - A name under the reserved `.invalid` domain (RFC 2606) fails the same way
 *   but leaves the test passing. No such name ever reaches a host, and tests
 *   aim at one, such as `aurora.invalid`, to model an unreachable service.
 *
 * The guard covers this process only. A child process gets the cleared
 * environment but no socket guard.
 */
import dgram from "node:dgram";
import net from "node:net";
import { afterAll, afterEach } from "vitest";

for (const key of Object.keys(process.env)) {
  if (key.startsWith("AWS_")) delete process.env[key];
}

interface Guard {
  refused: string[];
}

const GUARD = Symbol.for("starkeep.unit-network-guard");
const holder = globalThis as typeof globalThis & { [GUARD]?: Guard };

/** Whether `host` names this machine. A missing host means localhost. */
function isLoopback(host: string | undefined): boolean {
  if (host === undefined || host === "") return true;
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  // Only "localhost" itself: the system resolver may send a name under
  // `.localhost` to DNS, which can answer with any address.
  if (h === "localhost") return true;
  if (h === "::1" || h === "0:0:0:0:0:0:0:1" || h === "::" || h === "0.0.0.0") return true;
  const v4 = h.startsWith("::ffff:") ? h.slice("::ffff:".length) : h;
  return net.isIPv4(v4) && v4.startsWith("127.");
}

/** Whether `host` lies under `.invalid`, which never resolves (RFC 2606). */
function isReservedInvalid(host: string | undefined): boolean {
  const h = (host ?? "").toLowerCase().replace(/\.$/, "");
  return h === "invalid" || h.endsWith(".invalid");
}

/**
 * The host and port, or the pipe path, of a `Socket.connect` call, read as Node
 * reads them: `net.connect` hands `Socket.connect` its arguments normalized, as
 * one array, and Node's own `_normalizeArgs` reads the other forms, so a port
 * such as "0x1bb" counts as a port, not a pipe path.
 */
function target(args: unknown[]): { host?: string; port?: unknown; path?: string } {
  const normalize = (net as unknown as { _normalizeArgs(a: unknown[]): unknown[] })._normalizeArgs;
  const list = Array.isArray(args[0]) ? (args[0] as unknown[]) : normalize(args);
  const { host, port, path } = list[0] as { host?: string; port?: unknown; path?: unknown };
  // `Socket.connect` opens a pipe only for a truthy path; "" and null mean TCP.
  return path ? { path: String(path) } : { host, port };
}

/** The error a refused connection gets, as if the host refused it. */
function refusal(where: string): Error {
  return Object.assign(
    new Error(
      `A unit test may not connect to ${where}. Unit tests reach only loopback; ` +
        "stub the call, or move the test to an integration or cloud tier (vitest.unit-setup.ts).",
    ),
    { code: "ECONNREFUSED" },
  );
}

function install(): Guard {
  const guard: Guard = { refused: [] };
  /** Whether to refuse `host`; records the refusal unless the name lies under `.invalid`. */
  const refuses = (host: string | undefined, port: unknown): string | undefined => {
    if (isLoopback(host)) return undefined;
    const where = `${host}:${String(port)}`;
    if (!isReservedInvalid(host)) guard.refused.push(where);
    return where;
  };

  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    const { host, port, path } = target(args);
    const where = path === undefined ? refuses(host, port) : undefined;
    if (where !== undefined) {
      const error = refusal(where);
      process.nextTick(() => this.destroy(error));
      return this;
    }
    return (connect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof connect;

  // UDP: `send(msg, [offset, length,] port, address, cb)` and `connect(port, address, cb)`.
  // The only string after the first argument is the address; without one, Node sends to
  // loopback or to the address `connect` already passed through here.
  const udp = (
    original: (...a: unknown[]) => unknown,
    skip: number,
  ): ((this: dgram.Socket, ...a: unknown[]) => unknown) =>
    function (this: dgram.Socket, ...args: unknown[]) {
      const rest = args.slice(skip);
      const host = rest.find((a): a is string => typeof a === "string");
      const where = host === undefined ? undefined : refuses(host, rest[rest.indexOf(host) - 1]);
      if (where === undefined) return original.apply(this, args);
      const error = refusal(where);
      const callback = [...args].reverse().find((a) => typeof a === "function") as
        | ((e: Error) => void)
        | undefined;
      process.nextTick(() => (callback ? callback(error) : this.emit("error", error)));
      return undefined;
    };
  const send = dgram.Socket.prototype.send as (...a: unknown[]) => unknown;
  const udpConnect = dgram.Socket.prototype.connect as (...a: unknown[]) => unknown;
  dgram.Socket.prototype.send = udp(send, 1) as typeof dgram.Socket.prototype.send;
  dgram.Socket.prototype.connect = udp(udpConnect, 0) as typeof dgram.Socket.prototype.connect;
  return guard;
}

const guard = (holder[GUARD] ??= install());

function failOnRefusals(): void {
  if (guard.refused.length === 0) return;
  const refused = guard.refused.splice(0);
  throw new Error(
    `This test tried to connect to ${refused.join(", ")}. Unit tests reach only loopback; ` +
      "stub the call, or move the test to an integration or cloud tier (vitest.unit-setup.ts).",
  );
}

afterEach(failOnRefusals);
afterAll(failOnRefusals);
