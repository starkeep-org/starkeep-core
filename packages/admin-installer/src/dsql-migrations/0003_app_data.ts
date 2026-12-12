import { defineMigration } from "@starkeep/storage-adapter";

/**
 * The move to one schema for every app's own tables. An app's schema
 * `app_<app>` took one of the 10 that Aurora DSQL allows, so a cloud held six
 * apps at most. The tables become `app_data.<app>__<table>`, and the apps'
 * schemas go. The limit that stays is the cluster's 1,000 tables, which the
 * install checks (R54).
 *
 * `platform` holds the tables of one app for a moment when the cloud has no
 * free place for the new schema, or when an app called `data` has its name.
 */
export default defineMigration({
  id: "0003_app_data",
  pendingChanges: "carried",
  steps: [{ kind: "gatherAppTables", from: "app_", to: "app_data", via: "platform" }],
});
