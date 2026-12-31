import { defineMigration } from "@starkeep/storage-adapter";

/**
 * The HTML file that an app's public links open (STA-64), beside the manifest
 * that declares it. An install writes both in one step, once the script files
 * that the page names are up.
 */
export default defineMigration({
  id: "0012_public_link_page",
  steps: [
    { kind: "addColumn", table: "platform.app_registry", column: "public_link_page", type: "text" },
  ],
});
