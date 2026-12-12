/**
 * A question at a real terminal, after work during which a person typed. The
 * test drives the CLI's own `confirm` through a pseudo terminal, which
 * Python's standard library opens on macOS and Linux alike.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const TSX = pathToFileURL(
  join(dirname(createRequire(import.meta.url).resolve("tsx/package.json")), "dist", "loader.mjs"),
).href;
const dir = mkdtempSync(join(tmpdir(), "cli-typed-ahead-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const COMMAND = `
import { createIo } from ${JSON.stringify(pathToFileURL(resolve(HERE, "../../src/io.ts")).href)};
const io = createIo({ json: false, cwd: "/" });
console.log("FIRST " + (await io.confirm("Start?", { yes: false })));
console.log("WORKING");
await new Promise((done) => setTimeout(done, 1000));
console.log("SECOND " + (await io.confirm("Delete?", { yes: false })));
process.exit(0);
`;

/** Answers "Start?", types "y" during the work, and answers "Delete?" with "n". */
const PERSON = `
import os, pty, select, sys, time
child, terminal = pty.fork()
if child == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
steps = [(b"Start?", b"y\\n", 0), (b"WORKING", b"y\\n", 0), (b"Delete?", b"n\\n", 1)]
heard, end = b"", time.time() + 60
while time.time() < end:
    if select.select([terminal], [], [], 0.1)[0]:
        try:
            text = os.read(terminal, 4096)
        except OSError:
            break
        if not text:
            break
        heard += text
    elif steps and steps[0][0] in heard:
        _, typed, wait = steps.pop(0)
        time.sleep(wait)
        try:
            os.write(terminal, typed)
        except OSError:
            break
sys.stdout.buffer.write(heard)
`;

it("counts no answer that a person typed before the question (CLI-041)", () => {
  const command = join(dir, "command.mts");
  writeFileSync(command, COMMAND);
  const run = spawnSync("python3", ["-c", PERSON, process.execPath, "--import", TSX, command], {
    encoding: "utf8",
    timeout: 90_000,
  });
  expect(run.stderr).toBe("");
  expect(run.stdout).toContain("FIRST true");
  expect(run.stdout).toContain("SECOND false");
});
