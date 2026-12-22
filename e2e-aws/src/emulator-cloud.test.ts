/**
 * A test cloud prepared for Android emulators, on a real AWS account.
 *
 * The suite runs only with `STARKEEP_AWS_EMULATOR_CLOUD=1`, on a test stack
 * that a journey left up. It prepares the stack the way a contributor does,
 * with `app-cloud-run.ts install --emulators` and Probe, whose manifest
 * declares an Android build. A key from an emulator's chain then registers and
 * syncs, while the checks that do not concern the phone's hardware still
 * refuse (APP-DEV-460, APP-DEV-461). Last, the operator's ordinary update of
 * the platform ends the acceptance: the registered key no longer syncs, and a
 * new one no longer registers (ACCESS-461).
 *
 * The suite makes the emulator's chains with the cloud data server's test
 * authority, which builds them as the emulator's Keystore shows them. The
 * signed-in device flow of Photos runs a real emulator against the same
 * preparation.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRunUser, deleteRunUser, installAppOnStack } from "./app-cloud-run.js";
import { refuseUnlessDisposable } from "./disposable-stack.js";
import { emulatorCloud } from "./emulator-cloud/index.js";
import { NOT_A_GOOGLE_ROOT } from "./emulator-cloud/journey-step.js";
import {
  emulatorAuthority,
  mobileIdToken,
  registerKey,
  signedExchange,
  type AndroidBuild,
} from "./emulator-cloud/phone.js";
import { AWS_TESTS_ENABLED, EMULATOR_CLOUD, REGION, STACK_PREFIX } from "./env.js";
import { updatePlatform } from "./installers.js";
import { probeApp } from "./probe-app.js";
import {
  acquireRunLock,
  readConfig,
  releaseRunLock,
  runPaths,
  type TestStackConfig,
} from "./run-state.js";
import type { KeyPair } from "../../packages/admin-installer/builtin-apps/cloud-data-server/__tests__/attestation-chain.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const MINUTE = 60_000;

(AWS_TESTS_ENABLED && EMULATOR_CLOUD ? describe : describe.skip)(
  "a test cloud prepared for Android emulators, on a real AWS account",
  () => {
    const paths = runPaths(STACK_PREFIX);
    const appId = probeApp.appId;
    const build = (
      JSON.parse(readFileSync(join(probeApp.appDir, "starkeep.manifest.json"), "utf-8")) as {
        mobile: { android: AndroidBuild };
      }
    ).mobile.android;
    let holdsPrefix = false;
    let config: TestStackConfig;
    let base: string;
    let user: { email: string; password: string } | undefined;
    let registered: { keyId: string; key: KeyPair } | undefined;

    beforeAll(async () => {
      refuseUnlessDisposable(STACK_PREFIX);
      // The contributor's own command: it refuses a live cloud before any change.
      await installAppOnStack({ appDir: probeApp.appDir, emulators: true });
      const note = acquireRunLock(paths, REPO_ROOT);
      if (note) console.log(note);
      holdsPrefix = true;
      const saved = readConfig(paths);
      if (!saved) throw new Error(`The preparation left no settings in ${paths.dataDir}.`);
      config = saved;
      base = (await emulatorCloud(paths, STACK_PREFIX, REGION)).publicBaseUrl;
      user = await createRunUser(config.userPoolId, appId);
    }, 40 * MINUTE);

    afterAll(async () => {
      if (user && config) await deleteRunUser(config.userPoolId, user.email);
      if (holdsPrefix) releaseRunLock(paths);
    });

    it("registers an emulator's key for Probe, and syncs with it (APP-DEV-460)", async () => {
      const idToken = await mobileIdToken(config, user!);
      const res = await registerKey({ base, appId, idToken, build, from: emulatorAuthority() });
      expect(res.status, res.text).toBe(200);
      registered = { keyId: res.keyId!, key: res.key };
      const sync = await signedExchange({ base, appId, idToken, ...registered });
      expect(sync.status, sync.text).toBe(200);
    });

    const faults: Array<[string, (idToken: string) => Parameters<typeof registerKey>[0]]> = [
      [
        "a challenge made for another sign-in",
        (idToken) => ({
          base,
          appId,
          idToken,
          build,
          from: emulatorAuthority(),
          claims: { challenge: Buffer.alloc(32, 9) },
        }),
      ],
      [
        "a package name that no registered phone app declares",
        (idToken) => ({
          base,
          appId,
          idToken,
          build: { ...build, package: "dev.starkeep.other" },
          from: emulatorAuthority(),
        }),
      ],
      [
        "a certificate chain from a root that the test cloud does not know",
        (idToken) => ({
          base,
          appId,
          idToken,
          build,
          from: emulatorAuthority({ rootName: { cn: "Unknown Root", o: "Nobody" } }),
        }),
      ],
    ];
    it("refuses an emulator's key with a wrong challenge, package or root, and nothing syncs with it (APP-DEV-461)", async () => {
      for (const [fault, request] of faults) {
        const idToken = await mobileIdToken(config, user!);
        const res = await registerKey(request(idToken));
        expect(res.status, `${fault}: ${res.text}`).toBe(403);
        const sync = await signedExchange({
          base,
          appId,
          idToken,
          keyId: keyIdOf(res.key),
          key: res.key,
        });
        expect(sync.status, `${fault}: ${sync.text}`).toBe(401);
      }
    });

    it(
      "ends the acceptance at the next ordinary update of the platform (ACCESS-461)",
      async () => {
        if (!registered) throw new Error("The registration step has not passed.");
        await updatePlatform(paths, config);
        await expect(emulatorCloud(paths, STACK_PREFIX, REGION)).rejects.toThrow(
          /not prepared for emulators/,
        );
        // A new sign-in: the update outlasts the first one's token.
        const idToken = await mobileIdToken(config, user!);
        const sync = await signedExchange({ base, appId, idToken, ...registered });
        expect(sync.status, sync.text).toBe(401);
        const fresh = await registerKey({ base, appId, idToken, build, from: emulatorAuthority() });
        expect(fresh.status, fresh.text).toBe(403);
        expect(fresh.text).toContain(NOT_A_GOOGLE_ROOT);
      },
      75 * MINUTE,
    );
  },
);

/** The id the cloud gives a key: SHA-256 of its public key, hex. */
function keyIdOf(key: KeyPair): string {
  return createHash("sha256")
    .update(key.publicKey.export({ type: "spki", format: "der" }))
    .digest("hex");
}
