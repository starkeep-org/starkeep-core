/**
 * The names in the browser's copy (STA-675): everybody who may use the app, and
 * the others whom an entry or a group of the copy names. One list serves all sets
 * of the app. It stands with the copy for all users and leaves with it.
 *
 * A row without `place` is a person of the second kind. `answered` is 0 until the cloud has
 * said whether this person has a name.
 */
import {
  AUTHOR_COLUMN,
  EVERYONE_SET_ID,
  LOCAL_TABLES,
  SHARED_PEOPLE_MAX_ASKED,
  peopleOfGroup,
  type SharedPeople,
} from "@starkeep/protocol-primitives";
import type { RawDatabase } from "@starkeep/storage-adapter";
import { compiler as qb } from "../query-builder.js";
import {
  copiedTables,
  groupsInCopy,
  run,
  runAll,
  sharedCopyTableName,
  updateSharedCopy,
  type SharedCopy,
} from "./shared-copy.js";

/** After how long a sync asks for the names again. */
const MAX_AGE_MS = 10 * 60 * 1000;

interface StoredPerson {
  readonly id: string;
  readonly name: string | null;
  /** The place among the people who may use the app, or null for anybody else. */
  readonly place: number | null;
  readonly answered: boolean;
}

function storedPeople(db: RawDatabase, appId: string): StoredPerson[] {
  const query = qb
    .selectFrom(LOCAL_TABLES.appSharedPeople)
    .selectAll()
    .where("app_id", "=", appId)
    .where("set_id", "=", EVERYONE_SET_ID)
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

function storePerson(db: RawDatabase, appId: string, person: StoredPerson): void {
  const { id, name, place } = person;
  const columns = { name, place, answered: person.answered ? 1 : 0 };
  const query = qb
    .insertInto(LOCAL_TABLES.appSharedPeople)
    .values({ app_id: appId, set_id: EVERYONE_SET_ID, person_id: id, ...columns })
    .onConflict((oc) => oc.columns(["app_id", "set_id", "person_id"]).doUpdateSet(columns))
    .compile();
  run(db, query);
}

function removePerson(db: RawDatabase, appId: string, id: string): void {
  const query = qb
    .deleteFrom(LOCAL_TABLES.appSharedPeople)
    .where("app_id", "=", appId)
    .where("set_id", "=", EVERYONE_SET_ID)
    .where("person_id", "=", id)
    .compile();
  run(db, query);
}

/** Whom an entry or a group of the copies names: everybody, or `person` alone. */
function namedInCopies(db: RawDatabase, appId: string, person?: string): string[] {
  const authors = copiedTables(db, appId).flatMap(({ name }) => {
    const query = qb
      .selectFrom(sharedCopyTableName(appId, name))
      .select(AUTHOR_COLUMN)
      .distinct()
      .$if(person !== undefined, (one) => one.where(AUTHOR_COLUMN, "=", person!).limit(1))
      .compile();
    return runAll(db, query).map((row) => String(row[AUTHOR_COLUMN]));
  });
  const inGroups = (groupsInCopy(db, appId) ?? []).flatMap(peopleOfGroup);
  const named = [...new Set([...authors, ...inGroups])];
  return person === undefined ? named : named.filter((id) => id === person);
}

/**
 * Note the people whom an answer names. The next question asks for the new ones.
 * True means that there is one.
 */
export function notePeople(db: RawDatabase, appId: string, people: Iterable<string>): boolean {
  const known = new Set(storedPeople(db, appId).map(({ id }) => id));
  const unknown = [...new Set(people)].filter((id) => !known.has(id));
  for (const id of unknown) {
    storePerson(db, appId, { id, name: null, place: null, answered: false });
  }
  return unknown.length > 0;
}

/**
 * The question for the names, or null while the copy knows everybody whom it names and
 * its list is less than ten minutes old.
 */
export function peopleToAsk(
  db: RawDatabase,
  appId: string,
  { peopleAt }: SharedCopy,
  now: number,
): { readonly ids: readonly string[] } | null {
  // A copy from before the names has noted nobody.
  if (peopleAt === null) notePeople(db, appId, namedInCopies(db, appId));
  const old = storedPeople(db, appId).filter(({ place }) => place === null);
  const unknown = old.filter(({ answered }) => !answered);
  const age = peopleAt === null ? Infinity : Math.abs(now - Date.parse(peopleAt));
  if (age < MAX_AGE_MS && unknown.length === 0) return null;
  const ids = [...unknown, ...old.filter(({ answered }) => answered)].map(({ id }) => id);
  return { ids: ids.slice(0, SHARED_PEOPLE_MAX_ASKED) };
}

/** Take the cloud's names. True means that an app has other names to show. */
export function takePeople(
  db: RawDatabase,
  appId: string,
  { users, authors }: SharedPeople,
  now: number,
): boolean {
  const before = new Map(storedPeople(db, appId).map((person) => [person.id, person]));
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
    storePerson(db, appId, person);
    changed ||= !same;
  }
  for (const { id, name, place } of before.values()) {
    // Somebody whom the question did not name keeps the name from before.
    if (place === null) continue;
    changed = true;
    if (namedInCopies(db, appId, id).length > 0) {
      // The name stays until the next question has an answer about it.
      storePerson(db, appId, { id, name, place: null, answered: false });
    } else {
      removePerson(db, appId, id);
    }
  }
  updateSharedCopy(db, appId, EVERYONE_SET_ID, { peopleAt: new Date(now).toISOString() });
  return changed;
}

/** Forget those who may not use the app and whom nothing names any more, as after a lost group. */
export function forgetPeople(db: RawDatabase, appId: string): void {
  for (const { id, place } of storedPeople(db, appId)) {
    if (place === null && namedInCopies(db, appId, id).length === 0) removePerson(db, appId, id);
  }
}

/**
 * What the cloud's address for the names answers: without `ids` the people who
 * may use the app, and with them one answer for each ID.
 */
export function listSharedPeople(
  db: RawDatabase,
  appId: string,
  ids?: readonly string[],
): { id: string; name?: string }[] {
  const people = storedPeople(db, appId);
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
