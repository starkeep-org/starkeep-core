import { describe, expect, it } from "vitest";
import { parseAppPath, parseObjectKey } from "../src/api-handler.js";
import type { BrokerSubject } from "../src/api-handler.js";
import type { AccessGrants } from "../src/access-enforcer.js";
import { testScope } from "./test-scope.js";

/** A subject acting for user `u1`. */
function as(appId: string, userId = "u1", commonData = true): BrokerSubject {
  return { appId, libraryId: testScope(appId, userId).libraryId, commonData, reaches: "own" };
}

function grants(
  overrides: Partial<{
    readableCategories: string[];
    writableCategories: string[];
    allAccess: boolean;
  }> = {},
): AccessGrants {
  return {
    readableTypes: new Set(),
    writableTypes: new Set(),
    readableCategories: new Set(overrides.readableCategories ?? []),
    writableCategories: new Set(overrides.writableCategories ?? []),
    writableMetadataCategories: new Set(),
    allAccess: overrides.allAccess ?? false,
  };
}

describe("parseAppPath", () => {
  it("parses a bare app prefix with implicit root subPath", () => {
    expect(parseAppPath("/apps/photos")).toEqual({ appId: "photos", subPath: "/" });
  });

  it("parses nested subPaths", () => {
    expect(parseAppPath("/apps/photos/data/records/abc")).toEqual({
      appId: "photos",
      subPath: "/data/records/abc",
    });
  });

  it("accepts ids with dots, dashes, and underscores", () => {
    expect(parseAppPath("/apps/my-app.v2_x/health")).toEqual({
      appId: "my-app.v2_x",
      subPath: "/health",
    });
  });

  it("rejects uppercase app ids", () => {
    expect(parseAppPath("/apps/Photos/health")).toBeNull();
  });

  it("rejects ids starting with a separator and non-/apps paths", () => {
    expect(parseAppPath("/apps/-photos")).toBeNull();
    expect(parseAppPath("/apps/")).toBeNull();
    expect(parseAppPath("/health")).toBeNull();
    expect(parseAppPath("/other/photos")).toBeNull();
  });
});

describe("parseObjectKey — common-data/ namespace", () => {
  it("allows a common-data key whose category the caller can read/write", () => {
    const g = grants({ readableCategories: ["image"], writableCategories: ["image"] });
    expect(parseObjectKey(as("photos"), "common-data/u1/image/ab/abc123", g, "read")).toEqual({
      ok: true,
    });
    expect(parseObjectKey(as("photos"), "common-data/u1/image/ab/abc123", g, "write")).toEqual({
      ok: true,
    });
  });

  it("403s a common-data key outside the caller's grants, per mode", () => {
    const g = grants({ readableCategories: ["image"] });
    expect(parseObjectKey(as("photos"), "common-data/u1/video/ab/abc123", g, "read")).toMatchObject(
      {
        ok: false,
        status: 403,
      },
    );
    // read-only image grant: write mode must still be forbidden
    expect(
      parseObjectKey(as("photos"), "common-data/u1/image/ab/abc123", g, "write"),
    ).toMatchObject({
      ok: false,
      status: 403,
    });
  });

  it("400s malformed common-data keys before authorization", () => {
    const g = grants({ readableCategories: ["image"] });
    expect(parseObjectKey(as("photos"), "common-data/u1/image/onlyhash", g, "read")).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(parseObjectKey(as("photos"), "common-data/u1//ab/abc123", g, "read")).toMatchObject({
      ok: false,
      status: 400,
    });
  });

  it("all-access (Drive) passes any common-data category, including other", () => {
    const g = grants({ allAccess: true });
    expect(
      parseObjectKey(as("starkeep-drive"), "common-data/u1/other/ab/abc123", g, "write"),
    ).toEqual({
      ok: true,
    });
    expect(
      parseObjectKey(as("starkeep-drive"), "common-data/u1/video/ab/abc123", g, "read"),
    ).toEqual({
      ok: true,
    });
  });
});

describe("parseObjectKey — apps/ namespace", () => {
  it("allows the caller's own syncable keys", () => {
    expect(
      parseObjectKey(as("photos"), "apps/photos/u1/syncable/files/thumb.png", grants(), "write"),
    ).toEqual({ ok: true });
  });

  it("403s another app's syncable keys, even for all-access", () => {
    expect(
      parseObjectKey(as("photos"), "apps/notes/u1/syncable/files/x", grants(), "read"),
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      parseObjectKey(
        as("starkeep-drive"),
        "apps/photos/u1/syncable/files/x",
        grants({ allAccess: true }),
        "read",
      ),
    ).toMatchObject({ ok: false, status: 403 });
  });

  it("400s app keys missing the syncable segment or a sub-key", () => {
    expect(
      parseObjectKey(as("photos"), "apps/photos/u1/private/x", grants(), "read"),
    ).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(parseObjectKey(as("photos"), "apps/photos/u1/syncable", grants(), "read")).toMatchObject(
      {
        ok: false,
        status: 400,
      },
    );
  });
});

describe("parseObjectKey — the user segment", () => {
  it("403s another user's common-data key, even for all-access", () => {
    const g = grants({ allAccess: true });
    expect(
      parseObjectKey(as("starkeep-drive"), "common-data/u2/image/ab/abc123", g, "read"),
    ).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(
      parseObjectKey(as("starkeep-drive", "u2"), "common-data/u2/image/ab/abc123", g, "read"),
    ).toEqual({
      ok: true,
    });
  });

  it("403s another user's syncable key of the caller's own app", () => {
    expect(
      parseObjectKey(as("photos"), "apps/photos/u2/syncable/files/x", grants(), "read"),
    ).toMatchObject({ ok: false, status: 403 });
  });

  it("400s the old layout, which names no user", () => {
    const g = grants({ allAccess: true });
    expect(
      parseObjectKey(as("starkeep-drive"), "common-data/image/ab/abc123", g, "read"),
    ).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(
      parseObjectKey(as("photos"), "apps/photos/syncable/files/x", grants(), "read"),
    ).toMatchObject({ ok: false, status: 400 });
  });

  it("400s a user segment outside the safe alphabet", () => {
    expect(
      parseObjectKey(as("photos"), "apps/photos/u.1/syncable/files/x", grants(), "read"),
    ).toMatchObject({ ok: false, status: 400 });
  });
});

describe("parseObjectKey — an account without common data (ACCESS-523)", () => {
  const everything = grants({
    readableCategories: ["image"],
    writableCategories: ["image"],
    allAccess: true,
  });
  const without = as("photos", "u1", false);

  it.each([
    "common-data/u1/image/ab/abc123",
    "common-data/u2/image/ab/abc123",
    "common-data/image/ab/abc123",
    "common-data/",
  ])("refuses %s with the code, whatever the grants say", (key) => {
    for (const mode of ["read", "write"] as const) {
      expect(parseObjectKey(without, key, everything, mode)).toEqual({
        ok: false,
        status: 403,
        message: "This account has no common data on this cloud",
        code: "NO_COMMON_DATA",
      });
    }
  });

  it.each([
    "common-data/u1/../u1/image/ab/abc123",
    "apps/photos/u1/syncable/../../../../common-data/u1/image/ab/abc123",
    "Common-Data/u1/image/ab/abc123",
    "/common-data/u1/image/ab/abc123",
    "./common-data/u1/image/ab/abc123",
  ])("refuses %s, a key in another spelling", (key) => {
    expect(parseObjectKey(without, key, everything, "read").ok).toBe(false);
  });

  it("allows the app's own keys", () => {
    expect(parseObjectKey(without, "apps/photos/u1/syncable/files/x", everything, "write")).toEqual(
      { ok: true },
    );
  });
});

describe("parseObjectKey — unknown namespaces", () => {
  it("400s keys outside common-data/ and apps/", () => {
    expect(
      parseObjectKey(as("photos"), "private/photos/x", grants({ allAccess: true }), "read"),
    ).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(parseObjectKey(as("photos"), "", grants(), "read")).toMatchObject({
      ok: false,
      status: 400,
    });
  });
});
