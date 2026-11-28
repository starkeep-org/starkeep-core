/**
 * The install line, end to end: `scripts/install.sh` with a real `starkeep
 * setup`, a real `pnpm install` and the real data server and Drive. The
 * integration test (`packages/cli/__tests__/integration/install-script.test.ts`)
 * stands in for setup. This spec checks what the local operator sees after
 * each run instead.
 *
 * Each run clones from a copy of this checkout whose `main` branch gains
 * commits as the test goes, as starkeep-core's upstream would. The spec runs
 * its own Starkeep instance, with its own home directory, data directory and
 * ports, so it never touches the shared tier-2 stack or `~/.starkeep`.
 *
 * `https://starkeep.app/install.sh` redirects to this script on `main`.
 * starkeep-website's `scripts/check-install-redirect.sh` checks the redirect.
 */

import { expect, test } from "@playwright/test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getFreePort } from "@starkeep/testkit";

test.describe.configure({ mode: "serial" });

const CHECKOUT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = join(CHECKOUT, "scripts", "install.sh");

let scratch: string;
let source: string;
let env: NodeJS.ProcessEnv;
/** The checkouts this spec set up, whose services afterAll stops. */
const checkouts: string[] = [];

const GIT_ENV = {
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

function git(repo: string, ...args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...GIT_ENV },
  }).trim();
}

/** The upstream gains a commit. */
function publish(message: string): string {
  git(source, "commit", "-q", "--allow-empty", "-m", message);
  return git(source, "rev-parse", "HEAD");
}

/** Run the install line, as `curl … | sh -s -- <args>` would. */
function installLine(...args: string[]) {
  const run = spawnSync(
    "/bin/sh",
    [SCRIPT, "--repo", pathToFileURL(source).href, ...args, "--yes"],
    { env, encoding: "utf8", timeout: 900_000, stdio: ["ignore", "pipe", "pipe"] },
  );
  return { code: run.status, out: run.stdout, err: run.stderr };
}

/** Run a checkout's own `starkeep` command. */
function starkeep(checkout: string, ...args: string[]) {
  const run = spawnSync(process.execPath, [join(checkout, "scripts", "starkeep.mjs"), ...args], {
    cwd: scratch,
    env,
    encoding: "utf8",
    timeout: 900_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { code: run.status, out: run.stdout, err: run.stderr };
}

/** The process listening on a port, and the command it runs. */
function server(port: string): { pid: string; command: string } | null {
  const pid = spawnSync("lsof", ["-t", `-iTCP:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" })
    .stdout.trim()
    .split("\n")[0];
  if (!pid) return null;
  const command = spawnSync("ps", ["-o", "command=", "-p", pid], { encoding: "utf8" }).stdout;
  const cwd = spawnSync("lsof", ["-a", "-p", pid, "-d", "cwd", "-Fn"], { encoding: "utf8" })
    .stdout.split("\n")
    .find((l) => l.startsWith("n"))
    ?.slice(1);
  return { pid, command: `${command.trim()} ${cwd ?? ""}` };
}

/** The data server and Drive, each answering on its port. */
async function servicesAnswer(): Promise<void> {
  for (const port of [env.STARKEEP_PORT!, env.STARKEEP_DRIVE_PORT!]) {
    const res = await fetch(`http://127.0.0.1:${port}/`, { headers: { connection: "close" } });
    expect(res.status, `port ${port}`).toBeLessThan(500);
  }
}

test.beforeAll(async () => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "e2e-install-line-")));
  // CI checks the checkout out at a detached HEAD, so the script clones from a
  // copy whose HEAD is a branch.
  source = join(scratch, "source");
  execFileSync("git", ["clone", "-q", CHECKOUT, source]);
  git(source, "checkout", "-q", "-B", "main");
  const base = await getFreePort();
  env = {
    ...process.env,
    HOME: scratch,
    STARKEEP_DIR: join(scratch, "dot-starkeep"),
    STARKEEP_PORT: String(base),
    STARKEEP_DRIVE_PORT: String(await getFreePort()),
    STARKEEP_ADMIN_PORT: String(await getFreePort()),
    // The link check reads PATH, so the link's folder is on it.
    PATH: `${join(scratch, ".local", "bin")}:${process.env.PATH}`,
  };
  for (const name of ["STARKEEP_LOCAL_DATA_SERVER_URL", "STARKEEP_DRIVE_URL", "INIT_CWD"]) {
    delete env[name];
  }
});

test.afterAll(() => {
  for (const checkout of checkouts) starkeep(checkout, "stop");
  rmSync(scratch, { recursive: true, force: true });
});

test("installs Starkeep on a computer with one line (CLI-001)", async () => {
  test.setTimeout(900_000);
  const dir = join(scratch, ".starkeep", "platform");
  checkouts.push(dir);
  const run = installLine();
  expect(run.code, run.err).toBe(0);
  expect(run.out).toContain(`Cloning Starkeep into ${dir}…`);
  expect(run.out).toContain("Starkeep runs on this computer.");
  expect(run.out).toMatch(/starkeep admin +opens admin-web at http:\/\/localhost:\d+/);
  await servicesAnswer();
});

test("keeps the running services when the line runs again with no new commits (CLI-036)", async () => {
  test.setTimeout(900_000);
  const before = [server(env.STARKEEP_PORT!), server(env.STARKEEP_DRIVE_PORT!)];
  const run = installLine();
  expect(run.code, run.err).toBe(0);
  expect(run.out).toMatch(/data-server was already running on http:\/\/localhost:\d+\./);
  expect(run.out).toMatch(/drive was already running on http:\/\/localhost:\d+\./);
  expect([server(env.STARKEEP_PORT!), server(env.STARKEEP_DRIVE_PORT!)]).toEqual(before);
});

test("updates the checkout and restarts the services on the new code (CLI-002)", async () => {
  test.setTimeout(900_000);
  const dir = join(scratch, ".starkeep", "platform");
  const before = [server(env.STARKEEP_PORT!)?.pid, server(env.STARKEEP_DRIVE_PORT!)?.pid];
  const newest = publish("Upstream gains a commit");
  const run = installLine();
  expect(run.code, run.err).toBe(0);
  expect(run.out).toContain(`Updating the Starkeep checkout in ${dir}…`);
  expect(git(dir, "rev-parse", "HEAD")).toBe(newest);
  const stopping = run.out.indexOf("Stopping data-server…");
  expect(stopping).toBeGreaterThanOrEqual(0);
  expect(run.out.slice(stopping)).toMatch(/Started data-server on http:\/\/localhost:\d+\./);
  expect(run.out.slice(stopping)).toMatch(/Started drive on http:\/\/localhost:\d+\./);
  expect(run.out).toContain("Starkeep runs on this computer.");
  await servicesAnswer();
  const after = [server(env.STARKEEP_PORT!)?.pid, server(env.STARKEEP_DRIVE_PORT!)?.pid];
  expect(after[0]).toBeDefined();
  expect(after[1]).toBeDefined();
  expect(after[0]).not.toBe(before[0]);
  expect(after[1]).not.toBe(before[1]);
});

test("updates a checkout cloned by hand that --dir names (CLI-035)", async () => {
  test.setTimeout(900_000);
  starkeep(join(scratch, ".starkeep", "platform"), "stop");
  const byHand = join(scratch, "src", "starkeep-core");
  checkouts.push(byHand);
  execFileSync("git", ["clone", "-q", pathToFileURL(source).href, byHand]);
  const setup = starkeep(byHand, "setup", "--yes", "--no-link");
  expect(setup.code, setup.err).toBe(0);
  const older = server(env.STARKEEP_PORT!);
  expect(older?.command).toContain(byHand);

  const newest = publish("Upstream gains another commit");
  const run = installLine("--dir", byHand);
  expect(run.code, run.err).toBe(0);
  expect(run.out).toContain(`Updating the Starkeep checkout in ${byHand}…`);
  expect(git(byHand, "rev-parse", "HEAD")).toBe(newest);
  expect(run.out).toContain("Starkeep runs on this computer.");
  await servicesAnswer();
  const dataServer = server(env.STARKEEP_PORT!);
  const drive = server(env.STARKEEP_DRIVE_PORT!);
  expect(dataServer?.pid).not.toBe(older?.pid);
  expect(dataServer?.command).toContain(byHand);
  expect(drive?.command).toContain(byHand);
  expect(run.out).toContain(
    `Linked ~/.local/bin/starkeep → ${join(byHand, "scripts", "starkeep.mjs")}.`,
  );
  expect(readlinkSync(join(scratch, ".local", "bin", "starkeep"))).toBe(
    join(byHand, "scripts", "starkeep.mjs"),
  );
});
