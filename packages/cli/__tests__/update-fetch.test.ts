/**
 * The fetch step of `starkeep update` against real git repositories: an
 * upstream, a clone that tracks it, and the refusals that keep a person's own
 * work safe, and the `--to` move.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const scratch = mkdtempSync(join(tmpdir(), "cli-update-"));
process.env.STARKEEP_DIR = join(scratch, "dot-starkeep");

type Target = import("../src/commands/update").Target;
let fetchAll: typeof import("../src/commands/update").fetchAll;
let planMove: typeof import("../src/commands/update").planMove;
let moveRepo: typeof import("../src/commands/update").moveRepo;
let createIo: typeof import("../src/io").createIo;
let UPDATE_SCHEME_PATH: string;
beforeAll(async () => {
  ({ fetchAll, planMove, moveRepo } = await import("../src/commands/update"));
  ({ createIo } = await import("../src/io"));
  ({ UPDATE_SCHEME_PATH } = await import("../src/update-scheme"));
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
}

let n = 0;
/** An upstream with one commit, and a clone of it that tracks `main`. */
function repoPair(): { upstream: string; clone: string; work: string } {
  const id = ++n;
  const work = join(scratch, `work-${id}`);
  const upstream = join(scratch, `upstream-${id}.git`);
  const clone = join(scratch, `clone-${id}`);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  writeFileSync(join(work, "app.txt"), "one\n");
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", "one");
  execFileSync("git", ["clone", "-q", "--bare", work, upstream]);
  git(work, "remote", "add", "origin", upstream);
  git(work, "fetch", "-q", "origin");
  git(work, "branch", "-q", "--set-upstream-to=origin/main", "main");
  execFileSync("git", ["clone", "-q", upstream, clone]);
  return { upstream, clone, work };
}

/** A new commit on the upstream, pushed from the work tree. */
function pushUpstream(work: string, text: string): void {
  writeFileSync(join(work, "app.txt"), text);
  git(work, "commit", "-q", "-am", text.trim());
  git(work, "push", "-q", "origin", "main");
}

function target(dir: string): Target {
  return {
    appId: "notes",
    dir,
    local: { appId: "notes", status: "active", manifest: {}, sourceDir: dir } as Target["local"],
    cloud: null,
    repo: dir,
  };
}

function quietIo() {
  const lines: string[] = [];
  return {
    io: createIo({ json: false, cwd: scratch, stdout: (t) => lines.push(t), stderr: () => {} }),
    lines,
  };
}

describe("fetchAll", () => {
  it("fast-forwards a clean clone and records the commits before and after", () => {
    const { clone, work } = repoPair();
    const before = git(clone, "rev-parse", "HEAD");
    pushUpstream(work, "two\n");
    const moved = fetchAll(quietIo().io, [target(clone)]);
    expect(moved).toHaveLength(1);
    expect(moved[0]!.before).toBe(before);
    expect(moved[0]!.after).toBe(git(clone, "rev-parse", "HEAD"));
    expect(readFileSync(join(clone, "app.txt"), "utf8")).toBe("two\n");
  });

  it("refuses a repository with uncommitted changes to tracked files, and pulls nothing", () => {
    const { clone, work } = repoPair();
    const before = git(clone, "rev-parse", "HEAD");
    pushUpstream(work, "two\n");
    writeFileSync(join(clone, "app.txt"), "my edit\n");
    expect(() => fetchAll(quietIo().io, [target(clone)])).toThrow(/uncommitted changes/);
    expect(git(clone, "rev-parse", "HEAD")).toBe(before);
    expect(readFileSync(join(clone, "app.txt"), "utf8")).toBe("my edit\n");
  });

  it("leaves untracked files alone and still pulls", () => {
    const { clone, work } = repoPair();
    pushUpstream(work, "two\n");
    writeFileSync(join(clone, "notes.local"), "mine\n");
    expect(fetchAll(quietIo().io, [target(clone)])).toHaveLength(1);
    expect(readFileSync(join(clone, "notes.local"), "utf8")).toBe("mine\n");
  });

  it("refuses a branch that has diverged from its upstream", () => {
    const { clone, work } = repoPair();
    pushUpstream(work, "two\n");
    writeFileSync(join(clone, "local.txt"), "local\n");
    git(clone, "add", "local.txt");
    git(clone, "commit", "-q", "-m", "local");
    const before = git(clone, "rev-parse", "HEAD");
    expect(() => fetchAll(quietIo().io, [target(clone)])).toThrow(/diverged/);
    expect(git(clone, "rev-parse", "HEAD")).toBe(before);
  });

  it("skips a folder outside git and says so", () => {
    const plain = mkdtempSync(join(scratch, "plain-"));
    const { io, lines } = quietIo();
    expect(fetchAll(io, [{ ...target(plain), repo: null }])).toEqual([]);
    expect(lines.join("")).toContain("not in a git repository");
  });

  it("checks every repository before it pulls any", () => {
    const a = repoPair();
    const b = repoPair();
    pushUpstream(a.work, "two\n");
    const aBefore = git(a.clone, "rev-parse", "HEAD");
    writeFileSync(join(b.clone, "app.txt"), "dirty\n");
    expect(() => fetchAll(quietIo().io, [target(a.clone), target(b.clone)])).toThrow(/uncommitted/);
    expect(git(a.clone, "rev-parse", "HEAD")).toBe(aBefore);
  });

  it("names the return for a pull that went through when a later pull fails", () => {
    const a = repoPair();
    const b = repoPair();
    pushUpstream(a.work, "two\n");
    // The upstream adds a file the clone holds untracked, so git refuses the pull.
    writeFileSync(join(b.work, "new.txt"), "upstream\n");
    git(b.work, "add", "new.txt");
    git(b.work, "commit", "-q", "-m", "add new.txt");
    git(b.work, "push", "-q", "origin", "main");
    writeFileSync(join(b.clone, "new.txt"), "mine\n");
    const aBefore = git(a.clone, "rev-parse", "HEAD");

    expect(() =>
      fetchAll(quietIo().io, [target(a.clone), { ...target(b.clone), appId: "dice" }]),
    ).toThrow(
      `To return the repositories pulled before it, run:\n  starkeep update notes --to ${aBefore.slice(0, 8)}\nOr fix the error and run the update again.`,
    );
    expect(git(a.clone, "rev-parse", "HEAD")).not.toBe(aBefore);
    expect(readFileSync(join(b.clone, "new.txt"), "utf8")).toBe("mine\n");
  });
});

describe("--to", () => {
  /** A clone two commits behind its upstream, with one commit before that. */
  function behindByTwo() {
    const pair = repoPair();
    const first = git(pair.clone, "rev-parse", "HEAD");
    pushUpstream(pair.work, "two\n");
    git(pair.clone, "pull", "-q", "--ff-only");
    const second = git(pair.clone, "rev-parse", "HEAD");
    pushUpstream(pair.work, "three\n");
    pushUpstream(pair.work, "four\n");
    return { ...pair, first, second };
  }

  it("moves back to an older commit, and the branch keeps its upstream (APP-LIFE-242)", () => {
    const { clone, first, second } = behindByTwo();
    const { io, lines } = quietIo();
    const moved = moveRepo(
      io,
      planMove(io, clone, first.slice(0, 8), { platform: false, dropUnpushed: false }),
    );
    expect(moved).toEqual({ root: clone, before: second, after: first });
    expect(lines.join("")).toContain(
      `Moved ${clone}: ${second.slice(0, 8)} → ${first.slice(0, 8)}.`,
    );
    expect(git(clone, "rev-parse", "HEAD")).toBe(first);
    expect(git(clone, "rev-parse", "--abbrev-ref", "@{u}")).toBe("origin/main");
    expect(readFileSync(join(clone, "app.txt"), "utf8")).toBe("one\n");
  });

  it("moves forward part of the way, to a commit between the branch and its upstream", () => {
    const { clone } = behindByTwo();
    git(clone, "fetch", "-q");
    const between = git(clone, "rev-parse", "origin/main~1");
    const { io } = quietIo();
    moveRepo(io, planMove(io, clone, between, { platform: false, dropUnpushed: false }));
    expect(git(clone, "rev-parse", "HEAD")).toBe(between);
    expect(readFileSync(join(clone, "app.txt"), "utf8")).toBe("three\n");
  });

  it("refuses a commit on neither the branch nor its upstream, and moves nothing (APP-LIFE-243)", () => {
    const { clone } = behindByTwo();
    git(clone, "checkout", "-q", "-b", "side");
    writeFileSync(join(clone, "side.txt"), "side\n");
    git(clone, "add", "side.txt");
    git(clone, "commit", "-q", "-m", "side");
    const side = git(clone, "rev-parse", "HEAD");
    git(clone, "checkout", "-q", "main");
    const head = git(clone, "rev-parse", "HEAD");
    expect(() =>
      planMove(quietIo().io, clone, side, { platform: false, dropUnpushed: false }),
    ).toThrow(
      `${side} is not on main or its upstream. Check out the branch that holds it, then run the update again.`,
    );
    expect(() =>
      planMove(quietIo().io, clone, "no-such-commit", { platform: false, dropUnpushed: false }),
    ).toThrow("no-such-commit is not on main or its upstream.");
    expect(git(clone, "rev-parse", "HEAD")).toBe(head);
  });

  it("refuses a repository with uncommitted changes, as a pull does (APP-LIFE-237)", () => {
    const { clone, first } = behindByTwo();
    writeFileSync(join(clone, "app.txt"), "my edit\n");
    expect(() =>
      planMove(quietIo().io, clone, first, { platform: false, dropUnpushed: false }),
    ).toThrow(/uncommitted changes to tracked files/);
    expect(readFileSync(join(clone, "app.txt"), "utf8")).toBe("my edit\n");
  });

  it("refuses a platform commit whose CLI predates --to, and moves nothing (CLOUD-SETUP-173)", () => {
    const { clone, work, first } = behindByTwo();
    // A later commit adds the scheme file, as the commit that introduced --to did.
    mkdirSync(join(work, dirname(UPDATE_SCHEME_PATH)), { recursive: true });
    writeFileSync(join(work, UPDATE_SCHEME_PATH), "export const UPDATE_SCHEME = 2;\n");
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", "scheme");
    git(work, "push", "-q", "origin", "main");
    const head = git(clone, "rev-parse", "HEAD");
    const short = first.slice(0, 8);
    expect(() =>
      planMove(quietIo().io, clone, short, { platform: true, dropUnpushed: false }),
    ).toThrow(
      `${short} predates \`starkeep update --to\`, so the update cannot continue on its code. Return by hand with \`git reset --keep ${short}\`, then run \`pnpm install\`.`,
    );
    expect(git(clone, "rev-parse", "HEAD")).toBe(head);
    // An app's repository has no such limit, and a commit with the file passes.
    expect(
      planMove(quietIo().io, clone, short, { platform: false, dropUnpushed: false }).commit,
    ).toBe(first);
    const withScheme = git(clone, "rev-parse", "origin/main");
    expect(
      planMove(quietIo().io, clone, withScheme, { platform: true, dropUnpushed: false }).commit,
    ).toBe(withScheme);
  });

  it("refuses a move that drops commits no remote holds, and --drop-unpushed moves anyway (APP-LIFE-280)", () => {
    const { clone, first, second } = behindByTwo();
    writeFileSync(join(clone, "local.txt"), "mine\n");
    git(clone, "add", "local.txt");
    git(clone, "commit", "-q", "-m", "my local work");
    const local = git(clone, "rev-parse", "HEAD");
    const short = second.slice(0, 8);
    expect(() =>
      planMove(quietIo().io, clone, short, { platform: false, dropUnpushed: false }),
    ).toThrow(
      `${clone} holds 1 commit(s) after ${short} that no remote holds:\n  ${local.slice(0, 8)} my local work\nPush them first, or pass --drop-unpushed to move anyway.`,
    );
    expect(git(clone, "rev-parse", "HEAD")).toBe(local);

    let err = "";
    const io = createIo({
      json: false,
      cwd: scratch,
      stdout: () => {},
      stderr: (t) => void (err += t),
    });
    moveRepo(io, planMove(io, clone, first, { platform: false, dropUnpushed: true }));
    expect(git(clone, "rev-parse", "HEAD")).toBe(first);
    expect(err).toContain(
      "Dropped 1 commit(s) that no remote holds from main. `git reflog` still lists them.",
    );
  });
});
