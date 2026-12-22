/**
 * The journey's check that a cloud deployed the ordinary way refuses an
 * Android emulator (ACCESS-460). The chain attests the token's challenge and
 * the app's own Android build, so only the proof of genuine hardware keeps it
 * out. That proof fails first at the root, which no ordinary cloud trusts.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createRunUser, deleteRunUser } from "../app-cloud-run.js";
import type { JourneyApp } from "../journey-app.js";
import type { TestStackConfig } from "../run-state.js";
import { emulatorAuthority, mobileIdToken, registerKey, type AndroidBuild } from "./phone.js";

/** The refusal of a chain that ends at no root the ordinary build trusts. */
export const NOT_A_GOOGLE_ROOT = "The attestation chain does not end at a Google root";

/**
 * The app's Android build, or a made-up one for an app that declares none.
 * The ordinary build checks the root before it looks for the app, so the
 * refusal is the same either way.
 */
function androidBuild(app: JourneyApp): AndroidBuild {
  const manifest = JSON.parse(
    readFileSync(join(app.appDir, "starkeep.manifest.json"), "utf-8"),
  ) as {
    mobile?: { android?: AndroidBuild };
  };
  return (
    manifest.mobile?.android ?? {
      package: `dev.starkeep.tier3.${app.appId.replace(/[^a-zA-Z0-9_]/g, "_")}`,
      signingCertSha256: ["ab".repeat(32)],
    }
  );
}

export function defineOrdinaryCloudRefusesEmulator(ctx: {
  config: () => TestStackConfig;
  app: JourneyApp;
}): void {
  it("the cloud refuses an Android emulator's key, however right the rest of its chain (ACCESS-460)", async () => {
    const config = ctx.config();
    const user = await createRunUser(config.userPoolId, ctx.app.appId);
    try {
      const idToken = await mobileIdToken(config, user);
      for (const base of [config.publicBaseUrl!, config.apiGatewayUrl!]) {
        const res = await registerKey({
          base,
          appId: ctx.app.appId,
          idToken,
          build: androidBuild(ctx.app),
          from: emulatorAuthority(),
        });
        expect(res.status, `${base}: ${res.text}`).toBe(403);
        expect(res.text).toContain(NOT_A_GOOGLE_ROOT);
      }
    } finally {
      await deleteRunUser(config.userPoolId, user.email);
    }
  });
}
