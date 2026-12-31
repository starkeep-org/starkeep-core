/**
 * The cloud data server's platform checks (STA-295, plan D9, D10, D13): the
 * sync version on health, the 426 gate on the platform's sync routes, the
 * maintenance 503, and the 503 with a log line when the database and the
 * build disagree on migrations.
 *
 * The routes these cases reach answer before any app role or database. A
 * request that passes the checks meets the signature check, where SSM holds
 * no secret for the app; the platform's state comes from the test seam.
 */
import { CLOUD_MIGRATION_CATALOG } from "../../../src/dsql-migrations/catalog.js";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { GetParameterCommand, ParameterNotFound, SSMClient } from "@aws-sdk/client-ssm";
import { PROTOCOL_VERSION, SYNC_PROTOCOL_VERSION } from "@starkeep/protocol-primitives";
import type { APIGatewayEvent, LambdaContext } from "../src/handler-utils.js";
import {
  __resetPlatformLogForTests,
  __setPlatformStateReaderForTests,
  createPlatformStateCache,
  isHealthRoute,
  platformRefusal,
  syncVersionRefusalFor,
  type PlatformState,
} from "../src/platform-state.js";
import { currentPlatformState } from "./platform-state-fixtures.js";

const context: LambdaContext = {
  invokedFunctionArn: "arn:aws:lambda:us-east-1:123456789012:function:teststack-cds",
};

let handler: (typeof import("../src/api-handler.js"))["handler"];
let errors: { mock: { calls: unknown[][] }; mockClear(): void };

const ssmMock = mockClient(SSMClient);
ssmMock.on(GetParameterCommand).rejects(new ParameterNotFound({ message: "none", $metadata: {} }));

beforeAll(async () => {
  process.env.STACK_PREFIX = "teststack";
  process.env.AURORA_ENDPOINT = "aurora.invalid";
  process.env.S3_BUCKET = "fake-bucket";
  process.env.AWS_REGION = "us-east-1";
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
  ({ handler } = await import("../src/api-handler.js"));
});

afterEach(() => {
  errors.mockClear();
  __resetPlatformLogForTests();
});

const event = (
  method: string,
  path: string,
  headers: Record<string, string> = {},
): APIGatewayEvent => ({
  rawPath: path,
  requestContext: { http: { method } },
  headers,
});

const body = (res: { body: string }) => JSON.parse(res.body) as Record<string, unknown>;

const AHEAD: PlatformState = {
  maintenance: null,
  ledger: [
    ...currentPlatformState().ledger!,
    {
      id: "0002_keys",
      kind: "breaking",
      startedAt: "t",
      finishedAt: "t",
      build: "b",
    },
  ],
};

describe("health", () => {
  it("reports the sync version beside the protocol version (SYNC-081)", async () => {
    const res = await handler(event("GET", "/health"), context);
    expect(body(res)).toEqual({
      status: "ok",
      protocolVersion: PROTOCOL_VERSION,
      syncProtocolVersion: 2,
      databaseUpgrade: CLOUD_MIGRATION_CATALOG.at(-1)!.id,
    });
  });

  it("names both health routes as the ones every state serves", () => {
    expect(isHealthRoute("GET", "/health")).toBe(true);
    expect(isHealthRoute("GET", "/apps/photos/health")).toBe(true);
    expect(isHealthRoute("POST", "/apps/photos/health")).toBe(false);
    expect(isHealthRoute("GET", "/apps/photos/sync/exchange")).toBe(false);
  });
});

describe("the sync version gate", () => {
  it.each([
    [1, "This device uses sync version 1, and the cloud uses 2. Update this device."],
    [3, "This device uses sync version 3, and the cloud uses 2. Update the cloud."],
  ])(
    "answers a device on sync version %s against a cloud at 2 with 426 and the side to update (SYNC-082)",
    (sent, message) => {
      const res = syncVersionRefusalFor({ "starkeep-sync-version": String(sent) }, 2);
      expect(res?.statusCode).toBe(426);
      expect(res?.headers?.["Starkeep-Sync-Version"]).toBe("2");
      expect(body(res!)).toEqual({ error: "sync-version", syncProtocolVersion: 2, message });
    },
  );

  it("refuses an exchange on another version before the signature check or any read", async () => {
    const res = await handler(
      event("POST", "/apps/photos/sync/exchange", { "Starkeep-Sync-Version": "3" }),
      context,
    );
    expect(res.statusCode).toBe(426);
    expect(body(res).message).toBe(
      "This device uses sync version 3, and the cloud uses 2. Update the cloud.",
    );
  });

  it("counts a sync request without the header as version 1 (SYNC-083)", async () => {
    expect(syncVersionRefusalFor({}, 1)).toBeNull();
    for (const [method, path] of [
      ["POST", "/apps/photos/sync/exchange"],
      ["POST", "/apps/photos/files/presign-batch"],
      ["GET", "/apps/photos/files/common-data%2Fu1%2Fimage%2Fh/presign"],
    ] as const) {
      const res = await handler(event(method, path), context);
      expect(res.statusCode, path).toBe(426);
      expect(body(res).message).toBe(
        "This device uses sync version 1, and the cloud uses 2. Update this device.",
      );
    }
  });

  it("lets a sync request on the cloud's own version through", async () => {
    const headers = { "Starkeep-Sync-Version": String(SYNC_PROTOCOL_VERSION) };
    const res = await handler(event("POST", "/apps/photos/sync/exchange", headers), context);
    expect(res.statusCode).not.toBe(426);
  });

  it("lets an app's own upload through, which names no sync version (SHARED-007)", async () => {
    const res = await handler(event("POST", "/apps/photos/files/presign"), context);
    expect(res.statusCode).not.toBe(426);
    // A sync client uses the same route, and names its version there.
    const device = { "Starkeep-Sync-Version": "3" };
    const refused = await handler(event("POST", "/apps/photos/files/presign", device), context);
    expect(refused.statusCode).toBe(426);
  });

  it("leaves requests that no sync client sends to the signature check", async () => {
    // The installer's probe sends these with no credentials and expects a refusal.
    for (const path of ["/apps/photos/files/probe", "/apps/photos/sync/exchange"]) {
      expect((await handler(event("GET", path), context)).statusCode, path).toBe(401);
    }
  });
});

describe("the maintenance flag", () => {
  it("answers every route but health with 503 upgrading and Retry-After 30 (CLOUD-SETUP-214)", async () => {
    __setPlatformStateReaderForTests(async () => ({
      ...currentPlatformState(),
      maintenance: { upgradingSince: "t", migrationId: "0002_keys", build: "b" },
    }));
    for (const [method, path] of [
      ["GET", "/auth/config"],
      ["POST", "/apps/photos/sync/exchange"],
      ["GET", "/apps/photos/data/records"],
    ] as const) {
      const res = await handler(event(method, path), context);
      expect(res.statusCode).toBe(503);
      expect(res.headers?.["Retry-After"]).toBe("30");
      expect(body(res)).toEqual({ error: "upgrading" });
    }
    expect((await handler(event("GET", "/health"), context)).statusCode).toBe(200);
  });

  it("answers a cloud app's data routes again once the flag clears, with no step from the app (MIGRATE-022)", async () => {
    let upgrading = true;
    __setPlatformStateReaderForTests(async () => ({
      ...currentPlatformState(),
      maintenance: upgrading ? { upgradingSince: "t", migrationId: "0002_keys", build: "b" } : null,
    }));
    const during = await handler(event("GET", "/apps/photos/data/records"), context);
    expect(during.statusCode).toBe(503);
    expect(body(during)).toEqual({ error: "upgrading" });
    upgrading = false;
    const after = await handler(event("GET", "/apps/photos/data/records"), context);
    expect(after.statusCode).not.toBe(503);
  });

  it("serves as before when the flag cannot be read", async () => {
    __setPlatformStateReaderForTests(async () => {
      throw new Error("connection refused");
    });
    const res = await handler(event("POST", "/apps/photos/sync/exchange"), context);
    expect(res.statusCode).not.toBe(503);
  });

  it("keeps the last state after a failed read, and tries again only after the cache period", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let reads = 0;
    let fail = false;
    let clock = 0;
    const upgrading: PlatformState = {
      ...currentPlatformState(),
      maintenance: { upgradingSince: "t", migrationId: "0002_keys", build: "b" },
    };
    const cache = createPlatformStateCache({
      read: async () => {
        reads++;
        if (fail) throw new Error("connection refused");
        return upgrading;
      },
      now: () => clock,
    });
    try {
      expect(await cache.get()).toEqual(upgrading);
      fail = true;
      clock = 10_000;
      expect(await cache.get()).toEqual(upgrading);
      // Requests within the period after the failure open no connection.
      clock = 15_000;
      expect(await cache.get()).toEqual(upgrading);
      expect(reads).toBe(2);
      clock = 20_000;
      await cache.get();
      expect(reads).toBe(3);
    } finally {
      warn.mockRestore();
    }
  });

  it("serves as before after a failed first read, and tries again only after the cache period", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let reads = 0;
    let clock = 0;
    const cache = createPlatformStateCache({
      read: async () => {
        reads++;
        throw new Error("connection refused");
      },
      now: () => clock,
    });
    try {
      expect(await cache.get()).toBeNull();
      clock = 9_999;
      expect(await cache.get()).toBeNull();
      expect(reads).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("is read once per cache period", async () => {
    let reads = 0;
    let clock = 0;
    const cache = createPlatformStateCache({
      read: async () => {
        reads++;
        return currentPlatformState();
      },
      now: () => clock,
    });
    await cache.get();
    clock = 9_999;
    await cache.get();
    expect(reads).toBe(1);
    clock = 10_000;
    await cache.get();
    expect(reads).toBe(2);
  });
});

describe("a database that disagrees with the build", () => {
  it("answers 503 and logs the command once, not a database error (MIGRATE-021)", async () => {
    const catalog = [
      { id: "0001_baseline", kind: "additive" as const },
      { id: "0002_note", kind: "additive" as const },
    ];
    const behind = currentPlatformState([catalog[0]!]);
    const first = platformRefusal(behind, catalog);
    platformRefusal(behind, catalog);
    expect(first?.statusCode).toBe(503);
    const logged = errors.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(logged).toEqual([
      "[platform-state] The cloud database is at 0001_baseline and this build needs 0002_note. Run `starkeep update --platform`.",
    ]);
  });

  // The deploy comes before such an upgrade, so members reach the new code
  // while the upgrade still waits (MIGRATE-579).
  it("serves while an upgrade that runs after the deploy waits, and names no such upgrade on health", () => {
    const catalog = [
      { id: "0001_baseline", kind: "additive" as const },
      { id: "0002_note", kind: "additive" as const },
      { id: "0003_later", kind: "additive" as const, afterDeploy: true as const },
    ];
    expect(platformRefusal(currentPlatformState(catalog.slice(0, 2)), catalog)).toBeNull();
    expect(platformRefusal(currentPlatformState(catalog), catalog)).toBeNull();
    expect(errors.mock.calls).toEqual([]);
    platformRefusal(currentPlatformState(catalog.slice(0, 1)), catalog);
    expect(errors.mock.calls.map((c: unknown[]) => String(c[0]))).toEqual([
      "[platform-state] The cloud database is at 0001_baseline and this build needs 0002_note. Run `starkeep update --platform`.",
    ]);
  });

  it("refuses a database ahead by an upgrade that changed stored data, and passes one ahead by an additive upgrade", async () => {
    __setPlatformStateReaderForTests(async () => AHEAD);
    const res = await handler(event("GET", "/auth/config"), context);
    expect(res.statusCode).toBe(503);
    expect(errors.mock.calls.map((c: unknown[]) => String(c[0]))).toContain(
      "[platform-state] The cloud database holds upgrade 0002_keys, which this build does not know. Run `starkeep update --platform`.",
    );
    const additive: PlatformState = {
      maintenance: null,
      ledger: [
        { ...AHEAD.ledger![1]!, id: "0002_note", kind: "additive" },
        ...currentPlatformState().ledger!,
      ],
    };
    expect(platformRefusal(additive)).toBeNull();
  });
});
