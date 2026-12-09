import { describe, expect, it } from "vitest";
import { TEARDOWN_HOOK_TIMEOUT_MS, TEARDOWN_TIMEOUT_MS, guardArgs } from "./installers.js";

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
