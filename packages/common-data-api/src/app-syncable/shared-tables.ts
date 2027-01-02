import {
  AUTHOR_COLUMN,
  FIELD_HLCS_COLUMN,
  sharedTableStoredAs,
} from "@starkeep/protocol-primitives";
import { appSyncableTableInfo, type DeclaredColumn } from "./columns.js";
import type { AppSyncableTableInfo, EntryLink } from "./types.js";

/** A table of an app's shared data, of all users or of groups, as a manifest declares it. */
export interface DeclaredSharedTable<C extends DeclaredColumn = DeclaredColumn> {
  readonly name: string;
  readonly columns: readonly C[];
  readonly changeBy: string;
  readonly offline?: boolean | undefined;
  readonly in?: "groups" | undefined;
  readonly belongsTo?: readonly EntryLink[] | undefined;
  readonly numberedBy?: string | undefined;
  readonly holdsFiles?: boolean | undefined;
}

/** The author's column, as an installer creates it beside the declared ones. */
const AUTHOR = { name: AUTHOR_COLUMN, type: "text", notNull: true, primaryKey: false } as const;
/** The platform's column for the HLC of each field. */
const HLCS = { name: FIELD_HLCS_COLUMN, type: "text", notNull: false, primaryKey: false } as const;

/**
 * A shared table as an installer creates it: with the statements of a personal
 * table, under the name that no personal table can have, and with the two
 * columns that a shared table has from the start.
 */
export function sharedTableToCreate<T extends DeclaredSharedTable>(
  table: T,
): Omit<T, "columns"> & { columns: (T["columns"][number] | typeof AUTHOR | typeof HLCS)[] } {
  return {
    ...table,
    name: sharedTableStoredAs(table.name, table.in),
    columns: [...table.columns, AUTHOR, HLCS],
  };
}

/**
 * The registry's description of a shared table, under the name that the app
 * uses.
 */
export function sharedTableInfo(table: DeclaredSharedTable): AppSyncableTableInfo {
  return {
    ...appSyncableTableInfo(table.name, [...table.columns, AUTHOR]),
    fieldHlcs: true,
    changeBy: table.changeBy,
    ...(table.offline === true ? { offline: true as const } : {}),
    ...(table.in === "groups" ? { in: table.in } : {}),
    ...(table.belongsTo ? { belongsTo: table.belongsTo } : {}),
    ...(table.numberedBy === undefined ? {} : { numberedBy: table.numberedBy }),
    ...(table.holdsFiles === true ? { holdsFiles: true as const } : {}),
  };
}
