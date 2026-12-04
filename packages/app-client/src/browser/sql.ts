/** The browser node's own statements, compiled by Kysely and run through the replica's driver. */
import {
  DummyDriver,
  Kysely,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
  sql,
} from "kysely";
import type { RawDatabase } from "@starkeep/storage-adapter";

const qb = new Kysely<Record<string, Record<string, unknown>>>({
  dialect: {
    createAdapter: () => new SqliteAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new SqliteIntrospector(db),
    createQueryCompiler: () => new SqliteQueryCompiler(),
  },
});

/** The replica's own facts, such as its node id and its count of waiting writes. */
const TABLE = "browser_node";

function ensure(raw: RawDatabase): void {
  raw.exec(
    qb.schema
      .createTable(TABLE)
      .ifNotExists()
      .addColumn("k", "text", (c) => c.primaryKey())
      .addColumn("v", "text", (c) => c.notNull())
      .compile().sql,
  );
}

export function readFact(raw: RawDatabase, key: string): string | null {
  ensure(raw);
  const q = qb.selectFrom(TABLE).select("v").where("k", "=", sql.raw("?")).compile();
  const row = raw.prepare(q.sql).get(key) as { v: string } | undefined;
  return row?.v ?? null;
}

export function writeFact(raw: RawDatabase, key: string, value: string): void {
  ensure(raw);
  const q = qb
    .insertInto(TABLE)
    .values({ k: sql.raw("?"), v: sql.raw("?") })
    .onConflict((oc) => oc.column("k").doUpdateSet((eb) => ({ v: eb.ref("excluded.v") })))
    .compile();
  raw.prepare(q.sql).run(key, value);
}
