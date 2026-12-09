/**
 * The first setup file of every unit project (see `unitProject()` in
 * vitest.shared.ts). A unit test never reaches the network or an AWS account:
 *
 * - Every `AWS_*` variable goes, `AWS_PROFILE` included, before a test file
 *   loads. A test that needs one sets it itself. Processes a test starts
 *   inherit the cleared environment.
 * - A TCP connection to any host other than loopback fails at once, as a
 *   refused connection does, and fails the test that opened it, even when the
 *   code under test swallows the error. `net`, `tls`, `http`, `https` and
 *   `fetch` all connect through `net.Socket.prototype.connect`. Unix sockets
 *   and named pipes pass.
 * - A name under the reserved `.invalid` domain (RFC 2606) fails the same way
 *   but leaves the test passing. No such name ever reaches a host, and tests
 *   aim at one, such as `aurora.invalid`, to model an unreachable service.
 *
 * The guard covers this process only. A child process gets the cleared
 * environment but no socket guard.
 */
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
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h === "::1" || h === "0:0:0:0:0:0:0:1" || h === "::" || h === "0.0.0.0") return true;
  const v4 = h.startsWith("::ffff:") ? h.slice("::ffff:".length) : h;
  return net.isIPv4(v4) && v4.startsWith("127.");
}

/** Whether `host` lies under `.invalid`, which never resolves (RFC 2606). */
function isReservedInvalid(host: string | undefined): boolean {
  const h = (host ?? "").toLowerCase().replace(/\.$/, "");
  return h === "invalid" || h.endsWith(".invalid");
}

/** The host and port, or the pipe path, of a `Socket.connect` call. */
function target(args: unknown[]): { host?: string; port?: unknown; path?: string } {
  // `net.connect` hands `Socket.connect` its normalized arguments as one array.
  const list = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
  const first = list[0];
  if (first !== null && typeof first === "object") {
    const o = first as { host?: string; port?: unknown; path?: string };
    return { host: o.host, port: o.port, path: o.path };
  }
  if (typeof first === "string" && !/^\d+$/.test(first)) return { path: first };
  return { port: first, host: typeof list[1] === "string" ? list[1] : undefined };
}

function install(): Guard {
  const guard: Guard = { refused: [] };
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    const { host, port, path } = target(args);
    if (path === undefined && !isLoopback(host)) {
      const where = `${host}:${String(port)}`;
      if (!isReservedInvalid(host)) guard.refused.push(where);
      const error = Object.assign(
        new Error(
          `A unit test may not connect to ${where}. Unit tests reach only loopback; ` +
            "stub the call, or move the test to an integration or cloud tier (vitest.unit-setup.ts).",
        ),
        { code: "ECONNREFUSED" },
      );
      process.nextTick(() => this.destroy(error));
      return this;
    }
    return (connect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof connect;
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
