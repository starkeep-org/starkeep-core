/**
 * Groups in app shared data, end to end on real AWS (STA-625):
 *
 * ```bash
 * STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95 \
 *   pnpm --filter @starkeep/e2e-aws group-steps
 * ```
 *
 * The test cloud needs the fixture app Huddle (`fixtures/huddle`). The steps hold
 * what no local test can, because PGlite has one connection and no units:
 *
 * - Two people who create a group with one ID at the same moment get one group
 *   and one conflict (APP-DATA-946).
 * - A person whom the owner removes while the person writes reads and writes
 *   nothing with the next request (APP-DATA-945).
 * - The app's role on Aurora DSQL reads no list.
 * - A read over 200 groups seeks each group by the key and scans no table.
 * - The check of the list adds at most {@link MOST_MORE_UNITS} to a read.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  addSharedEntry,
  createGroup,
  deleteGroup,
  listGroups,
  listSharedEntries,
  newGroupId,
  removeGroupMember,
  setGroupMember,
  type SharedDataCaller,
  type SharedDataResult,
} from "@starkeep/app-client";
import { CLOUD_TABLES } from "@starkeep/protocol-primitives";
import {
  loadGroupNamespace,
  readGroups,
  type DatabaseClient,
} from "../../packages/storage-aurora-dsql/src/index.js";
import { measuresOf } from "./answer-size-steps.js";
import { cloudAppTokens } from "./cloud-app-session.js";
import { asAppRole, type RoleAccess } from "./cloud-database.js";
import { REGION } from "./env.js";
import type { AdminSession } from "./installers.js";
import { onTestCloud } from "./library-view-steps.js";
import type { RunPaths, TestStackConfig } from "./run-state.js";
import {
  appCreds,
  membersOf,
  nameAccount,
  step,
  type Member,
  type Members,
} from "./shared-data-steps.js";

const APP = "huddle";
const PAIRS = 20;
const MANY_GROUPS = 200;
const READS = 500;
/** Above this many units for one read, the running cost goes back for a decision. */
const MOST_MORE_UNITS = 0.0125;

type Callers = Record<keyof Members, SharedDataCaller>;

function valueOf<T>(result: SharedDataResult<T>): T {
  assert.ok(result.ok, JSON.stringify(result));
  return result.value;
}
const reasonOf = <T>(result: SharedDataResult<T>) =>
  result.ok ? "ok" : result.cloudRequired ? "cloud-required" : result.reason;

async function steps(
  paths: RunPaths,
  config: TestStackConfig,
  members: Members,
  session: AdminSession,
  callers: () => Promise<Callers>,
): Promise<void> {
  const access: RoleAccess = { config, region: REGION, session };
  let { sam, kim } = await callers();
  const kimId = members.kim.sub;
  await nameAccount(paths, members.sam.email, "Sam");
  await nameAccount(paths, members.kim.email, "Kim");

  await step("two people who create one ID at the same moment get one group", async () => {
    const wins = { sam: 0, kim: 0 };
    for (let i = 0; i < PAIRS; i += 1) {
      const id = newGroupId();
      const both = await Promise.all([createGroup(APP, id, sam), createGroup(APP, id, kim)]);
      assert.deepEqual(both.map(reasonOf).sort(), ["group-exists", "ok"]);
      const winner = both[0].ok ? "sam" : "kim";
      wins[winner] += 1;
      const loser = { ...(winner === "sam" ? kim : sam), group: id };
      assert.equal(reasonOf(await listSharedEntries(APP, "tasks", loser)), "no-group");
    }
    return `Sam ${wins.sam}, Kim ${wins.kim}`;
  });

  await step("a person whom the owner removes keeps no later change", async () => {
    let kept = 0;
    for (let i = 0; i < PAIRS; i += 1) {
      const group = newGroupId();
      valueOf(await createGroup(APP, group, sam));
      valueOf(await setGroupMember(APP, group, kimId, "write", sam));
      const inGroup = { ...kim, group };
      const add = () =>
        addSharedEntry(APP, "tasks", { id: randomUUID(), title: "Late" }, inGroup).then(reasonOf);
      const [met] = await Promise.all([add(), removeGroupMember(APP, group, kimId, sam)]);
      // The change that met the removal may land. No later one does.
      assert.ok(["ok", "no-group"].includes(met), met);
      if (met === "ok") kept += 1;
      assert.equal(await add(), "no-group");
      const { entries } = valueOf(await listSharedEntries(APP, "tasks", { ...sam, group }));
      assert.equal(entries.length, met === "ok" ? 1 : 0);
    }
    return `${kept} of ${PAIRS} changes came before the removal`;
  });

  await step("the app's role reads and writes no list", async () => {
    // The database checks the right before it looks for a row, and none of these changes one.
    for (const [table, values] of [
      [CLOUD_TABLES.appGroups, `'${APP}', 'x', 'x', NULL::bigint`],
      [CLOUD_TABLES.appGroupMembers, `'${APP}', 'x', 'x', 'write'`],
    ] as const) {
      for (const statement of [
        `SELECT app_id FROM ${table} WHERE false`,
        `INSERT INTO ${table} SELECT ${values} WHERE false`,
        `UPDATE ${table} SET app_id = 'x' WHERE false`,
        `DELETE FROM ${table} WHERE false`,
      ]) {
        await assert.rejects(
          asAppRole(access, APP, (sql) => sql(statement)),
          { code: "42501" },
          statement,
        );
      }
    }
  });

  await step(`a read over ${MANY_GROUPS} groups seeks each one`, async () => {
    const own = new Set(valueOf(await listGroups(APP, sam)).map((group) => group.id));
    while (own.size < MANY_GROUPS) {
      const group = newGroupId();
      valueOf(await createGroup(APP, group, sam));
      await addSharedEntry(APP, "tasks", { id: "t1", title: "One" }, { ...sam, group });
      own.add(group);
    }
    const at = performance.now();
    assert.ok(valueOf(await listGroups(APP, sam)).length >= MANY_GROUPS);
    console.log(`the list of all groups took ${Math.round(performance.now() - at)} ms`);
    const plan = await asAppRole(access, APP, async (sql) => {
      let read: { text: string; values: unknown[] } | undefined;
      const client: DatabaseClient = {
        async query(text, values) {
          read = { text, values: [...(values ?? [])] };
          return { rows: await sql(text, [...(values ?? [])]) };
        },
        async end() {},
      };
      const namespace = await loadGroupNamespace(client, APP);
      assert.ok(namespace, "Huddle has no tables with groups on this cloud");
      await readGroups(client, namespace, [...own], "tasks", {});
      return sql<Record<string, string>>(`EXPLAIN ANALYZE ${read!.text}`, read!.values);
    });
    const text = plan.map((line) => Object.values(line)[0]).join("\n");
    console.log(text);
    assert.ok(!/(Seq|Full) Scan/i.test(text), "the plan scans the whole table");
    assert.match(text, /Index Cond: .*user_id/, "the plan seeks no group by the key");
    return /Execution Time: [\d.]+ ms/.exec(text)?.[0];
  });

  await step("the check of the list costs little", async () => {
    ({ sam, kim } = await callers());
    const group = newGroupId();
    valueOf(await createGroup(APP, group, sam));
    valueOf(await setGroupMember(APP, group, kimId, "read", sam));
    const row = { id: "t1", title: "One" };
    valueOf(await addSharedEntry(APP, "tasks", row, { ...sam, group }));
    await addSharedEntry(APP, "labels", row, sam);
    const measures = measuresOf(config);
    const read = async (table: string, caller: SharedDataCaller) => {
      const from = await measures.nextMinute();
      const times: number[] = [];
      for (let i = 0; i < READS; i += 1) {
        const at = performance.now();
        valueOf(await listSharedEntries(APP, table, caller, { where: { id: "t1" } }));
        times.push(performance.now() - at);
      }
      const units = await measures.units(from, await measures.nextMinute());
      times.sort((a, b) => a - b);
      const ms = (at: number) => Math.round(times[at]!);
      return { units: units / READS, median: ms(READS / 2), slowest: ms(READS - 1) };
    };
    const ofAll = await read("labels", kim);
    // The sign-in lasts 15 minutes at least, and CloudWatch took some of them.
    ({ sam, kim } = await callers());
    const ofGroup = await read("tasks", { ...kim, group });
    const more = ofGroup.units - ofAll.units;
    const said =
      `${more.toFixed(4)} units more: ${JSON.stringify(ofAll)} for all users, ` +
      `${JSON.stringify(ofGroup)} in a group`;
    // CloudWatch answers no number for a minute that it does not show yet.
    assert.ok(ofAll.units > 0 && ofGroup.units > 0, `CloudWatch lacks units: ${said}`);
    assert.ok(more <= MOST_MORE_UNITS, said);
    return said;
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  onTestCloud(async (paths, config, session) => {
    const members = await membersOf(paths, config);
    const creds = await appCreds(config, APP);
    const callerOf = async ({ email, password }: Member): Promise<SharedDataCaller> => ({
      creds,
      userToken: (await cloudAppTokens(config, email, password)).idToken,
    });
    const callers = async (): Promise<Callers> => ({
      sam: await callerOf(members.sam),
      kim: await callerOf(members.kim),
    });
    try {
      await steps(paths, config, members, session, callers);
    } catch (err) {
      // Said before the deletion, which can fail as well.
      console.error(err);
      process.exitCode = 1;
    }
    await step("the groups of the run go", async () => {
      for (const caller of Object.values(await callers())) {
        for (const { id, can } of valueOf(await listGroups(APP, caller))) {
          if (can === "owner") valueOf(await deleteGroup(APP, id, caller));
        }
      }
    });
  }).catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
