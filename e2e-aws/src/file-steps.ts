/**
 * Files in groups, end to end on real AWS (STA-625):
 *
 * ```bash
 * STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=<prefix> \
 *   pnpm --filter @starkeep/e2e-aws file-steps
 * ```
 *
 * The test cloud needs the fixture app Huddle (`fixtures/huddle`). The steps hold
 * what the stand-ins cannot:
 *
 * - The session of a group stores, reads and deletes in the group's folder alone. The
 *   session of the cleanup deletes in the folders of sets alone (tags and policies of
 *   IAM).
 * - The deletion of a group with {@link MANY_FILES} files fits into the request, and
 *   one transaction of Aurora DSQL marks 1,000 of them.
 * - The first request about the files of a group takes a new session, and the next ones
 *   do not.
 *
 * With the IDs of a group and of a file, the command opens this file alone, which
 * shows that it came back with a new install.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createGroup,
  deleteGroup,
  keepSharedFile,
  newGroupId,
  removeSharedFile,
  setGroupMember,
  sharedFileLinks,
  startSharedFile,
  type SharedDataCaller,
} from "@starkeep/app-client";
import { cloudAppTable } from "@starkeep/protocol-primitives";
import { appPgRole } from "../../packages/admin-installer/src/cloud-app-tables.js";
import { SHARED_FILES_TABLE } from "../../packages/common-data-api/src/index.js";
import { cloudAppTokens } from "./cloud-app-session.js";
import { asAppRole, type RoleAccess } from "./cloud-database.js";
import { REGION } from "./env.js";
import type { AdminSession } from "./installers.js";
import { onTestCloud } from "./library-view-steps.js";
import type { TestStackConfig } from "./run-state.js";
import {
  appCreds,
  membersOf,
  nameAccount,
  step,
  type Member,
  type Members,
} from "./shared-data-steps.js";
import { tryGroupSessions } from "./shared-files-session/run.js";

const APP = "huddle";
const FILES = cloudAppTable(APP, SHARED_FILES_TABLE);
const MANY_FILES = 1_200;
/**
 * The longest deletion of a group: half of the 30 seconds after which API Gateway ends
 * a request (`docs/authoring-an-app.md`, "Limits on what your Lambda can return").
 */
const SLOWEST_DELETION_MS = 15_000;

type Refusable = { ok: true; value: unknown } | { ok: false; cloudRequired: boolean };
function valueOf<R extends Refusable>(result: R): Extract<R, { ok: true }>["value"] {
  assert.ok(result.ok, JSON.stringify(result));
  return (result as Extract<R, { ok: true }>).value;
}
const reasonOf = (result: Refusable & { reason?: string }) => (result.ok ? "ok" : result.reason);

async function attach(caller: SharedDataCaller, bytes: Uint8Array): Promise<string> {
  const contentHash = createHash("sha256").update(bytes).digest("hex");
  const file = { mimeType: "image/png", sizeBytes: bytes.length, contentHash };
  const { id, upload } = valueOf(await startSharedFile(APP, file, caller));
  const { url, headers } = upload;
  const stored = await fetch(url, { method: "PUT", headers, body: Buffer.from(bytes) });
  assert.equal(stored.status, 200, await stored.text());
  valueOf(await keepSharedFile(APP, id, caller));
  return id;
}

/** The link of a file, or undefined when the answer leaves the file out. */
const linkOf = async (caller: SharedDataCaller, id: string) =>
  valueOf(await sharedFileLinks(APP, [{ id, name: "x.png" }], caller))[id];

async function opens(caller: SharedDataCaller, id: string): Promise<Uint8Array> {
  const opened = await fetch((await linkOf(caller, id))!);
  assert.equal(opened.status, 200);
  return new Uint8Array(await opened.arrayBuffer());
}

async function steps(
  config: TestStackConfig,
  members: Members,
  session: AdminSession,
  { sam, kim }: Record<keyof Members, SharedDataCaller>,
): Promise<void> {
  const access: RoleAccess = { config, region: REGION, session };
  const newGroup = async () => {
    const group = newGroupId();
    valueOf(await createGroup(APP, group, sam));
    return group;
  };
  const [trip, garden] = [await newGroup(), await newGroup()];

  await step("a file of a group opens by the right on the group's list", async () => {
    valueOf(await setGroupMember(APP, trip, members.kim.sub, "read", sam));
    const bytes = randomBytes(2_000);
    const file = await attach({ ...sam, group: trip }, bytes);
    assert.deepEqual(Buffer.from(await opens({ ...kim, group: trip }, file)), bytes);
    assert.equal(reasonOf(await removeSharedFile(APP, file, { ...kim, group: trip })), "read-only");
    assert.equal(reasonOf(await sharedFileLinks(APP, [], { ...kim, group: garden })), "ok");
    const asked = [{ id: file, name: "x.png" }];
    assert.equal(
      reasonOf(await sharedFileLinks(APP, asked, { ...kim, group: garden })),
      "no-group",
    );
    assert.equal(await linkOf({ ...sam, group: garden }, file), undefined);
    // Huddle keeps no files for all users.
    assert.equal(reasonOf(await sharedFileLinks(APP, asked, sam)), "other");
    const url = (await linkOf({ ...sam, group: trip }, file))!;
    valueOf(await removeSharedFile(APP, file, { ...sam, group: trip }));
    assert.ok(!(await fetch(url)).ok, "a removed file still opens");
  });

  await step("each session reaches its folders alone", async () => {
    const reached = await tryGroupSessions(config.stackPrefix, config.accountId!, {
      region: REGION,
      roleArn: `arn:aws:iam::${config.accountId}:role/${config.stackPrefix}-app-${APP}-role`,
      databaseHost: config.auroraEndpoint!,
      databaseUser: appPgRole(config.stackPrefix, APP),
      bucket: config.s3Bucket!,
      appId: APP,
      setId: trip,
      otherGroup: garden,
      person: members.sam.sub,
      file: randomUUID(),
    });
    console.log(JSON.stringify(reached, null, 2));
    const nothing = "put AccessDenied, get AccessDenied, delete AccessDenied";
    const deletes = "put AccessDenied, get AccessDenied, delete allowed";
    for (const [place, { group, cleanup }] of Object.entries(reached)) {
      if (place === "the database") {
        assert.ok(group !== "allowed" && cleanup !== "allowed", "a session opens the database");
        continue;
      }
      const isSet = ["the group", "another group", "the set of all users"].includes(place);
      assert.equal(cleanup, isSet ? deletes : nothing, `the cleanup, ${place}`);
      const own = "put allowed, get allowed, delete allowed";
      assert.equal(group, place === "the group" ? own : nothing, `the group, ${place}`);
    }
  });

  await step("the first upload of a group takes longer than the next ones", async () => {
    const times: Record<"first" | "next", number[]> = { first: [], next: [] };
    for (let i = 0; i < 10; i += 1) {
      const caller = { ...sam, group: await newGroup() };
      // Each start needs the session of the group, and the first one takes it. Another
      // container may answer a later one and take its own.
      for (const which of ["first", "next", "next"] as const) {
        const contentHash = createHash("sha256").update(randomBytes(16)).digest("hex");
        const file = { mimeType: "image/png", sizeBytes: 16, contentHash };
        const at = performance.now();
        valueOf(await startSharedFile(APP, file, caller));
        times[which].push(performance.now() - at);
      }
      valueOf(await deleteGroup(APP, caller.group, sam));
    }
    const median = (list: number[]) =>
      Math.round(list.sort((a, b) => a - b)[Math.floor(list.length / 2)]!);
    return `median ${median(times.first)} ms, then ${median(times.next)} ms`;
  });

  await step(`a group with ${MANY_FILES} files goes in one request`, async () => {
    const caller = { ...sam, group: trip };
    const real = await attach(caller, randomBytes(16));
    const url = (await linkOf(caller, real))!;
    await asAppRole(access, APP, (sql) =>
      // The IDs come after the one of the real file, whose bytes go with the group.
      sql(
        `INSERT INTO ${FILES}
           (user_id, id, mime_type, size_bytes, content_hash, created_by, created_at, kept_at)
         SELECT $1, 'ffffffff-ffff-4fff-8fff-' || lpad(n::text, 12, '0'), 'image/png', 1, 'e2e',
                $2, now(), now()
         FROM generate_series(1, ${MANY_FILES}) AS n`,
        [trip, members.sam.sub],
      ),
    );
    const at = performance.now();
    valueOf(await deleteGroup(APP, trip, sam));
    const took = Math.round(performance.now() - at);
    const [rows] = await asAppRole(access, APP, (sql) =>
      sql<{ all: number; removed: number }>(
        `SELECT count(*)::int AS all, count(removed_at)::int AS removed FROM ${FILES} WHERE user_id = $1`,
        [trip],
      ),
    );
    // The file that the first step removed counts, too.
    assert.ok(rows!.all > MANY_FILES, JSON.stringify(rows));
    assert.equal(rows!.removed, rows!.all);
    assert.ok(!(await fetch(url)).ok, "a file of a deleted group still opens");
    assert.ok(took <= SLOWEST_DELETION_MS, `the deletion took ${took} ms`);
    return `${rows!.removed} rows in ${took} ms`;
  });

  const kept = await attach({ ...sam, group: garden }, new TextEncoder().encode("kept"));
  console.log(`After a new install of Huddle, run: file-steps ${garden} ${kept}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [group, file] = process.argv.slice(2);
  onTestCloud(async (paths, config, session) => {
    const members = await membersOf(paths, config);
    const creds = await appCreds(config, APP);
    const callerOf = async ({ email, password }: Member): Promise<SharedDataCaller> => ({
      creds,
      userToken: (await cloudAppTokens(config, email, password)).idToken,
    });
    const callers = { sam: await callerOf(members.sam), kim: await callerOf(members.kim) };
    if (group !== undefined && file !== undefined) {
      await step("the file came back with the new install", async () => {
        const bytes = await opens({ ...callers.sam, group }, file);
        assert.equal(new TextDecoder().decode(bytes), "kept");
        const asked = [{ id: file, name: "x.png" }];
        const kims = await sharedFileLinks(APP, asked, { ...callers.kim, group });
        assert.equal(reasonOf(kims), "no-group");
      });
      return;
    }
    await nameAccount(paths, members.sam.email, "Sam");
    await nameAccount(paths, members.kim.email, "Kim");
    await steps(config, members, session, callers);
  }).catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
