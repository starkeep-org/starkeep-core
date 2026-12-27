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
  FIELD_HLCS_COLUMN,
  LOGICAL_COLUMN_TYPES,
  OWNER_COLUMN,
} from "@starkeep/protocol-primitives";

/** The columns that the installers add to an app's own. An app may name `created_by` in a personal table. */
const ADDED_BY_INSTALL = [FIELD_HLCS_COLUMN, OWNER_COLUMN];

/**
 * @param info the registry's description of the table.
 * @param stored the type of each column that the table has, by its name.
 * @param typeOf the database's type for a type of the manifest.
 */
export function storedTable(
  info: AppSyncableTableInfo,
  stored: ReadonlyMap<string, string>,
  typeOf: (type: AppSyncableColumnInfo["type"]) => string,
): StoredTable {
  const shared = info.changeBy !== undefined;
  const isOwn = (name: string) =>
    !SYSTEM_COLUMN_NAMES.has(name) &&
    !ADDED_BY_INSTALL.includes(name) &&
    !(shared && name === AUTHOR_COLUMN);
  const declared = new Set(info.columns.map((c) => c.name));
  return {
    name: info.name,
    shared,
    columns: info.columns.filter((c) => isOwn(c.name)),
    kept: [...stored]
      .filter(([name]) => isOwn(name) && !declared.has(name))
      .map(([name, type]) => ({
        name,
        types: LOGICAL_COLUMN_TYPES.filter((t) => typeOf(t) === type),
      })),
  };
}
