/**
 * The record-type scope: a mobile app's exchange sees only the types its
 * manifest grants. Every read through the scoped compiler must be narrowed, or
 * a watermark or digest would count rows the phone never receives.
 */
import { describe, expect, it } from "vitest";
import { typeScopedCompiler } from "../src/query-builder.js";

const USER = "user-a";
const qb = typeScopedCompiler(USER, ["video/mp4", "image/jpeg"]);

describe("reads of records", () => {
  it("narrow a select to the scope's types, and keep the owner", () => {
    const q = qb.selectFrom("common_data.records").selectAll().where("id", "=", "r1").compile();
    expect(q.sql).toBe(
      'select * from "common_data"."records" where "id" = $1 and "common_data"."records"."type" in ($2, $3) and "common_data"."records"."user_id" = $4',
    );
    expect(q.parameters).toEqual(["r1", "image/jpeg", "video/mp4", USER]);
  });

  it("narrow a grouped watermark read", () => {
    const q = qb
      .selectFrom("common_data.records")
      .select(({ fn }) => ["node_id", fn.max("updated_at").as("m")])
      .groupBy("node_id")
      .compile();
    expect(q.sql).toContain('"common_data"."records"."type" in ($1, $2)');
  });

  it("qualify by the alias when the table has one", () => {
    const q = qb.selectFrom("common_data.records as r").select("r.id").compile();
    expect(q.sql).toContain('"r"."type" in');
  });
});

describe("reads of labels", () => {
  it("narrow labels by their denormalized record type, and keep the owner", () => {
    const q = qb.selectFrom("common_data.record_labels").selectAll().compile();
    expect(q.sql).toBe(
      'select * from "common_data"."record_labels" where "common_data"."record_labels"."record_type" in ($1, $2) ' +
        'and "common_data"."record_labels"."user_id" = $3',
    );
    expect(q.parameters).toEqual(["image/jpeg", "video/mp4", USER]);
  });
});

describe("writes", () => {
  it("narrow updates and deletes, so a scoped caller cannot touch a foreign type", () => {
    const update = qb
      .updateTable("common_data.records")
      .set({ deleted_at: "x" })
      .where("id", "=", "r1")
      .compile();
    expect(update.sql).toContain('"common_data"."records"."type" in');
    const del = qb.deleteFrom("common_data.record_labels").where("record_id", "=", "r1").compile();
    expect(del.sql).toContain('"common_data"."record_labels"."record_type" in');
  });

  it("leave inserts alone; the caller checks a push before writing it", () => {
    const q = qb
      .insertInto("common_data.records")
      .values({ id: "r1", type: "text/markdown" })
      .compile();
    expect(q.sql).not.toContain('"type" in');
  });
});

describe("other tables and empty scopes", () => {
  it("leave every other table unnarrowed", () => {
    const q = qb.selectFrom("platform.access_grants").selectAll().compile();
    expect(q.sql).toBe('select * from "platform"."access_grants"');
  });

  it("match nothing for an empty scope", () => {
    const q = typeScopedCompiler(USER, []).selectFrom("common_data.records").selectAll().compile();
    expect(q.sql).toContain("1 = 0");
  });

  it("refuse a join on a scoped table rather than compile an unscoped read", () => {
    expect(() =>
      qb
        .selectFrom("platform.access_grants")
        .innerJoin(
          "common_data.records",
          "common_data.records.type",
          "platform.access_grants.type_id",
        )
        .selectAll()
        .compile(),
    ).toThrow(/join/);
  });
});
