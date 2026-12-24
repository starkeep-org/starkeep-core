import { describe, expect, it } from "vitest";
import { viewSessionPolicy } from "./function.js";
import { refuseOtherPrefixes, twoMembers } from "./run.js";

describe("the proof of a view's AWS session", () => {
  it("refuses every prefix but the two test clouds", () => {
    for (const prefix of ["starkeep", "", "sktest2", "sktest950", "SKTEST"]) {
      expect(() => refuseOtherPrefixes(prefix), prefix).toThrow(/is none of sktest and sktest95/);
    }
  });

  it("lets a view's session open the database and read the owner's files alone", () => {
    const policy = JSON.parse(
      viewSessionPolicy({ clusterArn: "arn:cluster", bucket: "files", owner: "ada" }),
    ) as { Statement: unknown[] };
    expect(policy.Statement).toEqual([
      { Effect: "Allow", Action: "dsql:DbConnect", Resource: "arn:cluster" },
      {
        Effect: "Allow",
        Action: "s3:GetObject",
        Resource: "arn:aws:s3:::files/common-data/ada/*",
      },
    ]);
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
