/**
 * Part of the copy that the browser will keep (STA-675).
 *
 * The names of a set's people on a computer: everybody who may use the app, and
 * the authors of the entries who may use it no longer. The names belong to the
 * copy of the set and leave with it.
 *
 * A row without `place` is such an author. `answered` is 0 until the cloud has
 * said whether the author has a name.
 */
import {
  AUTHOR_COLUMN,
  COPY_SET_COLUMN,
  LOCAL_TABLES,
  SHARED_PEOPLE_MAX_ASKED,
  type SharedPeople,
} from "@starkeep/protocol-primitives";
import type { RawDatabase } from "@starkeep/storage-adapter";
import { compiler as qb } from "../query-builder.js";
import {
  copiedTables,
  run,
  runAll,
  sharedCopyTableName,
  updateSharedCopy,
  type SharedCopy,
  type SharedCopyOwner,
} from "./shared-copy.js";

/** After how long a sync asks for the names again. */
const MAX_AGE_MS = 10 * 60 * 1000;

type SetOfApp = Pick<SharedCopyOwner, "appId" | "setId">;

interface StoredPerson {
  readonly id: string;
  readonly name: string | null;
  /** The place among the people who may use the app, or null for an author of old. */
  readonly place: number | null;
  readonly answered: boolean;
}

function storedPeople(db: RawDatabase, { appId, setId }: SetOfApp): StoredPerson[] {
  const query = qb
    .selectFrom(LOCAL_TABLES.appSharedPeople)
    .selectAll()
    .where("app_id", "=", appId)
    .where("set_id", "=", setId)
    .orderBy("place")
    .orderBy("person_id")
    .compile();
  return runAll(db, query).map((row) => ({
    id: String(row["person_id"]),
    name: row["name"] as string | null,
    place: row["place"] === null ? null : Number(row["place"]),
    answered: row["answered"] === 1,
  }));
}

function storePerson(db: RawDatabase, { appId, setId }: SetOfApp, person: StoredPerson): void {
  const { id, name, place } = person;
  const columns = { name, place, answered: person.answered ? 1 : 0 };
  const query = qb
    .insertInto(LOCAL_TABLES.appSharedPeople)
    .values({ app_id: appId, set_id: setId, person_id: id, ...columns })
    .onConflict((oc) => oc.columns(["app_id", "set_id", "person_id"]).doUpdateSet(columns))
    .compile();
  run(db, query);
}

/** The authors of the entries in the copy, or of one person whether the copy names them. */
function authorsInCopy(db: RawDatabase, { appId, setId }: SetOfApp, person?: string): string[] {
  const authors = copiedTables(db, appId).flatMap(({ name }) => {
    const query = qb
      .selectFrom(sharedCopyTableName(appId, name))
      .select(AUTHOR_COLUMN)
      .distinct()
      .where(COPY_SET_COLUMN, "=", setId)
      .$if(person !== undefined, (one) => one.where(AUTHOR_COLUMN, "=", person!).limit(1))
      .compile();
    return runAll(db, query).map((row) => String(row[AUTHOR_COLUMN]));
  });
  return [...new Set(authors)];
}

/**
 * Note the authors of entries that arrived. The next question names the new ones.
 * True means that there is one.
 */
export function noteAuthors(db: RawDatabase, set: SetOfApp, authors: Iterable<string>): boolean {
  const known = new Set(storedPeople(db, set).map(({ id }) => id));
  const unknown = [...new Set(authors)].filter((id) => !known.has(id));
  for (const id of unknown) {
    storePerson(db, set, { id, name: null, place: null, answered: false });
  }
  return unknown.length > 0;
}

/**
 * The question for the names, or null while the computer knows every author and
 * its list is less than ten minutes old.
 */
export function peopleToAsk(
  db: RawDatabase,
  set: SetOfApp,
  { peopleAt }: SharedCopy,
  now: number,
): { readonly ids: readonly string[] } | null {
  // A copy from before the names has noted nobody.
  if (peopleAt === null) noteAuthors(db, set, authorsInCopy(db, set));
  const old = storedPeople(db, set).filter(({ place }) => place === null);
  const unknown = old.filter(({ answered }) => !answered);
  const age = peopleAt === null ? Infinity : Math.abs(now - Date.parse(peopleAt));
  if (age < MAX_AGE_MS && unknown.length === 0) return null;
  const ids = [...unknown, ...old.filter(({ answered }) => answered)].map(({ id }) => id);
  return { ids: ids.slice(0, SHARED_PEOPLE_MAX_ASKED) };
}

/** Take the cloud's names. True means that an app has other names to show. */
export function takePeople(
  db: RawDatabase,
  set: SetOfApp,
  { users, authors }: SharedPeople,
  now: number,
): boolean {
  const before = new Map(storedPeople(db, set).map((person) => [person.id, person]));
  const next = [
    ...users.map(({ id, name }, place) => ({ id, name, place, answered: true })),
    ...authors.map(({ id, name }) => ({ id, name: name ?? null, place: null, answered: true })),
  ];
  let changed = false;
  for (const person of next) {
    const held = before.get(person.id);
    before.delete(person.id);
    const same = held?.name === person.name && held.place === person.place;
    if (same && held.answered) continue;
    storePerson(db, set, person);
    changed ||= !same;
  }
  for (const { id, name, place } of before.values()) {
    // An author whom the question did not name keeps the name from before.
    if (place === null) continue;
    changed = true;
    if (authorsInCopy(db, set, id).length > 0) {
      // The name stays until the next question has an answer about it.
      storePerson(db, set, { id, name, place: null, answered: false });
    } else {
      const query = qb
        .deleteFrom(LOCAL_TABLES.appSharedPeople)
        .where("app_id", "=", set.appId)
        .where("set_id", "=", set.setId)
        .where("person_id", "=", id);
      run(db, query.compile());
    }
  }
  updateSharedCopy(db, set.appId, set.setId, { peopleAt: new Date(now).toISOString() });
  return changed;
}

/**
 * What the cloud's address for the names answers: without `ids` the people who
 * may use the app, and with them one answer for each ID.
 */
export function listSharedPeople(
  db: RawDatabase,
  set: SetOfApp,
  ids?: readonly string[],
): { id: string; name?: string }[] {
  const people = storedPeople(db, set);
  if (ids === undefined) {
    return people.flatMap(({ id, name, place }) =>
      place === null || name === null ? [] : [{ id, name }],
    );
  }
  const names = new Map(people.map(({ id, name }) => [id, name]));
  return ids.map((id) => {
    const name = names.get(id) ?? null;
    return name === null ? { id } : { id, name };
  });
}
