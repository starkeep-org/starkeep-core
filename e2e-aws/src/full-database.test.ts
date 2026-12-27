/**
 * The move of the apps' tables (`0003_app_data`) on a database with no schema
 * left, on real AWS. The stack must hold `0002_common_data` alone, as a cloud
 * does that took the release before this move. The suite fills the database
 * with empty schemas until Aurora DSQL refuses one more, and runs the
 * operator's update. It ends that update's install while tables move, as a
 * computer that loses power does, and lets a second update finish. Then it
 * checks that every row arrived and that nothing but the suite's own schemas is
 * left to remove, and removes them.
 *
 * A run that stopped continues when it runs again: the rows from before the
 * update are kept beside the stack's run state until the last step.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AUTH_CONFIG_ROUTE } from "@starkeep/protocol-primitives";
import { eventually } from "@starkeep/e2e";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signInTestAdmin } from "./admin-user.js";
import { readBootstrapStack, stackConfigFrom } from "./bootstrap-stack.js";
import { CliFailure, killDetachedRun } from "./cli-process.js";
import {
  DRIVE_COVERAGE,
  INSUFFICIENT_PRIVILEGE,
  adminSql,
  appSchemas,
  appTableIndexes,
  appTableRights,
  asAdmin,
  asAppRole,
  cloudHold,
  ownSchemas,
  refusalOf,
  rightsByDefault,
  takenOver,
  type Sql,
} from "./cloud-database.js";
import { AWS_TESTS_ENABLED, FULL_DATABASE, REGION, STACK_PREFIX } from "./env.js";
import {
  addMadeUpApps,
  fillSchemas,
  finishedUpgrades,
  moveProgress,
  removeFillers,
  removeMadeUpApps,
  rowsOf,
} from "./full-database.js";
import { stopLiveCliProcesses, updatePlatform, type AdminSession } from "./installers.js";
import { refusalMessage, refuseUnlessDisposable, whyNotDisposable } from "./disposable-stack.js";
import { stepFailedRun } from "./failure-record.js";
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
const UPGRADE = "0003_app_data";

/** What the database held before the update, for a run that continues. */
interface Before {
  fillers: string[];
  rows: Record<string, string[]>;
  /** The app tables that a run saw in `platform` during the update. */
  waited: string[];
  /** The steps that passed, which a run that continues skips. */
  done: string[];
  /** The database, so a file that a removed stack left counts for no other. */
  endpoint: string;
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
    let before: Before | undefined;
    let cleaned = false;
    const save = () => writeFileSync(savedPath, JSON.stringify(before), { mode: 0o600 });

    function recorded(): Before {
      if (!before) throw new Error("The step that fills the database has not passed.");
      return before;
    }

    /** Remember tables that a look at the database found in `platform`. */
    function sawInPlatform(names: readonly string[]): void {
      const { waited } = recorded();
      const seen = new Set([...waited, ...names]);
      if (seen.size === waited.length) return;
      recorded().waited = [...seen];
      save();
    }

    /** The public answer of the cloud, which a held cloud refuses like every other request. */
    const publicStatus = async () =>
      (await fetch(`${config.apiGatewayUrl}${AUTH_CONFIG_ROUTE}`)).status;

    /**
     * Run `look` again and again over one connection while `work` runs. A look
     * that meets a change of the catalog (40001) counts as none.
     */
    async function lookingOn<T>(
      work: Promise<T>,
      everyMs: number,
      look: (sql: Sql) => Promise<void>,
    ): Promise<T> {
      let working = true;
      const looks = (async () => {
        while (working) {
          await asAdmin(config.auroraEndpoint!, REGION, async (connection) => {
            while (working) {
              await look(connection);
              await new Promise((r) => setTimeout(r, everyMs));
            }
          }).catch(() => new Promise((r) => setTimeout(r, 200)));
        }
      })();
      try {
        return await work;
      } finally {
        working = false;
        await looks;
      }
    }

    /** Run the update, and end its install once the database shows tables on their way. */
    async function stopWhileTablesMove(): Promise<void> {
      // The install runs detached and outlives its command, so the suite ends the install.
      const install = join(paths.dataDir, "installs", "cloud-data-server");
      const heldBefore = await cloudHold(sql);
      let seen = "";
      let killed = false;
      let killError: unknown;
      const failure = await lookingOn(
        updatePlatform(paths, config, { onOutput: (text) => (seen += text) }).then(
          () => null,
          (err: unknown) => err,
        ),
        50,
        async (connection) => {
          // The tables move in the install, minutes after the update starts.
          if (killed || killError || !seen.includes("Installing the cloud data server")) return;
          const progress = await moveProgress(connection);
          if (!progress.started || !progress.unfinished) return;
          try {
            killed = await killDetachedRun(install);
          } catch (err) {
            // `lookingOn` drops a look's error, so the suite throws this one after the update.
            killError = err;
          }
          sawInPlatform(progress.inPlatform);
        },
      );
      if (killError) throw killError;
      expect(killed, "the update ended before the suite could stop it").toBe(true);
      if (!(failure instanceof CliFailure)) throw failure ?? new Error("The update passed.");
      expect(failure.exitCode, failure.output).toBe(1);
      // A run that stopped earlier still leaves the cloud held, and the question answered.
      if (!heldBefore)
        expect(failure.output).toContain(
          `Upgrade ${UPGRADE} changes stored data. The cloud answers no requests while it runs.`,
        );
      expect(failure.output).toContain(
        "The cloud stays upgrading. Run `starkeep update --platform` again.",
      );
    }

    beforeAll(async () => {
      const live = liveDeployments();
      refuseUnlessDisposable(STACK_PREFIX, live);
      const takeover = acquireRunLock(paths, REPO_ROOT);
      holdsPrefix = true;
      if (takeover) console.log(takeover);
      const stack = await readBootstrapStack({ stackPrefix: STACK_PREFIX, region: REGION });
      const saved = readConfig(paths);
      if (!stack || !saved?.auroraEndpoint) throw new Error(`${STACK_PREFIX} holds no cloud.`);
      const reason = whyNotDisposable(STACK_PREFIX, live, describeCluster(saved.auroraEndpoint));
      if (reason) throw new Error(refusalMessage(reason));
      config = stackConfigFrom(saved, STACK_PREFIX, stack.outputs, probeApp.appDir);
      writeConfig(paths, config);
      sql = adminSql(config.auroraEndpoint!, REGION);
      ({ session } = await signInTestAdmin(paths, config));
      if (existsSync(savedPath)) {
        const earlier = JSON.parse(readFileSync(savedPath, "utf-8")) as Before;
        if (earlier.endpoint === config.auroraEndpoint) before = earlier;
      }
    });

    beforeEach((ctx) => {
      if (before?.done.includes(ctx.task.name)) ctx.skip();
    });

    afterEach((ctx) => {
      if (!before || cleaned || stepFailedRun(ctx.task)) return;
      if (before.done.includes(ctx.task.name)) return;
      before.done.push(ctx.task.name);
      save();
    });

    afterAll(async () => {
      if (!holdsPrefix) return;
      await stopLiveCliProcesses();
      releaseRunLock(paths);
    });

    it("takes empty schemas until Aurora DSQL refuses one more", async () => {
      expect(
        await finishedUpgrades(sql),
        "The stack must hold 0002_common_data and not 0003_app_data " +
          '(e2e-aws/README.md, section "The upgrade of a full database").',
      ).toEqual(["0001_baseline", "0002_common_data"]);
      await addMadeUpApps(sql, STACK_PREFIX);
      const fillers = await fillSchemas(sql);
      const schemas = await ownSchemas(sql);
      console.log(`[e2e-aws] the database holds ${schemas.join(", ")}`);
      expect(schemas).toHaveLength(10);
      const rows = await rowsOf(sql, await appSchemas(sql));
      before = { fillers, rows, waited: [], done: [], endpoint: config.auroraEndpoint! };
      save();
    });

    it(
      "keeps the cloud upgrading when the update dies while tables move (CLOUD-SETUP-216)",
      async () => {
        ({ session } = await signInTestAdmin(paths, config));
        const started = await sql("SELECT 1 FROM platform.schema_migrations WHERE id = $1", [
          UPGRADE,
        ]);
        // An earlier run of the suite may have stopped the update, and failed a check below.
        if (started.length === 0) await stopWhileTablesMove();
        await eventually(async () => expect(await publicStatus()).toBe(503), {
          timeoutMs: MINUTE,
          intervalMs: 2_000,
        });
        expect((await cloudHold(sql))?.upgrade).toBe(UPGRADE);
        expect(await finishedUpgrades(sql)).not.toContain(UPGRADE);
        const progress = await moveProgress(sql);
        sawInPlatform(progress.inPlatform);
        expect(progress).toMatchObject({ started: true, unfinished: true });
        console.log(`[e2e-aws] stopped with ${(await appSchemas(sql)).length} app schemas left`);
      },
      75 * MINUTE,
    );

    it(
      "finishes the upgrade with the next update, which takes the hold over (CLOUD-SETUP-216, CLOUD-SETUP-239)",
      async () => {
        ({ session } = await signInTestAdmin(paths, config));
        const held = await cloudHold(sql);
        expect(held, "the hold of the stopped update").not.toBeNull();
        const moved = (await finishedUpgrades(sql)).includes(UPGRADE);
        const holds = new Set<string>();
        const output = await lookingOn(updatePlatform(paths, config), 250, async (connection) => {
          const hold = await cloudHold(connection);
          if (hold) holds.add(hold.since);
          sawInPlatform((await moveProgress(connection)).inPlatform);
        });
        expect(output).toContain(
          `The cloud is still upgrading from an earlier update. Finishing upgrade ${UPGRADE}.`,
        );
        // The first update's question and backup cover this one.
        expect(output).not.toContain("changes stored data.");
        expect(output).not.toContain("Backing up the cloud database.");
        if (!moved)
          expect(output).toContain(`Cloud database: upgraded 0002_common_data → ${UPGRADE}.`);
        expect(output).toContain("The cloud is back in service.");
        expect([...holds]).toContain(takenOver(held!.since));
        expect(await cloudHold(sql)).toBeNull();
        await eventually(async () => expect(await publicStatus()).toBe(200), {
          timeoutMs: MINUTE,
          intervalMs: 2_000,
        });
      },
      75 * MINUTE,
    );

    it("holds every app's rows in app_data, with nothing left behind but the suite's schemas (MIGRATE-026)", async () => {
      expect(await finishedUpgrades(sql)).toContain("0003_app_data");
      expect(await ownSchemas(sql)).toEqual(
        [
          "app_data",
          "common_data",
          "delegation",
          "platform",
          "public_sharing",
          ...recorded().fillers,
        ].sort(),
      );
      expect(await moveProgress(sql)).toEqual({ inPlatform: [], started: true, unfinished: false });
      expect(await rowsOf(sql, ["app_data"])).toEqual(recorded().rows);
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
        for (const table of Object.keys(recorded().rows)) {
          if (table.startsWith("starkeep_drive__")) continue;
          const statement = `SELECT 1 FROM app_data."${table}"`;
          expect(await refusalOf(as, statement), statement).toBe(INSUFFICIENT_PRIVILEGE);
        }
      });
    });

    it("is back to Starkeep's five schemas once the suite removed its own", async () => {
      await removeMadeUpApps(sql, STACK_PREFIX);
      await removeFillers(sql, recorded().fillers);
      expect(await ownSchemas(sql)).toEqual([
        "app_data",
        "common_data",
        "delegation",
        "platform",
        "public_sharing",
      ]);
      cleaned = true;
      rmSync(savedPath);
    });

    // Last, because a look can miss the few seconds that the tables wait there.
    // Without a sighting, the refused schema and the new one still prove the way.
    it("moved one app's tables through the platform schema to free a place", () => {
      console.log(`[e2e-aws] seen in platform: ${recorded().waited.join(", ")}`);
      expect(recorded().waited).not.toEqual([]);
    });
  },
);
