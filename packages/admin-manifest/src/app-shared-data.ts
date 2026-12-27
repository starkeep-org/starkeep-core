import { AUTHOR_COLUMN, OWNER_COLUMN, protocolSatisfies } from "@starkeep/protocol-primitives";
import type { AppManifest } from "./schema.js";

const WHERE = "infraRequirements.appSharedData";

/** The first protocol version with app shared data. */
const FIRST_PROTOCOL = "1.4.0";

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
  if (!protocolSatisfies(FIRST_PROTOCOL, manifest.protocolMinVersion)) {
    problems.push(
      `${WHERE} needs protocolMinVersion "${FIRST_PROTOCOL}" or later (got ` +
        `"${manifest.protocolMinVersion}"), so an older platform refuses the app by its version`,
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
    // The database driver sets each value on a plain object, which ignores this name.
    if (table.columns.some((column) => column.name === "__proto__")) {
      problems.push(
        `${where}: rename the column "__proto__". No answer of the cloud can carry its values`,
      );
    }
  }
  return problems;
}
