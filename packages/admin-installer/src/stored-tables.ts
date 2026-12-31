/**
 * The tables that an app already has, as an install compares them with the new
 * manifest (`tableChangeProblems`): on this computer or in the cloud, of an
 * installed app or of data that an uninstall kept.
 */
import type { StoredTable } from "@starkeep/admin-manifest/table-changes";
import {
  SYSTEM_COLUMN_NAMES,
  type AppSyncableColumnInfo,
  type AppSyncableTableInfo,
} from "@starkeep/common-data-api";
import {
  AUTHOR_COLUMN,
  COPY_SET_COLUMN,
  COPY_WAITING_COLUMN,
  FIELD_HLCS_COLUMN,
  LOGICAL_COLUMN_TYPES,
  OWNER_COLUMN,
} from "@starkeep/protocol-primitives";

/** The columns that the installers add to an app's own. An app may name `created_by` in a personal table. */
const ADDED_BY_INSTALL = [FIELD_HLCS_COLUMN, OWNER_COLUMN, COPY_SET_COLUMN, COPY_WAITING_COLUMN];

/**
 * @param registered the texts of the registry, or of the record of kept data,
 *   that describe the app's tables. An entry from before column types says
 *   nothing to compare with, and only the install that asks can repair it.
 * @param typesOf the type of each column that a table has, by its name.
 * @param typeOf the database's type for a type of the manifest.
 */
export function storedTables(
  registered: readonly unknown[],
  typesOf: (table: AppSyncableTableInfo) => ReadonlyMap<string, string>,
  typeOf: (type: AppSyncableColumnInfo["type"]) => string,
): StoredTable[] {
  return registered
    .filter((json) => typeof json === "string")
    .flatMap((json) => JSON.parse(json) as AppSyncableTableInfo[])
    .filter((info) => info.columns?.length > 0)
    .map((info) => {
      const shared = info.changeBy !== undefined;
      const isOwn = (name: string) =>
        !SYSTEM_COLUMN_NAMES.has(name) &&
        !ADDED_BY_INSTALL.includes(name) &&
        !(shared && name === AUTHOR_COLUMN);
      const names = info.columns.map((c) => c.name);
      return {
        name: info.name,
        shared,
        ...(info.in === "groups" ? { groups: true } : {}),
        // The entry ends with the platform's columns. Before them, an older app
        // may have declared a name that the platform uses too.
        columns: info.columns.filter(
          ({ name }, i) => isOwn(name) || name === OWNER_COLUMN || names.indexOf(name, i + 1) > i,
        ),
        kept: [...typesOf(info)]
          .filter(([name]) => isOwn(name) && !names.includes(name))
          .map(([name, type]) => ({
            name,
            types: LOGICAL_COLUMN_TYPES.filter((t) => typeOf(t) === type),
          })),
      };
    });
}
