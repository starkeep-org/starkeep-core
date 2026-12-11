/**
 * The local data server's state file, which admin-web reads while the server
 * migrates or after it refused to start (STA-295, plan D14).
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DATA_SERVER_STATE_FILE,
  clearDataServerState,
  readDataServerState,
  removeUpgradeCopies,
  upgradeCopyPath,
  writeDataServerState,
} from "../src/data-server-state.js";

const dirs: string[] = [];
const dir = () => {
  const d = mkdtempSync(join(tmpdir(), "sta295-state-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("the data server's state file", () => {
  it("holds the running migration, then the failure, and nothing once cleared", () => {
    const d = dir();
    expect(readDataServerState(d)).toBeNull();
    writeDataServerState(d, { state: "upgrading", migration: "0002_keys" });
    expect(readDataServerState(d)).toEqual({ state: "upgrading", migration: "0002_keys" });
    writeDataServerState(d, { state: "failed", message: "Upgrade 0002_keys failed: disk full." });
    expect(readDataServerState(d)).toEqual({
      state: "failed",
      message: "Upgrade 0002_keys failed: disk full.",
    });
    clearDataServerState(d);
    expect(existsSync(join(d, DATA_SERVER_STATE_FILE))).toBe(false);
  });

  it("holds the data's lines once the data is ready, for the terminal that started the server (MIGRATE-029)", () => {
    const d = dir();
    writeDataServerState(d, { state: "ready", lines: ["data.db: recorded at 0001_baseline."] });
    expect(readDataServerState(d)).toEqual({
      state: "ready",
      lines: ["data.db: recorded at 0001_baseline."],
    });
  });

  it("reads a file cut short as no state", () => {
    const d = dir();
    writeFileSync(join(d, DATA_SERVER_STATE_FILE), '{"state":"upgr');
    expect(readDataServerState(d)).toBeNull();
  });
});

describe("the copies before an upgrade", () => {
  it("sit beside data.db and go, and nothing else does", () => {
    const d = dir();
    writeFileSync(upgradeCopyPath(d, "0002_keys"), "copy");
    writeFileSync(join(d, "data.db"), "store");
    expect(removeUpgradeCopies(d, [])).toEqual(["data.db.before-0002_keys"]);
    expect(existsSync(join(d, "data.db"))).toBe(true);
    expect(existsSync(upgradeCopyPath(d, "0002_keys"))).toBe(false);
  });

  it("stay when this start made them", () => {
    const d = dir();
    writeFileSync(upgradeCopyPath(d, "0002_keys"), "earlier");
    writeFileSync(upgradeCopyPath(d, "0003_more"), "this start");
    expect(removeUpgradeCopies(d, [upgradeCopyPath(d, "0003_more")])).toEqual([
      "data.db.before-0002_keys",
    ]);
    expect(existsSync(upgradeCopyPath(d, "0003_more"))).toBe(true);
  });
});
