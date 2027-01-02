/**
 * What an exchange costs that brings no news, on real AWS (STA-675):
 *
 * ```bash
 * STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=<prefix> \
 *   pnpm --filter @starkeep/e2e-aws news-steps
 * ```
 *
 * The test cloud needs the fixture app Gazette (`fixtures/gazette`), whose tables in
 * groups have one and two key columns. Only Aurora DSQL plans and prices a query as it
 * does, so no local test holds what these steps hold:
 *
 * - The questions for news in {@link GROUPS} groups of {@link ENTRIES} entries in each
 *   table cost at most {@link MOST_UNITS_AT_REST} units. A plan that reads every entry
 *   costs about 0.3 units for each group and table.
 * - One new entry in each table adds at most {@link MOST_UNITS_OF_NEWS} units. The
 *   database reads the entry by its key, and no other one.
 * - The index for the news takes an entry whose key nearly fills the limit of a key.
 *
 * The steps run the product's own exchange as the app's role. They write the entries
 * into groups that nobody has, and delete them at the end, also when a step fails.
 */
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { eventually } from "@starkeep/e2e";
import { newGroupId } from "@starkeep/app-client";
import {
  APP_DATA_SCHEMA,
  cloudAppTable,
  cloudAppTableName,
  createHLCClock,
  serializeHLC,
  sharedTableStoredAs,
} from "@starkeep/protocol-primitives";
import { answerSharedExchange } from "../../packages/storage-aurora-dsql/src/app-syncable/shared-exchange.js";
import { asAppRole, type Sql } from "./cloud-database.js";
import { REGION } from "./env.js";
import { onTestCloud } from "./library-view-steps.js";
import { unitsOfPlan } from "./plan-units.js";
import { step } from "./shared-data-steps.js";

const APP = "gazette";
const GROUPS = 5;
const ENTRIES = 400;
/** All questions of one exchange without news: one for each table of each group. */
const MOST_UNITS_AT_REST = 0.03;
/** What one new entry in each of the two tables adds. */
const MOST_UNITS_OF_NEWS = 0.02;
/** Letters of a key that, beside the ID of its group, nearly fill DSQL's 1 KiB. */
const LONG_KEY = 900;
/** The database counts a new table's entries again within about 20 seconds. */
const STATISTICS_MS = 30_000;

const TABLES = { tasks: ["id"], links: ["from_id", "to_id"] } as const;
type Table = keyof typeof TABLES;
const NAMES = Object.keys(TABLES) as Table[];
const stored = (table: Table) => sharedTableStoredAs(table, "groups");
const tableOf = (table: Table) => cloudAppTable(APP, stored(table));

const groups = Array.from({ length: GROUPS }, () => newGroupId());
const writer = { personId: "news-steps", mayWrite: true, mayDeleteAny: false };
const timeOf = (wallTime: number) => serializeHLC({ wallTime, counter: 0, nodeId: "news-steps" });

/** Add one entry with this key, whose every column holds the text. */
async function add(sql: Sql, table: Table, group: string, key: string): Promise<void> {
  const keys = TABLES[table];
  await sql(
    `INSERT INTO ${tableOf(table)} (user_id, ${keys.join(", ")}, title, created_by, node_id, updated_at)
     VALUES ($1, $2, ${keys.length > 1 ? "'to', " : ""}'New', 'news-steps', 'news-steps', $3)`,
    [group, key, timeOf(Date.now())],
  );
}

interface Read {
  readonly text: string;
  readonly values: unknown[];
}

/** One exchange of all groups, and each read of entries that it sent. */
async function exchange(sql: Sql, marks: Readonly<Record<string, string>>) {
  const reads: Read[] = [];
  const answer = await answerSharedExchange(
    { sets: groups.map((id) => ({ id, mark: marks[id] ?? null, changes: [] })) },
    {
      appId: APP,
      setsOf: async () =>
        groups.map((id) => ({
          id,
          writer,
          group: { id, owner: writer.personId, can: "owner" as const, people: [] },
        })),
      client: {
        async query(text, values = []) {
          if (/^select/i.test(text) && NAMES.some((name) => text.includes(stored(name)))) {
            reads.push({ text, values: [...values] });
          }
          return { rows: await sql(text, [...values]) };
        },
        async end() {},
      },
      clockOf: async () => createHLCClock({ nodeId: "news-steps" }),
      roomBytes: Infinity,
    },
  );
  const { sets } = answer;
  return {
    reads,
    news: sets.flatMap(({ news }) => news).length,
    more: sets.some(({ more }) => more),
    marks: Object.fromEntries(sets.map(({ id, mark }) => [id, mark])),
  };
}

/** The units of these reads, each measured at its second run. */
async function unitsOf(sql: Sql, reads: readonly Read[]) {
  let units = 0;
  const plans: string[] = [];
  for (const { text, values } of reads) {
    const explain = () =>
      sql<Record<string, string>>(`EXPLAIN (ANALYZE, VERBOSE) ${text}`, [...values]);
    await explain();
    const plan = (await explain()).map((line) => Object.values(line)[0]).join("\n");
    plans.push(plan);
    units += unitsOfPlan(plan);
  }
  return { units, plans: plans.join("\n\n") };
}

async function steps(sql: Sql): Promise<void> {
  await step("the index for the news is ready", async () => {
    const names = NAMES.map((table) => cloudAppTableName(APP, stored(table)));
    await eventually(
      async () => {
        const rows = await sql<{ name: string }>(
          `SELECT c.relname AS name FROM pg_index i
           JOIN pg_class c ON c.oid = i.indrelid
           JOIN pg_class x ON x.oid = i.indexrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = $1 AND c.relname = ANY($2) AND x.relname LIKE '%$news' AND i.indisvalid`,
          [APP_DATA_SCHEMA, names],
        );
        assert.deepEqual(rows.map(({ name }) => name).sort(), [...names].sort());
      },
      { timeoutMs: 5 * 60_000, intervalMs: 5_000 },
    );
  });

  let marks: Record<string, string> = {};
  await step(`${GROUPS} groups get ${ENTRIES} entries in each table`, async () => {
    const from = Date.now() - 60 * 60_000;
    for (const group of groups) {
      for (const table of NAMES) {
        const keys = TABLES[table];
        await sql(
          `INSERT INTO ${tableOf(table)} (user_id, ${keys.join(", ")}, title, created_by, node_id, updated_at)
           SELECT $1, ${keys.map((_, i) => `md5($1 || ${i} || n)`).join(", ")}, repeat('x', 200),
             'news-steps', 'news-steps', lpad(to_hex($2::bigint + n), 12, '0') || ':0000:news-steps'
           FROM generate_series(1, ${ENTRIES}) AS n`,
          [group, from],
        );
        // The mark of a browser names the writers of the last ten minutes, and the question
        // for news passes over these writers' entries.
        await add(sql, table, group, "recent");
      }
    }
    let got = 0;
    for (let more = true; more; ) {
      const answer = await exchange(sql, marks);
      got += answer.news;
      ({ marks, more } = answer);
    }
    assert.equal(got, GROUPS * NAMES.length * (ENTRIES + 1));
    await new Promise((done) => setTimeout(done, STATISTICS_MS));
  });

  let atRest = 0;
  await step("an exchange without news reads no entry", async () => {
    const { reads, news } = await exchange(sql, marks);
    assert.equal(news, 0);
    assert.equal(reads.length, GROUPS * NAMES.length);
    const { units, plans } = await unitsOf(sql, reads);
    atRest = units;
    const said = `${units.toFixed(4)} units for ${reads.length} questions`;
    assert.ok(units <= MOST_UNITS_AT_REST, `${said}, above ${MOST_UNITS_AT_REST}:\n${plans}`);
    return said;
  });

  await step("one new entry in each table is the only one that the exchange reads", async () => {
    for (const table of NAMES) await add(sql, table, groups[0]!, "new");
    const { reads, news } = await exchange(sql, marks);
    assert.equal(news, NAMES.length);
    const { units, plans } = await unitsOf(sql, reads);
    const more = units - atRest;
    const said = `${more.toFixed(4)} units more`;
    assert.ok(more <= MOST_UNITS_OF_NEWS, `${said}, above ${MOST_UNITS_OF_NEWS}:\n${plans}`);
    return said;
  });

  await step(`a key of ${LONG_KEY} letters finds room in the index`, async () => {
    await add(sql, "tasks", groups[0]!, "k".repeat(LONG_KEY));
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  onTestCloud(async (_paths, config, session) => {
    await asAppRole({ config, region: REGION, session }, APP, async (sql) => {
      try {
        await steps(sql);
      } catch (err) {
        // Said before the deletion, which can fail as well.
        console.error(err);
        process.exitCode = 1;
      }
      await step("the entries of the run go", async () => {
        for (const table of NAMES) {
          for (const group of groups) {
            await sql(`DELETE FROM ${tableOf(table)} WHERE user_id = $1`, [group]);
          }
        }
      });
    });
  }).catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
