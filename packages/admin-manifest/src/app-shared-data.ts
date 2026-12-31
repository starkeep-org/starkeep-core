import {
  AUTHOR_COLUMN,
  GROUP_COLUMN,
  OWNER_COLUMN,
  protocolSatisfies,
} from "@starkeep/protocol-primitives";
import type { AppManifest } from "./schema.js";

const WHERE = "infraRequirements.appSharedData";

/** The first protocol version with app shared data. */
const FIRST_PROTOCOL = "1.4.0";
/** The first protocol version with shared files. */
const FIRST_PROTOCOL_WITH_FILES = "1.6.0";
/** The first protocol version with copies of shared tables on computers. */
const FIRST_PROTOCOL_WITH_COPIES = "1.7.0";
/** The first protocol version with shared tables whose entries belong to groups. */
const FIRST_PROTOCOL_WITH_GROUPS = "1.9.0";

/** Columns that a cloud install creates beside the declared ones, and that no other rule refuses. */
const CLOUD_COLUMNS: readonly string[] = [OWNER_COLUMN, "node_id"];

/** Why the manifest's shared tables are not sound, one line each. Empty without the entry. */
export function appSharedDataProblems(manifest: AppManifest): string[] {
  const { appSharedData: shared, appSpecificSyncable } = manifest.infraRequirements;
  if (!shared) return [];
  const problems: string[] = [];

  if (!manifest.targets.includes("cloud")) {
    problems.push(
      `${WHERE} is declared but targets omits "cloud". The cloud decides who may change an entry.`,
    );
  }
  const marked = shared.tables.find((table) => table.offline);
  if (marked && !manifest.targets.includes("local")) {
    problems.push(
      `${WHERE}.tables["${marked.name}"].offline is set but targets omits "local", so no computer ` +
        `can run the app`,
    );
  }
  const grouped = shared.tables.find((table) => table.in === "groups");
  const [field, first] = grouped
    ? [`${WHERE}.tables["${grouped.name}"].in`, FIRST_PROTOCOL_WITH_GROUPS]
    : marked
      ? [`${WHERE}.tables["${marked.name}"].offline`, FIRST_PROTOCOL_WITH_COPIES]
      : shared.files === "everyone"
        ? [`${WHERE}.files`, FIRST_PROTOCOL_WITH_FILES]
        : [WHERE, FIRST_PROTOCOL];
  if (!protocolSatisfies(first, manifest.protocolMinVersion)) {
    problems.push(
      `${field} needs protocolMinVersion "${first}" or later (got ` +
        `"${manifest.protocolMinVersion}"), so an older platform refuses the app by its version`,
    );
  }
  if (shared.files === "everyone" && shared.tables.length === 0) {
    problems.push(
      `${WHERE}.files needs a table under ${WHERE}.tables. An app finds a shared file only by ` +
        `the ID that one of its shared entries holds`,
    );
  }

  for (const table of shared.tables) {
    const where = `${WHERE}.tables["${table.name}"]`;
    if (table.offline && table.in === "groups") {
      problems.push(
        `${where}: leave out "offline" or "in". Computers cannot keep a copy of entries that ` +
          `belong to groups yet`,
      );
    }
    if (appSpecificSyncable.tables.some((personal) => personal.name === table.name)) {
      problems.push(`${where}: appSpecificSyncable has a table with the same name. Rename one.`);
    }
    if (table.columns.some((column) => column.name === AUTHOR_COLUMN)) {
      problems.push(
        `${where}: rename the column "${AUTHOR_COLUMN}". Starkeep keeps the author of each ` +
          `entry under this name`,
      );
    }
    for (const { name } of table.columns.filter((column) => CLOUD_COLUMNS.includes(column.name))) {
      problems.push(`${where}: rename the column "${name}". The cloud has one of its own`);
    }
    if (table.in === "groups" && table.columns.some((column) => column.name === GROUP_COLUMN)) {
      problems.push(
        `${where}: rename the column "${GROUP_COLUMN}". Starkeep names the group of each entry ` +
          `under this name`,
      );
    }
    // The copy on a computer has columns of its own.
    const taken = table.columns.find((column) => column.name.startsWith("_starkeep_"));
    if (table.offline && taken) {
      problems.push(
        `${where}: rename the column "${taken.name}". Names that start with "_starkeep_" ` +
          `belong to Starkeep`,
      );
    }
    // The database driver sets each value on a plain object, which ignores this name.
    if (table.columns.some((column) => column.name === "__proto__")) {
      problems.push(
        `${where}: rename the column "__proto__". No answer of the cloud can carry its values`,
      );
    }
  }
  return problems;
}
