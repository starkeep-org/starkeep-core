/**
 * The function that `run.ts` puts into a test cloud for one call (STA-463).
 *
 * It runs with the role of the cloud data server, so it assumes League's role
 * exactly as the data server does for shared files: with the tag of the set and
 * the session policy of the product. Each attempt also runs on a session of the
 * named person without a policy, so a refusal shows the session and not a key
 * that nobody could reach. Each write goes to a key of its own, which the
 * function removes.
 *
 * With `otherGroup`, `setId` names a group, and the function tries the session of
 * this group and the one of the cleanup instead (STA-625).
 */
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { DsqlSigner } from "@aws-sdk/dsql-signer";
import pg from "pg";
import {
  leftoversSessionPolicy,
  setFilesSessionPolicy,
} from "../../../packages/admin-installer/builtin-apps/cloud-data-server/src/view-session.js";

export interface SessionInput {
  region: string;
  roleArn: string;
  databaseHost: string;
  databaseUser: string;
  bucket: string;
  appId: string;
  setId: string;
  person: string;
  /** The last part of every key that the function writes. */
  file: string;
  otherGroup?: string;
}

/** For each place: what the session of the set and the one of the person may do there. */
export type SessionResult = Record<string, { set: string; person: string }>;

/** For each place: what the session of the group and the one of the cleanup may do there. */
export type GroupSessionResult = Record<string, { group: string; cleanup: string }>;

async function assume(input: SessionInput, tag: string | null, Policy?: string): Promise<S3Client> {
  const { Credentials: c } = await new STSClient({ region: input.region }).send(
    new AssumeRoleCommand({
      RoleArn: input.roleArn,
      RoleSessionName: `shared-files-session-${Date.now()}`,
      DurationSeconds: 900,
      ...(tag === null ? {} : { Tags: [{ Key: "starkeep:userId", Value: tag }] }),
      ...(Policy === undefined ? {} : { Policy }),
    }),
  );
  return new S3Client({
    region: input.region,
    credentials: {
      accessKeyId: c!.AccessKeyId!,
      secretAccessKey: c!.SecretAccessKey!,
      sessionToken: c!.SessionToken!,
    },
  });
}

const answerOf = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "allowed",
    // The database names each refusal "error" and says the reason in the message.
    (err: Error) => (err.name === "error" ? err.message : err.name),
  );

/** Store, read and delete one file, and name the three answers. */
async function use(s3: S3Client, Bucket: string, Key: string): Promise<string> {
  const put = await answerOf(s3.send(new PutObjectCommand({ Bucket, Key, Body: "x" })));
  const get = await answerOf(s3.send(new GetObjectCommand({ Bucket, Key })));
  const gone = await answerOf(s3.send(new DeleteObjectCommand({ Bucket, Key })));
  return [...new Set([put, get, gone])].join(", ");
}

async function openDatabase(input: SessionInput, s3: S3Client): Promise<string> {
  const { databaseHost: host, databaseUser: user, region } = input;
  const signer = new DsqlSigner({
    hostname: host,
    region,
    credentials: s3.config.credentials,
  });
  const client = new pg.Client({
    host,
    user,
    database: "postgres",
    password: await signer.getDbConnectAuthToken(),
    ssl: { rejectUnauthorized: true },
    connectionTimeoutMillis: 5_000,
  });
  client.on("error", () => {});
  const answer = await answerOf(client.connect());
  await client.end().catch(() => {});
  return answer;
}

/** The answers to a store, a read and a deletion of one file, each by its name. */
async function each(s3: S3Client, Bucket: string, Key: string): Promise<string> {
  const put = await answerOf(s3.send(new PutObjectCommand({ Bucket, Key, Body: "x" })));
  const get = await answerOf(s3.send(new GetObjectCommand({ Bucket, Key })));
  const gone = await answerOf(s3.send(new DeleteObjectCommand({ Bucket, Key })));
  return `put ${put}, get ${get}, delete ${gone}`;
}

async function groupSessions(input: SessionInput, otherGroup: string): Promise<GroupSessionResult> {
  const { appId, setId: ownerId, person, bucket, file } = input;
  const group = await assume(input, ownerId, setFilesSessionPolicy({ bucket, appId, ownerId }));
  const cleanup = await assume(input, null, leftoversSessionPolicy({ bucket, appId }));
  const result: GroupSessionResult = {};
  for (const [place, key] of [
    ["the group", `apps/${appId}/${ownerId}/syncable/${file}`],
    ["another group", `apps/${appId}/${otherGroup}/syncable/${file}`],
    ["the set of all users", `apps/${appId}/set-everyone/syncable/${file}`],
    ["a person", `apps/${appId}/${person}/syncable/${file}`],
    ["another app", `apps/photos/${ownerId}/syncable/${file}`],
    ["common data", `common-data/${person}/image/${file}`],
  ] as const) {
    result[place] = {
      group: await each(group, bucket, key),
      cleanup: await each(cleanup, bucket, key),
    };
  }
  result["the database"] = {
    group: await openDatabase(input, group),
    cleanup: await openDatabase(input, cleanup),
  };
  return result;
}

export async function handler(input: SessionInput): Promise<SessionResult | GroupSessionResult> {
  if (input.otherGroup !== undefined) return groupSessions(input, input.otherGroup);
  const { appId, setId, person, bucket, file } = input;
  const policy = setFilesSessionPolicy({ bucket, appId, ownerId: setId });
  const set = await assume(input, setId, policy);
  const own = await assume(input, person);
  const result: SessionResult = {};
  for (const [place, key] of [
    ["the set", `apps/${appId}/${setId}/syncable/${file}`],
    ["the person", `apps/${appId}/${person}/syncable/${file}`],
    ["another app's set", `apps/photos/${setId}/syncable/${file}`],
    ["the person's common data", `common-data/${person}/image/${file}`],
  ] as const) {
    result[place] = { set: await use(set, bucket, key), person: await use(own, bucket, key) };
  }
  result["the database"] = {
    set: await openDatabase(input, set),
    person: await openDatabase(input, own),
  };
  return result;
}
