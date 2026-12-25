/**
 * Two versions of an app's row meet: each field keeps its latest change, and a
 * deletion holds against a change that had not heard of it.
 */
import { describe, expect, it } from "vitest";
import { connect, createNode, time, type Link, type Node, type Row } from "./field-merge-nodes.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAY = "2026-05-01T00:00:00.000Z";

const todo = (row: Row): Row => ({
  id: "t1",
  title: null,
  due: null,
  done: null,
  rank: null,
  ...row,
});
const WHOLE = { id: "t1", title: "Milk", due: null, done: false, rank: 1 };

/** A cloud and devices with these clock offsets, all in sync over `rows`. */
async function library(skews: Record<string, number>, rows: readonly Row[] = [WHOLE]) {
  const cloud = createNode("cloud");
  const devices = Object.entries(skews).map(([name, skewMs]) => createNode(name, { skewMs }));
  const links = devices.map((device) => connect(device, cloud));
  for (const row of rows) await devices[0]!.post(row);
  await settle(links);
  return { cloud, devices, links };
}

/** Two rounds of syncs of every device. */
async function settle(links: readonly Link[]): Promise<void> {
  for (let round = 0; round < 2; round += 1) for (const link of links) await link.sync();
}

const later = () => void (time.now += 60_000);

/** Expect every node to read `rows`, to store the same rows, and to send none in the next round. */
async function expectEverywhere(
  { cloud, devices, links }: { cloud: Node; devices: Node[]; links: Link[] },
  rows: readonly Row[],
): Promise<void> {
  for (const node of [cloud, ...devices]) {
    expect(await node.read(), node.nodeId).toEqual(rows);
    expect(node.all(), node.nodeId).toEqual(cloud.all());
  }
  for (const { wire } of links) wire.sent.length = wire.received.length = 0;
  await settle(links);
  for (const { wire } of links) expect([...wire.sent, ...wire.received]).toEqual([]);
}

describe("two versions of an app's row", () => {
  it("keeps edits of different fields on two computers (SYNC-020)", async () => {
    const lib = await library({ first: 0, second: 0 });
    const [first, second] = lib.devices as [Node, Node];
    await first.patch("t1", { title: "Oat milk" });
    later();
    await second.patch("t1", { done: true });
    await settle(lib.links);
    await expectEverywhere(lib, [todo({ title: "Oat milk", done: true, rank: 1 })]);
  });

  it("keeps edits of three fields on three devices (SYNC-570)", async () => {
    const lib = await library({ laptop: 0, desktop: 0, phone: 0 });
    const [laptop, desktop, phone] = lib.devices as [Node, Node, Node];
    await laptop.patch("t1", { title: "Oat milk" });
    later();
    await desktop.patch("t1", { due: MAY });
    later();
    await phone.patch("t1", { rank: 7 });
    await settle(lib.links);
    await expectEverywhere(lib, [todo({ title: "Oat milk", due: MAY, done: false, rank: 7 })]);
  });

  it("keeps two fields of a row that neither computer had seen (SYNC-571)", async () => {
    const lib = await library({ first: 0, second: 0 }, []);
    const [first, second] = lib.devices as [Node, Node];
    await first.post({ id: "t1", title: "Milk" });
    later();
    await second.post({ id: "t1", rank: 3 });
    await settle(lib.links);
    await expectEverywhere(lib, [todo({ title: "Milk", rank: 3 })]);
  });

  it("never mixes the fields of two writes that name the same ones (SYNC-572)", async () => {
    const lib = await library({ first: 0, second: 0 });
    const [first, second] = lib.devices as [Node, Node];
    await first.patch("t1", { title: "left", due: MAY, rank: 5 });
    later();
    await second.patch("t1", { title: "left", due: null, rank: 6 });
    await settle(lib.links);
    await expectEverywhere(lib, [todo({ title: "left", due: null, done: false, rank: 6 })]);
  });

  it("keeps an edit of another field when one clock runs a day ahead (SYNC-577)", async () => {
    const lib = await library({ first: DAY_MS, second: 0 });
    const [first, second] = lib.devices as [Node, Node];
    await first.patch("t1", { title: "Oat milk" });
    later();
    await second.patch("t1", { done: true });
    await settle(lib.links);
    await expectEverywhere(lib, [todo({ title: "Oat milk", done: true, rank: 1 })]);
  });

  it("settles on the later change of one field", async () => {
    const lib = await library({ first: 0, second: 0 });
    const [first, second] = lib.devices as [Node, Node];
    await first.patch("t1", { title: "Draft" });
    later();
    await second.patch("t1", { title: "Final" });
    await settle(lib.links);
    await expectEverywhere(lib, [{ ...WHOLE, title: "Final" }]);
  });
});

describe("a deletion of an app's row", () => {
  it("holds against a later edit that had not heard of it (SYNC-018)", async () => {
    for (const edit of [
      (node: Node) => node.patch("t1", { title: "Oat milk" }),
      (node: Node) => node.post({ ...WHOLE, title: "Oat milk" }),
    ]) {
      const lib = await library({ first: 0, second: 0 });
      const [first, second] = lib.devices as [Node, Node];
      await first.remove("t1");
      later();
      await edit(second);
      await settle(lib.links);
      await expectEverywhere(lib, []);
    }
  });

  it("holds against an earlier edit (SYNC-019)", async () => {
    const lib = await library({ first: 0, second: 0 });
    const [first, second] = lib.devices as [Node, Node];
    await first.patch("t1", { title: "Oat milk" });
    later();
    await second.remove("t1");
    await settle(lib.links);
    await expectEverywhere(lib, []);
  });

  it("ends when a device that has heard of it writes the row again (SYNC-573)", async () => {
    const lib = await library({ first: 0, second: 0 });
    const [first, second] = lib.devices as [Node, Node];
    await first.remove("t1");
    await settle(lib.links);
    later();
    await second.post({ ...WHOLE, title: "Milk again" });
    await settle(lib.links);
    await expectEverywhere(lib, [{ ...WHOLE, title: "Milk again" }]);
  });
});

describe("two nodes that merge the same two changes", () => {
  it("settle on one of the two results and send nothing more", async () => {
    const lib = await library({ first: 0, second: 0 });
    const [first, second] = lib.devices as [Node, Node];
    const [syncFirst, syncSecond] = lib.links as [Link, Link];
    await first.patch("t1", { title: "Oat milk" });
    await syncFirst.sync();
    later();
    await second.patch("t1", { done: true });
    // The cloud merges and its answer gets lost. The second computer then
    // changes the row again, so it merges what the cloud merged before.
    syncSecond.wire.loseAnswer = () => true;
    await syncSecond.sync().catch(() => {});
    syncSecond.wire.loseAnswer = () => false;
    await second.patch("t1", { rank: 2 });
    await settle(lib.links);
    await expectEverywhere(lib, [todo({ title: "Oat milk", done: true, rank: 2 })]);
  });

  it("sends a merged row on in one more round, also when the row's cloud copy is merged too", async () => {
    const lib = await library({ first: 0, second: 0 });
    const [first, second] = lib.devices as [Node, Node];
    await first.patch("t1", { title: "Oat milk" });
    await second.patch("t1", { done: true });
    const rounds: number[] = [];
    for (let round = 0; round < 6; round += 1) {
      for (const { wire } of lib.links) wire.sent.length = 0;
      for (const link of lib.links) await link.sync();
      rounds.push(lib.links.reduce((sum, { wire }) => sum + wire.sent.length, 0));
    }
    expect(rounds.slice(1)).toEqual([0, 0, 0, 0, 0]);
  });
});

describe("versions from before the merge", () => {
  it("lets the later whole row win on every device while the cloud is one of them", async () => {
    const cloud = createNode("cloud", { version: "old" });
    const devices = [createNode("first"), createNode("second")];
    const links = devices.map((device) => connect(device, cloud));
    const [first, second] = devices as [Node, Node];
    await first.post(WHOLE);
    await settle(links);
    await first.patch("t1", { title: "Oat milk" });
    later();
    await second.patch("t1", { done: true });
    await settle(links);
    for (const node of [cloud, ...devices]) {
      expect(await node.read(), node.nodeId).toEqual([{ ...WHOLE, done: true }]);
    }
    for (const { wire } of links) wire.sent.length = wire.received.length = 0;
    await settle(links);
    for (const { wire } of links) expect([...wire.sent, ...wire.received]).toEqual([]);
  });

  it("keeps both changes when the cloud updates while they wait on the devices", async () => {
    const cloud = createNode("cloud", { version: "old" });
    const devices = [createNode("first"), createNode("second")];
    const lib = { cloud, devices, links: devices.map((device) => connect(device, cloud)) };
    const [first, second] = devices as [Node, Node];
    const rows = ["t1", "t2", "t3"].map((id) => ({ ...WHOLE, id }));
    for (const row of rows) await first.post(row);
    await settle(lib.links);
    for (const { id } of rows) {
      await first.patch(id, { title: "Oat milk" });
      later();
      await second.patch(id, { done: true });
    }
    // One of the first device's rows reaches the cloud before the update.
    const oneRow = connect(first, cloud, { maxItems: 1 });
    oneRow.wire.loseAnswer = () => oneRow.wire.sent.length > 0;
    await oneRow.sync().catch(() => {});
    cloud.update();
    await settle(lib.links);
    await expectEverywhere(
      lib,
      rows.map((row) => ({ ...row, title: "Oat milk", done: true })),
    );
  });

  it("keeps an edit beside an earlier one that an older device sent first", async () => {
    const cloud = createNode("cloud");
    const [updated, older] = [createNode("updated"), createNode("older", { version: "old" })];
    const links = [older, updated].map((device) => connect(device, cloud));
    await updated.post(WHOLE);
    await settle(links);
    await older.patch("t1", { done: true });
    later();
    await updated.patch("t1", { title: "Oat milk" });
    await settle(links);
    for (const node of [cloud, updated, older]) {
      expect(await node.read(), node.nodeId).toEqual([{ ...WHOLE, title: "Oat milk", done: true }]);
    }
  });
});
