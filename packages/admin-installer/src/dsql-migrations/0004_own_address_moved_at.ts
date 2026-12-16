import { defineMigration } from "@starkeep/storage-adapter";

/**
 * The time of each app's last move between addresses (STA-409). The edge
 * passes the drain of a moved app's old address for 30 days after it, and
 * the installer builds the edge's address map from the registry, so the
 * time lives beside `own_address` (`edge-address-map.ts`).
 */
export default defineMigration({
  id: "0004_own_address_moved_at",
  steps: [
    {
      kind: "addColumn",
      table: "platform.app_registry",
      column: "own_address_moved_at",
      type: "timestamptz",
    },
  ],
});
