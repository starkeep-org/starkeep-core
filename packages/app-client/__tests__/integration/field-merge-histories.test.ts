/**
 * Random histories of an app's rows on four devices and a cloud. Whatever the
 * order of writes, syncs, lost answers and updates, every node ends with the
 * same rows and the next round sends nothing. A failure names its seed.
 */
import { expect, it } from "vitest";
import { connect, createNode, FIELDS, time, type Node, type Row } from "./field-merge-nodes.js";

/** Odd seeds run new versions only, and even ones a mixture. */
const SEEDS = 200;
const STEPS = 40;
const IDS = ["t1", "t2"];

/** A small generator with a seed (mulberry32), so that a history can run again. */
function randomFrom(seed: number) {
  let state = seed;
  const next = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (n: number) => Math.floor(next() * n);
  return {
    below,
    chance: (p: number) => next() < p,
    pick: <T>(of: readonly T[]) => of[below(of.length)]!,
  };
}

/** The columns that one change time stands for: the app's fields and the deletion. */
const CONTENT = [...FIELDS, "deleted_at"] as const;
const contentOf = (row: Row) => Object.fromEntries(CONTENT.map((name) => [name, row[name]]));

/** The latest write of each field, by row. */
function createLatestWrites() {
  const latest = new Map<string, Record<string, { at: string; value: unknown }>>();
  return {
    record(id: string, row: Row, named: readonly string[]) {
      const at = String(row["updated_at"]);
      const fields = latest.get(id) ?? {};
      for (const name of named) {
        if (!fields[name] || fields[name].at < at) fields[name] = { at, value: row[name] };
      }
      latest.set(id, fields);
    },
    ids: () => [...latest.keys()].sort(),
    contentOf: (id: string) =>
      Object.fromEntries(CONTENT.map((name) => [name, latest.get(id)?.[name]?.value ?? null])),
  };
}

/** In a mixed history, nodes start on either version, update, and go back. */
type Versions = "all new" | "mixed";

async function runHistory(seed: number, versions: Versions): Promise<void> {
  const { below, chance, pick } = randomFrom(seed);
  const old = () => (versions === "mixed" && chance(0.3) ? "old" : "new");
  const cloud = createNode("cloud", { version: old() });
  const devices = ["a", "b", "c", "d"].map((name) =>
    createNode(name, { version: old(), skewMs: chance(0.3) ? below(200_000) - 100_000 : 0 }),
  );
  const links = devices.map((device) => connect(device, cloud, { maxItems: 1 + below(4) }));
  for (const { wire } of links) wire.loseAnswer = () => chance(0.15);
  const writes = createLatestWrites();
  const contents = new Map<string, Row>();

  /** One change time stands for one content, wherever it is stored. */
  const checkContents = (node: Node) => {
    for (const row of node.all()) {
      const name = `${String(row["id"])} at ${String(row["updated_at"])}`;
      const known = contents.get(name);
      if (known) expect(contentOf(row), `seed ${seed}: ${name} on ${node.nodeId}`).toEqual(known);
      else contents.set(name, contentOf(row));
    }
  };
  const values = (): Row => ({
    title: `title ${below(1_000)}`,
    due: chance(0.3) ? null : new Date(1_700_000_000_000 + below(1_000) * 86_400_000).toISOString(),
    done: chance(0.5),
    rank: below(1_000),
  });
  const someOf = (row: Row) => {
    const names = FIELDS.filter(() => chance(0.4));
    return Object.fromEntries((names.length > 0 ? names : [pick(FIELDS)]).map((n) => [n, row[n]]));
  };
  const write = async (node: Node, id: string) => {
    const before = node.stored(id);
    const kind = pick(["post", "post", "patch", "patch", "patch", "remove"] as const);
    const row = kind === "post" && chance(0.5) ? values() : someOf(values());
    if (kind === "post") await node.post({ id, ...row });
    else if (kind === "patch") await node.patch(id, row);
    else await node.remove(id);
    const after = node.stored(id);
    if (!after || after["updated_at"] === before?.["updated_at"]) return;
    const starts = !before || before["deleted_at"] !== null;
    const named = kind === "remove" ? [] : Object.keys(row);
    writes.record(id, after, kind === "remove" || starts ? [...named, "deleted_at"] : named);
  };

  for (let step = 0; step < STEPS; step += 1) {
    time.now += below(5_000);
    if (chance(0.55)) {
      const node = chance(0.1) ? cloud : pick(devices);
      await write(node, pick(IDS));
      checkContents(node);
    } else {
      const at = below(links.length);
      await links[at]!.sync().catch(() => {});
      checkContents(cloud);
      checkContents(devices[at]!);
    }
    if (versions === "mixed" && chance(0.05)) {
      const node = pick([cloud, ...devices]);
      if (chance(0.7)) node.update();
      else node.goBack();
    }
  }

  const round = async () => {
    for (const { wire } of links) wire.sent.length = wire.received.length = 0;
    for (const link of links) {
      link.wire.loseAnswer = () => false;
      await link.sync();
    }
  };
  for (let i = 0; i < 4; i += 1) await round();
  const rowsOf = (node: Node) =>
    node.all().map((row) => ({ ...contentOf(row), id: row["id"], updated_at: row["updated_at"] }));
  for (const device of devices) {
    expect(rowsOf(device), `seed ${seed}: ${device.nodeId}`).toEqual(rowsOf(cloud));
    checkContents(device);
  }
  await round();
  for (const { wire } of links) {
    expect([...wire.sent, ...wire.received], `seed ${seed}: one more round`).toEqual([]);
  }
  if (versions === "all new") {
    const expected = writes.ids().map((id) => ({ id, ...writes.contentOf(id) }));
    const held = cloud.all().map((row) => ({ id: row["id"], ...contentOf(row) }));
    expect(held, `seed ${seed}: the latest write of each field`).toEqual(expected);
  }
}

it("every node ends with the latest write of each field", async () => {
  for (let seed = 1; seed <= SEEDS; seed += 2) await runHistory(seed, "all new");
}, 60_000);

it("every node ends equal with older versions among them", async () => {
  for (let seed = 2; seed <= SEEDS; seed += 2) await runHistory(seed, "mixed");
}, 60_000);
