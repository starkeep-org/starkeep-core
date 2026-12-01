#!/usr/bin/env tsx
/**
 * Move an installed cloud web app to its own address, to the shared address,
 * or back to the deployment's default (STA-95).
 *
 * A thin wrapper over the `set-cloud-app-address` operation
 * (`src/operations/set-cloud-app-address.ts`), for the e2e harness. People
 * run `starkeep update <app> --cloud --own-address` or `--shared-address`.
 *
 * Usage:
 *   pnpm --filter @starkeep/admin-installer exec tsx scripts/cli-set-app-address.ts
 *     <appId> <own|shared|default> [--non-interactive]
 */
// First import: load repo-root .env / .env.local so STARKEEP_DIR is populated.
import "@starkeep/app-client/load-env";

const args = process.argv.slice(2);
const positional = args.filter((a) => !a.startsWith("--"));
const [appId, address] = positional;
if (!appId || (address !== "own" && address !== "shared" && address !== "default")) {
  console.error("Usage: cli-set-app-address <appId> <own|shared|default> [--non-interactive]");
  process.exit(1);
}

const { runForTerminal } = await import("../src/operations/human");
await runForTerminal(
  "set-cloud-app-address",
  { appId, address },
  { environmentOnly: args.includes("--non-interactive") },
);
