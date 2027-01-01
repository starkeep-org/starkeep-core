/** What the cloud's refusals do to the copies of every app on this computer (STA-463). */
import { DatabaseSync } from "node:sqlite";
import { sharedTableInfo } from "@starkeep/common-data-api";
import {
  APP_NOT_ALLOWED,
  EVERYONE_SET_ID,
  NO_COMMON_DATA,
  createHLCClock,
} from "@starkeep/protocol-primitives";
import type { RawDatabase } from "@starkeep/storage-adapter";
import {
  LOCAL_MIGRATIONS,
  createSharedCopyTables,
  migrateLocalStore,
  sharedCopyAccess,
  upsertAppSyncableNamespace,
} from "@starkeep/storage-sqlite";
import { expect, it } from "vitest";
import { createSharedEntriesOf } from "../shared-entries.js";

const column = { name: "id", type: "text", primaryKey: true, notNull: true } as const;
const TODOS = { name: "todos", changeBy: "everyone", offline: true, columns: [column] };

it.each([
  { code: NO_COMMON_DATA, told: ["league", "planner"], planner: "not-loaded" },
  { code: APP_NOT_ALLOWED, told: ["league"], planner: "open" },
] as const)("ends the copies that the refusal $code is about", ({ code, told, planner }) => {
  const db = new DatabaseSync(":memory:") as unknown as RawDatabase;
  migrateLocalStore(db as never, { migrations: LOCAL_MIGRATIONS });
  const heard: string[] = [];
  const entriesOf = createSharedEntriesOf({
    db,
    personId: () => "anna",
    clock: createHLCClock({ nodeId: "computer" }),
    onChange: (appId) => heard.push(appId),
  });
  const access = (appId: string) =>
    sharedCopyAccess(db, { appId, setId: EVERYONE_SET_ID, personId: "anna" }, "todos");
  for (const appId of ["league", "planner"]) {
    createSharedCopyTables(db, appId, [TODOS]);
    upsertAppSyncableNamespace(db, appId, [], false, [sharedTableInfo(TODOS)]);
    const part = entriesOf(appId);
    const set = { id: EVERYONE_SET_ID, tables: ["todos"], answers: [], news: [], mark: "m" };
    part.take(part.request(true)!.sent, {
      member: [{ id: EVERYONE_SET_ID, kind: "everyone" }],
      sets: [{ ...set, more: false }],
    });
    expect(access(appId)).toBe("open");
  }
  heard.length = 0;
  entriesOf("league").refused(code);
  expect(heard.sort()).toEqual(told);
  expect(access("league")).not.toBe("open");
  expect(access("planner")).toBe(planner);
});
