/**
 * The exchange's change notice (STA-353, requirements R5, R6 and R10): an
 * exchange that applied rows publishes one notice for its channel after the
 * rows committed, an exchange that applied nothing publishes none, and a
 * failed publish leaves the exchange's answer as it is.
 *
 * The harness lives in `notice-harness.ts`.
 */
import { describe, expect, it, vi } from "vitest";
import { PublishCommand } from "@aws-sdk/client-iot-data-plane";
import { dataRecordObjectKey, serializeHLC } from "@starkeep/protocol-primitives";
import { TEST_USER_ID } from "./user-token.js";
import { fakeDsqlWithGrants, recordRow, type FakeDsql } from "./fake-dsql.js";
import {
  NS_SELECT,
  context,
  iotMock,
  notesNamespace,
  recordPublishes,
  signedEvent,
  useNoticeHarness,
} from "./notice-harness.js";

const { handler, setDbFactory } = useNoticeHarness();

function exchange(appId: string, body: unknown): Promise<{ statusCode: number; body: string }> {
  return handler()(
    signedEvent({ appId, method: "POST", subPath: "/sync/exchange", body }),
    context,
  );
}

const RECORDS_SELECT = /select \* from "common_data"\."records"/;
const RECORDS_INSERT = /insert into "common_data"\."records"/;
const RECORDS_BY_ID = /from "common_data"\."records" where "id" in/;
const RECORDS_NODE_WATERMARKS =
  /select "node_id", max\("updated_at"\).*from "common_data"\."node_watermarks_records" /;
const VALID_HASH = "b".repeat(64);

function record(id: string, nodeId: string, wallTime: number) {
  const hlc = { wallTime, counter: 0, nodeId };
  return {
    id,
    kind: "data",
    type: "image/jpeg",
    originAppId: "photos",
    createdAt: hlc,
    updatedAt: hlc,
    deletedAt: null,
    version: 1,
    contentHash: VALID_HASH,
    objectStorageKey: dataRecordObjectKey(TEST_USER_ID, "image/jpeg", VALID_HASH),
    mimeType: "image/jpeg",
    sizeBytes: 3,
    originalFilename: null,
    parentId: null,
    label: null,
  };
}

/** A Drive store that holds none of the pushed records and applies each. */
function applyingStore(): FakeDsql {
  const db = fakeDsqlWithGrants()
    .on(RECORDS_BY_ID, [])
    // The insert returns the id of each row it wrote.
    .on(RECORDS_INSERT, (q) =>
      q.values.filter((v) => /^r\d$/.test(String(v))).map((id) => ({ id })),
    )
    .on(RECORDS_SELECT, [])
    .on(RECORDS_NODE_WATERMARKS, []);
  setDbFactory(db);
  return db;
}

const NOTES_INSERT = /insert into "app_data"\."notesapp__notes"/;

/** A store for the app `notesapp`, whose inserts answer with `written`. */
function appStore(written: (q: { values: unknown[] }) => Record<string, unknown>[]): FakeDsql {
  const db = fakeDsqlWithGrants()
    .on(NS_SELECT, [notesNamespace("notesapp")])
    .on(NOTES_INSERT, written);
  setDbFactory(db);
  return db;
}

function appRow(id: string, nodeId: string, wallTime: number) {
  const timestamp = { wallTime, counter: 0, nodeId };
  return {
    timestamp,
    appId: "notesapp",
    table: "notes",
    op: "insert",
    row: {
      id,
      text: "hi",
      updated_at: serializeHLC(timestamp),
      node_id: nodeId,
      deleted_at: null,
    },
  };
}

describe("the exchange's rows notice", () => {
  it("publishes one notice for Drive's channel after the applied rows committed (R5, R6)", async () => {
    const db = applyingStore();
    const sent = recordPublishes(db);
    const res = await exchange("starkeep-drive", {
      watermarks: {},
      records: [record("r1", "laptop", 1_000), record("r2", "laptop", 2_000)],
    });
    expect(res.statusCode).toBe(200);
    expect(sent).toEqual([
      {
        topic: `starkeep/teststack/lib/${TEST_USER_ID}/ch/starkeep-drive`,
        body: {
          v: 1,
          kind: "rows",
          hlc: serializeHLC({ wallTime: 2_000, counter: 0, nodeId: "laptop" }),
          origin: "laptop",
        },
        sqlBefore: expect.any(Array),
      },
    ]);
    // The insert of both records ran, and so did the exchange's reads after it,
    // before the publish started: the notice follows the answer.
    expect(sent[0]!.sqlBefore.filter((sql) => RECORDS_INSERT.test(sql))).toHaveLength(1);
    expect(sent[0]!.sqlBefore).toEqual(db.log.map((q) => q.text));
  });

  it("publishes one notice for an app's channel for the app rows that changed (R6)", async () => {
    const db = appStore((q) => (q.values.includes("n2") ? [] : [{ written: 1 }]));
    const sent = recordPublishes(db);
    const res = await exchange("notesapp", {
      watermarks: {},
      appSyncableRows: [appRow("n1", "laptop", 3_000), appRow("n2", "phone", 4_000)],
    });
    expect(res.statusCode).toBe(200);
    // n2 lost last-writer-wins, so only n1 counts: its stamp and its author.
    expect(sent.map(({ topic, body }) => ({ topic, body }))).toEqual([
      {
        topic: `starkeep/teststack/lib/${TEST_USER_ID}/ch/notesapp`,
        body: {
          v: 1,
          kind: "rows",
          hlc: serializeHLC({ wallTime: 3_000, counter: 0, nodeId: "laptop" }),
          origin: "laptop",
        },
      },
    ]);
  });

  it("names the merged row's own change, so the device that sent an edit hears of the result", async () => {
    const namespace = notesNamespace("notesapp");
    const [table] = JSON.parse(namespace["tables_json"] as string) as [object];
    const tables_json = JSON.stringify([{ ...table, fieldHlcs: true }]);
    const at = (wallTime: number, nodeId = "phone") =>
      serializeHLC({ wallTime, counter: 0, nodeId });
    const stored = { ...appRow("n1", "phone", 5_000).row, _starkeep_field_hlcs: null };
    const db = fakeDsqlWithGrants()
      .on(NS_SELECT, [{ ...namespace, tables_json }])
      .on(/from \(select 1\) .*join "app_data"\."notesapp__notes"/, [stored])
      .on(/"_starkeep_field_hlcs" from "app_data"\."notesapp__notes"/, [stored])
      .on(/update "app_data"\."notesapp__notes"/, [{ written: 1 }]);
    setDbFactory(db);
    const sent = recordPublishes(db);
    // The laptop changed the text last, and knows less about the deletion.
    const fieldHlcs = { at: at(6_000, "laptop"), rest: at(1_000), fields: {} };
    const edit = {
      ...appRow("n1", "laptop", 6_000),
      fieldHlcs: JSON.stringify({ ...fieldHlcs, fields: { text: at(6_000, "laptop") } }),
    };
    const res = await exchange("notesapp", { watermarks: {}, appSyncableRows: [edit] });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).mergedTables).toEqual(["notesapp.notes"]);
    expect(sent).toHaveLength(1);
    const { hlc, origin } = sent[0]!.body as { hlc: string; origin: string };
    expect(["laptop", "phone"]).not.toContain(origin);
    expect(hlc > at(6_000, "laptop")).toBe(true);
    expect(hlc.endsWith(origin)).toBe(true);
  });

  it("publishes nothing when no pushed app row changed the table (R6)", async () => {
    const db = appStore(() => []);
    const sent = recordPublishes(db);
    const res = await exchange("notesapp", {
      watermarks: {},
      appSyncableRows: [appRow("n1", "laptop", 3_000)],
    });
    expect(res.statusCode).toBe(200);
    expect(db.calls(NOTES_INSERT)).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  it("publishes nothing for an exchange that applied nothing (R6)", async () => {
    const db = applyingStore();
    const sent = recordPublishes(db);
    const res = await exchange("starkeep-drive", { watermarks: {} });
    expect(res.statusCode).toBe(200);
    expect(sent).toEqual([]);
  });

  it("publishes nothing for rows the cloud already holds (R6)", async () => {
    const held = record("r1", "laptop", 5_000);
    const db = fakeDsqlWithGrants()
      .on(RECORDS_BY_ID, [
        recordRow({
          id: held.id,
          type: held.type,
          created_at: serializeHLC(held.createdAt),
          updated_at: serializeHLC(held.updatedAt),
        }),
      ])
      .on(RECORDS_SELECT, [])
      .on(RECORDS_NODE_WATERMARKS, []);
    setDbFactory(db);
    const sent = recordPublishes(db);
    const res = await exchange("starkeep-drive", {
      watermarks: {},
      records: [record("r1", "laptop", 1_000)],
    });
    expect(res.statusCode).toBe(200);
    expect(db.calls(RECORDS_INSERT)).toHaveLength(0);
    expect(sent).toEqual([]);
  });

  it("publishes nothing on a cloud that offers no notices", async () => {
    const db = applyingStore();
    const sent = recordPublishes(db);
    delete process.env.STARKEEP_PUSH_ENDPOINT;
    const res = await exchange("starkeep-drive", {
      watermarks: {},
      records: [record("r1", "laptop", 1_000)],
    });
    expect(res.statusCode).toBe(200);
    expect(db.calls(RECORDS_INSERT)).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  it("answers the exchange as usual when the publish fails, and logs once (R10)", async () => {
    applyingStore();
    iotMock.on(PublishCommand).rejects(new Error("ServiceUnavailableException"));
    const warn = vi.mocked(console.warn);
    warn.mockClear();
    const res = await exchange("starkeep-drive", {
      watermarks: {},
      records: [record("r1", "laptop", 1_000)],
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ records: [], hasMore: false });
    const lines = warn.mock.calls
      .map((args) => String(args[0]))
      .filter((line) => line.includes("push-publish-failed"));
    expect(lines).toHaveLength(1);
  });
});
