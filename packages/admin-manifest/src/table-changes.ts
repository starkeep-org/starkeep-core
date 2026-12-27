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
  readonly columns?: readonly TableField[];
}

/** The parts of a manifest that declare tables. */
export interface TablesManifest {
  readonly id?: string;
  readonly name?: string;
  readonly infraRequirements?: {
    readonly appSpecificSyncable?: { readonly tables?: readonly DeclaredTable[] };
    readonly appSharedData?: { readonly tables: readonly DeclaredTable[] };
  };
}

/** A table that exists, with the fields that its app last declared. */
export interface StoredTable {
  readonly name: string;
  /** Whether all users of the app keep its entries together. */
  readonly shared: boolean;
  readonly columns: readonly TableField[];
  /**
   * The fields that the app no longer declares, with each type that their
   * columns can hold. Empty for a column from an older platform, whose type has
   * no name in a manifest, so nobody knows of a harm.
   */
  readonly kept?: ReadonlyArray<{ readonly name: string; readonly types: readonly string[] }>;
}

function tablesOf(manifest: TablesManifest): StoredTable[] {
  const { appSpecificSyncable, appSharedData } = manifest.infraRequirements ?? {};
  return [
    ...(appSpecificSyncable?.tables ?? []).map((t) => ({ ...t, shared: false })),
    ...(appSharedData?.tables ?? []).map((t) => ({ ...t, shared: true })),
  ].map((t) => ({ name: t.name, shared: t.shared, columns: t.columns ?? [] }));
}

const isRequired = (field: TableField) => Boolean(field.notNull || field.primaryKey);
const keyOf = (fields: readonly TableField[]) =>
  fields
    .filter((f) => f.primaryKey)
    .map((f) => f.name)
    .sort()
    .join(" ");

/** Why the tables that exist cannot follow the manifest, one sentence each. Empty when they can. */
export function tableChangeProblems(
  stored: readonly StoredTable[],
  next: TablesManifest,
): string[] {
  const app = next.name ?? next.id ?? "The app";
  const declared = tablesOf(next);
  return declared.flatMap((table) => {
    const at = `"${table.name}"`;
    const old = stored.find((t) => t.name === table.name && t.shared === table.shared);
    if (!old) {
      // A table with the other kind of entries, unless the app keeps declaring that one.
      if (!stored.some((t) => t.name === table.name)) return [];
      const [from, to] = table.shared ? ["personal", "shared"] : ["shared", "personal"];
      return [
        `${app} cannot turn ${at} from a ${from} table into a ${to} one. Add a new table instead.`,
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
    for (const field of table.columns) {
      const { name, type } = field;
      const before = old.columns.find((f) => f.name === name);
      if (!before) {
        const kept = old.kept?.find((f) => f.name === name);
        if (kept?.types[0] && !kept.types.includes(type)) retype(name, kept.types[0], type);
        else if (isRequired(field)) {
          problems.push(
            `${app} cannot add the required field "${name}" to ${at}, because the entries that exist have no value. Make the field optional.`,
          );
        }
      } else if (before.type !== type) retype(name, before.type, type);
      else if (isRequired(field) && !isRequired(before)) {
        problems.push(
          `${app} cannot make "${name}" in ${at} required, because an entry that exists may have no value. Keep the field optional.`,
        );
      } else if (!isRequired(field) && isRequired(before)) {
        problems.push(
          `${app} cannot make "${name}" in ${at} optional, because the table still refuses an entry without a value. Keep the field required.`,
        );
      }
    }
    for (const { name } of old.columns.filter(isRequired)) {
      if (table.columns.some((f) => f.name === name)) continue;
      problems.push(
        `${app} cannot leave out the required field "${name}" of ${at}, because the table still refuses an entry without a value. Keep the field.`,
      );
    }
    return problems;
  });
}

/** {@link tableChangeProblems} for an install that runs `installed`, before anybody asks its database. */
export function updateProblems(installed: TablesManifest, next: TablesManifest): string[] {
  return tableChangeProblems(tablesOf(installed), next);
}
