import { describe, expect, it } from "vitest";
import {
  TEARDOWN_HOOK_TIMEOUT_MS,
  TEARDOWN_TIMEOUT_MS,
  guardArgs,
  pulumiLockNote,
} from "./installers.js";

describe("guardArgs", () => {
  it("lets the guarded installers deploy past the backward-deploy guard on the test stack", () => {
    expect(guardArgs("cli-install-cloud-data-server")).toEqual(["--allow-backward"]);
    expect(guardArgs("cli-install-app")).toEqual(["--allow-backward"]);
  });

  it("adds nothing to the installers the guard does not cover", () => {
    for (const script of ["cli-install-drive", "cli-uninstall-app", "cli-delete-app-data"]) {
      expect(guardArgs(script)).toEqual([]);
    }
  });
});

describe("the teardown limits", () => {
  it("let a healthy teardown finish: the distribution waits alone take up to 28 minutes", () => {
    expect(TEARDOWN_TIMEOUT_MS).toBe(75 * 60_000);
  });

  it("give the journey's teardown hook room for the teardown, the stop grace and the server's stop", () => {
    expect(TEARDOWN_HOOK_TIMEOUT_MS - TEARDOWN_TIMEOUT_MS).toBeGreaterThanOrEqual(10 * 60_000);
  });
});

describe("pulumiLockNote", () => {
  it("names the command that clears a stopped update's lock in the prefix's state bucket", () => {
    expect(pulumiLockNote("sktest95-pulumi-state-1-us-east-2", "us-east-2")).toContain(
      "aws s3 rm --recursive s3://sktest95-pulumi-state-1-us-east-2/.pulumi/locks/ --region us-east-2",
    );
  });

  it("names the lock folder when the run state holds no bucket", () => {
    expect(pulumiLockNote(undefined, "us-east-2")).toContain(".pulumi/locks/");
  });
});
