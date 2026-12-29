/**
 * What every operation receives besides its input: the Starkeep folder, the
 * admin lane's credentials, and stand-ins for tests.
 *
 * The cloud operations call {@link OperationContext.adminLane} once they know
 * the deployment's region. The runner's implementation reads the admin's
 * credentials from the environment, or else from the admin session file, and
 * makes them the only AWS credentials this process uses
 * (`useOnlyAwsCredentials`). The library calls under an operation, Pulumi
 * among them, read the process environment, so the swap has to happen there.
 * The operation itself never touches `process.env`.
 */
import type { OwnAddressReadiness } from "../own-address-readiness";
import type { STSClient } from "@aws-sdk/client-sts";
import type { InstallerAwsCredentials } from "../aws-env";
import type { installApp, uninstallApp } from "../orchestrator";
import type {
  installCloudDataServer,
  installDrive,
  uninstallCloudDataServer,
  uninstallDrive,
} from "../builtin-installs";
import type { deleteAppDataCloud } from "../cloud-app-data";
import type { createDsqlRegistry, OwnAddressRow, RecordedAddress } from "../registry";
import type { CloudFrontSender, EdgeWait } from "../edge-address-publish";
import type { ensurePulumiPassphrase } from "../pulumi-passphrase";
import type { probeAnonymousSurface } from "../post-install-probe";
import type { probePublicSite } from "../public-site-probe";
import type { installLocalApp } from "../local-app-install";
import type { AppDataCountsDsql } from "../dsql-ddl";
import type { reconcileConnectAddress } from "../connect-address";
import type { SqlRunner } from "../dsql-migrations/state";
import type { AdminSql } from "./cloud-access";
import type { RunCommand } from "./steps";
import type { findForeignRecords } from "../custom-domain";
import type { checkCostReport } from "../cost-report";
import type { PlatformDeployRecord, SourceCommit } from "../deployed-source";

/**
 * Stand-ins for the AWS clients and library calls an operation makes, which
 * tests pass, and hooks for a caller that runs the operation in its own
 * process. A run through the runner passes none.
 */
export interface OperationOverrides {
  sts?: Pick<STSClient, "send">;
  /** The AWS Backup client (`backups.ts`). */
  backupClient?: { send(command: never): Promise<unknown> };
  /** Waits between a backup's polls. */
  sleep?: (ms: number) => Promise<void>;
  fetch?: typeof fetch;
  runCommand?: RunCommand;
  installApp?: typeof installApp;
  uninstallApp?: typeof uninstallApp;
  installCloudDataServer?: typeof installCloudDataServer;
  uninstallCloudDataServer?: typeof uninstallCloudDataServer;
  /** The setup and removal of `connect.<domain>` and `auth.<domain>` (`connect-address.ts`). */
  reconcileConnectAddress?: typeof reconcileConnectAddress;
  /** Takes back the parameter that names `auth.<domain>`; whether there was one. */
  deleteSignInAddress?: () => Promise<boolean>;
  installDrive?: typeof installDrive;
  uninstallDrive?: typeof uninstallDrive;
  deleteAppDataCloud?: typeof deleteAppDataCloud;
  createDsqlRegistry?: typeof createDsqlRegistry;
  ensurePulumiPassphrase?: typeof ensurePulumiPassphrase;
  probeAnonymousSurface?: typeof probeAnonymousSurface;
  probePublicSite?: typeof probePublicSite;
  /** Whether public DNS sends a name to the distribution (custom-domain.ts). */
  domainPointsAt?: (name: string, aliasTarget: string) => Promise<boolean>;
  /** The Route53 records at a name that the cloud did not create (custom-domain.ts). */
  findForeignRecords?: typeof findForeignRecords;
  checkCostReport?: typeof checkCostReport;
  installLocalApp?: typeof installLocalApp;
  /**
   * The cloud data server's deployed record, read and written through
   * Manager. Tests pass an in-memory one.
   */
  platformRecord?: {
    read(): Promise<PlatformDeployRecord | null>;
    write(record: PlatformDeployRecord): Promise<void>;
  };
  /** The bootstrap stack's version, read through Manager (`bootstrap-version.ts`). */
  bootstrapVersion?: () => Promise<number>;
  /** The bootstrap stack's capabilities, read through Manager (`bootstrap-capabilities.ts`). */
  bootstrapCapabilities?: () => Promise<Set<string>>;
  /** SQL on the cloud database as the installer (`cloud-access.ts`). */
  installerSql?: SqlRunner;
  /** The cloud database's admin writes (`cloud-access.ts`). */
  adminSql?: AdminSql;
  /** The commit an app's last cloud install recorded, from the registry. */
  deployedAppSource?: (appId: string) => Promise<SourceCommit | null>;
  /** An app's recorded address, from the registry. */
  recordedAddress?: (appId: string) => Promise<RecordedAddress | null>;
  /** The installed web apps' addresses and moves, from the registry. */
  ownAddressRows?: () => Promise<OwnAddressRow[]>;
  /**
   * CloudFront's function API, for the address map's writes, without the
   * temp policy around it (`edge-address-publish.ts`). Tests pass a fake.
   */
  edgeCloudFront?: CloudFrontSender;
  /** How the wait for the edge polls. Tests pass a fake edge and a sleep that returns at once. */
  edgeWait?: EdgeWait;
  /**
   * Whether an installed app's deployed code can sign members in on an own
   * address (`own-address-readiness.ts`). Tests stand in for the app folders.
   */
  appReadiness?: (appId: string) => Promise<OwnAddressReadiness>;
  /** The checkout the platform deploys from. Tests pass a fixture repository. */
  platformCheckout?: string;
  /**
   * Asks a person at a terminal to approve a deletion after seeing what it
   * removes. Only a caller in the same process can pass it; a run in a child
   * process names the app id in its input instead.
   */
  confirmDeletion?: (counts: AppDataCountsDsql) => Promise<boolean>;
}

export interface OperationContext {
  /** The folder whose `config.json` the operation reads and writes. */
  starkeepDir: string;
  /**
   * The admin's credentials, applied to this process for `region`. Throws an
   * `OperationError` with `NOT_SIGNED_IN` when none can be had. `renew` asks for
   * new ones during a long run, and keeps the current ones when the admin's
   * session cannot give any.
   */
  adminLane(region: string, options?: { renew?: boolean }): Promise<InstallerAwsCredentials>;
  overrides?: OperationOverrides;
}

/** The signature every operation shares. */
export type Operation<I, R> = (
  ctx: OperationContext,
  input: I,
  emit: import("./events").Emit,
) => Promise<R>;
