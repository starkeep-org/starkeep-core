import { describe, expect, it } from "vitest";
import { guardArgs } from "./installers.js";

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
