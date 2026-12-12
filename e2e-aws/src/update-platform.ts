/**
 * `starkeep update --platform --bootstrap --cloud --yes` against a test stack,
 * run by the upgrade suite as a command of its own.
 *
 * The command itself always deploys a hardened cloud data server, which S3
 * refuses on a test stack's files bucket (STA-349). This script calls the same
 * code with the one difference, so no flag of the command can take a real
 * deployment's protection away. It leaves out the pull of the checkout.
 */
import "@starkeep/app-client/load-env";
import { applyPlatform } from "../../packages/cli/src/commands/platform";
import { createIo } from "../../packages/cli/src/io";

const io = createIo({ json: false, cwd: process.cwd(), interactive: false });
try {
  const outcome = await applyPlatform(io, {
    scope: { local: false, cloud: true },
    yes: true,
    // The stack may run commits that main holds only in reworked form, as
    // `guardArgs` in `installers.ts` explains.
    force: true,
    pulled: false,
    bootstrap: true,
    held: null,
    ephemeral: true,
  });
  io.print(`Outcome: ${JSON.stringify(outcome)}`);
} catch (err) {
  io.warn(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
