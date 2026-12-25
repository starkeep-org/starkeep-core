import { describe, expect, it } from "vitest";
import {
  loadAccessGrants,
  canRead,
  canWrite,
  canReadCategory,
  canWriteCategory,
  USER_DATA_OWNER_APP_ID,
} from "../src/access-enforcer.js";
import type { DatabaseClient } from "@starkeep/storage-aurora-dsql";
import { testScope } from "./test-scope.js";

/** A DatabaseClient whose query() returns scripted rows (or throws if none scripted). */
function scriptedClient(rows?: Array<{ type_id: string; access: string }>): DatabaseClient {
  return {
    async query() {
      if (!rows) throw new Error("query() should not have been called");
      return { rows };
    },
    async end() {},
  };
}

describe("loadAccessGrants", () => {
  it("grants Drive all-access by app id without querying", async () => {
    const grants = await loadAccessGrants(
      scriptedClient(),
      testScope(USER_DATA_OWNER_APP_ID, "u1"),
    );
    expect(grants.allAccess).toBe(true);
    expect(grants.readableTypes.size).toBe(0);
    expect(grants.writableTypes.size).toBe(0);
  });

  it("reads the grants again when a table changed in between", async () => {
    const answers = scriptedClient([{ type_id: "image/jpeg", access: "read" }]);
    let calls = 0;
    const client: DatabaseClient = {
      ...answers,
      async query(text, values) {
        if (++calls === 1) {
          throw Object.assign(new Error("schema has been updated by another transaction"), {
            code: "OC001",
          });
        }
        return answers.query(text, values);
      },
    };
    const grants = await loadAccessGrants(client, testScope("photos", "u1"));
    expect([...grants.readableTypes]).toEqual(["image/jpeg"]);
    expect(calls).toBe(2);
  });

  it("maps read rows to readableTypes only and readwrite rows to both", async () => {
    const grants = await loadAccessGrants(
      scriptedClient([
        { type_id: "document/pdf", access: "read" },
        { type_id: "image/jpeg", access: "readwrite" },
      ]),
      testScope("photos", "u1"),
    );
    expect(grants.allAccess).toBe(false);
    expect([...grants.readableTypes].sort()).toEqual(["document/pdf", "image/jpeg"]);
    expect([...grants.writableTypes]).toEqual(["image/jpeg"]);
  });

  it("derives categories from type grants via typeCategory", async () => {
    const grants = await loadAccessGrants(
      scriptedClient([
        { type_id: "image/jpeg", access: "readwrite" },
        { type_id: "image/png", access: "readwrite" },
        { type_id: "video/mp4", access: "read" },
      ]),
      testScope("photos", "u1"),
    );
    expect([...grants.readableCategories].sort()).toEqual(["image", "video"]);
    expect([...grants.writableCategories]).toEqual(["image"]);
  });

  it("returns empty grants for an app with no rows", async () => {
    const grants = await loadAccessGrants(scriptedClient([]), testScope("nothing-granted", "u1"));
    expect(grants.allAccess).toBe(false);
    expect(grants.readableTypes.size).toBe(0);
    expect(grants.writableTypes.size).toBe(0);
    expect(grants.readableCategories.size).toBe(0);
    expect(grants.writableCategories.size).toBe(0);
  });

  it.each(["photos", USER_DATA_OWNER_APP_ID])(
    "gives %s no type and reads nothing for an account without common data (ACCESS-523)",
    async (appId) => {
      const grants = await loadAccessGrants(scriptedClient(), testScope(appId, "u1", false));
      expect(grants.allAccess).toBe(false);
      expect(canRead(grants, "image/jpeg")).toBe(false);
      expect(canWrite(grants, "image/jpeg")).toBe(false);
      expect(canReadCategory(grants, "image")).toBe(false);
      expect(canWriteCategory(grants, "image")).toBe(false);
    },
  );

  it("ignores unknown access values", async () => {
    const grants = await loadAccessGrants(
      scriptedClient([{ type_id: "image/jpeg", access: "admin" }]),
      testScope("photos", "u1"),
    );
    expect(grants.readableTypes.size).toBe(0);
    expect(grants.writableTypes.size).toBe(0);
  });
});

describe("canRead / canWrite / canReadCategory / canWriteCategory", () => {
  it("gate on the loaded type and category sets", async () => {
    const grants = await loadAccessGrants(
      scriptedClient([
        { type_id: "image/jpeg", access: "readwrite" },
        { type_id: "document/pdf", access: "read" },
      ]),
      testScope("photos", "u1"),
    );
    expect(canRead(grants, "image/jpeg")).toBe(true);
    expect(canWrite(grants, "image/jpeg")).toBe(true);
    expect(canRead(grants, "document/pdf")).toBe(true);
    expect(canWrite(grants, "document/pdf")).toBe(false);
    expect(canRead(grants, "audio/mp3")).toBe(false);
    expect(canReadCategory(grants, "image")).toBe(true);
    expect(canWriteCategory(grants, "image")).toBe(true);
    expect(canReadCategory(grants, "document")).toBe(true);
    expect(canWriteCategory(grants, "document")).toBe(false);
    expect(canReadCategory(grants, "audio")).toBe(false);
  });

  it("all-access passes every type and category, including other", async () => {
    const grants = await loadAccessGrants(
      scriptedClient(),
      testScope(USER_DATA_OWNER_APP_ID, "u1"),
    );
    expect(canRead(grants, "anything-at-all")).toBe(true);
    expect(canWrite(grants, "anything-at-all")).toBe(true);
    expect(canReadCategory(grants, "other")).toBe(true);
    expect(canWriteCategory(grants, "other")).toBe(true);
  });
});
