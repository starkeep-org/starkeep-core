/**
 * Delete one user's data from the cloud: every row that user owns, every object
 * under that user's segment, and the name that an admin typed for the person.
 *
 * The per-user layout puts the owner in each owned table's `user_id` column and
 * in every object key (`common-data/<userId>/…`, `apps/<appId>/<userId>/…`), so one
 * user's data is exactly those rows and those prefixes. This drops
 * no table and touches no other user.
 *
 * It refuses while the user is still in the data group, or may use an installed
 * app: an app on the user's list serves the user without the group. Taking both
 * away first makes the broker refuse the user's calls, so no device can write
 * while the rows go, and the deletion is the last of several deliberate acts.
 *
 * Every view of the user's library, and every view that the user holds of
 * another person's, ends with the data (STA-461). `platform.library_views` names
 * two people per row, so it has its own statement.
 *
 * The user leaves the list of every group of every app (STA-625). A group that the
 * user owns stays with its entries when somebody else is on its list. A group without
 * anybody else is deleted as its owner would delete it. Its entries stay in the
 * database, no longer reachable. The files of every deleted group of the user are marked
 * as removed, and the app deletes them from the storage with later uploads and removals.
 * In an app that nobody uses again, they stay until the app's data is deleted. A second
 * run finishes what a first one left.
 *
 * It runs as the AWS account's administrator, because no Starkeep identity may
 * delete a user's data: the admin role has no common-data access, and every
 * data role is scoped to one user.
 * The bucket policy's `DenyCrossAppPrefixAccess` still denies `apps/*` to a
 * principal without a matching `starkeep:appId` tag, the administrator
 * included, so app objects need a principal tagged for that app. The script
 * reads `DeleteObjects` errors, names the command for each app prefix it could not
 * clear, and ends with status 1 while any file is left.
 *
 *   AWS_PROFILE=default pnpm -F @starkeep/admin-installer exec tsx scripts/clear-user-cloud-data.ts --user <sub>          # dry run
 *   AWS_PROFILE=default pnpm -F @starkeep/admin-installer exec tsx scripts/clear-user-cloud-data.ts --user <sub> --yes    # delete
 *
 * Add `--apps-only <appId>` to delete just that app's objects, as a principal
 * tagged `starkeep:appId=<appId>`.
 */

import "@starkeep/app-client/load-env";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { S3Client, ListObjectsV2Command, DeleteObjectsCommand } from "@aws-sdk/client-s3";
import {
  CognitoIdentityProviderClient,
  AdminListGroupsForUserCommand,
  ListUsersCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { DsqlSigner } from "@aws-sdk/dsql-signer";
import pg from "pg";
import {
  APP_DATA_SCHEMA,
  CLOUD_TABLES,
  COMMON_DATA_SCHEMA,
  DATA_GROUP,
} from "@starkeep/protocol-primitives";
import { regionFromUserPoolId } from "../src/cognito-auth.js";
import { requireAppDataMoved } from "../src/dsql-migrations/state.js";
import {
  COUNT_GROUPS_OF_ONE_PERSON,
  DELETE_GROUPS_OF_ONE_PERSON,
} from "../src/groups-of-one-person.js";
import {
  countFilesOfPersonsGroups,
  removeFilesOfPersonsGroups,
} from "./files-of-deleted-groups.js";

const args = process.argv.slice(2);
const APPLY = args.includes("--yes");
const userId = args[args.indexOf("--user") + 1];
const appsOnly = args.includes("--apps-only") ? args[args.indexOf("--apps-only") + 1] : null;
if (!args.includes("--user") || !userId || !/^[0-9a-f-]{36}$/.test(userId)) {
  console.error("--user <cognito sub> is required");
  process.exit(2);
}

const config = JSON.parse(
  readFileSync(
    join(process.env.STARKEEP_DIR ?? join(homedir(), ".starkeep"), "config.json"),
    "utf8",
  ),
) as { auroraEndpoint: string; s3Bucket: string; userPoolId: string };
const region = regionFromUserPoolId(config.userPoolId);

const COMMAND = "pnpm -F @starkeep/admin-installer exec tsx scripts/clear-user-cloud-data.ts";
/** The cloud tests look for this text. */
const FILES_LEFT = "files of the user are still in the storage.";

/** DSQL caps the rows one transaction may change, and each DELETE here is one transaction. */
const DSQL_ROW_LIMIT = 3000;

/** An app's table can start with a digit. */
const quoted = (table: string) => table.replace(/^(.*?)\.(.*)$/, '"$1"."$2"');

async function s3Keys(s3: S3Client, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let token: string | undefined;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({
        Bucket: config.s3Bucket,
        Prefix: prefix,
        ContinuationToken: token,
      }),
    );
    for (const o of page.Contents ?? []) if (o.Key) keys.push(o.Key);
    token = page.NextContinuationToken;
  } while (token);
  return keys;
}

/** The app ids that hold objects under `apps/`, from the bucket's top-level prefixes. */
async function appIds(s3: S3Client): Promise<string[]> {
  const page = await s3.send(
    new ListObjectsV2Command({ Bucket: config.s3Bucket, Prefix: "apps/", Delimiter: "/" }),
  );
  return (page.CommonPrefixes ?? []).map((p) => p.Prefix!.slice("apps/".length, -1));
}

/** Delete `keys`, and return how many S3 refused. */
async function deleteKeys(s3: S3Client, keys: string[]): Promise<number> {
  let refused = 0;
  for (let i = 0; i < keys.length; i += 1000) {
    const out = await s3.send(
      new DeleteObjectsCommand({
        Bucket: config.s3Bucket,
        Delete: { Objects: keys.slice(i, i + 1000).map((Key) => ({ Key })), Quiet: true },
      }),
    );
    refused += out.Errors?.length ?? 0;
    if (out.Errors?.[0]) console.log(`  refused: ${out.Errors[0].Code} on ${out.Errors[0].Key}`);
  }
  return refused;
}

async function connect(): Promise<pg.Client> {
  const password = await new DsqlSigner({
    hostname: config.auroraEndpoint,
    region,
  }).getDbConnectAdminAuthToken();
  const client = new pg.Client({
    host: config.auroraEndpoint,
    port: 5432,
    database: "postgres",
    user: "admin",
    password,
    ssl: { rejectUnauthorized: true },
  });
  await client.connect();
  return client;
}

/**
 * The installed apps on the user's list. The row of an app that was uninstalled
 * with its data kept stays on the list, and lets nobody in.
 */
async function listedApps(client: pg.Client): Promise<string[]> {
  try {
    const { rows } = await client.query(
      `SELECT r.app_id FROM ${CLOUD_TABLES.appEntitlements} e
         JOIN ${CLOUD_TABLES.appRegistry} r ON r.app_id = e.app_id
        WHERE e.user_id = $1 ORDER BY 1`,
      [userId],
    );
    return rows.map((r) => r.app_id as string);
  } catch (err) {
    // A cloud from before the lists serves nobody outside the data group.
    if ((err as { code?: unknown }).code === "42P01") return [];
    throw err;
  }
}

/** The rows of the user's views and links, on either side. */
const VIEWS = `FROM ${CLOUD_TABLES.libraryViews} WHERE owner_user_id = $1 OR viewer_user_id = $1`;

async function countViews(client: pg.Client): Promise<number> {
  try {
    return (await client.query(`SELECT count(*)::int AS n ${VIEWS}`, [userId])).rows[0]
      ?.n as number;
  } catch (err) {
    // A cloud from before the views has none.
    if ((err as { code?: unknown }).code === "42P01") return 0;
    throw err;
  }
}

/** The places of the user on the lists of other people's groups. */
const PLACES = `FROM ${CLOUD_TABLES.appGroupMembers} WHERE user_id = $1`;

const countPlaces = (client: pg.Client) => countOf(client, `SELECT count(*)::int AS n ${PLACES}`);

async function countOf(client: pg.Client, statement: string): Promise<number> {
  return ofGroups(async () => (await client.query(statement, [userId])).rows[0]?.n as number);
}

/** What `read` answers, or 0 on a cloud from before the groups, which has none. */
async function ofGroups(read: () => Promise<number>): Promise<number> {
  try {
    return await read();
  } catch (err) {
    if ((err as { code?: unknown }).code === "42P01") return 0;
    throw err;
  }
}

/** Whether an admin typed a name for the user's person. */
async function hasName(client: pg.Client): Promise<boolean> {
  try {
    const { rows } = await client.query(
      `SELECT user_id FROM ${CLOUD_TABLES.accounts}
        WHERE user_id = $1 AND display_name IS NOT NULL`,
      [userId],
    );
    return rows.length > 0;
  } catch (err) {
    // A cloud from before the names holds none.
    if (["42P01", "42703"].includes((err as { code?: string }).code ?? "")) return false;
    throw err;
  }
}

async function main(): Promise<void> {
  const cognito = new CognitoIdentityProviderClient({ region });
  const found = await cognito.send(
    new ListUsersCommand({ UserPoolId: config.userPoolId, Filter: `sub = "${userId}"` }),
  );
  const user = found.Users?.[0];
  if (!user?.Username) throw new Error(`no user with sub ${userId} in ${config.userPoolId}`);
  const email = user.Attributes?.find((a) => a.Name === "email")?.Value ?? user.Username;
  const groups = await cognito.send(
    new AdminListGroupsForUserCommand({ UserPoolId: config.userPoolId, Username: user.Username }),
  );
  const inDataGroup = (groups.Groups ?? []).some((g) => g.GroupName === DATA_GROUP);
  console.log(`User ${email} (${userId}), data group: ${inDataGroup ? "yes" : "no"}`);

  const s3 = new S3Client({ region });
  // The old prefix too: an upgraded cloud keeps the originals there until
  // `starkeep update --cleanup`, which copies any file it finds only there.
  const commonData = appsOnly
    ? []
    : [...(await s3Keys(s3, `common-data/${userId}/`)), ...(await s3Keys(s3, `shared/${userId}/`))];
  const apps = new Map<string, string[]>();
  for (const app of appsOnly ? [appsOnly] : await appIds(s3)) {
    const keys = await s3Keys(s3, `apps/${app}/${userId}/`);
    if (keys.length > 0) apps.set(app, keys);
  }
  console.log(`S3 common-data/${userId}/ and shared/${userId}/: ${commonData.length} objects`);
  for (const [app, keys] of apps) console.log(`S3 apps/${app}/${userId}/: ${keys.length} objects`);

  /** Throws while the user can still write. */
  const requireShutOut = async (client: pg.Client): Promise<void> => {
    if (inDataGroup) throw new Error(`Remove ${email} from ${DATA_GROUP} first.`);
    const listed = await listedApps(client);
    if (listed.length > 0) {
      throw new Error(
        `${email} may still use ${listed.join(", ")}. Run \`starkeep user apps ${email} --none\` first.`,
      );
    }
  };

  const tables: { table: string; rows: number }[] = [];
  let views = 0;
  let places = 0;
  let ownGroups = 0;
  let named = false;
  const client = await connect();
  try {
    if (!appsOnly) {
      // Until the last upgrade ends, rows have other names, so the count below would
      // miss them and the files alone would go.
      await requireAppDataMoved((text, values) => client.query(text, values));
      const owned = (
        await client.query(
          `SELECT table_schema || '.' || table_name AS t FROM information_schema.columns
            WHERE column_name = 'user_id' AND (table_schema = '${COMMON_DATA_SCHEMA}' OR table_schema = '${APP_DATA_SCHEMA}')
            ORDER BY 1`,
        )
      ).rows.map((r) => r.t as string);
      for (const table of owned) {
        const n = await client.query(
          `SELECT count(*)::int AS n FROM ${quoted(table)} WHERE user_id = $1`,
          [userId],
        );
        const rows = n.rows[0]?.n as number;
        if (rows > 0) tables.push({ table, rows });
      }
      for (const { table, rows } of tables) console.log(`DSQL ${table}: ${rows} rows`);
      views = await countViews(client);
      if (views > 0) console.log(`DSQL ${CLOUD_TABLES.libraryViews}: ${views} rows`);
      places = await countPlaces(client);
      if (places > 0) console.log(`DSQL ${CLOUD_TABLES.appGroupMembers}: ${places} rows`);
      ownGroups = await countOf(client, COUNT_GROUPS_OF_ONE_PERSON);
      if (ownGroups > 0)
        console.log(`DSQL ${CLOUD_TABLES.appGroups}: ${ownGroups} groups without other people`);
      const files = await ofGroups(() => countFilesOfPersonsGroups(client, userId));
      if (files > 0) console.log(`DSQL: ${files} files in deleted groups and in these groups`);
      named = await hasName(client);
      if (named) console.log(`DSQL ${CLOUD_TABLES.accounts}: the name`);
      const lists = { table: CLOUD_TABLES.appGroupMembers, rows: places };
      const own = { table: CLOUD_TABLES.appGroups, rows: ownGroups };
      const tooBig = [...tables, lists, own].find((t) => t.rows > DSQL_ROW_LIMIT);
      if (tooBig)
        throw new Error(
          `${tooBig.table} holds ${tooBig.rows} rows, above DSQL's ${DSQL_ROW_LIMIT} per transaction`,
        );
    }

    if (!APPLY) {
      console.log("\nDry run. Pass --yes to delete.");
      return;
    }
    await requireShutOut(client);
    // First, so nobody reads the library while its rows go.
    if (views > 0) {
      const out = await client.query(`DELETE ${VIEWS}`, [userId]);
      console.log(`deleted ${out.rowCount} rows from ${CLOUD_TABLES.libraryViews}`);
    }
    if (places > 0) {
      const out = await client.query(`DELETE ${PLACES}`, [userId]);
      console.log(`deleted ${out.rowCount} rows from ${CLOUD_TABLES.appGroupMembers}`);
    }
    if (ownGroups > 0) {
      const out = await client.query(DELETE_GROUPS_OF_ONE_PERSON, [userId, Date.now()]);
      console.log(`deleted ${out.rowCount} groups without other people`);
    }
    if (!appsOnly) {
      // Also without a group to delete, because an earlier run may have stopped here.
      const files = await ofGroups(() => removeFilesOfPersonsGroups(client, userId));
      if (files > 0) {
        console.log(
          `marked ${files} files of deleted groups as removed. Each app deletes them from the storage with later uploads and removals.`,
        );
      }
    }
    for (const { table } of tables) {
      const out = await client.query(`DELETE FROM ${quoted(table)} WHERE user_id = $1`, [userId]);
      console.log(`deleted ${out.rowCount} rows from ${table}`);
    }
    if (named) {
      // The row stays, because an account without a row may use every app.
      await client.query(
        `UPDATE ${CLOUD_TABLES.accounts} SET display_name = NULL WHERE user_id = $1`,
        [userId],
      );
      console.log("cleared the name");
    }
  } finally {
    await client.end();
  }

  let left = 0;
  const next: string[] = [];
  if (commonData.length > 0) {
    const refused = await deleteKeys(s3, commonData);
    left += refused;
    if (refused > 0) next.push(`Run the same command again for the files of the library.`);
    console.log(
      `deleted ${commonData.length - refused} of ${commonData.length} objects under common-data/${userId}/ and shared/${userId}/`,
    );
  }
  for (const [app, keys] of apps) {
    const refused = await deleteKeys(s3, keys);
    console.log(
      `deleted ${keys.length - refused} of ${keys.length} objects under apps/${app}/${userId}/`,
    );
    left += refused;
    if (refused > 0) {
      next.push(
        `As a principal with the tag starkeep:appId=${app}, run:\n  ${COMMAND} --user ${userId} --apps-only ${app} --yes`,
      );
    }
  }
  if (left > 0) throw new Error([`${left} ${FILES_LEFT}`, ...next].join("\n"));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
