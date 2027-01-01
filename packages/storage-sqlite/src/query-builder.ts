import type { Query } from "@starkeep/storage-adapter";
import {
  buildRecordCount,
  buildRecordSelect,
  buildRecordTypeCounts,
  type RecordDialect,
} from "@starkeep/storage-adapter";
import {
  COPY_SET_COLUMN,
  LOCAL_TABLES,
  sqliteMetadataTableName,
} from "@starkeep/protocol-primitives";
import {
  AliasNode,
  DummyDriver,
  IdentifierNode,
  Kysely,
  OperationNodeTransformer,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
  TableNode,
  type KyselyPlugin,
  type OperationNode,
  type PluginTransformQueryArgs,
  type PluginTransformResultArgs,
  type QueryId,
  type SelectQueryNode,
} from "kysely";

// Single dynamic-schema Kysely instance used only to compile SQL — never
// executes. The DummyDriver lets us reuse Kysely's compiler without pulling
// in a real connection. `any` keeps it dialect-agnostic at the row level;
// column names are validated against the live SQLite schema at runtime.
export type DB = Record<string, Record<string, unknown>>;
export const compiler = new Kysely<DB>({
  dialect: {
    createAdapter: () => new SqliteAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new SqliteIntrospector(db),
    createQueryCompiler: () => new SqliteQueryCompiler(),
  },
});

/** Puts the entries of some sets in the place of each table that a query reads. */
class SetsReadTransformer extends OperationNodeTransformer {
  constructor(private readonly setIds: readonly string[]) {
    super();
  }

  private entriesOf = (source: OperationNode): OperationNode => {
    const [table, alias] =
      AliasNode.is(source) && TableNode.is(source.node)
        ? [source.node, source.alias]
        : [source, null];
    // A subquery, whose own tables have this step behind them.
    if (!TableNode.is(table)) return source;
    const { name } = table.table.identifier;
    const entries = compiler
      .selectFrom(name)
      .selectAll()
      .where(COPY_SET_COLUMN, "in", [...this.setIds]);
    return AliasNode.create(entries.toOperationNode(), alias ?? IdentifierNode.create(name));
  };

  protected override transformSelectQuery(
    node: SelectQueryNode,
    queryId?: QueryId,
  ): SelectQueryNode {
    const { from, joins, ...inner } = super.transformSelectQuery(node, queryId);
    return {
      ...inner,
      ...(from ? { from: { ...from, froms: from.froms.map(this.entriesOf) } } : {}),
      ...(joins
        ? { joins: joins.map((join) => ({ ...join, table: this.entriesOf(join.table) })) }
        : {}),
    };
  }
}

/**
 * The compiler for a read of an app's shared tables in the browser's copy. Every
 * table that the query names, also in a join or a subquery, holds the entries of
 * these sets alone.
 */
export function setsReadCompiler(setIds: readonly string[]): typeof compiler {
  const transformer = new SetsReadTransformer(setIds);
  const plugin: KyselyPlugin = {
    transformQuery: ({ node, queryId }: PluginTransformQueryArgs) =>
      transformer.transformNode(node, queryId),
    transformResult: async ({ result }: PluginTransformResultArgs) => result,
  };
  return compiler.withPlugin(plugin);
}

/**
 * What SQLite calls the tables the common record queries read.
 *
 * The queries themselves live in `@starkeep/storage-adapter`'s
 * `record-queries.ts`, once for this backend and Postgres, so the two cannot
 * order or page one query differently.
 */
export const RECORD_DIALECT: RecordDialect = {
  records: LOCAL_TABLES.records,
  labels: LOCAL_TABLES.recordLabels,
  metadataTable: sqliteMetadataTableName,
};

export interface BuiltQuery {
  sql: string;
  params: unknown[];
}

export function buildSelectQuery(query: Query): BuiltQuery {
  const compiled = buildRecordSelect(compiler, RECORD_DIALECT, query);
  return { sql: compiled.sql, params: [...compiled.parameters] };
}

export function buildCountQuery(query: Query): BuiltQuery {
  const compiled = buildRecordCount(compiler, RECORD_DIALECT, query);
  return { sql: compiled.sql, params: [...compiled.parameters] };
}

export function buildTypeCountsQuery(query: Query): BuiltQuery {
  const compiled = buildRecordTypeCounts(compiler, RECORD_DIALECT, query);
  return { sql: compiled.sql, params: [...compiled.parameters] };
}
