import { protocolSatisfies } from "@starkeep/protocol-primitives";
import { publicPathCovers, type AppManifest } from "./schema.js";

const WHERE = "infraRequirements.publicLinkPage";

/** The first protocol version with the page of a public link. */
const FIRST_PROTOCOL = "1.8.0";

/** Why the manifest's page for public links is not sound, one line each. Empty without a page. */
export function publicLinkPageProblems(manifest: AppManifest): string[] {
  const { publicLinkPage, publicSharing, compute } = manifest.infraRequirements;
  if (publicLinkPage === undefined) return [];
  const problems: string[] = [];
  if (!publicSharing) {
    problems.push(`${WHERE} needs publicSharing, because the page shows what a public link opens`);
  }
  // The app's own answer serves until the platform holds the page.
  const open = (compute.enabled ? compute.handlers : []).some((h) =>
    h.publicPaths.some((p) => publicPathCovers(p, "/p/link")),
  );
  if (!open) {
    problems.push(
      `${WHERE} needs a compute handler with "/p/*" in "publicPaths", where a public link leads`,
    );
  }
  if (!protocolSatisfies(FIRST_PROTOCOL, manifest.protocolMinVersion)) {
    problems.push(
      `${WHERE} needs protocolMinVersion "${FIRST_PROTOCOL}" or later (got ` +
        `"${manifest.protocolMinVersion}"), so an older platform refuses the app by its version`,
    );
  }
  return problems;
}
