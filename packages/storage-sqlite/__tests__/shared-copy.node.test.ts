/** Two processes on the copy of shared entries in one data folder (STA-463). */
import { mkdtempSync, rmSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COPY_WAITING_COLUMN,
  createHLCClock,
  serializeHLC,
  type HLCClock,
} from "@starkeep/protocol-primitives";
import type { RawDatabase } from "@starkeep/storage-adapter";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sharedCopyTableName } from "../src/index.js";
import {
  APP,
  entriesOf,
  installShared,
  openCopy,
  openStore,
  sharedTable,
  storedRow,
} from "./helpers/shared-copy.js";

const ANNA = { personId: "anna", mayDeleteAny: false };

let folder: string;
let here: RawDatabase;
let there: RawDatabase;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "shared-copy-"));
  here = openStore(join(folder, "data.db"));
  there = openStore(join(folder, "data.db"));
  installShared(here, [sharedTable("todos", "everyone", true)]);
  openCopy(here, ANNA.personId);
});
afterEach(() => {
  for (const db of [here, there]) (db as unknown as DatabaseSync).close();
  rmSync(folder, { recursive: true, force: true });
});

/** The entry as the file holds it, with the names of its waiting fields. */
function stored() {
  const { title, done, [COPY_WAITING_COLUMN]: waiting } = storedRow(here, "todos", "1")!;
  const { fields } = JSON.parse(String(waiting)) as { fields: object };
  return { title, done, waiting: Object.keys(fields) };
}

it("a write ends no waiting change that another process stores at the same moment", async () => {
  await entriesOf(here, ANNA).insertRow("todos", { id: "1", title: "Milk" });
  const clock = createHLCClock({ nodeId: "here" });
  /** Takes its time after the read and before the write, when the other process writes. */
  const meets: HLCClock = {
    ...clock,
    receive(time) {
      const at = serializeHLC(createHLCClock({ nodeId: "there" }).receive(time));
      there
        .prepare(
          `UPDATE "${sharedCopyTableName(APP, "todos")}"
           SET title = 'Bread', updated_at = ?, ${COPY_WAITING_COLUMN} = ? WHERE id = '1'`,
        )
        .run(at, JSON.stringify({ added: false, fields: { title: at } }));
      return clock.receive(time);
    },
  };
  const ticks = entriesOf(here, ANNA, meets).updateRow("todos", { id: "1" }, { done: true });
  await expect(ticks).rejects.toThrow("locked");
  expect(stored()).toEqual({ title: "Bread", done: null, waiting: ["title"] });
  await entriesOf(here, ANNA).updateRow("todos", { id: "1" }, { done: true });
  expect(stored()).toEqual({ title: "Bread", done: 1, waiting: ["title", "done"] });
});
