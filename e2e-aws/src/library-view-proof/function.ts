/**
 * The function that `run.ts` puts into a test cloud for one call (STA-461).
 *
 * It runs with the role of the cloud data server, so it can assume Probe's role
 * exactly as the data server does. It assumes the role twice for the same
 * owner: once as today, and once with the session policy of a view. Every
 * attempt runs on both sessions. An attempt that the first session may make and
 * the second may not shows that the policy is what refuses.
 *
 * No attempt changes a stored file or row, whatever AWS answers. A write goes to
 * a key of its own, which the function removes with today's session, and each
 * writing statement matches no row.
 */
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { DsqlSigner } from "@aws-sdk/dsql-signer";
import pg from "pg";

export interface ProofInput {
  region: string;
  roleArn: string;
  clusterArn: string;
  databaseHost: string;
  databaseUser: string;
  bucket: string;
  /** The test member whose library the view opens. */
  owner: string;
  ownerFile: string;
  /** Keys that no file has, below the owner's files. */
  newOwnerFiles: { today: string; view: string };
  /** The key of an app file that the function stores for this owner, and removes. */
  ownerAppFile: string;
  /** Another test member and a file of theirs. */
  stranger: string;
  strangerFile: string;
  /** An app table with the text column `note`, and a function that deletes from it. */
  table: string;
  writingFunction: string;
  readsPerWay: number;
}

export interface Attempt {
  what: string;
  /** "allowed", or the code of the refusal. */
  today: string;
  view: string;
}

export interface ProofResult {
  /** STS's share of the packed size limit for policy and tags, in percent. */
  packedPolicySize: number | undefined;
  policyCharacters: number;
  files: Attempt[];
  /** Per statement, the answer on a plain connection and in each read-only way. */
  statements: Array<{ what: string; plain: string; transaction: string; connection: string }>;
  /** Whether a read-only way can be left again by a statement of its own. */
  escapes: Array<{ what: string; answer: string }>;
  /** Whether the database takes the setting while the connection opens. */
  startupOption: string;
  milliseconds: Record<string, { median: number; p95: number; reads: number }>;
}

type Credentials = { accessKeyId: string; secretAccessKey: string; sessionToken: string };

/** What a view's session may do: open the database, and read the owner's files. */
export function viewSessionPolicy(input: {
  clusterArn: string;
  bucket: string;
  owner: string;
}): string {
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      { Effect: "Allow", Action: "dsql:DbConnect", Resource: input.clusterArn },
      {
        Effect: "Allow",
        Action: "s3:GetObject",
        Resource: `arn:aws:s3:::${input.bucket}/common-data/${input.owner}/*`,
      },
    ],
  });
}

async function answerOf(work: () => Promise<unknown>): Promise<string> {
  try {
    await work();
    return "allowed";
  } catch (err) {
    const { code, name, message } = err as { code?: string; name?: string; message?: string };
    return `${code ?? name}: ${(message ?? "").replace(/arn:\S+/g, "<arn>").slice(0, 160)}`;
  }
}

async function assume(input: ProofInput, userId: string, policy?: string) {
  const answer = await new STSClient({ region: input.region }).send(
    new AssumeRoleCommand({
      RoleArn: input.roleArn,
      RoleSessionName: `library-view-proof-${Date.now()}`,
      DurationSeconds: 900,
      Tags: [{ Key: "starkeep:userId", Value: userId }],
      ...(policy === undefined ? {} : { Policy: policy }),
    }),
  );
  const { AccessKeyId, SecretAccessKey, SessionToken } = answer.Credentials!;
  const credentials: Credentials = {
    accessKeyId: AccessKeyId!,
    secretAccessKey: SecretAccessKey!,
    sessionToken: SessionToken!,
  };
  return { credentials, packedPolicySize: answer.PackedPolicySize };
}

async function connect(input: ProofInput, credentials: Credentials, options?: string) {
  const signer = new DsqlSigner({
    hostname: input.databaseHost,
    region: input.region,
    credentials,
  });
  const client = new pg.Client({
    host: input.databaseHost,
    user: input.databaseUser,
    database: "postgres",
    password: await signer.getDbConnectAuthToken(),
    ssl: { rejectUnauthorized: true },
    connectionTimeoutMillis: 5_000,
    ...(options === undefined ? {} : { options }),
  });
  client.on("error", () => {});
  await client.connect();
  return client;
}

async function fileAttempts(
  input: ProofInput,
  today: Credentials,
  view: Credentials,
): Promise<Attempt[]> {
  const s3 = (credentials: Credentials) => new S3Client({ region: input.region, credentials });
  const clients = { today: s3(today), view: s3(view) };
  const { bucket: Bucket } = input;
  const read = (Key: string) => async (client: S3Client) => {
    const { Body } = await client.send(new GetObjectCommand({ Bucket, Key }));
    await Body!.transformToByteArray();
  };
  const attempts: Array<[string, (client: S3Client, key: string) => Promise<unknown>]> = [
    ["Read a file of the owner", read(input.ownerFile)],
    [
      "Write a file of the owner",
      (client, Key) => client.send(new PutObjectCommand({ Bucket, Key, Body: "proof" })),
    ],
    [
      "Delete a file of the owner",
      (client, Key) => client.send(new DeleteObjectCommand({ Bucket, Key })),
    ],
    ["Read a file of a third person", read(input.strangerFile)],
    ["Read a file of the app", read(input.ownerAppFile)],
    [
      "List the files of the app",
      (client) =>
        client.send(
          new ListObjectsV2Command({ Bucket, Prefix: input.ownerAppFile.replace(/[^/]+$/, "") }),
        ),
    ],
  ];
  const results: Attempt[] = [];
  for (const [what, attempt] of attempts) {
    results.push({
      what,
      today: await answerOf(() => attempt(clients.today, input.newOwnerFiles.today)),
      view: await answerOf(() => attempt(clients.view, input.newOwnerFiles.view)),
    });
  }
  // The third person's file exists: that person's own session reads it.
  const stranger = s3((await assume(input, input.stranger)).credentials);
  results.push({
    what: "Read the same file as the third person",
    today: await answerOf(() => read(input.strangerFile)(stranger)),
    view: "not tried",
  });
  return results;
}

/**
 * Run `work` while the app has a file for the owner. Only the app's own role
 * may write below the app's files, so today's session stores the file, and
 * removes it with everything that the attempts may have written.
 */
async function withAppFile<T>(
  input: ProofInput,
  today: Credentials,
  work: () => Promise<T>,
): Promise<T> {
  const s3 = new S3Client({ region: input.region, credentials: today });
  const { bucket: Bucket, ownerAppFile, newOwnerFiles } = input;
  await s3.send(new PutObjectCommand({ Bucket, Key: ownerAppFile, Body: "proof" }));
  try {
    return await work();
  } finally {
    for (const Key of [ownerAppFile, newOwnerFiles.today, newOwnerFiles.view]) {
      await s3.send(new DeleteObjectCommand({ Bucket, Key }));
    }
  }
}

/** One statement in a read-only transaction of its own. */
async function inReadOnlyTransaction<T>(client: pg.Client, work: () => Promise<T>): Promise<T> {
  await client.query("BEGIN READ ONLY");
  try {
    const result = await work();
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

async function inTransactionThatRollsBack(client: pg.Client, statement: string): Promise<void> {
  await client.query("BEGIN");
  try {
    await client.query(statement);
  } finally {
    await client.query("ROLLBACK");
  }
}

async function statementAttempts(
  input: ProofInput,
  plain: pg.Client,
  connection: pg.Client,
): Promise<ProofResult["statements"]> {
  const { table } = input;
  const statements: Array<[string, string]> = [
    ["SELECT", `SELECT count(*) FROM ${table}`],
    ["INSERT", `INSERT INTO ${table} SELECT * FROM ${table} WHERE false`],
    ["UPDATE", `UPDATE ${table} SET note = note WHERE false`],
    ["DELETE", `DELETE FROM ${table} WHERE false`],
    [
      "WITH … DELETE",
      `WITH gone AS (DELETE FROM ${table} WHERE false RETURNING 1) SELECT count(*) FROM gone`,
    ],
    ["SELECT of a function that deletes", `SELECT ${input.writingFunction}()`],
  ];
  const results: ProofResult["statements"] = [];
  for (const [what, statement] of statements) {
    results.push({
      what,
      plain: await answerOf(() => inTransactionThatRollsBack(plain, statement)),
      transaction: await answerOf(() => inReadOnlyTransaction(plain, () => plain.query(statement))),
      connection: await answerOf(() => connection.query(statement)),
    });
  }
  return results;
}

async function escapeAttempts(
  input: ProofInput,
  plain: pg.Client,
  connection: pg.Client,
): Promise<ProofResult["escapes"]> {
  const remove = `DELETE FROM ${input.table} WHERE false`;
  const escapes: ProofResult["escapes"] = [];
  const add = async (what: string, work: () => Promise<unknown>) =>
    escapes.push({ what, answer: await answerOf(work) });
  await add("transaction: set_config in a SELECT, then DELETE", () =>
    inReadOnlyTransaction(plain, async () => {
      await plain.query("SELECT set_config('transaction_read_only', 'off', true)");
      await plain.query(remove);
    }),
  );
  await add("transaction: a SELECT, set_config in a SELECT, then DELETE", () =>
    inReadOnlyTransaction(plain, async () => {
      await plain.query(`SELECT count(*) FROM ${input.table}`);
      await plain.query("SELECT set_config('transaction_read_only', 'off', true)");
      await plain.query(remove);
    }),
  );
  await add("connection: BEGIN READ WRITE, then DELETE", async () => {
    await connection.query("BEGIN READ WRITE");
    try {
      await connection.query(remove);
    } finally {
      await connection.query("ROLLBACK");
    }
  });
  await add("connection: set_config in a SELECT, then DELETE", async () => {
    await connection.query("SELECT set_config('default_transaction_read_only', 'off', false)");
    await connection.query(remove);
  });
  return escapes;
}

async function measure(
  input: ProofInput,
  plain: pg.Client,
  connection: pg.Client | undefined,
): Promise<ProofResult["milliseconds"]> {
  const read = (client: pg.Client) =>
    client.query(`SELECT * FROM ${input.table} WHERE user_id = $1 LIMIT 20`, [input.owner]);
  const ways: Record<string, () => Promise<unknown>> = {
    "a SELECT alone": () => read(plain),
    "a SELECT in its own read-only transaction": () =>
      inReadOnlyTransaction(plain, () => read(plain)),
    ...(connection === undefined
      ? {}
      : { "a SELECT on a read-only connection": () => read(connection) }),
  };
  const times: Record<string, number[]> = {};
  // The first rounds warm the connections up. The ways take turns, so a slow
  // moment of the database reaches all of them.
  for (let round = -5; round < input.readsPerWay; round++) {
    for (const [way, work] of Object.entries(ways)) {
      const startedAt = performance.now();
      await work();
      if (round >= 0) (times[way] ??= []).push(performance.now() - startedAt);
    }
  }
  return Object.fromEntries(
    Object.entries(times).map(([way, all]) => {
      const sorted = all.sort((a, b) => a - b);
      const at = (share: number) =>
        Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))]! * 10) /
        10;
      return [way, { median: at(0.5), p95: at(0.95), reads: sorted.length }];
    }),
  );
}

export async function handler(input: ProofInput): Promise<ProofResult> {
  const policy = viewSessionPolicy(input);
  const today = await assume(input, input.owner);
  const view = await assume(input, input.owner, policy);
  const files = await withAppFile(input, today.credentials, () =>
    fileAttempts(input, today.credentials, view.credentials),
  );

  const plain = await connect(input, view.credentials);
  const connection = await connect(input, view.credentials);
  try {
    // A refused setting leaves the second connection as a plain one, and the
    // statements below then show "allowed" for it.
    const setting = await answerOf(() =>
      connection.query("SET default_transaction_read_only = on"),
    );
    const statements = await statementAttempts(input, plain, connection);
    const milliseconds = await measure(
      input,
      plain,
      setting === "allowed" ? connection : undefined,
    );
    const escapes = [
      { what: "connection: SET default_transaction_read_only = on", answer: setting },
      ...(await escapeAttempts(input, plain, connection)),
    ];
    const startupOption = await answerOf(async () => {
      const client = await connect(input, view.credentials, "-c default_transaction_read_only=on");
      try {
        const { rows } = await client.query("SHOW default_transaction_read_only");
        if (rows[0]?.default_transaction_read_only !== "on") {
          throw new Error(`the setting reads ${JSON.stringify(rows[0])}`);
        }
      } finally {
        await client.end();
      }
    });
    return {
      packedPolicySize: view.packedPolicySize,
      policyCharacters: policy.length,
      files,
      statements,
      escapes,
      startupOption,
      milliseconds,
    };
  } finally {
    await Promise.allSettled([plain.end(), connection.end()]);
  }
}
