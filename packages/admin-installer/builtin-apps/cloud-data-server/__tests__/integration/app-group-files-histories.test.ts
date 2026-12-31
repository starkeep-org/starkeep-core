/**
 * Random histories of the files of an app with groups (STA-625): uploads, late
 * bytes, confirmations, removals, changes of a right, deletions of groups, waiting,
 * and a failure of the database or of the storage at each point.
 *
 * A plain list of rules says after each step what everybody may open, and the cloud
 * has to agree. No confirmed file of a living group or of all users ever goes.
 */
import { DeleteObjectCommand } from "@aws-sdk/client-s3";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { AppSharedTable } from "@starkeep/admin-manifest";
import { EVERYONE_SET_ID, SHARED_FILES_MAX_BYTES } from "@starkeep/protocol-primitives";
import { sha256 } from "../fake-s3.js";
import { openLocalCloud, type LocalCloud } from "../local-cloud.js";

const APP = "league";
const FILES = "app_data.league___starkeep_shared_files";
const PEOPLE = ["olga", "will", "nora"] as const;
type Person = (typeof PEOPLE)[number];
type Right = "owner" | "write" | "read";
const table: AppSharedTable = {
  name: "tasks",
  columns: [{ name: "id", type: "text", notNull: true, primaryKey: true }],
  indexes: [],
  changeBy: "everyone",
  in: "groups",
};

let cloud: LocalCloud<Person>;
beforeAll(async () => {
  for (const method of ["error", "warn", "log"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  cloud = await openLocalCloud<Person>(
    { [APP]: { shared: [table], files: { everyone: true, groups: true } } },
    { olga: { name: "Olga" }, will: { name: "Will" }, nora: { name: "Nora" } },
  );
});
afterAll(() => cloud.close());

const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

interface File {
  readonly id: string;
  readonly owner: string;
  readonly by: Person;
  readonly text: string;
  readonly upload: { url: string; headers: Record<string, string> };
  age: number;
  arrived: boolean;
  kept: boolean;
  removed: boolean;
  /** What the row counts in the room. A confirmed file may stand for a large one. */
  bytes: number;
}

/** Each point at which a step can fail. */
const FAILURES = [
  /^select .*"platform"\."app_groups" as "g"/s,
  /^select "app_id", "id", "deleted_at_ms"/,
  /^update "platform"\."app_groups"/,
  /^select "group_files_enabled"/,
  /^select .*"app_data"\."league___starkeep_shared_files"/s,
  /^select distinct/,
  /^select "user_id", sum/,
  /^update "app_data"\."league___starkeep_shared_files"/,
  /^insert into "app_data"\."league___starkeep_shared_files"/,
  /^delete from "app_data"\."league___starkeep_shared_files"/,
  "storage",
] as const;

it("open and keep exactly what a plain list of rules names, over 2,000 random steps", async () => {
  const next = random(625);
  const upTo = (n: number) => Math.floor(next() * n);
  const pick = <T>(list: readonly T[]) => list[upTo(list.length)]!;
  const met = {
    opened: 0,
    refused: 0,
    full: 0,
    roomFromDeleted: 0,
    deleted: 0,
    failed: 0,
    kept: 0,
  };

  await cloud.reset();
  const ask = (who: Person, method: string, path: string, body?: unknown) =>
    cloud.ask(who, APP, method, `/app-data/sets${path}`, body, { appServer: true });

  const groups = new Map<string, Map<Person, Right>>();
  const deleted = new Set<string>();
  const files = new Map<string, File>();
  let made = 0;
  const makeGroup = async () => {
    const id = `set-00000000-0000-4000-8000-${String(++made).padStart(12, "0")}`;
    const owner = pick(PEOPLE);
    expect((await ask(owner, "POST", "/groups", { id })).status).toBe(200);
    groups.set(id, new Map([[owner, "owner"]]));
  };
  await makeGroup();
  await makeGroup();

  const rightOf = (who: Person, owner: string): Right | undefined =>
    owner === EVERYONE_SET_ID ? "write" : groups.get(owner)?.get(who);
  const mayWrite = (who: Person, owner: string) =>
    !["read", undefined].includes(rightOf(who, owner));
  const rowOf = async (file: File) =>
    (
      await cloud.database.query<{ kept: boolean; removed: boolean }>(
        `SELECT kept_at IS NOT NULL AS kept, removed_at IS NOT NULL AS removed
           FROM ${FILES} WHERE user_id = $1 AND id = $2`,
        [file.owner, file.id],
      )
    ).rows[0];
  /** What a person gets at an address for every file that the test knows. */
  const check = async (who: Person, address: string, step: string) => {
    const known = [...files.values()].slice(-90);
    const answer = await ask(who, "POST", `/${address}/files/links`, {
      files: known.map(({ id }) => ({ id, name: "x.png" })),
    });
    if (!rightOf(who, address)) {
      expect(answer.status, step).toBe(404);
      met.refused++;
      return;
    }
    const links = answer.body["links"] as { id: string; url: string }[];
    const wanted = known.filter((file) => file.owner === address && file.kept && !file.removed);
    expect(links.map(({ id }) => id).sort(), step).toEqual(wanted.map(({ id }) => id).sort());
    if (links.length === 0) return;
    const link = pick(links);
    const res = await fetch(link.url);
    expect(await res.text(), step).toBe(files.get(link.id)!.text);
    met.opened++;
  };

  for (let n = 0; n < 2000; n++) {
    const who = pick(PEOPLE);
    const address = pick([...groups.keys(), EVERYONE_SET_ID, ...[...deleted].slice(-1)]);
    const failure = next() < 0.2 ? pick(FAILURES) : null;
    const what = pick([
      "start", "start", "start", "keep", "keep", "keep", "keep",
      "remove", "right", "delete", "late bytes", "wait", "other address",
    ] as const); // prettier-ignore
    // A confirmation mostly names a recent upload.
    const file = pick([...files.values()].slice(what === "keep" ? -5 : -25));
    const step = `step ${n}: ${who}, ${what}, ${address}, ${String(failure)}`;
    const during = async <T>(work: () => Promise<T>): Promise<T> => {
      if (failure === null) return work();
      met.failed++;
      if (failure !== "storage") return cloud.without(failure, work);
      cloud.files.on(DeleteObjectCommand).rejects(new Error("SlowDown"));
      return work().finally(() => cloud.s3.answer(cloud.files));
    };

    if (what === "start") {
      const text = `the bytes of step ${n}`;
      const bytes = new TextEncoder().encode(text);
      const living = [...files.values()].filter((f) => !f.removed && !deleted.has(f.owner));
      const taken = living
        // The start first deletes the uploads that nobody confirmed in two hours.
        .filter((f) => f.kept || f.age <= 120)
        .reduce((sum, f) => sum + f.bytes, 0);
      const ofDeleted = [...files.values()]
        .filter((f) => f.kept && deleted.has(f.owner))
        .reduce((sum, f) => sum + f.bytes, 0);
      const answer = await during(() =>
        ask(who, "POST", `/${address}/files`, {
          mimeType: "image/png",
          sizeBytes: bytes.length,
          contentHash: sha256(bytes).digest("hex"),
        }),
      );
      const isFull = taken + bytes.length > SHARED_FILES_MAX_BYTES;
      if (failure === null) {
        const wanted = !rightOf(who, address)
          ? 404
          : !mayWrite(who, address)
            ? 403
            : isFull
              ? 409
              : 200;
        expect(answer.status, step).toBe(wanted);
        if (wanted === 409) met.full++;
        if (wanted === 200 && taken + ofDeleted > SHARED_FILES_MAX_BYTES) met.roomFromDeleted++;
      } else if (!mayWrite(who, address) || isFull) {
        expect(answer.status, step).not.toBe(200);
      }
      if (answer.status === 200) {
        const { id, url, headers } = answer.body as unknown as File["upload"] & { id: string };
        files.set(id, {
          id, owner: address, by: who, text, upload: { url, headers },
          age: 0, arrived: false, kept: false, removed: false, bytes: bytes.length,
        }); // prettier-ignore
        if (next() < 0.8) {
          expect((await fetch(url, { method: "PUT", headers, body: bytes })).status).toBe(200);
          files.get(id)!.arrived = true;
        }
      }
    } else if (what === "late bytes" && file && !file.arrived && file.age < 5) {
      const { url, headers } = file.upload;
      const body = new TextEncoder().encode(file.text);
      expect((await fetch(url, { method: "PUT", headers, body })).status, step).toBe(200);
      file.arrived = true;
    } else if (what === "keep" && file) {
      const by = next() < 0.8 ? file.by : who;
      const answer = await during(() => ask(by, "POST", `/${file.owner}/files/${file.id}/keep`));
      const may =
        by === file.by && mayWrite(by, file.owner) && !file.removed && file.arrived &&
        (file.kept || file.age <= 60); // prettier-ignore
      if (failure === null) expect(answer.status === 200, step).toBe(may);
      if (!may) expect(answer.status, step).not.toBe(200);
      if (answer.status === 200 && !file.kept) {
        file.kept = true;
        met.kept++;
        // Some files are large, so that the app fills up.
        file.bytes = next() < 0.6 ? 2.5e8 : file.bytes;
        await cloud.database.query(`UPDATE ${FILES} SET size_bytes = $1 WHERE id = $2`, [
          file.bytes,
          file.id,
        ]);
      }
    } else if (what === "remove" && file) {
      const answer = await during(() => ask(who, "DELETE", `/${file.owner}/files/${file.id}`));
      if (!mayWrite(who, file.owner)) expect(answer.status, step).not.toBe(200);
      else {
        // A failure may come before or after the row says that the file is gone.
        const row = await rowOf(file);
        if (failure === null && !file.removed) expect(row?.removed ?? true, step).toBe(true);
        if (row === undefined || row.removed) Object.assign(file, { removed: true, kept: false });
      }
    } else if (what === "other address" && file) {
      if (address !== file.owner) {
        const answer = await ask(
          who,
          pick(["DELETE", "POST"]),
          `/${address}/files/${file.id}/keep`,
        );
        expect(answer.status, step).not.toBe(200);
        const removal = await ask(who, "DELETE", `/${address}/files/${file.id}`);
        expect(removal.status, step).not.toBe(200);
      }
    } else if (what === "right" && groups.size > 0) {
      const [group, people] = pick([...groups]);
      const [owner] = [...people].find(([, right]) => right === "owner")!;
      const other = pick(PEOPLE.filter((one) => one !== owner));
      const can = pick(["read", "write", null] as const);
      const path = `/${group}/members/${other}`;
      const answer = can
        ? await ask(owner, "PUT", path, { can })
        : await ask(owner, "DELETE", path);
      expect(answer.status, step).toBe(200);
      if (can) people.set(other, can);
      else people.delete(other);
    } else if (what === "delete" && next() < 0.5) {
      const [group, people] = pick([...groups]);
      const right = people.get(who);
      const answer = await during(() => ask(who, "DELETE", `/${group}`));
      if (failure === null) {
        expect(answer.status, step).toBe(right === "owner" ? 200 : right ? 403 : 404);
      }
      if (right !== "owner") expect(answer.status, step).not.toBe(200);
      if (answer.status === 200) {
        groups.delete(group);
        deleted.add(group);
        met.deleted++;
        await makeGroup();
      }
    } else if (what === "wait") {
      const minutes = pick([4, 20, 61, 121]);
      cloud.s3.wait(minutes);
      await cloud.database.exec(
        `UPDATE ${FILES} SET created_at = created_at - interval '${minutes} minutes',
           kept_at = kept_at - interval '${minutes} minutes',
           removed_at = removed_at - interval '${minutes} minutes'`,
      );
      for (const one of files.values()) one.age += minutes;
    }

    // No confirmed file of a living group or of all users is gone, in the rows or in
    // the storage.
    const { rows } = await cloud.database.query<{ id: string }>(
      `SELECT id FROM ${FILES} WHERE kept_at IS NOT NULL AND removed_at IS NULL`,
    );
    const there = new Set(rows.map(({ id }) => id));
    for (const one of files.values()) {
      if (one.kept && !one.removed && !deleted.has(one.owner)) {
        expect(there.has(one.id), `${step}: ${one.id}`).toBe(true);
        expect(
          cloud.s3.bucket.has(`apps/${APP}/${one.owner}/syncable/${one.id}`),
          `${step}: ${one.id}`,
        ).toBe(true);
      }
    }
    await check(pick(PEOPLE), pick([...groups.keys(), EVERYONE_SET_ID, address]), step);
    if (n % 50 === 0) {
      for (const person of PEOPLE) {
        for (const one of [...groups.keys(), EVERYONE_SET_ID]) await check(person, one, step);
      }
    }
  }

  // The histories met each case often enough.
  for (const [what, times] of Object.entries(met)) {
    expect(times, `${what} in ${JSON.stringify(met)}`).toBeGreaterThan(10);
  }
}, 300_000);
