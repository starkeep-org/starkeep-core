/**
 * The `folder` commands against a stand-in data server, for the answers a real
 * one gives only after minutes, or only with a cloud.
 */
import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "cli-folders-"));
process.env.STARKEEP_DIR = dir;

interface Folder {
  id: string;
  directoryPath: string;
  state: string;
  totalFiles: number;
  syncedFiles: number;
  error?: string;
  possiblyLost: string[];
  excluded: string[];
  evicted: string[];
}

const folder = (extra: Partial<Folder> = {}): Folder => ({
  id: "w1",
  directoryPath: join(dir, "Photos"),
  state: "watching",
  totalFiles: 4,
  syncedFiles: 4,
  possiblyLost: [],
  excluded: [],
  evicted: [],
  ...extra,
});

/** The folders the stand-in lists. */
let folders: Folder[] = [];
/** Whether the stand-in answers an add, or goes on adding files. */
let answersAdd = true;
const added: unknown[] = [];
let server: Server;
let address = "";
let main: typeof import("../src/main").main;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString("utf8")));
    req.on("end", () => {
      if (req.method === "POST") {
        added.push(JSON.parse(body));
        if (!answersAdd) return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(req.method === "POST" ? { watch: folders[0] } : { watches: folders }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  address = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  ({ main } = await import("../src/main"));
});

beforeEach(() => {
  process.env.STARKEEP_LOCAL_DATA_SERVER_URL = address;
  folders = [];
  answersAdd = true;
  added.length = 0;
});

afterEach(() => {
  delete process.env.STARKEEP_FOLDER_ADD_WAIT_MS;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

async function run(...argv: string[]) {
  let out = "";
  let err = "";
  const code = await main(argv, {
    cwd: dir,
    interactive: false,
    stdout: (t) => (out += t),
    stderr: (t) => (err += t),
  });
  return { code, out, err };
}

describe("folder add", () => {
  it("returns while the data server still adds a large folder (LDS-136)", async () => {
    process.env.STARKEEP_FOLDER_ADD_WAIT_MS = "200";
    answersAdd = false;
    folders = [folder({ state: "scanning", syncedFiles: 1 })];
    const r = await run("folder", "add", "Photos");
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain(
      `Starkeep is still adding the files in ${join(dir, "Photos")}. \`starkeep folder list\` shows the progress.`,
    );
    expect(added).toEqual([{ directoryPath: join(dir, "Photos") }]);
  });

  it("fails when the data server took a folder it then could not read", async () => {
    process.env.STARKEEP_FOLDER_ADD_WAIT_MS = "200";
    answersAdd = false;
    folders = [folder({ state: "error", error: "EACCES: permission denied" })];
    const r = await run("folder", "add", "Photos");
    expect(r.code).toBe(1);
    expect(r.err).toContain(`Could not add ${join(dir, "Photos")}: EACCES: permission denied`);
  });

  it("fails when the data server neither answers nor lists the folder", async () => {
    process.env.STARKEEP_FOLDER_ADD_WAIT_MS = "200";
    answersAdd = false;
    const r = await run("folder", "add", "Photos");
    expect(r.code).toBe(1);
    expect(r.err).toContain(
      `Could not add ${join(dir, "Photos")}: the data server did not answer.`,
    );
  });
});

describe("folder list", () => {
  it("names the files a folder does not hold as it promises (LDS-138)", async () => {
    folders = [
      folder({
        syncedFiles: 0,
        possiblyLost: ["/p/a.jpg", "/p/b.jpg"],
        excluded: ["/p/c.jpg"],
        evicted: ["/p/d.jpg"],
      }),
    ];
    const r = await run("folder", "list");
    expect(r.code, r.err).toBe(0);
    const text = r.out.replace(/\s+/g, " ");
    expect(text).toContain(
      "2 files may be lost. These left the folder before the cloud was confirmed to hold them, so Starkeep may have no copy. " +
        "Put the file back, or delete the item from Drive's Trash. /p/a.jpg /p/b.jpg",
    );
    expect(text).toContain(
      "1 file left out on purpose. These are in the folder and you deleted them from the library, so Starkeep leaves them alone. " +
        "Admin's Local folders dialog can add one back. /p/c.jpg",
    );
    expect(text).toContain("1 file left the folder and is kept in the cloud.");
    expect(text).not.toContain("/p/d.jpg");
  });

  it("says why a folder is in the error state", async () => {
    folders = [folder({ state: "error", error: "ENOENT: no such file or directory" })];
    const r = await run("folder", "list");
    expect(r.out).toMatch(/Photos +error +4\/4\n +ENOENT: no such file or directory/);
  });

  it("prints the folders as one result under --json", async () => {
    folders = [folder()];
    const r = await run("folder", "list", "--json");
    expect(JSON.parse(r.out.trim())).toEqual({ type: "result", ok: true, data: { folders } });
  });
});

describe("bad usage and a stopped data server", () => {
  it("needs one folder to add or remove", async () => {
    for (const verb of ["add", "remove"]) {
      for (const argv of [[], ["a", "b"]]) {
        const r = await run("folder", verb, ...argv);
        expect(r.code).toBe(2);
        expect(r.err).toContain(`Name one folder: starkeep folder ${verb} <dir>`);
      }
    }
    expect((await run("folder")).code).toBe(2);
    expect((await run("folder", "list", "Photos")).code).toBe(2);
  });

  it("says how to start a data server that is stopped (LDS-141)", async () => {
    process.env.STARKEEP_LOCAL_DATA_SERVER_URL = "http://127.0.0.1:1";
    for (const argv of [["add", "Photos"], ["list"], ["remove", "Photos"]]) {
      const r = await run("folder", ...argv);
      expect(r.code).toBe(1);
      expect(r.err).toContain(
        "The local data server at http://127.0.0.1:1 is not answering. Run `starkeep start data-server`, then try again.",
      );
    }
  });
});
