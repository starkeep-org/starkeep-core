import { defineMigration } from "@starkeep/storage-adapter";

/**
 * When a member last added or restored each common record (STA-515), which sync
 * compares with the record's deletion. A row from before the column keeps
 * null, and its last change counts instead: see `DataRecord.liveSince`.
 */
export default defineMigration({
  id: "0008_record_live_since",
  steps: [{ kind: "addColumn", table: "common_data.records", column: "live_since", type: "text" }],
});
