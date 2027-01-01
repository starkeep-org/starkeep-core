import {
  AUTHOR_COLUMN,
  GROUP_COLUMN,
  OWNER_COLUMN,
  keepsFilesFor,
  protocolSatisfies,
} from "@starkeep/protocol-primitives";
import { entryLinkKey, entryLinkProblems } from "./entry-links.js";
import type { AppManifest } from "./schema.js";

const WHERE = "infraRequirements.appSharedData";

/** The first protocol version with app shared data. */
const FIRST_PROTOCOL = "1.4.0";
/** The first protocol version with shared files. */
const FIRST_PROTOCOL_WITH_FILES = "1.6.0";
/** The first protocol version with shared tables whose entries belong to groups. */
const FIRST_PROTOCOL_WITH_GROUPS = "1.9.0";
/** The first protocol version with files that belong to groups. */
const FIRST_PROTOCOL_WITH_GROUP_FILES = "1.10.0";
/** The first protocol version whose browsers keep a copy of marked shared tables. */
const FIRST_PROTOCOL_WITH_COPIES = "1.11.0";

/** The first protocol version with entries that belong together and numbered entries. */
const FIRST_PROTOCOL_WITH_LINKS = "1.12.0";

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
  if (marked && manifest.infraRequirements.offline?.replica !== true) {
    problems.push(
      `${WHERE}.tables["${marked.name}"].offline needs infraRequirements.offline.replica. A ` +
        `browser keeps the table in the app's offline copy`,
    );
  }
  const grouped = shared.tables.find((table) => table.in === "groups");
  const groupFiles = keepsFilesFor(shared.files, "groups");
  const linked = shared.tables.find((table) => entryLinkKey(table) !== undefined);
  const [field, first] = linked
    ? [`${WHERE}.tables["${linked.name}"].${entryLinkKey(linked)}`, FIRST_PROTOCOL_WITH_LINKS]
    : marked
      ? [`${WHERE}.tables["${marked.name}"].offline`, FIRST_PROTOCOL_WITH_COPIES]
      : groupFiles
        ? [`${WHERE}.files`, FIRST_PROTOCOL_WITH_GROUP_FILES]
        : grouped
          ? [`${WHERE}.tables["${grouped.name}"].in`, FIRST_PROTOCOL_WITH_GROUPS]
          : keepsFilesFor(shared.files, "everyone")
            ? [`${WHERE}.files`, FIRST_PROTOCOL_WITH_FILES]
            : [WHERE, FIRST_PROTOCOL];
  if (!protocolSatisfies(first, manifest.protocolMinVersion)) {
    problems.push(
      `${field} needs protocolMinVersion "${first}" or later (got ` +
        `"${manifest.protocolMinVersion}"), so an older platform refuses the app by its version`,
    );
  }
  if (shared.files !== false && shared.tables.length === 0) {
    problems.push(
      `${WHERE}.files needs a table under ${WHERE}.tables. An app finds a shared file only by ` +
        `the ID that one of its shared entries holds`,
    );
  } else if (groupFiles && !grouped) {
    problems.push(
      `${WHERE}.files names "groups", so a table under ${WHERE}.tables needs "in": "groups". ` +
        `Without one, the app has no groups`,
    );
  }

  for (const table of shared.tables) {
    const where = `${WHERE}.tables["${table.name}"]`;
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
    // The database driver sets each value on a plain object, which ignores this name
    // (`parseRow` in `pg/lib/result.js`).
    if (table.columns.some((column) => column.name === "__proto__")) {
      problems.push(
        `${where}: rename the column "__proto__". No answer of the cloud can carry its values`,
      );
    }
    problems.push(...entryLinkProblems(table, shared.tables).map((text) => `${where}: ${text}`));
  }
  return problems;
}
