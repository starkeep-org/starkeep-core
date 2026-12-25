import { protocolSatisfies } from "@starkeep/protocol-primitives";
import type { AppManifest, LibraryViewTable, SyncableTable } from "./schema.js";

const WHERE = "infraRequirements.libraryViews";

/** The first protocol version with views. */
const FIRST_PROTOCOL = "1.3.0";

/**
 * The columns that the platform adds to every table of an app. They say who
 * wrote a row on which device, so no view opens them, whatever the manifest
 * declares. A name that starts with `_starkeep_` belongs to the platform too.
 */
const PLATFORM_COLUMNS: ReadonlySet<string> = new Set([
  "user_id",
  "updated_at",
  "deleted_at",
  "node_id",
]);

function isPlatformColumn(column: string): boolean {
  return PLATFORM_COLUMNS.has(column) || column.startsWith("_starkeep_");
}

/** Why the manifest's list for views is not sound, one line each. Empty without a list. */
export function libraryViewsProblems(manifest: AppManifest): string[] {
  const { libraryViews: views, labelKeys, appSpecificSyncable } = manifest.infraRequirements;
  if (!views) return [];
  const problems: string[] = [];

  if (!manifest.targets.includes("cloud")) {
    problems.push(`${WHERE} is declared but targets omits "cloud". Views exist only in the cloud.`);
  }
  if (!protocolSatisfies(FIRST_PROTOCOL, manifest.protocolMinVersion)) {
    problems.push(
      `${WHERE} needs protocolMinVersion "${FIRST_PROTOCOL}" or later (got ` +
        `"${manifest.protocolMinVersion}"), so an older platform refuses the app by its version`,
    );
  }
  if (manifest.infraRequirements.fileAccessAll) {
    problems.push(
      `${WHERE} cannot stand beside fileAccessAll, because a view would open every file`,
    );
  }

  const opensMore = views.labelKeys.length > 0 || views.tables.length > 0;
  if (opensMore && views.consent.extras === undefined) {
    problems.push(`${WHERE}.consent.extras is missing. Name what labelKeys and tables show.`);
  }
  if (!opensMore && views.consent.extras !== undefined) {
    problems.push(`${WHERE}.consent.extras names more than the list opens`);
  }

  for (const key of repeated(views.labelKeys)) {
    problems.push(`${WHERE}.labelKeys: duplicate key "${key}"`);
  }
  for (const key of views.labelKeys) {
    if (!labelKeys.some((declared) => declared.key === key)) {
      problems.push(`${WHERE}.labelKeys: "${key}" is not in infraRequirements.labelKeys`);
    }
  }

  for (const name of repeated(views.tables.map((t) => t.name))) {
    problems.push(`${WHERE}.tables: duplicate table "${name}"`);
  }
  for (const table of views.tables) {
    const declared = appSpecificSyncable.tables.find((t) => t.name === table.name);
    if (!declared) {
      problems.push(`${WHERE}.tables: "${table.name}" is not a table of appSpecificSyncable`);
      continue;
    }
    problems.push(...tableProblems(table, declared));
  }
  return problems;
}

function tableProblems(table: LibraryViewTable, declared: SyncableTable): string[] {
  const where = `${WHERE}.tables["${table.name}"]`;
  const problems = repeated(table.columns).map((c) => `${where}.columns: duplicate column "${c}"`);
  const conditions = Object.entries(table.onlyWhere ?? {});

  for (const [field, columns] of [
    ["columns", table.columns],
    ["onlyWhere", conditions.map(([column]) => column)],
  ] as const) {
    for (const column of new Set(columns)) {
      if (isPlatformColumn(column)) {
        problems.push(
          `${where}.${field}: only the platform writes "${column}", and no view opens it`,
        );
      } else if (!declared.columns.some((c) => c.name === column)) {
        problems.push(`${where}.${field}: the table does not declare "${column}"`);
      }
    }
  }

  const keys = declared.columns.filter((c) => c.primaryKey).map((c) => c.name);
  // The page token of a list holds the key, so a key that the list left out
  // would reach the viewer without the operator's approval.
  for (const key of keys) {
    if (!table.columns.includes(key)) {
      problems.push(`${where}.columns: add "${key}", the table's key, which every request shows`);
    }
  }
  if (table.recordColumn !== undefined && (keys.length !== 1 || keys[0] !== table.recordColumn)) {
    problems.push(
      `${where}.recordColumn: "${table.recordColumn}" is not the table's only key, ` +
        `so it cannot name one record's row`,
    );
  }
  // The data server reads the row that the request names, so the consent would
  // print a condition that nothing holds.
  if (table.recordColumn !== undefined && table.recordColumn in (table.onlyWhere ?? {})) {
    problems.push(
      `${where}.onlyWhere: a request names the "${table.recordColumn}", so no condition can limit it`,
    );
  }

  for (const [column, value] of conditions) {
    const type = declared.columns.find((c) => c.name === column)?.type;
    if (type !== undefined && !fits(type, value)) {
      problems.push(
        `${where}.onlyWhere: ${JSON.stringify(value)} is no value of "${column}", a column of type ${type}`,
      );
    }
  }
  return problems;
}

/** Whether a condition's value has the type of its column. Other types take no condition. */
function fits(type: string, value: string | number | boolean): boolean {
  if (type === "boolean") return typeof value === "boolean";
  if (type === "integer" || type === "bigint") return typeof value === "number";
  return type === "text" && typeof value === "string";
}

function repeated(values: readonly string[]): string[] {
  return [...new Set(values.filter((v, i) => values.indexOf(v) !== i))];
}
