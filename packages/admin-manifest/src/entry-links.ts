/**
 * The rules for a shared table whose entries belong to entries of another one,
 * and for a field in which Starkeep numbers the entries (STA-679).
 */
import type { AppSharedTable } from "./schema.js";

/** The first key of these rules that the table declares, or undefined. */
export function entryLinkKey(table: AppSharedTable): "belongsTo" | "numberedBy" | undefined {
  if (table.belongsTo) return "belongsTo";
  return table.numberedBy === undefined ? undefined : "numberedBy";
}

/** Why the table's `belongsTo` and `numberedBy` are not sound, one text each without the table's place. */
export function entryLinkProblems(
  table: AppSharedTable,
  tables: readonly AppSharedTable[],
): string[] {
  return [...belongingProblems(table, tables), ...numberProblems(table)];
}

const kindOf = (table: AppSharedTable) =>
  table.in === "groups" ? "entries of groups" : "entries of all users";

function belongingProblems(table: AppSharedTable, tables: readonly AppSharedTable[]): string[] {
  const links = table.belongsTo ?? [];
  return links.flatMap(({ table: name, field }, i) => {
    const at = `belongsTo "${name}"`;
    if (name === table.name) return [`${at}: an entry cannot belong to its own table`];
    const other = tables.find((t) => t.name === name);
    if (!other) return [`${at}: appSharedData has no such table`];
    const problems: string[] = [];
    if (other.in !== table.in) {
      problems.push(
        `${at}: one table holds ${kindOf(table)} and the other ${kindOf(other)}. Both must hold the same`,
      );
    }
    if (other.belongsTo) {
      problems.push(`${at}: this table belongs to another one, and only one step is possible`);
    }
    if (links.findIndex((link) => link.field === field) < i) {
      problems.push(`${at}: another line of belongsTo names the field "${field}" already`);
    }
    const keys = other.columns.filter((column) => column.primaryKey);
    const column = table.columns.find((c) => c.name === field);
    if (keys.length > 1) {
      problems.push(`${at}: its key has ${keys.length} columns, and one field can hold only one`);
    } else if (!column) {
      problems.push(`${at}: the table has no field "${field}"`);
    } else if (keys[0] && column.type !== keys[0].type) {
      problems.push(
        `${at}: the field "${field}" has the type ${column.type}, and the key "${keys[0].name}" ` +
          `has the type ${keys[0].type}`,
      );
    }
    return problems;
  });
}

function numberProblems({ numberedBy, columns }: AppSharedTable): string[] {
  if (numberedBy === undefined) return [];
  const at = `numberedBy "${numberedBy}"`;
  const column = columns.find((c) => c.name === numberedBy);
  if (!column) return [`${at}: the table has no such field`];
  if (column.type !== "integer") return [`${at}: the field needs the type integer`];
  if (column.primaryKey) return [`${at}: the field cannot be part of the key`];
  // An entry in a browser has no number before its first contact with the cloud.
  return column.notNull ? [`${at}: leave out "notNull". A new entry has no number yet`] : [];
}
