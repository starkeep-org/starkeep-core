/**
 * What an update of an app may change in its tables. A table keeps the columns
 * that it was made with and can only gain optional ones, because devices hold
 * its rows in several versions at once and no update can convert them.
 *
 * Free of imports, because Admin's update dialog runs it in the browser.
 */

/** A field as a manifest declares it, or as the registry describes it. */
export interface TableField {
  readonly name: string;
  readonly type: string;
  readonly notNull?: boolean;
  readonly primaryKey?: boolean;
}

interface DeclaredTable {
  readonly name: string;
  /** Set in a shared table whose entries belong to groups. */
  readonly in?: string;
  /** The field in which Starkeep numbers the entries of a shared table. */
  readonly numberedBy?: string;
  readonly columns?: readonly TableField[];
}

/** The parts of a manifest that declare tables. */
export interface TablesManifest {
  readonly id?: string;
  readonly name?: string;
  readonly version?: string;
  readonly infraRequirements?: {
    readonly appSpecificSyncable?: { readonly tables?: readonly DeclaredTable[] };
    readonly appSharedData?: { readonly tables: readonly DeclaredTable[] };
  };
}

/** A table that exists, with the fields that its app last declared. */
export interface StoredTable {
  readonly name: string;
  /** Whether the entries belong to all users of the app, or to groups of them. */
  readonly shared: boolean;
  /** Whether the entries of a shared table belong to groups. */
  readonly groups?: boolean;
  readonly columns: readonly TableField[];
  /**
   * The fields that can hold no number twice, so Starkeep can number the entries
   * in them. A table keeps such a field also after a version without it.
   */
  readonly numbered?: readonly string[];
  /**
   * The fields that the app no longer declares, with each type that their
   * columns can hold. Empty for a column from an older platform, whose type has
   * no name in a manifest, so nobody knows of a harm.
   */
  readonly kept?: ReadonlyArray<{
    readonly name: string;
    readonly types: readonly string[];
    /** Whether no entry has a value in it, as after an install that stopped halfway. */
    readonly empty?: boolean;
  }>;
}

interface NextTable extends StoredTable {
  readonly numberedBy?: string;
}

function tablesOf(manifest: TablesManifest): NextTable[] {
  const { appSpecificSyncable, appSharedData } = manifest.infraRequirements ?? {};
  return [
    ...(appSpecificSyncable?.tables ?? []).map((t) => ({ ...t, shared: false })),
    ...(appSharedData?.tables ?? []).map((t) => ({ ...t, shared: true })),
  ].map((t) => ({
    name: t.name,
    shared: t.shared,
    ...(t.shared && t.in === "groups" ? { groups: true } : {}),
    ...(t.shared && t.numberedBy !== undefined
      ? { numberedBy: t.numberedBy, numbered: [t.numberedBy] }
      : {}),
    columns: t.columns ?? [],
  }));
}

/** Whose entries a table holds, as a sentence names it. No update changes it. */
function kindOf({ shared, groups }: StoredTable): string {
  if (!shared) return "a personal table";
  return groups ? "a shared table with groups" : "a shared table of all users";
}

/** The platform overwrites a value under these names in every row, and nobody hears of it. */
const PLATFORM_COLUMNS = ["user_id", "node_id"];

const isRequired = (field: TableField) => Boolean(field.notNull || field.primaryKey);
const keyOf = (fields: readonly TableField[]) =>
  fields
    .filter((f) => f.primaryKey)
    .map((f) => f.name)
    .sort()
    .join(" ");

/**
 * Whether `next` is a later version than `installed`. An app may write a version
 * in any form. The text behind the first "-" names a pre-release, so 1.0.0 is
 * later than 1.0.0-beta. A "v" in front says nothing, so 1.0.1 is later than
 * v1.0.0.
 */
function isLater(next: string, installed: string): boolean {
  const [to, from] = [next, installed].map((version) => version.replace(/^v/i, ""));
  const release = (version: string) => version.split("-", 1)[0];
  const isPreRelease = to.includes("-");
  if (release(to) === release(from) && isPreRelease !== from.includes("-")) {
    return !isPreRelease;
  }
  return to.localeCompare(from, "en", { numeric: true }) > 0;
}

/**
 * Why the tables that exist cannot follow the manifest, one sentence each. Empty
 * when they can.
 *
 * A later version than `installed` keeps every field, because a device that
 * installs it for the first time could not store the entries with a value in the
 * missing one. A step back may leave a field out. Without `installed`, as over
 * data that an uninstall kept, nobody knows which of the two it is.
 */
export function tableChangeProblems(
  stored: readonly StoredTable[],
  next: TablesManifest,
  installed?: string,
): string[] {
  const app = next.name ?? next.id ?? "The app";
  const keepsFields =
    next.version !== undefined && installed !== undefined && isLater(next.version, installed);
  return tablesOf(next).flatMap((table) => {
    const at = `"${table.name}"`;
    const old = stored.find((t) => t.name === table.name && kindOf(t) === kindOf(table));
    if (!old) {
      // A table with the other kind of entries, unless the app keeps declaring that one.
      const other = stored.find((t) => t.name === table.name);
      if (!other) return [];
      return [
        `${app} cannot turn ${at} from ${kindOf(other)} into ${kindOf(table)}. Add a new table instead.`,
      ];
    }
    if (keyOf(old.columns) !== keyOf(table.columns)) {
      return [`${app} cannot change the key of ${at}. Add a new table instead.`];
    }
    const problems: string[] = [];
    const retype = (field: string, from: string, to: string) =>
      problems.push(
        `${app} cannot change the type of "${field}" in ${at} from ${from} to ${to}. Add a new field instead.`,
      );
    for (const before of old.columns) {
      const { name, type } = before;
      const field = table.columns.find((f) => f.name === name);
      if (field && field.type !== type) retype(name, type, field.type);
      else if ((field !== undefined && isRequired(field)) !== isRequired(before)) {
        problems.push(
          `${app} must declare "${name}" in ${at} as before, because the table cannot change whether an entry needs a value.`,
        );
      } else if (!field && keepsFields) {
        problems.push(
          `${app} cannot leave out the field "${name}" of ${at}, because a new device could not store the entries that have a value in it. Keep the field in the manifest.`,
        );
      }
    }
    for (const field of table.columns) {
      const { name, type } = field;
      if (old.columns.some((f) => f.name === name)) continue;
      const kept = old.kept?.find((f) => f.name === name);
      if (PLATFORM_COLUMNS.includes(name)) {
        problems.push(
          `${app} cannot add the field "${name}" to ${at}, because Starkeep keeps a value of its own under this name. Choose another name.`,
        );
      } else if (kept?.types[0] && !kept.types.includes(type)) retype(name, kept.types[0], type);
      else if (isRequired(field)) {
        problems.push(
          `${app} cannot add the required field "${name}" to ${at}, because the entries that exist have no value. Make the field optional.`,
        );
      }
    }
    return [...problems, ...numberProblems(app, at, old, table)];
  });
}

/**
 * Starkeep numbers the entries in a field for as long as the field exists. A field
 * that an app filled itself can hold one number twice, so it never becomes one.
 */
function numberProblems(app: string, at: string, old: StoredTable, next: NextTable): string[] {
  const { numberedBy } = next;
  const numbered = old.numbered ?? [];
  const exists = (name: string) =>
    [...old.columns, ...(old.kept ?? []).filter((f) => !f.empty)].some((f) => f.name === name);
  return [
    ...(numberedBy !== undefined && exists(numberedBy) && !numbered.includes(numberedBy)
      ? [
          `${app} cannot name "${numberedBy}" in ${at} for the numbers of Starkeep, because the field exists already and can hold one number twice. Add a new field instead.`,
        ]
      : []),
    ...numbered
      .filter((name) => name !== numberedBy && next.columns.some((f) => f.name === name))
      .map(
        (name) =>
          `${app} must keep "numberedBy": "${name}" in ${at}, because Starkeep has numbered the entries in this field.`,
      ),
  ];
}

/** {@link tableChangeProblems} for an install that runs `installed`, before anybody asks its database. */
export function updateProblems(installed: TablesManifest, next: TablesManifest): string[] {
  return tableChangeProblems(tablesOf(installed), next, installed.version);
}
