/**
 * The shared entries of the apps on a fake cloud (STA-463), in one PGlite
 * database. Several fake clouds may share it, one for each person, as several
 * people use one real cloud.
 *
 * The cloud's own code judges each change, finds the news and makes the marks.
 * Who a request comes from, and whether this person may use the app, is the fake
 * cloud's part.
 */
import { PGlite } from "@electric-sql/pglite";
import {
  answerRowRequest,
  createAppSpecificFactory,
  type DeclaredSharedTable,
} from "@starkeep/common-data-api";
import {
  EVERYONE_SET_ID,
  createHLCClock,
  type SharedExchangeAnswer,
  type SharedPeople,
} from "@starkeep/protocol-primitives";
import {
  guardedClient,
  installSharedTables,
  registerSharedTables,
} from "../../storage-aurora-dsql/__tests__/shared-entries-cloud.js";
import { DsqlSharedEntryApplier } from "../../storage-aurora-dsql/src/app-syncable/apply-shared.js";
import { loadSharedNamespace } from "../../storage-aurora-dsql/src/app-syncable/namespace.js";
import { answerSharedExchange } from "../../storage-aurora-dsql/src/app-syncable/shared-exchange.js";

export interface FakeSharedWriter {
  readonly personId: string;
  /** An admin may delete an entry of another person. */
  readonly mayDeleteAny: boolean;
}

/** A person whom the fake cloud can name. */
export interface FakeSharedPerson {
  readonly id: string;
  name: string | null;
  mayUseApp: boolean;
}

export type FakeSharedEntries = Awaited<ReturnType<typeof createFakeSharedEntries>>;

export async function createFakeSharedEntries() {
  const pg = new PGlite();
  await pg.waitReady;
  const client = guardedClient(pg);
  const clock = createHLCClock({ nodeId: "fake-cloud-shared" });
  const installed = new Set<string>();
  /** The people whom the cloud names, in the order of the list. An older cloud names nobody. */
  const names: { people: FakeSharedPerson[] | null } = { people: null };
  const namesFor = async (ids: readonly string[]): Promise<SharedPeople> => {
    const people = names.people ?? [];
    const users = people.flatMap(({ id, name, mayUseApp }) =>
      mayUseApp && name !== null ? [{ id, name }] : [],
    );
    const others = ids.filter((id) => !users.some((user) => user.id === id));
    const authors = others.map((id) => {
      const name = people.find((person) => person.id === id)?.name ?? null;
      return name === null ? { id } : { id, name };
    });
    return { users, authors };
  };
  /** While true, each shared part answers that the cloud could not serve it. */
  const failures = { shared: false };

  // One connection serves one request after another.
  let queue: Promise<unknown> = Promise.resolve();
  const oneByOne = <T>(body: () => Promise<T>): Promise<T> => {
    const next = queue.then(body);
    queue = next.catch(() => {});
    return next;
  };

  return {
    failures,
    names,
    /** Create the shared tables of an app, or take over what a new version declares. */
    install: (appId: string, tables: readonly DeclaredSharedTable[]) =>
      oneByOne(async () => {
        if (installed.has(appId)) await registerSharedTables(pg, appId, tables);
        else await installSharedTables(pg, appId, tables);
        installed.add(appId);
      }),
    /** The shared part of an exchange. */
    exchange: (
      appId: string,
      writer: FakeSharedWriter,
      request: unknown,
      roomBytes: number,
    ): Promise<SharedExchangeAnswer> =>
      oneByOne(async () => {
        if (failures.shared) return { error: "injected failure of the shared part" };
        return answerSharedExchange(request, {
          appId,
          sets: [{ id: EVERYONE_SET_ID, writer: { ...writer, mayWrite: true } }],
          client,
          clockOf: async () => clock,
          roomBytes,
          now: Date.now,
          ...(names.people === null ? {} : { peopleOf: (_set, ids) => namesFor(ids) }),
        });
      }),
    /** Reads and changes entries as a person does in a browser. */
    as: (appId: string, writer: FakeSharedWriter) => {
      const entries = async () => {
        const namespace = (await loadSharedNamespace(client, appId))!;
        return createAppSpecificFactory({
          namespace: { get: () => namespace, list: () => [namespace] },
          applier: new DsqlSharedEntryApplier(
            client,
            namespace,
            EVERYONE_SET_ID,
            { ...writer, mayWrite: true },
            clock,
          ),
          clock,
          userId: () => EVERYONE_SET_ID,
        })({ subjectType: "app", subjectId: appId })!;
      };
      type Entries = Awaited<ReturnType<typeof entries>>;
      return {
        /** Answers one request about a table, as the cloud's address of the table does. */
        answer: (table: string, request: Parameters<typeof answerRowRequest>[2]) =>
          oneByOne(async () => answerRowRequest(await entries(), table, request)),
        list: (table: string) =>
          oneByOne(async () => {
            // The largest page. Several browsers fill one stand-in with more than a default page.
            const result = await (await entries()).query(table, { limit: "500" });
            return result.mode === "rows" ? result.rows : [];
          }),
        add: (...args: Parameters<Entries["insertRow"]>) =>
          oneByOne(async () => (await entries()).insertRow(...args)),
        change: (...args: Parameters<Entries["updateRow"]>) =>
          oneByOne(async () => (await entries()).updateRow(...args)),
        remove: (...args: Parameters<Entries["deleteRow"]>) =>
          oneByOne(async () => (await entries()).deleteRow(...args)),
      };
    },
    close: () => pg.close(),
  };
}
