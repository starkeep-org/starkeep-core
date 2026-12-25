import { describe, expect, it } from "vitest";
import { refuseOtherPrefixes, twoMembers } from "./run.js";

describe("the proof of a view's AWS session", () => {
  it("refuses every prefix but the two test clouds", () => {
    for (const prefix of ["starkeep", "", "sktest2", "sktest950", "SKTEST"]) {
      expect(() => refuseOtherPrefixes(prefix), prefix).toThrow(/is none of sktest and sktest95/);
    }
  });

  it("takes the member with the most pictures as the owner, and another one", () => {
    expect(
      twoMembers([
        "common-data/bob/image/01/b1",
        "common-data/ada/document/02/a0",
        "common-data/ada/image/01/a1",
        "common-data/ada/image/02/a2",
        "apps/probe/ada/x",
      ]),
    ).toEqual({
      owner: "ada",
      ownerFile: "common-data/ada/image/01/a1",
      stranger: "bob",
      strangerFile: "common-data/bob/image/01/b1",
    });
    expect(() => twoMembers(["common-data/ada/image/01/a1"])).toThrow(/two members/);
  });
});
