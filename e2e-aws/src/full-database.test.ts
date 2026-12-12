/**
 * The move of the apps' tables (`0003_app_data`) on a database with no schema
 * left, on real AWS. The stack must hold `0002_common_data` alone, as a cloud
 * does that took the release before this move. The suite fills the database
 * with empty schemas until Aurora DSQL refuses one more, runs the operator's
 * update, and checks that every row arrived and that nothing but the suite's
 * own schemas is left to remove. Then it removes them.
 *
 * A run that stopped continues when it runs again: the rows from before the
 * update are kept beside the stack's run state until the last step.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CLOUD_MAINTENANCE_TABLE } from "../../packages/admin-installer/src/dsql-migrations/catalog.js";
import { signInTestAdmin } from "./admin-user.js";
import { readBootstrapStack, stackConfigFrom } from "./bootstrap-stack.js";
import { runCliProcess } from "./cli-process.js";
import {
  DRIVE_COVERAGE,
  INSUFFICIENT_PRIVILEGE,
  adminSql,
  appSchemas,
  appTableIndexes,
  appTableRights,
  asAppRole,
  ownSchemas,
  refusalOf,
  rightsByDefault,
  type Sql,
} from "./cloud-database.js";
import { AWS_TESTS_ENABLED, FULL_DATABASE, REGION, STACK_PREFIX } from "./env.js";
import {
  addMadeUpApps,
  fillSchemas,
  removeFillers,
  removeMadeUpApps,
  rowsOf,
  tablesInPlatform,
  whyNotDisposable,
} from "./full-database.js";
import { pulumiLockNote, stopLiveCliProcesses, type AdminSession } from "./installers.js";
import { probeApp } from "./probe-app.js";
import { liveDeployments } from "./region.js";
import {
  acquireRunLock,
  readConfig,
  releaseRunLock,
  runPaths,
  writeConfig,
  type TestStackConfig,
} from "./run-state.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const MINUTE = 60_000;

/** What the database held before the update, for a run that continues. */
interface Before {
  fillers: string[];
  rows: Record<string, string[]>;
  /** The app tables that a run saw in `platform` during the update. */
  waited: string[];
}

/** The database's protection and tags, read as the teardown scripts read them. */
function describeCluster(endpoint: string) {
  const aws = (...args: string[]) =>
    JSON.parse(
      execFileSync("aws", [...args, "--region", REGION, "--output", "json"], { encoding: "utf-8" }),
    );
  const cluster = aws("dsql", "get-cluster", "--identifier", endpoint.split(".")[0]!) as {
    arn: string;
    deletionProtectionEnabled?: boolean;
  };
  const { tags } = aws("dsql", "list-tags-for-resource", "--resource-arn", cluster.arn) as {
    tags?: Record<string, string>;
  };
  return { deletionProtectionEnabled: cluster.deletionProtectionEnabled, tags };
}

(AWS_TESTS_ENABLED && FULL_DATABASE ? describe : describe.skip)(
  "the move of the apps' tables on a database with no schema left, on a real AWS account",
  () => {
    const paths = runPaths(STACK_PREFIX);
    const savedPath = join(paths.dataDir, "full-database.json");
    let holdsPrefix = false;
    let config: TestStackConfig;
    let session: AdminSession;
    let sql: Sql;
    let before: Before;
    const save = () => writeFileSync(savedPath, JSON.stringify(before), { mode: 0o600 });

    /** The upgrades that finished, without the cleanup rows. */
    async function finished(): Promise<string[]> {
      const rows = await sql<{ id: string }>(
        `SELECT id FROM platform.schema_migrations
         WHERE finished_at IS NOT NULL AND strpos(id, '/') = 0 ORDER BY id`,
      );
      return rows.map((r) => r.id);
    }

    function refuse(reason: string | null): void {
      if (reason) throw new Error(`This suite changes a disposable test stack alone. ${reason}`);
    }

    beforeAll(async () => {
      const live = liveDeployments();
      refuse(whyNotDisposable(STACK_PREFIX, live));
      const takeover = acquireRunLock(paths, REPO_ROOT);
      holdsPrefix = true;
      if (takeover) console.log(takeover);
      const stack = await readBootstrapStack({ stackPrefix: STACK_PREFIX, region: REGION });
      const saved = readConfig(paths);
      if (!stack || !saved?.auroraEndpoint) throw new Error(`${STACK_PREFIX} holds no cloud.`);
      refuse(whyNotDisposable(STACK_PREFIX, live, describeCluster(saved.auroraEndpoint)));
      config = stackConfigFrom(saved, STACK_PREFIX, stack.outputs, probeApp.appDir);
      writeConfig(paths, config);
      sql = adminSql(config.auroraEndpoint!, REGION);
      ({ session } = await signInTestAdmin(paths, config));
    });

    afterAll(async () => {
      if (!holdsPrefix) return;
      await stopLiveCliProcesses();
      releaseRunLock(paths);
    });

    it("takes empty schemas until Aurora DSQL refuses one more", async () => {
      if (existsSync(savedPath)) {
        before = JSON.parse(readFileSync(savedPath, "utf-8")) as Before;
        return;
      }
      expect(
        await finished(),
        "The stack must hold 0002_common_data and not 0003_app_data " +
          '(e2e-aws/README.md, section "The upgrade of a full database").',
      ).toEqual(["0001_baseline", "0002_common_data"]);
      await addMadeUpApps(sql, STACK_PREFIX);
      const fillers = await fillSchemas(sql);
      const schemas = await ownSchemas(sql);
      console.log(`[e2e-aws] the database holds ${schemas.join(", ")}`);
      expect(schemas).toHaveLength(10);
      before = { fillers, rows: await rowsOf(sql, await appSchemas(sql)), waited: [] };
      save();
    });

    it(
      "upgrades through the operator's update",
      async () => {
        // An update that stopped after the move left the cloud held; run it again.
        const moved = (await finished()).includes("0003_app_data");
        const held = await sql(`SELECT 1 FROM ${CLOUD_MAINTENANCE_TABLE}`);
        if (moved && held.length === 0) return;
        const started = await sql("SELECT 1 FROM platform.schema_migrations WHERE id = $1", [
          "0003_app_data",
        ]);
        // Tables wait in `platform` for some seconds, so a second connection looks for them.
        let watching = true;
        let watcher: Promise<void> | undefined;
        const watch = async () => {
          while (watching) {
            const names = await tablesInPlatform(sql).catch(() => []);
            const seen = new Set([...before.waited, ...names]);
            if (seen.size > before.waited.length) {
              before.waited = [...seen];
              save();
            }
            await new Promise((r) => setTimeout(r, 200));
          }
        };
        let output: string;
        let text = "";
        try {
          output = await runCliProcess("pnpm", ["tsx", "src/update-platform.ts"], {
            label: "starkeep update --platform --bootstrap",
            timeoutMs: 70 * MINUTE,
            stoppedNote: pulumiLockNote(config.pulumiStateBucket),
            cwd: join(REPO_ROOT, "e2e-aws"),
            env: { ...process.env, STARKEEP_DIR: paths.dataDir },
            onOutput: (chunk) => {
              text += chunk;
              if (!watcher && /The cloud is (still )?upgrading/.test(text)) watcher = watch();
            },
          });
        } finally {
          watching = false;
          await watcher;
        }
        // A continued run says "Finishing upgrade" in place of the announcement.
        if (started.length === 0)
          expect(output).toMatch(
            /Upgrade 0003_app_data changes stored data\. The cloud answers no requests while it runs\.|Finishing upgrade 0003_app_data\./,
          );
        if (!moved)
          expect(output).toContain("Cloud database: upgraded 0002_common_data → 0003_app_data.");
        expect(output).toContain("The cloud is back in service.");
      },
      75 * MINUTE,
    );

    it("holds every app's rows in app_data, with nothing left behind but the suite's schemas (MIGRATE-026)", async () => {
      expect(await finished()).toContain("0003_app_data");
      expect(await ownSchemas(sql)).toEqual(
        [
          "app_data",
          "common_data",
          "delegation",
          "platform",
          "public_sharing",
          ...before.fillers,
        ].sort(),
      );
      expect(await tablesInPlatform(sql)).toEqual([]);
      expect(await rowsOf(sql, ["app_data"])).toEqual(before.rows);
      expect((await appTableIndexes(sql)).notReady).toEqual([]);
      expect(await appTableRights(sql, STACK_PREFIX)).toEqual({
        missing: [],
        foreign: [`${DRIVE_COVERAGE} PUBLIC SELECT`],
      });
      expect(await rightsByDefault(sql)).toEqual({ owner: "admin", schemas: ["common_data"] });
    });

    it("gives Drive's role its own table and no other app's (APP-DATA-162)", async () => {
      // The update may outlast the sign-in from the start.
      ({ session } = await signInTestAdmin(paths, config));
      await asAppRole({ config, region: REGION, session }, "starkeep-drive", async (as) => {
        await as(`SELECT 1 FROM app_data."${DRIVE_COVERAGE}"`);
        for (const table of Object.keys(before.rows)) {
          if (table.startsWith("starkeep_drive__")) continue;
          const statement = `SELECT 1 FROM app_data."${table}"`;
          expect(await refusalOf(as, statement), statement).toBe(INSUFFICIENT_PRIVILEGE);
        }
      });
    });

    it("is back to Starkeep's five schemas once the suite removed its own", async () => {
      await removeMadeUpApps(sql, STACK_PREFIX);
      await removeFillers(sql, before.fillers);
      expect(await ownSchemas(sql)).toEqual([
        "app_data",
        "common_data",
        "delegation",
        "platform",
        "public_sharing",
      ]);
      rmSync(savedPath);
    });

    // Last, because a look can miss the few seconds that the tables wait there.
    // Without a sighting, the refused schema and the new one still prove the way.
    it("moved one app's tables through the platform schema to free a place", () => {
      console.log(`[e2e-aws] seen in platform: ${before.waited.join(", ")}`);
      expect(before.waited).not.toEqual([]);
    });
  },
);
