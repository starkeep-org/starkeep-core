/**
 * An app's installed access as the data server answers it (STA-95): the
 * grants and the declared label keys, which a browser's offline copy checks
 * its common-record writes against.
 */
import { describe, expect, it } from "vitest";
import {
  appAccessAnswer,
  buildAccessGrants,
  canRead,
  canWrite,
  canWriteMetadataCategory,
  grantsOfAppAccess,
  parseAppAccess,
} from "../src/access/grants.js";

describe("appAccessAnswer", () => {
  it("lists each granted type once with its access, and the declared keys, sorted", () => {
    const grants = buildAccessGrants(
      [
        { typeId: "image/png", access: "read" },
        { typeId: "image/jpeg", access: "readwrite" },
      ],
      { allAccess: false },
    );
    expect(appAccessAnswer(grants, new Set(["tags", "faces"]))).toEqual({
      allAccess: false,
      grants: [
        { typeId: "image/jpeg", access: "readwrite" },
        { typeId: "image/png", access: "read" },
      ],
      labelKeys: ["faces", "tags"],
    });
  });

  it("names an all-access app as such, with no rows", () => {
    expect(appAccessAnswer(buildAccessGrants([], { allAccess: true }), new Set())).toEqual({
      allAccess: true,
      grants: [],
      labelKeys: [],
    });
  });
});

describe("grantsOfAppAccess", () => {
  it("grants what the cloud grants, and metadata writes on the writable categories", () => {
    const grants = grantsOfAppAccess({
      grants: [
        { typeId: "image/jpeg", access: "readwrite" },
        { typeId: "text/markdown", access: "read" },
      ],
      labelKeys: [],
    });
    expect(canWrite(grants, "image/jpeg")).toBe(true);
    expect(canRead(grants, "text/markdown")).toBe(true);
    expect(canWrite(grants, "text/markdown")).toBe(false);
    expect(canRead(grants, "image/png")).toBe(false);
    // The cloud lets an app write metadata in a category it may write.
    expect(canWriteMetadataCategory(grants, "image")).toBe(true);
    expect(canWriteMetadataCategory(grants, "text")).toBe(false);
  });
});

describe("parseAppAccess", () => {
  it("reads the two fields from an answer", () => {
    expect(
      parseAppAccess({
        signedIn: true,
        grants: [{ typeId: "image/jpeg", access: "readwrite" }],
        labelKeys: ["faces"],
      }),
    ).toEqual({ grants: [{ typeId: "image/jpeg", access: "readwrite" }], labelKeys: ["faces"] });
  });

  it("answers null for an answer without them or with a malformed one", () => {
    for (const body of [
      null,
      { signedIn: true },
      { grants: [], labelKeys: "faces" },
      { grants: [{ typeId: "image/jpeg", access: "all" }], labelKeys: [] },
      { grants: [{ typeId: 3, access: "read" }], labelKeys: [] },
      { grants: [], labelKeys: [3] },
    ]) {
      expect(parseAppAccess(body), JSON.stringify(body)).toBeNull();
    }
  });
});
