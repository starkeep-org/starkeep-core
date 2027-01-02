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
  type AppGroup,
  type SharedExchangeAnswer,
  type SharedPeople,
} from "@starkeep/protocol-primitives";
import { writerInGroup } from "@starkeep/storage-adapter";
import {
  guardedClient,
  installSharedTables,
  registerSharedTables,
} from "../../storage-aurora-dsql/__tests__/shared-entries-cloud.js";
import { DsqlSharedEntryApplier } from "../../storage-aurora-dsql/src/app-syncable/apply-shared.js";
import {
  loadGroupNamespace,
  loadSharedNamespace,
} from "../../storage-aurora-dsql/src/app-syncable/namespace.js";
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

/** A group as the fake cloud's list holds it, for everybody in it alike. */
export type FakeGroup = Omit<AppGroup, "can">;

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
  /** The groups of each app, by the ID of the app. */
  const groups = new Map<string, readonly FakeGroup[]>();
  const groupsOf = (appId: string, personId: string): AppGroup[] =>
    (groups.get(appId) ?? []).flatMap((group) => {
      const can =
        group.owner === personId ? "owner" : group.people.find(({ id }) => id === personId)?.can;
      return can === undefined ? [] : [{ can, ...group }];
    });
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
    groups,
    groupsOf,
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
          setsOf: async (ofGroups) => [
            { id: EVERYONE_SET_ID, writer: { ...writer, mayWrite: true } },
            ...(ofGroups ? groupsOf(appId, writer.personId) : []).map((group) => ({
              id: group.id,
              writer: writerInGroup(writer.personId, group.can),
              group,
            })),
          ],
          client,
          clockOf: async () => clock,
          roomBytes,
          now: Date.now,
          ...(names.people === null ? {} : { peopleOf: (_set, ids) => namesFor(ids) }),
        });
      }),
    /** Reads and changes entries as a person does in a browser, in `group` or for all users. */
    as: (appId: string, writer: FakeSharedWriter, group?: string) => {
      const entries = async () => {
        const load = group === undefined ? loadSharedNamespace : loadGroupNamespace;
        const namespace = (await load(client, appId))!;
        const setId = group ?? EVERYONE_SET_ID;
        const can = groupsOf(appId, writer.personId).find(({ id }) => id === group)?.can;
        const mayWrite = { ...writer, mayWrite: true };
        return createAppSpecificFactory({
          namespace: { get: () => namespace, list: () => [namespace] },
          applier: new DsqlSharedEntryApplier(
            client,
            namespace,
            setId,
            can === undefined ? mayWrite : writerInGroup(writer.personId, can),
            clock,
          ),
          clock,
          userId: () => setId,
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
    /** PGlite's `close` sets the process's exit code to 0, which would hide a failed test. */
    close: async () => {
      const { exitCode } = process;
      await pg.close();
      process.exitCode = exitCode;
    },
  };
}
