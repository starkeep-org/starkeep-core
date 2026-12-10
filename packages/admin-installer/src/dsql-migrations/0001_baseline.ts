import { BASELINE_ID, defineMigration } from "@starkeep/storage-adapter";

/** Today's shared schema, run once on a new cluster or stamped on an existing one. */
export default defineMigration({ id: BASELINE_ID, steps: [{ kind: "baseline" }] });
