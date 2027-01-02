/**
 * Two members change the shared entries of an app at the same moment and share
 * files, end to end on real AWS (STA-463):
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
 * - A list of 500 entries at the size limit loads, and the log of the data server
 *   names the memory of these reads (APP-DATA-745).
 *
 * The steps about files hold what the stand-ins for S3 cannot:
 *
 * - A file of 25 MB goes from the start to the removal, and S3 answers with the
 *   type and the name that the link names (APP-DATA-760, APP-DATA-767 to
 *   APP-DATA-769).
 * - S3 stores nothing of an upload that stops halfway, and refuses a body with
 *   another length or another hash (APP-DATA-761, APP-DATA-763).
 * - A link ends after five minutes (APP-DATA-766).
 * - The AWS session for shared files reaches no file of a person, of another app
 *   or of common data, and no database (APP-DATA-773, ACCESS-776).
 * - The sum over 5,000 files, which each start reads, is fast enough.
 *
 * The accounts stay for a try by hand, with their passwords in
 * `shared-data-accounts.json` in the run state of the prefix. The entries go, also
 * when a step fails.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import {
  addSharedEntry,
  keepSharedFile,
  removeSharedFile,
  sharedFileLinks,
  signedFetch,
  startSharedFile,
  USER_TOKEN_HEADER,
  type AppCredentials,
  type SharedFileResult,
} from "@starkeep/app-client";
import {
  EVERYONE_SET_ID,
  SHARED_ENTRY_MAX_BYTES,
  SHARED_FILE_LINK_SECONDS,
  SHARED_FILE_MAX_BYTES,
  cloudAppTable,
  createHLCClock,
  serializeHLC,
  sharedTableStoredAs,
} from "@starkeep/protocol-primitives";
import {
  DsqlSharedEntryApplier,
  isRetryableDsqlConflict,
  loadSharedNamespace,
  type DatabaseClient,
} from "../../packages/storage-aurora-dsql/src/index.js";
import { appPgRole } from "../../packages/admin-installer/src/cloud-app-tables.js";
import { SHARED_FILES_TABLE } from "../../packages/common-data-api/src/index.js";
import { runCliProcess } from "./cli-process.js";
import { cloudAppTokens, sessionCookieHeader } from "./cloud-app-session.js";
import { asAppRole, type RoleAccess, type Sql } from "./cloud-database.js";
import { REGION } from "./env.js";
import type { AdminSession } from "./installers.js";
import { Session, addAccount, onTestCloud, type Account } from "./library-view-steps.js";
import { memoryUsed, readLogMessages } from "./lambda-durations.js";
import type { RunPaths, TestStackConfig } from "./run-state.js";
import { trySession } from "./shared-files-session/run.js";

const E2E_AWS = resolve(fileURLToPath(import.meta.url), "../..");
const APP = "league";
const PAIRS = 20;
// The script stands in for League's server in the cloud. Without this mode, the
// app client takes a 404 for the answer of a computer (`cloudRequired`).
process.env.STARKEEP_APP_CLIENT_MODE = "cloud";
/** How long a writer waits for the other one before the step fails. */
const MEETS_WITHIN_MS = 60_000;
/** The most entries that one read loads, and how often the step reads them. */
const LARGEST_PAGE = 500;
const LARGE_READS = 15;
/** The function has 256 MB, and its memory still grows over the first reads. */
const MOST_MEMORY_MB = 230;

export type Member = Account & { readonly sub: string };
export type Members = Record<"sam" | "kim", Member>;

export async function membersOf(paths: RunPaths, config: TestStackConfig): Promise<Members> {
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
export const nameAccount = (paths: RunPaths, email: string, name: string) =>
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

/** The credentials that the app's own functions sign with. */
export async function appCreds(
  config: TestStackConfig,
  appId: string = APP,
): Promise<AppCredentials> {
  const { Parameter } = await new SSMClient({ region: REGION }).send(
    new GetParameterCommand({
      Name: `/${config.stackPrefix}/app-creds/${appId}`,
      WithDecryption: true,
    }),
  );
  const { hmacSecret } = JSON.parse(Parameter!.Value!) as { hmacSecret: string };
  return { appId, hmacSecret, dataServerUrl: `${config.apiGatewayUrl}/apps/${appId}` };
}

/** The memory of the data server's requests since `fromMs`, once the log holds `count` of them. */
async function memoryOfRequests(
  config: TestStackConfig,
  fromMs: number,
  count: number,
): Promise<number[]> {
  const logs = new CloudWatchLogsClient({ region: REGION });
  const group = `/aws/lambda/${config.stackPrefix}-app-cloud-data-server-api`;
  // CloudWatch takes a while to ingest the lines.
  for (const deadline = Date.now() + 180_000; ; ) {
    const used = memoryUsed(await readLogMessages(logs, group, fromMs, Date.now(), "REPORT"));
    if (used.length >= count) return used;
    assert.ok(Date.now() < deadline, `the log names ${used.length} of ${count} requests`);
    await new Promise((done) => setTimeout(done, 5_000));
  }
}

/** A door that opens once `count` have come, and fails for one that waits alone. */
export function meeting(count: number, withinMs = MEETS_WITHIN_MS): () => Promise<void> {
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
      const writer = { personId: members[who].sub, mayWrite: true, mayDeleteAny: false };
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

/** League as both members use it, each with a session of their own. */
async function leagueFor(config: TestStackConfig, members: Members) {
  const origin = config.publicBaseUrl!.replace(/\/+$/, "");
  const signIn = async ({ email, password }: Member) =>
    new Session(origin, sessionCookieHeader(await cloudAppTokens(config, email, password)));
  const [sam, kim] = [await signIn(members.sam), await signIn(members.kim)];
  const send = (who: Session, method: string, path: string, body?: unknown) =>
    who.app(method, `/api/${path}`, body, APP);
  const lists = async (who: Session) => (await who.ok(send(who, "GET", "entries"))).value as League;
  return { sam, kim, send, lists };
}
type Doors = Awaited<ReturnType<typeof leagueFor>>;

export async function step(name: string, work: () => Promise<string | void>): Promise<void> {
  const started = Date.now();
  const said = await work();
  console.log(`ok   ${name} (${Date.now() - started} ms)${said ? `: ${said}` : ""}`);
}

async function steps(
  paths: RunPaths,
  config: TestStackConfig,
  members: Members,
  session: AdminSession,
  { sam, kim, send, lists }: Doors,
): Promise<void> {
  const access: RoleAccess = { config, region: REGION, session };
  const todo = async (id: string) => (await lists(kim)).todos.find((t) => t.id === id);
  /** Add a todo as Sam, and answer its ID and its time. */
  const newTodo = async (title: string) => {
    const id = randomUUID();
    const { value } = await sam.ok(send(sam, "POST", "todos", { id, title, done: false }));
    assert.deepEqual(value, { added: true });
    return (await todo(id))!;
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

  await step(`a list of ${LARGEST_PAGE} entries at the size limit loads`, async () => {
    const creds = await appCreds(config);
    const { idToken } = await cloudAppTokens(config, members.kim.email, members.kim.password);
    const id = randomUUID();
    const tooLarge = { id, title: "x".repeat(SHARED_ENTRY_MAX_BYTES), done: false };
    const refusal = await addSharedEntry(APP, "todos", tooLarge, { creds, userToken: idToken });
    assert.equal(refusal.ok === false && !refusal.cloudRequired && refusal.reason, "too-large");

    // The entries go straight into the table, 100 for each transaction of at most
    // 10 MB. One letter beyond Latin-1 doubles the memory of a text in JavaScript.
    const todos = cloudAppTable(APP, sharedTableStoredAs("todos"));
    const batches = Array.from({ length: LARGEST_PAGE / 100 }, (_, i) => i * 100);
    const clear = () =>
      asAppRole(access, APP, async (sql) => {
        for (const from of batches) {
          await sql(`DELETE FROM ${todos} WHERE user_id = $1 AND id >= $2 AND id < $3`, [
            EVERYONE_SET_ID,
            `size-${1000 + from}`,
            `size-${1100 + from}`,
          ]);
        }
      });
    const time = createHLCClock({ nodeId: "e2e-size" }).now();
    await clear();
    try {
      await asAppRole(access, APP, async (sql) => {
        for (const from of batches) {
          await sql(
            `INSERT INTO ${todos} (user_id, id, title, done, created_by, updated_at, node_id)
             SELECT $1, 'size-' || n, '€' || repeat('x', $2::int), false, $3, $4, $5
             FROM generate_series($6::int, $7::int) AS n`,
            [
              EVERYONE_SET_ID,
              SHARED_ENTRY_MAX_BYTES - Buffer.byteLength("size-1000€false"),
              members.sam.sub,
              serializeHLC(time),
              time.nodeId,
              1000 + from,
              1099 + from,
            ],
          );
        }
      });
      const fromMs = Date.now();
      for (let i = 0; i < LARGE_READS; i++) {
        const res = await signedFetch(
          creds,
          `/app-data/sets/${EVERYONE_SET_ID}/db/todos?limit=${LARGEST_PAGE}`,
          { headers: { [USER_TOKEN_HEADER]: idToken } },
        );
        const page = (await res.json()) as { rows?: unknown[]; truncated?: boolean };
        assert.equal(res.status, 200, JSON.stringify(page).slice(0, 300));
        assert.ok(page.rows!.length > 0 && page.truncated, "the page is not cut by its size");
      }
      const used = await memoryOfRequests(config, fromMs, LARGE_READS);
      assert.ok(Math.max(...used) <= MOST_MEMORY_MB, `Max Memory Used: ${used.join(", ")} MB`);
      return `Max Memory Used: ${used.join(", ")} MB`;
    } finally {
      await clear();
    }
  });
}

/** How many files the sum is measured over, and the longest median of a start. */
const MANY_FILES = 5_000;
const SLOWEST_START_MS = 1_500;
/** A transaction of DSQL changes at most 3,000 rows. */
const ROWS_AT_ONCE = 1_000;
const FILES_TABLE = cloudAppTable(APP, SHARED_FILES_TABLE);

/** Delete the rows that the step about many files made up, in as many transactions as they need. */
export async function clearMadeUpFiles(sql: Sql): Promise<void> {
  let gone: unknown[];
  do {
    gone = await sql(
      `DELETE FROM ${FILES_TABLE} WHERE user_id = $1 AND id IN (
         SELECT id FROM ${FILES_TABLE}
         WHERE user_id = $1 AND content_hash = 'e2e-size' LIMIT ${ROWS_AT_ONCE})
       RETURNING id`,
      [EVERYONE_SET_ID],
    );
  } while (gone.length > 0);
}

const hexOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const base64Of = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("base64");
function valueOf<T>(result: SharedFileResult<T>): T {
  assert.ok(result.ok, JSON.stringify(result));
  return result.value;
}

/** Send the head and half of the body, and break the connection. */
const stopHalfway = (url: string, headers: Record<string, string>, body: Uint8Array) =>
  new Promise<void>((done) => {
    const sent = httpsRequest(url, {
      method: "PUT",
      headers: { ...headers, "Content-Length": String(body.length) },
    });
    sent.on("error", () => done()).on("close", () => done());
    sent.write(body.subarray(0, body.length / 2), () => sent.destroy());
  });

async function fileSteps(
  config: TestStackConfig,
  members: Members,
  session: AdminSession,
  { sam, kim, send, lists }: Doors,
): Promise<void> {
  const creds = await appCreds(config);
  const callerOf = async ({ email, password }: Member) => ({
    creds,
    userToken: (await cloudAppTokens(config, email, password)).idToken,
  });
  const [asSam, asKim] = [await callerOf(members.sam), await callerOf(members.kim)];
  const announce = (bytes: Uint8Array, mimeType = "image/png") => ({
    mimeType,
    sizeBytes: bytes.length,
    contentHash: hexOf(bytes),
  });
  /** The files of the run, which the end of the steps removes. */
  const started: string[] = [];
  const start = async (bytes: Uint8Array, mimeType?: string) => {
    const file = valueOf(await startSharedFile(APP, announce(bytes, mimeType), asSam));
    started.push(file.id);
    return file;
  };
  const put = (url: string, headers: Record<string, string>, body: Uint8Array) =>
    fetch(url, { method: "PUT", headers, body: Buffer.from(body) });
  const attach = async (bytes: Uint8Array, mimeType?: string): Promise<string> => {
    const { id, upload } = await start(bytes, mimeType);
    const stored = await put(upload.url, upload.headers, bytes);
    assert.equal(stored.status, 200, await stored.text());
    valueOf(await keepSharedFile(APP, id, asSam));
    return id;
  };
  const notArrived = async (id: string) => {
    const kept = await keepSharedFile(APP, id, asSam);
    assert.equal(!kept.ok && !kept.cloudRequired && kept.reason, "not-arrived");
  };
  const linkOf = async (id: string, name: string) =>
    valueOf(await sharedFileLinks(APP, [{ id, name }], asKim))[id];

  try {
    await step("a file of 25 MB goes from League's start to its removal", async () => {
      const bytes = randomBytes(SHARED_FILE_MAX_BYTES);
      const todoId = randomUUID();
      await sam.ok(send(sam, "POST", "todos", { id: todoId, title: "Draw it", done: false }));
      const { value } = await sam.ok(send(sam, "POST", "files", announce(bytes)));
      const { id, upload } = value as Awaited<ReturnType<typeof start>>;
      started.push(id);
      assert.equal((await put(upload.url, upload.headers, bytes)).status, 200);
      const name = "Skizze für Kim.png";
      await sam.ok(send(sam, "PUT", `todos/${todoId}/file`, { fileId: id, name }));
      const seen = (await lists(kim)) as League & { links: Record<string, string> };
      const opened = await fetch(seen.links[id]!);
      assert.equal(hexOf(new Uint8Array(await opened.arrayBuffer())), hexOf(bytes));
      assert.equal(opened.headers.get("content-type"), "image/png");
      assert.match(
        opened.headers.get("content-disposition")!,
        /^attachment; .*filename\*=UTF-8''Skizze%20f%C3%BCr%20Kim\.png$/,
      );
      await kim.ok(send(kim, "DELETE", `todos/${todoId}/file`));
      assert.ok(!(await fetch(seen.links[id]!)).ok, "a removed file still opens");
      const large = await startSharedFile(
        APP,
        { ...announce(bytes), sizeBytes: bytes.length + 1 },
        asSam,
      );
      assert.equal(!large.ok && !large.cloudRequired && large.reason, "too-large");
    });

    await step("a web page never opens as one, whatever the uploader announced", async () => {
      const page = new TextEncoder().encode("<!doctype html><script>alert(1)</script>");
      for (const [announced, served] of [
        ["text/html", "application/octet-stream"],
        ["image/svg+xml", "application/octet-stream"],
        ["text/markdown", "text/plain; charset=utf-8"],
      ] as const) {
        const url = (await linkOf(await attach(page, announced), "page.html"))!;
        const opened = await fetch(url);
        assert.equal(opened.headers.get("content-type"), served);
        assert.match(opened.headers.get("content-disposition")!, /^attachment;/);
        const changed = new URL(url);
        changed.searchParams.set("response-content-type", "text/html");
        assert.equal((await fetch(changed)).status, 403);
      }
    });

    await step("S3 keeps nothing of a stopped upload and refuses other bytes", async () => {
      const bytes = randomBytes(4 * 1024 * 1024);
      const { id, upload } = await start(bytes);
      await stopHalfway(upload.url, upload.headers, bytes);
      await notArrived(id);
      const other = randomBytes(bytes.length);
      const longer = Buffer.concat([bytes, Buffer.from("x")]);
      for (const wrong of [other, longer]) {
        const own = { "x-amz-checksum-sha256": base64Of(wrong) };
        for (const headers of [upload.headers, own]) {
          const refused = await put(upload.url, headers, wrong);
          assert.ok([400, 403].includes(refused.status), `S3 answered ${refused.status}`);
        }
        await notArrived(id);
      }
      assert.equal((await put(upload.url, upload.headers, bytes)).status, 200);
      const kims = await keepSharedFile(APP, id, asKim);
      assert.equal(!kims.ok && !kims.cloudRequired && kims.reason, "missing");
      valueOf(await keepSharedFile(APP, id, asSam));
    });

    await step("a request without the mark of League's server gets no link", async () => {
      const id = await attach(randomBytes(64));
      const res = await signedFetch(creds, `/app-data/sets/${EVERYONE_SET_ID}/files/links`, {
        method: "POST",
        headers: { [USER_TOKEN_HEADER]: asKim.userToken, "Content-Type": "application/json" },
        body: JSON.stringify({ files: [{ id, name: "x" }] }),
      });
      assert.equal(res.status, 403);
      assert.equal(((await res.json()) as { code?: string }).code, "app-server-only");
      // The second name is as long as a link carries one.
      for (const name of ["x", "図".repeat(255)]) {
        assert.equal((await fetch((await linkOf(id, name))!)).status, 200, name);
      }
    });

    await step("the session for shared files reaches these files alone", async () => {
      const reached = await trySession(config.stackPrefix, config.accountId!, {
        region: REGION,
        roleArn: `arn:aws:iam::${config.accountId}:role/${config.stackPrefix}-app-${APP}-role`,
        databaseHost: config.auroraEndpoint!,
        databaseUser: appPgRole(config.stackPrefix, APP),
        bucket: config.s3Bucket!,
        appId: APP,
        setId: EVERYONE_SET_ID,
        person: members.sam.sub,
        file: randomUUID(),
      });
      assert.equal(reached["the set"]!.set, "allowed");
      assert.equal(reached["the set"]!.person, "AccessDenied");
      assert.equal(reached["the person"]!.person, "allowed");
      assert.equal(reached["the database"]!.person, "allowed");
      for (const [place, { set }] of Object.entries(reached)) {
        if (place !== "the set") assert.notEqual(set, "allowed", place);
      }
      return JSON.stringify(reached);
    });

    await step(`a start beside ${MANY_FILES} files stays fast`, async () => {
      const access: RoleAccess = { config, region: REGION, session };
      const median = async () => {
        const times: number[] = [];
        for (let i = 0; i < 9; i++) {
          const from = performance.now();
          await start(randomBytes(16));
          times.push(performance.now() - from);
        }
        return Math.round(times.sort((a, b) => a - b)[4]!);
      };
      const before = await median();
      try {
        await asAppRole(access, APP, async (sql) => {
          for (let from = 0; from < MANY_FILES; from += ROWS_AT_ONCE) {
            await sql(
              `INSERT INTO ${FILES_TABLE}
                 (user_id, id, mime_type, size_bytes, content_hash, created_by, created_at, kept_at)
               SELECT $1, gen_random_uuid()::text, 'image/png', 1, 'e2e-size', $2, now(), now()
               FROM generate_series(1, ${ROWS_AT_ONCE})`,
              [EVERYONE_SET_ID, members.sam.sub],
            );
          }
        });
        const after = await median();
        assert.ok(after <= SLOWEST_START_MS, `a start takes ${after} ms`);
        return `median ${before} ms before and ${after} ms after`;
      } finally {
        await asAppRole(access, APP, clearMadeUpFiles);
      }
    });

    await step("a link ends after five minutes, and a new one opens", async () => {
      const id = await attach(randomBytes(64));
      const url = (await linkOf(id, "x"))!;
      assert.equal((await fetch(url)).status, 200);
      await new Promise((done) => setTimeout(done, (SHARED_FILE_LINK_SECONDS + 10) * 1_000));
      assert.equal((await fetch(url)).status, 403);
      // The sign-in of the start of the steps may have ended in the meantime.
      const fresh = await sharedFileLinks(APP, [{ id, name: "x" }], await callerOf(members.kim));
      assert.equal((await fetch(valueOf(fresh)[id]!)).status, 200);
    });
  } finally {
    const caller = await callerOf(members.sam);
    for (const id of started) await removeSharedFile(APP, id, caller);
  }
}

/** Delete every entry of League, each as its author. */
const clearEntries = (members: Members, { sam, kim, send, lists }: Doors) =>
  step("the entries of the run go", async () => {
    const all = await lists(sam);
    for (const { id } of all.todos) await sam.ok(send(sam, "DELETE", `todos/${id}`));
    for (const { id, created_by } of all.results) {
      const author = [sam, kim][[members.sam.sub, members.kim.sub].indexOf(created_by)];
      if (author) await author.ok(send(author, "DELETE", `results/${id}`));
    }
    assert.deepEqual((await lists(kim)).todos, []);
  });

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  onTestCloud(async (paths, config, admin) => {
    const members = await membersOf(paths, config);
    const doors = await leagueFor(config, members);
    try {
      await steps(paths, config, members, admin, doors);
      await fileSteps(config, members, admin, doors);
    } catch (err) {
      // Said before the deletion, which can fail as well.
      console.error(err);
      process.exitCode = 1;
    }
    await clearEntries(members, doors);
  }).catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
