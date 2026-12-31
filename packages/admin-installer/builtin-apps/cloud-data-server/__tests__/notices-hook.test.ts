/**
 * The write routes' change notice (STA-353, requirement R7, SYNC-403): a
 * successful write through `/data/*` sends one rows notice on Drive's
 * channel, and one through `/app-data/*` on the app's own channel, with the
 * cloud clock's stamp after the write and no origin. A read, a refused write
 * and a public share send none. The delegated branch's job run is tested in
 * `handler-delegation.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { PublishCommand } from "@aws-sdk/client-iot-data-plane";
import { deserializeHLC } from "@starkeep/protocol-primitives";
import { TEST_USER_ID } from "./user-token.js";
import { READ_BEFORE_WRITE, fakeDsqlWithGrants, recordRow } from "./fake-dsql.js";
import {
  NS_SELECT,
  context,
  iotMock,
  notesNamespace,
  recordPublishes,
  signedEvent,
  useNoticeHarness,
} from "./notice-harness.js";
import { writeNoticeChannel } from "../src/notices.js";

const { handler, setDbFactory } = useNoticeHarness();

const RECORDS_SELECT = /select \* from "common_data"\."records"/;
const LABELS_INSERT = /insert into "common_data"\."record_labels"/;
const LABELS_BY_IDS = /from "common_data"\."record_labels" where "record_id" in/;
const LABEL_KEYS_SELECT = /from "platform"\."app_label_keys"/;
const NOTES_INSERT = /insert into "app_data"\."notesapp__notes"/;

const topic = (channel: string) => `starkeep/teststack/lib/${TEST_USER_ID}/ch/${channel}`;

describe("a write through the cloud's routes (SYNC-403)", () => {
  it("sends one rows notice on Drive's channel for a label written in the cloud", async () => {
    const db = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "read" }])
      .on(LABEL_KEYS_SELECT, [{ app_id: "annotator", key: "faces-detected", description: "d" }])
      .on(RECORDS_SELECT, [recordRow({ id: "rec1", type: "image/jpeg" })])
      .on(LABELS_BY_IDS, [])
      .on(LABELS_INSERT, []);
    setDbFactory(db);
    const sent = recordPublishes(db);
    const res = await handler()(
      signedEvent({
        appId: "annotator",
        method: "POST",
        subPath: "/data/labels",
        body: {
          labels: [
            { recordId: "rec1", key: "faces-detected" },
            { recordId: "rec1", key: "faces-detected", value: "2" },
          ],
        },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    expect(sent.map((s) => s.topic)).toEqual([topic("starkeep-drive")]);
    const body = sent[0]!.body;
    expect(body).toMatchObject({ v: 1, kind: "rows", origin: null });
    // The cloud clock's stamp after the write: at or after the label's.
    const written = db.calls(LABELS_INSERT).flatMap((q) => q.values.map(String));
    const labelStamp = written.find((v) => /^[0-9a-f]{12}:/.test(v)) ?? "";
    expect(typeof body.hlc).toBe("string");
    expect(String(body.hlc) >= labelStamp).toBe(true);
    expect(deserializeHLC(String(body.hlc)).nodeId).toBeTruthy();
    // The publish ran after every statement of the write.
    expect(sent[0]!.sqlBefore).toEqual(db.log.map((q) => q.text));
  });

  it("sends one rows notice on the app's own channel for an app row written in the cloud", async () => {
    const db = fakeDsqlWithGrants()
      .on(NS_SELECT, [notesNamespace("notesapp")])
      .on(READ_BEFORE_WRITE, [])
      .on(NOTES_INSERT, [{ written: 1 }]);
    setDbFactory(db);
    const sent = recordPublishes(db);
    const res = await handler()(
      signedEvent({
        appId: "notesapp",
        method: "POST",
        subPath: "/app-data/db/notes",
        body: { row: { id: "n1", text: "hi" } },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    expect(sent.map((s) => s.topic)).toEqual([topic("notesapp")]);
    expect(sent[0]!.body).toMatchObject({ v: 1, kind: "rows", origin: null });
  });

  it("answers a cloud write as usual when its notice cannot be sent (SYNC-405)", async () => {
    const db = fakeDsqlWithGrants()
      .on(NS_SELECT, [notesNamespace("notesapp")])
      .on(READ_BEFORE_WRITE, [])
      .on(NOTES_INSERT, [{ written: 1 }]);
    setDbFactory(db);
    iotMock.on(PublishCommand).rejects(new Error("ServiceUnavailableException"));
    const res = await handler()(
      signedEvent({
        appId: "notesapp",
        method: "POST",
        subPath: "/app-data/db/notes",
        body: { row: { id: "n1", text: "hi" } },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true, changes: 1 });
    expect(db.calls(NOTES_INSERT)).toHaveLength(1);
  });

  it("sends nothing for a write the cloud refused", async () => {
    const db = fakeDsqlWithGrants().on(NS_SELECT, []);
    setDbFactory(db);
    const sent = recordPublishes(db);
    const res = await handler()(
      signedEvent({
        appId: "notesapp",
        method: "POST",
        subPath: "/app-data/db/notes",
        body: { row: { id: "n1", text: "hi" } },
      }),
      context,
    );
    expect(res.statusCode).toBe(404);
    expect(sent).toEqual([]);
  });

  it("sends nothing for a read", async () => {
    const db = fakeDsqlWithGrants()
      .on(NS_SELECT, [notesNamespace("notesapp")])
      .on(/from "app_data"\."notesapp__notes"/, []);
    setDbFactory(db);
    const sent = recordPublishes(db);
    const res = await handler()(
      signedEvent({ appId: "notesapp", method: "GET", subPath: "/app-data/db/notes" }),
      context,
    );
    expect(res.statusCode).toBe(200);
    expect(sent).toEqual([]);
  });
});

describe("writeNoticeChannel", () => {
  it("names Drive's channel for every write under /data", () => {
    for (const [method, path] of [
      ["POST", "/data/records"],
      ["POST", "/data/labels"],
      ["POST", "/data/labels/values"],
      ["POST", "/data/labels/retract"],
      ["POST", "/data/files"],
      ["POST", "/data/records/r1/metadata"],
      ["POST", "/data/records/r1/fidelity"],
      ["POST", "/data/records/r1/restore"],
      ["DELETE", "/data/records/r1"],
      ["POST", "/data/reap"],
    ] as const) {
      expect(writeNoticeChannel(method, path, "photos"), `${method} ${path}`).toBe(
        "starkeep-drive",
      );
    }
  });

  it("names the app's own channel for every write under /app-data", () => {
    for (const [method, path] of [
      ["POST", "/app-data/db/notes"],
      ["PATCH", "/app-data/db/notes"],
      ["DELETE", "/app-data/db/notes"],
      ["POST", "/app-data/files/media/a.mp3/record"],
      ["DELETE", "/app-data/files/media/a.mp3"],
    ] as const) {
      expect(writeNoticeChannel(method, path, "photos"), `${method} ${path}`).toBe("photos");
    }
  });

  it("names no channel for a read, a read that posts, a public share or another route", () => {
    for (const [method, path] of [
      ["GET", "/data/records"],
      ["HEAD", "/app-data/db/notes"],
      ["POST", "/data/records/changes"],
      ["POST", "/data/records/file-urls"],
      ["POST", "/app-data/file-urls"],
      ["POST", "/app-data/files/presign"],
      ["POST", "/data/public-shares"],
      ["PATCH", "/data/public-shares/s1"],
      ["DELETE", "/data/public-shares/s1"],
      ["POST", "/sync/exchange"],
      ["POST", "/files/presign"],
      ["POST", "/push/ticket"],
      ["POST", "/data/library-views"],
      ["POST", "/data/library-views/accept"],
      ["DELETE", "/data/library-views/11111111-1111-4111-8111-111111111111"],
      ["POST", "/data/library-views/11111111-1111-4111-8111-111111111111/records"],
      ["POST", "/datarecords"],
    ] as const) {
      expect(writeNoticeChannel(method, path, "photos"), `${method} ${path}`).toBeNull();
    }
  });
});
