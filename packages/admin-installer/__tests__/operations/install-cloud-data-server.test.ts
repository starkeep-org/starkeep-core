/**
 * `installCloudDataServerOp`: the config it needs, the build it runs first,
 * and the outputs it writes back to `config.json`.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MigrationError, NEEDS_UPDATE_COMMAND_MESSAGE } from "@starkeep/storage-adapter";
import type { CloudDataServerInstallConfig } from "../../src/builtin-installs.js";
import { installCloudDataServerOp } from "../../src/operations/install-cloud-data-server.js";
import type { CloudDataServerInstallOutputs } from "../../src/builtin-installs.js";
import { platformFingerprint, type PlatformDeployRecord } from "../../src/deployed-source.js";
import { FakeCloudFront } from "../helpers/fake-cloudfront.js";
import { buildAddressMap } from "../../src/edge-address-map.js";
import {
  INSTALLED_CONFIG,
  fakeBackupClient,
  fakeBackupWorld,
  fullAddressRows,
  platformRepo,
  readConfigIn,
  starkeepDirWith,
  testContext,
  withCode,
} from "./helpers.js";

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const BOOTSTRAPPED = {
  stackPrefix: "sktest",
  userPoolId: "us-east-1_abc",
  userPoolClientId: "admin-client",
  identityPoolId: "us-east-1:pool",
  deviceUserPoolClientId: "device-client",
  cognitoDomain: "sktest.auth.us-east-1.amazoncognito.com",
  deploymentName: "Home",
};

const OUTPUTS = {
  appRoleArn: "arn:role",
  auroraHostname: "new.dsql.us-east-1.on.aws",
  bucketName: "files",
  apiGatewayUrl: "https://new-gw.example",
  publicBaseUrl: "https://dnew.cloudfront.net",
  cloudfrontDomain: "dnew.cloudfront.net",
  apiGatewayId: "newgw",
  apiGatewayExecutionArn: "arn:aws:execute-api:us-east-1:999999999999:newgw",
  authorizerId: "a1",
  sessionAuthorizerId: "a2",
  originAuthorizerId: "a3",
  delegatedAuthorizerId: "a4",
  cloudAppsUserPoolClientId: "cloud-apps",
  mobileAppsUserPoolClientId: "mobile-apps",
} as unknown as CloudDataServerInstallOutputs;

function stubs(calls: string[], build = 0) {
  return {
    runCommand: async (spec: { args: readonly string[] }) => {
      calls.push(`run ${spec.args.join(" ")}`);
      return build;
    },
    ensurePulumiPassphrase: async () => {
      calls.push("passphrase");
      return "already-exists" as const;
    },
    installCloudDataServer: async (config: { ephemeral?: boolean; accountId: string }) => {
      calls.push(`install ephemeral=${config.ephemeral} account=${config.accountId}`);
      return OUTPUTS;
    },
  };
}

describe("installCloudDataServerOp", () => {
  it("builds, installs, and writes the outputs to config.json", async () => {
    const dir = starkeepDirWith(BOOTSTRAPPED);
    const calls: string[] = [];
    const t = testContext(dir, stubs(calls) as never);
    const result = await installCloudDataServerOp(t.ctx, { ephemeral: true }, t.emit);
    expect(calls).toEqual([
      "run --filter @starkeep/builtin-cloud-data-server build",
      "passphrase",
      // No accountId in the config, so the caller's account from STS.
      "install ephemeral=true account=999999999999",
    ]);
    expect(t.lanes).toEqual(["us-east-1"]);
    expect(result.apiGatewayUrl).toBe("https://new-gw.example");
    const written = readConfigIn(dir);
    expect(written).toMatchObject({
      accountId: "999999999999",
      apiGatewayUrl: "https://new-gw.example",
      auroraEndpoint: "new.dsql.us-east-1.on.aws",
      s3Bucket: "files",
      delegatedAuthorizerId: "a4",
      cloudAppsUserPoolClientId: "cloud-apps",
    });
    expect(t.progress()).toContain("Install complete.");
  });

  it("installs hardened infrastructure unless the input asks for ephemeral", async () => {
    const calls: string[] = [];
    const t = testContext(
      starkeepDirWith({ ...BOOTSTRAPPED, accountId: "123456789012" }),
      stubs(calls) as never,
    );
    await installCloudDataServerOp(t.ctx, {}, t.emit);
    expect(calls).toContain("install ephemeral=false account=123456789012");
  });

  it("passes no other build of the cloud data server, whatever a test run's variables hold (ACCESS-460)", async () => {
    const seen: Array<{ bundlePath?: string }> = [];
    const variables = {
      STARKEEP_AWS_TESTS: "1",
      STARKEEP_AWS_STACK_PREFIX: "sktestlive",
      STARKEEP_AWS_TEARDOWN: "none",
      STARKEEP_E2E_STATE_DIR: "/tmp/starkeep-e2e",
      STARKEEP_BUNDLE_OUT: "/tmp/other.zip",
    };
    const saved = Object.fromEntries(Object.keys(variables).map((k) => [k, process.env[k]]));
    Object.assign(process.env, variables);
    try {
      for (const input of [{}, { ephemeral: true }]) {
        const t = testContext(starkeepDirWith({ ...BOOTSTRAPPED, stackPrefix: "sktestlive" }), {
          ...stubs([]),
          installCloudDataServer: async (config: CloudDataServerInstallConfig) => {
            seen.push(config);
            return OUTPUTS;
          },
        } as never);
        await installCloudDataServerOp(t.ctx, input, t.emit);
      }
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    expect(seen).toHaveLength(2);
    for (const config of seen) expect(config).not.toHaveProperty("bundlePath");
  });

  it("reports CONFIG_INCOMPLETE for a config without the device client or a deployment name", async () => {
    const { deviceUserPoolClientId: _d, ...noDevice } = BOOTSTRAPPED;
    let t = testContext(starkeepDirWith(noDevice), stubs([]) as never);
    await expect(installCloudDataServerOp(t.ctx, {}, t.emit)).rejects.toEqual(
      withCode("CONFIG_INCOMPLETE"),
    );
    t = testContext(
      starkeepDirWith({ ...BOOTSTRAPPED, deploymentName: "no<html>" }),
      stubs([]) as never,
    );
    await expect(installCloudDataServerOp(t.ctx, {}, t.emit)).rejects.toEqual(
      withCode("CONFIG_INCOMPLETE"),
    );
    t = testContext(starkeepDirWith(null), stubs([]) as never);
    await expect(installCloudDataServerOp(t.ctx, {}, t.emit)).rejects.toEqual(
      withCode("CONFIG_INCOMPLETE"),
    );
    // None of them asked for credentials.
    expect(t.lanes).toEqual([]);
  });

  it("reports NOT_SIGNED_IN before it builds anything", async () => {
    const calls: string[] = [];
    const t = testContext(starkeepDirWith(BOOTSTRAPPED), stubs(calls) as never, {
      signedIn: false,
    });
    await expect(installCloudDataServerOp(t.ctx, {}, t.emit)).rejects.toEqual(
      withCode("NOT_SIGNED_IN"),
    );
    expect(calls).toEqual([]);
  });

  it("reports BUNDLE_FAILED when the build fails, and installs nothing", async () => {
    const calls: string[] = [];
    const t = testContext(starkeepDirWith(BOOTSTRAPPED), stubs(calls, 1) as never);
    await expect(installCloudDataServerOp(t.ctx, {}, t.emit)).rejects.toEqual(
      withCode("BUNDLE_FAILED"),
    );
    expect(calls.some((c) => c.startsWith("install"))).toBe(false);
  });

  it("refuses a new domain while a failed attempt at another one waits, and changes nothing", async () => {
    const config = {
      ...INSTALLED_CONFIG,
      customDomain: "b.example.com",
      customDomainAttempted: "a.example.com",
    };
    const dir = starkeepDirWith(config);
    const calls: string[] = [];
    const t = testContext(dir, stubs(calls) as never);
    await expect(installCloudDataServerOp(t.ctx, {}, t.emit)).rejects.toEqual(withCode("REFUSED"));
    expect(calls.some((c) => c.startsWith("install"))).toBe(false);
    expect(readConfigIn(dir)).toEqual(config);
  });

  it("records the domain it attempts before the install, so a failure keeps it", async () => {
    const dir = starkeepDirWith({ ...INSTALLED_CONFIG, customDomain: "a.example.com" });
    const t = testContext(dir, {
      ...stubs([]),
      installCloudDataServer: async () => {
        throw new Error("pulumi up failed");
      },
    } as never);
    await expect(installCloudDataServerOp(t.ctx, {}, t.emit)).rejects.toThrow("pulumi up failed");
    expect(readConfigIn(dir).customDomainAttempted).toBe("a.example.com");
  });
});

/**
 * Two configuration folders stand for two computers that deploy one cloud.
 * The stand-in deploy writes the deployment's name to the sign-in page, as
 * the real one does through `configureAppSignInClients`.
 */
describe("a deploy from a second computer (CLOUD-SETUP-050)", () => {
  // STA-169: the deploy writes the name typed on the second computer to the sign-in page.
  it.fails(
    "keeps the deployment's name on the sign-in page, whatever name the second computer holds (CLOUD-SETUP-050)",
    async () => {
      const cloud = { signInName: null as string | null, deploys: 0 };
      const deployTo = {
        ...stubs([]),
        installCloudDataServer: async (config: { deploymentName: string }) => {
          cloud.deploys += 1;
          cloud.signInName = config.deploymentName;
          return OUTPUTS;
        },
      };
      const first = testContext(
        starkeepDirWith({ ...BOOTSTRAPPED, deploymentName: "Koller Family" }),
        deployTo as never,
      );
      await installCloudDataServerOp(first.ctx, {}, first.emit);
      expect(cloud.signInName).toBe("Koller Family");

      // The second computer picked up the deployment, and its operator typed another name.
      const second = testContext(
        starkeepDirWith({ ...BOOTSTRAPPED, deploymentName: "Other Name" }),
        deployTo as never,
      );
      await installCloudDataServerOp(second.ctx, {}, second.emit);
      expect(cloud.deploys).toBe(2);
      expect(cloud.signInName).toBe("Koller Family");
    },
  );
});

/**
 * The terminal command, run as a person runs it, on a computer whose cloud
 * setup is done through the stack outputs and that holds no admin session.
 * The child gets a fresh folder for its configuration and home, and no AWS
 * credentials, so it cannot reach an AWS account.
 */
describe("the install command without a sign-in (CLOUD-SETUP-055)", () => {
  // STA-171: the message repeats its instruction.
  it.fails(
    "tells the operator to sign in first, once, and asks for nothing (CLOUD-SETUP-055)",
    async () => {
      const dir = starkeepDirWith(BOOTSTRAPPED);
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v === undefined || k.startsWith("AWS_") || k === "NODE_OPTIONS") continue;
        env[k] = v;
      }
      Object.assign(env, { STARKEEP_DIR: dir, STARKEEP_ENV_DIR: dir, HOME: dir });
      const tsx = createRequire(import.meta.url).resolve("tsx/cli");
      const child = spawn(process.execPath, [tsx, "scripts/cli-install-cloud-data-server.ts"], {
        cwd: PACKAGE_DIR,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      child.stdin.end();
      let out = "";
      let err = "";
      child.stdout.on("data", (c) => (out += c));
      child.stderr.on("data", (c) => (err += c));
      const code = await new Promise<number | null>((done) => child.on("close", done));

      expect(code).not.toBe(0);
      const errorLines = err.split("\n").filter((l) => l.startsWith("Error:"));
      expect(errorLines).toEqual([
        "Error: Sign in as the Starkeep admin first: run `starkeep login --admin`, or sign in in admin-web.",
      ]);
      expect(`${out}${err}`).not.toMatch(/password|email:/i);
    },
    60_000,
  );
});

describe("installCloudDataServerOp on a bootstrap stack older than the code needs (STA-295)", () => {
  it("refuses before the build, the passphrase and the install, with the command to run", async () => {
    const calls: string[] = [];
    const dir = starkeepDirWith(INSTALLED_CONFIG);
    const t = testContext(dir, { ...stubs(calls), bootstrapVersion: async () => 0 } as never);
    await expect(installCloudDataServerOp(t.ctx, {}, t.emit)).rejects.toMatchObject({
      code: "REFUSED",
      message:
        "The bootstrap stack is at version 0, and this checkout needs version 1. Run `starkeep update --platform --bootstrap`.",
    });
    expect(calls).toEqual([]);
    expect(readConfigIn(dir)).toEqual(INSTALLED_CONFIG);
  });
});

// STA-353, SYSTEM: R28 and SYNC-408. The install builds the notice resources
// only on a bootstrap whose boundary admits them; otherwise it deploys
// today's cloud and names the bootstrap update.
describe("installCloudDataServerOp and the bootstrap's push capability (STA-353)", () => {
  function capturing(calls: string[], seen: { push?: boolean }[]) {
    return {
      ...stubs(calls),
      installCloudDataServer: async (config: { push?: boolean }) => {
        seen.push({ push: config.push });
        return OUTPUTS;
      },
    };
  }

  it("builds the notice resources when the bootstrap names push", async () => {
    const calls: string[] = [];
    const seen: { push?: boolean }[] = [];
    const dir = starkeepDirWith(BOOTSTRAPPED);
    const t = testContext(dir, {
      ...capturing(calls, seen),
      bootstrapCapabilities: async () => new Set(["push"]),
    } as never);
    await installCloudDataServerOp(t.ctx, {}, t.emit);
    expect(seen).toEqual([{ push: true }]);
    expect(t.progress()).not.toContain("predates push sync");
  });

  it("deploys without notices and names the bootstrap update when the bootstrap does not name push", async () => {
    const calls: string[] = [];
    const seen: { push?: boolean }[] = [];
    const dir = starkeepDirWith(BOOTSTRAPPED);
    const t = testContext(dir, {
      ...capturing(calls, seen),
      bootstrapCapabilities: async () => new Set<string>(),
    } as never);
    await installCloudDataServerOp(t.ctx, {}, t.emit);
    expect(seen).toEqual([{ push: false }]);
    expect(t.progress()).toContain(
      "This deployment's bootstrap predates push sync, so devices keep syncing on their timers. " +
        "Run `starkeep update --platform --bootstrap`, then update the platform again, to add it.",
    );
  });
});

describe("installCloudDataServerOp's deployed record and backward-deploy guard", () => {
  function recordStore(initial: PlatformDeployRecord | null = null) {
    const store = { record: initial, writes: [] as PlatformDeployRecord[] };
    return {
      store,
      platformRecord: {
        read: async () => store.record,
        write: async (r: PlatformDeployRecord) => {
          store.writes.push(r);
          store.record = r;
        },
      },
    };
  }

  it("records the checkout's commit and platform fingerprint after a successful install", async () => {
    const repo = platformRepo();
    const head = repo.git("rev-parse", "HEAD");
    const { store, platformRecord } = recordStore();
    const t = testContext(starkeepDirWith(INSTALLED_CONFIG), {
      ...stubs([]),
      platformRecord,
      platformCheckout: repo.dir,
    } as never);
    await installCloudDataServerOp(t.ctx, {}, t.emit);
    expect(store.writes).toHaveLength(1);
    expect(store.writes[0]).toMatchObject({
      commit: head,
      dirty: false,
      branch: "main",
      fingerprint: platformFingerprint(repo.dir),
    });
    expect(store.writes[0]!.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it("records the commit it deployed, not one made while the deploy ran", async () => {
    const repo = platformRepo();
    const deployedHead = repo.git("rev-parse", "HEAD");
    const deployedFingerprint = platformFingerprint(repo.dir);
    const { store, platformRecord } = recordStore();
    const t = testContext(starkeepDirWith(INSTALLED_CONFIG), {
      ...stubs([]),
      installCloudDataServer: async () => {
        // The person commits during the ten-minute deploy.
        repo.commit("packages/admin-installer/later.ts", "later");
        return OUTPUTS;
      },
      platformRecord,
      platformCheckout: repo.dir,
    } as never);
    await installCloudDataServerOp(t.ctx, {}, t.emit);
    expect(repo.git("rev-parse", "HEAD")).not.toBe(deployedHead);
    expect(store.writes[0]).toMatchObject({
      commit: deployedHead,
      fingerprint: deployedFingerprint,
    });
  });

  it("writes no record when the install fails", async () => {
    const repo = platformRepo();
    const { store, platformRecord } = recordStore();
    const t = testContext(starkeepDirWith(INSTALLED_CONFIG), {
      ...stubs([]),
      installCloudDataServer: async () => {
        throw new Error("pulumi up failed");
      },
      platformRecord,
      platformCheckout: repo.dir,
    } as never);
    await expect(installCloudDataServerOp(t.ctx, {}, t.emit)).rejects.toThrow("pulumi up failed");
    expect(store.writes).toEqual([]);
  });

  it("reports DEPLOY_BACKWARD before it builds when the cloud runs a commit the checkout lacks", async () => {
    const repo = platformRepo();
    repo.git("checkout", "-q", "-b", "feature");
    const feature = repo.commit("packages/admin-installer/jobs.ts", "jobs");
    repo.git("checkout", "-q", "main");
    const deployed = {
      commit: feature,
      dirty: false,
      branch: "feature",
      fingerprint: "f",
      deployedAt: "",
    };
    const { store, platformRecord } = recordStore(deployed);
    const calls: string[] = [];
    const t = testContext(starkeepDirWith(INSTALLED_CONFIG), {
      ...stubs(calls),
      platformRecord,
      platformCheckout: repo.dir,
    } as never);
    const failure = installCloudDataServerOp(t.ctx, {}, t.emit);
    await expect(failure).rejects.toEqual(withCode("DEPLOY_BACKWARD"));
    await expect(failure).rejects.toThrow(/edit packages\/admin-installer\/jobs\.ts/);
    expect(calls).toEqual([]);
    expect(store.writes).toEqual([]);
  });

  it("deploys anyway with allowBackward, says so, and records the new commit", async () => {
    const repo = platformRepo();
    repo.git("checkout", "-q", "-b", "feature");
    const feature = repo.commit("packages/admin-installer/jobs.ts", "jobs");
    repo.git("checkout", "-q", "main");
    const { store, platformRecord } = recordStore({
      commit: feature,
      dirty: false,
      branch: "feature",
      fingerprint: "f",
      deployedAt: "",
    });
    const calls: string[] = [];
    const t = testContext(starkeepDirWith(INSTALLED_CONFIG), {
      ...stubs(calls),
      platformRecord,
      platformCheckout: repo.dir,
    } as never);
    await installCloudDataServerOp(t.ctx, { allowBackward: true }, t.emit);
    expect(calls.some((c) => c.startsWith("install"))).toBe(true);
    expect(t.progress()).toContain("this deploy removes them (forced)");
    expect(store.record?.commit).toBe(repo.git("rev-parse", "HEAD"));
  });

  it("still succeeds when the record cannot be written, and warns", async () => {
    const repo = platformRepo();
    const t = testContext(starkeepDirWith(INSTALLED_CONFIG), {
      ...stubs([]),
      platformRecord: {
        read: async () => null,
        write: async () => {
          throw new Error("AccessDenied");
        },
      },
      platformCheckout: repo.dir,
    } as never);
    await installCloudDataServerOp(t.ctx, {}, t.emit);
    expect(t.progress()).toContain("Warning: could not record the deployed commit: AccessDenied");
  });
});

describe("installCloudDataServerOp and apps' addresses (APP-LIFE-294, APP-LIFE-295)", () => {
  const STORE = "arn:aws:cloudfront::999999999999:key-value-store/abc";
  const DOMAIN = {
    name: "cloud.example.com",
    mode: "route53",
    status: "active",
    hostedZoneId: "Z1",
    aliasTarget: "dnew.cloudfront.net",
    wildcard: true,
  };
  const app = (appId: string, over: Record<string, unknown> = {}) => ({
    appId,
    webApp: true,
    addressChoice: null,
    ownAddress: null,
    ...over,
  });

  const ROUTER = "sktest-signed-out-redirect";
  /**
   * A publish that finds both functions serving the map already, then the
   * wait's two reads of the live maps, which the edge already serves.
   */
  const UNCHANGED = Array.from({ length: 6 }, () => "GetFunction");

  function run(
    apps: ReturnType<typeof app>[],
    customDomain?: typeof DOMAIN,
    domainPointsAt?: (host: string) => Promise<boolean>,
    /** The registry's rows when the sync reads them; `apps` by default. */
    rows: ReturnType<typeof app>[] = apps,
    overrides: Record<string, unknown> = {},
    input: Parameters<typeof installCloudDataServerOp>[1] = {},
  ) {
    // The live functions hold the map Pulumi built from the rows it read
    // before the deploy: `apps`.
    const domain = customDomain ? customDomain.name : "";
    const deployedRows = apps
      .filter((r) => r.webApp)
      .map((r) => ({ appId: r.appId, ownAddress: r.ownAddress, movedAt: null }));
    const cf = new FakeCloudFront("sktest", buildAddressMap(deployedRows, domain), domain);
    const recorded: Record<string, string | null> = {};
    const moved: string[] = [];
    const outputs = {
      ...OUTPUTS,
      ownAddressStoreArn: undefined,
      distributionId: "E1DIST",
      ...(customDomain ? { customDomain } : {}),
    };
    /** The address each app answers on: its row's, or the one the sync recorded. */
    const current = (appId: string) => {
      const row = rows.find((r) => r.appId === appId);
      return appId in recorded ? recorded[appId]! : (row?.ownAddress ?? null);
    };
    const t = testContext(starkeepDirWith({ ...BOOTSTRAPPED, accountId: "999999999999" }), {
      ...stubs([]),
      installCloudDataServer: async () => outputs,
      ...(domainPointsAt ? { domainPointsAt } : {}),
      edgeCloudFront: cf,
      edgeWait: { sleep: async () => {}, fetch: cf.edgeFetch },
      createDsqlRegistry: () => ({
        listInstalledApps: async () => apps,
        recordedAddress: async (appId: string) => {
          const row = rows.find((r) => r.appId === appId);
          return row ? { choice: row.addressChoice, ownAddress: row.ownAddress } : null;
        },
        recordSyncedAddress: async (
          appId: string,
          read: { choice: unknown; ownAddress: string | null },
          host: string | null,
          movedAt: Date,
        ) => {
          const row = rows.find((r) => r.appId === appId);
          if (!row || row.addressChoice !== read.choice || current(appId) !== read.ownAddress) {
            return false;
          }
          recorded[appId] = host;
          if (movedAt instanceof Date) moved.push(appId);
          return true;
        },
        ownAddressRows: async () =>
          rows
            .filter((r) => r.webApp)
            .map((r) => ({ appId: r.appId, ownAddress: current(r.appId), movedAt: null })),
        storedManifest: async (appId: string) =>
          appId === "photos" ? { infraRequirements: { offline: { replica: true } } } : null,
        close: async () => {},
      }),
      // This computer holds each app's folder at the commit the cloud runs,
      // on an app client that reads own-address cookies.
      appReadiness: async () => ({ state: "ready", version: "0.17.0" }),
      ...overrides,
    } as never);
    /** The map line the live router carries. */
    const line = () => cf.liveLine(ROUTER);
    return { t, cf, line, recorded, moved, done: installCloudDataServerOp(t.ctx, input, t.emit) };
  }

  it("leaves the addresses to the install after the upgrade, which finds the registry under its new name (CLOUD-SETUP-228)", async () => {
    const behind = () => {
      throw new Error("The cloud database needs an upgrade");
    };
    const { cf, done } = run(
      [app("dice")],
      DOMAIN,
      undefined,
      undefined,
      { createDsqlRegistry: behind },
      { stopBeforeBreaking: true },
    );
    await done;
    expect(cf.calls).toEqual([]);
  });

  it("moves apps that follow the default onto own addresses once the domain is active, and names them", async () => {
    const { t, cf, line, recorded, moved, done } = run(
      [app("dice"), app("chess", { addressChoice: "shared" }), app("drive", { webApp: false })],
      DOMAIN,
    );
    await done;
    // One publish of the map, then the wait for the edge.
    expect(line()).toBe('var OWN=",dice,",SHARED=",chess,",MOVED={};');
    expect(cf.calls.filter((c) => c === "PublishFunction")).toHaveLength(2);
    expect(cf.calls.slice(-2)).toEqual(["GetFunction", "GetFunction"]);
    expect(cf.edgeRequests.length).toBeGreaterThanOrEqual(2);
    expect(recorded).toEqual({ dice: "dice.cloud.example.com" });
    expect(moved).toEqual(["dice"]);
    expect(t.progress()).toContain("dice -> https://dice.cloud.example.com/apps/dice");
  });

  it("keeps an app off an own address that a Route53 record hides, moves the others, and fails naming the app (APP-LIFE-301)", async () => {
    const lookups: { name: string; hostedZoneId: string; ownedAliasTargets: string[] }[] = [];
    const { t, line, recorded, done } = run(
      [app("dice"), app("notes")],
      DOMAIN,
      undefined,
      undefined,
      {
        findForeignRecords: async (opts: {
          name: string;
          hostedZoneId: string;
          ownedAliasTargets: string[];
        }) => {
          lookups.push({
            name: opts.name,
            hostedZoneId: opts.hostedZoneId,
            ownedAliasTargets: opts.ownedAliasTargets,
          });
          return opts.name.startsWith("dice.") ? [`CNAME ${opts.name} (other.example.net)`] : [];
        },
      },
    );
    await expect(done).rejects.toThrow(
      "The cloud data server is installed, but dice stays on the shared address: Route53 " +
        "already has CNAME dice.cloud.example.com (other.example.net), which hides " +
        "dice.cloud.example.com. Remove it, then update the cloud.",
    );
    await expect(done).rejects.toEqual(withCode("INSTALL_FAILED"));
    expect(lookups).toEqual([
      {
        name: "dice.cloud.example.com",
        hostedZoneId: "Z1",
        ownedAliasTargets: ["dnew.cloudfront.net"],
      },
      {
        name: "notes.cloud.example.com",
        hostedZoneId: "Z1",
        ownedAliasTargets: ["dnew.cloudfront.net"],
      },
    ]);
    expect(line()).toBe('var OWN=",notes,",SHARED=",dice,",MOVED={};');
    expect(recorded).toEqual({ notes: "notes.cloud.example.com" });
    expect(t.progress()).toContain("notes -> https://notes.cloud.example.com/apps/notes");
  });

  it("keeps an app whose code this computer cannot check on the shared address, and says how to move it (APP-LIFE-343)", async () => {
    const { t, cf, recorded, done } = run([app("dice")], DOMAIN, undefined, undefined, {
      appReadiness: async () => ({ state: "unknown" }),
    });
    await done;
    // Nothing moved, so the map Pulumi built stands, and the update waits for it.
    expect(cf.calls).toEqual(UNCHANGED);
    expect(recorded).toEqual({});
    expect(t.progress()).toContain(
      "dice stays on the shared address until `starkeep update dice --cloud` checks its code.",
    );
  });

  it("leaves an app on an own address its app client cannot use where it is, warns, and reports it (APP-LIFE-342)", async () => {
    const onOwn = [app("photos", { ownAddress: "photos.cloud.example.com" })];
    const { t, cf, recorded, done } = run(onOwn, DOMAIN, undefined, undefined, {
      appReadiness: async () => ({ state: "not-ready", version: "0.12.0" }),
    });
    const result = await done;
    expect(recorded).toEqual({});
    expect(cf.calls).toEqual(UNCHANGED);
    expect(t.progress()).toContain(
      "Warning: photos's @starkeep/app-client 0.12.0 cannot sign members in on its own address: `starkeep update photos --cloud --shared-address` moves it.",
    );
    expect(result.ownAddressUnusable).toEqual([
      { appId: "photos", version: "0.12.0", offline: true },
    ]);
  });

  it("moves apps without the lookup when the admin's role cannot read the zone's records", async () => {
    const { line, done } = run([app("dice")], DOMAIN, undefined, undefined, {
      findForeignRecords: async () => {
        throw Object.assign(new Error("not authorized"), { name: "AccessDenied" });
      },
    });
    await done;
    expect(line()).toBe('var OWN=",dice,",SHARED=",",MOVED={};');
  });

  it("moves own-address apps back to the shared address without a domain", async () => {
    const { t, line, recorded, done } = run([
      app("dice", { ownAddress: "dice.cloud.example.com" }),
      app("notes", { addressChoice: "own", ownAddress: "notes.cloud.example.com" }),
    ]);
    await done;
    expect(line()).toBe('var OWN=",",SHARED=",dice,notes,",MOVED={};');
    expect(recorded).toEqual({ dice: null, notes: null });
    expect(t.progress()).toContain("notes -> https://dnew.cloudfront.net/apps/notes");
  });

  it("keeps an app's address when DNS cannot answer, and fails naming the app", async () => {
    const external = { ...DOMAIN, mode: "external" };
    const { t, cf, recorded, done } = run(
      [app("dice", { ownAddress: "dice.cloud.example.com" })],
      external,
      async () => {
        throw new Error("queryCname ETIMEOUT dice.cloud.example.com");
      },
    );
    await expect(done).rejects.toMatchObject({
      code: "INSTALL_FAILED",
      message: expect.stringContaining("dice keeps its address"),
    });
    expect(cf.calls).toEqual(UNCHANGED);
    expect(recorded).toEqual({});
    expect(t.progress()).toContain("Install complete.");
  });

  it("writes the choice a concurrent move recorded after the sync listed the apps", async () => {
    const { cf, recorded, done } = run([app("dice")], DOMAIN, undefined, [
      app("dice", { addressChoice: "shared" }),
    ]);
    await done;
    expect(cf.calls).toEqual(UNCHANGED);
    expect(recorded).toEqual({});
  });

  it("leaves an app that an uninstall removed after the sync listed it", async () => {
    const { line, done } = run([app("dice")], DOMAIN, undefined, []);
    await done;
    // The map drops the app, as the uninstall's own write does.
    expect(line()).toBe('var OWN=",",SHARED=",",MOVED={};');
  });

  // Pulumi builds the map from the rows it reads before the deploy, and its
  // refresh takes in a map that an address change published meanwhile, so the
  // deploy would put the older map back.
  it("publishes the registry's map after the deploy, so an address recorded while Pulumi ran stays on the edge", async () => {
    const { cf, line, recorded, done } = run([app("dice")], DOMAIN, undefined, [
      app("dice", { addressChoice: "own", ownAddress: "dice.cloud.example.com" }),
    ]);
    await done;
    expect(recorded).toEqual({});
    expect(line()).toBe('var OWN=",dice,",SHARED=",",MOVED={};');
    expect(cf.calls.slice(-2)).toEqual(["GetFunction", "GetFunction"]);
    expect(cf.edgeRequests.length).toBeGreaterThanOrEqual(2);
  });

  // F141, APP-LIFE-385: the edge's functions hold at most 10 KB, and every
  // web app keeps room for a move, so no sync after the deploy runs out.
  describe("the edge's room for the web apps", () => {
    function deploy(rows: { appId: string; ownAddress: string | null }[], customDomain?: string) {
      let deployed = 0;
      const t = testContext(
        starkeepDirWith({
          ...BOOTSTRAPPED,
          accountId: "999999999999",
          auroraEndpoint: "old.dsql.us-east-1.on.aws",
          distributionId: "E1DIST",
          ...(customDomain ? { customDomain } : {}),
        }),
        {
          ...stubs([]),
          installCloudDataServer: async (config: CloudDataServerInstallConfig) => {
            await config.readOwnAddresses?.();
            deployed++;
            return { ...OUTPUTS, distributionId: "E1DIST" };
          },
          createDsqlRegistry: () => ({
            listInstalledApps: async () => [],
            recordCarriedMove: async () => {},
            ownAddressRows: async () => rows.map((r) => ({ ...r, movedAt: null })),
            close: async () => {},
          }),
        } as never,
      );
      return { t, deployed: () => deployed };
    }

    it("refuses the deploy before it changes anything when the web apps leave no room for their moves", async () => {
      const full = fullAddressRows("dice", "cloud.example.com");
      const { t, deployed } = deploy(
        [...full, { appId: "dice", ownAddress: null }],
        "cloud.example.com",
      );
      const err = await installCloudDataServerOp(t.ctx, {}, t.emit).catch((e: unknown) => e);
      expect(err).toEqual(withCode("REFUSED"));
      expect((err as Error).message).toBe(
        "The update stopped before the deploy, and nothing was deployed. " +
          "The cloud's edge has no room for more web apps. This limit was anticipated. " +
          "Contact the maintainer, or file an issue at https://github.com/starkeep-org/starkeep-core/issues, " +
          "and the maintainers will resolve it.\nAs a quick workaround, uninstall a web app.",
      );
      expect(deployed()).toBe(0);
    });

    it("refuses a custom domain whose length leaves no room for the web apps", async () => {
      const full = fullAddressRows("dice", "");
      expect(await deployOk(deploy(full))).toBe(1);
      const { t, deployed } = deploy(full, `${"d".repeat(200)}.example.com`);
      await expect(installCloudDataServerOp(t.ctx, {}, t.emit)).rejects.toEqual(
        withCode("REFUSED"),
      );
      expect(deployed()).toBe(0);
    });

    async function deployOk({ t, deployed }: ReturnType<typeof deploy>) {
      await installCloudDataServerOp(t.ctx, {}, t.emit);
      return deployed();
    }
  });

  describe("the update of a cloud that holds the old own-address store (CLOUD-SETUP-380)", () => {
    const NOW = Math.floor(Date.now() / 1000);
    const DAY = 24 * 60 * 60;

    /**
     * A cloud whose config names the old store, with "dice" on its own
     * address, moved 10 days ago, and "chess" on the shared address. The old
     * edge answers each app's address route from the store.
     */
    function upgrade(
      edge: Record<string, Response | (() => Response)>,
      // Where the registry lives: a cloud whose code predates the upgrade
      // flag keeps it in "shared" without the move column until the second
      // install of `starkeep update --platform` (finding 4 of review 1).
      registry: { schema: "shared" | "platform"; moveColumn: boolean } = {
        schema: "platform",
        moveColumn: true,
      },
    ) {
      const fetched: string[] = [];
      const carried: Record<string, number> = {};
      const deployed: { rows?: unknown; count: number } = { count: 0 };
      const rows = [
        app("dice", { ownAddress: "dice.cloud.example.com" }),
        app("chess", { addressChoice: "shared" }),
      ];
      const cf = new FakeCloudFront("sktest", undefined, "cloud.example.com");
      const t = testContext(
        starkeepDirWith({
          ...BOOTSTRAPPED,
          accountId: "999999999999",
          auroraEndpoint: "old.dsql.us-east-1.on.aws",
          cloudfrontDomain: "dold.cloudfront.net",
          ownAddressStoreArn: STORE,
        }),
        {
          ...stubs([]),
          installerSql: async (text: string) => {
            if (text.includes("information_schema")) {
              return { rows: [{ table_schema: registry.schema }] };
            }
            if (text.includes(`FROM ${registry.schema}.app_registry`)) {
              return { rows: rows.map((r) => ({ app_id: r.appId, manifest: null })) };
            }
            throw new Error(`unexpected statement: ${text}`);
          },
          fetch: (async (url: string) => {
            fetched.push(url);
            const answer = edge[url];
            if (!answer) throw new Error(`no answer for ${url}`);
            return typeof answer === "function" ? answer() : answer;
          }) as typeof fetch,
          installCloudDataServer: async (config: CloudDataServerInstallConfig) => {
            deployed.rows = await config.readOwnAddresses?.();
            deployed.count++;
            // Pulumi builds both functions from the rows it read.
            cf.deploy(
              buildAddressMap(
                (deployed.rows ?? []) as Parameters<typeof buildAddressMap>[0],
                "cloud.example.com",
              ),
              "cloud.example.com",
            );
            return { ...OUTPUTS, distributionId: "E1DIST", customDomain: DOMAIN };
          },
          edgeCloudFront: cf,
          edgeWait: { sleep: async () => {}, fetch: cf.edgeFetch },
          createDsqlRegistry: () => ({
            listInstalledApps: async () => rows,
            recordedAddress: async (appId: string) => {
              const row = rows.find((r) => r.appId === appId)!;
              return { choice: row.addressChoice, ownAddress: row.ownAddress };
            },
            recordSyncedAddress: async () => {
              throw new Error("no app moves");
            },
            recordCarriedMove: async (appId: string, at: Date) => {
              if (!registry.moveColumn) {
                throw new Error('column "own_address_moved_at" does not exist');
              }
              carried[appId] = Math.max(carried[appId] ?? 0, at.getTime() / 1000);
            },
            ownAddressRows: async () => {
              if (registry.schema !== "platform") {
                throw new Error('relation "platform.app_registry" does not exist');
              }
              return rows.map((r) => ({
                appId: r.appId,
                ownAddress: r.ownAddress,
                movedAt: carried[r.appId] ?? null,
              }));
            },
            storedManifest: async () => null,
            close: async () => {},
          }),
          appReadiness: async () => ({ state: "ready", version: "0.17.0" }),
        } as never,
      );
      return { t, fetched, carried, deployed, registry };
    }
    const answer = (drainUntil: number | null) =>
      new Response(JSON.stringify({ address: "https://x", drainUntil }), { status: 200 });
    const DICE = "https://dold.cloudfront.net/apps/dice/_starkeep/address";
    const CHESS = "https://dold.cloudfront.net/apps/chess/_starkeep/address";

    it("carries each open drain window from the old edge into the map, drops the store, and leaves every app's address (APP-LIFE-383)", async () => {
      const until = NOW + 20 * DAY;
      const { t, fetched, carried, deployed } = upgrade({
        [DICE]: () => answer(until),
        [CHESS]: () => answer(null),
      });
      await installCloudDataServerOp(t.ctx, {}, t.emit);
      // The edge's own answer, read through the distribution: no store API call.
      expect(fetched).toEqual([DICE, CHESS]);
      expect(carried).toEqual({ dice: until - 30 * DAY });
      expect(deployed.rows).toEqual([
        { appId: "dice", ownAddress: "dice.cloud.example.com", movedAt: until - 30 * DAY },
        { appId: "chess", ownAddress: null, movedAt: null },
      ]);
      const written = readConfigIn(t.ctx.starkeepDir);
      expect(written).not.toHaveProperty("ownAddressStoreArn");
      expect(written.distributionId).toBe("E1DIST");
      // The map the deploy built stands, and the update ends once the edge
      // serves the new functions.
      expect((t.ctx.overrides!.edgeCloudFront as FakeCloudFront).calls).toEqual(UNCHANGED);
    });

    it("carries no window that already closed", async () => {
      const { t, carried } = upgrade({
        [DICE]: () => answer(NOW - DAY),
        [CHESS]: () => answer(null),
      });
      await installCloudDataServerOp(t.ctx, {}, t.emit);
      expect(carried).toEqual({});
    });

    it("stops before the deploy when the edge does not answer, and keeps the store in the config", async () => {
      const { t, deployed } = upgrade({
        [DICE]: () => new Response("busy", { status: 503 }),
      });
      const err = await installCloudDataServerOp(t.ctx, {}, t.emit).catch((e: unknown) => e);
      expect(err).toEqual(withCode("INSTALL_FAILED"));
      expect((err as Error).message).toContain(
        `(${DICE} answered 503). Nothing was deployed, and the edge keeps them. Run the update again.`,
      );
      expect(deployed.count).toBe(0);
      expect(readConfigIn(t.ctx.starkeepDir).ownAddressStoreArn).toBe(STORE);
    });

    it("carries nothing and deploys when the edge predates the address route (review 2, finding 1)", async () => {
      // An edge from before the route answers 404, or forwards the path to an
      // app that answers its own page; such an edge never held a move time.
      const { t, carried, deployed } = upgrade({
        [DICE]: () => new Response("Not Found", { status: 404 }),
        [CHESS]: () =>
          new Response("<!doctype html><title>Chess</title>", {
            status: 200,
            headers: { "content-type": "text/html" },
          }),
      });
      await installCloudDataServerOp(t.ctx, { stopBeforeBreaking: true }, t.emit);
      expect(carried).toEqual({});
      expect(deployed.count).toBe(1);
      const config = readConfigIn(t.ctx.starkeepDir);
      expect(config).not.toHaveProperty("ownAddressStoreArn");
      expect(config).not.toHaveProperty("carriedMoves");
    });

    it.each([500, 503, 429])(
      "stops before the deploy when the edge answers %i, and keeps the store",
      async (status) => {
        const { t, deployed } = upgrade({
          [DICE]: () => new Response("busy", { status }),
          [CHESS]: () => answer(null),
        });
        const err = await installCloudDataServerOp(t.ctx, {}, t.emit).catch((e: unknown) => e);
        expect(err).toEqual(withCode("INSTALL_FAILED"));
        expect(deployed.count).toBe(0);
        expect(readConfigIn(t.ctx.starkeepDir).ownAddressStoreArn).toBe(STORE);
      },
    );

    it("keeps the open drain windows through a first install that stops before the registry's upgrade, and records them at the second (APP-LIFE-383)", async () => {
      const until = NOW + 20 * DAY;
      const { t, fetched, carried, deployed, registry } = upgrade(
        { [DICE]: () => answer(until), [CHESS]: () => answer(null) },
        { schema: "shared", moveColumn: false },
      );
      await installCloudDataServerOp(t.ctx, { stopBeforeBreaking: true }, t.emit);
      // The first install deploys with an empty map, which deletes the store,
      // and keeps the windows on this computer.
      expect(deployed.count).toBe(1);
      expect(deployed.rows).toBeUndefined();
      const first = readConfigIn(t.ctx.starkeepDir);
      expect(first).not.toHaveProperty("ownAddressStoreArn");
      expect(first.carriedMoves).toEqual({
        dice: new Date((until - 30 * DAY) * 1000).toISOString(),
      });

      // The second install runs the upgrades and finds the registry.
      registry.schema = "platform";
      registry.moveColumn = true;
      await installCloudDataServerOp(t.ctx, { allowBreaking: true }, t.emit);
      expect(fetched).toEqual([DICE, CHESS]);
      expect(carried).toEqual({ dice: until - 30 * DAY });
      expect(deployed.rows).toEqual([
        { appId: "dice", ownAddress: "dice.cloud.example.com", movedAt: until - 30 * DAY },
        { appId: "chess", ownAddress: null, movedAt: null },
      ]);
      expect(readConfigIn(t.ctx.starkeepDir)).not.toHaveProperty("carriedMoves");
    });

    it("stops a first install that stops before the registry's upgrade when the edge does not answer, and keeps the store", async () => {
      const { t, deployed } = upgrade(
        { [DICE]: () => new Response("busy", { status: 503 }) },
        { schema: "shared", moveColumn: false },
      );
      const err = await installCloudDataServerOp(t.ctx, { stopBeforeBreaking: true }, t.emit).catch(
        (e: unknown) => e,
      );
      expect(err).toEqual(withCode("INSTALL_FAILED"));
      expect((err as Error).message).toContain("Nothing was deployed");
      expect(deployed.count).toBe(0);
      const config = readConfigIn(t.ctx.starkeepDir);
      expect(config.ownAddressStoreArn).toBe(STORE);
      expect(config).not.toHaveProperty("carriedMoves");
    });

    it("keeps the windows it read through a deploy that fails after deleting the store, and records them at the next run", async () => {
      const until = NOW + 20 * DAY;
      // The failed deploy already replaced the functions: the edge answers
      // from an empty map at the next run.
      let storeGone = false;
      const { t, carried, deployed, registry } = upgrade(
        { [DICE]: () => answer(storeGone ? null : until), [CHESS]: () => answer(null) },
        { schema: "shared", moveColumn: false },
      );
      const install = t.ctx.overrides!.installCloudDataServer!;
      t.ctx.overrides!.installCloudDataServer = async (config) => {
        if (storeGone) return install(config);
        await config.readOwnAddresses?.();
        storeGone = true;
        throw new Error("pulumi up failed");
      };
      await installCloudDataServerOp(t.ctx, { stopBeforeBreaking: true }, t.emit).catch(() => {});
      expect(readConfigIn(t.ctx.starkeepDir).ownAddressStoreArn).toBe(STORE);
      registry.schema = "platform";
      registry.moveColumn = true;
      await installCloudDataServerOp(t.ctx, { allowBreaking: true }, t.emit);
      expect(carried).toEqual({ dice: until - 30 * DAY });
      expect(deployed.rows).toContainEqual({
        appId: "dice",
        ownAddress: "dice.cloud.example.com",
        movedAt: until - 30 * DAY,
      });
      expect(readConfigIn(t.ctx.starkeepDir)).not.toHaveProperty("carriedMoves");
    });
  });
});

describe("installCloudDataServerOp and the cost report switch (STA-148)", () => {
  type Check = { on: boolean; allowed: boolean | null; bootstrapPredates: boolean };
  function switchStubs(calls: string[], check: Check, install?: () => Promise<unknown>) {
    return {
      ...stubs(calls),
      platformRecord: {
        read: async () => {
          calls.push("record read");
          return null;
        },
        write: async () => {},
      },
      checkCostReport: async (_creds: unknown, target: { accountId: string }) => {
        calls.push(`check account=${target.accountId}`);
        return check;
      },
      installCloudDataServer: async (config: { costReport?: string }) => {
        calls.push(`install costReport=${config.costReport}`);
        if (install) await install();
        return OUTPUTS;
      },
    };
  }
  const ALLOWED: Check = { on: false, allowed: true, bootstrapPredates: false };
  const DENIED: Check = { on: false, allowed: false, bootstrapPredates: false };
  const OLD_BOOTSTRAP: Check = { on: true, allowed: null, bootstrapPredates: true };

  it("checks the account before the deploy guard and the build, then installs with the request", async () => {
    const calls: string[] = [];
    const t = testContext(starkeepDirWith(INSTALLED_CONFIG), switchStubs(calls, ALLOWED) as never);
    await installCloudDataServerOp(t.ctx, { costReport: "on" }, t.emit);
    expect(calls[0]).toMatch(/^check account=/);
    expect(calls.indexOf("record read")).toBeGreaterThan(0);
    expect(calls).toContain("install costReport=on");
  });

  it("runs no check and passes no request when the input names none, so the install keeps the state's switch", async () => {
    const calls: string[] = [];
    const t = testContext(starkeepDirWith(INSTALLED_CONFIG), switchStubs(calls, DENIED) as never);
    await installCloudDataServerOp(t.ctx, {}, t.emit);
    expect(calls.some((c) => c.startsWith("check"))).toBe(false);
    expect(calls).toContain("install costReport=undefined");
  });

  it("refuses to turn the report on in an account that does not allow it, before anything runs (CLOUD-SETUP-203)", async () => {
    const calls: string[] = [];
    const dir = starkeepDirWith(INSTALLED_CONFIG);
    const t = testContext(dir, switchStubs(calls, DENIED) as never);
    await expect(installCloudDataServerOp(t.ctx, { costReport: "on" }, t.emit)).rejects.toEqual(
      expect.objectContaining({
        code: "COST_REPORT_DENIED",
        message: "This AWS account does not allow cost reports.",
      }),
    );
    expect(calls).toEqual([`check account=${INSTALLED_CONFIG.accountId}`]);
    expect(readConfigIn(dir)).toEqual(INSTALLED_CONFIG);
  });

  it("turns the report off in an account that does not allow one", async () => {
    const calls: string[] = [];
    const t = testContext(starkeepDirWith(INSTALLED_CONFIG), switchStubs(calls, DENIED) as never);
    await installCloudDataServerOp(t.ctx, { costReport: "off" }, t.emit);
    expect(calls).toContain("install costReport=off");
  });

  it.each(["on", "off"] as const)(
    "refuses the request %s on a bootstrap that predates the read, naming the bootstrap update",
    async (costReport) => {
      const calls: string[] = [];
      const t = testContext(
        starkeepDirWith(INSTALLED_CONFIG),
        switchStubs(calls, OLD_BOOTSTRAP) as never,
      );
      const failure = installCloudDataServerOp(t.ctx, { costReport }, t.emit);
      await expect(failure).rejects.toEqual(withCode("REFUSED"));
      await expect(failure).rejects.toThrow(
        "This deployment's bootstrap predates cost reads; run starkeep update --platform --bootstrap as the AWS account owner.",
      );
      expect(calls.some((c) => c.startsWith("install") || c === "record read")).toBe(false);
    },
  );

  it("ends a refused report creation with the same sentence (CLOUD-SETUP-205)", async () => {
    const t = testContext(
      starkeepDirWith(INSTALLED_CONFIG),
      switchStubs([], ALLOWED, async () => {
        throw new Error(
          "creating Cost And Usage Report Definition (sktest-billing): operation error Cost and " +
            "Usage Report Service: PutReportDefinition, https response error StatusCode: 400, " +
            "AccessDeniedException: User is not authorized to perform: cur:PutReportDefinition " +
            "with an explicit deny in a service control policy",
        );
      }) as never,
    );
    await expect(installCloudDataServerOp(t.ctx, { costReport: "on" }, t.emit)).rejects.toEqual(
      expect.objectContaining({
        code: "COST_REPORT_DENIED",
        message: "This AWS account does not allow cost reports.",
      }),
    );
  });

  it("passes other install failures through unchanged", async () => {
    const t = testContext(
      starkeepDirWith(INSTALLED_CONFIG),
      switchStubs([], ALLOWED, async () => {
        throw new Error("pulumi up failed");
      }) as never,
    );
    await expect(installCloudDataServerOp(t.ctx, { costReport: "on" }, t.emit)).rejects.toThrow(
      "pulumi up failed",
    );
  });

  it("reports INVALID_INPUT for a request other than on or off", async () => {
    const calls: string[] = [];
    const t = testContext(starkeepDirWith(INSTALLED_CONFIG), switchStubs(calls, ALLOWED) as never);
    await expect(
      installCloudDataServerOp(t.ctx, { costReport: "yes" as never }, t.emit),
    ).rejects.toEqual(withCode("INVALID_INPUT"));
    expect(calls).toEqual([]);
  });
});

describe("installCloudDataServerOp: backups (STA-309)", () => {
  it("sets up daily backups kept 30 days on a new cloud, and names them in the summary (CLOUD-SETUP-240)", async () => {
    const dir = starkeepDirWith(BOOTSTRAPPED);
    const world = fakeBackupWorld({ plan: null, selection: false });
    const t = testContext(dir, { ...stubs([]), backupClient: fakeBackupClient(world) } as never);
    const result = await installCloudDataServerOp(t.ctx, {}, t.emit);
    expect(t.progress()).toContain("Backups: daily, kept 30 days.");
    expect(result.backups).toMatchObject({ created: true, line: "Backups: daily, kept 30 days." });
    expect(world.inputs.CreateBackupSelection?.[0]).toMatchObject({
      BackupSelection: { SelectionName: "sktest-database" },
    });
  });

  it("keeps the saved settings on a redeploy, off included (CLOUD-SETUP-242)", async () => {
    const dir = starkeepDirWith(BOOTSTRAPPED);
    const world = fakeBackupWorld({
      plan: {
        id: "plan-1",
        schedule: "cron(0 5 ? * SUN *)",
        keepDays: 90,
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
      selection: false,
    });
    const t = testContext(dir, { ...stubs([]), backupClient: fakeBackupClient(world) } as never);
    const result = await installCloudDataServerOp(t.ctx, {}, t.emit);
    expect(result.backups).toMatchObject({ created: false, line: "Backups: off." });
    expect(world.calls).not.toContain("UpdateBackupPlan");
    expect(world.calls).not.toContain("CreateBackupSelection");
  });

  it("says backups are not set up, with the bootstrap update, and still succeeds on an older bootstrap (BACKUP-004)", async () => {
    const dir = starkeepDirWith(BOOTSTRAPPED);
    const t = testContext(dir, {
      ...stubs([]),
      backupClient: fakeBackupClient(fakeBackupWorld({ deny: true })),
    } as never);
    const result = await installCloudDataServerOp(t.ctx, {}, t.emit);
    expect(t.progress()).toContain(
      "Backups: not set up. Run `starkeep update --platform --bootstrap` to set them up.",
    );
    expect(result.backups?.created).toBe(false);
  });

  it("fails after the install when backups could not be set up for another reason", async () => {
    const dir = starkeepDirWith(BOOTSTRAPPED);
    const t = testContext(dir, {
      ...stubs([]),
      backupClient: {
        send: async () => {
          throw Object.assign(new Error("Internal failure"), {
            name: "ServiceUnavailableException",
          });
        },
      },
    } as never);
    await expect(installCloudDataServerOp(t.ctx, {}, t.emit)).rejects.toEqual(
      expect.objectContaining({
        code: "INSTALL_FAILED",
        message: expect.stringContaining(
          "The cloud data server is installed, but backups were not set up: Internal failure",
        ),
      }),
    );
    expect(readConfigIn(dir)).toMatchObject({ auroraEndpoint: "new.dsql.us-east-1.on.aws" });
  });
});

describe("installCloudDataServerOp: the cloud database's migrations (STA-295)", () => {
  function migrating(
    seen: CloudDataServerInstallConfig[],
    behave: (config: CloudDataServerInstallConfig) => void = () => {},
  ) {
    return {
      ...stubs([]),
      installCloudDataServer: async (config: CloudDataServerInstallConfig) => {
        seen.push(config);
        behave(config);
        return OUTPUTS;
      },
    };
  }

  it("aims the migrations at the recorded cluster, and never allows a breaking one unless asked", async () => {
    const seen: CloudDataServerInstallConfig[] = [];
    const t = testContext(
      starkeepDirWith({ ...INSTALLED_CONFIG, auroraEndpoint: "old.dsql.us-east-1.on.aws" }),
      migrating(seen) as never,
    );
    await installCloudDataServerOp(t.ctx, {}, t.emit);
    expect(seen[0]?.existingAuroraHostname).toBe("old.dsql.us-east-1.on.aws");
    expect(seen[0]?.migrate?.allowBreaking).toBe(false);

    const first: CloudDataServerInstallConfig[] = [];
    const fresh = testContext(starkeepDirWith(BOOTSTRAPPED), migrating(first) as never);
    await installCloudDataServerOp(
      fresh.ctx,
      { allowBreaking: true, objectsMoved: ["0002_common_data"] },
      fresh.emit,
    );
    expect(first[0]?.existingAuroraHostname).toBeUndefined();
    expect(first[0]?.migrate?.allowBreaking).toBe(true);
    expect(first[0]?.migrate?.objectsMoved).toEqual(["0002_common_data"]);
    expect(seen[0]?.migrate?.objectsMoved).toBeUndefined();
  });

  it("shows the migrations' lines as progress (CLOUD-SETUP-211)", async () => {
    const t = testContext(
      starkeepDirWith(INSTALLED_CONFIG),
      migrating([], (config) =>
        config.migrate?.onEvent?.({
          type: "line",
          message: "Cloud database: upgraded 0001_baseline → 0002_keys.",
        }),
      ) as never,
    );
    await installCloudDataServerOp(t.ctx, {}, t.emit);
    expect(t.progress()).toContain("Cloud database: upgraded 0001_baseline → 0002_keys.");
  });

  it("announces the redeploy after the cloud database's line (CLOUD-SETUP-211)", async () => {
    const redeploy = "Redeploying the cloud data server. This takes 10 to 20 minutes.";
    const t = testContext(
      starkeepDirWith(INSTALLED_CONFIG),
      migrating([], (config) => {
        config.migrate?.onEvent?.({
          type: "line",
          message: "Cloud database: upgraded 0001_baseline → 0002_keys.",
        });
        config.onDatabaseChecked?.();
      }) as never,
    );
    await installCloudDataServerOp(t.ctx, { redeployLine: redeploy }, t.emit);
    const progress = t.progress();
    const upgraded = progress.indexOf("Cloud database: upgraded 0001_baseline → 0002_keys.");
    expect(upgraded).toBeGreaterThan(-1);
    expect(progress.indexOf(redeploy)).toBeGreaterThan(upgraded);
  });

  it("refuses a pending breaking migration with the update command, and records no outputs (CLOUD-SETUP-218)", async () => {
    const t = testContext(
      starkeepDirWith({ ...INSTALLED_CONFIG, auroraEndpoint: "old.dsql.us-east-1.on.aws" }),
      migrating([], () => {
        throw new MigrationError("NEEDS_CONFIRMATION", NEEDS_UPDATE_COMMAND_MESSAGE);
      }) as never,
    );
    await expect(installCloudDataServerOp(t.ctx, {}, t.emit)).rejects.toMatchObject({
      code: "REFUSED",
      message: "This update changes stored data. Run `starkeep update --platform`.",
    });
    expect(readConfigIn(t.ctx.starkeepDir)).toMatchObject({
      auroraEndpoint: "old.dsql.us-east-1.on.aws",
      apiGatewayUrl: INSTALLED_CONFIG.apiGatewayUrl,
    });
  });

  it("reports a failed migration as a failed install (CLOUD-SETUP-216)", async () => {
    const t = testContext(
      starkeepDirWith(INSTALLED_CONFIG),
      migrating([], () => {
        throw new MigrationError("FAILED", "Upgrade 0002_keys failed: boom.", "0002_keys");
      }) as never,
    );
    await expect(installCloudDataServerOp(t.ctx, {}, t.emit)).rejects.toMatchObject({
      code: "INSTALL_FAILED",
      message: "Upgrade 0002_keys failed: boom.",
    });
  });
});
