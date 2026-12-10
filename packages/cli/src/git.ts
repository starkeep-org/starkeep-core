/**
 * The fetch step of `starkeep update`, with the rules that keep a person's own
 * work safe:
 *
 * - Tracked changes, staged or not, refuse the update. Untracked files stay;
 *   git itself refuses a pull that would overwrite one.
 * - `--ff-only` never makes a merge commit and never rewrites a local commit.
 *   A branch with commits on both sides has diverged, and the update refuses.
 * - `--to <commit>` moves the branch with `git reset --keep`, which refuses
 *   rather than discards a change, and only along the branch's own line, so
 *   the branch keeps its upstream and a later pull goes forward again.
 */
import { spawnSync } from "node:child_process";

function git(cwd: string, args: string[]): { ok: boolean; out: string; err: string } {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  return {
    ok: result.status === 0,
    out: (result.stdout ?? "").trim(),
    err: (result.stderr ?? "").trim() || (result.error?.message ?? ""),
  };
}

/** The working tree's root that holds `dir`, or null outside git. */
export function repoRootOf(dir: string): string | null {
  const r = git(dir, ["rev-parse", "--show-toplevel"]);
  return r.ok && r.out ? r.out : null;
}

export function headCommit(root: string): string {
  const r = git(root, ["rev-parse", "HEAD"]);
  if (!r.ok) throw new Error(`git rev-parse HEAD failed in ${root}: ${r.err}`);
  return r.out;
}

/** The branch's upstream, such as `origin/main`, or null when it has none. */
export function upstreamOf(root: string): string | null {
  const r = git(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  return r.ok && r.out ? r.out : null;
}

/** Tracked files with changes, staged or not, as `git status --porcelain` lists them. */
export function trackedChanges(root: string): string[] {
  const result = spawnSync("git", ["status", "--porcelain", "--untracked-files=no"], {
    cwd: root,
    encoding: "utf8",
  });
  // Not trimmed at the start: the first column is the staged state.
  return (result.stdout ?? "").split("\n").filter((line) => line.trim().length > 0);
}

export function fetchUpstream(root: string): void {
  const r = git(root, ["fetch", "--quiet"]);
  if (!r.ok) throw new Error(`git fetch failed in ${root}: ${r.err}`);
}

/** Commits on this branch the upstream lacks, and commits upstream this branch lacks. */
export function aheadBehind(root: string): { ahead: number; behind: number } {
  const r = git(root, ["rev-list", "--left-right", "--count", "HEAD...@{u}"]);
  if (!r.ok) throw new Error(`git rev-list failed in ${root}: ${r.err}`);
  const [ahead, behind] = r.out.split(/\s+/).map(Number);
  return { ahead: ahead ?? 0, behind: behind ?? 0 };
}

/**
 * A file's text at `rev`, such as the fetched upstream `@{u}`, or null when the
 * commit does not hold it. `path` is relative to the repository's root.
 */
export function fileAt(root: string, rev: string, path: string): string | null {
  const r = spawnSync("git", ["show", `${rev}:${path}`], { cwd: root, encoding: "utf8" });
  return r.status === 0 ? (r.stdout ?? "") : null;
}

/** The names of the files in one folder of a commit's tree, or [] when the folder is absent. */
export function filesAt(root: string, rev: string, folder: string): string[] {
  const r = git(root, ["ls-tree", "--name-only", `${rev}:${folder}`]);
  return r.ok ? r.out.split("\n").filter((n) => n.length > 0) : [];
}

export function pullFastForward(root: string): void {
  const r = git(root, ["pull", "--ff-only", "--quiet"]);
  if (!r.ok) throw new Error(`git pull --ff-only failed in ${root}: ${r.err}`);
}

/** Return to `commit`, refusing rather than discarding a change made since. */
export function resetKeep(root: string, commit: string): void {
  const r = git(root, ["reset", "--keep", commit]);
  if (!r.ok) throw new Error(`git reset --keep ${commit} failed in ${root}: ${r.err}`);
}

/** The commit `rev` names, or null when the repository holds no such commit. */
export function resolveCommit(root: string, rev: string): string | null {
  const r = git(root, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
  return r.ok && r.out ? r.out : null;
}

/** The commit the branch's upstream points at, or null when it has none. */
export function upstreamCommit(root: string): string | null {
  return resolveCommit(root, "@{u}");
}

/** Whether `commit` is `of` or one of its ancestors. */
export function isAncestor(root: string, commit: string, of: string): boolean {
  return git(root, ["merge-base", "--is-ancestor", commit, of]).ok;
}

/**
 * The commits after `from` up to `to` that no remote-tracking branch holds,
 * newest first: the commits a move from `to` back to `from` would leave
 * only in the reflog.
 */
export function unpushedBetween(
  root: string,
  from: string,
  to: string,
): { commit: string; subject: string }[] {
  const r = git(root, ["log", "--format=%H%x09%s", `${from}..${to}`, "--not", "--remotes"]);
  if (!r.ok) throw new Error(`git log failed in ${root}: ${r.err}`);
  return r.out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [commit = "", ...subject] = line.split("\t");
      return { commit, subject: subject.join("\t") };
    });
}

/** The checked-out branch's name, or `HEAD` when none is checked out. */
export function branchName(root: string): string {
  const r = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return r.ok && r.out ? r.out : "HEAD";
}

/** A repository that an update moved, by a pull or by `--to`. */
export interface RepoUpdate {
  root: string;
  before: string;
  after: string;
}
