/**
 * The move to the common data layout (`0002_common_data`) and of the apps' own
 * tables into one schema (`0003_app_data`) on real AWS: a cloud and a computer
 * that release 1 filled with made-up data take release 2.
 *
 * The suite needs a kept-up test stack on release 1 and a checkout of release
 * 1 (`STARKEEP_AWS_RELEASE_1_DIR`). That checkout's own code installs Probe,
 * runs the computer's data server and writes the data, so the upgrade meets
 * what release 1 really stores. Then this checkout runs the operator's
 * commands in their order: the update with the bootstrap's change, the
 * cleanup, and the second bootstrap update. After each, every record must
 * still name a file that opens.
 *
 * The suite saves what it made beside the stack's run state, so a run that
 * stopped after the update, for example on a network error, can continue on the
 * same stack (`STARKEEP_AWS_UPGRADE_CONTINUE=1`) without the steps that passed.
 *
 * A green run leaves the stack on release 2, so the next run needs a new stack
 * on release 1 (`README.md`, section "The upgrade from release 1").
 */

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  BackupClient,
  DeleteBackupVaultAccessPolicyCommand,
  PutBackupVaultAccessPolicyCommand,
} from "@aws-sdk/client-backup";
import {
  CreateFunctionCommand,
  DeleteFunctionCommand,
  InvokeCommand,
  LambdaClient,
  waitUntilFunctionActiveV2,
} from "@aws-sdk/client-lambda";
import {
  DeleteObjectCommand,
  GetObjectTaggingCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { signedFetch, USER_TOKEN_HEADER } from "@starkeep/app-client";
import { BOOTSTRAP_VERSION } from "@starkeep/aws-bootstrap";
import {
  createRecordWithBytes,
  driveCreds,
  eventually,
  installAppDirect,
  solidPng,
  type LdsApp,
} from "@starkeep/e2e";
import { COMMON_DATA_KEY_PREFIX, SYNC_PROTOCOL_VERSION } from "@starkeep/protocol-primitives";
import { startLocalDataServer, type LocalDataServer } from "@starkeep/testkit";
import { withOldLayoutAccess } from "../../packages/admin-installer/src/old-layout-access.js";
import { backupNames } from "../../packages/admin-installer/src/backups.js";
import { roleChain } from "../../packages/admin-installer/src/session.js";
import { signInTestAdmin } from "./admin-user.js";
import { readBootstrapStack, stackConfigFrom } from "./bootstrap-stack.js";
import { chromium, signInWithBrowser, watchPageProblems } from "./browser.js";
import { CliFailure, CliStopped, runCliProcess } from "./cli-process.js";
import { cloudAppTokens } from "./cloud-app-session.js";
import {
  DRIVE_COVERAGE,
  INSUFFICIENT_PRIVILEGE,
  adminSql,
  appSchemas,
  appTableIndexes,
  appTableRights,
  asAppRole,
  asInstaller,
  cloudHold,
  installerFacts,
  ownSchemas,
  refusalOf,
  rightsByDefault,
  takenOver,
  type Sql,
} from "./cloud-database.js";
import {
  AWS_TESTS_ENABLED,
  REGION,
  RELEASE_1_DIR,
  STACK_PREFIX,
  TEARDOWN,
  UPGRADE_CONTINUE,
} from "./env.js";
import { stepFailedRun } from "./failure-record.js";
import { whyNotDisposable } from "./full-database.js";
import {
  updatePlatform,
  runInstallCli,
  runTeardownScript,
  signInThisMachine,
  stopLiveCliProcesses,
  TEARDOWN_HOOK_TIMEOUT_MS,
  type AdminSession,
} from "./installers.js";
import { probeApp } from "./probe-app.js";
import { liveDeployments } from "./region.js";
import {
  acquireRunLock,
  readConfig,
  releaseRunLock,
  resetLocalNodeState,
  runPaths,
  writeConfig,
  type AdminCredentials,
  type TestStackConfig,
} from "./run-state.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const MINUTE = 60_000;

const OLD_PREFIX = "shared/";
const NEW_PREFIX = COMMON_DATA_KEY_PREFIX;
const newKeyOf = (oldKey: string) => NEW_PREFIX + oldKey.slice(OLD_PREFIX.length);

/** More rows than the key rewrite takes in one transaction. */
const AVAILABILITY_ROWS = 1_200;
const AVAILABILITY_USER = "e2e-upgrade-availability";

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const base64Sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("base64");

/** A picture no earlier run wrote, so the cloud never answers with an older record. */
const freshPng = (size: number) =>
  solidPng([...randomBytes(3)] as [number, number, number], size + (randomBytes(1)[0]! % 32));

interface StoredObject {
  size: number;
  storageClass: string;
}

interface MadeFile {
  id: string;
  bytes: Buffer;
}

/**
 * What the suite made, and which steps passed, for a run that continues. Bytes
 * are base64.
 */
interface SavedJourney {
  done: string[];
  noteId: string;
  userId: string;
  made: Array<{ id: string; bytes: string }>;
  queued: Array<{ id: string; bytes: string }>;
  lateBytes: string;
  archivedId: string;
  sharedStandInId: string;
  deletedId: string;
  linkToken: string;
  oldFileUrl: string;
  uploadsBefore: number;
  objectsBefore: Array<[string, StoredObject]>;
  rowsBefore: Record<string, number>;
  appRowsBefore: Record<string, number>;
  recordsBefore: Array<[string, string]>;
}

const STACK_STEP = "finds the stack on release 1's layout";
const SEED_STEP = "release 1 fills the member's library from a computer and from the cloud";

const packed = (file: MadeFile) => ({ id: file.id, bytes: file.bytes.toString("base64") });
const unpacked = (file: { id: string; bytes: string }): MadeFile => ({
  id: file.id,
  bytes: Buffer.from(file.bytes, "base64"),
});

/**
 * A request for a stored file. A file check sends hundreds, so one failed name
 * lookup or dropped connection on this machine gets two more tries. An answer
 * of any status is the result.
 */
async function fetchFile(url: string, init?: RequestInit): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetch(url, init);
    } catch (err) {
      if (attempt === 3) throw err;
      console.log(`[e2e-aws] a file request got no answer, trying again: ${String(err)}`);
      await new Promise((r) => setTimeout(r, attempt * 2_000));
    }
  }
}

(AWS_TESTS_ENABLED && RELEASE_1_DIR ? describe : describe.skip)(
  "the upgrade from release 1 to the common data layout, on a real AWS account",
  () => {
    const release1 = resolve(REPO_ROOT, RELEASE_1_DIR ?? ".");
    const paths = runPaths(STACK_PREFIX);
    const probeId = probeApp.appId;
    const probeRole = `"${STACK_PREFIX}_app_${probeId}"`;
    const s3 = new S3Client({ region: REGION });

    let anyFailed = false;
    let holdsPrefix = false;
    let config: TestStackConfig;
    let admin: AdminCredentials;
    let session: AdminSession;
    let lds: LocalDataServer | undefined;
    let drive: LdsApp;
    let userId: string;

    /** Every file the suite wrote through release 1, with what must open after the upgrade. */
    const made = new Map<string, MadeFile>();
    let archived: MadeFile;
    let deletedId: string;
    let sharedStandIn: MadeFile;
    let linkToken: string;
    let oldFileUrl: string;
    /** Files the computer still owes the cloud when the update starts. */
    let queued: MadeFile[];
    let lateBytes: Buffer;
    let noteId = `upgrade-${randomBytes(6).toString("hex")}`;

    let uploadsBefore: number;
    let objectsBefore: Map<string, StoredObject>;
    let rowsBefore: Record<string, number>;
    /** The apps' own rows, under the names that the upgrade gives their tables. */
    let appRowsBefore: Record<string, number>;
    /** The admin's live records whose file S3 held before the upgrade. */
    let recordsBefore: Map<string, string>;
    let updateOutput = "";
    let lateUpload: Parameters<typeof putSigned>[0] | undefined;

    const savedPath = join(paths.dataDir, "upgrade-journey.json");
    let saved: SavedJourney | undefined;
    const save = () => writeFileSync(savedPath, JSON.stringify(saved), { mode: 0o600 });

    // ── The stack, read with the operator's AWS credentials ──────────────────

    const sql: Sql = (text, values) => adminSql(config.auroraEndpoint!, REGION)(text, values);

    async function objectsUnder(prefix: string): Promise<Map<string, StoredObject>> {
      const found = new Map<string, StoredObject>();
      let token: string | undefined;
      do {
        const page = await s3.send(
          new ListObjectsV2Command({
            Bucket: config.s3Bucket!,
            Prefix: prefix,
            ContinuationToken: token,
          }),
        );
        for (const object of page.Contents ?? []) {
          found.set(object.Key!, {
            size: object.Size ?? 0,
            storageClass: object.StorageClass ?? "STANDARD",
          });
        }
        token = page.NextContinuationToken;
      } while (token);
      return found;
    }

    async function tagsOf(key: string): Promise<Record<string, string>> {
      const out = await s3.send(
        new GetObjectTaggingCommand({ Bucket: config.s3Bucket!, Key: key }),
      );
      return Object.fromEntries((out.TagSet ?? []).map((t) => [t.Key!, t.Value!]));
    }

    async function uploadsUnder(prefix: string): Promise<number> {
      const out = await s3.send(
        new ListMultipartUploadsCommand({ Bucket: config.s3Bucket!, Prefix: prefix }),
      );
      return out.Uploads?.length ?? 0;
    }

    /** The rows of every table of `schema`, by the table's bare name. */
    async function rowCounts(schemas: string[]): Promise<Record<string, number>> {
      const tables = await sql<{ table_schema: string; table_name: string }>(
        "SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema = ANY($1)",
        [schemas],
      );
      const counts: Record<string, number> = {};
      for (const { table_schema: schema, table_name: table } of tables) {
        const [row] = await sql<{ n: string }>(`SELECT count(*) AS n FROM "${schema}"."${table}"`);
        counts[table] = Number(row!.n);
      }
      return counts;
    }

    async function liveRecordKeys(table: string): Promise<Map<string, string>> {
      const rows = await sql<{ id: string; key: string }>(
        `SELECT id, object_storage_key AS key FROM ${table}
         WHERE user_id = $1 AND deleted_at IS NULL AND object_storage_key IS NOT NULL`,
        [userId],
      );
      return new Map(rows.map((r) => [r.id, r.key]));
    }

    // ── The cloud, as an app's server reaches it for the signed-in member ────

    const secrets = new Map<string, string>();
    async function cloudSecret(appId: string): Promise<string> {
      const known = secrets.get(appId);
      if (known) return known;
      const res = await new SSMClient({ region: REGION }).send(
        new GetParameterCommand({
          Name: `/${STACK_PREFIX}/app-creds/${appId}`,
          WithDecryption: true,
        }),
      );
      const { hmacSecret } = JSON.parse(res.Parameter!.Value!) as { hmacSecret: string };
      secrets.set(appId, hmacSecret);
      return hmacSecret;
    }

    let member: { idToken: string; expiresAt: number } | undefined;
    async function memberToken(): Promise<string> {
      if (!member || Date.now() > member.expiresAt - 5 * MINUTE) {
        const tokens = await cloudAppTokens(config, admin.email, admin.password);
        member = { idToken: tokens.idToken, expiresAt: Date.now() + tokens.expiresIn * 1000 };
      }
      return member.idToken;
    }

    /** A request that an app's server in the cloud sends. Apps send no sync version. */
    async function cloud(
      appId: string,
      path: string,
      init: Parameters<typeof signedFetch>[2] = {},
    ): Promise<Response> {
      const creds = {
        appId,
        hmacSecret: await cloudSecret(appId),
        dataServerUrl: `${config.apiGatewayUrl}/apps/${appId}`,
      };
      return signedFetch(creds, path, {
        ...init,
        headers: { ...(init?.headers ?? {}), [USER_TOKEN_HEADER]: await memberToken() },
      });
    }

    async function cloudJson<T>(appId: string, path: string, body?: unknown): Promise<T> {
      const res = await cloud(
        appId,
        path,
        body === undefined
          ? {}
          : {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body),
            },
      );
      const text = await res.text();
      expect(res.status, `${appId} ${path}: ${text}`).toBeLessThan(300);
      return JSON.parse(text) as T;
    }

    const DRIVE = "starkeep-drive";

    async function fileUrl(appId: string, id: string): Promise<string> {
      return (await cloudJson<{ url: string }>(appId, `/data/records/${id}/file-url`)).url;
    }

    /** The file opens through its signed URL, under the new path, and holds its bytes. */
    async function expectOpens(appId: string, file: MadeFile): Promise<void> {
      const url = await fileUrl(appId, file.id);
      expect(new URL(url).pathname).toMatch(/^\/common-data\//);
      const res = await fetchFile(url);
      expect(res.status, url).toBe(200);
      expect(sha256(Buffer.from(await res.arrayBuffer()))).toBe(sha256(file.bytes));
    }

    /**
     * Every record the member had before the upgrade still names a file that
     * opens, at its full size. The files this suite wrote are compared byte
     * for byte; a file an earlier run left answers a request for its first byte.
     */
    async function expectEveryRecordOpens(): Promise<void> {
      const ids = [...recordsBefore.keys()];
      const unreadable: string[] = [];
      for (let i = 0; i < ids.length; i += 100) {
        const chunk = ids.slice(i, i + 100);
        const { urls } = await cloudJson<{
          // The cloud answers its bigint column as text.
          urls: Record<string, { url: string; sizeBytes?: number | string }>;
        }>(DRIVE, "/data/records/file-urls", { ids: chunk });
        for (let j = 0; j < chunk.length; j += 10) {
          await Promise.all(
            chunk.slice(j, j + 10).map(async (id) => {
              const entry = urls[id];
              if (!entry) return void unreadable.push(`${id}: no URL`);
              const res = await fetchFile(entry.url, { headers: { Range: "bytes=0-0" } });
              await res.arrayBuffer();
              const total = Number(res.headers.get("content-range")?.split("/")[1]);
              if (res.status !== 206 || total !== Number(entry.sizeBytes)) {
                unreadable.push(`${id}: ${res.status}, ${total} of ${entry.sizeBytes} bytes`);
              }
            }),
          );
        }
      }
      expect(unreadable).toEqual([]);
      for (const file of made.values()) await expectOpens(DRIVE, file);
    }

    /** A visitor without a sign-in opens the link's page and its file, stored under `path`. */
    async function expectPublicLinkOpens(path: RegExp): Promise<void> {
      const base = `${config.publicBaseUrl}/public-shares/${linkToken}`;
      const page = await fetchFile(`${base}/items`);
      expect(page.status, await page.clone().text()).toBe(200);
      const { items } = (await page.json()) as {
        items: Array<{ sizes: Array<{ url: string }> }>;
      };
      expect(items).toHaveLength(1);
      for (const url of [items[0]!.sizes.at(-1)!.url, `${base}/file/upgrade-photo.avif`]) {
        const file = await fetchFile(url);
        const bytes = Buffer.from(await file.arrayBuffer());
        expect(file.status, bytes.toString("utf-8").slice(0, 300)).toBe(200);
        expect(new URL(file.url).pathname).toMatch(path);
        expect(bytes.equals(sharedStandIn.bytes)).toBe(true);
      }
    }

    /** The note that the member wrote on release 1 answers the app in the cloud. */
    async function expectNoteInCloud(): Promise<void> {
      // An install writes the app a new secret and binds its database role again.
      secrets.delete(probeId);
      const rows = await eventually(
        () => cloudJson<unknown>(probeId, `/app-data/db/${probeApp.appTable.name}`),
        { timeoutMs: 5 * MINUTE, intervalMs: 5_000 },
      );
      expect(JSON.stringify(rows)).toContain(noteId);
    }

    /** An app's server adds a photo to the member's library, and Drive opens it. */
    async function expectAppSavesPhoto(): Promise<void> {
      const bytes = freshPng(20);
      const contentHash = sha256(bytes);
      const signed = await cloudJson<{
        url: string;
        key: string;
        checksumSha256: string;
        storageClass: string;
      }>(probeId, "/files/presign", { type: "image/png", contentType: "image/png", contentHash });
      expect(signed.key.startsWith(NEW_PREFIX), signed.key).toBe(true);
      const put = await putSigned(signed, "image/png", bytes);
      expect(put.status, await put.text()).toBe(200);
      const { record } = await cloudJson<{ record: { id: string } }>(probeId, "/data/records", {
        type: "image/png",
        contentType: "image/png",
        contentHash,
        sizeBytes: bytes.length,
        fileName: "after-upgrade.png",
      });
      await expectOpens(DRIVE, { id: record.id, bytes });
    }

    /**
     * An upload URL that outlives the stopped update, and the next one's backup
     * and copy. The cloud signs with a cached session of 15 minutes, so a URL
     * may live for half a minute only, until the cloud opens its next session.
     */
    async function longLivedUpload(bytes: Buffer): Promise<Parameters<typeof putSigned>[0]> {
      let signed!: Parameters<typeof putSigned>[0];
      await eventually(
        async () => {
          signed = await cloudJson(DRIVE, "/files/presign", {
            type: "image/png",
            contentType: "image/png",
            contentHash: sha256(bytes),
          });
          const lifetime = Number(new URL(signed.url).searchParams.get("X-Amz-Expires"));
          expect(lifetime, "seconds that the upload URL lives").toBeGreaterThan(11 * 60);
        },
        { timeoutMs: 13 * MINUTE, intervalMs: 15_000 },
      );
      return signed;
    }

    function putSigned(
      signed: {
        url: string;
        checksumSha256: string;
        storageClass: string;
        tagging?: Record<string, string>;
      },
      contentType: string,
      bytes: Buffer,
    ): Promise<Response> {
      return fetch(signed.url, {
        method: "PUT",
        headers: {
          "Content-Type": contentType,
          "x-amz-checksum-sha256": signed.checksumSha256,
          "x-amz-storage-class": signed.storageClass,
          ...(signed.tagging
            ? { "x-amz-tagging": new URLSearchParams(signed.tagging).toString() }
            : {}),
        },
        body: new Uint8Array(bytes),
      });
    }

    /** The upload that ends after the copy. A continued run has no URL left, so AWS credentials send it. */
    async function sendLateUpload(): Promise<Response> {
      if (lateUpload) return putSigned(lateUpload, "image/png", lateBytes);
      const hash = sha256(lateBytes);
      const key = `${OLD_PREFIX}${userId}/image/${hash.slice(0, 2)}/${hash}`;
      await s3.send(new PutObjectCommand({ Bucket: config.s3Bucket!, Key: key, Body: lateBytes }));
      return new Response("");
    }

    /** The operator's `starkeep` command, in the checkout that upgrades. */
    async function starkeep(...args: string[]): Promise<string> {
      return runCliProcess(
        process.execPath,
        [join(REPO_ROOT, "scripts", "starkeep.mjs"), ...args],
        {
          label: `starkeep ${args.join(" ")}`,
          timeoutMs: 25 * MINUTE,
          cwd: REPO_ROOT,
          env: { ...process.env, STARKEEP_DIR: paths.dataDir },
        },
      );
    }

    async function signIn(): Promise<void> {
      ({ admin, session } = await signInTestAdmin(paths, config));
    }

    /** `lines` appear in `output` in this order. */
    function expectInOrder(output: string, lines: readonly (string | RegExp)[]): void {
      let from = 0;
      for (const line of lines) {
        const rest = output.slice(from);
        const at = typeof line === "string" ? rest.indexOf(line) : rest.search(line);
        expect(at, `"${String(line)}" is missing after:\n${output.slice(0, from)}`).not.toBe(-1);
        from += at + 1;
      }
    }

    beforeAll(async () => {
      anyFailed = true;
      const server = join(release1, "apps/local-data-server/server.ts");
      if (!existsSync(server)) {
        throw new Error(`STARKEEP_AWS_RELEASE_1_DIR=${RELEASE_1_DIR} holds no Starkeep checkout.`);
      }
      const reason = whyNotDisposable(STACK_PREFIX, liveDeployments());
      if (reason) throw new Error(`This suite changes a disposable test stack alone. ${reason}`);
      const takeover = acquireRunLock(paths, REPO_ROOT);
      holdsPrefix = true;
      if (takeover) console.log(takeover);
      if (UPGRADE_CONTINUE) await continueJourney();
      else {
        resetLocalNodeState(paths);
        rmSync(savedPath, { force: true });
      }
      anyFailed = false;
    });

    /** Take up the journey that an earlier run stopped after its seed. */
    async function continueJourney(): Promise<void> {
      if (!existsSync(savedPath)) {
        throw new Error(`${savedPath} is missing, so there is no journey to continue.`);
      }
      const was = JSON.parse(readFileSync(savedPath, "utf-8")) as SavedJourney;
      saved = was;
      ({ noteId, userId, deletedId, linkToken, oldFileUrl, uploadsBefore, rowsBefore } = was);
      ({ appRowsBefore } = was);
      for (const file of was.made) made.set(file.id, unpacked(file));
      archived = made.get(was.archivedId)!;
      sharedStandIn = made.get(was.sharedStandInId)!;
      queued = was.queued.map(unpacked);
      // The waiting photos join the library once the computer's step sent them.
      if (was.done.some((step) => step.startsWith("the computer that held release 1's store"))) {
        for (const file of queued) made.set(file.id, file);
      }
      lateBytes = Buffer.from(was.lateBytes, "base64");
      objectsBefore = new Map(was.objectsBefore);
      recordsBefore = new Map(was.recordsBefore);
      config = readConfig(paths)!;
      await signIn();
    }

    beforeEach((ctx) => {
      if (UPGRADE_CONTINUE && saved?.done.includes(ctx.task.name)) ctx.skip();
    });

    afterEach((ctx) => {
      if (stepFailedRun(ctx.task)) anyFailed = true;
      else if (saved && !saved.done.includes(ctx.task.name)) {
        saved.done.push(ctx.task.name);
        save();
      }
    });

    afterAll(async () => {
      if (!holdsPrefix) return;
      try {
        await stopLiveCliProcesses();
        await lds?.stop();
        if (anyFailed || TEARDOWN === "none") {
          console.log(
            `[e2e-aws] leaving ${STACK_PREFIX} up (${anyFailed ? "a step failed" : "teardown none"})`,
          );
          return;
        }
        await runTeardownScript(
          TEARDOWN === "apps" ? "teardown-cloud-data-server.sh" : "teardown-bootstrap.sh",
          paths,
        );
      } finally {
        releaseRunLock(paths);
      }
    }, TEARDOWN_HOOK_TIMEOUT_MS);

    // ── Release 1 ────────────────────────────────────────────────────────────

    it(STACK_STEP, async () => {
      const stack = await readBootstrapStack({ stackPrefix: STACK_PREFIX, region: REGION });
      const saved = readConfig(paths);
      const reset =
        "Reset the stack to release 1 first (e2e-aws/README.md, section " +
        '"The upgrade from release 1").';
      if (!stack || !saved?.apiGatewayUrl) {
        throw new Error(`${STACK_PREFIX} holds no cloud. ${reset}`);
      }
      config = stackConfigFrom(
        saved,
        STACK_PREFIX,
        stack.outputs,
        join(release1, "test-apps", probeId),
      );
      writeConfig(paths, config);
      const health = (await (await fetch(`${config.apiGatewayUrl}/health`)).json()) as {
        syncProtocolVersion?: number;
      };
      expect(health.syncProtocolVersion, reset).toBe(1);
      expect((await objectsUnder(NEW_PREFIX)).size, reset).toBe(0);
      const ledger = await sql<{ id: string }>("SELECT id FROM platform.schema_migrations");
      expect(
        ledger.map((row) => row.id),
        reset,
      ).toEqual(["0001_baseline"]);
      await signIn();
    });

    it(SEED_STEP, async () => {
      await runInstallCli("cli-install-app", [probeId], paths, session, { checkout: release1 });

      lds = await startLocalDataServer({
        starkeepDir: paths.dataDir,
        config: { ...config } as Record<string, unknown>,
        signIn: false,
        checkout: release1,
      });
      drive = await driveCreds(lds.url);
      const signedIn = await signInThisMachine(lds.url, config, admin);
      expect(signedIn.state).toBe("signed-in");
      userId = signedIn.userId!;
      const manifest = JSON.parse(
        readFileSync(join(release1, "test-apps", probeId, "starkeep.manifest.json"), "utf-8"),
      ) as Record<string, unknown>;
      const probe = await installAppDirect(lds.url, manifest);

      // From the computer: photos, a document, an original that may be
      // archived with its stand-in, and a record that the member deletes.
      const photo = { bytes: freshPng(40) };
      const document = { bytes: Buffer.from(`Upgrade notes ${randomBytes(8).toString("hex")}\n`) };
      const removed = { bytes: freshPng(30) };
      const add = async (app: LdsApp, bytes: Buffer, type: string, fileName: string) => {
        const { record } = await createRecordWithBytes(app, {
          type,
          contentType: type === "text/txt" ? "text/plain" : type,
          bytes,
          fileName,
        });
        return { id: record.id, bytes };
      };
      const local = [
        await add(probe, photo.bytes, "image/png", "upgrade-photo.png"),
        await add(drive, document.bytes, "text/txt", "upgrade-notes.txt"),
      ];
      const toDelete = await add(probe, removed.bytes, "image/png", "upgrade-deleted.png");
      deletedId = toDelete.id;
      const note = await probe.fetch(`/app-data/db/${probeApp.appTable.name}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ row: probeApp.appTable.row(noteId) }),
      });
      expect(note.status, await note.text()).toBe(200);
      const label = await probe.fetch("/data/labels", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          labels: [{ recordId: local[0]!.id, key: probeApp.labelKeys.valued, value: noteId }],
        }),
      });
      expect(label.status, await label.text()).toBeLessThan(300);
      for (const file of local) made.set(file.id, file);

      await eventually(
        async () => {
          expect((await drive.fetch("/sync/now", { method: "POST" })).status).toBe(200);
          const keys = await liveRecordKeys("shared.records");
          const stored = await objectsUnder(`${OLD_PREFIX}${userId}/`);
          for (const { id } of [...local, toDelete]) {
            expect(stored.has(keys.get(id) ?? "no record"), `${id} has not reached S3`).toBe(true);
          }
          expect((await probe.fetch("/sync/now", { method: "POST" })).status).toBe(200);
          const rows = await cloudJson<unknown>(probeId, `/app-data/db/${probeApp.appTable.name}`);
          expect(JSON.stringify(rows)).toContain(noteId);
          const labels = await sql("SELECT 1 FROM shared.record_labels WHERE value = $1", [noteId]);
          expect(labels, "the label has not reached the cloud").toHaveLength(1);
        },
        { timeoutMs: 3 * MINUTE, intervalMs: 3_000 },
      );
      const gone = await drive.fetch(`/data/records/${deletedId}`, { method: "DELETE" });
      expect(gone.status, await gone.text()).toBeLessThan(300);
      await eventually(
        async () => {
          expect((await drive.fetch("/sync/now", { method: "POST" })).status).toBe(200);
          expect((await liveRecordKeys("shared.records")).has(deletedId)).toBe(false);
        },
        { timeoutMs: 2 * MINUTE, intervalMs: 3_000 },
      );

      // An original past the archive's size floor with its stand-in. Their
      // arrival tags the original for the colder storage tier.
      const register = async (
        send: LdsApp["fetch"],
        bytes: Buffer,
        type: string,
        fields: Record<string, unknown> = {},
      ): Promise<MadeFile> => {
        const upload = await send(`/data/files?type=${encodeURIComponent(type)}`, {
          method: "POST",
          headers: { "Content-Type": type },
          body: bytes,
        });
        expect(upload.status, await upload.clone().text()).toBe(200);
        const { contentHash, sizeBytes } = (await upload.json()) as {
          contentHash: string;
          sizeBytes: number;
        };
        const created = await send("/data/records", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            type,
            contentType: type,
            contentHash,
            sizeBytes,
            fileName: `upgrade-${contentHash.slice(0, 8)}`,
            ...fields,
          }),
        });
        expect(created.status, await created.clone().text()).toBeLessThan(300);
        const { record } = (await created.json()) as { record: { id: string } };
        const file = { id: record.id, bytes };
        made.set(file.id, file);
        return file;
      };
      archived = await register(drive.fetch, randomBytes(1_200_000), "image/jpeg", {
        fidelity: 6000,
      });
      const synced = async (id: string) => {
        expect((await drive.fetch("/sync/now", { method: "POST" })).status).toBe(200);
        const key = (await liveRecordKeys("shared.records")).get(id);
        expect(key, `${id} has not reached the cloud`).toBeDefined();
        expect((await objectsUnder(key!)).size, `${key} has not reached S3`).toBe(1);
        return key!;
      };
      const patience = { timeoutMs: 2 * MINUTE, intervalMs: 3_000 };
      await eventually(() => synced(archived.id), patience);
      const standIn = await register(drive.fetch, randomBytes(40_000), "image/avif", {
        parentId: archived.id,
        standIn: { role: "canonical", fidelity: 4272 },
      });
      await eventually(async () => {
        await synced(standIn.id);
        expect(Object.keys(await tagsOf(await synced(archived.id)))).not.toEqual([]);
      }, patience);

      // A photo that the app's server in the cloud saves.
      await register((path, init) => cloud(probeId, path, init), freshPng(45), "image/png");

      // The app publishes a link to the archivable photo. A visitor gets its
      // stand-in, on a page that needs the photo's dimensions.
      await cloudJson(probeId, `/data/records/${archived.id}/metadata`, {
        typeId: "image",
        metadata: { width: 6000, height: 4000 },
      });
      // The page sorts by capture time, which reads the videos' table too, so
      // the role of an app for images alone gets the read that a photo app's
      // role has. The grant must follow its table through the upgrade.
      await sql(`GRANT SELECT ON shared.record_video_metadata TO ${probeRole}`);
      sharedStandIn = standIn;
      const { publicShare } = await cloudJson<{ publicShare: { linkToken: string } }>(
        probeId,
        "/data/public-shares",
        {
          source: { kind: "record", recordId: archived.id },
          title: "Upgrade photo",
          lifetime: "never",
        },
      );
      linkToken = publicShare.linkToken;
      expect(linkToken, JSON.stringify(publicShare)).toBeTruthy();
      await expectPublicLinkOpens(/^\/shared\//);
      oldFileUrl = await fileUrl(DRIVE, local[0]!.id);
      expect(new URL(oldFileUrl).pathname).toMatch(/^\/shared\//);
      expect((await fetch(oldFileUrl)).status).toBe(200);
    });

    it("release 1 leaves uploads that the update interrupts or outruns", async () => {
      // The computer goes offline, and the member adds two photos there.
      expect((await fetch(`${lds!.url}/auth/sign-out`, { method: "POST" })).status).toBe(200);
      const interrupted = freshPng(60);
      const late = freshPng(50);
      queued = [];
      for (const [bytes, fileName] of [
        [interrupted, "upgrade-interrupted.png"],
        [late, "upgrade-late.png"],
      ] as const) {
        const { record } = await createRecordWithBytes(drive, { bytes, fileName });
        queued.push({ id: record.id, bytes });
      }
      await lds!.stopKeepData();
      lds = undefined;

      // One upload stops after its first part, as a phone's does in a pocket.
      const part = { partNumber: 1, checksumSha256: base64Sha256(interrupted) };
      const started = await cloudJson<{ parts: Array<{ url: string }> }>(
        DRIVE,
        "/files/multipart/presign",
        {
          type: "image/png",
          contentType: "image/png",
          contentHash: sha256(interrupted),
          parts: [part],
        },
      );
      const sent = await fetch(started.parts[0]!.url, {
        method: "PUT",
        headers: { "x-amz-checksum-sha256": part.checksumSha256 },
        body: new Uint8Array(interrupted),
      });
      expect(sent.status, await sent.text()).toBe(200);
      uploadsBefore = await uploadsUnder(OLD_PREFIX);
      expect(uploadsBefore).toBeGreaterThan(0);

      // The other gets its upload URL right before the update.
      lateBytes = late;

      // The availability table is empty until an object is archived, and its
      // key is part of its primary key, which the upgrade rewrites.
      await sql("DELETE FROM shared.object_availability WHERE user_id = $1", [AVAILABILITY_USER]);
      await sql(
        `INSERT INTO shared.object_availability (user_id, object_storage_key, state, observed_at_ms)
         SELECT $1, 'shared/' || $1 || '/image/00/' || n, 'instant', n
         FROM generate_series(1, ${AVAILABILITY_ROWS}) AS n`,
        [AVAILABILITY_USER],
      );

      objectsBefore = await objectsUnder(OLD_PREFIX);
      rowsBefore = await rowCounts(["shared"]);
      appRowsBefore = {};
      for (const schema of await appSchemas(sql)) {
        for (const [table, n] of Object.entries(await rowCounts([schema]))) {
          appRowsBefore[`${schema.slice("app_".length)}__${table}`] = n;
        }
      }
      expect(appRowsBefore[`${probeId}__${probeApp.appTable.name}`]).toBeGreaterThan(0);
      const keys = await liveRecordKeys("shared.records");
      recordsBefore = new Map([...keys].filter(([, key]) => objectsBefore.has(key)));
      for (const id of made.keys()) expect([...recordsBefore.keys()]).toContain(id);
      saved = {
        done: [STACK_STEP, SEED_STEP],
        noteId,
        userId,
        made: [...made.values()].map(packed),
        queued: queued.map(packed),
        lateBytes: lateBytes.toString("base64"),
        archivedId: archived.id,
        sharedStandInId: sharedStandIn.id,
        deletedId,
        linkToken,
        oldFileUrl,
        uploadsBefore,
        objectsBefore: [...objectsBefore],
        rowsBefore,
        appRowsBefore,
        recordsBefore: [...recordsBefore],
      };
      save();
      console.log(
        `[e2e-aws] release 1 holds ${objectsBefore.size} files, ${rowsBefore.records} records, ` +
          `${recordsBefore.size} of them the member's with a file`,
      );
    });

    // ── The update ───────────────────────────────────────────────────────────

    it("an update whose backup AWS refuses returns the cloud to service and changes no stored data (CLOUD-SETUP-251)", async () => {
      await signIn();
      const backup = new BackupClient({ region: REGION });
      const { vault } = backupNames(STACK_PREFIX);
      await backup.send(
        new PutBackupVaultAccessPolicyCommand({
          BackupVaultName: vault,
          Policy: JSON.stringify({
            Version: "2012-10-17",
            Statement: [
              {
                Effect: "Deny",
                Principal: "*",
                Action: "backup:StartBackupJob",
                Resource: "*",
              },
            ],
          }),
        }),
      );
      let failure: unknown;
      try {
        await updatePlatform(paths, config);
      } catch (err) {
        failure = err;
      } finally {
        await backup.send(new DeleteBackupVaultAccessPolicyCommand({ BackupVaultName: vault }));
      }
      if (!(failure instanceof CliFailure)) throw failure ?? new Error("The update passed.");
      expect(failure.exitCode, failure.output).toBe(1);
      expectInOrder(failure.output, [
        // A rerun after a later step's failure finds the bootstrap updated.
        /The stack reached UPDATE_COMPLETE\.|The stack already matches this template\./,
        "The cloud is upgrading.",
        "The cloud is back in service.",
        /Backup failed: .+ The upgrade did not start\./,
      ]);
      expect(await cloudHold(sql)).toBeNull();
      // The running code caches the flag for a moment.
      await eventually(
        async () => expect((await cloud(DRIVE, "/data/records?limit=1")).status).toBe(200),
        { timeoutMs: MINUTE, intervalMs: 3_000 },
      );
      expect(await objectsUnder(OLD_PREFIX)).toEqual(objectsBefore);
      expect((await objectsUnder(NEW_PREFIX)).size).toBe(0);
    });

    it("an update that stops once it took the cloud out of service leaves the cloud upgrading (CLOUD-SETUP-216, CLOUD-SETUP-220)", async () => {
      await signIn();
      // A held cloud signs no upload, so the late one gets its URL first.
      lateUpload = await longLivedUpload(lateBytes);
      // The command waits here for the cloud's caches, and no detached run is under way.
      const failure = await updatePlatform(paths, config, {
        stopAtLine: "The cloud is upgrading.",
      }).then(
        () => new Error("The update passed."),
        (err: unknown) => err,
      );
      if (!(failure instanceof CliStopped)) throw failure;
      expectInOrder(failure.output, [
        `The upgrade copies ${objectsBefore.size.toLocaleString("en-US")} files (`,
        "Upgrades 0002_common_data and 0003_app_data change stored data. The cloud answers no requests while they run.",
        "The cloud is upgrading.",
      ]);
      expect(failure.output).not.toContain("Backing up the cloud database.");
      expect((await cloudHold(sql))?.upgrade).toBe("0002_common_data");
      // The running code caches the flag for a moment.
      await eventually(
        async () => expect((await cloud(DRIVE, "/data/records?limit=1")).status).toBe(503),
        { timeoutMs: MINUTE, intervalMs: 3_000 },
      );
      expect(await objectsUnder(OLD_PREFIX)).toEqual(objectsBefore);
      expect((await objectsUnder(NEW_PREFIX)).size).toBe(0);
    });

    it(
      "the next update takes the hold over, backs up the cloud, copies every file and returns the cloud to service (CLOUD-SETUP-216, CLOUD-SETUP-222, CLOUD-SETUP-223, CLOUD-SETUP-239, CLOUD-SETUP-250)",
      async () => {
        await signIn();
        const stopped = await cloudHold(sql);
        expect(stopped, "the hold of the stopped update").not.toBeNull();
        let hold: ReturnType<typeof cloudHold> | undefined;
        let seen = "";
        let refusal: Promise<number> | undefined;
        let lateAnswer: Promise<string> | undefined;
        const onOutput = (text: string) => {
          seen += text;
          // This update holds the cloud once its backup starts.
          if (!refusal && seen.includes("Backing up the cloud database.")) {
            hold = cloudHold(sql);
            hold.catch(() => {});
            refusal = cloud(DRIVE, "/data/records?limit=1").then((res) => res.status);
            refusal.catch(() => {});
          }
          if (!lateAnswer && /Copied [\d,]+ files to common-data\/\./.test(seen)) {
            lateAnswer = sendLateUpload().then(
              async (res) => `${res.status} ${await res.text()}`.trim(),
              (err) => `no answer: ${String(err)} ${String((err as Error).cause ?? "")}`,
            );
          }
        };
        updateOutput = await updatePlatform(paths, config, { onOutput });
        expect(await lateAnswer, "the upload that ended after the copy").toBe("200");
        expectInOrder(updateOutput, [
          "The cloud is still upgrading from an earlier update. Finishing upgrade 0002_common_data.",
          "Backing up the cloud database.",
          /Backup taken at .+, kept until .+\./,
          uploadsBefore === 1
            ? "Cancelled 1 upload in progress. Its device sends it again after the upgrade."
            : `Cancelled ${uploadsBefore} uploads in progress. Devices send them again after the upgrade.`,
          `Copied ${objectsBefore.size.toLocaleString("en-US")} files to common-data/.`,
          "Cloud database: upgraded 0001_baseline → 0004_account_apps.",
          "Redeploying the cloud data server.",
          "Copied 1 file to common-data/.",
          "The cloud is back in service.",
          "Kept the originals under shared/.",
        ]);
        // The stopped update asked already.
        expect(updateOutput).not.toMatch(/changes? stored data/);
        expect(await hold).toEqual({ ...stopped, since: takenOver(stopped!.since) });
        expect(await cloudHold(sql)).toBeNull();
        expect(await refusal, "a request during the upgrade").toBe(503);
        config = readConfig(paths)!;
        const stack = await readBootstrapStack({ stackPrefix: STACK_PREFIX, region: REGION });
        expect(stack?.version).toBe(String(BOOTSTRAP_VERSION.bothPrefixes));
      },
      75 * MINUTE,
    );

    it("every file has its copy beside the original, with its size, class and tags (CLOUD-SETUP-222, SYNC-089)", async () => {
      const health = (await (await fetch(`${config.apiGatewayUrl}/health`)).json()) as {
        syncProtocolVersion?: number;
      };
      expect(health.syncProtocolVersion).toBe(SYNC_PROTOCOL_VERSION);
      const originals = await objectsUnder(OLD_PREFIX);
      const copies = await objectsUnder(NEW_PREFIX);
      for (const [key, object] of objectsBefore) {
        expect(originals.get(key), key).toEqual(object);
        expect(copies.get(newKeyOf(key)), newKeyOf(key)).toEqual(object);
      }
      const lateKey = [...originals.keys()].find((key) => key.endsWith(sha256(lateBytes)));
      expect(lateKey, "the late upload's original").toBeDefined();
      expect(copies.has(newKeyOf(lateKey!)), "the late upload's copy").toBe(true);
      expect(await uploadsUnder(OLD_PREFIX)).toBe(0);
      const archivedKey = recordsBefore.get(archived.id)!;
      const tags = await tagsOf(archivedKey);
      expect(Object.keys(tags).length, "the archivable original carries tags").toBeGreaterThan(0);
      expect(await tagsOf(newKeyOf(archivedKey))).toEqual(tags);
    });

    it("the cloud database keeps every row in its new table, and every key names the new layout (MIGRATE-023)", async () => {
      const after = await rowCounts(["common_data", "platform"]);
      // The last install step rows belong to the run, so Drive's redeploy may add some.
      const { app_install_steps: stepsBefore, ...before } = rowsBefore;
      expect(after).toMatchObject(before);
      expect(after.app_install_steps).toBeGreaterThanOrEqual(stepsBefore!);
      for (const table of ["records", "object_availability"]) {
        const prefixes = await sql<{ prefix: string; n: string }>(
          `SELECT split_part(object_storage_key, '/', 1) AS prefix, count(*) AS n
           FROM common_data.${table} GROUP BY 1`,
        );
        expect(prefixes, table).toEqual([{ prefix: "common-data", n: String(rowsBefore[table]) }]);
      }
      const [gone] = await sql<{ deleted_at: string | null }>(
        "SELECT deleted_at FROM common_data.records WHERE user_id = $1 AND id = $2",
        [userId, deletedId],
      );
      expect(gone?.deleted_at).toBeTruthy();
      const schemas = await sql("SELECT nspname FROM pg_namespace WHERE nspname = 'shared'");
      expect(schemas).toEqual([]);
    });

    it("every app's rows are in the one place, and each table answers its own app alone (MIGRATE-025, APP-DATA-162)", async () => {
      expect(await appSchemas(sql)).toEqual([]);
      const after = await rowCounts(["app_data"]);
      expect(Object.keys(after).sort()).toEqual(Object.keys(appRowsBefore).sort());
      for (const [table, n] of Object.entries(appRowsBefore)) {
        expect(after[table], table).toBeGreaterThanOrEqual(n);
      }
      // Every app asks Drive's table which devices hold a file.
      expect(await appTableRights(sql, STACK_PREFIX)).toEqual({
        missing: [],
        foreign: [`${DRIVE_COVERAGE} PUBLIC SELECT`],
      });
      expect(await rightsByDefault(sql)).toEqual({ owner: "admin", schemas: ["common_data"] });
    });

    it("the installer's role reads the same tables, rights and count as admin, so an install can check them", async () => {
      await signIn();
      const facts = await installerFacts(sql);
      expect(await asInstaller({ config, region: REGION, session }, installerFacts)).toEqual(facts);
      for (const { name, writers } of facts.appTables) {
        const role = `${STACK_PREFIX}_app_${name.split("__")[0]}`;
        expect(
          writers.filter((w) => w !== "admin"),
          name,
        ).toEqual([role]);
      }
      // The count holds every table of Starkeep, and none of Aurora DSQL's own.
      const [all] = await sql<{ n: number }>(
        `SELECT count(*)::int AS n FROM information_schema.tables
         WHERE table_schema = ANY($1) AND table_type = 'BASE TABLE'`,
        [await ownSchemas(sql)],
      );
      expect(facts.tableCount).toBe(Number(all!.n));
    });

    it("an app's role, signed in through its IAM role, writes its own table and is refused another app's (APP-DATA-162)", async () => {
      await signIn();
      const access = { config, region: REGION, session };
      const notes = `app_data."${probeId}__${probeApp.appTable.name}"`;
      const coverage = `app_data."${DRIVE_COVERAGE}"`;
      const refused = async (as: Sql, statements: string[]) => {
        for (const statement of statements)
          expect(await refusalOf(as, statement), statement).toBe(INSUFFICIENT_PRIVILEGE);
      };
      /** Write, read and delete one made-up row of `table`. */
      const uses = async (as: Sql, table: string, columns: string, values: string) => {
        await as(`INSERT INTO ${table} (user_id, ${columns}) VALUES ('e2e-role-check', ${values})`);
        const mine = `FROM ${table} WHERE user_id = 'e2e-role-check'`;
        expect(await as(`SELECT 1 AS one ${mine}`)).toHaveLength(1);
        await as(`DELETE ${mine}`);
        expect(await as(`SELECT 1 AS one ${mine}`)).toHaveLength(0);
      };
      await asAppRole(access, DRIVE, async (as) => {
        await refused(as, [
          `SELECT 1 FROM ${notes}`,
          `DELETE FROM ${notes}`,
          `CREATE TABLE app_data.e2e_role_check (id text)`,
        ]);
        await uses(as, coverage, "node_id, hlc", "'n', 'h'");
      });
      await asAppRole(access, probeId, async (as) => {
        await uses(as, notes, "record_id, updated_at, node_id", "'r', 't', 'n'");
        await as(`SELECT 1 FROM ${coverage}`);
        await refused(as, [
          `INSERT INTO ${coverage} (user_id, node_id, hlc) VALUES ('e2e-role-check', 'n', 'h')`,
          `SELECT 1 FROM app_data.starkeep_drive___starkeep_node_watermarks`,
        ]);
      });
    });

    it("the member opens every record's file through Drive in the cloud (MIGRATE-023, SHARED-215)", async () => {
      await expectEveryRecordOpens();
      await expectNoteInCloud();
      const where = encodeURIComponent(
        JSON.stringify({ app_id: probeId, key: probeApp.labelKeys.valued, value: noteId }),
      );
      const labels = await cloudJson<unknown>(probeId, `/data/labels?where=${where}`);
      expect(JSON.stringify(labels)).toContain([...made.keys()][0]);
    });

    it("an app that release 1 installed saves a photo, from its server and from its page (SHARED-218)", async () => {
      await expectAppSavesPhoto();
      const browser = await chromium.launch();
      const bytes = freshPng(12);
      const name = `after-upgrade-${Date.now()}.png`;
      const path = join(mkdtempSync(join(tmpdir(), "upgrade-ui-")), name);
      writeFileSync(path, bytes);
      let problemReport = () => "";
      try {
        const page = await browser.newPage();
        problemReport = watchPageProblems(page);
        await signInWithBrowser({
          page,
          appUrl: `${config.publicBaseUrl}/apps/${probeId}/`,
          email: admin.email,
          password: admin.password,
          signedInControl: probeApp.browser!.signedInControl,
          problemReport,
        });
        await page.locator('input[type="file"]').first().setInputFiles(path);
        await page
          .getByAltText(name)
          .first()
          .waitFor({ state: "visible", timeout: 2 * MINUTE });
      } catch (err) {
        throw new Error(`${(err as Error).message}${problemReport()}`, { cause: err });
      } finally {
        await browser.close();
      }
      const [row] = await sql<{ id: string; key: string }>(
        `SELECT id, object_storage_key AS key FROM common_data.records
         WHERE user_id = $1 AND original_filename = $2`,
        [userId, name],
      );
      expect(row?.key).toMatch(/^common-data\//);
      await expectOpens(DRIVE, { id: row!.id, bytes });
    });

    it("a public link from before the move still shows its file (SHARED-217)", async () => {
      await expectPublicLinkOpens(/^\/common-data\//);
      await sql(`REVOKE SELECT ON common_data.record_video_metadata FROM ${probeRole}`);
    });

    it("a file link saved before the move gives no file (SHARED-216)", async () => {
      const res = await fetch(oldFileUrl);
      const body = Buffer.from(await res.arrayBuffer());
      expect(res.status, body.toString("utf-8").slice(0, 300)).toBeGreaterThanOrEqual(400);
      expect(body.equals([...made.values()][0]!.bytes)).toBe(false);
    });

    it("the computer that held release 1's store updates, and its waiting photos reach the cloud (MIGRATE-023, SYNC-087, SYNC-088)", async () => {
      lds = await startLocalDataServer({
        starkeepDir: paths.dataDir,
        config: { ...config } as Record<string, unknown>,
        signIn: false,
      });
      expect(lds.logs()).toContain("data.db: upgraded 0001_baseline → 0002_common_data.");
      const folders = readdirSync(join(paths.dataDir, "objects"));
      expect(folders).toContain("common-data");
      expect(folders).not.toContain("shared");
      drive = await driveCreds(lds.url);
      const opensHere = async (file: MadeFile) => {
        const res = await drive.fetch(`/data/records/${file.id}/file-url`);
        expect(res.status, await res.clone().text()).toBe(200);
        const { url } = (await res.json()) as { url: string };
        const bytes = Buffer.from(await (await fetch(url)).arrayBuffer());
        expect(sha256(bytes)).toBe(sha256(file.bytes));
      };
      for (const file of queued) await opensHere(file);

      expect((await signInThisMachine(lds.url, config, admin)).state).toBe("signed-in");
      await eventually(
        async () => {
          const sync = await drive.fetch("/sync/now", { method: "POST" });
          expect(sync.status, await sync.clone().text()).toBe(200);
          const keys = await liveRecordKeys("common_data.records");
          const stored = await objectsUnder(`${NEW_PREFIX}${userId}/`);
          for (const { id } of queued) {
            expect(stored.has(keys.get(id) ?? "no record"), `${id} has not reached S3`).toBe(true);
          }
        },
        { timeoutMs: 3 * MINUTE, intervalMs: 3_000 },
      );
      for (const file of queued) {
        made.set(file.id, file);
        await expectOpens(DRIVE, file);
      }
      for (const file of made.values()) await opensHere(file);
      const late = await objectsUnder(OLD_PREFIX);
      expect(
        [...late.keys()].filter((key) => key.endsWith(sha256(queued[0]!.bytes))),
        "the interrupted upload left nothing under the old prefix",
      ).toEqual([]);
    });

    // ── The policy of the object work ────────────────────────────────────────

    it("the running cloud data server cannot use the policy that the move attaches to its role", async () => {
      await signIn();
      const account = config.accountId!;
      const roleArn = `arn:aws:iam::${account}:role/${STACK_PREFIX}-app-cloud-data-server-role`;
      const functionName = `${STACK_PREFIX}-app-cloud-data-server-session-check`;
      const folder = mkdtempSync(join(tmpdir(), "session-check-"));
      writeFileSync(
        join(folder, "index.mjs"),
        `import { S3Client, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { STSClient, GetCallerIdentityCommand } from "@aws-sdk/client-sts";
export const handler = async ({ Bucket, Key }) => {
  const { UserId } = await new STSClient({}).send(new GetCallerIdentityCommand({}));
  const deletion = await new S3Client({})
    .send(new DeleteObjectCommand({ Bucket, Key }))
    .then(() => "allowed", (err) => err.name);
  return { UserId, deletion };
};
`,
      );
      execFileSync("zip", ["-j", "-q", join(folder, "code.zip"), join(folder, "index.mjs")]);
      const lambda = new LambdaClient({ region: REGION });
      const keys = ["move-session", "lambda-session"].map(
        (name) => `${OLD_PREFIX}e2e-session-check/${name}`,
      );
      const bucket = config.s3Bucket!;
      for (const Key of keys) {
        await s3.send(new PutObjectCommand({ Bucket: bucket, Key, Body: "made up" }));
      }
      try {
        await lambda.send(
          new CreateFunctionCommand({
            FunctionName: functionName,
            Runtime: "nodejs22.x",
            Handler: "index.handler",
            Role: roleArn,
            Timeout: 30,
            Code: { ZipFile: readFileSync(join(folder, "code.zip")) },
          }),
        );
        await waitUntilFunctionActiveV2(
          { client: lambda, maxWaitTime: 120 },
          { FunctionName: functionName },
        );
        const answer = await withOldLayoutAccess(
          {
            stackPrefix: STACK_PREFIX,
            region: REGION,
            accountId: account,
            filesBucket: bucket,
            work: "cleanup",
            manager: () =>
              roleChain([config.managerRoleArn!], {
                region: REGION,
                sessionPrefix: "e2e-session-check",
                baseCredentials: {
                  ...session.awsCredentials,
                  expiration: new Date(Date.now() + 60 * MINUTE),
                },
              }),
          },
          async ({ call }) => {
            // The session that Manager opens may delete, so the policy applies.
            await call("s3:DeleteObject", (client) =>
              client.send(new DeleteObjectCommand({ Bucket: bucket, Key: keys[0]! })),
            );
            const res = await lambda.send(
              new InvokeCommand({
                FunctionName: functionName,
                Payload: JSON.stringify({ Bucket: bucket, Key: keys[1]! }),
              }),
            );
            return JSON.parse(Buffer.from(res.Payload!).toString("utf-8")) as {
              UserId?: string;
              deletion?: string;
            };
          },
        );
        expect(answer.UserId, JSON.stringify(answer)).toMatch(new RegExp(`:${functionName}$`));
        expect(answer.deletion).toBe("AccessDenied");
        const left = await objectsUnder(`${OLD_PREFIX}e2e-session-check/`);
        expect([...left.keys()]).toEqual([keys[1]]);
      } finally {
        await lambda
          .send(new DeleteFunctionCommand({ FunctionName: functionName }))
          .catch(() => {});
        for (const Key of keys) await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key }));
      }
    });

    // ── The cleanup, and the boundaries without the old prefix ───────────────

    it("a bootstrap update before the cleanup keeps shared/ in the boundaries (CLOUD-SETUP-226)", async () => {
      await signIn();
      const output = await starkeep("update", "--bootstrap", "--yes");
      expect(output).toContain(
        "The permission boundaries keep shared/ until `starkeep update --cleanup` runs.",
      );
      const stack = await readBootstrapStack({ stackPrefix: STACK_PREFIX, region: REGION });
      expect(stack?.version).toBe(String(BOOTSTRAP_VERSION.bothPrefixes));
    });

    it("the cleanup deletes the originals, after a copy of a file that arrived since (CLOUD-SETUP-224, SYNC-089)", async () => {
      const straggler = freshPng(70);
      const hash = sha256(straggler);
      const stragglerKey = `${OLD_PREFIX}${userId}/image/${hash.slice(0, 2)}/${hash}`;
      await s3.send(
        new PutObjectCommand({ Bucket: config.s3Bucket!, Key: stragglerKey, Body: straggler }),
      );
      const originals = await objectsUnder(OLD_PREFIX);
      const copiesBefore = await objectsUnder(NEW_PREFIX);
      const output = await starkeep("update", "--cleanup", "--yes");
      const count = originals.size.toLocaleString("en-US");
      expectInOrder(output, [
        `The cleanup deletes ${count} files (`,
        `Deleted ${count} files under shared/.`,
        "Next: run `starkeep update --bootstrap` to remove shared/ from the permission boundaries.",
      ]);
      expect((await objectsUnder(OLD_PREFIX)).size).toBe(0);
      const copies = await objectsUnder(NEW_PREFIX);
      for (const [key, object] of copiesBefore) expect(copies.get(key), key).toEqual(object);
      expect(copies.has(newKeyOf(stragglerKey)), "the late file's copy").toBe(true);
      await expectEveryRecordOpens();
    });

    it("the bootstrap update after the cleanup removes shared/, and apps still open and save files (CLOUD-SETUP-227)", async () => {
      await signIn();
      const output = await starkeep("update", "--bootstrap", "--yes");
      expect(output).toContain("The stack reached UPDATE_COMPLETE.");
      const stack = await readBootstrapStack({ stackPrefix: STACK_PREFIX, region: REGION });
      expect(stack?.version).toBe(String(BOOTSTRAP_VERSION.commonDataOnly));
      await expectEveryRecordOpens();
      await expectAppSavesPhoto();
    });

    it("an install over an app's moved tables keeps their rows and adds no index (MIGRATE-025)", async () => {
      await signIn();
      config = stackConfigFrom(
        readConfig(paths),
        STACK_PREFIX,
        (await readBootstrapStack({ stackPrefix: STACK_PREFIX, region: REGION }))!.outputs,
        probeApp.appDir,
      );
      writeConfig(paths, config);
      const before = await appTableIndexes(sql);
      const tables = Object.keys(await rowCounts(["app_data"])).sort();
      await runInstallCli("cli-install-app", [probeId], paths, session);
      expect(Object.keys(await rowCounts(["app_data"])).sort()).toEqual(tables);
      expect(await appTableIndexes(sql)).toEqual({ names: before.names, notReady: [] });
      await expectNoteInCloud();
    });

    it("a reinstall finds the rows that the uninstall kept (MIGRATE-025)", async () => {
      await signIn();
      await runInstallCli("cli-uninstall-app", [probeId], paths, session);
      await runInstallCli("cli-install-app", [probeId], paths, session);
      await expectNoteInCloud();
    });

    it("this checkout uninstalls the app that release 1 installed and deletes its data, and the member's files stay", async () => {
      await signIn();
      await runInstallCli("cli-uninstall-app", [probeId], paths, session);
      const probeTables = async () =>
        Object.keys(await rowCounts(["app_data"])).filter((t) => t.startsWith(`${probeId}__`));
      expect(await probeTables()).not.toEqual([]);
      const confirmed = [probeId, "--confirm", probeId];
      await runInstallCli("cli-delete-app-data", confirmed, paths, session);
      expect(await probeTables()).toEqual([]);
      // Release 1 made the role and `admin` a member of it.
      const role = probeRole.replaceAll('"', "");
      expect(await sql("SELECT 1 FROM pg_roles WHERE rolname = $1", [role])).toEqual([]);
      await sql("DELETE FROM common_data.object_availability WHERE user_id = $1", [
        AVAILABILITY_USER,
      ]);
      await expectEveryRecordOpens();
    });
  },
);
