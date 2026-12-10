/**
 * The platform's migrations of every SQLite store, in order (STA-295).
 *
 * A released migration never changes. A change to the local layout adds the
 * next numbered migration here, such as `0002_<name>`, made of typed steps
 * from `@starkeep/storage-adapter`. A migration with a breaking step must
 * declare `pendingChanges` (R58).
 */
import { BASELINE_ID, defineMigration, type Migration } from "@starkeep/storage-adapter";

export const LOCAL_MIGRATIONS: readonly Migration[] = [
  defineMigration({ id: BASELINE_ID, steps: [{ kind: "baseline" }] }),
];
