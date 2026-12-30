/** The page's script and style, for League without the cloud's web adapter. */
export const STATIC_FILES = {
  assetsDir: new URL("../assets/", import.meta.url),
  staticPaths: ["/_static/*"],
  immutablePaths: [],
};
