/**
 * One change that finishes the whole action, on real AWS (STA-679):
 *
 * ```bash
 * STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=<prefix> \
 *   pnpm --filter @starkeep/e2e-aws linked-entry-steps
 * ```
 *
 * The test cloud needs the fixture app Huddle (`fixtures/huddle`). The steps hold
 * what PGlite cannot tell, because it has one connection, no role of an app and no
 * limit of a transaction:
 *
 * - The installer's role sees the unique index of the numbers, and the index is ready.
 * - Two people who add tasks at the same moment get different numbers.
 * - The app's role locks a task with `FOR UPDATE`, also one that is not there.
 * - A comment and the deletion of its task at the same moment leave no comment.
 * - The app's role deletes entries with a key of one and of two fields in one statement,
 *   and finds them by each field without a look at every entry of the group. In a group
 *   of {@link OTHERS} entries in each table that the database has counted, the questions
 *   cost at most {@link MOST_UNITS_OF_SEARCH} units and the deletion
 *   {@link MOST_UNITS_OF_DELETION}.
 * - One transaction deletes {@link PARTS_AT_ONCE} comments of nearly 16 KiB. When it does
 *   not, the step names the bytes, the time and the count that one transaction does hold.
 * - A deletion of thousands of comments ends well before the function's 30 seconds.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { eventually } from "@starkeep/e2e";
import {
  addSharedEntry,
  changeSharedEntry,
  createGroup,
  deleteGroup,
  deleteSharedEntry,
  listSharedEntries,
  newGroupId,
  setGroupMember,
  type SharedDataCaller,
  type SharedDataResult,
} from "@starkeep/app-client";
import {
  NUMBER_INDEX_SUFFIX,
  SHARED_ENTRY_MAX_BYTES,
  cloudAppTable,
  createHLCClock,
  sharedEntryBytes,
  sharedTableStoredAs,
} from "@starkeep/protocol-primitives";
import {
  DsqlSharedEntryApplier,
  isRetryableDsqlConflict,
  loadGroupNamespace,
  type DatabaseClient,
} from "../../packages/storage-aurora-dsql/src/index.js";
import { PARTS_AT_ONCE } from "../../packages/storage-aurora-dsql/src/app-syncable/whole-action.js";
import { createDsqlRegistry } from "../../packages/admin-installer/src/registry.js";
import { measuresOf, stepsToTheEnd } from "./answer-size-steps.js";
import { cloudAppTokens } from "./cloud-app-session.js";
import { adminSql, asAppRole, asInstaller, type Sql } from "./cloud-database.js";
import { REGION } from "./env.js";
import { onTestCloud } from "./library-view-steps.js";
import { unitsOfPlan } from "./plan-units.js";
import { appCreds, meeting, membersOf, nameAccount, type Member } from "./shared-data-steps.js";

const APP = "huddle";
const PAIRS = 20;
const MEETINGS = 6;
/** The comments of ordinary length, and the longest ones, that one request deletes. */
const MANY_COMMENTS = 5_000;
const MANY_LONG_COMMENTS = 1_500;
/**
 * The longest deletion of a task: half of the 30 seconds after which API Gateway ends
 * a request (`docs/authoring-an-app.md`, "Limits on what your Lambda can return").
 */
const SLOWEST_DELETION_MS = 15_000;
/** The comments on another task, and the relations of other tasks, beside which the steps read the plan of a statement. */
const OTHERS = 2_000;
/**
 * The four questions for what belongs to a task, one for each field that can name it.
 * A read of every entry costs about 0.0008 units for each one.
 */
const MOST_UNITS_OF_SEARCH = 0.03;
/**
 * Every statement of that deletion on the two tables. It deletes two entries in each,
 * and writes cost about 0.07 units for each entry, so 0.28 of a usual 0.33. A read of
 * every entry of one table adds about 1.6.
 */
const MOST_UNITS_OF_DELETION = 0.4;
/** The entries that a step stores or removes past the product in one transaction. */
const ROWS_AT_ONCE = 100;
/** How many comments fewer the next try holds, after a transaction that failed. */
const FEWER = 50;

const stored = (table: string) => cloudAppTable(APP, sharedTableStoredAs(table, "groups"));
const [TASKS, COMMENTS, RELATIONS] = [stored("tasks"), stored("comments"), stored("relations")];
const MARKS = Array.from({ length: 20 }, (_, i) => `mark_${i + 1}`);

type Row = Record<string, unknown>;

/** What the steps need of a cloud. */
export interface LinkedCloud {
  /** Callers with a fresh sign-in. Sam owns each group, and Kim writes in it. */
  callers(): Promise<Record<"sam" | "kim", SharedDataCaller>>;
  readonly ids: Record<"sam" | "kim", string>;
  asRole<T>(work: (sql: Sql) => Promise<T>): Promise<T>;
  /** The numbered fields of Huddle's tasks, and the state of their indexes. */
  numbers(): Promise<{ fields: readonly string[]; indexes: { unique: boolean; valid: boolean }[] }>;
  /** Lets the database count the entries of these tables at once, and not some seconds later. */
  afterPlanting(tables: readonly string[]): Promise<void>;
  /** The memory in MB of `count` requests since a time. */
  memory(fromMs: number, count: number): Promise<number[]>;
}

/** One statement that the product ran, as the steps saw it. */
interface Ran {
  readonly text: string;
  readonly values: unknown[];
  /** What the database answered, or nothing when it refused the statement. */
  readonly rows: readonly Row[];
  readonly ms: number;
}

/** How one transaction with so many comments ended. */
export interface Batch {
  readonly comments: number;
  /** What the comments hold in the fields of the app, and what the deletion writes for them. */
  readonly valueBytes: number;
  readonly rowBytes: number;
  readonly ms: number;
  readonly commitMs: number;
  /** The code and the message of the database, when the transaction failed. */
  readonly failure?: string;
}

const mib = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
export const batchText = (batch: Batch): string =>
  `${batch.comments} comments with ${mib(batch.valueBytes)} of values and ${mib(batch.rowBytes)} ` +
  `in their rows ${batch.failure === undefined ? "went" : "failed"} in ${batch.ms} ms, ` +
  `of which COMMIT took ${batch.commitMs} ms` +
  (batch.failure === undefined ? "" : ` (${batch.failure})`);

/**
 * Try one transaction with `most` comments, and smaller ones until one holds. Fails
 * with the numbers of every try when the first one did not hold.
 */
export async function largestBatch(
  most: number,
  attempt: (comments: number) => Promise<Batch>,
): Promise<string> {
  const tries: Batch[] = [];
  for (let comments = most; comments > 0; comments -= FEWER) {
    const batch = await attempt(comments);
    tries.push(batch);
    if (batch.failure === undefined) break;
  }
  const said = tries.map(batchText).join("\n");
  const last = tries.at(-1)!;
  assert.ok(
    tries[0]!.failure === undefined,
    `One transaction cannot delete ${most} of the longest comments. It holds ` +
      `${last.failure === undefined ? last.comments : `fewer than ${last.comments}`}, ` +
      `so PARTS_AT_ONCE needs a lower number.\n${said}`,
  );
  return said;
}

function valueOf<T>(result: SharedDataResult<T>): T {
  assert.ok(result.ok, JSON.stringify(result));
  return result.value;
}
const reasonOf = <T>(result: SharedDataResult<T>) =>
  result.ok ? "ok" : result.cloudRequired ? "cloud-required" : result.reason;
const failureOf = (err: unknown) => {
  const { code, message } = err as { code?: string; message?: string };
  return `${code ?? "no code"}: ${message}`;
};
const now = () => performance.now();
const since = (at: number) => Math.round(now() - at);

/** The state of each index that keeps the numbers of Huddle's tasks apart. */
export const numberIndexes = (sql: Sql) =>
  sql<{ unique: boolean; valid: boolean }>(
    `SELECT i.indisunique AS unique, i.indisvalid AS valid
     FROM pg_index i
     JOIN pg_class c ON c.oid = i.indrelid
     JOIN pg_class x ON x.oid = i.indexrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname || '.' || c.relname = $1 AND x.relname LIKE $2`,
    [TASKS, `%${NUMBER_INDEX_SUFFIX}`],
  );

/** How many of Huddle's three indexes for the entries of a deleted task are ready. */
const readyLinkIndexes = async (sql: Sql) => {
  const [row] = await sql<{ n: number }>(
    `SELECT count(*)::int AS n
     FROM pg_index i
     JOIN pg_class c ON c.oid = i.indrelid
     JOIN pg_class x ON x.oid = i.indexrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname || '.' || c.relname = ANY($1) AND x.relname LIKE '%$parts' AND i.indisvalid`,
    [[COMMENTS, RELATIONS]],
  );
  return row!.n;
};

export async function linkedEntrySteps(
  cloud: LinkedCloud,
  run: (name: string, work: () => Promise<string | void>) => Promise<void>,
): Promise<void> {
  let { sam, kim } = await cloud.callers();
  const groups: string[] = [];
  const newGroup = async () => {
    const group = newGroupId();
    valueOf(await createGroup(APP, group, sam));
    groups.push(group);
    valueOf(await setGroupMember(APP, group, cloud.ids.kim, "write", sam));
    return group;
  };
  const add = (who: SharedDataCaller, group: string, table: string, row: Row) =>
    addSharedEntry(APP, table, row, { ...who, group }).then(reasonOf);
  const newTask = async (group: string) => {
    const id = randomUUID();
    assert.equal(await add(sam, group, "tasks", { id, title: "Paint" }), "ok");
    return id;
  };
  const removeTask = (group: string, id: string) =>
    deleteSharedEntry(APP, "tasks", { id }, { ...sam, group }).then(reasonOf);

  /** Run one write of Sam as the product does, under the app's role, and keep its statements. */
  const asSam = (
    group: string,
    write: { table: string; op: "insert" | "delete"; row?: Row; where?: Row },
    beforeFirstCommit: () => Promise<void> = async () => {},
  ): Promise<{ ran: Ran[]; conflicts: number; failure?: string }> =>
    cloud.asRole(async (sql) => {
      const ran: Ran[] = [];
      let [conflicts, first] = [0, true];
      const client: DatabaseClient = {
        async query(text, values) {
          if (text === "COMMIT" && first) {
            first = false;
            await beforeFirstCommit();
          }
          const at = now();
          let rows: Row[] = [];
          try {
            rows = await sql<Row>(text, [...(values ?? [])]);
            return { rows };
          } catch (err) {
            if (text === "COMMIT" && isRetryableDsqlConflict(err)) conflicts += 1;
            throw err;
          } finally {
            ran.push({ text, values: [...(values ?? [])], rows, ms: since(at) });
          }
        },
        async end() {},
      };
      const namespace = await loadGroupNamespace(client, APP);
      assert.ok(namespace, "Huddle has no tables with groups on this cloud");
      ran.length = 0;
      const writer = { personId: cloud.ids.sam, mayWrite: true, mayDeleteAny: false };
      const clock = createHLCClock({ nodeId: "e2e-linked" });
      try {
        await new DsqlSharedEntryApplier(client, namespace, group, writer, clock).apply({
          appId: APP,
          timestamp: { wallTime: 1, counter: 0, nodeId: "e2e" },
          ...write,
        });
        return { ran, conflicts };
      } catch (err) {
        return { ran, conflicts, failure: failureOf(err) };
      }
    });
  const statement = (ran: readonly Ran[], what: string, form: RegExp): Ran => {
    const found = ran.find(({ text }) => form.test(text));
    assert.ok(found, `the product ran no ${what}:\n${ran.map(({ text }) => text).join("\n")}`);
    return found;
  };
  /**
   * What is wrong with the plan of a statement, which must seek by `field`.
   * `EXPLAIN` without `ANALYZE` runs nothing.
   */
  const planProblem = async ({ text, values }: Ran, field: string) => {
    const lines = await cloud.asRole((sql) => sql<Row>(`EXPLAIN ${text}`, values));
    const plan = lines.map((line) => String(Object.values(line)[0])).join("\n");
    console.log(plan);
    if (/(Seq|Full) Scan/i.test(plan))
      return `a scan of the whole table, not by ${field}:\n${plan}`;
    const seeks = new RegExp(`Index Cond: .*\\b${field}\\b`).test(plan);
    return seeks ? null : `a read of every entry of the group, not by ${field}:\n${plan}`;
  };
  /** The units of these statements, which change nothing. Each is measured at its second run. */
  const unitsOf = (ran: readonly Ran[]) =>
    cloud.asRole(async (sql) => {
      let units = 0;
      const plans: string[] = [];
      for (const { text, values } of ran) {
        let plan = "";
        for (let i = 0; i < 2; i += 1) {
          await sql("BEGIN");
          try {
            const lines = await sql<Row>(`EXPLAIN (ANALYZE, VERBOSE) ${text}`, values);
            plan = lines.map((line) => String(Object.values(line)[0])).join("\n");
          } finally {
            await sql("ROLLBACK");
          }
        }
        plans.push(plan);
        units += unitsOfPlan(plan);
      }
      return { units, plans: plans.join("\n\n") };
    });
  const rowsIn = (group: string, table: string) =>
    cloud.asRole((sql) => sql<Row>(`SELECT * FROM ${table} WHERE user_id = $1`, [group]));
  const liveIn = async (group: string, table = COMMENTS) => {
    const text = `SELECT count(*)::int AS n FROM ${table} WHERE user_id = $1 AND deleted_at IS NULL`;
    const [row] = await cloud.asRole((sql) => sql<{ n: number }>(text, [group]));
    return row!.n;
  };
  /**
   * Copy a comment that the product stored, past the product. Each copy has the same
   * bytes in every field, and the tasks that `names` gives it.
   */
  const copies = async (
    group: string,
    template: string,
    names: readonly { task_id: string | null; also_task_id: string | null; count: number }[],
  ) => {
    const same = ["words", ...MARKS, "created_by", "updated_at", "node_id", "_starkeep_field_hlcs"];
    await cloud.asRole(async (sql) => {
      for (const { task_id, also_task_id, count } of names) {
        for (let from = 0; from < count; from += ROWS_AT_ONCE) {
          await sql(
            `INSERT INTO ${COMMENTS} (user_id, id, task_id, also_task_id, ${same.join(", ")})
             SELECT user_id, $3 || n, $4, $5, ${same.join(", ")}
             FROM ${COMMENTS}, generate_series(1, $6::int) AS n
             WHERE user_id = $1 AND id = $2`,
            [
              ...[group, template, `${randomUUID().slice(0, 30)}-`, task_id, also_task_id],
              Math.min(ROWS_AT_ONCE, count - from),
            ],
          );
        }
      }
    });
  };
  /** Copy the relation that names no task of the group, past the product. */
  const manyRelations = (group: string, count: number) =>
    cloud.asRole(async (sql) => {
      const same = ["created_by", "updated_at", "node_id", "_starkeep_field_hlcs"].join(", ");
      for (let from = 0; from < count; from += 2 * ROWS_AT_ONCE) {
        await sql(
          `INSERT INTO ${RELATIONS} (user_id, from_id, to_id, ${same})
           SELECT user_id, $2 || n, $3 || n, ${same}
           FROM ${RELATIONS}, generate_series(1, $4::int) AS n
           WHERE user_id = $1 AND to_id = 'elsewhere'`,
          [group, `from-${from}-`, `to-${from}-`, 2 * ROWS_AT_ONCE],
        );
      }
    });
  /** Erase the comments of a group, past the product, or only so many of them. */
  const erase = (group: string, most = Infinity) =>
    cloud.asRole(async (sql) => {
      for (let left = most; left > 0; ) {
        const gone = await sql(
          `DELETE FROM ${COMMENTS} WHERE user_id = $1 AND id IN (
             SELECT id FROM ${COMMENTS} WHERE user_id = $1 LIMIT ${Math.min(left, ROWS_AT_ONCE)})
           RETURNING id`,
          [group],
        );
        if (gone.length === 0) return;
        left -= gone.length;
      }
    });
  /** The longest comment that the product takes, with a value in every field. */
  const longest = (taskId: string): Row => {
    const marks = Object.fromEntries(MARKS.map((mark) => [mark, "x"]));
    const row = { id: randomUUID(), task_id: taskId, also_task_id: taskId, ...marks };
    const left = SHARED_ENTRY_MAX_BYTES - sharedEntryBytes(Object.values(row));
    return { ...row, words: randomBytes(left).toString("hex").slice(0, left) };
  };

  try {
    await run("the numbers have a ready index, and the installer's role sees it", async () => {
      const { fields, indexes } = await cloud.numbers();
      assert.deepEqual(fields, ["number"]);
      assert.deepEqual(indexes, [{ unique: true, valid: true }]);
    });

    await run("the indexes for the entries of a deleted task are ready", async () => {
      const ready = async () => assert.equal(await cloud.asRole(readyLinkIndexes), 3);
      await eventually(ready, { timeoutMs: 5 * 60_000, intervalMs: 5_000 });
    });

    await run("two people who add tasks at the same moment get different numbers", async () => {
      const group = await newGroup();
      for (let i = 0; i < PAIRS; i += 1) {
        const row = () => ({ id: randomUUID(), title: "At once" });
        const both = [add(sam, group, "tasks", row()), add(kim, group, "tasks", row())];
        assert.deepEqual(await Promise.all(both), ["ok", "ok"]);
      }
      const numbers = (await rowsIn(group, TASKS)).map((row) => Number(row["number"]));
      numbers.sort((a, b) => a - b);
      assert.equal(new Set(numbers).size, 2 * PAIRS, numbers.join(" "));
      assert.ok(numbers[0]! > 0, numbers.join(" "));
      return `1 to ${numbers.at(-1)} for ${numbers.length} tasks`;
    });

    await run("the app's role locks a task, also one that is not there", async () => {
      const group = await newGroup();
      for (const task_id of [await newTask(group), randomUUID()]) {
        const row = { id: randomUUID(), words: "Red", task_id, deleted_at: null };
        const { ran, failure } = await asSam(group, { table: "comments", op: "insert", row });
        assert.equal(failure, undefined);
        statement(ran, "lock", /for update/i);
      }
      const gone = await newTask(group);
      assert.equal(await removeTask(group, gone), "ok");
      const late = { id: randomUUID(), words: "Late", task_id: gone };
      assert.equal(await add(kim, group, "comments", late), "parent-deleted");
    });

    await run("a comment beside the deletion of its task never stays", async () => {
      const group = await newGroup();
      let first = 0;
      for (let i = 0; i < PAIRS; i += 1) {
        const task_id = await newTask(group);
        const comment = { id: randomUUID(), words: "At once", task_id };
        const [came, went] = await Promise.all([
          add(kim, group, "comments", comment),
          removeTask(group, task_id),
        ]);
        assert.equal(went, "ok");
        assert.ok(["ok", "parent-deleted"].includes(came), came);
        if (came === "ok") first += 1;
        assert.equal(await liveIn(group), 0, "a comment stayed on a deleted task");
      }
      return `${first} of ${PAIRS} comments came before the deletion`;
    });

    await run("a comment and a deletion that both read before either commits meet", async () => {
      const group = await newGroup();
      const ends: string[] = [];
      for (let i = 0; i < MEETINGS; i += 1) {
        const task_id = await newTask(group);
        const row = { id: randomUUID(), words: "Meets", task_id, deleted_at: null };
        const met = meeting(2);
        const [comment, deletion] = await Promise.all([
          asSam(group, { table: "comments", op: "insert", row }, met),
          asSam(group, { table: "tasks", op: "delete", where: { id: task_id } }, met),
        ]);
        assert.equal(deletion.failure, undefined);
        assert.equal(
          comment.conflicts + deletion.conflicts,
          1,
          "the database let both commits land",
        );
        assert.equal(await liveIn(group), 0, "a comment stayed on a deleted task");
        ends.push(comment.conflicts === 1 ? "deletion" : "comment");
      }
      return `first: ${ends.join(", ")}`;
    });

    await run("one statement deletes entries with a key of one and of two fields", async () => {
      const group = await newGroup();
      const [task, other] = [await newTask(group), await newTask(group)];
      for (const [table, row] of [
        ["comments", { id: "c1", words: "One", task_id: task }],
        ["comments", { id: "c2", words: "Two", also_task_id: task }],
        ["comments", { id: "stays", words: "Other", task_id: other }],
        ["relations", { from_id: task, to_id: other }],
        ["relations", { from_id: other, to_id: task }],
        ["relations", { from_id: other, to_id: "elsewhere" }],
      ] as const) {
        assert.equal(await add(kim, group, table, row), "ok");
      }
      // The database picks an index by what the table holds, and a few entries need none.
      await copies(group, "stays", [{ task_id: other, also_task_id: other, count: OTHERS }]);
      await manyRelations(group, OTHERS);
      const where = { id: task };
      const { ran, failure } = await asSam(group, { table: "tasks", op: "delete", where });
      assert.equal(failure, undefined);
      const of = (verb: "select" | "update", table: string, field: string) =>
        statement(
          ran,
          `${verb} of ${table} by ${field}`,
          new RegExp(`^${verb}\\b(?=.*${table.split(".")[1]}")(?=.*"${field}" = )`, "is"),
        );
      const search = [
        of("select", COMMENTS, "task_id"),
        of("select", COMMENTS, "also_task_id"),
        of("select", RELATIONS, "from_id"),
        of("select", RELATIONS, "to_id"),
      ];
      const parts = [
        { id: "c1" },
        { id: "c2" },
        { from_id: task, to_id: other },
        { from_id: other, to_id: task },
      ];
      assert.deepEqual(
        search.map(({ rows }) => rows),
        parts.map((part) => [part]),
      );
      const entries = [...(await rowsIn(group, COMMENTS)), ...(await rowsIn(group, RELATIONS))];
      assert.equal(entries.length, 6 + 2 * OTHERS);
      const gone = entries.filter((row) => row["deleted_at"] !== null);
      const nameOf = (row: Row) => String(row["id"] ?? `${row["from_id"]} ${row["to_id"]}`);
      assert.deepEqual(gone.map(nameOf).sort(), parts.map(nameOf).sort());
      assert.equal(
        new Set(gone.map((row) => row["updated_at"])).size,
        4,
        "two entries share a time",
      );

      const problems: (string | null)[] = [];
      const costs: string[] = [];
      const measure = async (what: string, statements: readonly Ran[], most = Infinity) => {
        const { units, plans } = await unitsOf(statements);
        costs.push(`${what}: ${units.toFixed(4)} units`);
        console.log(costs.at(-1));
        problems.push(units <= most ? null : `${costs.at(-1)}, above ${most}:\n${plans}`);
      };
      // No limit here. Until the database has counted a new group, a search can read every
      // entry of it, and still finds the right ones. The database corrected this by itself
      // after 4 to 31 seconds in three of four new groups, and not within 80 in the fourth.
      await measure("the search right after the entries came in", search);
      await cloud.afterPlanting([COMMENTS, RELATIONS]);
      await measure("the search", search, MOST_UNITS_OF_SEARCH);
      const all = ran.filter(({ text }) => /_group_(comments|relations)"/.test(text));
      await measure("the whole deletion", all, MOST_UNITS_OF_DELETION);
      for (const [verb, table, field] of [
        ["select", COMMENTS, "task_id"],
        ["select", COMMENTS, "also_task_id"],
        ["select", RELATIONS, "from_id"],
        ["select", RELATIONS, "to_id"],
        ["update", COMMENTS, "id"],
        ["update", RELATIONS, "from_id"],
      ] as const) {
        problems.push(await planProblem(of(verb, table, field), field));
      }
      await erase(group);
      const found = problems.filter((problem) => problem !== null);
      assert.equal(found.length, 0, found.join("\n"));
      return costs.join(", ");
    });

    await run("a deletion finds each comment that names the task in two fields", async () => {
      const group = await newGroup();
      const task = await newTask(group);
      const row = { id: "template", words: "Twice", task_id: task };
      assert.equal(await add(kim, group, "comments", row), "ok");
      await copies(group, "template", [
        { task_id: task, also_task_id: task, count: 0.5 * PARTS_AT_ONCE },
        { task_id: null, also_task_id: task, count: 0.4 * PARTS_AT_ONCE },
      ]);
      assert.equal(await removeTask(group, task), "ok");
      assert.equal(await liveIn(group), 0);
    });

    await run(`one transaction deletes ${PARTS_AT_ONCE} of the longest comments`, async () => {
      const group = await newGroup();
      const task = await newTask(group);
      const row = longest(task);
      assert.equal(await add(sam, group, "comments", row), "ok");
      const more = { ...row, id: randomUUID(), words: `${row["words"] as string}x` };
      assert.equal(await add(sam, group, "comments", more), "too-large");
      // A field that changed by itself keeps a time of its own, which the deletion writes too.
      for (const mark of MARKS) {
        const at = { ...sam, group };
        valueOf(await changeSharedEntry(APP, "comments", { id: row["id"] }, { [mark]: "y" }, at));
      }
      const names = { task_id: task, also_task_id: task };
      await copies(group, String(row["id"]), [{ ...names, count: PARTS_AT_ONCE - 1 }]);
      const entries = await rowsIn(group, COMMENTS);
      const valueBytes = sharedEntryBytes(Object.values(row));
      const held = Object.entries(entries[0]!).filter(([name]) => name !== "_starkeep_field_hlcs");
      const rowBytes = sharedEntryBytes(held.map(([, value]) => value));
      try {
        return await largestBatch(PARTS_AT_ONCE, async (comments) => {
          await erase(group, (await liveIn(group)) - comments);
          assert.equal(await liveIn(group), comments);
          const at = now();
          const where = { id: task };
          const { ran, failure } = await asSam(group, { table: "tasks", op: "delete", where });
          const ms = since(at);
          // A deletion keeps the time of each field, so the rows grow.
          const { values } = statement(
            ran,
            "deletion of comments",
            /^update\b.*_group_comments"/is,
          );
          const lists = values.filter((value): value is unknown[] => Array.isArray(value));
          const times = lists.find(([first]) => String(first).startsWith("{")) ?? [];
          const commits = ran.filter(({ text }) => text === "COMMIT");
          if (failure === undefined) {
            assert.equal(commits.length, 1, `the deletion took ${commits.length} transactions`);
            assert.equal(await liveIn(group), 0);
          }
          return {
            comments,
            valueBytes: comments * valueBytes,
            rowBytes: comments * rowBytes + sharedEntryBytes(times),
            ms,
            commitMs: commits.at(-1)?.ms ?? 0,
            ...(failure === undefined ? {} : { failure }),
          };
        });
      } finally {
        await erase(group);
      }
    });

    for (const [count, kind] of [
      [MANY_COMMENTS, "ordinary"],
      [2 * PARTS_AT_ONCE, "longest"],
      [MANY_LONG_COMMENTS, "longest"],
    ] as const) {
      await run(`one request deletes a task with ${count} ${kind} comments`, async () => {
        ({ sam, kim } = await cloud.callers());
        const group = await newGroup();
        const task = await newTask(group);
        const ordinary = { id: randomUUID(), words: "w".repeat(200), task_id: task };
        const row = kind === "longest" ? longest(task) : ordinary;
        assert.equal(await add(sam, group, "comments", row), "ok");
        const names = { task_id: task, also_task_id: null };
        await copies(group, row["id"] as string, [{ ...names, count: count - 1 }]);
        try {
          const [fromMs, at] = [Date.now(), now()];
          const ended = await removeTask(group, task);
          const ms = since(at);
          const left = await liveIn(group);
          const said = `${ended} after ${ms} ms with ${left} of ${count} comments left`;
          assert.ok(ended === "ok" && left === 0 && ms <= SLOWEST_DELETION_MS, said);
          const { entries } = valueOf(await listSharedEntries(APP, "tasks", { ...kim, group }));
          assert.deepEqual(entries, []);
          const used = await cloud.memory(fromMs, 1);
          return `${said}, Max Memory Used: ${Math.max(...used)} MB`;
        } finally {
          await erase(group);
        }
      });
    }
  } finally {
    ({ sam } = await cloud.callers());
    for (const group of groups) valueOf(await deleteGroup(APP, group, sam));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  onTestCloud(async (paths, config, session) => {
    const members = await membersOf(paths, config);
    await nameAccount(paths, members.sam.email, "Sam");
    await nameAccount(paths, members.kim.email, "Kim");
    const creds = await appCreds(config, APP);
    const callerOf = async ({ email, password }: Member): Promise<SharedDataCaller> => ({
      creds,
      userToken: (await cloudAppTokens(config, email, password)).idToken,
    });
    const access = { config, region: REGION, session };
    const { memory } = measuresOf(config);
    const cloud: LinkedCloud = {
      callers: async () => ({ sam: await callerOf(members.sam), kim: await callerOf(members.kim) }),
      ids: { sam: members.sam.sub, kim: members.kim.sub },
      asRole: (work) => asAppRole(access, APP, work),
      async numbers() {
        const registry = createDsqlRegistry({
          hostname: config.auroraEndpoint!,
          region: REGION,
          stackPrefix: config.stackPrefix,
          credentials: session.awsCredentials,
        });
        try {
          const tables = await registry.storedTables(APP);
          const tasks = tables.find(({ name, groups }) => name === "tasks" && groups === true);
          return {
            fields: tasks?.numbered ?? [],
            indexes: await asInstaller(access, numberIndexes),
          };
        } finally {
          await registry.close();
        }
      },
      async afterPlanting(tables) {
        const admin = adminSql(config.auroraEndpoint!, REGION);
        for (const table of tables) await admin(`ANALYZE ${table}`);
      },
      memory,
    };
    // One run with the lock of the cloud answers every question.
    const { step, end } = stepsToTheEnd();
    await linkedEntrySteps(cloud, step);
    end();
  }).catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
