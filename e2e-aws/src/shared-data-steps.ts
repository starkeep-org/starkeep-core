/**
 * Two members change the shared entries of an app at the same moment, end to end
 * on real AWS (STA-463):
 *
 * ```bash
 * STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95 \
 *   pnpm --filter @starkeep/e2e-aws shared-data-steps
 * ```
 *
 * The test cloud needs League (`app-cloud-run.ts install`). The steps hold what
 * no local test can, because PGlite has one connection:
 *
 * - Aurora DSQL refuses the later of two overlapping commits on one entry, also
 *   when both add the same ID. Two writers with a connection each wait before
 *   their first COMMIT until both have read, so the overlap is certain
 *   (APP-DATA-631, APP-DATA-632).
 * - The session of the set opens the database with the set's ID in the place of a
 *   person's, and the deployed data server serves both members. Twenty pairs of
 *   requests meet there, and no change gets lost.
 * - The rule "author", the admin's names and the people of the app work through
 *   the deployed app (APP-DATA-626, APP-DATA-633).
 *
 * The accounts stay for a try by hand, with their passwords in
 * `shared-data-accounts.json` in the run state of the prefix. The entries go.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EVERYONE_SET_ID, createHLCClock } from "@starkeep/protocol-primitives";
import {
  DsqlSharedEntryApplier,
  isRetryableDsqlConflict,
  loadSharedNamespace,
  type DatabaseClient,
} from "../../packages/storage-aurora-dsql/src/index.js";
import { runCliProcess } from "./cli-process.js";
import { cloudAppTokens, sessionCookieHeader } from "./cloud-app-session.js";
import { asAppRole, type RoleAccess } from "./cloud-database.js";
import { REGION } from "./env.js";
import type { AdminSession } from "./installers.js";
import { Session, addAccount, onTestCloud, type Account } from "./library-view-steps.js";
import type { RunPaths, TestStackConfig } from "./run-state.js";

const E2E_AWS = resolve(fileURLToPath(import.meta.url), "../..");
const APP = "league";
const PAIRS = 20;
/** How long a writer waits for the other one before the step fails. */
const MEETS_WITHIN_MS = 60_000;

type Member = Account & { readonly sub: string };
type Members = Record<"sam" | "kim", Member>;

async function membersOf(paths: RunPaths, config: TestStackConfig): Promise<Members> {
  const path = join(paths.dataDir, "shared-data-accounts.json");
  if (existsSync(path)) return JSON.parse(readFileSync(path, "utf-8")) as Members;
  const run = randomBytes(2).toString("hex");
  const members = {
    sam: await addAccount(config, `league-sam-${run}@starkeep.test`),
    kim: await addAccount(config, `league-kim-${run}@starkeep.test`),
  };
  writeFileSync(path, JSON.stringify(members, null, 2), { mode: 0o600 });
  return members;
}

/** Save the name of an account, as an operator does in the terminal. */
const nameAccount = (paths: RunPaths, email: string, name: string) =>
  runCliProcess("pnpm", ["tsx", "../packages/cli/src/bin.ts", "user", "name", email, name], {
    label: "starkeep user name",
    timeoutMs: 180_000,
    cwd: E2E_AWS,
    // The command needs no data server, and this port has none.
    env: {
      ...process.env,
      STARKEEP_DIR: paths.dataDir,
      STARKEEP_PORT: "9",
      STARKEEP_LOCAL_DATA_SERVER_URL: "http://127.0.0.1:9",
    },
  });

/** A door that opens once `count` have come, and fails for one that waits alone. */
function meeting(count: number, withinMs = MEETS_WITHIN_MS): () => Promise<void> {
  let open!: () => void;
  const all = new Promise<void>((done) => (open = done));
  let come = 0;
  return async () => {
    come += 1;
    if (come >= count) return open();
    let timer: NodeJS.Timeout | undefined;
    const alone = new Promise<never>((_, fail) => {
      timer = setTimeout(() => fail(new Error("The other writer never came")), withinMs);
    });
    await Promise.race([all, alone]).finally(() => clearTimeout(timer));
  };
}

type Change = (applier: DsqlSharedEntryApplier) => ReturnType<DsqlSharedEntryApplier["apply"]>;
interface Ending {
  readonly outcomes: PromiseSettledResult<{ changes: number; skipped?: string }>[];
  /** The commits that the database refused. */
  readonly refused: number;
}

/** Run one change of each member, each over its own connection, so that both read before either commits. */
async function atOnce(
  access: RoleAccess,
  members: Members,
  changes: Record<keyof Members, Change>,
): Promise<Ending> {
  const bothHaveRead = meeting(2);
  let refused = 0;
  const run = (who: keyof Members) =>
    asAppRole(access, APP, async (sql) => {
      let first = true;
      const client: DatabaseClient = {
        async query(text, values) {
          if (text === "COMMIT" && first) {
            first = false;
            await bothHaveRead();
          }
          try {
            return { rows: await sql(text, [...(values ?? [])]) };
          } catch (err) {
            if (text === "COMMIT" && isRetryableDsqlConflict(err)) refused += 1;
            throw err;
          }
        },
        async end() {},
      };
      const namespace = await loadSharedNamespace(client, APP);
      assert.ok(namespace, "League has no shared tables on this cloud");
      const writer = { personId: members[who].sub, mayDeleteAny: false };
      const clock = createHLCClock({ nodeId: `e2e-${who}` });
      return changes[who](
        new DsqlSharedEntryApplier(client, namespace, EVERYONE_SET_ID, writer, clock),
      );
    });
  const outcomes = await Promise.allSettled([run("sam"), run("kim")]);
  return { outcomes, refused };
}

/** A write as the row routes hand it over. The applier takes the time from its own clock. */
const entry = { appId: APP, timestamp: { wallTime: 1, counter: 0, nodeId: "e2e" } };
const add =
  (table: string, row: Record<string, unknown>): Change =>
  (applier) =>
    applier.apply({ ...entry, table, op: "insert", row: { ...row, deleted_at: null } });
const change =
  (id: string, row: Record<string, unknown>, ifUpdatedAt?: string): Change =>
  (applier) =>
    applier.apply(
      { ...entry, table: "todos", op: "update", where: { id }, row },
      ifUpdatedAt === undefined ? {} : { ifUpdatedAt },
    );
const remove =
  (id: string): Change =>
  (applier) =>
    applier.apply({ ...entry, table: "todos", op: "delete", where: { id } });

interface Entry {
  readonly id: string;
  readonly created_by: string;
  readonly updated_at: string;
  readonly title?: string;
  readonly done?: boolean;
  readonly points?: number;
}
interface League {
  readonly me: string;
  readonly people: string[];
  readonly names: Record<string, string>;
  readonly results: Entry[];
  readonly todos: Entry[];
}

async function steps(
  paths: RunPaths,
  config: TestStackConfig,
  members: Members,
  session: AdminSession,
): Promise<void> {
  const access: RoleAccess = { config, region: REGION, session };
  const origin = config.publicBaseUrl!.replace(/\/+$/, "");
  const signIn = async ({ email, password }: Member) =>
    new Session(origin, sessionCookieHeader(await cloudAppTokens(config, email, password)));
  const [sam, kim] = [await signIn(members.sam), await signIn(members.kim)];
  const send = (who: Session, method: string, path: string, body?: unknown) =>
    who.app(method, `/api/${path}`, body, APP);
  const lists = async (who: Session) => (await who.ok(send(who, "GET", "entries"))).value as League;
  const todo = async (id: string) => (await lists(kim)).todos.find((t) => t.id === id);
  /** Add a todo as Sam, and answer its ID and its time. */
  const newTodo = async (title: string) => {
    const id = randomUUID();
    const { value } = await sam.ok(send(sam, "POST", "todos", { id, title, done: false }));
    assert.deepEqual(value, { added: true });
    return (await todo(id))!;
  };
  const step = async (name: string, work: () => Promise<string | void>) => {
    const started = Date.now();
    const said = await work();
    console.log(`ok   ${name} (${Date.now() - started} ms)${said ? `: ${said}` : ""}`);
  };
  const landed = ({ outcomes }: Ending) =>
    outcomes.map((o) => (o.status === "fulfilled" ? o.value : (o.reason as Error).name));

  await step("both members see one list, with the names that the operator typed", async () => {
    await nameAccount(paths, members.sam.email, "Sam");
    await nameAccount(paths, members.kim.email, "Kim");
    const { id } = await newTodo("Buy milk");
    const seen = await lists(kim);
    assert.equal(seen.me, members.kim.sub);
    assert.equal(seen.todos.find((t) => t.id === id)?.created_by, members.sam.sub);
    assert.equal(seen.names[members.sam.sub], "Sam");
    assert.equal(seen.names[members.kim.sub], "Kim");
    assert.ok(!JSON.stringify(seen).includes("@"), "an answer holds an email address");
  });

  await step("only the author changes a result", async () => {
    const id = randomUUID();
    await sam.ok(send(sam, "POST", "results", { id, points: 42 }));
    for (const [method, body] of [["PATCH", { points: 7 }], ["DELETE"]] as const) {
      const refusal = await send(kim, method, `results/${id}`, body);
      assert.deepEqual([refusal.status, refusal.body.reason], [403, "not-author"]);
    }
    assert.equal((await lists(kim)).results.find((r) => r.id === id)?.points, 42);
  });

  await step("two changes of different fields both stay", async () => {
    const { id } = await newTodo("Buy stamps");
    const ending = await atOnce(access, members, {
      sam: change(id, { title: "Buy ten stamps" }),
      kim: change(id, { done: true }),
    });
    assert.deepEqual(landed(ending), [{ changes: 1 }, { changes: 1 }]);
    assert.equal(ending.refused, 1);
    const { title, done } = (await todo(id))!;
    assert.deepEqual({ title, done }, { title: "Buy ten stamps", done: true });
  });

  await step("of two changes against one read, one gets a conflict", async () => {
    const { id, updated_at } = await newTodo("Call Alex");
    const ending = await atOnce(access, members, {
      sam: change(id, { title: "Sam calls Alex" }, updated_at),
      kim: change(id, { title: "Kim calls Alex" }, updated_at),
    });
    const outcomes = landed(ending);
    assert.equal(ending.refused, 1);
    const winner = outcomes.findIndex((o) => typeof o !== "string" && o.changes === 1);
    assert.deepEqual(outcomes[1 - winner], { changes: 0, skipped: "stale" });
    assert.equal((await todo(id))?.title, ["Sam calls Alex", "Kim calls Alex"][winner]);
  });

  await step("a deletion stays, whichever comes first", async () => {
    const { id } = await newTodo("Water the plants");
    const ending = await atOnce(access, members, {
      sam: remove(id),
      kim: change(id, { title: "Water every plant" }),
    });
    assert.equal(ending.refused, 1);
    assert.ok(
      ending.outcomes.every((o) => o.status === "fulfilled"),
      JSON.stringify(landed(ending)),
    );
    assert.equal(await todo(id), undefined);
  });

  await step("one ID that both add belongs to the first one", async () => {
    const id = randomUUID();
    const ending = await atOnce(access, members, {
      sam: add("results", { id, points: 1 }),
      kim: add("results", { id, points: 2 }),
    });
    const outcomes = landed(ending);
    assert.equal(ending.refused, 1);
    const winner = outcomes.findIndex((o) => typeof o !== "string" && o.changes === 1);
    assert.equal(outcomes[1 - winner], "NotTheAuthor");
    const { points, created_by } = (await lists(kim)).results.find((r) => r.id === id)!;
    const author = [members.sam.sub, members.kim.sub][winner];
    assert.deepEqual({ points, created_by }, { points: winner + 1, created_by: author });
  });

  await step(`${PAIRS} pairs of requests lose no change`, async () => {
    const { id } = await newTodo("Pair 0");
    for (let i = 1; i <= PAIRS; i++) {
      const done = i % 2 === 1;
      const answers = await Promise.all([
        send(sam, "PATCH", `todos/${id}`, { title: `Pair ${i}` }),
        send(kim, "PATCH", `todos/${id}`, { done }),
      ]);
      assert.deepEqual(
        answers.map((a) => a.status),
        [200, 200],
        JSON.stringify(answers),
      );
      const now = (await todo(id))!;
      assert.deepEqual([now.title, now.done], [`Pair ${i}`, done]);
    }
  });

  await step("the entries of the run go", async () => {
    const all = await lists(sam);
    for (const { id } of all.todos) await sam.ok(send(sam, "DELETE", `todos/${id}`));
    for (const { id, created_by } of all.results) {
      const author = [sam, kim][[members.sam.sub, members.kim.sub].indexOf(created_by)];
      if (author) await author.ok(send(author, "DELETE", `results/${id}`));
    }
    assert.deepEqual((await lists(kim)).todos, []);
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  onTestCloud(async (paths, config, admin) =>
    steps(paths, config, await membersOf(paths, config), admin),
  ).catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
