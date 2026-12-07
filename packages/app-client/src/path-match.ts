/**
 * The manifest's path-entry relation, with no Node built-in, so the shell
 * service worker's runtime (`src/shell/`) and the static responder
 * (`./static.ts`) share one definition.
 */

/**
 * Does a `publicPaths`-style entry cover this app-relative path?
 *
 * `/x/*` covers `/x` and everything under `/x/`; a literal entry covers only
 * itself. The same relation the manifest schema enforces between
 * `staticAssetPaths` and `publicPaths`, so the allow-list the responder applies
 * and the one the installer checks cannot mean different things.
 */
export function pathCoveredBy(entry: string, path: string): boolean {
  if (entry.endsWith("/*")) {
    const bare = entry.slice(0, -2);
    return path === bare || path.startsWith(`${bare}/`);
  }
  return path === entry;
}

export function coveredByAny(entries: string[], path: string): boolean {
  return entries.some((entry) => pathCoveredBy(entry, path));
}
