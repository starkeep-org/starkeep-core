/**
 * A throwaway state directory for every test in this suite.
 *
 * `src/lib/drive-client.ts` resolves the local-data-server's SQLite path at
 * module load, and `@starkeep/app-client` refuses to hand a test runner the
 * operator's real `~/.starkeep`. The page tests' fake data server
 * (`fake-lds.ts`) writes and deletes `data.db` and `config.json` in this
 * directory, so the suite always makes its own, even when the shell already
 * sets `STARKEEP_DIR` to another stack's state.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.STARKEEP_DIR = mkdtempSync(join(tmpdir(), "starkeep-drive-tests-"));
