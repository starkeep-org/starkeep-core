/**
 * Deploy the emulator's build of the cloud data server to a disposable test
 * cloud: the operation `install-cloud-data-server`, run as a child process by
 * `app-cloud-run.ts install --emulators`, with two overrides that only a
 * caller in the operation's own process can pass.
 *
 * - `installCloudDataServer` builds the emulator's build (`bundle.ts`) in a new
 *   temporary folder, deploys it in place of the checkout's `dist.zip`, which
 *   stays the ordinary build, and deletes the folder afterwards.
 * - `platformRecord` records the deploy without a fingerprint, before the
 *   deploy and after it. `starkeep update --platform` skips a deploy whose
 *   recorded fingerprint equals the checkout's, so a recorded fingerprint would
 *   let the emulator's build survive the next ordinary update. Without one,
 *   the next update deploys the ordinary build, which ends the acceptance.
 *
 * The parent refused every stack but a disposable test stack, by its database
 * too, before it started this process. {@link refuseOutsidePreparation} keeps
 * the script off a live cloud when somebody starts it on its own.
 *
 * Usage, with the test admin's credentials in the environment and the
 * prefix's run-state folder as STARKEEP_DIR:
 *
 *   pnpm tsx src/emulator-cloud/install.ts
 */
import "@starkeep/app-client/load-env";
import { starkeepDir } from "@starkeep/app-client";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { roleChain } from "@starkeep/admin-installer";
import {
  installCloudDataServer,
  type CloudDataServerInstallConfig,
} from "../../../packages/admin-installer/src/builtin-installs";
import {
  writePlatformDeployRecord,
  type PlatformDeployRecord,
} from "../../../packages/admin-installer/src/deployed-source";
import { runForTerminal } from "../../../packages/admin-installer/src/operations/human";
import { refusalMessage, refuseUnlessDisposable } from "../disposable-stack.js";
import { liveDeployments } from "../region.js";
import { readConfig, runLockHeld } from "../run-state.js";
import { buildEmulatorBundle } from "./bundle.js";
import { writeEmulatorCloudRecord } from "./index.js";

/** The folder whose configuration names the stack: the prefix's run state. */
const dataDir = starkeepDir();

/**
 * Throw unless a run of the test tools holds `dataDir` and its configuration
 * names a test stack. Every run takes the same lock, so the lock does not show
 * that the parent checked the database, and the admin's credentials in this
 * process may not list databases. `installCloudDataServer` therefore refuses
 * `bundlePath` on a stack whose own state holds a protected database.
 */
function refuseOutsidePreparation(): void {
  const stackPrefix = readConfig({ configPath: join(dataDir, "config.json") })?.stackPrefix;
  // The default folder alone: STARKEEP_DIR is the test stack's own here.
  if (stackPrefix !== undefined) refuseUnlessDisposable(stackPrefix, liveDeployments(""));
  if (!runLockHeld({ dataDir })) {
    throw new Error(
      refusalMessage(
        `No running preparation holds ${dataDir}. Run app-cloud-run.ts install --emulators.`,
      ),
    );
  }
}

/** The stack the install reaches, known once the operation calls the install. */
let target: Pick<CloudDataServerInstallConfig, "stackPrefix" | "region" | "managerRoleArn"> | null =
  null;

async function writeRecord(record: PlatformDeployRecord): Promise<void> {
  if (!target) throw new Error("The deploy record has no stack to go to yet.");
  await writePlatformDeployRecord({
    stackPrefix: target.stackPrefix,
    region: target.region,
    awsCreds: await roleChain([target.managerRoleArn], {
      region: target.region,
      sessionPrefix: "starkeep-deploy-record",
    }),
    // No fingerprint: the next ordinary update compares as "changes" and deploys.
    record: { ...record, fingerprint: null },
  });
}

refuseOutsidePreparation();

await runForTerminal(
  "install-cloud-data-server",
  // The parent passes --allow-backward to every guarded install of a test
  // stack (`guardArgs` in installers.ts), for the same reason.
  { ephemeral: true, allowBackward: true },
  {
    environmentOnly: true,
    overrides: {
      platformRecord: {
        // The emulator's build is never "current", so the preparation deploys
        // whatever the cloud recorded.
        read: async () => null,
        write: writeRecord,
      },
      installCloudDataServer: async (config) => {
        target = config;
        // Before the deploy, so a preparation that stops midway still leaves
        // the next ordinary update a deploy to do.
        await writeRecord({
          commit: null,
          dirty: false,
          branch: null,
          fingerprint: null,
          deployedAt: new Date().toISOString(),
        });
        const dir = mkdtempSync(join(tmpdir(), "starkeep-emulator-build-"));
        try {
          const bundle = await buildEmulatorBundle(dir);
          console.log(`Deploying the cloud data server's build for emulators (${bundle.sha256}).`);
          const outputs = await installCloudDataServer({ ...config, bundlePath: bundle.zipPath });
          writeEmulatorCloudRecord(
            { dataDir },
            {
              stackPrefix: config.stackPrefix,
              bundleSha256: bundle.sha256,
              publicBaseUrl: outputs.publicBaseUrl,
              preparedAt: new Date().toISOString(),
            },
          );
          return outputs;
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    },
  },
);
