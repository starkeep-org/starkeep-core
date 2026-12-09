/**
 * The unit project every package's vitest config builds, so `pnpm test` and
 * `vitest run --project unit` mean the same thing in every package, and every
 * unit run starts with the guard in `vitest.unit-setup.ts`.
 */
import { fileURLToPath } from "node:url";

/** The setup file that keeps unit tests off the network and out of AWS. */
export const UNIT_SETUP = fileURLToPath(new URL("./vitest.unit-setup.ts", import.meta.url));

/**
 * The package's `unit` project. It extends the package's root test settings,
 * and runs the shared unit setup before the setup files passed here. Vitest
 * runs a root-level `setupFiles` before every project's own, so a package
 * names its setup files here, never at the root.
 *
 * The types come from the argument, not from `vitest/config`: packages
 * resolve different copies of vitest, and one copy's project type does not
 * match another's.
 */
export function unitProject<T extends object>(test: T = {} as T) {
  const { setupFiles } = test as { setupFiles?: string | string[] };
  const own = setupFiles === undefined ? [] : [setupFiles].flat();
  return {
    extends: true as const,
    test: { ...test, name: "unit" as const, setupFiles: [UNIT_SETUP, ...own] },
  };
}
