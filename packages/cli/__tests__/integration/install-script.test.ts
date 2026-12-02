/**
 * `scripts/install.sh` against this checkout as a file URL. A stand-in `node`
 * on PATH records the hand-off to `starkeep setup`, so the test checks the
 * clone, the second run's pull and the arguments without a full install.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const CHECKOUT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const SCRIPT = join(CHECKOUT, "scripts", "install.sh");
const scratch = mkdtempSync(join(tmpdir(), "cli-install-sh-"));
const fakeBin = join(scratch, "bin");
const handoff = join(scratch, "handoff.txt");

// install.sh clones a branch and pulls it on a second run. CI checks the
// checkout out at a detached HEAD, so the script clones from a copy whose
// HEAD is a branch.
const source = join(scratch, "source");
execFileSync("git", ["clone", "-q", CHECKOUT, source]);
execFileSync("git", ["-C", source, "checkout", "-q", "-B", "main"]);
// CI's checkout is shallow, so the copy gets a commit of its own: CLI-003's
// test resets its clone one commit back.
execFileSync("git", ["-C", source, "commit", "-q", "--allow-empty", "-m", "Upstream"], {
  env: {
    ...process.env,
    GIT_AUTHOR_NAME: "T",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "T",
    GIT_COMMITTER_EMAIL: "t@example.com",
  },
});

/** Commit in `repo`, as the upstream gaining work, or with `all`, everything in it. */
function commitTo(repo: string, message: string, all = false): void {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "T",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "T",
    GIT_COMMITTER_EMAIL: "t@example.com",
  };
  if (all) execFileSync("git", ["-C", repo, "add", "-A"], { env });
  execFileSync("git", ["-C", repo, "commit", "-q", "--allow-empty", "-m", message], { env });
}

mkdirSync(fakeBin);
writeFileSync(join(fakeBin, "node"), `#!/bin/sh\nprintf '%s\\n' "$PWD" "$@" > "${handoff}"\n`);
chmodSync(join(fakeBin, "node"), 0o755);

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function install(...args: string[]) {
  return installWithPath(`${fakeBin}:${process.env.PATH}`, ...args);
}

function installWithPath(path: string, ...args: string[]) {
  return installWithEnv({ PATH: path }, ...args);
}

function installWithEnv(env: NodeJS.ProcessEnv, ...args: string[]) {
  return spawnSync("/bin/sh", [SCRIPT, "--repo", pathToFileURL(source).href, ...args], {
    env: { ...process.env, HOME: scratch, ...env },
    encoding: "utf8",
    timeout: 120_000,
    // Its own session, so the CLI cannot open the terminal this suite runs in
    // through /dev/tty and wait there for an answer.
    detached: true,
  });
}

describe("install.sh", () => {
  const dir = join(scratch, "platform");

  it("clones the checkout and hands every other argument to setup", () => {
    const run = install("--dir", dir, "--local", "--yes", "it's quoted");
    expect(run.status, run.stderr).toBe(0);
    expect(readFileSync(join(dir, "package.json"), "utf8")).toContain("@starkeep/data-protocol");
    const [cwd, ...args] = readFileSync(handoff, "utf8").trim().split("\n");
    expect(resolve(cwd!)).toBe(resolve(dir));
    expect(args).toEqual(["scripts/starkeep.mjs", "setup", "--local", "--yes", "it's quoted"]);
  });

  it("pulls on a second run instead of cloning again", () => {
    const run = install("--dir", dir);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("Updating the Starkeep checkout");
    expect(
      execFileSync("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"], {
        encoding: "utf8",
      }).trim(),
    ).toBe("true");
  });

  it("tells setup nothing changed when the pull brings no commits (CLI-036)", () => {
    const run = install("--dir", dir);
    expect(run.status, run.stderr).toBe(0);
    const [, ...args] = readFileSync(handoff, "utf8").trim().split("\n");
    expect(args).toEqual(["scripts/starkeep.mjs", "setup"]);
  });

  it("tells setup to restart the services when the pull brings new commits (CLI-002)", () => {
    commitTo(source, "Newer");
    const run = install("--dir", dir, "--yes");
    expect(run.status, run.stderr).toBe(0);
    const [, ...args] = readFileSync(handoff, "utf8").trim().split("\n");
    expect(args).toEqual(["scripts/starkeep.mjs", "setup", "--yes", "--after-platform-pull"]);
  });

  it("updates a checkout cloned by hand that --dir names (CLI-035)", () => {
    const byHand = join(scratch, "src", "starkeep-core");
    execFileSync("git", ["clone", "-q", pathToFileURL(source).href, byHand]);
    commitTo(source, "Newest");
    const run = install("--dir", byHand);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain(`Updating the Starkeep checkout in ${byHand}…`);
    expect(
      execFileSync("git", ["-C", byHand, "log", "-1", "--format=%s"], { encoding: "utf8" }).trim(),
    ).toBe("Newest");
    const [cwd, ...args] = readFileSync(handoff, "utf8").trim().split("\n");
    expect(resolve(cwd!)).toBe(resolve(byHand));
    expect(args).toEqual(["scripts/starkeep.mjs", "setup", "--after-platform-pull"]);
  });

  it("refuses a git repository that is not a Starkeep checkout, and leaves it alone (CLI-038)", () => {
    const other = join(scratch, "src", "other");
    mkdirSync(other, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main", other]);
    writeFileSync(join(other, "keep.txt"), "mine");
    commitTo(other, "Theirs", true);
    const before = execFileSync("git", ["-C", other, "rev-parse", "HEAD"], { encoding: "utf8" });
    rmSync(handoff, { force: true });
    const run = install("--dir", other);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      `${other} is a git repository but not a Starkeep checkout. Pick a Starkeep checkout or an empty folder with --dir.`,
    );
    expect(run.stdout).not.toContain("Updating the Starkeep checkout");
    expect(execFileSync("git", ["-C", other, "rev-parse", "HEAD"], { encoding: "utf8" })).toBe(
      before,
    );
    expect(readFileSync(join(other, "keep.txt"), "utf8")).toBe("mine");
    expect(existsSync(handoff)).toBe(false);
  });

  it("leaves the restart pending when setup stops after the pull brought new commits (CLI-039)", () => {
    // A node that fails stands in for setup stopping, or for the wrapper's
    // pnpm install failing: both happen after the script hands off.
    const failingBin = join(scratch, "failing-bin");
    mkdirSync(failingBin, { recursive: true });
    writeFileSync(join(failingBin, "node"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(failingBin, "node"), 0o755);
    const stopped = (env: NodeJS.ProcessEnv) =>
      installWithEnv({ ...env, PATH: `${failingBin}:${process.env.PATH}` }, "--dir", dir);

    // By default the marker lands in ~/.starkeep, as setup reads it.
    const home = join(scratch, ".starkeep", "platform-restart-pending");
    rmSync(home, { force: true });
    commitTo(source, "Pending by default");
    expect(stopped({ STARKEEP_DIR: undefined }).status).toBe(1);
    expect(existsSync(home)).toBe(true);

    const custom = join(scratch, "custom-dir");
    commitTo(source, "Pending in STARKEEP_DIR");
    expect(stopped({ STARKEEP_DIR: custom }).status).toBe(1);
    expect(existsSync(join(custom, "platform-restart-pending"))).toBe(true);

    // The next run brings no commits, and the marker is still there for setup.
    const run = installWithEnv(
      { STARKEEP_DIR: custom, PATH: `${fakeBin}:${process.env.PATH}` },
      "--dir",
      dir,
    );
    expect(run.status, run.stderr).toBe(0);
    expect(existsSync(join(custom, "platform-restart-pending"))).toBe(true);
  });

  it("marks no restart when the pull brings no commits (CLI-036)", () => {
    const custom = join(scratch, "quiet-dir");
    const run = installWithEnv(
      { STARKEEP_DIR: custom, PATH: `${fakeBin}:${process.env.PATH}` },
      "--dir",
      dir,
    );
    expect(run.status, run.stderr).toBe(0);
    expect(existsSync(join(custom, "platform-restart-pending"))).toBe(false);
  });

  it("refuses a pull that local work blocks, and keeps the work (CLI-003)", () => {
    const git = (...a: string[]) =>
      execFileSync("git", ["-C", dir, ...a], {
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "T",
          GIT_AUTHOR_EMAIL: "t@example.com",
          GIT_COMMITTER_NAME: "T",
          GIT_COMMITTER_EMAIL: "t@example.com",
        },
      }).trim();
    // A local commit on an older base: the branch and its upstream diverge.
    git("reset", "-q", "--hard", "HEAD~1");
    writeFileSync(join(dir, "mine.txt"), "mine\n");
    git("add", "mine.txt");
    git("commit", "-q", "-m", "mine");
    const mine = git("rev-parse", "HEAD");
    const run = install("--dir", dir);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      `Could not update ${dir} with git pull --ff-only. Commit or stash your changes there, then run this again.`,
    );
    expect(git("rev-parse", "HEAD")).toBe(mine);
  });

  it("names the missing tool and clones nothing (CLI-005)", () => {
    const noGit = join(scratch, "no-git");
    const run = installWithPath(fakeBin, "--dir", noGit);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      "Starkeep needs git. Install it (on macOS: xcode-select --install), then run this again.",
    );
    const gitOnly = join(scratch, "git-only");
    mkdirSync(gitOnly);
    const gitPath = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    symlinkSync(gitPath, join(gitOnly, "git"));
    const noNode = installWithPath(gitOnly, "--dir", noGit);
    expect(noNode.status).toBe(1);
    expect(noNode.stderr).toContain(
      "Starkeep needs Node 24 or later. Install it (for example with nvm: nvm install 24), then run this again.",
    );
    expect(existsSync(noGit)).toBe(false);
  });

  it("refuses a folder that holds something other than a checkout", () => {
    const other = join(scratch, "other");
    mkdirSync(other);
    writeFileSync(join(other, "keep.txt"), "mine");
    const run = install("--dir", other);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("is not a Starkeep checkout");
    expect(readFileSync(join(other, "keep.txt"), "utf8")).toBe("mine");
  });
});
