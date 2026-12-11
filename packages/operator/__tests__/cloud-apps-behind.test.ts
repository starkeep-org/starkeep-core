/** The cloud's app list on a database that awaits this checkout's upgrade (STA-295). */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

process.env.STARKEEP_DIR = mkdtempSync(join(tmpdir(), "operator-cloud-apps-"));
const { listCloudApps } = await import("../src/cloud-registry");

const failing = (error: Error) => ({ query: () => Promise.reject(error) }) as never;

describe("the cloud's app list", () => {
  it("names the command when the cloud database lacks the registry's new name (MIGRATE-019)", async () => {
    const missing = Object.assign(new Error('relation "platform.app_registry" does not exist'), {
      code: "42P01",
    });
    await expect(listCloudApps(failing(missing), {} as never)).rejects.toThrow(
      "The cloud database needs an upgrade before this checkout can use it. Run `starkeep update --platform`.",
    );
  });

  it("passes every other failure on", async () => {
    const other = new Error("connection refused");
    await expect(listCloudApps(failing(other), {} as never)).rejects.toBe(other);
  });
});
