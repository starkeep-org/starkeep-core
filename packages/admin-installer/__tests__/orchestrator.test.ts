/**
 * Install/uninstall state machine with every step implementation faked and an
 * in-memory step ledger standing in for the DSQL registry. Asserts the
 * contract the resume logic depends on: steps recorded pending→done in order,
 * a failed step recorded with its error, and completed steps skipped on
 * re-drive.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface LedgerEntry {
  appId: string;
  operation: string;
  step: string;
  status: string;
  error?: string;
}

const ledger: LedgerEntry[] = [];
// Every record ever written, in order. Unlike `ledger`, clearing a ledger
// leaves this untouched, so tests can still read the order a run took.
const history: LedgerEntry[] = [];

function forgetSteps(appId: string, operation?: string) {
  for (let i = ledger.length - 1; i >= 0; i--) {
    const entry = ledger[i]!;
    if (entry.appId !== appId) continue;
    if (operation === undefined || entry.operation === operation) ledger.splice(i, 1);
  }
}

const fakeRegistry = {
  async recordStep(appId: string, operation: string, step: string, status: string, error?: string) {
    ledger.push({ appId, operation, step, status, error });
    history.push({ appId, operation, step, status, error });
  },
  async getCompletedSteps(appId: string, operation: string) {
    // Like the DSQL upsert, a step's last record is the one that counts.
    const last = new Map(
      ledger
        .filter((e) => e.appId === appId && e.operation === operation)
        .map((e) => [e.step, e.status]),
    );
    return new Set([...last].filter(([, status]) => status === "done").map(([step]) => step));
  },
  registerApp: vi.fn(async (..._args: unknown[]) => {}),
  // Like the DSQL registry, deleting the entry forgets the app's steps.
  deleteAppRegistryEntry: vi.fn(async (appId: string) => forgetSteps(appId)),
  removeSurfaces: vi.fn(async () => {}),
  clearSteps: vi.fn(async (appId: string, operation?: string) => forgetSteps(appId, operation)),
  listInstalledApps: vi.fn(async () => []),
  // The manifest the last install recorded; null means never installed.
  storedManifest: vi.fn(async (): Promise<AppManifest | null> => null),
  listRetainedAppData: vi.fn(async (): Promise<unknown[]> => []),
  cloudTables: vi.fn(async () => ({
    tableCount: 40,
    appTables: [] as Array<{ name: string; writers: string[] }>,
    appIds: [] as string[],
    upgrades: [] as string[],
  })),
  storedTables: vi.fn(async (): Promise<StoredTable[]> => []),
  recordAddressChoice: vi.fn(async () => {}),
  recordOwnAddress: vi.fn(async () => {}),
  ownAddressRows: vi.fn(async (): Promise<OwnAddressRow[]> => []),
  close: vi.fn(async () => {}),
};

/**
 * CloudFront's function API, as the installer writes the edge's address map
 * (STA-409). `sessions` counts the clients the installer opened; `denials`
 * says how many calls still answer AccessDenied, as calls do while IAM
 * propagates a temp policy attached a moment before (STA-297).
 */
const edge = { cf: new FakeCloudFront("starkeep"), sessions: 0, denials: 0 };

vi.mock("../src/registry", () => ({
  createDsqlRegistry: () => fakeRegistry,
}));

vi.mock("../src/session", () => ({
  roleChain: vi.fn(async () => ({ accessKeyId: "AK", secretAccessKey: "SK" })),
}));

vi.mock("../src/iam", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/iam")>();
  return {
    ...real,
    createAppRole: vi.fn(async () => "arn:fake"),
    appRoleId: vi.fn(async () => "AROANEW"),
    createAppExecRole: vi.fn(async () => "arn:fake-exec"),
    attachTempInstallInfraPolicy: vi.fn(async () => {}),
    detachTempInstallInfraPolicy: vi.fn(async () => {}),
    attachTempUninstallInfraPolicy: vi.fn(async () => {}),
    detachTempUninstallInfraPolicy: vi.fn(async () => {}),
    attachTempInstallDdlPolicy: vi.fn(async () => {}),
    detachTempInstallDdlPolicy: vi.fn(async () => {}),
    deleteAppRoleWithPolicies: vi.fn(async () => {}),
    deleteAppExecRoleWithPolicies: vi.fn(async () => {}),
  };
});

vi.mock("../src/app-creds", () => ({
  appCredsParameterName: (p: string, a: string) => `/${p}/app-creds/${a}`,
  ensureAppCredsParameter: vi.fn(async () => true),
  deleteAppCredsParameter: vi.fn(async () => {}),
  deleteAppVault: vi.fn(async () => 0),
}));

vi.mock("../src/dsql-ddl", () => ({
  runAppInstallDdl: vi.fn(async () => {}),
  ensureAppSignIn: vi.fn(async () => {}),
  runAppUninstallDdl: vi.fn(async () => {}),
}));

vi.mock("../src/s3", () => ({
  putAppKeepFile: vi.fn(async () => {}),
  uploadAppBundle: vi.fn(async () => {}),
  deleteAppFilesObjects: vi.fn(async () => {}),
  deleteAppArtifactsObjects: vi.fn(async () => {}),
}));

vi.mock("../src/static-assets", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/static-assets")>();
  return {
    ...real,
    uploadStaticAssets: vi.fn(async () => {}),
    deleteStaticAssets: vi.fn(async () => {}),
    deletePublicSiteFiles: vi.fn(async () => {}),
    deleteBuildFiles: vi.fn(async () => {}),
  };
});

vi.mock("../src/app-sign-in-clients", () => ({
  setMobileAppCallback: vi.fn(async () => {}),
}));

vi.mock("@aws-sdk/client-cloudfront", async (importOriginal) => {
  const real = await importOriginal<typeof import("@aws-sdk/client-cloudfront")>();
  return {
    ...real,
    CloudFrontClient: class {
      constructor() {
        edge.sessions++;
      }
      send(command: unknown) {
        if (edge.denials > 0) {
          edge.denials -= 1;
          return Promise.reject(
            Object.assign(
              new Error("install-infra-role is not authorized to perform: cloudfront:GetFunction"),
              { name: "AccessDenied" },
            ),
          );
        }
        return edge.cf.send(command);
      }
    },
  };
});

vi.mock("../src/compute-stack", () => ({
  installComputeStack: vi.fn(async () => ({ outputs: {} })),
  uninstallComputeStack: vi.fn(async () => {}),
}));

import { installApp, uninstallApp, type InstallerConfig } from "../src/orchestrator";
import { sourceFingerprint } from "../src/app-discovery";
import {
  createAppRole,
  createAppExecRole,
  deleteAppExecRoleWithPolicies,
  deleteAppRoleWithPolicies,
  attachTempInstallInfraPolicy,
  detachTempInstallInfraPolicy,
  detachTempUninstallInfraPolicy,
  attachTempInstallDdlPolicy,
  detachTempInstallDdlPolicy,
} from "../src/iam";
import { deleteAppCredsParameter, deleteAppVault, ensureAppCredsParameter } from "../src/app-creds";
import { ensureAppSignIn, runAppInstallDdl, runAppUninstallDdl } from "../src/dsql-ddl";
import {
  deleteAppArtifactsObjects,
  deleteAppFilesObjects,
  putAppKeepFile,
  uploadAppBundle,
} from "../src/s3";
import { roleChain } from "../src/session";
import { FakeCloudFront } from "./helpers/fake-cloudfront";
import type { OwnAddressRow } from "../src/registry";
import { installComputeStack, uninstallComputeStack } from "../src/compute-stack";
import { setMobileAppCallback } from "../src/app-sign-in-clients";
import { validateManifest, type AppManifest } from "@starkeep/admin-manifest";
import type { StoredTable } from "@starkeep/admin-manifest/table-changes";
import { readFileSync as rf } from "node:fs";
import { strToU8, zipSync } from "fflate";
import {
  deleteBuildFiles,
  deletePublicSiteFiles,
  deleteStaticAssets,
  uploadStaticAssets,
} from "../src/static-assets";
import { fileURLToPath } from "node:url";

const photosManifest: AppManifest = validateManifest(
  JSON.parse(
    rf(
      fileURLToPath(
        new URL("../../admin-manifest/__tests__/fixtures/photos.manifest.json", import.meta.url),
      ),
      "utf8",
    ),
  ),
).manifest!;

/** Photos with a mobile build. */
const mobileManifest: AppManifest = {
  ...photosManifest,
  mobile: {
    android: {
      package: "app.starkeep.photos",
      signingCertSha256: ["a".repeat(64)],
      callbackScheme: "starkeep-photos",
    },
  },
};
const mobileSignIn = { userPoolId: "us-east-1_pool", mobileAppsClientId: "mobile1" };

const config: InstallerConfig = {
  stackPrefix: "starkeep",
  region: "us-east-1",
  accountId: "111122223333",
  dsqlHostname: "fake.dsql",
  filesBucket: "starkeep-files-x",
  artifactsBucket: "starkeep-artifacts-x",
  pulumiStateBucket: "starkeep-pulumi-state-x",
  apiGatewayId: "api123",
  apiGatewayExecutionArn: "arn:aws:execute-api:us-east-1:111122223333:api123",
  authorizerId: "auth123",
  apiGatewayUrl: "https://api.example.com",
  permissionsBoundaryArn: "arn:boundary",
  foundationalPermissionsBoundaryArn: "arn:boundary-foundational",
  userDataOwnerPermissionsBoundaryArn: "arn:boundary-udo",
  managerRoleArn: "arn:manager",
  installDdlRoleArn: "arn:install-ddl",
  installInfraRoleArn: "arn:install-infra",
};

const registryCredentials = { accessKeyId: "AK", secretAccessKey: "SK" };

/**
 * Asserts that every call of a served-file deletion got an opener that assumes
 * install-infra anew on each call, with one attempt per hop. The deletions run
 * seconds after a temp policy's attach and retry on a new session (STA-312).
 */
async function expectInstallInfraOpeners(deletion: { mock: { calls: unknown[][] } }) {
  const openers = deletion.mock.calls.map((call) => call[3] as () => Promise<unknown>);
  expect(openers.length).toBeGreaterThan(0);
  for (const open of openers) {
    vi.mocked(roleChain).mockClear();
    await open();
    await open();
    expect(vi.mocked(roleChain).mock.calls).toEqual([
      [["arn:manager", "arn:install-infra"], { assumeAttempts: 1 }],
      [["arn:manager", "arn:install-infra"], { assumeAttempts: 1 }],
    ]);
  }
}

/** Photos as a public site with no compute. */
const siteOnlyManifest: AppManifest = {
  ...photosManifest,
  infraRequirements: {
    ...photosManifest.infraRequirements,
    compute: { enabled: false, handlers: [] },
    publicSite: { bundleDir: "site" },
  },
};
const siteBundle = () => Buffer.from(zipSync({ "site/index.html": new Uint8Array([1]) }));

/** Drive `run` to its end while a store retry waits out its backoff. */
async function withRetryBackoff<T>(run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers();
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const result = run();
    result.catch(() => {});
    await vi.runAllTimersAsync();
    return await result;
  } finally {
    log.mockRestore();
    vi.useRealTimers();
  }
}

let dataDir: string;

beforeEach(() => {
  ledger.length = 0;
  history.length = 0;
  edge.cf = new FakeCloudFront("starkeep");
  edge.sessions = 0;
  edge.denials = 0;
  fakeRegistry.ownAddressRows.mockImplementation(async () => []);
  vi.clearAllMocks();
  // An empty Starkeep directory: no data.db, no creds files. A cloud install
  // must need nothing from a local install and write nothing beside one.
  dataDir = mkdtempSync(join(tmpdir(), "orchestrator-test-"));
  process.env.STARKEEP_DIR = dataDir;
  return () => {
    rmSync(dataDir, { recursive: true, force: true });
    delete process.env.STARKEEP_DIR;
  };
});

function doneSteps(operation: string): string[] {
  // Distinct steps that reached "done", in first-completion order. Dedup
  // matters because alwaysRun steps (e.g. put_app_creds_parameter) re-record
  // "done" on every drive, so a resumed install legitimately logs them twice.
  const seen = new Set<string>();
  const out: string[] = [];
  for (const e of history) {
    if (e.operation === operation && e.status === "done" && !seen.has(e.step)) {
      seen.add(e.step);
      out.push(e.step);
    }
  }
  return out;
}

const INSTALL_STEPS_WITH_COMPUTE = [
  "put_app_creds_parameter",
  "create_iam_role",
  "create_iam_exec_role",
  "attach_temp_install_ddl_policy",
  "run_dsql_ddl",
  "detach_temp_install_ddl_policy",
  "put_s3_keep_file",
  "attach_temp_install_infra_policy",
  "upload_bundle",
  "install_compute_stack",
  "delete_static_assets",
  "register_app",
  "detach_temp_install_infra_policy",
];

describe("install", () => {
  it("changes nothing when the cloud database has too little room for the app's tables (APP-DATA-163)", async () => {
    fakeRegistry.cloudTables.mockResolvedValueOnce({
      tableCount: 999,
      appTables: [],
      appIds: ["photos"],
      upgrades: [],
    });
    await expect(
      installApp({
        appId: "photos",
        manifest: photosManifest,
        zipBuffer: Buffer.from(zipSync({ "index.mjs": new Uint8Array([1]) })),
        version: "0.1.0",
        config,
        registryCredentials,
      }),
    ).rejects.toThrow(/^The cloud database has room for 1 more table, and photos needs \d+\. /);
    expect(history).toEqual([]);
    expect(fakeRegistry.clearSteps).not.toHaveBeenCalled();
    expect(runAppInstallDdl).not.toHaveBeenCalled();
  });

  it("[APP-LIFE-751] changes nothing when a stored table cannot follow the app's new version", async () => {
    fakeRegistry.storedTables.mockResolvedValueOnce([
      {
        name: "albums",
        shared: false,
        columns: [
          { name: "id", type: "text", notNull: true, primaryKey: true },
          { name: "title", type: "text" },
        ],
      },
    ]);
    const columns = [
      { name: "id", type: "text" as const, notNull: true, primaryKey: true },
      { name: "title", type: "integer" as const, notNull: false, primaryKey: false },
    ];
    const manifest: AppManifest = {
      ...photosManifest,
      infraRequirements: {
        ...photosManifest.infraRequirements,
        appSpecificSyncable: { tables: [{ name: "albums", columns, indexes: [] }], files: false },
      },
    };
    await expect(
      installApp({
        appId: "photos",
        manifest,
        zipBuffer: Buffer.from("zip"),
        version: "0.2.0",
        config,
        registryCredentials,
      }),
    ).rejects.toThrow('cannot change the type of "title" in "albums" from text to integer');
    expect(fakeRegistry.storedTables).toHaveBeenLastCalledWith("photos");
    expect(history).toEqual([]);
    expect(fakeRegistry.clearSteps).not.toHaveBeenCalled();
    expect(runAppInstallDdl).not.toHaveBeenCalled();
  });

  it("[APP-LIFE-755] refuses a later version without a field, and takes a step back without it", async () => {
    const column = (name: string, key = false) => ({
      name,
      type: "text" as const,
      notNull: key,
      primaryKey: key,
    });
    const at = (version: string, ...columns: object[]) =>
      ({
        ...photosManifest,
        version,
        infraRequirements: {
          ...photosManifest.infraRequirements,
          appSpecificSyncable: { tables: [{ name: "albums", columns, indexes: [] }], files: false },
        },
      }) as AppManifest;
    const columns = [column("id", true), column("title")];
    const install = (version: string) => {
      fakeRegistry.storedTables.mockResolvedValueOnce([{ name: "albums", shared: false, columns }]);
      fakeRegistry.storedManifest.mockResolvedValueOnce(at("0.2.0", ...columns));
      return installApp({
        appId: "photos",
        manifest: at(version, column("id", true)),
        zipBuffer: Buffer.from(zipSync({ "index.mjs": new Uint8Array([1]) })),
        version,
        config,
        registryCredentials,
      });
    };
    await expect(install("0.10.0")).rejects.toThrow(
      'cannot leave out the field "title" of "albums"',
    );
    expect(history).toEqual([]);
    expect(runAppInstallDdl).not.toHaveBeenCalled();
    await install("0.1.0");
    expect(runAppInstallDdl).toHaveBeenCalled();
  });

  it("hands an app's shared tables to the database step, and changes nothing before the upgrades that they need (STA-463)", async () => {
    const results = {
      name: "results",
      columns: [{ name: "id", type: "text" as const, notNull: true, primaryKey: true }],
      indexes: [],
      changeBy: "author" as const,
    };
    const manifest: AppManifest = {
      ...photosManifest,
      infraRequirements: {
        ...photosManifest.infraRequirements,
        appSharedData: { tables: [results], files: "everyone" },
      },
    };
    const install = () =>
      installApp({
        appId: "photos",
        manifest,
        zipBuffer: Buffer.from("zip"),
        version: "0.1.0",
        config,
        registryCredentials,
      });
    await expect(install()).rejects.toThrow("Run `starkeep update --platform`");
    expect(history).toEqual([]);
    expect(fakeRegistry.clearSteps).not.toHaveBeenCalled();

    const ready = await fakeRegistry.cloudTables();
    fakeRegistry.cloudTables.mockResolvedValueOnce({
      ...ready,
      upgrades: ["0006_field_hlcs", "0009_account_names", "0010_app_shared_data"],
    });
    await install();
    expect(vi.mocked(runAppInstallDdl).mock.calls.at(-1)?.slice(-3)).toEqual([
      [results],
      true,
      false,
    ]);
  });

  it("stores the page of the public links with the manifest, after the page's files are up, once the database has the upgrade", async () => {
    const manifest: AppManifest = {
      ...photosManifest,
      infraRequirements: {
        ...photosManifest.infraRequirements,
        publicSharing: true,
        publicLinkPage: "page.html",
      },
    };
    const page = `<html><head><title>Photos</title><script src="/a.js"></script></head></html>`;
    const install = (body: string) =>
      installApp({
        appId: "photos",
        manifest,
        zipBuffer: Buffer.from(zipSync({ "page.html": strToU8(body) })),
        version: "0.1.0",
        config,
        registryCredentials,
      });

    await expect(install(page.replace(' src="/a.js"', ""))).rejects.toThrow("inline script");
    expect(history).toEqual([]);

    await install(page);
    expect(fakeRegistry.registerApp.mock.lastCall).toHaveLength(5);

    const ready = await fakeRegistry.cloudTables();
    fakeRegistry.cloudTables.mockResolvedValueOnce({
      ...ready,
      upgrades: ["0012_public_link_page"],
    });
    await install(page);
    expect(fakeRegistry.registerApp.mock.lastCall?.at(5)).toBe(page);
    const steps = doneSteps("install");
    expect(steps.lastIndexOf("register_app")).toBeGreaterThan(
      steps.lastIndexOf("install_compute_stack"),
    );
  });

  it("drives every step pending→done in order and returns the role + receipt", async () => {
    const result = await installApp({
      appId: "photos",
      manifest: photosManifest,
      zipBuffer: Buffer.from("zip"),
      version: "0.1.0",
      config,
      registryCredentials,
    });
    expect(result.appRoleArn).toBe("arn:aws:iam::111122223333:role/starkeep-app-photos-role");
    expect(result.receipt).toEqual({ outputs: {} });
    expect(doneSteps("install")).toEqual(INSTALL_STEPS_WITH_COMPUTE);
    // every done is preceded by its pending
    for (const step of INSTALL_STEPS_WITH_COMPUTE) {
      const entries = ledger.filter((e) => e.step === step).map((e) => e.status);
      expect(entries, step).toEqual(["pending", "done"]);
    }
    expect(fakeRegistry.registerApp).toHaveBeenCalledWith(
      photosManifest,
      "photos",
      ["web"],
      null,
      null,
    );
    expect(fakeRegistry.close).toHaveBeenCalled();
  });

  // A cloud install once required a local install first, to mirror the local
  // registry's secret: the desktop's sync supervisor signed cloud requests with
  // it. The supervisor now presents the device token, so the cloud install
  // creates its own secret and touches nothing under STARKEEP_DIR.
  it("creates the HMAC secret in SSM with no local install, and writes nothing locally", async () => {
    await installApp({
      appId: "photos",
      manifest: photosManifest,
      zipBuffer: Buffer.from("zip"),
      version: "0.1.0",
      config,
      registryCredentials,
    });

    expect(vi.mocked(ensureAppCredsParameter)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ensureAppCredsParameter)).toHaveBeenCalledWith(
      expect.objectContaining({ appId: "photos", stackPrefix: "starkeep", region: "us-east-1" }),
    );
    expect(readdirSync(dataDir)).toEqual([]);
  });

  // STA-337. The check needs the rights that the detach takes away.
  it("ends the database step only once the app's own role signed in, on a new session per call (APP-LIFE-511)", async () => {
    const appRole = "arn:aws:iam::111122223333:role/starkeep-app-photos-role";
    const install = () =>
      installApp({
        appId: "photos",
        manifest: photosManifest,
        zipBuffer: Buffer.from("zip"),
        version: "0.1.0",
        config,
        registryCredentials,
      });
    vi.mocked(ensureAppSignIn).mockRejectedValueOnce(new Error("still refuses the sign-in"));
    await expect(install()).rejects.toThrow("still refuses the sign-in");
    expect(vi.mocked(detachTempInstallDdlPolicy)).not.toHaveBeenCalled();
    expect(vi.mocked(installComputeStack)).not.toHaveBeenCalled();

    vi.mocked(roleChain).mockClear();
    vi.mocked(ensureAppSignIn).mockImplementationOnce(async (_opts, appId, role) => {
      expect(appId).toBe("photos");
      expect(role.roleId).toBe("AROANEW");
      expect(vi.mocked(runAppInstallDdl)).toHaveBeenCalledTimes(2);
      await role.open();
      await role.open();
      expect(vi.mocked(roleChain).mock.calls.filter(([arns]) => arns.at(-1) === appRole)).toEqual(
        Array(2).fill([["arn:manager", appRole], { assumeAttempts: 1 }]),
      );
    });
    await install();
    expect(vi.mocked(ensureAppSignIn)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(detachTempInstallDdlPolicy)).toHaveBeenCalledTimes(1);
  });

  // STA-307: a reinstall creates the app's role again under the name the
  // uninstall deleted, and a session minted then can stay refused. The
  // keep-file write therefore gets an opener that assumes the role on each
  // call, one attempt per hop inside the write's own retry budget.
  it("hands the keep-file write an opener that assumes the app's role once per hop on each call (APP-LIFE-318)", async () => {
    vi.mocked(putAppKeepFile).mockImplementationOnce(
      async (_prefix, _appId, _bucket, _region, open) => {
        await open();
        await open();
      },
    );
    await installApp({
      appId: "photos",
      manifest: photosManifest,
      zipBuffer: Buffer.from("zip"),
      version: "0.1.0",
      config,
      registryCredentials,
    });
    const appRole = "arn:aws:iam::111122223333:role/starkeep-app-photos-role";
    const appAssumes = vi.mocked(roleChain).mock.calls.filter(([arns]) => arns.at(-1) === appRole);
    expect(appAssumes).toEqual([
      [["arn:manager", appRole], { assumeAttempts: 1 }],
      [["arn:manager", appRole], { assumeAttempts: 1 }],
    ]);
  });

  it("records a mid-run failure and resumes from the failed step on re-drive", async () => {
    vi.mocked(putAppKeepFile).mockRejectedValueOnce(new Error("S3 hiccup"));
    await expect(
      installApp({
        appId: "photos",
        manifest: photosManifest,
        zipBuffer: Buffer.from("zip"),
        version: "0.1.0",
        config,
        registryCredentials,
      }),
    ).rejects.toThrow("S3 hiccup");
    const failed = ledger.find((e) => e.status === "failed");
    expect(failed).toMatchObject({ step: "put_s3_keep_file", error: "S3 hiccup" });
    // Everything up to but not including the step that threw.
    expect(doneSteps("install")).toEqual(
      INSTALL_STEPS_WITH_COMPUTE.slice(0, INSTALL_STEPS_WITH_COMPUTE.indexOf("put_s3_keep_file")),
    );

    // Re-drive: previously completed steps are skipped, the rest run.
    await installApp({
      appId: "photos",
      manifest: photosManifest,
      zipBuffer: Buffer.from("zip"),
      version: "0.1.0",
      config,
      registryCredentials,
    });
    expect(vi.mocked(createAppExecRole)).toHaveBeenCalledTimes(1);
    // put_app_creds_parameter and create_iam_role are alwaysRun steps (the
    // create-only put recreates a deleted secret; the role's policies are
    // rewritten), so they run on every drive — once per drive here, unlike
    // createAppExecRole which is skipped once recorded done.
    expect(vi.mocked(ensureAppCredsParameter)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(createAppRole)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(putAppKeepFile)).toHaveBeenCalledTimes(2);
    expect(doneSteps("install")).toEqual(INSTALL_STEPS_WITH_COMPUTE);
  });

  // Regression: "Redeploy" must actually redeploy. upload_bundle and
  // install_compute_stack are the steps that push new Lambda code + gateway
  // routes; the first install records them "done", and without alwaysRun every
  // later redeploy silently skipped them — the app never updated no matter how
  // many times Redeploy was clicked. They must re-run on every drive (both are
  // idempotent: the bundle upload overwrites the same S3 key, and Pulumi up is a
  // no-op when nothing changed / updates the Lambda when the bundleHash does).
  it("re-runs upload_bundle and install_compute_stack on a redeploy of a fully-installed app", async () => {
    const drive = () =>
      installApp({
        appId: "photos",
        manifest: photosManifest,
        zipBuffer: Buffer.from("zip"),
        version: "0.1.0",
        config,
        registryCredentials,
      });

    await drive(); // first install records every step "done"
    expect(doneSteps("install")).toEqual(INSTALL_STEPS_WITH_COMPUTE);

    await drive(); // redeploy: every step is already recorded "done"

    // The two reconcile steps run again on the redeploy...
    expect(vi.mocked(uploadAppBundle)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(installComputeStack)).toHaveBeenCalledTimes(2);
    // ...and so do the install-infra temp-policy attach/detach: the policy is
    // torn down at the end of every run, so a redeploy that skipped re-attaching
    // it (because the ledger had the step "done") would run the alwaysRun
    // upload_bundle + install_compute_stack above under install-infra with no
    // grant → S3/Pulumi AccessDenied. They must re-attach and re-detach.
    expect(vi.mocked(attachTempInstallInfraPolicy)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(detachTempInstallInfraPolicy)).toHaveBeenCalledTimes(2);
    // ...while a normal one-shot step (create_iam_exec_role) stays skipped —
    // proving the ledger genuinely skips non-alwaysRun "done" steps, so the
    // counts above reflect alwaysRun and not a harness that never skips anything.
    expect(vi.mocked(createAppExecRole)).toHaveBeenCalledTimes(1);
    // Both re-runs also re-record "done" in the ledger (pending→done again).
    expect(
      ledger.filter((e) => e.step === "install_compute_stack" && e.status === "done"),
    ).toHaveLength(2);
  });

  // Regression: a redeploy must apply the manifest's schema. The first install
  // records run_dsql_ddl "done", and without alwaysRun no redeploy ever created
  // a table added later — the bytes-watermark table never reached Drive's
  // schema on 2026-10-15. Compute-less, like Drive, whose redeploy is the
  // second pass of a cloud data server redeploy.
  it("re-runs the DSQL DDL, with its temp policy, on a redeploy of a fully-installed app", async () => {
    const manifest: AppManifest = {
      ...photosManifest,
      infraRequirements: {
        ...photosManifest.infraRequirements,
        compute: { enabled: false, handlers: [] },
      },
    };
    const drive = () =>
      installApp({ appId: "photos", manifest, version: "0.1.0", config, registryCredentials });

    await drive();
    await drive();

    expect(vi.mocked(runAppInstallDdl)).toHaveBeenCalledTimes(2);
    // The detach at the end of every run removes the grant the DDL needs, so
    // the attach must run again too, and the detach with it.
    expect(vi.mocked(attachTempInstallDdlPolicy)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(detachTempInstallDdlPolicy)).toHaveBeenCalledTimes(2);
    const order = ledger
      .filter((e) => e.status === "done" && e.step.includes("ddl"))
      .map((e) => e.step);
    expect(order).toEqual([
      "attach_temp_install_ddl_policy",
      "run_dsql_ddl",
      "detach_temp_install_ddl_policy",
      "attach_temp_install_ddl_policy",
      "run_dsql_ddl",
      "detach_temp_install_ddl_policy",
    ]);
    expect(vi.mocked(createAppRole)).toHaveBeenCalledTimes(2);
  });

  it("rejects reserved app ids before recording any step, unless explicitly allowed", async () => {
    await expect(
      installApp({
        appId: "starkeep-drive",
        manifest: photosManifest,
        version: "0.1.0",
        config,
        registryCredentials,
      }),
    ).rejects.toThrow(/reserved for a built-in app/);
    expect(ledger).toEqual([]);

    await installApp({
      appId: "starkeep-drive",
      manifest: {
        ...photosManifest,
        infraRequirements: {
          ...photosManifest.infraRequirements,
          compute: { enabled: false, handlers: [] },
        },
      },
      version: "0.1.0",
      config,
      registryCredentials,
      allowReservedAppId: true,
    });
    expect(doneSteps("install").length).toBeGreaterThan(0);
    // Drive gets its secret whether or not the local-data-server ever ran: the
    // device branch reads the parameter as "Drive is installed".
    expect(vi.mocked(ensureAppCredsParameter)).toHaveBeenCalledWith(
      expect.objectContaining({ appId: "starkeep-drive" }),
    );
  });

  it("rejects non-cloud-installable app ids", async () => {
    await expect(
      installApp({
        appId: "Bad/Id",
        manifest: photosManifest,
        version: "0.1.0",
        config,
        registryCredentials,
      }),
    ).rejects.toThrow(/not cloud-installable/);
  });

  it("takes no compute or infra step for a manifest with neither compute nor a site", async () => {
    const manifest: AppManifest = {
      ...photosManifest,
      infraRequirements: {
        ...photosManifest.infraRequirements,
        compute: { enabled: false, handlers: [] },
      },
    };
    await installApp({
      appId: "photos",
      manifest,
      version: "0.1.0",
      config,
      registryCredentials,
    });
    expect(doneSteps("install")).toEqual([
      // No create_iam_exec_role: this manifest has no compute, so there is no
      // Lambda for an exec role to be the identity of.
      "put_app_creds_parameter",
      "create_iam_role",
      "attach_temp_install_ddl_policy",
      "run_dsql_ddl",
      "detach_temp_install_ddl_policy",
      "put_s3_keep_file",
      "register_app",
    ]);
    expect(vi.mocked(uploadAppBundle)).not.toHaveBeenCalled();
    expect(vi.mocked(installComputeStack)).not.toHaveBeenCalled();
  });

  it("skips upload_bundle when no zip is provided but compute is enabled", async () => {
    await installApp({
      appId: "photos",
      manifest: photosManifest,
      version: "0.1.0",
      config,
      registryCredentials,
    });
    expect(vi.mocked(uploadAppBundle)).not.toHaveBeenCalled();
    expect(vi.mocked(installComputeStack)).toHaveBeenCalled();
    expect(doneSteps("install")).not.toContain("upload_bundle");
    // An empty upload would retire the live files, so no bundle means no
    // asset step at all.
    expect(doneSteps("install")).not.toContain("upload_static_assets");
  });

  it("refuses a bundle with no files under bundleAssetsDir before any step runs", async () => {
    const handlers = photosManifest.infraRequirements.compute.handlers.map((h, i) =>
      i === 0 ? { ...h, bundleAssetsDir: "assets" } : h,
    );
    const manifest: AppManifest = {
      ...photosManifest,
      infraRequirements: {
        ...photosManifest.infraRequirements,
        compute: { ...photosManifest.infraRequirements.compute, handlers },
      },
    };
    await expect(
      installApp({
        appId: "photos",
        manifest,
        zipBuffer: Buffer.from(zipSync({ "index.mjs": new Uint8Array([1]) })),
        version: "0.1.0",
        config,
        registryCredentials,
      }),
    ).rejects.toThrow(/has no files under assets\//);
    expect(ledger).toEqual([]);
  });

  /** Photos with its first handler's static fields replaced. */
  function photosWithStatic(fields: Record<string, unknown>): AppManifest {
    const handlers = photosManifest.infraRequirements.compute.handlers.map((h, i) =>
      i === 0 ? { ...h, ...fields } : h,
    );
    return {
      ...photosManifest,
      infraRequirements: {
        ...photosManifest.infraRequirements,
        compute: { ...photosManifest.infraRequirements.compute, handlers },
      },
    };
  }
  const usesBucket = () =>
    photosWithStatic({ staticAssetPaths: ["/_immutable/*"], bundleAssetsDir: "assets" });

  /** Where a web install that serves nothing from the bucket must empty it. */
  const expectEmptied = async () => {
    expect(deleteStaticAssets).toHaveBeenCalledWith(
      "photos",
      "starkeep-app-assets-111122223333-us-east-1",
      "us-east-1",
      expect.any(Function),
    );
    await expectInstallInfraOpeners(vi.mocked(deleteStaticAssets));
  };

  it("empties the app's files when the Lambda serves every static file", async () => {
    await installApp({
      appId: "photos",
      manifest: photosWithStatic({
        publicPaths: ["/", "/favicon.ico", "/sign-in", "/api/session/*"],
        staticAssetPaths: ["/favicon.ico"],
        bundleAssetsDir: "assets",
      }),
      zipBuffer: Buffer.from(
        zipSync({ "index.mjs": new Uint8Array([1]), "assets/favicon.ico": new Uint8Array([2]) }),
      ),
      version: "0.1.0",
      config,
      registryCredentials,
    });
    expect(uploadStaticAssets).not.toHaveBeenCalled();
    await expectEmptied();
  });

  it("empties the app's files after the compute stack, whatever the last install recorded", async () => {
    // The registry holds no manifest, as after an install that uploaded files
    // and then failed. The bucket decides, not the registry.
    await installApp({
      appId: "photos",
      manifest: photosManifest,
      zipBuffer: Buffer.from("zip"),
      version: "0.1.0",
      config,
      registryCredentials,
    });
    expect(uploadStaticAssets).not.toHaveBeenCalled();
    await expectEmptied();
    // The old Lambda's shell names those files until the new one replaces it.
    const steps = doneSteps("install");
    expect(steps.indexOf("delete_static_assets")).toBeGreaterThan(
      steps.indexOf("install_compute_stack"),
    );
    expect(steps.indexOf("delete_static_assets")).toBeLessThan(
      steps.indexOf("detach_temp_install_infra_policy"),
    );
  });

  it("empties the app's files again on the next install", async () => {
    // The ledger keeps "done" across installs, so the step must not be
    // skipped as already complete.
    for (let round = 0; round < 2; round++) {
      await installApp({
        appId: "photos",
        manifest: photosManifest,
        zipBuffer: Buffer.from("zip"),
        version: "0.1.0",
        config,
        registryCredentials,
      });
    }
    expect(deleteStaticAssets).toHaveBeenCalledTimes(2);
  });

  it("uploads, and deletes nothing, for an app that still uses the bucket", async () => {
    await installApp({
      appId: "photos",
      manifest: usesBucket(),
      zipBuffer: Buffer.from(
        zipSync({
          "index.mjs": new Uint8Array([1]),
          "assets/_immutable/app.3f2a.js": new Uint8Array([3]),
        }),
      ),
      version: "0.1.0",
      config,
      registryCredentials,
    });
    expect(uploadStaticAssets).toHaveBeenCalledTimes(1);
    expect(deleteStaticAssets).not.toHaveBeenCalled();
  });

  it("uploads the bundle's served files to the app assets bucket", async () => {
    const manifest = usesBucket();
    await installApp({
      appId: "photos",
      manifest,
      zipBuffer: Buffer.from(
        zipSync({
          "index.mjs": new Uint8Array([1]),
          "assets/index.html": new Uint8Array([2]),
          "assets/_immutable/app.3f2a.js": new Uint8Array([3]),
        }),
      ),
      version: "0.1.0",
      config,
      registryCredentials,
    });
    expect(uploadStaticAssets).toHaveBeenCalledTimes(1);
    expect(uploadStaticAssets).toHaveBeenCalledWith(
      "photos",
      "starkeep-app-assets-111122223333-us-east-1",
      [
        expect.objectContaining({
          key: "apps/photos/_immutable/app.3f2a.js",
          contentType: "application/javascript; charset=utf-8",
          cacheControl: "public, max-age=31536000, immutable",
        }),
      ],
      "us-east-1",
      expect.objectContaining({ accessKeyId: expect.any(String) }),
    );
  });

  // SITES-014
  it("installs a site-only app with no exec role, bundle or compute stack", async () => {
    const manifest: AppManifest = {
      ...photosManifest,
      infraRequirements: {
        ...photosManifest.infraRequirements,
        compute: { enabled: false, handlers: [] },
        publicSite: { bundleDir: "site" },
      },
    };
    await installApp({
      appId: "photos",
      manifest,
      zipBuffer: Buffer.from(zipSync({ "site/index.html": new Uint8Array([1]) })),
      version: "0.1.0",
      config,
      registryCredentials,
    });
    expect(doneSteps("install")).toEqual([
      "put_app_creds_parameter",
      "create_iam_role",
      "attach_temp_install_ddl_policy",
      "run_dsql_ddl",
      "detach_temp_install_ddl_policy",
      "put_s3_keep_file",
      "attach_temp_install_infra_policy",
      // Before the upload, so a site that is only half up counts as up.
      "public_site_may_be_up",
      "upload_static_assets",
      "register_app",
      "detach_temp_install_infra_policy",
    ]);
    expect(uploadAppBundle).not.toHaveBeenCalled();
    expect(installComputeStack).not.toHaveBeenCalled();
    expect(uploadStaticAssets).toHaveBeenCalledWith(
      "photos",
      "starkeep-app-assets-111122223333-us-east-1",
      [expect.objectContaining({ key: "sites/photos/index.html" })],
      "us-east-1",
      expect.anything(),
    );
    expect(fakeRegistry.registerApp).toHaveBeenCalledWith(manifest, "photos", ["web"], null, null);
  });

  // SITES-017
  it("refuses a site bundle without index.html before any step", async () => {
    await expect(
      installApp({
        appId: "photos",
        manifest: {
          ...photosManifest,
          infraRequirements: {
            ...photosManifest.infraRequirements,
            compute: { enabled: false, handlers: [] },
            publicSite: { bundleDir: "site" },
          },
        },
        zipBuffer: Buffer.from(zipSync({ "site/about/index.html": new Uint8Array([1]) })),
        version: "0.1.0",
        config,
        registryCredentials,
      }),
    ).rejects.toThrow(/has no index.html/);
    expect(ledger).toEqual([]);
    expect(uploadStaticAssets).not.toHaveBeenCalled();
  });

  /** A manifest that offers the mobile app, the given compute, and perhaps a site. */
  const siteManifest = (fields: { compute: boolean; site: boolean }): AppManifest => ({
    ...mobileManifest,
    infraRequirements: {
      ...mobileManifest.infraRequirements,
      ...(fields.compute ? {} : { compute: { enabled: false, handlers: [] } }),
      ...(fields.site ? { publicSite: { bundleDir: "site" } } : {}),
    },
  });
  const expectSiteRemoved = async () => {
    expect(deletePublicSiteFiles).toHaveBeenCalledWith(
      "photos",
      "starkeep-app-assets-111122223333-us-east-1",
      "us-east-1",
      expect.any(Function),
    );
    await expectInstallInfraOpeners(vi.mocked(deletePublicSiteFiles));
  };

  /** A web install that publishes a site, as an earlier version of the app did. */
  const publishSite = async ({ compute }: { compute: boolean }) => {
    await installApp({
      appId: "photos",
      manifest: siteManifest({ compute, site: true }),
      zipBuffer: Buffer.from(zipSync({ "site/index.html": new Uint8Array([1]) })),
      version: "0.1.0",
      config: { ...config, mobileSignIn },
      registryCredentials,
      surfaces: ["web"],
    });
    vi.clearAllMocks();
    history.length = 0;
  };
  const installWithoutSite = (surfaces: Array<"web" | "mobile">) =>
    installApp({
      appId: "photos",
      manifest: siteManifest({ compute: true, site: false }),
      zipBuffer: Buffer.from(zipSync({ "index.mjs": new Uint8Array([1]) })),
      version: "0.1.0",
      config: { ...config, mobileSignIn },
      registryCredentials,
      surfaces,
    });
  const expectNoInfraBracket = () => {
    expect(attachTempInstallInfraPolicy).not.toHaveBeenCalled();
    expect(deletePublicSiteFiles).not.toHaveBeenCalled();
    expect(deleteStaticAssets).not.toHaveBeenCalled();
  };

  // SITES-013
  it("deletes the site's files when a reinstall's manifest drops the site", async () => {
    await installApp({
      appId: "photos",
      manifest: photosManifest,
      zipBuffer: Buffer.from(zipSync({ "index.mjs": new Uint8Array([1]) })),
      version: "0.1.0",
      config,
      registryCredentials,
    });
    expect(deleteStaticAssets).toHaveBeenCalledTimes(1);
    await expectEmptied();
  });

  // SITES-013: a site-only app that drops its site offers no web surface.
  it("deletes the site when a site-only app's manifest drops it", async () => {
    await publishSite({ compute: false });
    await installApp({
      appId: "photos",
      manifest: {
        ...photosManifest,
        infraRequirements: {
          ...photosManifest.infraRequirements,
          compute: { enabled: false, handlers: [] },
        },
      },
      version: "0.1.0",
      config,
      registryCredentials,
    });
    await expectSiteRemoved();
    expect(doneSteps("install").slice(-4)).toEqual([
      "attach_temp_install_infra_policy",
      "delete_public_site",
      "detach_temp_install_infra_policy",
      "register_app",
    ]);
  });

  // SITES-032
  it.each([{ surfaces: ["mobile" as const] }, { surfaces: [] }])(
    "deletes a dropped site on an install of $surfaces, and keeps the web app's build files",
    async ({ surfaces }) => {
      await publishSite({ compute: true });
      await installWithoutSite(surfaces);
      await expectSiteRemoved();
      expect(deleteStaticAssets).not.toHaveBeenCalled();
      expect(installComputeStack).not.toHaveBeenCalled();
    },
  );

  // SITES-032: the upload may have stopped halfway, with pages already public.
  it("deletes a dropped site whose upload failed", async () => {
    vi.mocked(uploadStaticAssets).mockRejectedValueOnce(new Error("s3 down"));
    await expect(publishSite({ compute: true })).rejects.toThrow("s3 down");
    await installWithoutSite(["mobile"]);
    await expectSiteRemoved();
  });

  // SITES-032
  it("deletes a dropped site after the mobile app was uninstalled on its own", async () => {
    await publishSite({ compute: true });
    await uninstallApp({
      appId: "photos",
      manifest: siteManifest({ compute: true, site: true }),
      config: { ...config, mobileSignIn },
      registryCredentials,
      surfaces: ["mobile"],
    });
    await installWithoutSite(["mobile"]);
    await expectSiteRemoved();
  });

  // SITES-032: a rerun must not take a failed delete for a finished one.
  it("deletes a dropped site on a rerun after the delete failed", async () => {
    await publishSite({ compute: true });
    vi.mocked(deletePublicSiteFiles).mockRejectedValueOnce(new Error("s3 down"));
    await expect(installWithoutSite(["mobile"])).rejects.toThrow("s3 down");
    vi.mocked(deletePublicSiteFiles).mockClear();
    await installWithoutSite(["mobile"]);
    await expectSiteRemoved();
  });

  // SITES-032: such an install uploads and deletes nothing, so the site is still up.
  it("deletes a dropped site after a web install that had no bundle", async () => {
    await publishSite({ compute: true });
    await installApp({
      appId: "photos",
      manifest: siteManifest({ compute: true, site: false }),
      version: "0.1.0",
      config: { ...config, mobileSignIn },
      registryCredentials,
      surfaces: ["web"],
    });
    expect(deleteStaticAssets).not.toHaveBeenCalled();
    await installWithoutSite(["mobile"]);
    await expectSiteRemoved();
  });

  // SITES-038
  it.each([{ surfaces: ["mobile" as const] }, { surfaces: [] }])(
    "attaches no infra policy on an install of $surfaces for an app that never published a site",
    async ({ surfaces }) => {
      await installWithoutSite(surfaces);
      expectNoInfraBracket();
    },
  );

  // SITES-038
  it("attaches no infra policy on a mobile install beside a web app with build files", async () => {
    const m = usesBucket();
    const base = {
      appId: "photos",
      manifest: { ...m, mobile: mobileManifest.mobile },
      version: "0.1.0",
      config: { ...config, mobileSignIn },
      registryCredentials,
    };
    await installApp({
      ...base,
      zipBuffer: Buffer.from(zipSync({ "assets/_immutable/app.3f2a.js": new Uint8Array([3]) })),
      surfaces: ["web"],
    });
    expect(uploadStaticAssets).toHaveBeenCalledTimes(1);
    vi.clearAllMocks();
    await installApp({ ...base, surfaces: ["mobile"] });
    expectNoInfraBracket();
  });

  // SITES-038
  it.each([{ removedBy: "mobile" as const }, { removedBy: "web" as const }])(
    "attaches no infra policy once a $removedBy install removed the dropped site",
    async ({ removedBy }) => {
      await publishSite({ compute: true });
      await installWithoutSite([removedBy]);
      vi.clearAllMocks();
      await installWithoutSite(["mobile"]);
      expectNoInfraBracket();
    },
  );

  // SITES-032
  it("keeps the site on a mobile install whose manifest still declares it", async () => {
    await installApp({
      appId: "photos",
      manifest: siteManifest({ compute: true, site: true }),
      version: "0.1.0",
      config: { ...config, mobileSignIn },
      registryCredentials,
      surfaces: ["mobile"],
    });
    expect(deletePublicSiteFiles).not.toHaveBeenCalled();
    expect(attachTempInstallInfraPolicy).not.toHaveBeenCalled();
  });

  // SITES-033
  it("uploads no handler's files for an app with compute off", async () => {
    const m = usesBucket();
    await installApp({
      appId: "photos",
      manifest: {
        ...m,
        infraRequirements: {
          ...m.infraRequirements,
          compute: { ...m.infraRequirements.compute, enabled: false },
          publicSite: { bundleDir: "site" },
        },
      },
      zipBuffer: Buffer.from(
        zipSync({
          "assets/_immutable/app.3f2a.js": new Uint8Array([3]),
          "site/index.html": new Uint8Array([1]),
        }),
      ),
      version: "0.1.0",
      config,
      registryCredentials,
    });
    expect(uploadStaticAssets).toHaveBeenCalledWith(
      "photos",
      expect.any(String),
      [expect.objectContaining({ key: "sites/photos/index.html" })],
      expect.any(String),
      expect.anything(),
    );
  });

  describe("a manifest that drops compute", () => {
    const install = (manifest: AppManifest, surfaces?: Array<"web" | "mobile">) =>
      installApp({
        appId: "photos",
        manifest,
        zipBuffer: Buffer.from(zipSync({ "site/index.html": new Uint8Array([1]) })),
        version: "0.1.0",
        config: { ...config, mobileSignIn },
        registryCredentials,
        ...(surfaces ? { surfaces } : {}),
      });
    const bucket = "starkeep-app-assets-111122223333-us-east-1";

    // SITES-021
    it("removes the Lambda after the new site is up, and keeps the site", async () => {
      await install(siteManifest({ compute: true, site: true }));
      vi.clearAllMocks();
      await install(siteManifest({ compute: false, site: true }));
      expect(uninstallComputeStack).toHaveBeenCalledTimes(1);
      expect(deleteAppExecRoleWithPolicies).toHaveBeenCalledTimes(1);
      expect(deleteBuildFiles).toHaveBeenCalledWith(
        "photos",
        bucket,
        "us-east-1",
        expect.any(Function),
      );
      await expectInstallInfraOpeners(vi.mocked(deleteBuildFiles));
      expect(deleteStaticAssets).not.toHaveBeenCalled();
      expect(deletePublicSiteFiles).not.toHaveBeenCalled();
      const steps = history.filter((e) => e.status === "done").map((e) => e.step);
      expect(steps.lastIndexOf("upload_static_assets")).toBeLessThan(
        steps.indexOf("uninstall_compute_stack"),
      );
      // Inside the install's own bracket. A second policy attached right after
      // the detach would not be in force yet when the destroy needs it.
      expect(steps.indexOf("uninstall_compute_stack")).toBeLessThan(
        steps.lastIndexOf("detach_temp_install_infra_policy"),
      );
      expect(steps.lastIndexOf("attach_temp_install_infra_policy")).toBeLessThan(
        steps.indexOf("uninstall_compute_stack"),
      );
      expect(steps).not.toContain("attach_temp_uninstall_infra_policy");
    });

    // SITES-021
    it("removes the Lambda and every file of an app that keeps neither compute nor a site", async () => {
      await install(siteManifest({ compute: true, site: true }));
      vi.clearAllMocks();
      await install(siteManifest({ compute: false, site: false }), []);
      expect(uninstallComputeStack).toHaveBeenCalledTimes(1);
      expect(deleteStaticAssets).toHaveBeenCalledTimes(1);
      expect(attachTempInstallInfraPolicy).toHaveBeenCalledTimes(1);
      expect(detachTempInstallInfraPolicy).toHaveBeenCalledTimes(1);
    });

    it("removes nothing for an app that never had a Lambda, or no longer has one", async () => {
      const siteOnly = siteManifest({ compute: false, site: true });
      await install(siteOnly);
      expect(uninstallComputeStack).not.toHaveBeenCalled();
      await install(siteManifest({ compute: true, site: true }));
      await install(siteOnly);
      await install(siteOnly);
      expect(uninstallComputeStack).toHaveBeenCalledTimes(1);
    });

    it("creates the exec role again when a later manifest turns compute back on", async () => {
      await install(siteManifest({ compute: true, site: true }));
      await install(siteManifest({ compute: false, site: true }));
      vi.mocked(createAppExecRole).mockClear();
      await install(siteManifest({ compute: true, site: true }));
      expect(createAppExecRole).toHaveBeenCalledTimes(1);
    });

    // SITES-037: removing the mobile app must not forget that the app has a Lambda.
    it("removes the Lambda after the mobile app was uninstalled on its own", async () => {
      await install(siteManifest({ compute: true, site: true }));
      await uninstallApp({
        appId: "photos",
        manifest: siteManifest({ compute: true, site: true }),
        config: { ...config, mobileSignIn },
        registryCredentials,
        surfaces: ["mobile"],
      });
      expect(uninstallComputeStack).not.toHaveBeenCalled();
      await install(siteManifest({ compute: false, site: true }), ["web"]);
      expect(uninstallComputeStack).toHaveBeenCalledTimes(1);
      expect(deleteAppExecRoleWithPolicies).toHaveBeenCalledTimes(1);
    });

    it("finishes the removal on a rerun after a failure", async () => {
      await install(siteManifest({ compute: true, site: true }));
      vi.mocked(uninstallComputeStack).mockRejectedValueOnce(new Error("pulumi down"));
      const siteOnly = siteManifest({ compute: false, site: true });
      await expect(install(siteOnly)).rejects.toThrow("pulumi down");
      expect(deleteAppExecRoleWithPolicies).not.toHaveBeenCalled();
      await install(siteOnly);
      expect(deleteAppExecRoleWithPolicies).toHaveBeenCalledTimes(1);
    });
  });

  it("takes no infra step for Drive, which has neither compute nor a site", async () => {
    const drive = {
      appId: "starkeep-drive",
      manifest: {
        ...photosManifest,
        id: "starkeep-drive",
        infraRequirements: {
          ...photosManifest.infraRequirements,
          compute: { enabled: false, handlers: [] },
        },
      },
      config,
      registryCredentials,
    };
    await installApp({ ...drive, version: "0.1.0", allowReservedAppId: true });
    await uninstallApp(drive);
    expect(deletePublicSiteFiles).not.toHaveBeenCalled();
    expect(deleteStaticAssets).not.toHaveBeenCalled();
    expect(attachTempInstallInfraPolicy).not.toHaveBeenCalled();
    expect(uninstallComputeStack).not.toHaveBeenCalled();
  });
});

describe("uninstall", () => {
  it("drives the uninstall ledger in order for a compute app", async () => {
    await uninstallApp({
      appId: "photos",
      manifest: photosManifest,
      config,
      registryCredentials,
    });
    expect(doneSteps("uninstall")).toEqual([
      "attach_temp_uninstall_infra_policy",
      "uninstall_compute_stack",
      "delete_s3_artifacts",
      "delete_static_assets",
      "detach_temp_uninstall_infra_policy",
      "detach_temp_install_infra_policy",
      "attach_temp_install_ddl_policy",
      "run_dsql_uninstall_ddl",
      "detach_temp_install_ddl_policy",
      "delete_app_registry",
      "delete_iam_role",
      "delete_iam_exec_role",
      "delete_app_creds_parameter",
      "delete_app_vault",
    ]);
    expect(fakeRegistry.deleteAppRegistryEntry).toHaveBeenCalledWith("photos");
    expect(deleteAppVault).toHaveBeenCalledWith(
      expect.objectContaining({ stackPrefix: config.stackPrefix, appId: "photos" }),
    );
  });

  // APP-LIFE-503, STA-482
  it("removes the temporary rights that a failed install left, after the teardown", async () => {
    vi.mocked(installComputeStack).mockRejectedValueOnce(new Error("pulumi down"));
    await expect(
      installApp({
        appId: "photos",
        manifest: photosManifest,
        zipBuffer: Buffer.from("zip"),
        version: "0.1.0",
        config,
        registryCredentials,
      }),
    ).rejects.toThrow("pulumi down");
    expect(detachTempInstallInfraPolicy).not.toHaveBeenCalled();

    vi.mocked(uninstallComputeStack).mockImplementationOnce(async () => {
      expect(detachTempInstallInfraPolicy).not.toHaveBeenCalled();
    });
    await uninstallApp({
      appId: "photos",
      manifest: photosManifest,
      config,
      registryCredentials,
    });
    expect(uninstallComputeStack).toHaveBeenCalledTimes(1);
    expect(detachTempInstallInfraPolicy).toHaveBeenCalledExactlyOnceWith(
      config.stackPrefix,
      "photos",
      expect.anything(),
    );
  });

  // SITES-012
  it("empties the site's files on uninstalling a site-only app", async () => {
    await uninstallApp({
      appId: "photos",
      manifest: {
        ...photosManifest,
        infraRequirements: {
          ...photosManifest.infraRequirements,
          compute: { enabled: false, handlers: [] },
          publicSite: { bundleDir: "site" },
        },
      },
      config,
      registryCredentials,
    });
    expect(doneSteps("uninstall")).toContain("delete_static_assets");
    expect(deleteStaticAssets).toHaveBeenCalledTimes(1);
    expect(deleteStaticAssets).toHaveBeenCalledWith(
      "photos",
      "starkeep-app-assets-111122223333-us-east-1",
      "us-east-1",
      expect.any(Function),
    );
  });

  // SITES-012, STA-312: the bundle deletion runs on a temp policy attached a
  // moment before, so each retry assumes install-infra again, one attempt per
  // hop inside the deletion's own retry budget.
  it("hands the bundle deletion an opener that assumes install-infra once per hop on each call", async () => {
    vi.mocked(deleteAppArtifactsObjects).mockImplementationOnce(
      async (_appId, _bucket, _region, open) => {
        await open();
        await open();
      },
    );
    vi.mocked(roleChain).mockClear();
    await uninstallApp({
      appId: "photos",
      manifest: {
        ...photosManifest,
        infraRequirements: {
          ...photosManifest.infraRequirements,
          compute: { enabled: false, handlers: [] },
          publicSite: { bundleDir: "site" },
        },
      },
      config,
      registryCredentials,
    });
    expect(doneSteps("uninstall")).toContain("delete_s3_artifacts");
    expect(deleteAppArtifactsObjects).toHaveBeenCalledWith(
      "photos",
      config.artifactsBucket,
      "us-east-1",
      expect.any(Function),
    );
    const opened = vi
      .mocked(roleChain)
      .mock.calls.filter(([, options]) => options?.assumeAttempts === 1);
    expect(opened).toEqual([
      [["arn:manager", "arn:install-infra"], { assumeAttempts: 1 }],
      [["arn:manager", "arn:install-infra"], { assumeAttempts: 1 }],
    ]);
  });

  // SITES-012, STA-312: the site's deletion runs on the same fresh temp policy
  // as the bundle's, so it assumes install-infra again on each attempt too.
  it("hands the site deletion an opener that assumes install-infra once per hop on each call", async () => {
    vi.mocked(deleteStaticAssets).mockImplementationOnce(async (_appId, _bucket, _region, open) => {
      await open();
      await open();
    });
    vi.mocked(roleChain).mockClear();
    await uninstallApp({
      appId: "photos",
      manifest: {
        ...photosManifest,
        infraRequirements: {
          ...photosManifest.infraRequirements,
          compute: { enabled: false, handlers: [] },
          publicSite: { bundleDir: "site" },
        },
      },
      config,
      registryCredentials,
    });
    expect(doneSteps("uninstall")).toContain("delete_static_assets");
    const opened = vi
      .mocked(roleChain)
      .mock.calls.filter(([, options]) => options?.assumeAttempts === 1);
    expect(opened).toEqual([
      [["arn:manager", "arn:install-infra"], { assumeAttempts: 1 }],
      [["arn:manager", "arn:install-infra"], { assumeAttempts: 1 }],
    ]);
  });

  // SITES-012: the stored manifest may have dropped what an earlier install
  // published, and nothing lists the app once its row is gone.
  it("empties the app's files and compute even when the stored manifest declares neither", async () => {
    await uninstallApp({
      appId: "photos",
      manifest: {
        ...photosManifest,
        infraRequirements: {
          ...photosManifest.infraRequirements,
          compute: { enabled: false, handlers: [] },
        },
      },
      config,
      registryCredentials,
    });
    expect(deleteStaticAssets).toHaveBeenCalledTimes(1);
    expect(uninstallComputeStack).toHaveBeenCalledTimes(1);
  });

  // SITES-012
  it("empties the site's files on removing a site-only app's web app alone", async () => {
    await uninstallApp({
      appId: "photos",
      manifest: {
        ...photosManifest,
        infraRequirements: {
          ...photosManifest.infraRequirements,
          compute: { enabled: false, handlers: [] },
          publicSite: { bundleDir: "site" },
        },
      },
      config,
      registryCredentials,
      surfaces: ["web"],
    });
    expect(deleteStaticAssets).toHaveBeenCalledWith(
      "photos",
      "starkeep-app-assets-111122223333-us-east-1",
      "us-east-1",
      expect.any(Function),
    );
    expect(fakeRegistry.removeSurfaces).toHaveBeenCalledWith("photos", ["web"]);
    expect(runAppUninstallDdl).not.toHaveBeenCalled();
  });

  it("install steps don't shadow uninstall steps (separate ledgers per operation)", async () => {
    await installApp({
      appId: "photos",
      manifest: photosManifest,
      version: "0.1.0",
      config,
      registryCredentials,
    });
    await uninstallApp({
      appId: "photos",
      manifest: photosManifest,
      config,
      registryCredentials,
    });
    // Uninstall ran fully even though install's ledger was complete.
    expect(doneSteps("uninstall")).toHaveLength(14);
  });

  it("forgets both ledgers once it completes", async () => {
    await installApp({
      appId: "photos",
      manifest: photosManifest,
      version: "0.1.0",
      config,
      registryCredentials,
    });
    await uninstallApp({ appId: "photos", manifest: photosManifest, config, registryCredentials });
    expect(ledger).toEqual([]);
  });

  it("removes everything again after a reinstall", async () => {
    for (let round = 0; round < 2; round++) {
      await installApp({
        appId: "photos",
        manifest: photosManifest,
        version: "0.1.0",
        config,
        registryCredentials,
      });
      await uninstallApp({
        appId: "photos",
        manifest: photosManifest,
        config,
        registryCredentials,
      });
    }
    expect(fakeRegistry.deleteAppRegistryEntry).toHaveBeenCalledTimes(2);
    expect(deleteAppRoleWithPolicies).toHaveBeenCalledTimes(2);
    expect(deleteAppExecRoleWithPolicies).toHaveBeenCalledTimes(2);
    expect(deleteAppCredsParameter).toHaveBeenCalledTimes(2);
  });

  // SITES-012, STA-299
  it("removes the site again when the web app alone goes after a failed removal and a reinstall", async () => {
    const installSite = () =>
      installApp({
        appId: "photos",
        manifest: siteOnlyManifest,
        zipBuffer: siteBundle(),
        version: "0.1.0",
        config,
        registryCredentials,
        surfaces: ["web"],
      });
    const removeWeb = () =>
      uninstallApp({
        appId: "photos",
        manifest: siteOnlyManifest,
        config,
        registryCredentials,
        surfaces: ["web"],
      });
    await installSite();
    // Fails after the site's files are gone, as a lapsed grant did on tier 3.
    vi.mocked(detachTempUninstallInfraPolicy).mockRejectedValueOnce(new Error("detach failed"));
    await expect(removeWeb()).rejects.toThrow(/detach failed/);
    expect(deleteStaticAssets).toHaveBeenCalledTimes(1);

    await installSite();
    await removeWeb();
    expect(deleteStaticAssets).toHaveBeenCalledTimes(2);
    expect(uploadStaticAssets).toHaveBeenCalledTimes(2);
  });

  // APP-LIFE-159, STA-299
  it("removes everything again after a failed uninstall and a reinstall", async () => {
    const install = () =>
      installApp({
        appId: "photos",
        manifest: photosManifest,
        version: "0.1.0",
        config,
        registryCredentials,
      });
    const uninstall = () =>
      uninstallApp({ appId: "photos", manifest: photosManifest, config, registryCredentials });
    await install();
    vi.mocked(runAppUninstallDdl).mockRejectedValueOnce(new Error("DDL failed"));
    await expect(uninstall()).rejects.toThrow(/DDL failed/);
    expect(uninstallComputeStack).toHaveBeenCalledTimes(1);

    await install();
    await uninstall();
    expect(uninstallComputeStack).toHaveBeenCalledTimes(2);
    expect(deleteStaticAssets).toHaveBeenCalledTimes(2);
    expect(fakeRegistry.deleteAppRegistryEntry).toHaveBeenCalledTimes(1);
    expect(deleteAppRoleWithPolicies).toHaveBeenCalledTimes(1);
    expect(ledger).toEqual([]);
  });

  it("keeps a failed uninstall's progress when an install refuses its bundle before any step", async () => {
    await fakeRegistry.recordStep("photos", "uninstall", "uninstall_compute_stack", "done");
    await expect(
      installApp({
        appId: "photos",
        manifest: siteOnlyManifest,
        zipBuffer: Buffer.from(zipSync({ "site/about/index.html": new Uint8Array([1]) })),
        version: "0.1.0",
        config,
        registryCredentials,
      }),
    ).rejects.toThrow(/has no index.html/);
    expect(await fakeRegistry.getCompletedSteps("photos", "uninstall")).toEqual(
      new Set(["uninstall_compute_stack"]),
    );
  });

  it("keeps the app's files and passes its name to the kept-data record", async () => {
    await uninstallApp({ appId: "photos", manifest: photosManifest, config, registryCredentials });
    expect(deleteAppFilesObjects).not.toHaveBeenCalled();
    expect(runAppUninstallDdl).toHaveBeenCalledWith(
      expect.anything(),
      "photos",
      photosManifest.name,
      photosManifest.infraRequirements.fileAccess,
      photosManifest.infraRequirements.fileAccessAll,
    );
  });

  // A cluster whose shared schema predates the kept-data table could not
  // record the data, so the uninstall refuses before it changes anything.
  it("stops before any step when the kept-data table is missing", async () => {
    fakeRegistry.listRetainedAppData.mockRejectedValueOnce(new Error("no table"));
    await expect(
      uninstallApp({ appId: "photos", manifest: photosManifest, config, registryCredentials }),
    ).rejects.toThrow("no table");
    expect(doneSteps("uninstall")).toEqual([]);
    expect(uninstallComputeStack).not.toHaveBeenCalled();
  });

  // APP-LIFE-505, STA-484
  it("keeps the app registered while its compute stack cannot be removed, and a repeat finishes", async () => {
    const uninstall = () =>
      uninstallApp({ appId: "photos", manifest: photosManifest, config, registryCredentials });
    vi.mocked(uninstallComputeStack).mockRejectedValueOnce(new Error("could not open the stack"));
    await expect(uninstall()).rejects.toThrow("could not open the stack");
    expect(fakeRegistry.deleteAppRegistryEntry).not.toHaveBeenCalled();
    expect(deleteAppCredsParameter).not.toHaveBeenCalled();

    await uninstall();
    expect(uninstallComputeStack).toHaveBeenCalledTimes(2);
    expect(fakeRegistry.deleteAppRegistryEntry).toHaveBeenCalledTimes(1);
    expect(ledger).toEqual([]);
  });
});

describe("an app that ships a mobile build", () => {
  const COMPUTE_STEPS = [
    "create_iam_exec_role",
    "attach_temp_install_infra_policy",
    "upload_bundle",
    "install_compute_stack",
    "detach_temp_install_infra_policy",
  ];

  // The CLI passes the app folder; the cloud list compares the recorded
  // fingerprint with the folder's own, so both must come from one function.
  it("records the fingerprint of the folder the install deploys from", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orchestrator-source-"));
    execFileSync("git", ["-C", dir, "init", "-q"]);
    writeFileSync(join(dir, "index.ts"), "uncommitted");
    const fingerprint = sourceFingerprint(dir);
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    await installApp({
      appId: "photos",
      manifest: photosManifest,
      zipBuffer: Buffer.from("zip"),
      version: "0.1.0",
      config,
      registryCredentials,
      webSourceDir: dir,
    });
    expect(fakeRegistry.registerApp).toHaveBeenCalledWith(
      photosManifest,
      "photos",
      ["web"],
      fingerprint,
      null,
    );
  });

  // The deploy guard and `starkeep cloud status` read the recorded commit.
  it("records the commit of the folder the install builds from, and whether it had changes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orchestrator-commit-"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
        encoding: "utf8",
      }).trim();
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "index.ts"), "one");
    git("add", ".");
    git("commit", "-q", "-m", "one");
    const head = git("rev-parse", "HEAD");
    writeFileSync(join(dir, "index.ts"), "two");
    await installApp({
      appId: "photos",
      manifest: photosManifest,
      version: "0.1.0",
      config,
      registryCredentials,
      surfaces: [],
      sourceDir: dir,
    });
    expect(fakeRegistry.registerApp).toHaveBeenCalledWith(photosManifest, "photos", [], null, {
      commit: head,
      dirty: true,
      branch: "main",
    });
  });

  it("installs every surface the manifest offers when none is named", async () => {
    await installApp({
      appId: "photos",
      manifest: mobileManifest,
      zipBuffer: Buffer.from("zip"),
      version: "0.1.0",
      config: { ...config, mobileSignIn },
      registryCredentials,
    });
    expect(fakeRegistry.registerApp).toHaveBeenCalledWith(
      mobileManifest,
      "photos",
      ["web", "mobile"],
      null,
      null,
    );
    expect(setMobileAppCallback).toHaveBeenCalledWith(
      { region: "us-east-1", ...mobileSignIn },
      "starkeep-photos",
      true,
    );
    const steps = doneSteps("install");
    expect(steps.indexOf("add_mobile_callback")).toBe(steps.indexOf("register_app") - 1);
  });

  it("installs the mobile app with the whole data side and no compute", async () => {
    await installApp({
      appId: "photos",
      manifest: mobileManifest,
      version: "0.1.0",
      config: { ...config, mobileSignIn },
      registryCredentials,
      surfaces: ["mobile"],
    });
    expect(doneSteps("install")).toEqual([
      "put_app_creds_parameter",
      "create_iam_role",
      "attach_temp_install_ddl_policy",
      "run_dsql_ddl",
      "detach_temp_install_ddl_policy",
      "put_s3_keep_file",
      "add_mobile_callback",
      "register_app",
    ]);
    expect(runAppInstallDdl).toHaveBeenCalledWith(
      expect.anything(),
      "photos",
      mobileManifest.infraRequirements.fileAccess,
      mobileManifest.infraRequirements.fileAccessAll,
      mobileManifest.infraRequirements.appSpecificSyncable.tables,
      mobileManifest.infraRequirements.appSpecificSyncable.files,
      mobileManifest.infraRequirements.labelKeys,
      mobileManifest.infraRequirements.publicSharing,
      undefined,
      false,
      false,
    );
    expect(createAppExecRole).not.toHaveBeenCalled();
    expect(installComputeStack).not.toHaveBeenCalled();
    expect(fakeRegistry.registerApp).toHaveBeenCalledWith(
      mobileManifest,
      "photos",
      ["mobile"],
      null,
      null,
    );
  });

  it("creates the HMAC secret on a mobile-only install", async () => {
    await installApp({
      appId: "photos",
      manifest: mobileManifest,
      version: "0.1.0",
      config: { ...config, mobileSignIn },
      registryCredentials,
      surfaces: ["mobile"],
    });
    expect(ensureAppCredsParameter).toHaveBeenCalledWith(
      expect.objectContaining({ appId: "photos" }),
    );
    expect(doneSteps("install")).toContain("put_app_creds_parameter");
  });

  it("adds the web app to an installed mobile app, and records it", async () => {
    const install = (surfaces: Array<"web" | "mobile">) =>
      installApp({
        appId: "photos",
        manifest: mobileManifest,
        zipBuffer: Buffer.from("zip"),
        version: "0.1.0",
        config: { ...config, mobileSignIn },
        registryCredentials,
        surfaces,
      });
    await install(["mobile"]);
    await install(["web"]);
    for (const step of COMPUTE_STEPS) expect(doneSteps("install"), step).toContain(step);
    expect(createAppExecRole).toHaveBeenCalledTimes(1);
    // register_app runs again, so the row records the web app too.
    expect(fakeRegistry.registerApp).toHaveBeenLastCalledWith(
      mobileManifest,
      "photos",
      ["web"],
      null,
      null,
    );
  });

  it("refuses a surface the manifest does not offer, before any step", async () => {
    await expect(
      installApp({
        appId: "photos",
        manifest: photosManifest,
        version: "0.1.0",
        config: { ...config, mobileSignIn },
        registryCredentials,
        surfaces: ["mobile"],
      }),
    ).rejects.toThrow(/declares no mobile build/);
    const computeLess: AppManifest = {
      ...mobileManifest,
      infraRequirements: {
        ...mobileManifest.infraRequirements,
        compute: { enabled: false, handlers: [] },
      },
    };
    await expect(
      installApp({
        appId: "photos",
        manifest: computeLess,
        version: "0.1.0",
        config: { ...config, mobileSignIn },
        registryCredentials,
        surfaces: ["web"],
      }),
    ).rejects.toThrow(/no web app/);
    expect(ledger).toEqual([]);
  });

  it("refuses the mobile app on a deployment with no mobile-apps client, before any step", async () => {
    await expect(
      installApp({
        appId: "photos",
        manifest: mobileManifest,
        version: "0.1.0",
        config,
        registryCredentials,
      }),
    ).rejects.toThrow(/Reinstall the cloud data server/);
    expect(ledger).toEqual([]);
  });

  it("installs the web app alone on a deployment with no mobile-apps client", async () => {
    await installApp({
      appId: "photos",
      manifest: mobileManifest,
      version: "0.1.0",
      config,
      registryCredentials,
      surfaces: ["web"],
    });
    expect(setMobileAppCallback).not.toHaveBeenCalled();
    expect(fakeRegistry.registerApp).toHaveBeenCalledWith(
      mobileManifest,
      "photos",
      ["web"],
      null,
      null,
    );
  });

  it("removes the web app alone and keeps the data side", async () => {
    await uninstallApp({
      appId: "photos",
      manifest: mobileManifest,
      config: { ...config, mobileSignIn },
      registryCredentials,
      surfaces: ["web"],
    });
    expect(uninstallComputeStack).toHaveBeenCalled();
    expect(deleteAppExecRoleWithPolicies).toHaveBeenCalled();
    expect(fakeRegistry.removeSurfaces).toHaveBeenCalledWith("photos", ["web"]);
    // The data side stays: role, schema, files, secret and registry row.
    expect(deleteAppRoleWithPolicies).not.toHaveBeenCalled();
    expect(runAppUninstallDdl).not.toHaveBeenCalled();
    expect(deleteAppCredsParameter).not.toHaveBeenCalled();
    expect(fakeRegistry.deleteAppRegistryEntry).not.toHaveBeenCalled();
    // The mobile app's parts stay too.
    expect(setMobileAppCallback).not.toHaveBeenCalled();
    // Both ledgers are forgotten, so a later install re-creates the exec role.
    expect(fakeRegistry.clearSteps).toHaveBeenCalledWith("photos");
    expect(ledger).toEqual([]);
  });

  it("removes the mobile app alone and keeps the data side and the web app", async () => {
    await uninstallApp({
      appId: "photos",
      manifest: mobileManifest,
      config: { ...config, mobileSignIn },
      registryCredentials,
      surfaces: ["mobile"],
    });
    expect(setMobileAppCallback).toHaveBeenCalledWith(
      { region: "us-east-1", ...mobileSignIn },
      "starkeep-photos",
      false,
    );
    expect(fakeRegistry.removeSurfaces).toHaveBeenCalledWith("photos", ["mobile"]);
    expect(uninstallComputeStack).not.toHaveBeenCalled();
    expect(deleteAppExecRoleWithPolicies).not.toHaveBeenCalled();
    expect(deleteAppRoleWithPolicies).not.toHaveBeenCalled();
    expect(runAppUninstallDdl).not.toHaveBeenCalled();
    expect(fakeRegistry.deleteAppRegistryEntry).not.toHaveBeenCalled();
  });

  it("removes everything, the callback included, on a plain uninstall", async () => {
    await uninstallApp({
      appId: "photos",
      manifest: mobileManifest,
      config: { ...config, mobileSignIn },
      registryCredentials,
    });
    expect(setMobileAppCallback).toHaveBeenCalledWith(
      { region: "us-east-1", ...mobileSignIn },
      "starkeep-photos",
      false,
    );
    expect(doneSteps("uninstall")).toContain("remove_mobile_callback");
    expect(uninstallComputeStack).toHaveBeenCalled();
    expect(runAppUninstallDdl).toHaveBeenCalled();
    expect(deleteAppRoleWithPolicies).toHaveBeenCalled();
    expect(fakeRegistry.deleteAppRegistryEntry).toHaveBeenCalledWith("photos");
    expect(fakeRegistry.removeSurfaces).not.toHaveBeenCalled();
  });
});

describe("the web app's address (STA-95, STA-409)", () => {
  const withMap = { ...config, distributionId: "E1DIST", cloudfrontDomain: "d123.cloudfront.net" };
  const ROUTER = "starkeep-signed-out-redirect";
  const ASSETS = "starkeep-app-asset-host";
  const install = (address?: {
    choice: "own" | "shared" | null;
    ownAddress: string | null;
    answeredBefore?: boolean;
  }) =>
    installApp({
      appId: "photos",
      manifest: photosManifest,
      zipBuffer: Buffer.from("zip"),
      version: "0.1.0",
      config: withMap,
      registryCredentials,
      ...(address ? { address } : {}),
      edgeWait: { sleep: async () => {}, fetch: edge.cf.edgeFetch },
    });
  /** The registry's rows once the install recorded `photos` at `ownAddress`. */
  const rowsWith = (ownAddress: string | null): OwnAddressRow[] => [
    { appId: "notes", ownAddress: "notes.cloud.example.com", movedAt: null },
    { appId: "photos", ownAddress, movedAt: null },
  ];

  it("records the address, then publishes the map after the compute stack and waits for the edge, under the install's grant", async () => {
    fakeRegistry.ownAddressRows.mockResolvedValue(rowsWith("photos.cloud.example.com"));
    await install({ choice: null, ownAddress: "photos.cloud.example.com" });
    for (const name of [ROUTER, ASSETS]) {
      expect(edge.cf.liveLine(name)).toBe('var OWN=",notes,photos,",SHARED=",",MOVED={};');
    }
    // The wait reads the two live maps and asks the edge, which serves them.
    expect(edge.cf.calls.slice(-2)).toEqual(["GetFunction", "GetFunction"]);
    expect(edge.cf.edgeRequests).toHaveLength(2);
    expect(edge.sessions).toBe(1);
    const steps = doneSteps("install");
    expect(steps.indexOf("write_own_address")).toBeGreaterThan(
      steps.indexOf("install_compute_stack"),
    );
    expect(steps.indexOf("write_own_address")).toBe(steps.indexOf("record_address") + 1);
    expect(steps.at(-1)).toBe("detach_temp_install_infra_policy");
    expect(fakeRegistry.recordAddressChoice).toHaveBeenCalledWith("photos", null);
    // A first install is no move.
    expect(fakeRegistry.recordOwnAddress).toHaveBeenCalledWith(
      "photos",
      "photos.cloud.example.com",
      undefined,
    );
  });

  it("records a move time for a web app that answered before", async () => {
    await install({ choice: "shared", ownAddress: null, answeredBefore: true });
    expect(fakeRegistry.recordOwnAddress).toHaveBeenCalledWith("photos", null, expect.any(Date));
  });

  it("publishes nothing when recording the address fails", async () => {
    fakeRegistry.recordAddressChoice.mockRejectedValueOnce(new Error("registry down"));
    await expect(install({ choice: null, ownAddress: "photos.cloud.example.com" })).rejects.toThrow(
      /registry down/,
    );
    expect(edge.cf.calls).toEqual([]);
  });

  it("lists an app on the shared address as shared", async () => {
    fakeRegistry.ownAddressRows.mockResolvedValue(rowsWith(null));
    await install({ choice: "shared", ownAddress: null });
    expect(edge.cf.liveLine(ROUTER)).toBe('var OWN=",notes,",SHARED=",photos,",MOVED={};');
    expect(fakeRegistry.recordAddressChoice).toHaveBeenCalledWith("photos", "shared");
  });

  it("leaves the edge and the recorded address alone without an address", async () => {
    await install();
    expect(edge.cf.calls).toEqual([]);
    expect(fakeRegistry.recordOwnAddress).not.toHaveBeenCalled();
  });

  it("publishes again on a reinstall, as an address change needs", async () => {
    fakeRegistry.ownAddressRows.mockResolvedValue(rowsWith("photos.cloud.example.com"));
    await install({ choice: null, ownAddress: "photos.cloud.example.com" });
    fakeRegistry.ownAddressRows.mockResolvedValue(rowsWith(null));
    await install({ choice: "shared", ownAddress: null });
    expect(edge.cf.liveLine(ROUTER)).toBe('var OWN=",notes,",SHARED=",photos,",MOVED={};');
  });

  it("writes nothing to the edge on a cloud without the map", async () => {
    await installApp({
      appId: "photos",
      manifest: photosManifest,
      zipBuffer: Buffer.from("zip"),
      version: "0.1.0",
      config,
      registryCredentials,
      address: { choice: null, ownAddress: null },
    });
    expect(edge.cf.calls).toEqual([]);
    expect(doneSteps("install")).not.toContain("write_own_address");
  });

  // STA-297: the first call lands inside IAM's propagation of the temp policy.
  it("publishes the map when CloudFront refuses its first call", async () => {
    fakeRegistry.ownAddressRows.mockResolvedValue(rowsWith("photos.cloud.example.com"));
    edge.denials = 1;
    await withRetryBackoff(() => install({ choice: null, ownAddress: "photos.cloud.example.com" }));
    expect(edge.cf.liveLine(ROUTER)).toBe('var OWN=",notes,photos,",SHARED=",",MOVED={};');
    // The retry opened a new install-infra session.
    expect(edge.sessions).toBe(2);
  });

  // SITES-012, STA-297
  it("removes the site and drops the app from the map when the web app alone goes and CloudFront refuses its first call", async () => {
    fakeRegistry.ownAddressRows.mockResolvedValue(rowsWith(null));
    edge.denials = 1;
    await withRetryBackoff(() =>
      uninstallApp({
        appId: "photos",
        manifest: siteOnlyManifest,
        config: withMap,
        registryCredentials,
        surfaces: ["web"],
      }),
    );
    expect(deleteStaticAssets).toHaveBeenCalledTimes(1);
    expect(edge.cf.liveLine(ROUTER)).toBe('var OWN=",notes,",SHARED=",",MOVED={};');
    expect(edge.sessions).toBe(2);
    expect(doneSteps("uninstall")).toContain("forget_own_address");
    expect(fakeRegistry.removeSurfaces).toHaveBeenCalledWith("photos", ["web"]);
  });

  it("drops the app from the map when the app goes, without waiting for the edge", async () => {
    fakeRegistry.ownAddressRows.mockResolvedValue(rowsWith("photos.cloud.example.com"));
    await uninstallApp({
      appId: "photos",
      manifest: photosManifest,
      config: withMap,
      registryCredentials,
    });
    expect(edge.cf.liveLine(ASSETS)).toBe('var OWN=",notes,",SHARED=",",MOVED={};');
    expect(edge.cf.edgeRequests).toEqual([]);
    expect(doneSteps("uninstall")).toContain("forget_own_address");
  });

  it("drops the app from the map and clears the recorded address when the web app alone goes", async () => {
    fakeRegistry.ownAddressRows.mockResolvedValue(rowsWith(null));
    await uninstallApp({
      appId: "photos",
      manifest: photosManifest,
      config: withMap,
      registryCredentials,
      surfaces: ["web"],
    });
    expect(edge.cf.liveLine(ROUTER)).toBe('var OWN=",notes,",SHARED=",",MOVED={};');
    expect(fakeRegistry.recordOwnAddress).toHaveBeenCalledWith("photos", null);
  });
});
