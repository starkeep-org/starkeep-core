/**
 * The bytes notice (STA-353, requirement R8, SYNC-404): an object that lands
 * in the files bucket sends one bytes notice on Drive's channel for a common
 * file, or on the app's channel for an app-private file, at most once every
 * five seconds per library and channel on one instance. Deletions, storage
 * class transitions and restores send none.
 */
import { describe, expect, it, vi } from "vitest";
import type { DatabaseAdapter } from "@starkeep/storage-adapter";
import { dataRecordObjectKey } from "@starkeep/protocol-primitives";
import { TEST_USER_ID } from "./user-token.js";
import { FakeDsql } from "./fake-dsql.js";
import { context, recordPublishes, useNoticeHarness } from "./notice-harness.js";
import {
  BYTES_NOTICE_INTERVAL_MS,
  BytesNoticeThrottle,
  NoticeBatch,
  bytesNoticeTarget,
} from "../src/notices.js";

const { handler, setDbFactory } = useNoticeHarness();

const HASH = "c".repeat(64);
const commonKey = (userId: string) => dataRecordObjectKey(userId, "image/jpeg", HASH);
const appKey = (appId: string, userId: string) => `apps/${appId}/${userId}/syncable/media/a.mp3`;

function s3Event(records: Array<{ eventName: string; key: string }>) {
  return {
    Records: records.map((r) => ({
      eventSource: "aws:s3",
      eventName: r.eventName,
      eventTime: new Date().toISOString(),
      s3: { bucket: { name: "fake-bucket" }, object: { key: encodeURIComponent(r.key) } },
    })),
  };
}

/** The availability path itself, loaded after the harness set the environment. */
async function handleS3Availability(
  ...args: Parameters<(typeof import("../src/api-handler.js"))["handleS3Availability"]>
) {
  const mod = await import("../src/api-handler.js");
  return mod.handleS3Availability(...args);
}

/** An availability store that holds nothing and accepts every write. */
const emptyAvailability = {
  getAvailability: async () => new Map(),
  putAvailability: async () => {},
} as unknown as DatabaseAdapter;

describe("an object that lands in the files bucket (SYNC-404)", () => {
  it("sends one bytes notice on Drive's channel for a common file", async () => {
    const db = new FakeDsql();
    setDbFactory(db);
    const sent = recordPublishes(db);
    const user = "bytes-user-1";
    await handler()(
      s3Event([
        { eventName: "ObjectCreated:Put", key: commonKey(user) },
        { eventName: "ObjectCreated:CompleteMultipartUpload", key: commonKey(user) },
      ]) as never,
      context,
    );
    expect(sent.map(({ topic, body }) => ({ topic, body }))).toEqual([
      {
        topic: `starkeep/teststack/lib/${user}/ch/starkeep-drive`,
        body: { v: 1, kind: "bytes", hlc: null, origin: null },
      },
    ]);
    // A created object writes no availability row.
    expect(db.log).toEqual([]);
  });

  it("sends one bytes notice on the app's channel for an app-private file", async () => {
    const db = new FakeDsql();
    setDbFactory(db);
    const sent = recordPublishes(db);
    await handler()(
      s3Event([{ eventName: "ObjectCreated:Put", key: appKey("notesapp", TEST_USER_ID) }]) as never,
      context,
    );
    expect(sent.map((s) => s.topic)).toEqual([
      `starkeep/teststack/lib/${TEST_USER_ID}/ch/notesapp`,
    ]);
  });

  it("logs one line per S3 invocation that names the alias S3 invoked (A171)", async () => {
    const db = new FakeDsql();
    setDbFactory(db);
    recordPublishes(db);
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      const event = s3Event([{ eventName: "ObjectCreated:Put", key: commonKey("bytes-user-9") }]);
      await handler()(event as never, {
        ...context,
        invokedFunctionArn: `${context.invokedFunctionArn}:notices`,
      });
      await handler()(event as never, context);
    } finally {
      spy.mockRestore();
    }
    const logged = lines
      .filter((l) => l.includes('"event":"s3-availability"'))
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(logged).toEqual([
      { event: "s3-availability", records: 1, qualifier: "notices" },
      { event: "s3-availability", records: 1, qualifier: null },
    ]);
  });

  it("sends nothing for a deletion, a transition, a restore or a key of nobody's data", async () => {
    const batch = new NoticeBatch();
    await handleS3Availability(
      s3Event([
        { eventName: "ObjectRemoved:Delete", key: commonKey("bytes-user-2") },
        { eventName: "LifecycleTransition", key: commonKey("bytes-user-2") },
        { eventName: "ObjectRestore:Completed", key: commonKey("bytes-user-2") },
        { eventName: "ObjectRestore:Delete", key: commonKey("bytes-user-2") },
        { eventName: "ObjectCreated:Put", key: "elsewhere/bytes-user-2/x" },
        { eventName: "ObjectCreated:Put", key: "apps/notesapp/bytes-user-2/private/x" },
      ]) as never,
      async () => emptyAvailability,
      undefined,
      { batch, throttle: new BytesNoticeThrottle(), nowMs: () => 0 },
    );
    expect(batch.size).toBe(0);
  });

  it("holds a second bytes notice for the same channel within five seconds", async () => {
    const throttle = new BytesNoticeThrottle();
    const land = async (nowMs: number, key: string) => {
      const batch = new NoticeBatch();
      await handleS3Availability(
        s3Event([{ eventName: "ObjectCreated:Put", key }]) as never,
        async () => emptyAvailability,
        undefined,
        { batch, throttle, nowMs: () => nowMs },
      );
      return batch.notices().map((n) => `${n.libraryId}/${n.channelId}`);
    };
    expect(await land(1_000, commonKey("u3"))).toEqual(["u3/starkeep-drive"]);
    expect(await land(1_000 + BYTES_NOTICE_INTERVAL_MS - 1, commonKey("u3"))).toEqual([]);
    // Another channel and another library each keep their own window.
    expect(await land(2_000, appKey("notesapp", "u3"))).toEqual(["u3/notesapp"]);
    expect(await land(2_000, commonKey("u4"))).toEqual(["u4/starkeep-drive"]);
    expect(await land(1_000 + BYTES_NOTICE_INTERVAL_MS, commonKey("u3"))).toEqual([
      "u3/starkeep-drive",
    ]);
  });
});

describe("bytesNoticeTarget", () => {
  it("names the library and channel of a common file and of an app-private file", () => {
    expect(bytesNoticeTarget(commonKey("u5"))).toEqual({
      libraryId: "u5",
      channelId: "starkeep-drive",
    });
    expect(bytesNoticeTarget(appKey("photos", "u5"))).toEqual({
      libraryId: "u5",
      channelId: "photos",
    });
  });

  it("names the group, and no person, for a file of a group (STA-625)", () => {
    const group = "set-00000000-0000-4000-8000-000000000001";
    expect(bytesNoticeTarget(`apps/league/${group}/syncable/a`)).toEqual({
      libraryId: group,
      channelId: "league",
    });
  });

  it("names nothing for a key outside both namespaces", () => {
    expect(bytesNoticeTarget("_starkeep/inventory/manifest.checksum")).toBeNull();
    expect(bytesNoticeTarget("apps/photos/u5/private/a")).toBeNull();
    expect(bytesNoticeTarget("apps/Bad+App/u5/syncable/a")).toBeNull();
  });
});
