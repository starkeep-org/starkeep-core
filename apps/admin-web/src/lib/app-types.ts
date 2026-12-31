// Shared types for the app-discovery / install UI surfaced on the Dashboard.
// The app list comes from /api/apps/list; membership in the local vs. cloud
// sections is derived from each app's manifest `targets` (default ["local"]).

export {
  accessLead,
  categoriesOf,
  cloudOnlyPermissions,
  consentDiffers,
  dependencyConsent,
  grantPermissions,
  publicSharingConsent,
  publicSiteConsent,
  jobsConsent,
  libraryViewsConsent,
  offlineConsent,
  groupsConsent,
  sharedDataConsent,
  SHARED_ADDRESS_MOVE_CONSENT,
  updateProblems,
  type ConsentAddress,
  type DeployedApp,
} from "@starkeep/admin-installer/consent-text";
import type {
  ConsentLibraryViews,
  ConsentSharedTable,
  TablesManifest,
} from "@starkeep/admin-installer/consent-text";

/** Starkeep Drive, whose public links follow their own rules. */
export const DRIVE_APP_ID = "starkeep-drive";

export type AppTarget = "local" | "cloud";

/**
 * What an operator installs of an app in the cloud, on top of the app's data
 * side: the cloud web app, or the mobile app. Mirrors admin-installer's
 * `AppSurface`, which admin-web cannot import (see apps-cloud-list.ts).
 */
export type AppSurface = "web" | "mobile";

/**
 * A folder app discovery skipped, as `/api/apps/list` reports it. Mirrors
 * admin-installer's `ScanProblem`, which browser code cannot import.
 */
export interface ScanProblem {
  /** The configured directory the folder was found under, as configured. */
  configuredDir: string;
  dir: string;
  /** A complete sentence, shown as is. */
  reason: string;
}

/** What one configured directory contributed to the app list. */
export interface ScannedDir {
  /** As configured, before `~` expands. */
  dir: string;
  apps: Array<{ appId: string; name: string }>;
  problems: ScanProblem[];
}

/** The body of `GET /api/apps/list`. */
export interface AppList {
  apps: LocalAppEntry[];
  problems: ScanProblem[];
  dirs: ScannedDir[];
  /** Data that uninstalls kept on this machine. */
  kept: KeptAppData[];
}

/**
 * An app's data that an uninstall kept on this machine. The app is not
 * installed here; reinstalling it reattaches the data, and "Delete data…"
 * deletes it.
 */
export interface KeptAppData {
  appId: string;
  /** The app's name when it was uninstalled. */
  name: string;
  retainedAt: string;
}

/** The body of `GET /api/apps/:appId/data`: counts of the app's data here. */
export interface AppDataPreview {
  appId: string;
  installed: boolean;
  /** True when the data is kept from an uninstall. */
  retained: boolean;
  tables: Array<{ name: string; rowCount: number }>;
  totalRows: number;
  files: { count: number; totalBytes: number } | null;
  /**
   * What this machine knows of the cloud's copy from its last exchange:
   * none, every row and file, or missing some.
   */
  cloudCopy: "none" | "current" | "behind";
  /** Shared entries with a change that has not reached the cloud. */
  waitingChanges: number;
}

export interface FileAccess {
  types: string[];
  access: "read" | "readwrite";
  metadataWrite?: boolean;
  rationale: string;
}

export interface ManifestSummary {
  id?: string;
  name?: string;
  version?: string;
  description?: string;
  targets?: AppTarget[];
  infraRequirements?: {
    fileAccess?: FileAccess[];
    fileAccessAll?: boolean;
    /** Present and enabled for an app with a cloud web app. */
    compute?: { enabled: boolean };
    /** The app asks to publish records to public links. */
    publicSharing?: boolean;
    /** The app's scheduled jobs. */
    jobs?: { name: string; mode: "read" | "readwrite"; description: string }[];
    /** The app publishes a public website at `/sites/<appId>/`. */
    publicSite?: { bundleDir: string; sandbox?: boolean };
    /** The app keeps an offline copy of each member's data in the browser. */
    offline?: { replica: boolean };
    /** What a member may let another member view in the app. */
    libraryViews?: ConsentLibraryViews;
    /** Each person's own tables. */
    appSpecificSyncable?: NonNullable<TablesManifest["infraRequirements"]>["appSpecificSyncable"];
    /** The tables that all users of the app keep together. */
    appSharedData?: { tables: ConsentSharedTable[]; files?: false | "everyone" };
  };
  /** The mobile builds the app ships; see the manifest's `mobile` field. */
  mobile?: {
    android?: { package: string; callbackScheme: string };
  };
}

export interface LocalAppEntry {
  appId: string;
  manifest: ManifestSummary;
  /** The folder the app runs from: its Install pin, or the scan's find. */
  sourceDir: string;
  /**
   * The Discover apps entry the app was found under, as configured. Absent for
   * an installed app whose pinned folder no configured entry reaches.
   */
  configuredDir?: string;
  /**
   * Set for an installed app whose pinned folder no longer holds a manifest
   * ("missing"), holds one that fails validation ("invalid"), or holds a
   * valid one other than the user approved ("changed").
   */
  sourceState?: "missing" | "invalid" | "changed";
  /** Why the pinned folder's manifest fails validation, for an "invalid" app. */
  sourceError?: string;
  /**
   * The manifest the pinned folder holds now, for a "changed" app. The update
   * dialog that Start opens installs it.
   */
  folderManifest?: ManifestSummary;
  /**
   * True for core's example app found through the folder a new config seeds.
   * Its card offers Hide, which removes that folder from Discover apps.
   */
  bundledExample?: boolean;
  // "unknown" means the install registry could not be read — the local data
  // server was down when the list was built. It is distinct from
  // "not_installed", which is a registry answer.
  status: "active" | "installing" | "uninstalling" | "not_installed" | "unknown";
}

export interface DaemonStatus {
  running: boolean;
  pid?: number;
  port?: number;
  // Reported when the status probe found an orphaned fixed-port workspace
  // daemon and re-recorded it (see adoptOrphanWorkspaceDaemon).
  adopted?: boolean;
}

export interface InstallStep {
  operation: "install" | "uninstall";
  step: string;
  status: "pending" | "done" | "failed";
  error: string | null;
  updatedAt: string;
}

/** What `GET /api/apps/:appId/dependencies` says Install will run first. */
export type DependencyPlan =
  | { kind: "run"; display: string; cwd: string }
  | { kind: "skip"; reason: string }
  | { kind: "refused"; display: string; cwd: string; reason: string };

/**
 * Whether a cloud web app has pages under `/apps/<appId>/`. A site-only app
 * has none, so it answers on the shared address (SITES-039). A registry row
 * predating the manifest column reads as an app.
 */
export function hasPages(manifest: ManifestSummary | null | undefined): boolean {
  return !manifest || manifest.infraRequirements?.compute?.enabled === true;
}

/**
 * Where a cloud web app's card links. An app with a public site and no
 * compute has no page under `/apps/`, so its card opens the site instead. An
 * app on its own address opens there (STA-95); its public site stays on the
 * main address.
 */
export function cloudWebLinks(
  appId: string,
  manifest: ManifestSummary | null | undefined,
  browserBaseUrl: string | null,
  ownAddress?: string | null,
): { app: string | null; site: string | null } {
  const ir = manifest?.infraRequirements;
  const hasApp = hasPages(manifest);
  const appBase = ownAddress ? `https://${ownAddress}` : browserBaseUrl;
  return {
    app: hasApp && appBase ? `${appBase}/apps/${appId}/` : null,
    site: ir?.publicSite && browserBaseUrl ? `${browserBaseUrl}/sites/${appId}/` : null,
  };
}

/** Membership comes from each app's manifest `targets` (default ["local"]). */
export function targetsOf(a: LocalAppEntry): AppTarget[] {
  return a.manifest.targets ?? ["local"];
}

/**
 * The cloud surfaces an app's manifest offers, by the rule admin-installer's
 * `manifestSurfaces()` applies: compute or a public site makes a web app, an
 * Android build a mobile app.
 */
export function surfacesOf(a: LocalAppEntry): AppSurface[] {
  const out: AppSurface[] = [];
  const ir = a.manifest.infraRequirements;
  if (ir?.compute?.enabled || ir?.publicSite) out.push("web");
  if (a.manifest.mobile?.android) out.push("mobile");
  return out;
}

/**
 * The `code` an install route sends with a 409 when the app's folder no
 * longer holds the manifest the person approved. The card's manifest is then
 * out of date, and the same request fails again until the card re-reads it.
 */
export const MANIFEST_NOT_APPROVED = "MANIFEST_NOT_APPROVED";
