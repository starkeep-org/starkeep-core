/**
 * The words an install shows before it acts: what the app may read and write,
 * whether it can create public links, and, for a cloud install, its public
 * website, its background jobs, its offline copy, what a view of a member's
 * library opens, and which data all users of the app keep together.
 *
 * Admin's consent dialog and the terminal install both print these words, so
 * the person approves the same sentence either way. Free of `node:*` imports,
 * because the dialog runs in the browser.
 */
import {
  SHARED_FILE_KEEPERS,
  keepsFilesFor,
  type SharedFilesField,
} from "@starkeep/protocol-primitives";
import { viewedCategories } from "./viewed-categories";

export { updateProblems, type TablesManifest } from "@starkeep/admin-manifest/table-changes";

/** The parts of a manifest the consent words read. */
export interface ConsentManifest {
  id?: string;
  name?: string;
  infraRequirements?: {
    fileAccess?: ReadonlyArray<ConsentGrant>;
    fileAccessAll?: boolean;
    publicSharing?: boolean;
    jobs?: ReadonlyArray<ConsentJob>;
    publicSite?: { bundleDir: string; sandbox?: boolean };
    offline?: { replica: boolean };
    appSpecificSyncable?: { tables?: ReadonlyArray<unknown> };
    libraryViews?: ConsentLibraryViews;
    appSharedData?: { tables: ReadonlyArray<ConsentSharedTable>; files?: SharedFilesField };
  };
}

/** A table that all users of the app, or of a group, keep together, with its rule. */
export interface ConsentSharedTable {
  name: string;
  changeBy: "author" | "everyone";
  in?: "groups";
  /** Each user's browser keeps a copy. */
  offline?: boolean;
  /** The tables whose entries take the entries of this one along when somebody deletes them. */
  belongsTo?: ReadonlyArray<{ table: string; field: string }>;
  /** Each entry takes the file whose ID it has along. */
  holdsFiles?: boolean;
}

/** What a member may show another member in the app, as the manifest lists it. */
export interface ConsentLibraryViews {
  consent: { library: string; extras?: string };
  labelKeys?: readonly string[];
  tables?: ReadonlyArray<{
    name: string;
    columns: readonly string[];
    recordColumn?: string;
    onlyWhere?: Readonly<Record<string, string | number | boolean>>;
  }>;
}

/**
 * Where the approved install acts. A local install shows no cloud-only line.
 * A cloud install names its web app's address when it knows it:
 * `shared` adds the shared address's exposure to the offline lines.
 */
export type ConsentTarget =
  | { target: "local" }
  | { target: "cloud"; address?: ConsentAddress; deployed?: DeployedApp };

/**
 * The app that a cloud install replaces, as the list of the cloud's apps holds
 * it. Null for an app that the cloud does not have, and "unknown" when nobody
 * could read what the cloud has.
 */
export type DeployedApp =
  | {
      /** Null for an install that recorded none. */
      manifest: ConsentManifest | null;
      /** Whether somebody views another person's library in the app. */
      hasViews?: boolean;
    }
  | null
  | "unknown";

/** The address a cloud web app answers on. */
export type ConsentAddress = "own" | "shared";

/**
 * A permission that only a cloud install creates. A cloud install of an app
 * the person approved on this computer asks again when the manifest asks for
 * any of them (APP-LIFE-311), because the local consent never showed them.
 */
export type CloudOnlyPermission =
  | "public-website"
  | "background-jobs"
  | "offline-copy"
  | "library-views"
  | "app-shared-data";

/** One scheduled job, as the manifest declares it. */
export interface ConsentJob {
  name: string;
  mode: "read" | "readwrite";
  description: string;
}

/** One file grant, as the manifest declares it. */
export interface ConsentGrant {
  types: readonly string[];
  access: "read" | "readwrite";
  metadataWrite?: boolean;
}

/**
 * What a grant allows, as the consent words name it. Any access implies read
 * on the category's metadata table, and `metadataWrite` adds write.
 */
export function grantPermissions(g: ConsentGrant): { files: string; metadata: string } {
  return {
    files: g.access === "readwrite" ? "read + write" : "read",
    metadata: g.metadataWrite ? "read + write" : "read",
  };
}

/**
 * The sentence that leads the file access: the User-Data-Owner's access to
 * every file, no access, or the opening of the grant list.
 */
export function accessLead(manifest: ConsentManifest): string {
  const ir = manifest.infraRequirements;
  if (ir?.fileAccessAll) {
    return "This app is the User-Data-Owner: read + write access to all files, including unclassified ones.";
  }
  const name = manifest.name ?? manifest.id ?? "This app";
  return (ir?.fileAccess ?? []).length === 0
    ? `${name} doesn't access any of your files.`
    : `${name} asks for access to these files.`;
}

/** The dependency install an install runs, as `resolveInstallCommand` answers it. */
export type DependencyConsent =
  | { kind: "run"; display: string; cwd: string }
  | { kind: "refused"; display: string; cwd: string; reason: string }
  | { kind: "skip" };

/** What an install says about the dependency install, or null when it runs none. */
export function dependencyConsent(d: DependencyConsent): string | null {
  if (d.kind === "run") {
    return `Install runs ${d.display} in ${d.cwd}, which runs the app\u2019s own install scripts.`;
  }
  if (d.kind === "refused") {
    return `Install will not run ${d.display}: ${d.reason} Run it yourself in ${d.cwd}.`;
  }
  return null;
}

/**
 * What the install dialogs say about the public-sharing capability. One
 * sentence for both the local and the cloud install, so the person approves
 * the same words either way.
 *
 * The sentence names what a link can expose from the app's own grants, so
 * Photos reads "your images and videos" and the Example App "your example
 * files". An app with every file, or with no grant, reads "your files".
 */
export function publicSharingConsent(manifest: ConsentManifest): string | null {
  if (manifest.infraRequirements?.publicSharing !== true) return null;
  const name = manifest.name ?? manifest.id ?? "This app";
  return `${name} can create web links to your ${sharedContentOf(manifest)}. Anyone who has a valid link can view the content you share without signing in.`;
}

/**
 * What the cloud install's consent says about the app's public site, or null
 * when it has none. The site's address is relative, because the dialog does
 * not know which deployment's domain will serve it. A local install shows no
 * such line, and a cloud install of a locally approved app asks again
 * (APP-LIFE-311).
 */
export function publicSiteConsent(manifest: ConsentManifest): string | null {
  if (!manifest.infraRequirements?.publicSite) return null;
  const name = manifest.name ?? manifest.id ?? "This app";
  const path = manifest.id ? `/sites/${manifest.id}/` : "/sites/<app id>/";
  const lines = [
    `When installed in the cloud, ${name} publishes a website at ${path} that anyone on the internet can read without signing in.`,
  ];
  if (manifest.infraRequirements.publicSite.sandbox === false) {
    lines.push(
      "The website turns off its sandbox, so its scripts can act as you in your other cloud apps when you open it while signed in.",
    );
  }
  return lines.join(" ");
}

/**
 * What the cloud install's consent says about the app's background jobs: one
 * line per job, with its name, its sentence and what it may do with the
 * user's data, then a note that each user turns each job on. Empty for an app
 * without jobs. The jobs run only in the cloud, so a local install shows none
 * of these lines (APP-LIFE-019).
 */
export function jobsConsent(manifest: ConsentManifest): string[] {
  const jobs = manifest.infraRequirements?.jobs ?? [];
  if (jobs.length === 0) return [];
  return [
    ...jobs.map(
      (j) =>
        `${j.name}: ${j.description} It may ${j.mode === "read" ? "read" : "read and write"} ` +
        `the data of each user who turns it on.`,
    ),
    "Each user turns each job on separately, and the job runs in the cloud for that user only.",
  ];
}

/** The offline copy's sentence (APP-LIFE-297). */
export const OFFLINE_COPY_CONSENT =
  "Keeps a copy of your data for this app in each browser you use it in, so it works offline.";

/** The shared address's exposure of the offline copy (APP-LIFE-297, APP-LIFE-312). */
export const SHARED_ADDRESS_COPY_CONSENT = "Other apps on the shared address can read this copy.";

/** The same for an app whose copy also holds what other people added (APP-LIFE-1254). */
export const SHARED_ADDRESS_ENTRIES_CONSENT =
  "Other apps on the shared address can read this copy, with the entries that other people added.";

/**
 * The question before a move to the shared address (APP-LIFE-312). It stands
 * alone, without the copy's sentence above it, so it names the copies itself.
 */
export const SHARED_ADDRESS_MOVE_CONSENT =
  "Other apps on the shared address can read members' offline copies.";

/**
 * The same question for an app, whose copies can hold what other people added.
 * `versions` holds the version in the cloud and the one that replaces it.
 */
export function sharedAddressMoveConsent(...versions: readonly ConsentManifest[]): string {
  return versions.some((manifest) => copiedTables(manifest).length > 0)
    ? "Other apps on the shared address can read members' offline copies, with the entries that other people added."
    : SHARED_ADDRESS_MOVE_CONSENT;
}

/** The tables that the users keep together and of which each user's browser keeps a copy. */
function copiedTables(manifest: ConsentManifest): readonly ConsentSharedTable[] {
  return manifest.infraRequirements?.appSharedData?.tables.filter((t) => t.offline === true) ?? [];
}

/**
 * What the cloud install's consent says about the app's offline copy: the
 * copy's sentence, the tables of all users in it (APP-LIFE-1254), then the
 * shared address's exposure when the web app answers there. Empty for an app without the copy. `address` undefined, as when no
 * install is in view, leaves the exposure out.
 */
export function offlineConsent(
  manifest: ConsentManifest,
  address: ConsentAddress | undefined,
): string[] {
  const requested = manifest.infraRequirements;
  if (requested?.offline?.replica !== true) return [];
  const copied = copiedTables(manifest);
  const own =
    copied.length === 0 ||
    (requested.appSpecificSyncable?.tables ?? []).length > 0 ||
    (requested.fileAccess ?? []).length > 0 ||
    requested.fileAccessAll === true;
  return [
    ...(own ? [OFFLINE_COPY_CONSENT] : []),
    ...(copied.length > 0
      ? [`Each user's browser keeps a copy of ${namesOf(copied)}, so the app works offline.`]
      : []),
    ...(address !== "shared"
      ? []
      : [copied.length > 0 ? SHARED_ADDRESS_ENTRIES_CONSENT : SHARED_ADDRESS_COPY_CONSENT]),
  ];
}

/**
 * What the cloud install's consent says about views of a member's library
 * (APP-LIFE-604): one sentence, then the kinds of files, each table with its
 * columns, and the label keys. The sentence holds two texts of the app's author.
 * The list below it comes from the manifest's own rules, so the author's words
 * cannot hide a kind of file or a column. Empty for an app without views, and
 * views exist only in the cloud.
 *
 * An update that opens more than `deployed` did opens it to everybody who has a
 * view already, so the last line says so (ACCESS-607, ACCESS-645).
 */
export function libraryViewsConsent(
  manifest: ConsentManifest,
  deployed: DeployedApp = null,
): string[] {
  const views = manifest.infraRequirements?.libraryViews;
  if (!views) return [];
  const { library, extras } = views.consent;
  const lines = [
    extras === undefined
      ? `You can let another person view your ${library}.`
      : `People whom you let view your ${library} also see ${extras}.`,
  ];
  const types = (manifest.infraRequirements?.fileAccess ?? []).flatMap((g) => g.types);
  if (types.length > 0) lines.push(`Files: ${fileKinds(viewedCategories(types))}`);
  for (const table of views.tables ?? []) {
    const conditions = Object.entries(table.onlyWhere ?? {}).map(([c, v]) => `${c} is ${v}`);
    const only = conditions.length > 0 ? ` (only where ${conditions.join(" and ")})` : "";
    lines.push(`Table ${table.name}: ${table.columns.join(", ")}${only}`);
  }
  const keys = views.labelKeys ?? [];
  if (keys.length > 0) lines.push(`${keys.length === 1 ? "Label" : "Labels"}: ${keys.join(", ")}`);
  if (deployed === "unknown" || (deployed && existingViewsOpenMore(deployed, manifest))) {
    const app = manifest.name ?? manifest.id ?? "this app";
    lines.push(
      `People who already view another person's ${library} in ${app} will also see what this version adds.`,
    );
  }
  return lines;
}

/**
 * What the cloud install's consent says about the data that all users of the
 * app keep together (APP-LIFE-638): the tables, who changes an entry in each,
 * the files (APP-LIFE-780), and who counts as a user. Empty for an app without such tables.
 */
export function sharedDataConsent(manifest: ConsentManifest): string[] {
  const shared = manifest.infraRequirements?.appSharedData;
  const tables = (shared?.tables ?? []).filter((t) => t.in !== "groups");
  const app = nameOf(manifest);
  const lines = [
    ...(tables.length > 0 ? [`All users of ${app} read together: ${namesOf(tables)}.`] : []),
    ...tables.map(({ name, changeBy }) =>
      changeBy === "author"
        ? `${name}: only the person who added an entry can change it. An admin can delete it.`
        : `${name}: every user can change and delete every entry.`,
    ),
    ...alongConsent(tables),
    ...(keepsFilesFor(shared?.files, "everyone")
      ? [
          `All users of ${app} keep files together. ${app} decides who can open, add and remove a file.`,
        ]
      : []),
  ];
  return lines.length > 0 ? [...lines, whoCountsAsUser(app)] : [];
}

/**
 * What the cloud install's consent says about the tables whose entries belong to
 * groups (APP-LIFE-962), and about files in groups (APP-LIFE-1191). Empty for an
 * app without such tables, which keeps no files in groups either.
 */
export function groupsConsent(manifest: ConsentManifest): string[] {
  const shared = manifest.infraRequirements?.appSharedData;
  const tables = (shared?.tables ?? []).filter((t) => t.in === "groups");
  if (tables.length === 0) return [];
  const app = nameOf(manifest);
  return [
    `Groups keep the entries of: ${namesOf(tables)}. Any user of ${app} can create a group, and this person chooses who reads and who changes its entries.`,
    ...tables.map(({ name, changeBy }) =>
      changeBy === "author"
        ? `${name}: only the person who added an entry can change it. The owner of the group can delete it.`
        : `${name}: everyone who can write in a group can change and delete its entries.`,
    ),
    ...alongConsent(tables),
    ...(keepsFilesFor(shared?.files, "groups")
      ? [
          "Groups keep files. Everyone in a group can open its files, and everyone who can write in the group can add and remove them.",
        ]
      : []),
    ...(sharedDataConsent(manifest).length === 0 ? [whoCountsAsUser(app)] : []),
  ];
}

/**
 * Which entries go along when somebody deletes another one (APP-LIFE-1291). The
 * person who deletes may have no right over such an entry alone. Each sentence says
 * "delete" and no more, because the database keeps the values.
 */
function alongConsent(tables: readonly ConsentSharedTable[]): string[] {
  return tables.flatMap(({ name }) => {
    const parts = tables.filter((t) => t.belongsTo?.some(({ table }) => table === name));
    if (parts.length === 0) return [];
    const names = listOf(parts.map((t) => t.name));
    const files = parts.some((t) => t.holdsFiles === true) ? ", with its files" : "";
    return [
      `Deleting an entry of ${name} also deletes what belongs to it in ${names}${files}, whoever added it.`,
    ];
  });
}

/** Names as a phrase, such as "comments, notes and relations". */
const listOf = (names: readonly string[]) =>
  names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

const nameOf = (manifest: ConsentManifest) => manifest.name ?? manifest.id ?? "this app";
const namesOf = (tables: readonly ConsentSharedTable[]) => tables.map((t) => t.name).join(", ");
const whoCountsAsUser = (app: string) => `Accounts with "All apps" are users of ${app} too.`;

/** Whether a view that exists already opens anything under `next` that it does not open now. */
function existingViewsOpenMore(
  { manifest, hasViews }: Exclude<DeployedApp, null | "unknown">,
  next: ConsentManifest,
): boolean {
  // A version without a list closes each view and keeps it, so the next version
  // with a list opens it again (ACCESS-645).
  return manifest?.infraRequirements?.libraryViews
    ? viewsOpenMore(manifest, next)
    : hasViews === true;
}

/** Whether a view opens anything under `next` that it did not open under `current`. */
function viewsOpenMore(current: ConsentManifest, next: ConsentManifest): boolean {
  const before = current.infraRequirements?.libraryViews;
  const after = next.infraRequirements?.libraryViews;
  if (!before || !after) return false;
  const typesOf = (m: ConsentManifest) =>
    (m.infraRequirements?.fileAccess ?? []).flatMap((g) => g.types);
  const adds = (from: readonly string[], to: readonly string[]) =>
    to.some((v) => !from.includes(v));
  return (
    adds(typesOf(current), typesOf(next)) ||
    adds(before.labelKeys ?? [], after.labelKeys ?? []) ||
    (after.tables ?? []).some((table) => {
      const old = before.tables?.find((t) => t.name === table.name);
      if (!old || adds(old.columns, table.columns)) return true;
      // A condition that went away or changed lets other rows through.
      return (
        (old.recordColumn !== undefined && old.recordColumn !== table.recordColumn) ||
        Object.entries(old.onlyWhere ?? {}).some(([c, v]) => table.onlyWhere?.[c] !== v)
      );
    })
  );
}

/** The entry with every order that means nothing removed, so equal lists compare equal. */
function comparableViews(views: ConsentLibraryViews | undefined): unknown {
  if (!views) return null;
  return {
    library: views.consent.library,
    extras: views.consent.extras ?? null,
    labelKeys: [...(views.labelKeys ?? [])].sort(),
    tables: (views.tables ?? [])
      .map((t) => ({
        name: t.name,
        columns: [...t.columns].sort(),
        recordColumn: t.recordColumn ?? null,
        onlyWhere: Object.entries(t.onlyWhere ?? {}).sort(([a], [b]) => a.localeCompare(b)),
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/** The cloud-only permissions `manifest` asks for, in the consent's order. */
export function cloudOnlyPermissions(manifest: ConsentManifest): CloudOnlyPermission[] {
  const ir = manifest.infraRequirements;
  return [
    ...(ir?.publicSite ? (["public-website"] as const) : []),
    ...((ir?.jobs ?? []).length > 0 ? (["background-jobs"] as const) : []),
    ...(ir?.offline?.replica === true ? (["offline-copy"] as const) : []),
    ...(ir?.libraryViews ? (["library-views"] as const) : []),
    ...((ir?.appSharedData?.tables ?? []).length > 0 ? (["app-shared-data"] as const) : []),
  ];
}

/** The grant categories as a lowercase phrase, such as "images and videos". */
function sharedContentOf(manifest: ConsentManifest): string {
  const ir = manifest.infraRequirements;
  if (ir?.fileAccessAll) return "files";
  const types = (ir?.fileAccess ?? []).flatMap((g) => g.types);
  const names = lowercaseNamesOf(types);
  if (names.length === 0) return "files";
  return listOf(names);
}

/**
 * A grant's file categories, named in the plural for the install prompt.
 *
 * One entry per category an app may be granted, plus `other`. A category
 * missing here shows as its raw id, so `consent-category-names.test.ts` checks
 * the map against the registry's `APP_GRANTABLE_CATEGORIES`.
 */
const CATEGORY_NAMES: Record<string, string> = {
  image: "Images",
  video: "Videos",
  audio: "Audio",
  document: "Documents",
  text: "Text files",
  code: "Code files",
  font: "Fonts",
  archive: "Archives",
  data: "Data files",
  model3d: "3D models",
  example: "Example files",
  other: "Other files",
};

export function categoriesOf(types: readonly string[]): string {
  return categoryNamesOf(types).join(", ");
}

/** The names of {@link categoriesOf} inside a line, such as "images, videos". */
export function fileKinds(typesOrCategories: readonly string[]): string {
  return lowercaseNamesOf(typesOrCategories).join(", ");
}

function lowercaseNamesOf(types: readonly string[]): string[] {
  return categoryNamesOf(types).map((n) =>
    /^[A-Z][a-z]/.test(n) ? n[0]!.toLowerCase() + n.slice(1) : n,
  );
}

/** Each category's name once, in the order the types list them. */
function categoryNamesOf(types: readonly string[]): string[] {
  const prefixes = [...new Set(types.map((t) => t.split("/")[0] ?? t))];
  return prefixes.map((p) => CATEGORY_NAMES[p] ?? p);
}

/**
 * Whether `next` asks for anything the consent dialog shows that `current`
 * does not — different file access, public links, a public website, a public
 * website without its sandbox, an offline copy, another list for views, or
 * other shared tables, rules, copies of them or entries that go along, or files that other people keep
 * together — so
 * updating an installed app to it needs the user's approval again.
 */
export function consentDiffers(current: ConsentManifest, next: ConsentManifest): boolean {
  const grants = (m: ConsentManifest) => ({
    all: m.infraRequirements?.fileAccessAll === true,
    publicSharing: m.infraRequirements?.publicSharing === true,
    publicSite: m.infraRequirements?.publicSite !== undefined,
    publicSiteSandbox: m.infraRequirements?.publicSite?.sandbox !== false,
    offlineCopy: m.infraRequirements?.offline?.replica === true,
    libraryViews: comparableViews(m.infraRequirements?.libraryViews),
    sharedTables: (m.infraRequirements?.appSharedData?.tables ?? [])
      .map(
        (t) =>
          `${t.name} by ${t.changeBy}${t.in === "groups" ? " in groups" : ""}` +
          (t.offline === true ? " offline" : "") +
          (t.holdsFiles === true ? " holding files" : "") +
          [...(t.belongsTo ?? [])]
            .map(({ table, field }) => ` with ${table} by ${field}`)
            .sort()
            .join(""),
      )
      .sort(),
    sharedFiles: SHARED_FILE_KEEPERS.filter((keeper) =>
      keepsFilesFor(m.infraRequirements?.appSharedData?.files, keeper),
    ),
    fileAccess: (m.infraRequirements?.fileAccess ?? [])
      .map((f) => ({
        types: [...f.types].sort(),
        access: f.access,
        metadataWrite: f.metadataWrite === true,
      }))
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  });
  return JSON.stringify(grants(current)) !== JSON.stringify(grants(next));
}

/**
 * The consent words as lines of text, in the order Admin's dialog shows them:
 * the file access, public links, the public website, background jobs, the
 * offline copy, views of a library, the data that all users keep together, then
 * the dependency install. The terminal installs print these lines before they
 * ask. A local install leaves out every cloud-only line.
 */
export function consentLines(
  manifest: ConsentManifest & { infraRequirements?: { fileAccess?: ReadonlyArray<ConsentGrant> } },
  install: DependencyConsent,
  where: ConsentTarget,
): string[] {
  const lines = [accessLead(manifest)];
  if (!manifest.infraRequirements?.fileAccessAll) {
    for (const g of manifest.infraRequirements?.fileAccess ?? []) {
      const { files, metadata } = grantPermissions(g);
      lines.push(`  - ${categoriesOf(g.types)}: files ${files}, metadata ${metadata}`);
      lines.push(`    ${g.types.map((t) => t.split("/")[1] ?? t).join(", ")}`);
    }
  }
  const publicLinks = publicSharingConsent(manifest);
  if (publicLinks) lines.push("", `Public links: ${publicLinks}`);
  if (where.target === "cloud") {
    const publicSite = publicSiteConsent(manifest);
    if (publicSite) lines.push("", `Public website: ${publicSite}`);
    const jobLines = jobsConsent(manifest);
    if (jobLines.length > 0) lines.push("", "Background jobs:", ...jobLines.map((l) => `  - ${l}`));
    const offline = offlineConsent(manifest, where.address);
    if (offline.length > 0) lines.push("", "Offline copy:", ...offline.map((l) => `  - ${l}`));
    const views = libraryViewsConsent(manifest, where.deployed);
    if (views.length > 0) lines.push("", "Library views:", ...views.map((l) => `  - ${l}`));
    const together = sharedDataConsent(manifest);
    if (together.length > 0) {
      lines.push("", "Shared by all users:", ...together.map((l) => `  - ${l}`));
    }
    const groups = groupsConsent(manifest);
    if (groups.length > 0) lines.push("", "Shared in groups:", ...groups.map((l) => `  - ${l}`));
  }
  const dependencies = dependencyConsent(install);
  if (dependencies) lines.push("", dependencies);
  return lines;
}
