/** Which step-ledger rows say that an app's cloud install or uninstall never finished (STA-487). */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

process.env.STARKEEP_DIR = mkdtempSync(join(tmpdir(), "operator-cloud-steps-"));
const { hasUnfinishedCloudSteps } = await import("../src/cloud-registry");

describe("an app's unfinished cloud steps", () => {
  it("asks for the app's install steps and for its uninstall steps that are not done", async () => {
    const asked: Array<{ text: string; values: unknown[] }> = [];
    const pool = (rows: unknown[]) =>
      ({
        query: async (text: string, values: unknown[]) => {
          asked.push({ text, values });
          return { rows };
        },
      }) as never;
    expect(await hasUnfinishedCloudSteps(pool([{ step: "create_iam_role" }]), "dice")).toBe(true);
    expect(await hasUnfinishedCloudSteps(pool([]), "dice")).toBe(false);
    expect(asked[0]!.text).toContain('from "platform"."app_install_steps" where "app_id" = $1');
    expect(asked[0]!.text).toContain('("operation" = $2 or "status" <> $3)');
    expect(asked[0]!.values.slice(0, 3)).toEqual(["dice", "install", "done"]);
  });
});
