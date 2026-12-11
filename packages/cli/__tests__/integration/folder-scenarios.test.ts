/**
 * The `folder` commands' scenarios against a real data server: add, list and
 * remove watched folders, and find their files in the library.
 *
 * Tests run in order and build on each other's state, as a person's session
 * would.
 */
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { dataDir, result, root, starkeep } from "./harness";

const photos = join(root, "photos");
const papers = join(root, "papers");
const large = join(root, "large");
const locked = join(root, "locked");

/** The file names in the library, as the data server's database holds them. */
function library(): string[] {
  const db = new DatabaseSync(join(dataDir, "data.db"), { readOnly: true });
  try {
    const rows = db
      .prepare("SELECT original_filename AS name FROM common_data_records WHERE deleted_at IS NULL")
      .all() as Array<{ name: string }>;
    return rows.map((r) => r.name).sort();
  } finally {
    db.close();
  }
}

/** The watch list, which admin-web's Local folders dialog shows. */
async function watches() {
  const res = await fetch(`http://127.0.0.1:${process.env.STARKEEP_PORT}/watches`);
  return (
    (await res.json()) as {
      watches: Array<{
        directoryPath: string;
        state: string;
        totalFiles: number;
        syncedFiles: number;
      }>;
    }
  ).watches;
}

beforeAll(() => {
  for (const d of [photos, papers, large, locked]) mkdirSync(d);
  mkdirSync(join(photos, "trip"));
  writeFileSync(join(photos, "a.jpg"), "bytes of a");
  writeFileSync(join(photos, "b.jpg"), "bytes of b");
  writeFileSync(join(photos, "trip", "c.jpg"), "bytes of c");
  writeFileSync(join(papers, "note.txt"), "a note");
  const started = starkeep(["start", "data-server"]);
  expect(started.code, started.err).toBe(0);
});

afterAll(() => {
  chmodSync(locked, 0o700);
  starkeep(["stop"]);
  rmSync(root, { recursive: true, force: true });
});

describe("watched folders from the terminal", () => {
  it("says no folder is watched (LDS-137)", () => {
    const run = starkeep(["folder", "list"]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain(
      "No folders are watched yet. Add one with `starkeep folder add <dir>`.",
    );
  });

  it("adds a folder, and its files join the library (LDS-134)", async () => {
    const run = starkeep(["folder", "add", photos]);
    expect(run.code, run.err).toBe(0);
    const adding = run.out.indexOf(`Adding ${photos}…`);
    expect(adding).toBeGreaterThanOrEqual(0);
    expect(run.out.indexOf(`Watching ${photos}: 3/3 files.`)).toBeGreaterThan(adding);
    expect(library()).toEqual(["a.jpg", "b.jpg", "c.jpg"]);
    expect(await watches()).toMatchObject([
      { directoryPath: photos, state: "watching", totalFiles: 3, syncedFiles: 3 },
    ]);
  });

  it("takes a relative path and a path in the home folder, and shows the full path", () => {
    const added = starkeep(["folder", "add", "papers"], { cwd: root });
    expect(added.code, added.err).toBe(0);
    expect(added.out).toContain(`Watching ${papers}: 1/1 files.`);
    const missing = `starkeep-no-such-folder-${process.pid}`;
    const home = starkeep(["folder", "add", `~/${missing}`]);
    expect(home.err).toContain(`Could not add ${join(homedir(), missing)}:`);
  });

  it("lists the folders with their state and counts (LDS-137)", () => {
    const run = starkeep(["folder", "list"]);
    expect(run.code, run.err).toBe(0);
    const lines = run.out.trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^FOLDER +STATE +FILES$/);
    expect(lines.slice(1).map((l) => l.split(/ {2,}/))).toEqual([
      [photos, "watching", "3/3"],
      [papers, "watching", "1/1"],
    ]);
  });

  it("refuses a path with no folder, a file, and a watched folder (LDS-135)", async () => {
    const before = await watches();
    const note = join(papers, "note.txt");
    for (const [path, reason] of [
      [join(root, "nothing"), "Directory does not exist"],
      [note, "Path is not a directory"],
      [photos, "A watch for this directory already exists."],
      [`${photos}/`, "A watch for this directory already exists."],
    ] as const) {
      const run = starkeep(["folder", "add", path]);
      expect(run.code, path).toBe(1);
      expect(run.err).toContain(`Could not add ${path.replace(/\/$/, "")}: ${reason}`);
    }
    expect(await watches()).toEqual(before);
  });

  it("refuses a folder it cannot read, and keeps the list as it was (LDS-135)", async () => {
    chmodSync(locked, 0o000);
    const run = starkeep(["folder", "add", locked]);
    expect(run.code).toBe(1);
    expect(run.err).toContain(
      `Could not add ${locked}: EACCES: permission denied, scandir '${locked}'`,
    );
    expect((await watches()).map((w) => w.directoryPath)).toEqual([photos, papers]);
    expect(starkeep(["folder", "list"]).out).not.toContain(locked);
  });

  it("refuses to remove a folder that is not watched, such as one inside a watched folder (LDS-140)", async () => {
    for (const path of [join(root, "nothing"), join(photos, "trip")]) {
      const run = starkeep(["folder", "remove", path]);
      expect(run.code).toBe(1);
      expect(run.err).toContain(`${path} is not a watched folder.`);
    }
    expect((await watches()).map((w) => w.directoryPath)).toEqual([photos, papers]);
  });

  it("removes a folder and keeps its files in the library (LDS-139)", async () => {
    const run = starkeep(["folder", "remove", relative(root, photos)], { cwd: root });
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain(
      `Stopped watching ${photos}. Its files stay in the library and on disk.`,
    );
    expect((await watches()).map((w) => w.directoryPath)).toEqual([papers]);
    expect(starkeep(["folder", "list"]).out).not.toContain(photos);
    // The watched folder next to it shows when the watcher has had its turn.
    writeFileSync(join(photos, "later.jpg"), "bytes of later");
    writeFileSync(join(papers, "later.txt"), "a later note");
    await vi.waitFor(() => expect(library()).toContain("later.txt"), { timeout: 30_000 });
    expect(library()).toEqual(["a.jpg", "b.jpg", "c.jpg", "later.txt", "note.txt"]);
  });

  it("removes a folder that no longer exists on disk (LDS-139)", async () => {
    rmSync(papers, { recursive: true });
    const run = starkeep(["folder", "remove", papers]);
    expect(run.code, run.err).toBe(0);
    expect(await watches()).toEqual([]);
  });

  it("keeps adding a folder's files after the command returns (LDS-136)", async () => {
    const count = 6_000;
    for (let i = 0; i < count; i++) writeFileSync(join(large, `${i}.txt`), `file ${i}`);
    process.env.STARKEEP_FOLDER_ADD_WAIT_MS = "1000";
    let run;
    try {
      run = starkeep(["folder", "add", large]);
    } finally {
      delete process.env.STARKEEP_FOLDER_ADD_WAIT_MS;
    }
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain(`Starkeep is still adding the files in ${large}.`);
    await vi.waitFor(
      async () =>
        expect(await watches()).toMatchObject([
          { state: "watching", totalFiles: count, syncedFiles: count },
        ]),
      { timeout: 120_000, interval: 500 },
    );
    expect(library()).toContain(`${count - 1}.txt`);
  });

  it("keeps the folders over a restart, and prints one result under --json", () => {
    expect(starkeep(["restart", "data-server"]).code).toBe(0);
    const run = starkeep(["folder", "list", "--json"]);
    const folders = result(run.out).data!.folders as Array<{ directoryPath: string }>;
    expect(folders.map((f) => f.directoryPath)).toEqual([large]);
  });
});
