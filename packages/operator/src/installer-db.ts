/**
 * The cloud cluster as the installer role, `<stackPrefix>_installer`, which
 * the admin role maps to (`dsql-schema-init.ts` in admin-installer).
 *
 * Kept apart from `cloud-registry.ts`, which reads the app folders under
 * STARKEEP_DIR as it loads, so the account actions in `users.ts` can open a
 * connection without touching local state.
 */
import { DsqlSigner } from "@aws-sdk/dsql-signer";
import { createDsqlPool } from "@starkeep/admin-installer/dsql-pool";
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from "kysely";
import pg from "pg";

/** Compile-only Kysely: the compiled `$1`-style SQL runs through a pg pool. */
export const compiler = new Kysely<Record<string, Record<string, unknown>>>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});

export function installerPgUser(stackPrefix: string): string {
  return `${stackPrefix}_installer`.toLowerCase().replace(/-/g, "_");
}

export interface InstallerPoolOptions {
  hostname: string;
  region: string;
  stackPrefix: string;
  credentials: { accessKeyId: string; secretAccessKey: string; sessionToken: string };
  /** Bounds the connect and each statement below the installer's own limits. */
  timeoutMs?: number;
}

/**
 * A one-connection pool on the cloud cluster as the installer role. The caller
 * ends it. The installer's DSQL pool bounds a connect and a statement, so a
 * cluster that stops answering fails the command instead of hanging it
 * (STA-308).
 */
export async function installerPool(options: InstallerPoolOptions): Promise<pg.Pool> {
  const signer = new DsqlSigner({
    hostname: options.hostname,
    region: options.region,
    credentials: options.credentials,
  });
  const token = await signer.getDbConnectAuthToken();
  return createDsqlPool(
    {
      host: options.hostname,
      port: 5432,
      database: "postgres",
      user: installerPgUser(options.stackPrefix),
      password: token,
      ssl: { rejectUnauthorized: true },
      max: 1,
    },
    {
      label: options.hostname,
      ...(options.timeoutMs === undefined
        ? {}
        : { connectTimeoutMs: options.timeoutMs, queryTimeoutMs: options.timeoutMs }),
    },
  );
}
