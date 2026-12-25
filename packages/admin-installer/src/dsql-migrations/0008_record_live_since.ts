import { defineMigration } from "@starkeep/storage-adapter";

/**
 * When a member last added or restored each common record (STA-515), which sync
 * compares with the record's deletion. A row from before the column keeps
 * null, and its last change counts instead: see `DataRecord.liveSince`. The
 * second column holds the row's change time at that write, so a later change by
 * code that does not know the columns shows.
 */
export default defineMigration({
  id: "0008_record_live_since",
  steps: [
    { kind: "addColumn", table: "common_data.records", column: "live_since", type: "text" },
    { kind: "addColumn", table: "common_data.records", column: "live_since_as_of", type: "text" },
  ],
});
