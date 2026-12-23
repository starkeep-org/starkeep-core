/**
 * The whole CLI through its wrapper, against a throwaway Starkeep instance on
 * its own ports: set up, install the example app, start it, read the status,
 * stop everything, and uninstall with the data.
 *
 * It uses core's example app, which the seeded config offers, and never any
 * other app.
 */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { dataDir, result, root, starkeep } from "./harness";

afterAll(() => {
  starkeep(["stop"]);
  rmSync(root, { recursive: true, force: true });
});

describe("the local lifecycle", () => {
  it("sets up and starts the data server and Drive", () => {
    const run = starkeep(["setup", "--local", "--yes", "--no-link", "--no-install", "--json"]);
    expect(run.code, run.err).toBe(0);
    expect(result(run.out).ok).toBe(true);
    expect(existsSync(join(dataDir, "config.json"))).toBe(true);
    expect(existsSync(join(dataDir, "services.json"))).toBe(true);
  });

  it("refuses an install without a terminal and without --yes (exit 3)", () => {
    const run = starkeep(["install", "example-app", "--local"]);
    expect(run.code).toBe(3);
    expect(run.err).toContain("--yes");
  });

  it("installs the example app", () => {
    const run = starkeep(["install", "example-app", "--local", "--yes", "--json"]);
    expect(run.code, run.err + run.out).toBe(0);
    expect(result(run.out)).toMatchObject({ ok: true, data: { installed: ["example-app"] } });
  });

  it("starts it and reports it running", () => {
    expect(starkeep(["start", "example-app"]).code).toBe(0);
    const status = starkeep(["status", "--json"]);
    expect(status.code).toBe(0);
    const services = result(status.out).data!.services as Array<{ name: string; running: boolean }>;
    expect(services.find((s) => s.name === "example-app")?.running).toBe(true);
    expect(services.find((s) => s.name === "data-server")?.running).toBe(true);
  });

  it("lists it as running", () => {
    const run = starkeep(["list", "--json"]);
    const apps = result(run.out).data!.apps as Array<{ appId: string; local: string }>;
    expect(apps.find((a) => a.appId === "example-app")?.local).toBe("running");
  });

  it("stops it, and uninstalls it with its data", () => {
    expect(starkeep(["stop", "example-app"]).code).toBe(0);
    const run = starkeep([
      "uninstall",
      "example-app",
      "--local",
      "--delete-data",
      "--yes",
      "--json",
    ]);
    expect(run.code, run.err + run.out).toBe(0);
    const list = starkeep(["list", "--json"]);
    const apps = result(list.out).data!.apps as Array<{ appId: string; local: string }>;
    expect(apps.find((a) => a.appId === "example-app")?.local).toBe("not installed");
  });

  it("stops everything", () => {
    expect(starkeep(["stop"]).code).toBe(0);
    const status = starkeep(["status", "--json"]);
    const services = result(status.out).data!.services as Array<{ name: string; running: boolean }>;
    expect(services.every((s) => !s.running)).toBe(true);
  });
});
