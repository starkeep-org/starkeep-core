import { describe, expect, it } from "vitest";
import { cloudAppTable, cloudAppTableName } from "../src/storage/stored-names.js";

describe("the cloud's name of an app's own table", () => {
  it("puts the app before the table, with each hyphen as an underscore", () => {
    expect(cloudAppTableName("photos", "image_enriched")).toBe("photos__image_enriched");
    expect(cloudAppTableName("starkeep-drive", "_starkeep_byte_coverage")).toBe(
      "starkeep_drive___starkeep_byte_coverage",
    );
    expect(cloudAppTable("a_b-c", "notes")).toBe("app_data.a_b_c__notes");
    expect(cloudAppTable("2do", "tasks")).toBe("app_data.2do__tasks");
  });

  // Such an ID would name a table outside the app's own, or no table at all.
  it("refuses an app ID that a table's name cannot hold", () => {
    for (const id of ["", "a.b", 'a"b', "a b", "Photos", "_a"])
      expect(() => cloudAppTableName(id, "notes"), id).toThrow("The cloud cannot hold tables");
  });
});
