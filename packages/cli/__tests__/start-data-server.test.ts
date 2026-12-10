/**
 * What `starkeep start` and `starkeep update --platform --local` print when
 * the local data server starts: the computer's data lines before "Started"
 * (STA-295, MIGRATE-029). The start itself is stood in for.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "cli-start-data-server-"));
process.env.STARKEEP_DIR = dir;

const start = vi.hoisted(() => ({ adopted: false, ok: true }));
vi.mock("@starkeep/operator/service-control", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/service-control")>()),
  startService: async () =>
    start.ok
      ? { ok: true, port: 19833, adopted: start.adopted }
      : { ok: false, error: "'local-data-server' exited during startup.\n\nLast log output: …" },
}));
vi.mock("@starkeep/operator/services", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/services")>()),
  recordWanted: () => {},
}));

const { startOne } = await import("../src/commands/services");
const { createIo } = await import("../src/io");
const { writeDataServerState, clearDataServerState } =
  await import("@starkeep/operator/data-server-state");

function io() {
  let out = "";
  const handle = createIo({
    json: false,
    cwd: dir,
    interactive: false,
    stdout: (t) => void (out += t),
    stderr: (t) => void (out += t),
  });
  return { handle, out: () => out };
}

beforeEach(() => {
  start.adopted = false;
  start.ok = true;
  clearDataServerState(dir);
});

describe("starting the local data server", () => {
  it("says what the start did to the computer's data before it says Started (MIGRATE-029)", async () => {
    writeDataServerState(dir, { state: "ready", lines: ["data.db: recorded at 0001_baseline."] });
    const t = io();
    expect(await startOne(t.handle, "local-data-server")).toBe(true);
    const out = t.out();
    const line = out.indexOf("data.db: recorded at 0001_baseline.");
    expect(line).toBeGreaterThan(-1);
    expect(out.indexOf("Started")).toBeGreaterThan(line);
  });

  it("repeats no earlier start's lines for a server that was already running", async () => {
    writeDataServerState(dir, { state: "ready", lines: ["data.db: recorded at 0001_baseline."] });
    start.adopted = true;
    const t = io();
    await startOne(t.handle, "local-data-server");
    expect(t.out()).not.toContain("data.db:");
  });

  it("ends the start with the failed upgrade's message (MIGRATE-029)", async () => {
    writeDataServerState(dir, { state: "failed", message: "Upgrade 0002_keys failed: disk full." });
    start.ok = false;
    const t = io();
    expect(await startOne(t.handle, "local-data-server")).toBe(false);
    expect(t.out()).toContain("Upgrade 0002_keys failed: disk full.");
    expect(t.out()).not.toContain("Last log output");
    expect(t.out()).not.toContain("Started");
  });
});
