import { z } from "zod";
import {
  FIELD_HLCS_COLUMN,
  JOB_NAME_PATTERN,
  LOGICAL_COLUMN_TYPES,
  SHARED_FILE_KEEPERS,
  parseProtocolVersion,
} from "@starkeep/protocol-primitives";

export const appTierSchema = z.enum(["official", "verified", "community"]);

// Where an app can be installed. An app may target local, cloud, or both. The
// admin Dashboard derives its Local / Cloud lists from this field.
export const appTargetSchema = z.enum(["local", "cloud"]);

/**
 * An app's grant over a set of canonical Starkeep types. Installable apps
 * enumerate the exact `<category>/<format>` type ids they handle (e.g.
 * "image/jpeg"). Validation rejects any id not in the platform registry, so the
 * unmapped (`other/*`) set is unreachable by apps. Category-level and wildcard
 * grants are not expressible here — Drive's all-access uses `fileAccessAll`.
 */
export const fileAccessSchema = z.strictObject({
  types: z.array(z.string().regex(/^[a-z0-9]+\/[a-z0-9]+$/)).min(1),
  access: z.enum(["read", "readwrite"]),
  metadataWrite: z.boolean().default(false),
  rationale: z.string(),
});

/**
 * One label key this app publishes into the common plane, e.g.
 * `{ key: "ocr-available", description: "This app holds OCR text for the record" }`.
 *
 * Keys are declared rather than counted at runtime because **discoverability is
 * the reason to pay for a manifest declaration**: app B's developer can see
 * what app A publishes without reading app A's source. The registry is
 * therefore readable cross-app (`GET /data/label-keys`), which is what makes
 * the declaration worth more than a runtime counter would be.
 *
 * The write path rejects any key not declared here, so the cap on *distinct
 * keys* is what stops an app using keys as data — a bounded key space is the
 * thing that makes a key schema rather than content.
 *
 * `description` is carried into the registry so the cross-app enumeration is
 * self-explaining rather than a list of bare strings.
 */
export const labelKeySchema = z.strictObject({
  key: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  description: z.string().min(1),
});

export const sharedResourceRequirementSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("cloudfront"),
    name: z.string(),
    distributionConfig: z.record(z.unknown()),
  }),
  z.strictObject({
    kind: z.literal("custom"),
    name: z.string(),
    providerId: z.string(),
    config: z.record(z.unknown()),
  }),
]);

/**
 * One route on a compute handler, in either of two forms.
 *
 * The bare string (`"ANY /{proxy+}"`) takes the handler's own `auth`. The
 * object form adds a per-route `auth` override. API Gateway v2 prefers a more
 * specific route over `{proxy+}`, so an override on one path changes the gate
 * on that path alone.
 *
 * `delegated` exists only as an override: it names one route an outside
 * client, such as an MCP client, calls with a delegation token the user
 * created on the platform's consent page. The gateway verifies the token and
 * the platform enforces the delegation's mode on every data call the route
 * makes. It is the replacement for the retired `auth: "public"`, which let an
 * app's own code answer the internet and guard itself.
 *
 * No author can declare a route anonymous. The only anonymous routes are the
 * ones a `session` handler's `publicPaths` derive, and those are bounded to
 * platform pages and the handler's static files.
 */
export const appComputeRouteSchema = z.union([
  z.string().min(1),
  z.strictObject({
    route: z.string().min(1),
    auth: z.enum(["jwt", "session", "delegated"]),
  }),
]);

/**
 * A path under the handler that is *intended* to be reachable without
 * authentication, e.g. `/`, `/_immutable/*`, `/sign-in`.
 *
 * Only a `session` handler declares these. Each entry becomes its own
 * unauthenticated route, more specific than the gated catch-all, so the
 * declaration is the anonymous reach exactly. The validator bounds every entry
 * to a platform page ({@link PLATFORM_PUBLIC_PATHS}) or one of the handler's
 * `staticAssetPaths`. The bound is on paths, not on code: the app's server
 * still answers the shell, `/sign-in`, `/api/session/*` and
 * `/starkeep-runtime-config` through the platform's helpers, and must mount
 * nothing else under them.
 */
const publicPathSchema = z
  .string()
  .regex(/^\/[^\s]*$/, { message: "publicPaths entries must be absolute paths starting with /" });

/**
 * Does a `publicPaths` entry cover a concrete app-relative path?
 *
 * `/x/*` covers `/x` and everything under `/x/`; a literal entry covers only
 * itself. The platform's web adapter applies the same relation when it decides
 * whether to answer a request from disk, so the allow-list the installer checks
 * and the one the bundle enforces cannot come to mean different things.
 */
export function publicPathCovers(entry: string, path: string): boolean {
  if (entry.endsWith("/*")) {
    const bare = entry.slice(0, -2);
    return path === bare || path.startsWith(`${bare}/`);
  }
  return path === entry;
}

/** A relative path inside `dist.zip`, named in errors as `field`. */
function bundleDirSchema(field: string, what: "directory" | "file" = "directory") {
  return z
    .string()
    .min(1)
    .refine(
      (dir) =>
        !dir.startsWith("/") &&
        !dir.includes("\\") &&
        dir.split("/").every((segment) => segment !== ".." && segment !== ""),
      {
        message:
          `${field} must be a relative ${what} inside dist.zip, with / separators, ` +
          'no empty segment and no ".." segment',
      },
    );
}

const bundleAssetsDirSchema = bundleDirSchema("bundleAssetsDir");

// `handler` is the Lambda entry point inside the app's `dist.zip` (e.g.
// `index.handler` or `infra/src/resize-handler.handler`). The app's
// `pnpm bundle` script is responsible for producing a zip whose contents
// resolve this path — the installer does not synthesize handler code.
const appComputeHandlerObjectSchema = z.strictObject({
  name: z.string(),
  handler: z.string(),
  runtime: z.enum(["nodejs24.x"]).default("nodejs24.x"),
  memoryMb: z.number().int().min(128).max(10240).default(256),
  timeoutSeconds: z.number().int().min(1).max(900).default(30),
  /**
   * Invocation slots this handler may hold, carved out of the account's pool.
   *
   * Declared rather than left to chance because the pool is small and shared:
   * a burst on one handler starves every other one in the account, and the
   * symptom is 503s that read as app bugs rather than as capacity. An app that
   * has a handler capable of bursting — anything a client may fan out to —
   * should say what share of the pool it is allowed to take.
   *
   * Omitted means unreserved, which is the right default for a handler that is
   * only ever driven by page loads.
   */
  reservedConcurrency: z.number().int().min(1).max(1000).optional(),
  routes: z.array(appComputeRouteSchema).default(["$default"]),
  env: z.record(z.string()).default({}),
  /**
   * How the gateway gates this handler's routes.
   *
   *   - `jwt`     — a bearer token in `Authorization`. Right for a route the
   *                 app's own code calls; wrong for anything a browser
   *                 navigates to, since a navigation cannot send a header.
   *   - `session` — the platform's session cookie, checked by a REQUEST
   *                 authorizer that can read `Cookie` where a JWT authorizer
   *                 cannot. This is the answer for a browser app.
   *
   * There is no anonymous handler. A route an outside client calls takes a
   * per-route `delegated` override (see {@link appComputeRouteSchema}).
   *
   * Under `session` the catch-all is gated and each `publicPaths` entry is
   * emitted as its own *more-specific* unauthenticated route, so API Gateway's
   * specificity preference makes the declaration the reach. That inverts the
   * shape behind the 2026-08 exposure, where a public catch-all was wider than
   * the declaration sitting beside it and every route an app added was
   * anonymous until someone noticed.
   */
  auth: z.enum(["jwt", "session"]).default("jwt"),
  publicPaths: z.array(publicPathSchema).default([]),
  /**
   * The subset of `publicPaths` this handler's bundle answers from files on
   * disk, before the app's own gate runs.
   *
   * Declared as data so the platform's web adapter
   * (`@starkeep/app-client/web`) can take its allow-list from the manifest
   * instead of each app hand-writing an `isStaticAssetPath` function it can
   * widen by accident. The static branch runs ahead of the app's middleware, so
   * every entry here is an enforcement bypass by construction — which is why
   * the subset relation below is a schema rule rather than a per-app unit test
   * that reads a build script back as source text.
   *
   * Defaults to an empty array, which keeps a manifest written before this
   * field installable. Such an app serves nothing from disk, which is a loud
   * failure — a blank page with 404s in the console — rather than a silent one.
   */
  staticAssetPaths: z.array(publicPathSchema).default([]),
  /**
   * The directory inside `dist.zip` that holds this handler's build output,
   * for example `"assets"`.
   *
   * In the cloud, the platform serves `/_immutable/*` and `/_static/*` from
   * S3 through CloudFront, so those requests never reach Lambda. The installer
   * copies the files under `<bundleAssetsDir>/_immutable/` and `<bundleAssetsDir>/_static/`
   * that `staticAssetPaths` declares out of the bundle into the app assets
   * bucket. Every handler with `staticAssetPaths` must name the directory.
   * Without it, the installer has nothing to copy for the two prefixes, and it
   * cannot measure the files the Lambda serves against the Lambda's response
   * size limit.
   *
   * Relative to the zip's root, with `/` separators and no `..` segment.
   */
  bundleAssetsDir: bundleAssetsDirSchema.optional(),
});

/**
 * Where the platform sends a signed-out visitor, relative to the app's mount.
 * The edge's `signed-out-redirect` CloudFront function, which every cloud app
 * sits behind, redirects each sessionless navigation here. The validator
 * requires a `session` handler to declare it public, and the post-install
 * probe checks that it answers.
 */
export const SIGN_IN_PATH = "/sign-in";

/**
 * The pages every browser app answers before sign-in: the shell, the sign-in
 * page, the session refresh routes, the runtime config the sign-in page
 * reads, and the two build-output prefixes. A `publicPaths` entry must be one
 * of these or one of the handler's `staticAssetPaths`.
 */
export const PLATFORM_PUBLIC_PATHS: readonly string[] = [
  "/",
  SIGN_IN_PATH,
  "/api/session/*",
  "/starkeep-runtime-config",
  "/_immutable/*",
  "/_static/*",
];

/**
 * The prefixes CloudFront serves from the app assets bucket rather than from
 * the app's Lambda. Each is a directory directly under the handler's
 * `bundleAssetsDir`.
 */
export const SERVED_ASSET_PREFIXES = ["_immutable", "_static"] as const;

/**
 * Does this handler serve any file from the app assets bucket? True when a
 * `staticAssetPaths` entry reaches `/_immutable/` or `/_static/`. A handler
 * whose static files the Lambda serves still declares `bundleAssetsDir`, so
 * the field alone does not answer this.
 */
export function handlerUsesAppAssetsBucket(handler: { staticAssetPaths?: string[] }): boolean {
  return (handler.staticAssetPaths ?? []).some((entry) =>
    SERVED_ASSET_PREFIXES.some((prefix) => reachesPrefix(entry, `/${prefix}`)),
  );
}

/**
 * Every `staticAssetPaths` entry must sit inside `publicPaths`.
 *
 * The bundle answers these paths ahead of the app's own middleware, so a path
 * served from disk but not declared public is an anonymous route nobody wrote
 * down — and, once `publicPaths` become real gateway routes, one the gateway
 * refuses while the bundle stands ready to serve it. Two apps used to check
 * this by reading their own build script back as source text and grepping it,
 * which is a description of the duplication rather than a defense against it.
 *
 * A wildcard entry is covered by a wildcard declaration of the same or wider
 * reach: `/_immutable/*` needs `/_immutable/*`, and its bare
 * probe form is what the check compares.
 */
export const appComputeHandlerSchema = appComputeHandlerObjectSchema.superRefine((handler, ctx) => {
  if (handler.bundleAssetsDir === undefined) {
    let lambdaServed = false;
    for (const entry of handler.staticAssetPaths) {
      const prefix = SERVED_ASSET_PREFIXES.find((p) => reachesPrefix(entry, `/${p}`));
      if (!prefix) {
        lambdaServed = true;
        continue;
      }
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["bundleAssetsDir"],
        message:
          `"${entry}" is served from /${prefix}/, which the cloud serves from S3 rather than ` +
          `from this handler's Lambda. Declare "bundleAssetsDir", the directory inside dist.zip ` +
          `that holds ${prefix}/, so the installer can copy those files.`,
      });
    }
    // The Lambda serves every other static path, and a Lambda response has a
    // size cap. The installer can measure the files against it only when it
    // knows where they sit in dist.zip.
    if (lambdaServed) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["bundleAssetsDir"],
        message:
          `"staticAssetPaths" names files this handler's Lambda serves from disk. Declare ` +
          `"bundleAssetsDir", the directory inside dist.zip that holds them, so the installer can ` +
          `refuse a file too large for a Lambda response before it deploys anything.`,
      });
    }
  }
  for (const entry of handler.staticAssetPaths) {
    const probe = entry.endsWith("/*") ? `${entry.slice(0, -2)}/x` : entry;
    if (handler.publicPaths.some((p) => publicPathCovers(p, probe))) continue;
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["staticAssetPaths"],
      message:
        `"${entry}" is served from disk by this handler's bundle but is not covered by ` +
        `publicPaths. The static branch runs before the app's own gate, so this would be ` +
        `an anonymous route the manifest never declared — and a route the gateway refuses ` +
        `while the bundle stands ready to serve it. Declare it in publicPaths, or stop ` +
        `serving it from disk.`,
    });
  }
});

/** Does a `publicPaths`-style entry cover any path under `prefix`? */
function reachesPrefix(entry: string, prefix: string): boolean {
  return (
    entry === prefix || entry.startsWith(`${prefix}/`) || publicPathCovers(entry, `${prefix}/x`)
  );
}

const RESERVED_SYNC_COLUMNS = new Set(["updated_at", "deleted_at", FIELD_HLCS_COLUMN]);

/** The sync runtime's columns that an app may name in an index. */
const INDEXABLE_SYNC_COLUMNS = new Set(["updated_at", "deleted_at", "node_id"]);

/**
 * Keys the row-query grammar reads beside column names in a predicate object
 * (`where`, a join's `on`, a subquery's `where`). A column with one of these
 * names could never be filtered, because the parser reads the key as the
 * subquery form.
 */
const RESERVED_QUERY_KEYS = new Set(["exists", "not_exists"]);

/**
 * The column-type vocabulary, from the one place that owns it.
 *
 * The query grammar validates every filter value against a declared type, and
 * the declaration is only worth having if it is the same declaration the
 * metadata plane makes. See {@link LogicalColumnType}.
 *
 * `timestamp` is a logical type over a physical `text` column holding canonical
 * ISO-8601 in UTC at millisecond precision, validated on the write path. An app
 * that already writes `toISOString()` values — which is what the JavaScript
 * default produces — declares the type and changes nothing about its data. What
 * the declaration buys is the promise that `due < $x` compares instants rather
 * than characters that happen to agree, which is a property no amount of app
 * discipline lets the platform *check*.
 */
export const syncableTableColumnSchema = z
  .strictObject({
    name: z.string().regex(/^[a-z_][a-z0-9_]*$/),
    type: z.enum(LOGICAL_COLUMN_TYPES),
    notNull: z.boolean().default(false),
    primaryKey: z.boolean().default(false),
  })
  .refine((col) => !RESERVED_SYNC_COLUMNS.has(col.name), {
    message: `Column names "updated_at", "deleted_at" and "${FIELD_HLCS_COLUMN}" are reserved by the sync runtime`,
  })
  .refine((col) => !RESERVED_QUERY_KEYS.has(col.name), {
    message: `Column names "exists" and "not_exists" are reserved by the row-query grammar`,
  });

/**
 * One index an app asks for on one of its own tables.
 *
 * Deliberately just an ordered column list. Everything else an index can carry
 * is either unavailable on DSQL or dangerous here:
 *
 *   - **No `unique`.** A unique index over existing duplicates fails at
 *     install time or, worse, on a peer whose rows differ — and nothing in the
 *     query grammar needs one. Uniqueness is the primary key's job.
 *   - **No partial index** (`WHERE …`), because a predicate over app data is a
 *     second grammar to validate and neither engine's planner would be asked
 *     for one by anything here.
 *   - **No `USING`.** DSQL refuses the access method outright:
 *     `0A000 USING not supported for CREATE INDEX`, probed 2026-09-09.
 *
 * Expression indexes do work on DSQL and are not exposed yet, because no
 * caller has asked and an expression is a third thing to validate.
 */
export const syncableTableIndexSchema = z.strictObject({
  columns: z
    .array(z.string().regex(/^[a-z_][a-z0-9_]*$/))
    .min(1)
    .max(8),
});

/** What every table of an app declares, personal or shared. */
const syncableTableFields = {
  // Becomes "<appId>_syncable_<name>" in the local SQLite schema.
  name: z.string().regex(/^[a-z_][a-z0-9_]*$/),
  columns: z.array(syncableTableColumnSchema).min(1),
  /**
   * Indexes to create alongside the table.
   *
   * The query grammar makes an expensive question cheap to *ask*; an index is
   * what makes it cheap to answer. A filter or a grouped count over an
   * unindexed column is a full scan whatever the grammar looks like, so an
   * app that ships a new filter without a matching index has moved the cost
   * rather than removed it.
   */
  indexes: z.array(syncableTableIndexSchema).default([]),
};

/** The start of the names that the platform gives to its own tables of an app. */
const PLATFORM_TABLE_PREFIX = "_starkeep_";

interface DeclaredTable {
  name: string;
  columns: { name: string; primaryKey: boolean }[];
  indexes: { columns: string[] }[];
}

/** The rules that hold for every table of an app, personal or shared. */
function withTableRules<O extends DeclaredTable, I>(schema: z.ZodType<O, z.ZodTypeDef, I>) {
  return (
    schema
      // A shared table's stored name starts with this prefix, so a personal
      // table with such a name could take its place.
      .refine((table) => !table.name.startsWith(PLATFORM_TABLE_PREFIX), {
        message: `Table names that start with "${PLATFORM_TABLE_PREFIX}" belong to Starkeep.`,
        path: ["name"],
      })
      // A query names a column by `<table>.<column>`, so one name must mean one
      // column. The DDL would refuse the duplicate too, but only at install time.
      .refine((table) => new Set(table.columns.map((c) => c.name)).size === table.columns.length, {
        message: `A syncable table must not declare two columns with one name.`,
      })
      // An index naming a column the table does not declare would be a DDL failure
      // at install time, on the operator's machine, with a Postgres error message.
      // Refused here, where the message can name the manifest.
      .refine(
        (table) =>
          table.indexes.every((index) =>
            index.columns.every(
              (column) =>
                table.columns.some((c) => c.name === column) || INDEXABLE_SYNC_COLUMNS.has(column),
            ),
          ),
        {
          message:
            `An index may only name columns the table declares, or the sync runtime's ` +
            `own updated_at, deleted_at and node_id.`,
        },
      )
      // A syncable table without a primary key is not a table the sync protocol can
      // carry, and the failure is silent and compounding rather than loud. With no
      // key there is no conflict target, so the applier's `ON CONFLICT DO NOTHING`
      // has nothing to conflict on and every replay of the same wire entry inserts
      // another row — and a repair round, a re-ship after a lost response and a
      // watermark reset are all replays. The duplicates then make the two sides'
      // bucket counts disagree permanently, `verify()` reports divergence, the
      // repair re-ships, and the re-ship duplicates again.
      //
      // Deletes cannot propagate either: a tombstone has to name the row it
      // retracts, `rowToWireEntry` correctly refuses to emit a keyless one (it would
      // match every row of the peer's table), so the deletion stays on the node that
      // made it forever.
      //
      // Refused here rather than handled downstream because this is the only place
      // that can make it *unrepresentable*. Every consumer below — the SQLite and
      // DSQL DDL, both appliers, `rowToWireEntry` — has a branch for the keyless
      // case, and none of them can do anything useful in it.
      .refine((table) => table.columns.some((c) => c.primaryKey), {
        message:
          `A syncable table must declare at least one column with "primaryKey": true. ` +
          `Without one the row has no identity: replays duplicate it and deletions ` +
          `never leave the node that made them.`,
      })
  );
}

export const syncableTableSchema = withTableRules(z.strictObject(syncableTableFields));

export const appSpecificSyncableSchema = z.strictObject({
  // A join or subquery names a table by its manifest name, so one name must
  // mean one table.
  tables: z
    .array(syncableTableSchema)
    .default([])
    .refine((tables) => new Set(tables.map((t) => t.name)).size === tables.length, {
      message: `Two syncable tables must not share one name.`,
    }),
  // Opt-in for apps/<appId>/syncable/ object-storage prefix. App-specific
  // (private) data is not necessarily file-backed — apps with row-only
  // app-specific data leave this false. (Common data is always file-backed
  // and is not controlled by this flag.)
  files: z.boolean().default(false),
});

const CHANGE_RULES = ["author", "everyone"] as const;
const CHOOSE_A_RULE = 'Choose "author" or "everyone".';

/**
 * Who may change an entry of a shared table: its author, or every user of the
 * app. An admin may also delete an entry under "author". The rule has no
 * default, so an app cannot open its entries to everyone by leaving it out.
 */
const changeBySchema = z.enum(CHANGE_RULES, {
  errorMap: (_issue, { data }) => {
    if (data === undefined) {
      return { message: 'Say who may change an entry: "author" or "everyone".' };
    }
    if (data === "app") return { message: `The rule "app" is not available yet. ${CHOOSE_A_RULE}` };
    return {
      message: `This version of Starkeep does not know the rule ${JSON.stringify(data)}. ${CHOOSE_A_RULE}`,
    };
  },
});

/** A table whose entries all users of the app keep together. */
export const appSharedTableSchema = withTableRules(
  z.strictObject({
    ...syncableTableFields,
    changeBy: changeBySchema,
    /**
     * Whether each user's browser keeps a copy of the table, so that the app
     * reads and changes its entries without a connection. It needs
     * `infraRequirements.offline.replica`. A computer keeps no copy.
     */
    offline: z.boolean().optional(),
    /**
     * Whether the entries belong to groups of users. Without the field, they
     * belong to all users of the app. In a group, its owner and the people with
     * the right to write take the place of "every user" in `changeBy`.
     */
    in: z
      .literal("groups", {
        errorMap: () => ({
          message:
            'Set "in" to "groups" for entries that belong to groups, or leave it out for entries of all users.',
        }),
      })
      .optional(),
    /**
     * The entries of other tables to which an entry belongs. Each `field` holds
     * the key of an entry in `table`. Deleting that entry also deletes this one,
     * whoever added it. `entry-links.ts` checks both keys.
     */
    belongsTo: z
      .array(z.strictObject({ table: z.string(), field: z.string() }))
      .min(1)
      .optional(),
    /**
     * The field in which Starkeep numbers the entries of each group, or of all
     * users. A number never changes and never comes back for another entry.
     */
    numberedBy: z.string().optional(),
    /**
     * The key of each entry is the ID of a file that a group keeps. Deleting the
     * entry also removes the file, whoever added it.
     */
    holdsFiles: z.boolean().optional(),
  }),
);

const CHOOSE_WHOSE_FILES =
  'Set "files" to "everyone" for files of all users, to "groups" for files that belong to ' +
  'groups, or to ["everyone", "groups"] for both. Leave it out for no files.';

/**
 * Data that all users of the app read and write together, in the cloud alone.
 * `app-shared-data.ts` checks the entry against the rest of the manifest.
 */
export const appSharedDataSchema = z.strictObject({
  tables: z
    .array(appSharedTableSchema)
    .default([])
    .refine((tables) => new Set(tables.map((t) => t.name)).size === tables.length, {
      message: `Two shared tables must not share one name.`,
    }),
  /**
   * To whom the files belong that the app's server stores for several people.
   * With `"everyone"`, the app decides who opens, adds and removes a file. With
   * `"groups"`, a file belongs to one group, and the list of the group decides.
   * A list holds both.
   */
  files: z
    .union([z.literal(false), z.enum(SHARED_FILE_KEEPERS), z.array(z.enum(SHARED_FILE_KEEPERS))], {
      errorMap: () => ({ message: CHOOSE_WHOSE_FILES }),
    })
    .refine(
      (files) =>
        !Array.isArray(files) || (files.length > 0 && new Set(files).size === files.length),
      { message: CHOOSE_WHOSE_FILES },
    )
    .default(false),
});

/**
 * One scheduled job. The platform's dispatcher runs it once per enrolled
 * user: at the user's chosen time of day, or only when the user asks. Each
 * user turns a job on separately, on the platform's consent page, so the
 * install approves the job's existence and the user approves each run's
 * authority.
 *
 * The dispatcher invokes `handler` with `POST /apps/<appId>/_starkeep/jobs/<name>`
 * and a `job` token for that user, and the app verifies it with `verifyJob`
 * from `@starkeep/app-client`. `mode` bounds what the run may do with the
 * user's data, as a delegation's mode does. `defaultTime` is the time of day
 * the consent page offers first, as `HH:MM` in the user's zone, or null to
 * offer "only when I ask".
 */
export const appJobSchema = z.strictObject({
  name: z.string().regex(JOB_NAME_PATTERN, {
    message: "a job name is a lowercase letter, then up to 31 lowercase letters, digits or -",
  }),
  /** The compute handler's `name`. */
  handler: z.string().min(1),
  mode: z.enum(["read", "readwrite"]),
  defaultTime: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, { message: "defaultTime is HH:MM, from 00:00 to 23:59" })
    .nullable()
    .default(null),
  /** One sentence the consent page shows. */
  description: z.string().min(1).max(200),
});

/**
 * A public site: a folder of static files inside `dist.zip`, which the
 * installer copies to the app assets bucket and CloudFront serves at
 * `/sites/<appId>/` from S3. No Lambda runs for a visitor, and the signed-out
 * redirect does not apply, because it covers only `/apps/`.
 *
 * The site is built before install, so it holds no member's data. Its pages
 * share the deployment's hostname with every member's cloud apps, so by default
 * they carry a sandbox header that keeps their scripts out of those apps.
 */
export const publicSiteSchema = z.strictObject({
  /**
   * The folder inside `dist.zip` that holds the site, with `index.html` at its
   * root. Relative to the zip's root, with `/` separators and no `..` segment.
   */
  bundleDir: bundleDirSchema("publicSite.bundleDir"),
  /**
   * Whether the browser runs the site's pages in an origin of their own, which
   * is the default. A sandboxed page has no `localStorage`, IndexedDB, cookies
   * or service worker. `false` gives the pages those, and lets their scripts
   * act as any signed-in member who opens the site, so the consent says so.
   */
  sandbox: z.boolean().optional(),
});

/** The path a public site lives under, relative to the deployment's origin. */
export function publicSitePath(appId: string): string {
  return `/sites/${appId}/`;
}

export const offlineSchema = z.strictObject({ replica: z.boolean() });

// --- Views of a library (STA-461) ------------------------------------------

/**
 * A few words of the author inside a sentence of the consent dialog. The words
 * are untrusted, so they hold no line break, no end of a sentence and no letter
 * that looks like another one. The dialog prints the exact list below them.
 */
const consentWordsSchema = z
  .string()
  .max(40)
  .regex(/^[\p{Script=Latin}\p{Nd}](?:[\p{Script=Latin}\p{Nd} ,'-]*[\p{Script=Latin}\p{Nd}])?$/u, {
    message:
      "use Latin letters, digits, spaces, commas, apostrophes and hyphens, with a letter or a digit at both ends",
  });

/** A table that a view opens, by its name in `appSpecificSyncable`. */
export const libraryViewTableSchema = z.strictObject({
  name: z.string().regex(/^[a-z_][a-z0-9_]*$/),
  /** The columns that an answer holds. They include the table's key. */
  columns: z.array(z.string().regex(/^[a-z_][a-z0-9_]*$/)).min(1),
  /**
   * The table's only key, when it holds the ID of a common record. A request
   * then names one record, and the row comes only while the view shows that
   * record. Without it, a request lists the table.
   */
  recordColumn: z.string().min(1).optional(),
  /** Only rows whose columns hold these values. */
  onlyWhere: z
    .record(z.union([z.boolean(), z.number().int(), z.string().regex(/^[A-Za-z0-9._-]{1,64}$/)]))
    .optional(),
});

/**
 * What one member of a cloud may show another one in this app: the records of
 * the app's file types, and the label keys, tables and columns named here. A
 * view only reads. Nothing outside this list opens, and a cloud operator
 * approves the list at the install. `library-views.ts` checks it against the
 * rest of the manifest.
 */
export const libraryViewsSchema = z.strictObject({
  /** "People whom you let view your <library> also see <extras>." */
  consent: z.strictObject({
    library: consentWordsSchema,
    /** Required with a label key or a table, and refused without. */
    extras: consentWordsSchema.optional(),
  }),
  labelKeys: z.array(z.string().min(1)).default([]),
  tables: z.array(libraryViewTableSchema).default([]),
});

export type LibraryViewTable = z.infer<typeof libraryViewTableSchema>;
export type LibraryViews = z.infer<typeof libraryViewsSchema>;

export const infraRequirementsSchema = z.strictObject({
  fileAccess: z.array(fileAccessSchema).default([]),
  // All-access over every type + the `other` catch-all. Only the
  // `starkeep-drive` (User-Data-Owner) app may set this true; the validator
  // enforces that. Grants Drive the `common-data/*` IAM ceiling. Installable apps
  // must enumerate types in `fileAccess` instead.
  fileAccessAll: z.boolean().default(false),
  compute: z
    .strictObject({
      enabled: z.boolean().default(false),
      handlers: z.array(appComputeHandlerSchema).default([]),
    })
    .default({}),
  additionalResources: z.array(sharedResourceRequirementSchema).default([]),
  // sts:AssumeRole on ${StackPrefix}-app-* roles — only allowed for the cloud-data-server built-in app.
  brokerPower: z.boolean().default(false),
  appSpecificSyncable: appSpecificSyncableSchema.default({}),
  /** Without the entry, no user of the app sees an entry of another one. */
  appSharedData: appSharedDataSchema.optional(),
  sharedResources: z.array(sharedResourceRequirementSchema).default([]),
  /**
   * Label keys this app may write into `common_data.record_labels`. Capped at 64 —
   * the cardinality cap is the one that actually enforces the intent, since
   * byte caps alone leave an unbounded key space to smuggle content through.
   * The uniqueness check lives in validate.ts alongside the other cross-field
   * rules.
   */
  labelKeys: z.array(labelKeySchema).max(64).default([]),
  /**
   * The app may publish records to public links: anyone holding the link sees
   * the stand-ins of the records a public share names, with no sign-in. The
   * person approves it at install. The person may then create and manage a
   * public share from any of their devices, through the cloud. Cloud only,
   * since public shares live in the cloud and the anonymous read path is the
   * cloud's.
   */
  publicSharing: z.boolean().default(false),
  /**
   * The HTML file inside `dist.zip` that a public link opens, such as
   * `assets/index.html`. The platform answers `/apps/<appId>/p/<linkToken>`
   * with it, and writes the link's title and picture into its head for chat
   * apps. The page runs script files of the cloud's own address alone, so an
   * inline script refuses the install. Without the field, the app answers the
   * path itself.
   */
  publicLinkPage: bundleDirSchema("publicLinkPage", "file").optional(),
  /**
   * Scheduled jobs, run in the cloud once per enrolled user. See
   * {@link appJobSchema}. Cloud only, and each job names a compute handler.
   */
  jobs: z.array(appJobSchema).max(8).default([]),
  /**
   * A public website the app ships in its bundle. Anyone on the internet reads
   * it at `/sites/<appId>/`, with no sign-in. See {@link publicSiteSchema}.
   * Cloud only.
   */
  publicSite: publicSiteSchema.optional(),
  /**
   * An offline copy of each member's data for this app in each browser the
   * member uses it in, so its pages work with no network (STA-95). The copy
   * holds the app's syncable rows and the common records its grants reach, so
   * `replica: true` needs a table in `appSpecificSyncable`; the validator
   * enforces that. The consent dialog discloses the copy.
   */
  offline: offlineSchema.optional(),
  /**
   * A member may let another member of the cloud view the own library in this
   * app. Without the entry, nobody can. See {@link libraryViewsSchema}. Cloud
   * only.
   */
  libraryViews: libraryViewsSchema.optional(),
});

export const permissionEntrySchema = z.strictObject({
  subjectType: z.literal("app"),
  resourceType: z.enum(["type", "collection", "wildcard"]),
  resourceId: z.string().min(1),
  permissions: z.array(z.enum(["read", "write", "delete", "admin"])),
  rationale: z.string(),
});

// How admin-web should spawn this app's local dev/serve process. Optional —
// apps without a localRun block cannot be started from the admin UI. When
// `portFlag` is set, admin-web appends `[portFlag, <port>]` to args. The app
// keeps one port, so its browser origin survives restarts, until it is
// reinstalled or the operator moves it off a port another program holds; apps
// that pick their own port omit it.
export const localRunSchema = z.strictObject({
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  portFlag: z.string().optional(),
  // Working directory relative to the manifest's directory. Defaults to ".".
  cwd: z.string().default("."),
});

/**
 * A command admin-web runs in the app's folder at install: `installDependencies`
 * installs the app's packages before Install registers it, and `bundle` builds
 * the cloud bundle. Each must match the installer's approved command list, and
 * admin-web never passes it through a shell. Omitted, the installer infers the
 * command from the lockfile in `cwd`.
 */
export const installCommandSchema = z.strictObject({
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  // Working directory relative to the manifest's directory. Defaults to ".".
  cwd: z.string().default("."),
});

/**
 * One Android build of the app: the identity Android Key Attestation reports
 * for it. The cloud maps an attested key to the app whose package name and
 * signing certificate match, and then lets the key act only within that app's
 * grants.
 *
 * `signingCertSha256` lists every certificate any build in use is signed with,
 * the debug keystore included, as lowercase hex without separators.
 * `callbackScheme` is the custom URL scheme the managed login page returns to
 * (`<scheme>://auth/callback`).
 */
export const androidIdentitySchema = z.strictObject({
  package: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/, {
    message: "package must be an Android application id, such as app.starkeep.photos",
  }),
  signingCertSha256: z
    .array(
      z.string().regex(/^[0-9a-f]{64}$/, {
        message: "signingCertSha256 entries must be 64 lowercase hex characters",
      }),
    )
    .min(1)
    .max(8),
  callbackScheme: z.string().regex(/^[a-z][a-z0-9+.-]{1,62}$/, {
    message: "callbackScheme must be a lowercase URL scheme",
  }),
});

/** The mobile builds an app ships. Only Android is attestable today. */
export const mobileSchema = z.strictObject({
  android: androidIdentitySchema.optional(),
});

export const appManifestSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  version: z.string().min(1),
  // One sentence about the app, shown on its Dashboard cards.
  description: z.string().optional(),
  // The lowest platform protocol version the app needs (`PROTOCOL_VERSION` in
  // @starkeep/protocol-primitives). Both installers refuse an app whose
  // requirement the platform does not meet.
  protocolMinVersion: z
    .string()
    .refine((v) => parseProtocolVersion(v) !== null, {
      message: 'must be a version of the form "major.minor.patch"',
    })
    .default("1.0.0"),
  tier: appTierSchema,
  // Install targets. Default ["local"] preserves prior behavior (every
  // discovered app appeared in the local list). A "cloud" app may be static
  // (S3/CloudFront, or just hitting cloud-data-server) or compute-backed.
  targets: z.array(appTargetSchema).default(["local"]),
  requiredPermissions: z.array(permissionEntrySchema).default([]),
  optionalPermissions: z.array(permissionEntrySchema).default([]),
  infraRequirements: infraRequirementsSchema.default({}),
  localRun: localRunSchema.optional(),
  installDependencies: installCommandSchema.optional(),
  bundle: installCommandSchema.optional(),
  mobile: mobileSchema.optional(),
  homepage: z.string().url().optional(),
  author: z.string().optional(),
  license: z.string().optional(),
});

export type AppTier = z.infer<typeof appTierSchema>;
export type AppTarget = z.infer<typeof appTargetSchema>;
export type FileAccess = z.infer<typeof fileAccessSchema>;
export type LabelKey = z.infer<typeof labelKeySchema>;
export type SharedResourceRequirement = z.infer<typeof sharedResourceRequirementSchema>;
export type AppComputeRoute = z.infer<typeof appComputeRouteSchema>;
export type AppComputeHandler = z.infer<typeof appComputeHandlerSchema>;
export type AppJob = z.infer<typeof appJobSchema>;
export type PublicSite = z.infer<typeof publicSiteSchema>;
export type SyncableTableColumn = z.infer<typeof syncableTableColumnSchema>;
export type SyncableTable = z.infer<typeof syncableTableSchema>;
export type AppSpecificSyncable = z.infer<typeof appSpecificSyncableSchema>;
export type AppSharedTable = z.infer<typeof appSharedTableSchema>;
export type AppSharedData = z.infer<typeof appSharedDataSchema>;
export type LocalRun = z.infer<typeof localRunSchema>;
export type InstallCommand = z.infer<typeof installCommandSchema>;
export type PermissionEntry = z.infer<typeof permissionEntrySchema>;
export type InfraRequirements = z.infer<typeof infraRequirementsSchema>;
export type AndroidIdentity = z.infer<typeof androidIdentitySchema>;
export type MobileBuilds = z.infer<typeof mobileSchema>;
export type AppManifest = z.infer<typeof appManifestSchema>;
