import { describe, expect, it } from "vitest";
import { parseTeardownSetting } from "./teardown-setting.js";

describe("parseTeardownSetting", () => {
  it("reads each setting, and an unset value as all", () => {
    expect(parseTeardownSetting(undefined)).toEqual({ mode: "all" });
    expect(parseTeardownSetting("")).toEqual({ mode: "all" });
    for (const mode of ["all", "apps", "none"] as const)
      expect(parseTeardownSetting(mode)).toEqual({ mode });
  });

  it("keeps the stack up for a value that names no setting, and warns with the value", () => {
    const { mode, warning } = parseTeardownSetting("al");
    expect(mode).toBe("none");
    expect(warning).toContain("STARKEEP_AWS_TEARDOWN=al names no setting");
    expect(warning).toContain("keeps the stack up");
  });
});
