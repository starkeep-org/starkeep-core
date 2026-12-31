import { describe, expect, it } from "vitest";
import { sql } from "kysely";
import { compiler, ownersReadCompiler } from "../src/query-builder.js";
import {
  assertOwnerScoped,
  isOwnedTable,
  OwnerScopePlugin,
  withoutOwner,
} from "../src/owner-scope.js";

const USER = "user-a";
const qb = compiler.withPlugin(new OwnerScopePlugin(USER));

describe("which tables are owned", () => {
  it("owns the record, label, availability, metadata and app tables", () => {
    expect(isOwnedTable("common_data", "records")).toBe(true);
    expect(isOwnedTable("common_data", "record_labels")).toBe(true);
    expect(isOwnedTable("common_data", "object_availability")).toBe(true);
    expect(isOwnedTable("common_data", "record_image_metadata")).toBe(true);
    expect(isOwnedTable("app_data", "notes__tasks")).toBe(true);
    expect(isOwnedTable("app_data", "notes___starkeep_node_watermarks")).toBe(true);
  });

  it("leaves the deployment's own tables alone", () => {
    expect(isOwnedTable("platform", "app_registry")).toBe(false);
    expect(isOwnedTable("platform", "access_grants")).toBe(false);
    expect(isOwnedTable("platform", "app_label_keys")).toBe(false);
    expect(isOwnedTable("platform", "app_syncable_namespaces")).toBe(false);
    expect(isOwnedTable(undefined, "records")).toBe(false);
  });
});

describe("reads", () => {
  it("adds the owner to a select's where", () => {
    const q = qb.selectFrom("common_data.records").selectAll().where("id", "=", "r1").compile();
    expect(q.sql).toBe(
      'select * from "common_data"."records" where "id" = $1 and "common_data"."records"."user_id" = $2',
    );
    expect(q.parameters).toEqual(["r1", USER]);
  });

  it("adds it to a select with no where", () => {
    const q = qb.selectFrom("common_data.records").select("node_id").groupBy("node_id").compile();
    expect(q.sql).toContain('where "common_data"."records"."user_id" = $1');
  });

  it("qualifies by the alias when the table has one", () => {
    const q = qb.selectFrom("common_data.records as r").select("r.id").compile();
    expect(q.sql).toContain('where "r"."user_id" = $1');
  });

  it("scopes a joined table in its on, so a left join stays a left join", () => {
    const q = qb
      .selectFrom("common_data.records")
      .leftJoin(
        "common_data.record_labels",
        "common_data.record_labels.record_id",
        "common_data.records.id",
      )
      .selectAll()
      .compile();
    expect(q.sql).toContain(
      'left join "common_data"."record_labels" on "common_data"."record_labels"."record_id" = "common_data"."records"."id" and "common_data"."record_labels"."user_id" = $1',
    );
    expect(q.sql).toContain('where "common_data"."records"."user_id" = $2');
  });

  it("scopes a nested query, including one inside a sql template", () => {
    const inner = qb.selectFrom("common_data.record_labels").select("record_id");
    const q = qb
      .selectFrom("common_data.records")
      .selectAll()
      .where(sql<boolean>`id in (${inner})`)
      .compile();
    expect(q.sql.match(/"user_id"/g)).toHaveLength(2);
    expect(q.parameters).toEqual([USER, USER]);
  });

  it("still adds the owner when a hand-written one is weaker", () => {
    const either = qb
      .selectFrom("common_data.records")
      .selectAll()
      .where((eb) => eb.or([eb("id", "=", "r1"), eb("common_data.records.user_id", "=", USER)]))
      .compile();
    expect(either.sql).toMatch(/\) and "common_data"\."records"\."user_id" = \$3$/);
    const another = qb
      .selectFrom("common_data.records")
      .selectAll()
      .where("common_data.records.user_id", "=", "user-b")
      .compile();
    expect(another.parameters).toEqual(["user-b", USER]);
  });

  it("leaves an unowned table unscoped", () => {
    const q = qb.selectFrom("platform.app_registry").selectAll().compile();
    expect(q.sql).toBe('select * from "platform"."app_registry"');
  });
});

describe("writes", () => {
  it("stamps an insert and puts the owner first in the conflict target", () => {
    const q = qb
      .insertInto("common_data.records")
      .values({ id: "r1", type: "image/jpeg" })
      .onConflict((oc) => oc.column("id").doUpdateSet((eb) => ({ type: eb.ref("excluded.type") })))
      .compile();
    expect(q.sql).toBe(
      'insert into "common_data"."records" ("id", "type", "user_id") values ($1, $2, $3) ' +
        'on conflict ("user_id", "id") do update set "type" = "excluded"."type"',
    );
    expect(q.parameters).toEqual(["r1", "image/jpeg", USER]);
  });

  it("overrides an owner the row names itself", () => {
    const q = qb
      .insertInto("app_data.notes__tasks")
      .values([
        { id: "c1", user_id: "user-b" },
        { id: "c2", user_id: "user-b" },
      ])
      .compile();
    expect(q.parameters).toEqual(["c1", USER, "c2", USER]);
  });

  it("scopes an update and never changes its owner", () => {
    const q = qb
      .updateTable("common_data.records")
      .set({ deleted_at: "t", user_id: "user-b" })
      .where("id", "=", "r1")
      .compile();
    expect(q.sql).toBe(
      'update "common_data"."records" set "deleted_at" = $1 where "id" = $2 and "common_data"."records"."user_id" = $3',
    );
  });

  it("scopes a delete", () => {
    const q = qb
      .deleteFrom("common_data.record_image_metadata")
      .where("record_id", "=", "r1")
      .compile();
    expect(q.sql).toContain('and "common_data"."record_image_metadata"."user_id" = $2');
  });

  it("drops the owner from an upsert's update set", () => {
    const q = qb
      .insertInto("app_data.notes__tasks")
      .values({ id: "c1", title: "x" })
      .onConflict((oc) =>
        oc.column("id").doUpdateSet((eb) => ({
          title: eb.ref("excluded.title"),
          user_id: eb.ref("excluded.user_id"),
        })),
      )
      .compile();
    expect(q.sql).toContain(
      'on conflict ("user_id", "id") do update set "title" = "excluded"."title"',
    );
    expect(q.sql).not.toContain('"user_id" = "excluded"."user_id"');
  });
});

describe("a read over several owners", () => {
  const several = ownersReadCompiler(["set-a", "set-b"]);
  const TASKS = "app_data.notes__tasks" as const;

  it("reads the rows of these owners alone", () => {
    const q = several.selectFrom(TASKS).selectAll().where("id", "=", "t1").compile();
    expect(q.sql).toBe(
      'select * from "app_data"."notes__tasks" where "id" = $1 and "app_data"."notes__tasks"."user_id" in ($2, $3)',
    );
    expect(q.parameters).toEqual(["t1", "set-a", "set-b"]);
  });

  it("keeps the owners around a filter with or", () => {
    const q = several
      .selectFrom(TASKS)
      .selectAll()
      .where((eb) => eb.or([eb("id", "=", "t1"), eb("user_id" as never, "=", "set-c")]))
      .compile();
    expect(q.sql).toMatch(/ where \(.* or .*\) and "app_data"."notes__tasks"."user_id" in \(/);
  });

  it("writes nothing and reads no second table", () => {
    for (const statement of [
      () => several.insertInto(TASKS).values({ id: "t1" }).compile(),
      () => several.updateTable(TASKS).set({ title: "x" }).compile(),
      () => several.deleteFrom(TASKS).compile(),
      () => several.selectFrom([TASKS, "app_data.notes__other"]).selectAll().compile(),
      () => several.selectFrom("platform.app_groups").selectAll().compile(),
      () =>
        several
          .selectFrom(`${TASKS} as a`)
          .innerJoin(`${TASKS} as b`, "a.id", "b.id")
          .select("a.id")
          .compile(),
    ]) {
      expect(statement).toThrow(/^owner scope: /);
    }
  });

  it("needs owners", () => {
    for (const wrong of [[], [""], ["set-a", "a/b"]]) {
      expect(() => ownersReadCompiler(wrong)).toThrow(/invalid owners/);
    }
  });
});

describe("the tripwire", () => {
  it("passes a statement the plugin scoped", () => {
    expect(() =>
      assertOwnerScoped(qb.selectFrom("common_data.records").selectAll().compile().sql),
    ).not.toThrow();
  });

  it("refuses a statement compiled around it", () => {
    expect(() =>
      assertOwnerScoped(compiler.selectFrom("common_data.records").selectAll().compile().sql),
    ).toThrow(/unscoped statement/);
    expect(() =>
      assertOwnerScoped(compiler.selectFrom("app_data.notes__tasks").selectAll().compile().sql),
    ).toThrow();
  });

  it("passes statements against the deployment's own tables", () => {
    expect(() =>
      assertOwnerScoped(compiler.selectFrom("platform.access_grants").selectAll().compile().sql),
    ).not.toThrow();
  });
});

describe("rows read back", () => {
  it("lose the owner column", () => {
    expect(withoutOwner({ id: "c1", user_id: USER })).toEqual({ id: "c1" });
  });
});
