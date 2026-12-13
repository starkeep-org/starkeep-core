/**
 * The question after an update that left an app on an own address its app
 * client cannot use (STA-392, APP-LIFE-342): one run asks once per app.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "cli-own-address-offer-"));
process.env.STARKEEP_DIR = dir;

const runs = vi.hoisted(() => [] as { name: string; input: unknown }[]);
vi.mock("../src/cloud", async (original) => ({
  ...(await original<typeof import("../src/cloud")>()),
  runCloud: async (_io: unknown, run: { name: string; input: unknown }) => {
    runs.push({ name: run.name, input: run.input });
    return {};
  },
}));

const { offerSharedAddress } = await import("../src/own-address-offer");
const { createIo } = await import("../src/io");

describe("offerSharedAddress", () => {
  it("asks once per app in one run, though the platform's sync and the app's install both report it", async () => {
    let err = "";
    const io = createIo({
      json: false,
      cwd: dir,
      interactive: true,
      answers: ["n", "y"],
      stdout: () => {},
      stderr: (t) => void (err += t),
    });
    const photos = { appId: "photos", version: "0.12.0", offline: false };
    // After the platform's sync, then after the apps' installs.
    await offerSharedAddress(io, [photos], false);
    await offerSharedAddress(
      io,
      [photos, { appId: "dice", version: "0.12.0", offline: false }],
      false,
    );
    expect(err.match(/Move photos to the shared address\?/g)).toHaveLength(1);
    expect(err).toContain("Move dice to the shared address?");
    expect(runs).toEqual([
      { name: "set-cloud-app-address", input: { appId: "dice", address: "shared" } },
    ]);
  });
});
