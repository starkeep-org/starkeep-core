import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { refuseUnlessDisposable, whyNotDisposable } from "./disposable-stack.js";
import { liveDeployments } from "./region.js";

const REFUSAL = "This suite changes a disposable test stack alone.";

describe("refuseUnlessDisposable", () => {
  let dir: string;
  let home: string;
  let starkeepDir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "disposable-stack-"));
    home = join(dir, "home");
    starkeepDir = join(dir, "starkeep-dir");
    mkdirSync(join(home, ".starkeep"), { recursive: true });
    mkdirSync(starkeepDir, { recursive: true });
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** A deployment's configuration, as the installer writes it. */
  function deployment(configDir: string, stackPrefix: string): string {
    const path = join(configDir, "config.json");
    writeFileSync(path, JSON.stringify({ stackPrefix, userPoolId: "eu-west-1_live" }));
    return path;
  }

  it("refuses a prefix that does not start with sktest", () => {
    expect(() => refuseUnlessDisposable("starkeep", [])).toThrow(
      `${REFUSAL} starkeep is no test stack: its prefix does not start with "sktest".`,
    );
  });

  it("refuses an empty prefix", () => {
    expect(() => refuseUnlessDisposable("", [])).toThrow(
      `${REFUSAL}  is no test stack: its prefix does not start with "sktest".`,
    );
  });

  it("refuses an sktest prefix that the home configuration names, with its full path", () => {
    const path = deployment(join(home, ".starkeep"), "sktestlive");

    expect(() => refuseUnlessDisposable("sktestlive", liveDeployments(undefined, home))).toThrow(
      `${REFUSAL} sktestlive is the deployment that ${path} names.`,
    );
  });

  it("refuses an sktest prefix that the STARKEEP_DIR configuration names, with its full path", () => {
    const path = deployment(starkeepDir, "sktestlive");

    expect(() => refuseUnlessDisposable("sktestlive", liveDeployments(starkeepDir, home))).toThrow(
      `${REFUSAL} sktestlive is the deployment that ${path} names.`,
    );
  });

  it("lets a test prefix through when no configuration names it", () => {
    deployment(join(home, ".starkeep"), "starkeep");
    const live = liveDeployments(starkeepDir, home);

    expect(() => refuseUnlessDisposable("sktest", live)).not.toThrow();
    expect(() => refuseUnlessDisposable("sktest95", live)).not.toThrow();
  });
});

describe("the stacks that the full-database suite may change", () => {
  const live = [{ configPath: "/op/config.json", stackPrefix: "sktestlive", region: "us-east-2" }];
  const cluster = {
    deletionProtectionEnabled: false,
    tags: { "starkeep:stackPrefix": "sktest95" },
  };

  it("are a test prefix's alone, before any request to AWS", () => {
    expect(whyNotDisposable("sktest95", live)).toBeNull();
    expect(whyNotDisposable("starkeep", live)).toContain("is no test stack");
    expect(whyNotDisposable("", live)).toContain("is no test stack");
    expect(whyNotDisposable("sktestlive", live)).toContain("/op/config.json");
  });

  it("have a database without deletion protection, tagged with the prefix", () => {
    expect(whyNotDisposable("sktest95", live, cluster)).toBeNull();
    for (const other of [
      { ...cluster, deletionProtectionEnabled: true },
      { tags: cluster.tags },
      { ...cluster, tags: { "starkeep:stackPrefix": "starkeep" } },
      { deletionProtectionEnabled: false },
    ])
      expect(whyNotDisposable("sktest95", live, other)).not.toBeNull();
  });
});
