/**
 * What the cloud answers while its database does not (STA-492, STA-449). The
 * suite drives the real client factory over a stand-in `pg` client, whose
 * connections open, fail or hang as each test scripts them. The connections
 * of the real `pg` client run in `integration/silent-database.test.ts`.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import { appCall, context, setCloudEnv, standInAws } from "./app-calls.js";
import { fakeDsqlWithGrants } from "./fake-dsql.js";
import { installUserTokenFixture } from "./user-token.js";
import { __setPlatformStateReaderForTests } from "../src/platform-state.js";
import type { DatabaseClient } from "@starkeep/storage-aurora-dsql";

const db = vi.hoisted(() => ({
  /** What the next connections do, in order. Past the end, each one opens. */
  connections: [] as Array<Error | Promise<void>>,
  /** What every connection past the script does instead of opening. */
  always: null as Error | null,
  connects: 0,
  ends: 0,
  query: null as null | ((text: string, values?: unknown[]) => Promise<{ rows: unknown[] }>),
}));

vi.mock("pg", async (importOriginal) => {
  const actual = await importOriginal<typeof import("pg")>();
  class StandInClient {
    on(): this {
      return this;
    }
    async connect(): Promise<void> {
      db.connects += 1;
      const next = db.connections.shift() ?? db.always;
      if (next instanceof Error) throw next;
      await next;
    }
    query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }> {
      return db.query!(text, values);
    }
    async end(): Promise<void> {
      db.ends += 1;
    }
  }
  return { ...actual, default: { ...actual.default, Client: StandInClient } };
});

const timedOut = () =>
  Object.assign(new Error("connect ETIMEDOUT 10.0.0.1:5432"), { code: "ETIMEDOUT" });
const refused = () =>
  Object.assign(new Error("unable to accept connection, access denied"), { code: "28000" });

const PHOTO = {
  type: "image/jpeg",
  contentType: "image/jpeg",
  contentHash: "b".repeat(64),
  sizeBytes: 3,
};

let handler: (typeof import("../src/api-handler.js"))["handler"];
let userToken = "";
let aws: ReturnType<typeof standInAws>;
let sql: ReturnType<typeof fakeDsqlWithGrants>;
let lines: string[];

beforeAll(async () => {
  setCloudEnv();
  process.env.STARKEEP_DEVICE_USER_POOL_CLIENT_ID = "test-device-client";
  ({ token: userToken } = await installUserTokenFixture());
  ({ handler } = await import("../src/api-handler.js"));
});

beforeEach(async () => {
  vi.useRealTimers();
  aws = standInAws();
  lines = [];
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => void lines.push(args.join(" ")));
  }
  db.connections = [];
  db.always = null;
  db.connects = 0;
  db.ends = 0;
  sql = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "readwrite" }]).on(
    /insert into "common_data"\."records"/,
    [],
  );
  const client: DatabaseClient = await sql.createClient({ hostname: "", region: "" });
  db.query = (text, values) => client.query(text, values);
});

const inserts = () => sql.calls(/insert into "common_data"\."records"/);
const connectLines = () => lines.filter((line) => line.includes("dsql connect for"));

describe("a database connection that does not open", () => {
  it("is replaced by a new one, and the write lands once (CLOUD-RUN-101)", async () => {
    db.connections = [timedOut()];
    const res = await handler(
      appCall("photos", "POST", "/data/records", userToken, PHOTO),
      context,
    );
    expect(res.statusCode).toBe(201);
    expect(inserts()).toHaveLength(1);
    expect(connectLines()).toEqual([
      expect.stringMatching(/no connection after \d+\.\ds \(connect ETIMEDOUT 10\.0\.0\.1:5432\)/),
      expect.stringMatching(/a new attempt opened in \d+\.\ds/),
    ]);
  });

  it("gives a 503 that asks for a repeat when the new one does not open either, and stores nothing (CLOUD-RUN-102)", async () => {
    // The first connection serves the check of the account's apps, which has a 503 of its own.
    db.connections = [Promise.resolve()];
    db.always = timedOut();
    const res = await handler(
      appCall("photos", "POST", "/data/records", userToken, PHOTO),
      context,
    );
    expect(res.statusCode).toBe(503);
    expect(res.headers?.["Retry-After"]).toBe("5");
    expect(JSON.parse(res.body)).toEqual({ error: "The cloud isn't answering. Try again." });
    expect(db.connects).toBe(3);
    expect(inserts()).toEqual([]);
    expect(aws.s3.commandCalls(PutObjectCommand)).toEqual([]);
  });

  it("does not use up the attempts for a refused sign-in, nor gain one from them", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const health = async () => {
      db.connects = 0;
      const answer = handler(appCall("photos", "GET", "/health", userToken), context);
      await vi.advanceTimersByTimeAsync(20_000);
      return (await answer).statusCode;
    };
    db.query = async () => ({ rows: [] });

    db.connections = [timedOut(), ...Array.from({ length: 5 }, refused)];
    expect(await health()).toBe(200);
    expect(db.connects).toBe(7);

    db.connections = [timedOut(), refused(), timedOut()];
    expect(await health()).toBe(503);
    expect(db.connects).toBe(3);
  });

  it("answers 500 to a failure that is no missing connection", async () => {
    db.query = async () => {
      throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    };
    db.connections = [new Error("self-signed certificate")];
    const res = await handler(appCall("photos", "GET", "/health", userToken), context);
    expect(res.statusCode).toBe(500);
    expect(db.connects).toBe(1);
  });
});

describe("a failure after the request reached the database", () => {
  it("answers 500 when the database stops answering after it received a write (CLOUD-RUN-103)", async () => {
    const answers = db.query!;
    db.query = async (text, values) => {
      if (!/^insert into "common_data"\."records"/.test(text)) return answers(text, values);
      throw Object.assign(new Error("read ETIMEDOUT"), { code: "ETIMEDOUT" });
    };
    const res = await handler(
      appCall("photos", "POST", "/data/records", userToken, PHOTO),
      context,
    );
    expect(res.statusCode).toBe(500);
    expect(res.headers).not.toHaveProperty("Retry-After");
  });

  it("answers 500 when a connection that had opened cannot be replaced (CLOUD-RUN-103)", async () => {
    db.connections = [Promise.resolve(), Promise.resolve(), Promise.resolve()];
    db.always = timedOut();
    const answers = db.query!;
    db.query = async (text, values) => {
      if (/access_grants/.test(text)) throw refused();
      return answers(text, values);
    };
    const res = await handler(
      appCall("photos", "POST", "/data/records", userToken, PHOTO),
      context,
    );
    expect(res.statusCode).toBe(500);
    expect(db.connects).toBe(5);
  });
});

describe("the check for a cloud upgrade", () => {
  const signInConfig = { rawPath: "/auth/config", requestContext: { http: { method: "GET" } } };

  /** Ask for the sign-in configuration, and expect it once the check gave up. */
  async function answersAfterTheLimit() {
    __setPlatformStateReaderForTests(null);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const start = Date.now();
    const answered = handler(signInConfig, context).then((res) => ({
      status: res.statusCode,
      afterMs: Date.now() - start,
    }));
    const unanswered = { status: 0, afterMs: Infinity };
    await vi.advanceTimersByTimeAsync(10_000);
    const answer = await Promise.race([answered, Promise.resolve(unanswered)]);
    expect(answer.status).toBe(200);
    expect(answer.afterMs).toBeGreaterThanOrEqual(5_000);
    expect(answer.afterMs).toBeLessThan(5_100);
  }

  it("gives up after 5 seconds on a connection that hangs, and closes it once it opens (CLOUD-RUN-104)", async () => {
    let open = () => {};
    db.connections = [new Promise<void>((resolve) => (open = resolve))];
    await answersAfterTheLimit();
    expect(db.ends).toBe(0);
    open();
    await vi.advanceTimersByTimeAsync(0);
    expect(db.ends).toBe(1);
  });

  it("closes a connection that replaces a refused one after the limit", async () => {
    let open = () => {};
    db.connections = [Promise.resolve(), new Promise<void>((resolve) => (open = resolve))];
    db.query = async () => {
      throw refused();
    };
    await answersAfterTheLimit();
    const before = db.ends;
    db.query = async () => ({ rows: [] });
    open();
    await vi.advanceTimersByTimeAsync(0);
    expect(db.ends).toBe(before + 1);
  });

  it("gives up after 5 seconds on a statement that hangs, and closes the connection (CLOUD-RUN-104)", async () => {
    db.query = () => new Promise(() => {});
    await answersAfterTheLimit();
    expect(db.ends).toBe(1);
  });
});
