import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `TEARDOWN` as every cloud suite and command reads it from `env.ts`. The other
 * unit files mock `env.ts`, so this file checks that the module itself parses
 * the setting (`teardown-setting.ts`).
 */
describe("STARKEEP_AWS_TEARDOWN as env.ts reads it", () => {
  let dir: string;
  let stderr: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "env-unit-"));
    // No .env.local and no configuration of the operator's can change the case.
    vi.stubEnv("STARKEEP_ENV_DIR", dir);
    vi.stubEnv("HOME", dir);
    vi.stubEnv("STARKEEP_DIR", undefined);
    vi.stubEnv("STARKEEP_AWS_TESTS", "1");
    vi.stubEnv("STARKEEP_AWS_E2E_REGION", "us-west-2");
    stderr = "";
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps the stack up for a value that names no setting, and warns with the value", async () => {
    vi.stubEnv("STARKEEP_AWS_TEARDOWN", "al");

    const { TEARDOWN } = await import("./env.js");

    expect(TEARDOWN).toBe("none");
    expect(stderr).toContain("STARKEEP_AWS_TEARDOWN=al names no setting");
  });

  it("reads each setting as given, and an unset value as all, without a warning", async () => {
    for (const [raw, mode] of [
      [undefined, "all"],
      ["all", "all"],
      ["apps", "apps"],
      ["none", "none"],
    ] as const) {
      vi.stubEnv("STARKEEP_AWS_TEARDOWN", raw);
      vi.resetModules();
      const { TEARDOWN } = await import("./env.js");
      expect(TEARDOWN, `STARKEEP_AWS_TEARDOWN=${raw ?? "(unset)"}`).toBe(mode);
    }
    expect(stderr).not.toContain("STARKEEP_AWS_TEARDOWN");
  });
});
