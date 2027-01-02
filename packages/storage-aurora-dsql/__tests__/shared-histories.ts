/**
 * Every short history of one cloud and the computers of two members and an
 * admin, for one shared table (STA-463). The cloud and the copies run their real
 * code on PGlite and SQLite. The clocks, the network and the order of the actions
 * belong to the history.
 *
 * The second version of the truth is a plain list of actions. It knows no times
 * of fields, no rows and no sync. A computer's list of actions that it has not
 * told the cloud yet arrives whole with a sync, and the last action that the rule
 * allows wins each field.
 *
 * A world of a group is the same with a group's entries. The admin is the group's
 * owner there, the two others can write, and a person off the list loses the group
 * alone. A right to read alone refuses everything that the rule would take.
 */
import { DatabaseSync } from "node:sqlite";
import type { PGlite } from "@electric-sql/pglite";
import {
  createAppSpecificFactory,
  sharedTableInfo,
  type DeclaredSharedTable,
} from "@starkeep/common-data-api";
import {
  EVERYONE_SET_ID,
  createHLCClock,
  type ClockState,
  type HLCClock,
  type SharedExchangeAnswer,
} from "@starkeep/protocol-primitives";
import { writerInGroup, type RawDatabase } from "@starkeep/storage-adapter";
import {
  LOCAL_MIGRATIONS,
  SqliteSharedEntryApplier,
  buildSharedRequest,
  createSharedCopyTables,
  endClosedCopies,
  getSharedNamespace,
  listSharedRefusals,
  loadedGroups,
  migrateLocalStore,
  sharedCopyAccess,
  sharedCopyTableName,
  takeSharedAnswer,
  takeSharedRefusal,
  upsertAppSyncableNamespace,
  type SentSharedSets,
} from "@starkeep/storage-sqlite";
import { DsqlSharedEntryApplier } from "../src/app-syncable/apply-shared.js";
import { loadGroupNamespace, loadSharedNamespace } from "../src/app-syncable/namespace.js";
import { answerSharedExchange } from "../src/app-syncable/shared-exchange.js";
import type { DatabaseClient } from "../src/types.js";
import {
  guardedClient,
  installSharedTables,
  registerSharedTables,
} from "./shared-entries-cloud.js";

const APP = "league";
const GROUP = "set-00000000-0000-4000-8000-000000000001";
const MINUTE = 60_000;
const START = 1_800_000_000_000;
/** Minutes that a clock may run ahead before the cloud gives a change its own time. */
const LIMIT = 5;
const [A, B, C] = [0, 1, 2] as const;
const PEOPLE = ["anna", "ben", "carla"] as const;
const KEYS = ["1", "2", "3"] as const;

type Person = 0 | 1 | 2;
type Field = "x" | "y" | "d";
type Row = Record<string, unknown>;

/** What a person did, as the list of actions keeps it. */
interface Action {
  readonly id: number;
  readonly by: Person;
  readonly key: number;
  /** The time that counts. */
  readonly t: number;
  /** Whether the clock ran so far ahead that the arrival gives the time. */
  readonly far?: boolean;
  readonly x?: number;
  readonly y?: number;
  readonly d?: 0 | 1;
}

/** Everything that a history changed, so that the next one can go on from here. */
interface State {
  readonly minute: number;
  readonly step: number;
  readonly rule: "author" | "everyone";
  readonly access: readonly boolean[];
  readonly readsAlone: readonly boolean[];
  readonly data: number;
  readonly older: boolean;
  readonly cloud: { readonly entries: Row[]; readonly marks: Row[] };
  readonly clocks: readonly (ClockState | undefined)[];
  readonly copies: readonly (readonly Row[][])[];
  readonly inFlight: readonly (Flight | null)[];
  readonly truth: Truth;
}
interface Flight {
  readonly sent: SentSharedSets;
  /** Null when the cloud refused the app. */
  readonly answer: SharedExchangeAnswer | null;
  /** The actions of the computer at the time of the request. */
  readonly offered: readonly Action[];
  readonly arrived: readonly number[];
}
interface Truth {
  readonly authors: Readonly<Record<number, Person>>;
  /** The actions that the cloud took. */
  readonly taken: readonly Action[];
  /** The actions that the rule refused, each with its computer. */
  readonly refused: readonly Action[];
  /** The actions that no sync has carried yet, by computer. */
  readonly waiting: readonly (readonly Action[])[];
  /** Every action on a computer, to know which one a later one replaced. */
  readonly all: readonly Action[];
  /** The actions that the cloud took and that somebody deleted with all data. */
  readonly deleted: readonly number[];
  /** The computers that lost their copy once, and their list of refused changes with it. */
  readonly lostCopy: readonly boolean[];
}

const table = (changeBy: string, ofGroup: boolean): DeclaredSharedTable => ({
  name: "todos",
  changeBy,
  offline: true,
  ...(ofGroup ? { in: "groups" as const } : {}),
  columns: [
    { name: "id", type: "text", primaryKey: true, notNull: true },
    { name: "x", type: "integer" },
    { name: "y", type: "integer" },
  ],
});

type ActionKind = "x" | "y" | "del" | "add";
interface Step {
  readonly name: string;
  may(world: World): boolean | Promise<boolean>;
  run(world: World): Promise<void>;
}

const LOCAL_TABLES = [
  sharedCopyTableName(APP, "todos"),
  "platform_app_shared_copies",
  "platform_app_shared_refusals",
  "platform_app_shared_people",
];

export class World {
  private minute = 10;
  private step = 0;
  private rule: "author" | "everyone" = "everyone";
  private access: boolean[] = [true, true, true];
  /** Who can only read the group. */
  private readsAlone: boolean[] = [false, false, false];
  /** Which data the cloud holds. Each deletion begins another one. */
  private data = 1;
  /** Whether the cloud's version of the app does not know the field `y` yet. */
  private older = false;
  private clocks: HLCClock[] = [];
  private clockStates: (ClockState | undefined)[] = [];
  private inFlight: (Flight | null)[] = [null, null, null];
  private truth: Truth = {
    authors: {},
    taken: [],
    refused: [],
    waiting: [[], [], []],
    all: [],
    deleted: [],
    lostCopy: [false, false, false],
  };
  private readonly client: DatabaseClient;

  private constructor(
    private readonly pg: PGlite,
    private readonly computers: readonly RawDatabase[],
    private readonly offsets: readonly number[],
    private readonly ofGroup: boolean,
  ) {
    this.client = guardedClient(pg);
  }

  static async open(
    pg: PGlite,
    { rule, offsets = [0, 0, 0], ofGroup = false }: (typeof SETS)[string],
  ): Promise<World> {
    await installSharedTables(pg, APP, [table(rule, ofGroup)]);
    const followsNone = table("everyone", ofGroup);
    const computers = PEOPLE.map(() => {
      const db = new DatabaseSync(":memory:") as unknown as RawDatabase;
      migrateLocalStore(db as never, { migrations: LOCAL_MIGRATIONS });
      // A changed program follows no rule, so the copy knows none.
      createSharedCopyTables(db, APP, [followsNone]);
      upsertAppSyncableNamespace(db, APP, [], false, [sharedTableInfo(followsNone)]);
      return db;
    });
    const world = new World(pg, computers, offsets, ofGroup);
    world.rule = rule;
    world.useClocks([]);
    for (const key of [0, 1]) await world.online(A, key, "add", 0);
    for (const who of [A, B, C]) await world.sync(who);
    // The history begins here, with two entries that everybody has.
    world.truth = {
      ...world.truth,
      authors: { 0: A, 1: A },
      taken: [0, 1].map((key) => ({ id: -1 - key, by: A, key, t: 0, x: 0, y: 0, d: 0 as const })),
    };
    return world;
  }

  private get setId(): string {
    return this.ofGroup ? GROUP : EVERYONE_SET_ID;
  }
  private get cloudTable(): string {
    return `app_data.league___starkeep_${this.ofGroup ? "group" : "set"}_todos`;
  }

  // ---- Going back to an earlier point ----

  private useClocks(states: readonly (ClockState | undefined)[]): void {
    const wallOf = [
      ...this.offsets.map((offset) => () => START + (this.minute + offset) * MINUTE),
      ...[0, 1].map(() => () => START + this.minute * MINUTE),
    ];
    this.clockStates = wallOf.map((_, i) => states[i]);
    this.clocks = wallOf.map((wallClockFunction, i) =>
      createHLCClock({
        nodeId: i < 3 ? `computer-${i}` : `cloud-${i - 3}`,
        wallClockFunction,
        ...(states[i] ? { initialState: states[i] } : {}),
        onTick: (state) => {
          this.clockStates[i] = state;
        },
      }),
    );
  }

  async save(): Promise<State> {
    const rows = async (name: string) => (await this.pg.query<Row>(`SELECT * FROM ${name}`)).rows;
    return {
      minute: this.minute,
      step: this.step,
      rule: this.rule,
      access: [...this.access],
      readsAlone: [...this.readsAlone],
      data: this.data,
      older: this.older,
      cloud: {
        entries: await rows(this.cloudTable),
        marks: await rows("app_data.league___starkeep_node_watermarks"),
      },
      clocks: [...this.clockStates],
      copies: this.computers.map((db) =>
        LOCAL_TABLES.map((name) => db.prepare(`SELECT * FROM "${name}"`).all() as Row[]),
      ),
      inFlight: [...this.inFlight],
      truth: this.truth,
    };
  }

  async load(state: State): Promise<void> {
    this.minute = state.minute;
    this.step = state.step;
    this.access = [...state.access];
    this.readsAlone = [...state.readsAlone];
    this.inFlight = [...state.inFlight];
    this.truth = state.truth;
    this.useClocks(state.clocks);
    if (this.rule !== state.rule || this.data !== state.data || this.older !== state.older) {
      this.older = state.older;
      await this.register(state.rule, state.data);
    }
    const text = (value: unknown) =>
      value === null || typeof value === "number"
        ? String(value)
        : `'${String(value).replaceAll("'", "''")}'`;
    const refill = (name: string, rows: Row[]) =>
      `DELETE FROM ${name};` +
      rows
        .map(
          (row) =>
            `INSERT INTO ${name} (${Object.keys(row).join(", ")}) VALUES (${Object.values(row).map(text).join(", ")});`,
        )
        .join("");
    await this.pg.exec(
      refill(this.cloudTable, state.cloud.entries) +
        refill("app_data.league___starkeep_node_watermarks", state.cloud.marks),
    );
    for (const [i, db] of this.computers.entries()) {
      db.exec(LOCAL_TABLES.map((name, t) => refill(`"${name}"`, state.copies[i]![t]!)).join(""));
    }
  }

  // ---- The cloud ----

  private cloudClock(): HLCClock {
    return this.clocks[3 + (this.step % 2)]!;
  }

  private async register(rule: World["rule"], data: number): Promise<void> {
    [this.rule, this.data] = [rule, data];
    // The first data has no ID, as on a cloud from before the IDs.
    const { columns, ...rest } = table(rule, this.ofGroup);
    const known = columns.filter(({ name }) => !this.older || name !== "y");
    await registerSharedTables(
      this.pg,
      APP,
      [{ ...rest, columns: known }],
      data === 1 ? undefined : `${data}`,
    );
  }

  private async setOlder(older: boolean): Promise<void> {
    this.older = older;
    await this.register(this.rule, this.data);
  }

  /** An uninstall in the cloud, "Delete data" and a new install. */
  private async deleteData(): Promise<void> {
    await this.pg.exec(
      `DELETE FROM ${this.cloudTable}; DELETE FROM app_data.league___starkeep_node_watermarks`,
    );
    await this.register(this.rule, this.data + 1);
    const { deleted, taken } = this.truth;
    const gone = [...deleted, ...taken.map(({ id }) => id)];
    this.truth = { ...this.truth, authors: {}, taken: [], deleted: gone };
  }

  /** The person's session ends, and the person signs in again. */
  private signOutAndIn(who: Person): void {
    endClosedCopies(this.computers[who]!);
  }

  private rightOf(who: Person) {
    return who === C ? "owner" : this.readsAlone[who] ? "read" : "write";
  }
  private writer(who: Person) {
    if (this.ofGroup) return writerInGroup(PEOPLE[who], this.rightOf(who));
    return { personId: PEOPLE[who], mayWrite: true, mayDeleteAny: who === C };
  }

  /** A change in the browser, which the cloud judges at once. */
  private async online(who: Person, key: number, kind: ActionKind, value: number): Promise<void> {
    const clock = this.cloudClock();
    const namespace = (await (this.ofGroup ? loadGroupNamespace : loadSharedNamespace)(
      this.client,
      APP,
    ))!;
    const applier = new DsqlSharedEntryApplier(
      this.client,
      namespace,
      this.setId,
      this.writer(who),
      clock,
    );
    const entries = createAppSpecificFactory({
      namespace: { get: () => namespace, list: () => [namespace] },
      applier,
      clock,
      userId: () => this.setId,
    })({ subjectType: "app", subjectId: APP })!;
    await write(entries, key, kind, value).catch(() => {});
    const action = { id: value, by: who, key, t: this.minute, ...effect(kind, value) };
    this.arrive(action);
  }

  private async exchange(who: Person, onlyOne = false): Promise<Flight | null> {
    const person = { appId: APP, personId: PEOPLE[who] };
    const built = buildSharedRequest(this.computers[who]!, person)!;
    const all = built.sent.sets.get(this.setId);
    const changes = (all?.changes ?? []).slice(0, onlyOne ? 1 : undefined);
    const sets = new Map(built.sent.sets);
    if (all) sets.set(this.setId, { ...all, changes });
    const sent = { ...built.sent, sets };
    const offered = this.truth.waiting[who]!;
    if (!this.access[who] && !this.ofGroup) return { sent, answer: null, offered, arrived: [] };
    const asked = built.request.sets.map((set) =>
      set.id === this.setId ? { ...set, changes } : set,
    );
    const everyone = { id: EVERYONE_SET_ID, writer: { ...this.writer(who), mayDeleteAny: false } };
    const members = PEOPLE.map((id, i) => ({ id, can: this.rightOf(i as Person) }));
    const owner = PEOPLE[C];
    const people = members.filter(({ id }) => id !== owner) as { id: string; can: "read" }[];
    const group = { id: GROUP, can: this.rightOf(who), owner, people } as const;
    const answer = await answerSharedExchange(JSON.parse(JSON.stringify({ sets: asked })), {
      appId: APP,
      setsOf: async () =>
        this.ofGroup
          ? [
              everyone,
              ...(this.access[who] ? [{ id: GROUP, writer: this.writer(who), group }] : []),
            ]
          : [{ id: EVERYONE_SET_ID, writer: this.writer(who) }],
      client: this.client,
      clockOf: async () => this.cloudClock(),
      roomBytes: Infinity,
      now: () => START + this.minute * MINUTE,
    });
    const landed = this.answersIn(answer).filter(
      ({ result }) => result !== "clock" && result !== "later",
    );
    const keys = landed.map(({ key }) => KEYS.indexOf(key["id"] as never));
    const arriving = offered.filter(({ key }) => keys.includes(key));
    const added = changes.filter((one) => one.added).map(({ key }) => key["id"]);
    for (const key of new Set(arriving.map((action) => action.key))) {
      // The actions of one entry travel as one change, and the cloud judges them together.
      const change = arriving.filter((action) => action.key === key);
      const late = this.isLate(key, change);
      for (const action of change) this.arrive(action, { adds: added.includes(KEYS[key]), late });
    }
    return { sent, answer, offered, arrived: arriving.map(({ id }) => id) };
  }

  private partOf(answer: SharedExchangeAnswer) {
    if ("error" in answer) throw new Error(answer.error);
    return answer.sets.find(({ id }) => id === this.setId);
  }
  private answersIn(answer: SharedExchangeAnswer) {
    return this.partOf(answer)?.answers ?? [];
  }

  // ---- A computer ----

  private async edit(who: Person, key: number, kind: ActionKind, value: number): Promise<void> {
    const db = this.computers[who]!;
    const clock = this.clocks[who]!;
    const entries = createAppSpecificFactory({
      namespace: { get: (id) => getSharedNamespace(db, id), list: () => [] },
      applier: new SqliteSharedEntryApplier(db, this.setId, this.writer(who), clock),
      clock,
      userId: () => this.setId,
    })({ subjectType: "app", subjectId: APP })!;
    await write(entries, key, kind, value);

    const now: Action = {
      id: value,
      by: who,
      key,
      t: this.minute,
      far: this.offsets[who]! > LIMIT,
      ...effect(kind, value),
    };
    // A later action replaces the fields of one that has not left the computer.
    const flown = this.inFlight[who]?.arrived ?? [];
    const waiting = this.truth.waiting[who]!.flatMap((before) => {
      if (before.key !== key || flown.includes(before.id)) return [before];
      const left = Object.fromEntries(
        Object.entries(before).filter(([f]) => !["x", "y", "d"].includes(f) || !(f in now)),
      ) as unknown as Action;
      return "x" in left || "y" in left || "d" in left ? [left] : [];
    });
    this.truth = {
      ...this.truth,
      all: [...this.truth.all, now],
      waiting: this.truth.waiting.map((w, i) => (i === who ? [...waiting, now] : w)),
    };
  }

  /** The answer arrives. `moved` counts what changed a place. */
  private take(who: Person, { sent, answer, offered, arrived }: Flight) {
    const db = this.computers[who]!;
    const owner = { appId: APP, personId: PEOPLE[who] };
    const setWaiting = (waiting: readonly Action[]) => {
      this.truth = {
        ...this.truth,
        waiting: this.truth.waiting.map((w, i) => (i === who ? waiting : w)),
      };
    };
    const outcome =
      answer === null
        ? { more: false, refused: takeSharedRefusal(db, owner) }
        : takeSharedAnswer(db, owner, sent, answer, this.clocks[who]!);
    if (
      answer === null ||
      !("sets" in answer && answer.member.some(({ id }) => id === this.setId))
    ) {
      setWaiting([]);
      this.inFlight[who] = null;
      const lostCopy = this.truth.lostCopy.map((lost, i) => lost || i === who);
      this.truth = { ...this.truth, lostCopy };
      return { moved: 0, more: false };
    }
    const answers = this.answersIn(answer);
    const far = answers
      .filter(({ result }) => result === "clock")
      .map(({ key }) => KEYS.indexOf(key["id"] as never));
    // The time of the cloud's answer counts from now on, and the order of the actions stays.
    const cloudNow = answers.find(({ result }) => result === "clock")?.now ?? START;
    const givenAt = (cloudNow - START) / MINUTE;
    const given = offered.filter(({ key }) => far.includes(key)).map(({ id }) => id);
    setWaiting(
      this.truth.waiting[who]!.filter(({ id }) => !arrived.includes(id)).map((action) =>
        action.far && given.includes(action.id)
          ? { ...action, far: false, t: givenAt + action.t / 1e6 }
          : action,
      ),
    );
    const changes = sent.sets.get(this.setId)?.changes ?? [];
    const moved = changes.length + (this.partOf(answer)?.news.length ?? 0);
    return { moved, more: outcome.more || far.length > 0 };
  }

  private async sync(who: Person, onlyOne = false): Promise<number> {
    this.inFlight[who] = null;
    let moved = 0;
    for (let round = 0; round < 3; round += 1) {
      const taken = this.take(who, (await this.exchange(who, onlyOne))!);
      moved += taken.moved;
      if (!taken.more) break;
    }
    return moved;
  }

  // ---- The list of actions ----

  /** `adds`: the change brings a whole new entry. Any other one needs an entry in the cloud. */
  private arrive(action: Action, { adds = true, late = false } = {}): void {
    const readsAlone = this.readsAlone[action.by]!;
    // A change whose answer got lost goes again. One that the cloud refused may
    // pass by then, because the rule changed, and the last judgment counts.
    const refused = this.truth.refused.filter(({ id }) => id !== action.id);
    const truth = { ...this.truth, refused };
    const { key, by } = action;
    if (truth.taken.some(({ id }) => id === action.id)) return;
    const authors = key in truth.authors ? truth.authors : { ...truth.authors, [key]: by };
    const allowed =
      !readsAlone &&
      (adds || key in truth.authors) &&
      (this.rule === "everyone" ||
        authors[key] === by ||
        (by === C && action.d === 1 && !("x" in action) && !("y" in action)));
    const counted = this.counted(action);
    this.truth =
      allowed && !late
        ? { ...truth, authors, taken: [...truth.taken, counted] }
        : { ...truth, refused: [...truth.refused, action] };
  }

  /** The cloud counts a time from a clock that runs far ahead as its own present time. */
  private counted(action: Action): Action {
    return action.far ? { ...action, t: this.minute + action.t / 1e6 } : action;
  }

  /** A deleted entry takes another deletion, or a later change that adds the entry again. */
  private isLate(key: number, change: readonly Action[]): boolean {
    const { value, at } = this.latest(key);
    const last = change.filter(({ d }) => d !== undefined).at(-1);
    if (value.d !== 1 || last?.d === 1) return false;
    return last === undefined || this.counted(last).t <= at.d;
  }

  /** What an entry must hold by the list of actions, or null for none. */
  private expected(key: number) {
    if (!(key in this.truth.authors)) return null;
    return { ...this.latest(key).value, by: PEOPLE[this.truth.authors[key]!] };
  }

  /** The latest value of each field among the actions that the cloud took, with its time. */
  private latest(key: number) {
    const value: Record<Field, number | null> = { x: null, y: null, d: 0 };
    const at: Record<Field, number> = { x: -1, y: -1, d: -1 };
    for (const action of this.truth.taken.filter((a) => a.key === key)) {
      for (const field of ["x", "y", "d"] as const) {
        const set = action[field];
        if (set === undefined || action.t < at[field]) continue;
        at[field] = action.t;
        value[field] = set;
      }
    }
    return { value, at };
  }

  // ---- The checks ----

  private view(rows: readonly Row[]) {
    return KEYS.map((id) => {
      const row = rows.find((r) => r["id"] === id);
      return row
        ? { x: row["x"], y: row["y"], d: row["deleted_at"] === null ? 0 : 1, by: row["created_by"] }
        : null;
    });
  }
  private copyOf(who: Person) {
    const rows = this.computers[who]!.prepare(`SELECT * FROM "${LOCAL_TABLES[0]}"`).all() as Row[];
    return this.view(rows);
  }
  private async cloudView() {
    const { rows } = await this.pg.query<Row>(`SELECT * FROM ${this.cloudTable}`);
    return this.view(rows);
  }

  /** A value of a refused action, which nobody else may ever see. */
  async refusedValueSeen(): Promise<string | null> {
    const cloud = await this.cloudView();
    for (const { id, by, x, y } of this.truth.refused) {
      // The others read it before the deletion, and the repetition came after.
      if (this.truth.deleted.includes(id)) continue;
      const places = [
        cloud,
        ...([A, B, C] as const).filter((p) => p !== by).map((p) => this.copyOf(p)),
      ];
      const seen = places.some((rows) =>
        rows.some((r) => r && ((x !== undefined && r.x === x) || (y !== undefined && r.y === y))),
      );
      if (seen) return "somebody sees a refused value";
    }
    return null;
  }

  /** Let everybody sync until nothing moves, and compare. Null when all is right. */
  async settle(loose: boolean): Promise<string | null> {
    // A change with a field that the cloud lacks waits for the cloud's update.
    if (this.older) await this.setOlder(false);
    let moved = 0;
    for (let round = 0; round < 3; round += 1) {
      moved = 0;
      for (const who of [A, B, C]) {
        this.minute += 1;
        this.step += 1;
        moved += await this.sync(who);
      }
    }
    if (moved > 0) return "the computers never come to rest";
    const cloud = await this.cloudView();
    for (const who of [A, B, C]) {
      const want = this.access[who] ? cloud : [null, null, null];
      const have = this.copyOf(who);
      if (JSON.stringify(have) !== JSON.stringify(want)) {
        return `${PEOPLE[who]}'s copy is ${JSON.stringify(have)}, and the cloud ${JSON.stringify(want)}`;
      }
    }
    const lost = this.truth.waiting.flat().find(({ by }) => this.access[by]);
    if (lost) return `a change of ${PEOPLE[lost.by]} never reached the cloud, and nobody says so`;
    for (const [key] of KEYS.entries()) {
      const want = this.expected(key);
      const have = cloud[key];
      // Nobody reads the values of a deleted entry.
      const same = want?.d === 1 ? have?.d === 1 && have.by === want.by : equal(have, want);
      if (!loose && !same) {
        return `entry ${key + 1} is ${JSON.stringify(have)}, and the actions say ${JSON.stringify(want)}`;
      }
    }
    return this.falseRefusal(cloud) ?? (loose ? null : this.missingRefusal());
  }

  /** A list names no value that everybody reads. Each action brings a value of its own. */
  private falseRefusal(cloud: Awaited<ReturnType<World["cloudView"]>>): string | null {
    for (const who of [A, B, C]) {
      const owner = { appId: APP, setId: this.setId, personId: PEOPLE[who] };
      for (const { key, changes } of listSharedRefusals(this.computers[who]!, owner)) {
        const entry = cloud[KEYS.indexOf(key["id"] as never)];
        if (entry?.d !== 0) continue;
        for (const field of ["x", "y"] as const) {
          if (changes[field] && changes[field] === entry[field]) {
            return `${PEOPLE[who]}'s list names ${field}=${entry[field]}, which the cloud holds`;
          }
        }
      }
    }
    return null;
  }

  /** A refused action stands in the list of its computer, unless a later one replaced it. */
  private missingRefusal(): string | null {
    for (const action of this.truth.refused) {
      const { by, key } = action;
      if (this.truth.lostCopy[by] || !this.truth.all.some(({ id }) => id === action.id)) continue;
      const owner = { appId: APP, setId: this.setId, personId: PEOPLE[by] };
      const listed = listSharedRefusals(this.computers[by]!, owner);
      for (const field of ["x", "y"] as const) {
        const value = action[field];
        if (value === undefined || value === 0) continue;
        const replaced = this.truth.all.some(
          (a) => a.by === by && a.key === key && a.id > action.id && field in a,
        );
        if (!replaced && !listed.some(({ changes }) => changes[field] === value)) {
          return `the refused ${field}=${value} stands in no list`;
        }
      }
    }
    return null;
  }

  // ---- The actions of a history ----

  static readonly steps = {
    computer: (who: Person, key: number, kind: ActionKind): Step => ({
      name: `${PEOPLE[who]} ${kind} ${key + 1}`,
      may: (world) => {
        const owner = { appId: APP, setId: world.setId, personId: PEOPLE[who] };
        const db = world.computers[who]!;
        if (sharedCopyAccess(db, owner, "todos") !== "open") return false;
        // A changed program follows no rule, but the copy knows the right.
        const listed = world.ofGroup ? loadedGroups(db, owner) : [];
        if (!listed || listed.some(({ can }) => can === "read")) return false;
        const row = world.copyOf(who)[key];
        return kind === "add" ? row?.d === 1 || (key === 2 && !row) : row?.d === 0;
      },
      run: (world) => world.edit(who, key, kind, world.nextValue()),
    }),
    browser: (who: Person, key: number, kind: ActionKind): Step => ({
      name: `${PEOPLE[who]} online ${kind} ${key + 1}`,
      may: async (world) => {
        const row = (await world.cloudView())[key];
        return kind === "add" ? row?.d === 1 : row?.d === 0;
      },
      run: (world) => world.online(who, key, kind, world.nextValue()),
    }),
    sync: (who: Person): Step => ({
      name: `${PEOPLE[who]} syncs`,
      may: () => true,
      run: async (world) => void (await world.sync(who)),
    }),
    syncOne: (who: Person): Step => ({
      name: `${PEOPLE[who]} syncs one change`,
      may: (world) => new Set(world.truth.waiting[who]!.map((a) => a.key)).size > 1,
      run: async (world) => void (await world.sync(who, true)),
    }),
    /** The request arrives, and the answer may never come. */
    send: (who: Person): Step => ({
      name: `${PEOPLE[who]} sends`,
      may: (world) => world.truth.waiting[who]!.length > 0,
      run: async (world) => {
        world.inFlight[who] = await world.exchange(who);
      },
    }),
    answer: (who: Person): Step => ({
      name: `${PEOPLE[who]} gets the answer`,
      may: (world) => world.inFlight[who] !== null,
      run: async (world) => {
        const flight = world.inFlight[who]!;
        world.inFlight[who] = null;
        world.take(who, flight);
      },
    }),
    rule: (rule: World["rule"]): Step => ({
      name: `the rule becomes ${rule}`,
      may: (world) => world.rule !== rule,
      run: (world) => world.register(rule, world.data),
    }),
    version: (older: boolean): Step => ({
      name: `the cloud gets the ${older ? "older" : "newer"} version`,
      may: (world) => world.older !== older,
      run: (world) => world.setOlder(older),
    }),
    deletion: (): Step => ({
      name: "the data is deleted",
      may: async (world) => (await world.cloudView()).some((row) => row !== null),
      run: (world) => world.deleteData(),
    }),
    signOut: (who: Person): Step => ({
      name: `${PEOPLE[who]} signs out and in`,
      may: () => true,
      run: async (world) => world.signOutAndIn(who),
    }),
    access: (who: Person): Step => ({
      name: `${PEOPLE[who]} loses or gets the app`,
      may: () => true,
      run: async (world) => {
        world.access[who] = !world.access[who];
      },
    }),
    right: (who: Person): Step => ({
      name: `${PEOPLE[who]} loses or gets the right to write`,
      may: () => true,
      run: async (world) => {
        world.readsAlone[who] = !world.readsAlone[who];
      },
    }),
  };

  private nextValue(): number {
    return 100 + this.step;
  }
  async act(step: Step): Promise<void> {
    this.minute += 1;
    this.step += 1;
    await step.run(this);
  }
}

const equal = (a: unknown, b: unknown) =>
  JSON.stringify(sorted(a as Row | null)) === JSON.stringify(sorted(b as Row | null));
const sorted = (row: Row | null) => row && Object.entries(row).sort(([a], [b]) => (a < b ? -1 : 1));

function effect(kind: ActionKind, value: number): Partial<Action> {
  if (kind === "x") return { x: value };
  if (kind === "y") return { y: value };
  return kind === "del" ? { d: 1 } : { x: value, y: value, d: 0 };
}

async function write(
  entries: NonNullable<ReturnType<ReturnType<typeof createAppSpecificFactory>>>,
  key: number,
  kind: ActionKind,
  value: number,
): Promise<void> {
  const id = KEYS[key]!;
  if (kind === "add") await entries.insertRow("todos", { id, x: value, y: value });
  else if (kind === "del") await entries.deleteRow("todos", { id });
  else await entries.updateRow("todos", { id }, { [kind]: value });
}

// ---- The sets of actions ------------------------------------------------------------

const {
  computer,
  browser,
  sync,
  syncOne,
  send,
  answer,
  rule,
  access,
  version,
  deletion,
  signOut,
  right,
} = World.steps;
const FAR = 1440;

export const SETS: Record<
  string,
  {
    rule: "author" | "everyone";
    offsets?: readonly number[];
    loose?: boolean;
    ofGroup?: boolean;
    steps: Step[];
  }
> = {
  author: {
    rule: "author",
    steps: [
      ...(["x", "y", "del", "add"] as const).map((kind) => computer(A, 0, kind)),
      computer(A, 1, "x"),
      ...(["x", "del", "add"] as const).map((kind) => computer(B, 0, kind)),
      ...(["del", "x", "add"] as const).map((kind) => computer(C, 0, kind)),
      browser(A, 0, "x"),
      browser(C, 0, "del"),
      browser(B, 0, "x"),
      ...[sync(A), sync(B), sync(C), syncOne(A), send(A), send(B), answer(A), answer(B)],
    ],
  },
  everyone: {
    rule: "everyone",
    steps: [
      ...(["x", "y", "del", "add"] as const).map((kind) => computer(A, 0, kind)),
      computer(A, 1, "x"),
      ...(["x", "del", "add"] as const).map((kind) => computer(B, 0, kind)),
      computer(B, 1, "x"),
      computer(B, 2, "add"),
      computer(A, 2, "add"),
      browser(C, 0, "x"),
      browser(C, 0, "del"),
      ...[sync(A), sync(B), syncOne(A), syncOne(B), send(A), send(B), answer(A), answer(B)],
    ],
  },
  "a changed rule": {
    rule: "everyone",
    steps: [
      ...(["x", "del", "add"] as const).map((kind) => computer(A, 0, kind)),
      ...(["x", "y", "del"] as const).map((kind) => computer(B, 0, kind)),
      computer(B, 1, "x"),
      computer(B, 2, "add"),
      computer(C, 0, "del"),
      rule("author"),
      rule("everyone"),
      ...[sync(A), sync(B), sync(C), syncOne(B), send(B), answer(B)],
    ],
  },
  "a lost app": {
    rule: "everyone",
    steps: [
      ...(["x", "del"] as const).map((kind) => computer(A, 0, kind)),
      ...(["x", "y", "del", "add"] as const).map((kind) => computer(B, 0, kind)),
      computer(B, 2, "add"),
      browser(C, 0, "x"),
      access(B),
      ...[sync(A), sync(B), send(B), answer(B)],
    ],
  },
  "a group, its list and its rights": {
    rule: "everyone",
    ofGroup: true,
    steps: [
      ...(["x", "del"] as const).map((kind) => computer(A, 0, kind)),
      ...(["x", "y", "del", "add"] as const).map((kind) => computer(B, 0, kind)),
      computer(B, 2, "add"),
      browser(C, 0, "x"),
      browser(B, 0, "x"),
      access(B),
      right(B),
      signOut(B),
      ...[sync(A), sync(B), syncOne(B), send(B), answer(B)],
    ],
  },
  "a group whose entries belong to their authors": {
    rule: "author",
    ofGroup: true,
    steps: [
      ...(["x", "del"] as const).map((kind) => computer(A, 0, kind)),
      ...(["x", "del"] as const).map((kind) => computer(B, 0, kind)),
      computer(B, 2, "add"),
      ...(["del", "x"] as const).map((kind) => computer(C, 0, kind)),
      access(B),
      right(A),
      rule("everyone"),
      ...[sync(A), sync(B), sync(C), send(A), answer(A)],
    ],
  },
  "deleted data and a sign-out": {
    rule: "everyone",
    steps: [
      ...(["x", "del", "add"] as const).map((kind) => computer(A, 0, kind)),
      ...(["add", "x"] as const).map((kind) => computer(A, 2, kind)),
      ...(["x", "y"] as const).map((kind) => computer(B, 0, kind)),
      computer(B, 1, "del"),
      deletion(),
      signOut(A),
      signOut(B),
      ...[sync(A), sync(B), syncOne(A), send(A), answer(A)],
    ],
  },
  "a field that the cloud lacks": {
    rule: "everyone",
    steps: [
      ...(["x", "y", "del", "add"] as const).map((kind) => computer(A, 0, kind)),
      ...(["y", "x"] as const).map((kind) => computer(A, 1, kind)),
      ...(["x", "y", "del"] as const).map((kind) => computer(B, 0, kind)),
      browser(C, 0, "x"),
      version(true),
      version(false),
      signOut(A),
      ...[sync(A), sync(B), syncOne(A), send(A), answer(A)],
    ],
  },
  "a clock a day ahead": {
    rule: "everyone",
    offsets: [0, FAR, 0],
    steps: [
      ...(["x", "y", "del", "add"] as const).map((kind) => computer(A, 0, kind)),
      ...(["x", "y", "del", "add"] as const).map((kind) => computer(B, 0, kind)),
      computer(B, 1, "x"),
      browser(C, 0, "x"),
      ...[sync(A), sync(B), syncOne(B), send(B), answer(B)],
    ],
  },
  "clocks three minutes apart": {
    rule: "everyone",
    offsets: [-3, 3, 0],
    loose: true,
    steps: [
      ...(["x", "y", "del", "add"] as const).map((kind) => computer(A, 0, kind)),
      ...(["x", "del", "add"] as const).map((kind) => computer(B, 0, kind)),
      computer(B, 1, "x"),
      browser(C, 0, "x"),
      ...[sync(A), sync(B), syncOne(B), send(A), send(B), answer(A), answer(B)],
    ],
  },
};

export interface Wrong {
  readonly history: string;
  readonly what: string;
}

/** Every history of up to `depth` actions. */
export async function everyHistory(world: World, set: (typeof SETS)[string], depth: number) {
  const wrong: Wrong[] = [];
  let histories = 0;
  const walk = async (state: State, path: readonly string[]): Promise<void> => {
    for (const step of set.steps) {
      await world.load(state);
      if (!(await step.may(world))) continue;
      await world.act(step);
      const history = [...path, step.name];
      histories += 1;
      const seen = await world.refusedValueSeen();
      const after = history.length < depth ? await world.save() : null;
      const what =
        seen ?? (await world.settle(set.loose === true)) ?? (await world.refusedValueSeen());
      if (what !== null) wrong.push({ history: history.join(", "), what });
      if (after) await walk(after, history);
    }
  };
  await walk(await world.save(), []);
  return { histories, wrong };
}

/** One history of `length` actions, which `pick` chooses. */
export async function longHistory(
  world: World,
  set: (typeof SETS)[string],
  length: number,
  pick: (below: number) => number,
): Promise<Wrong | null> {
  const path: string[] = [];
  while (path.length < length) {
    const step = set.steps[pick(set.steps.length)]!;
    if (!(await step.may(world))) continue;
    await world.act(step);
    path.push(step.name);
    const seen = await world.refusedValueSeen();
    if (seen) return { history: path.join(", "), what: seen };
  }
  const what = await world.settle(set.loose === true);
  return what === null ? null : { history: path.join(", "), what };
}
