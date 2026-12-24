import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StarkeepId } from "@starkeep/protocol-primitives";
import {
  add,
  automaticWrite,
  library,
  oldSizeReport,
  remove,
  restore,
  states,
  sync,
  type Device,
  type Version,
} from "./sync-test-harness/deletion-library.js";
import type { Side } from "./sync-test-harness/types.js";

/**
 * Every history of a few actions on one photo, with a cloud and two computers.
 * The expected state is the member's last action, wherever it happened and
 * whoever had heard of it.
 */

beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

const TIMEOUT_MS = 300_000;

/** Deletes, Restores, Adds again, Writes a derived fact. */
const ACTIONS = ["D", "R", "A", "W"] as const;
type Step = readonly [side: number, action: (typeof ACTIONS)[number] | "sync"];
const STEPS: readonly Step[] = [
  ...[0, 1, 2].flatMap((side) => ACTIONS.map((action) => [side, action] as const)),
  [1, "sync"],
  [2, "sync"],
];
const SIDES = ["cloud", "laptop", "desktop"];

/** Take the field out of every stored row, as rows from before the update have it. */
async function emptyLiveSince(sides: readonly Side[], id: StarkeepId): Promise<void> {
  for (const { db } of sides) {
    const { liveSince: _, ...row } = (await db.get(id))!;
    await db.put(row);
  }
}

/** How the photo looks on every side before the first action. */
type Start = "added" | "added by older code" | "deleted by older code";

/** The state that the last action asks for, and the one that the sides hold. */
async function play(cloudVersion: Version, versions: Version[], start: Start, steps: Step[]) {
  const { cloud, devices } = await library(versions, { cloud: cloudVersion });
  const sides = [cloud, ...devices.map((d) => d.side)];
  const { id } = await add(sides[1]!);
  if (start !== "added") await oldSizeReport(sides[1]!, id);
  if (start === "deleted by older code") await remove(sides[1]!, id);
  const pass = async (count: number) => {
    let sent = 0;
    for (let i = 0; i < count; i += 1) for (const d of devices) sent += await d.round();
    return sent;
  };
  await pass(2);
  if (start !== "added") await emptyLiveSince(sides, id);

  let expected = start === "deleted by older code" ? "deleted" : "live";
  for (const [who, action] of steps) {
    if (action === "sync") {
      await devices[who - 1]!.round();
      continue;
    }
    const side = sides[who]!;
    const deleted = (await side.db.get(id))!.deletedAt !== null;
    // Only a deleted photo can come back, and only a live one can change.
    if (deleted !== (action === "R" || action === "A")) return null;
    if (action === "D") await remove(side, id);
    else if (action === "R") await restore(side, id);
    else if (action === "A") await add(side);
    else await automaticWrite(side, id);
    if (action !== "W") expected = action === "D" ? "deleted" : "live";
  }
  await pass(5);
  const settled = (await pass(1)) === 0;
  const held = [...new Set(await states(id, cloud, devices))].join(" and ");
  return { expected, held, settled };
}

async function everyHistory(
  length: number,
  [cloud, ...devices]: [Version, ...Version[]],
  start: Start = "added",
) {
  const result = {
    histories: 0,
    lost: [] as string[],
    back: [] as string[],
    other: [] as string[],
  };
  const walk = async (steps: Step[]): Promise<void> => {
    if (steps.length > 0) {
      const end = await play(cloud, devices, start, steps);
      if (end === null) return;
      result.histories += 1;
      const name = steps.map(([who, action]) => `${SIDES[who]} ${action}`).join(", ");
      if (!end.settled || end.held.includes(" and ")) result.other.push(name);
      else if (end.held !== end.expected)
        (end.expected === "live" ? result.lost : result.back).push(name);
    }
    if (steps.length < length) for (const step of STEPS) await walk([...steps, step]);
  };
  await walk([]);
  return result;
}

const NONE = { lost: [], back: [], other: [] };

describe("every history of one photo ends in the member's last action", () => {
  it(
    "[SYNC-610] on rows of this version",
    async () => {
      const { histories, ...wrong } = await everyHistory(4, ["new", "new", "new"]);
      expect(wrong).toEqual(NONE);
      expect(histories).toBeGreaterThan(4_000);
    },
    TIMEOUT_MS,
  );

  it(
    "[SYNC-614] on rows that older code wrote before every side was updated",
    async () => {
      const live = await everyHistory(4, ["new", "new", "new"], "added by older code");
      const { histories, ...wrong } = live;
      expect(wrong).toEqual(NONE);
      expect(histories).toBeGreaterThan(4_000);

      const trashed = await everyHistory(4, ["new", "new", "new"], "deleted by older code");
      expect(trashed).toMatchObject(NONE);
      expect(trashed.histories).toBeGreaterThan(4_000);
    },
    TIMEOUT_MS,
  );

  it(
    "while one side still runs older code, and no restored photo is lost",
    async () => {
      const mixes: Array<[Version, Version, Version]> = [
        ["new", "old", "new"],
        ["new", "old", "old"],
        ["old", "new", "new"],
      ];
      for (const mix of mixes) {
        const { lost, other, back, histories } = await everyHistory(3, mix);
        expect({ lost, other }, mix.join(" ")).toEqual({ lost: [], other: [] });
        // A write of older code counts as a restore, as in that version.
        for (const name of back) expect(name).toMatch(/ W/);
        expect(histories).toBeGreaterThan(300);
      }
    },
    TIMEOUT_MS,
  );
});
