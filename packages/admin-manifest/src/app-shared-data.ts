import { protocolSatisfies } from "@starkeep/protocol-primitives";
import type { AppManifest } from "./schema.js";

const WHERE = "infraRequirements.appSharedData";

/** The first protocol version with app shared data. */
const FIRST_PROTOCOL = "1.4.0";

/** The column in which the platform keeps the author of a shared entry. */
const AUTHOR_COLUMN = "created_by";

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
  }
  return problems;
}
