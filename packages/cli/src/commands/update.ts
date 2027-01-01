/**
 * `starkeep update`: get new code for the platform or installed apps, then
 * apply it, to the cloud first and then to this computer.
 *
 * The person names what to update: apps by name, `--apps` for every
 * installed app, `--platform` (`platform.ts`), `--all` for both, and
 * `--bootstrap` for the bootstrap stack. `--local` or `--cloud` limits the
 * update to one place; without either it covers both.
 *
 * Getting new code runs `git pull --ff-only` on each repository, under the
 * rules in `git.ts`. `--to <commit>` moves one repository to the named commit
 * instead, with `git reset --keep`. Every consent question comes before the
 * first change: the command reads each app's next manifest from the fetched
 * upstream or the named commit, so a "no" leaves the folder, the grants and
 * the running app as they were.
 *
 * An update with several parts checks what the later parts need before the
 * first part changes anything (`checkNeeds`, `checkApps`), and starts a stopped
 * data server when the apps here need one. A part that still fails late says
 * what finished before it, and which command does the rest (`Progress`).
 *
 * Applying it to the cloud redeploys the surfaces the app has there, unless
 * the deployed manifest and web code already match the folder. Applying it
 * here stops a running app, runs the approved dependency install, reinstalls a
 * changed manifest and starts the app again.
 *
 * The cloud goes first because a device that runs a newer version than the
 * cloud can stall its uploads until the cloud catches up.
 */
import { realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { sameManifest, readRegistry, type RegistryApp } from "@starkeep/operator/apps";
import {
  consentDiffers,
  consentLines,
  sharedAddressMoveConsent,
  updateProblems,
  type ConsentManifest,
} from "@starkeep/admin-installer/consent-text";
import {
  MANIFEST_FILE,
  parseManifestText,
  readFolderManifest,
  type FolderManifest,
} from "@starkeep/admin-installer/app-discovery";
import { stopById } from "@starkeep/operator/daemons";
import { acquireLock } from "@starkeep/operator/locks";
import { serviceStatus } from "@starkeep/operator/service-control";
import type { CloudApp } from "@starkeep/operator/cloud-registry";
import { manifestDigest } from "@starkeep/admin-installer/manifest-approval";
import type { AppSurface } from "@starkeep/admin-installer/operations";
import { adminSessionOpen, cloudInstalled, readCloudApps, runCloud } from "../cloud";
import { cleanUpOldFiles } from "./cloud-cleanup";
import { checkMoveOfCloud } from "./cloud-database";
import { flag, stringFlag, type Command, type ParsedArgs } from "../command";
import { consentAddress, MOVE_ADDRESS_FLAGS, moveAddressOf } from "./apps";
import { CliError, EXIT_FAILED, EXIT_NEEDS_INPUT, ReportedFailure, usageError } from "../errors";
import { requireTerminal, type Io } from "../io";
import {
  ensureDataServer,
  installCommandFor,
  registerLocally,
  runDependencyInstall,
  type ResolvedApp,
} from "../app-steps";
import {
  aheadBehind,
  branchName,
  fetchUpstream,
  fileAt,
  headCommit,
  isAncestor,
  pullFastForward,
  repoRootOf,
  resetKeep,
  resolveCommit,
  trackedChanges,
  unpushedBetween,
  upstreamCommit,
  upstreamOf,
  type RepoUpdate,
} from "../git";
import { startOne } from "./services";
import { offerSharedAddress } from "../own-address-offer";
import { repoRoot } from "@starkeep/operator/repo-root";
import {
  applyPlatform,
  checkBootstrapNeeds,
  continueAfterPull,
  markRestartPending,
  MOVED_FROM_ENV,
  updateBootstrap,
  type PlatformOutcome,
} from "./platform";
import { PLATFORM_SERVICES, serviceId } from "../names";
import { readsThisScheme } from "../update-scheme";

type AppManifest = Extract<FolderManifest, { kind: "valid" }>["manifest"];

export interface Target {
  appId: string;
  /** The folder the update pulls and applies. */
  dir: string;
  repo: string | null;
  /** The install on this computer, or null when the update leaves this computer alone. */
  local: (RegistryApp & { sourceDir: string }) | null;
  /** The cloud install, or null when the update leaves the cloud alone. */
  cloud: CloudApp | null;
}

interface Scope {
  local: boolean;
  cloud: boolean;
}

/**
 * The installed apps that `names` picks, or all of them. With `early`, before
 * the platform's update, the read never signs in, and a registry that does not
 * answer leaves out what it alone knows instead of failing.
 */
async function installedTargets(
  io: Io,
  names: string[],
  scope: Scope,
  { early = false } = {},
): Promise<Target[]> {
  for (const n of names) {
    if ((PLATFORM_SERVICES as readonly string[]).includes(serviceId(n))) {
      throw new CliError(`${n} is built in and updates with the platform.`);
    }
  }
  const byId = new Map<string, Target>();
  const builtIn = new Set<string>();
  let unread = false;
  if (scope.local) {
    const registry = await readRegistry();
    if (registry === null && early) unread = true;
    else if (registry === null) {
      throw new CliError(
        "The local data server is not answering. Run `starkeep start data-server` first, or pass --cloud.",
      );
    }
    for (const row of registry ?? []) {
      if (row.sourceDir === null) {
        builtIn.add(row.appId);
        continue;
      }
      const local = row as RegistryApp & { sourceDir: string };
      byId.set(row.appId, {
        appId: row.appId,
        dir: local.sourceDir,
        repo: null,
        local,
        cloud: null,
      });
    }
  }
  if (scope.cloud && cloudInstalled()) {
    const cloudApps = early
      ? // Before an upgrade, this checkout's code may be unable to read the cloud.
        await readCloudApps(io, { signIn: false, markUsed: false }).catch(() => null)
      : await readCloudApps(io, { signIn: true });
    if (cloudApps === null) unread = true;
    for (const app of cloudApps ?? []) {
      const existing = byId.get(app.appId);
      if (existing) existing.cloud = app;
      else if (app.folder) {
        byId.set(app.appId, {
          appId: app.appId,
          dir: app.folder,
          repo: null,
          local: null,
          cloud: app,
        });
      } else if (names.includes(app.appId) && !(early && unread)) {
        throw new CliError(
          `${app.appId} is installed in the cloud, but no discovery folder holds it. Add its folder with \`starkeep source add <dir>\`.`,
        );
      }
    }
  }
  const chosen = names.length
    ? names.flatMap((n) => {
        const target = byId.get(n);
        if (!target) {
          if (early && unread && !builtIn.has(n)) return [];
          throw new CliError(
            builtIn.has(n)
              ? `${n} is built in and updates with the platform.`
              : `${n} is not installed ${scope.cloud && !scope.local ? "in the cloud" : scope.local && !scope.cloud ? "on this computer" : "here or in the cloud"}.`,
          );
        }
        return target;
      })
    : [...byId.values()];
  return chosen.map((t) => ({ ...t, repo: repoRootOf(t.dir) }));
}

/**
 * The command that updates what `root` holds, such as `starkeep update dice`,
 * for the line that says how to return to the commit before a pull.
 */
export type ReturnCommand = (root: string) => string;

/** The command that updates the apps `targets` names in each repository. */
export function appsCommand(targets: Target[]): ReturnCommand {
  return (root) =>
    `starkeep update ${targets
      .filter((t) => t.repo === root)
      .map((t) => t.appId)
      .join(" ")}`;
}

const platformCommand: ReturnCommand = () => "starkeep update --platform";

/**
 * Fetch and check every repository before any pull, so one refusal leaves
 * every repository as it was. Returns the repositories that are behind.
 */
export function checkRepos(io: Io, targets: Target[]): string[] {
  const repos = [...new Set(targets.map((t) => t.repo).filter((r): r is string => r !== null))];
  for (const t of targets) {
    if (t.repo === null) {
      io.event({
        type: "progress",
        message: `${t.appId}: ${t.dir} is not in a git repository, so there is nothing to fetch.`,
      });
    }
  }
  return checkRoots(io, repos);
}

function uncommitted(root: string, changes: string[]): CliError {
  return new CliError(
    `${root} has uncommitted changes to tracked files:\n  ${changes.slice(0, 10).join("\n  ")}\nCommit or stash them, then run the update again.`,
  );
}

/** Fetch and check each repository root. Returns the ones that are behind. */
function checkRoots(io: Io, repos: string[]): string[] {
  const behind: string[] = [];
  for (const root of repos) {
    const upstream = upstreamOf(root);
    if (!upstream) {
      io.event({
        type: "progress",
        message: `${root}: the branch has no upstream, so there is nothing to fetch.`,
      });
      continue;
    }
    const changes = trackedChanges(root);
    if (changes.length > 0) throw uncommitted(root, changes);
    io.event({ type: "progress", message: `Fetching ${root}…` });
    fetchUpstream(root);
    const counts = aheadBehind(root);
    if (counts.ahead > 0 && counts.behind > 0) {
      throw new CliError(
        `${root} has diverged from ${upstream}: ${counts.ahead} local commit(s) and ${counts.behind} new upstream commit(s). Rebase or merge by hand, then run the update again.`,
      );
    }
    if (counts.behind === 0)
      io.event({ type: "progress", message: `${root} is up to date with ${upstream}.` });
    else behind.push(root);
  }
  return behind;
}

const returnLine = (command: ReturnCommand, m: RepoUpdate) =>
  `${command(m.root)} --to ${m.before.slice(0, 8)}`;

/** Pull each repository, and say how to return each one that moved. */
export function pullRepos(io: Io, roots: string[], command: ReturnCommand): RepoUpdate[] {
  const moved: RepoUpdate[] = [];
  try {
    for (const root of roots) {
      const before = headCommit(root);
      pullFastForward(root);
      const after = headCommit(root);
      const m = { root, before, after };
      moved.push(m);
      io.event({
        type: "progress",
        message: `Pulled ${root}: ${before.slice(0, 8)} → ${after.slice(0, 8)}.`,
      });
      io.event({ type: "progress", message: `To return, run \`${returnLine(command, m)}\`.` });
    }
  } catch (err) {
    // git can still refuse a pull that the checks passed, such as one that
    // would overwrite an untracked file.
    if (moved.length === 0) throw err;
    throw new CliError(
      [
        (err as Error).message,
        "To return the repositories pulled before it, run:",
        ...moved.map((m) => `  ${returnLine(command, m)}`),
        "Or fix the error and run the update again.",
      ].join("\n"),
    );
  }
  return moved;
}

/** Check, then pull, every repository the targets live in. */
export function fetchAll(io: Io, targets: Target[]): RepoUpdate[] {
  return pullRepos(io, checkRepos(io, targets), appsCommand(targets));
}

/** A `--to` move, checked before anything changes. */
export interface MovePlan {
  root: string;
  /** The commit the repository holds now. */
  before: string;
  /** The commit `--to` names. */
  commit: string;
  /** The commit the fetched upstream points at, or null without an upstream. */
  upstream: string | null;
  /** The commits the move takes off the branch that no remote holds. */
  dropped: { commit: string; subject: string }[];
}

/**
 * Check a `--to` move under the rules a pull follows: uncommitted changes
 * refuse it, and the commit must be on the branch's own line, an ancestor of
 * its current commit or of its upstream, so the branch keeps its upstream and
 * a later update pulls forward again. A platform move also refuses a commit
 * whose CLI reads the options under an older scheme (`update-scheme.ts`),
 * because the update continues on that commit's CLI. A move that would take
 * commits no remote holds off the branch needs `dropUnpushed`, since only
 * the reflog would keep them.
 */
export function planMove(
  io: Io,
  root: string,
  rev: string,
  options: { platform: boolean; dropUnpushed: boolean },
): MovePlan {
  const changes = trackedChanges(root);
  if (changes.length > 0) throw uncommitted(root, changes);
  const hasUpstream = upstreamOf(root) !== null;
  if (hasUpstream) {
    io.event({ type: "progress", message: `Fetching ${root}…` });
    fetchUpstream(root);
  }
  const before = headCommit(root);
  const upstream = hasUpstream ? upstreamCommit(root) : null;
  const commit = resolveCommit(root, rev);
  const onLine =
    commit !== null &&
    (isAncestor(root, commit, before) || (upstream !== null && isAncestor(root, commit, upstream)));
  if (!onLine) {
    throw new CliError(
      `${rev} is not on ${branchName(root)}${hasUpstream ? " or its upstream" : ""}. Check out the branch that holds it, then run the update again.`,
    );
  }
  if (options.platform && !readsThisScheme(root, commit)) {
    throw new CliError(
      `${rev} predates \`starkeep update --to\`, so the update cannot continue on its code. Return by hand with \`git reset --keep ${rev}\`, then run \`pnpm install\`.`,
    );
  }
  const dropped = unpushedBetween(root, commit, before);
  if (dropped.length > 0 && !options.dropUnpushed) {
    const shown = dropped.slice(0, 10);
    throw new CliError(
      [
        `${root} holds ${dropped.length} commit(s) after ${rev} that no remote holds:`,
        ...shown.map((c) => `  ${c.commit.slice(0, 8)} ${c.subject}`),
        ...(dropped.length > shown.length ? [`  …and ${dropped.length - shown.length} more`] : []),
        "Push them first, or pass --drop-unpushed to move anyway.",
      ].join("\n"),
    );
  }
  return { root, before, commit, upstream, dropped };
}

/** Check a `--to` move of the repository that holds every app of `targets`. */
function planAppsMove(io: Io, targets: Target[], to: string, dropUnpushed: boolean): MovePlan {
  const outside = targets.find((t) => t.repo === null);
  if (outside) {
    throw new CliError(
      `${outside.appId}: ${outside.dir} is not in a git repository, so --to has no commit to move to.`,
    );
  }
  const roots = new Set(targets.map((t) => t.repo!));
  if (roots.size !== 1) throw usageError(TO_ONE_REPOSITORY);
  return planMove(io, [...roots][0]!, to, { platform: false, dropUnpushed });
}

/** Make a planned move. Returns it, or null when the repository already holds the commit. */
export function moveRepo(io: Io, plan: MovePlan): RepoUpdate | null {
  if (plan.before === plan.commit) {
    io.event({
      type: "progress",
      message: `${plan.root} is already at ${plan.commit.slice(0, 8)}.`,
    });
    return null;
  }
  resetKeep(plan.root, plan.commit);
  io.event({
    type: "progress",
    message: `Moved ${plan.root}: ${plan.before.slice(0, 8)} → ${plan.commit.slice(0, 8)}.`,
  });
  if (plan.dropped.length > 0) {
    io.warn(
      `Dropped ${plan.dropped.length} commit(s) that no remote holds from ${branchName(plan.root)}. \`git reflog\` still lists them.`,
    );
  }
  return { root: plan.root, before: plan.before, after: plan.commit };
}

/**
 * The commits whose patches the backward-deploy guard counts as this
 * checkout's own after a move: the commit before it and the upstream.
 */
function heldBy(before: string | null, upstream: string | null): string[] {
  return [...new Set([before, upstream].filter((c): c is string => c !== null))];
}

/**
 * The manifest an app's folder will hold at `rev` (a commit, or `@{u}` for the
 * fetched upstream), or the folder's own manifest when `rev` is null.
 */
function manifestAt(target: Target, rev: string | null): FolderManifest {
  if (rev === null || target.repo === null) return readFolderManifest(target.dir);
  // git prints the repository's real path, so compare real paths.
  const path = relative(realpathSync(target.repo), join(realpathSync(target.dir), MANIFEST_FILE));
  const text = fileAt(target.repo, rev, path);
  return text === null ? { kind: "missing" } : parseManifestText(text);
}

/** Where a consent question's new access applies. */
interface ConsentQuestion {
  target: Target;
  next: Extract<FolderManifest, { kind: "valid" }>;
  local: boolean;
  cloud: boolean;
}

/** Whether `next` asks the cloud install for access it never approved. */
function cloudConsentDiffers(cloud: CloudApp, next: AppManifest): boolean {
  return cloud.manifest === null || consentDiffers(cloud.manifest, next);
}

/**
 * Why an install's tables cannot become those of the next manifest, by app id.
 * Each install checks this too, but only after the pull.
 */
function refusedApps(
  targets: Target[],
  revOf: (t: Target) => string | null,
): Map<string, string[]> {
  const refused = new Map<string, string[]>();
  for (const target of targets) {
    const next = manifestAt(target, revOf(target));
    if (next.kind !== "valid" || next.manifest.id !== target.appId) continue;
    const problems = [target.cloud?.manifest, target.local?.manifest].flatMap((installed) =>
      installed ? updateProblems(installed, next.manifest) : [],
    );
    if (problems.length > 0) refused.set(target.appId, [...new Set(problems)]);
  }
  return refused;
}

/** The apps whose manifest at `revOf(target)` asks for access an install never approved. */
function consentQuestions(
  targets: Target[],
  revOf: (t: Target) => string | null,
): ConsentQuestion[] {
  const out: ConsentQuestion[] = [];
  for (const target of targets) {
    const next = manifestAt(target, revOf(target));
    if (next.kind !== "valid" || next.manifest.id !== target.appId) continue;
    const local = target.local !== null && consentDiffers(target.local.manifest, next.manifest);
    const cloud = target.cloud !== null && cloudConsentDiffers(target.cloud, next.manifest);
    if (local || cloud) out.push({ target, next, local, cloud });
  }
  return out;
}

/** Stop with status 3 when nobody can answer `questions`. */
function requireConsentTerminal(io: Io, questions: ConsentQuestion[], yes: boolean): void {
  if (questions.length === 0 || yes) return;
  requireTerminal(
    io,
    `${questions.map((q) => q.target.appId).join(", ")} ask${questions.length === 1 ? "s" : ""} for different access.`,
    "--yes to approve",
  );
}

/**
 * Ask every consent question before anything changes. A run that cannot ask
 * stops with status 3 first. Returns the approved manifests by app id and the
 * ids the person declined. A decline holds the app back everywhere, so the
 * device never runs ahead of the cloud.
 */
async function askConsents(
  io: Io,
  questions: ConsentQuestion[],
  yes: boolean,
): Promise<{ approved: Map<string, AppManifest>; declined: Set<string> }> {
  const approved = new Map<string, AppManifest>();
  const declined = new Set<string>();
  requireConsentTerminal(io, questions, yes);
  for (const { target, next, local, cloud } of questions) {
    const { appId, dir } = target;
    const install = installCommandFor({ appId, appDir: dir, folder: next });
    const where = cloud && local ? " here and in the cloud" : cloud ? " in the cloud" : "";
    // The cloud's lines name the address the web app answers on now.
    const lines = consentLines(
      next.manifest,
      install,
      cloud
        ? {
            target: "cloud",
            address: target.cloud?.ownAddress ? "own" : "shared",
            deployed: target.cloud,
          }
        : { target: "local" },
    );
    if (!io.json) {
      io.print();
      io.print(`${appId}'s new version asks for different access${where}:`);
      for (const line of lines) io.print(line);
      io.print();
    } else {
      io.event({ type: "prompt-needed", reason: "consent", detail: lines.join("\n") });
    }
    const question = cloud && !local ? "update the cloud" : "update";
    if (await io.confirm(`Approve ${appId}'s new access and ${question}?`, { yes })) {
      approved.set(appId, next.manifest);
    } else {
      declined.add(appId);
    }
  }
  return { approved, declined };
}

/** The surfaces a cloud install has, which a redeploy keeps and never adds to. */
function installedSurfaces(app: CloudApp): AppSurface[] {
  return [
    ...(app.webApp ? (["web"] as const) : []),
    ...(app.mobileApp ? (["mobile"] as const) : []),
  ];
}

/** How the update applies the apps it got new code for. */
interface ApplyOptions {
  yes: boolean;
  force: boolean;
  /** `--redeploy-apps`: apply each app even when its installs already run the folder. */
  redeploy: boolean;
  /** The manifests the person approved before the change, by app id. */
  approved: Map<string, AppManifest>;
  /** The commit each repository held before the update moved it, by root. */
  movedFrom: Map<string, string>;
  /** Whether the update moved the repositories with `--to`, rather than pulled them. */
  movedTo: boolean;
  /** Under `--to`, the commits the backward-deploy guard counts as the folder's own. */
  held: string[] | null;
}

/**
 * Apply one app's current folder to the cloud. `moved` says the update
 * changed the folder after the cloud was compared with it, so the comparison
 * is stale.
 */
async function applyToCloud(
  io: Io,
  target: Target & { cloud: CloudApp },
  options: ApplyOptions,
  moved: boolean,
): Promise<"updated" | "declined" | "skipped" | "up to date"> {
  const { yes, force, held } = options;
  const approved = options.approved.get(target.appId);
  const { appId, cloud } = target;
  const folder = readFolderManifest(target.dir);
  if (folder.kind !== "valid" || folder.manifest.id !== appId) {
    io.warn(`${appId}: ${target.dir} holds no valid manifest for ${appId}. Cloud skipped.`);
    return "skipped";
  }
  // `codeBehind` is null when the folder has no fingerprint: redeploy then,
  // since nothing says the cloud runs the folder's code.
  if (!moved && !options.redeploy && cloud.behind === false && cloud.codeBehind === false) {
    io.event({ type: "progress", message: `${appId}: the cloud already runs this folder.` });
    return "up to date";
  }
  const preApproved = approved !== undefined && sameManifest(approved, folder.manifest);
  if (!preApproved && cloudConsentDiffers(cloud, folder.manifest)) {
    const { declined } = await askConsents(
      io,
      [{ target, next: folder, local: false, cloud: true }],
      yes,
    );
    if (declined.size > 0) {
      io.print(`Not updated in the cloud: ${appId}.`);
      return "declined";
    }
  }
  const surfaces = installedSurfaces(cloud);
  io.event({
    type: "progress",
    message: `Updating ${appId} in the cloud (${surfaces.length > 0 ? surfaces.join(", ") : "data side"})…`,
  });
  const installed = (await runCloud(io, {
    name: "install-cloud-app",
    input: {
      appId,
      appDir: target.dir,
      surfaces,
      manifestDigest: manifestDigest(folder.manifest),
      ...(force ? { allowBackward: true } : {}),
      ...(held ? { heldCommits: held } : {}),
    },
    owner: `${appId} (${surfaces.length > 0 ? surfaces.join(", ") : "data side only"})`,
    lock: `app-${appId}`,
    command: `starkeep update ${appId}`,
  })) as { ownAddressUnusable?: { version: string; offline: boolean } } | null;
  // An app left on an own address its code cannot serve (APP-LIFE-342).
  const unusable = installed?.ownAddressUnusable;
  if (unusable) await offerSharedAddress(io, [{ appId, ...unusable }], yes);
  return "updated";
}

/**
 * Apply one app's current folder to this computer. `approved` is the manifest
 * the person approved before the pull, so a folder that still holds it needs
 * no second question.
 */
async function applyLocally(
  io: Io,
  target: Target & { local: RegistryApp & { sourceDir: string } },
  yes: boolean,
  approved?: AppManifest,
): Promise<"updated" | "declined" | "skipped"> {
  const row = target.local;
  const folder = readFolderManifest(row.sourceDir);
  if (folder.kind !== "valid") {
    io.warn(
      `${row.appId}: ${folder.kind === "missing" ? `${row.sourceDir} no longer holds a manifest` : `its manifest failed validation: ${folder.error}`}. Skipped.`,
    );
    return "skipped";
  }
  if (folder.manifest.id !== row.appId) {
    io.warn(`${row.appId}: ${row.sourceDir} now holds the app "${folder.manifest.id}". Skipped.`);
    return "skipped";
  }
  const app: ResolvedApp = { appId: row.appId, appDir: row.sourceDir, folder };
  const install = installCommandFor(app);
  // The registry holds the validated manifest, so compare like with like.
  const changed = !sameManifest(row.manifest, folder.manifest);
  const preApproved = approved !== undefined && sameManifest(approved, folder.manifest);
  if (changed && !preApproved && consentDiffers(row.manifest, folder.manifest)) {
    const { declined } = await askConsents(
      io,
      [{ target, next: folder, local: true, cloud: false }],
      yes,
    );
    if (declined.size > 0) {
      io.print(`Not updated: ${row.appId}.`);
      return "declined";
    }
  }
  const wasRunning = (await serviceStatus(row.appId)).running;
  if (wasRunning) {
    io.event({ type: "progress", message: `Stopping ${row.appId}…` });
    await stopById(row.appId);
  }
  await runDependencyInstall(io, row.appId, install);
  if (changed) {
    await registerLocally(app);
    io.event({ type: "progress", message: `Applied ${row.appId}'s new manifest.` });
  }
  if (wasRunning && !(await startOne(io, row.appId))) {
    throw new CliError(
      `${row.appId} updated but did not start again. Run \`starkeep logs ${row.appId}\`.`,
    );
  }
  io.event({ type: "progress", message: `Updated ${row.appId}.` });
  return "updated";
}

type Outcome = { cloud?: string; local?: string };

/**
 * What this update finished, and the command that does what is left. A later
 * failure's message names both (CLI-1048).
 */
interface Progress {
  finished: string[];
  rest: string;
}

/** `err`, with what finished before it and the command for the rest. */
function withProgress(err: unknown, { finished, rest }: Progress): unknown {
  if (finished.length === 0 || err instanceof ReportedFailure) return err;
  const cli = err instanceof CliError ? err : null;
  return new CliError(
    `${err instanceof Error ? err.message : String(err)}\n` +
      `Finished before that: ${finished.join(", ")}.\nTo update the rest, run \`${rest}\`.`,
    cli?.exitCode,
    cli?.code,
    cli?.logPath,
    cli?.data,
  );
}

/**
 * A failed cloud update, with what it means for this computer: the install
 * here stays on the old version, though the update may have moved the folder.
 */
function stayedLocally(err: unknown, target: Target, options: ApplyOptions): CliError {
  const message = err instanceof Error ? err.message : String(err);
  const before = target.repo !== null ? options.movedFrom.get(target.repo) : undefined;
  const lines = [
    message,
    `${target.appId} stays on the old version on this computer, because its cloud update failed.`,
    ...(before
      ? [
          `The folder holds the ${options.movedTo ? "code the update moved it to" : "pulled code"}. \`starkeep update ${target.appId} --to ${before.slice(0, 8)}\` returns it.`,
        ]
      : []),
  ];
  return err instanceof CliError
    ? new CliError(lines.join("\n"), err.exitCode, err.code, err.logPath)
    : new CliError(lines.join("\n"));
}

async function applyAll(
  io: Io,
  targets: Target[],
  options: ApplyOptions,
  progress: Progress,
  /** The command that applies the apps that are left. */
  restOf: (appIds: string[]) => string,
): Promise<Record<string, Outcome>> {
  const outcome: Record<string, Outcome> = {};
  for (const [i, t] of targets.entries()) {
    progress.rest = restOf(targets.slice(i).map((left) => left.appId));
    const lock = acquireLock(`app-${t.appId}`, `starkeep update ${t.appId}`);
    if (!lock.ok) {
      throw new CliError(
        `Another operation on ${t.appId} is running (pid ${lock.holder.pid}: ${lock.holder.command}).`,
      );
    }
    try {
      const result: Outcome = {};
      const moved = t.repo !== null && options.movedFrom.has(t.repo);
      if (t.cloud) {
        try {
          result.cloud = await applyToCloud(io, { ...t, cloud: t.cloud }, options, moved);
        } catch (err) {
          if (!t.local) throw err;
          throw stayedLocally(err, t, options);
        }
      }
      // A cloud update the person declined leaves this computer alone too, so
      // the device never runs ahead of the cloud.
      if (t.local && result.cloud !== "declined") {
        result.local = await applyLocally(
          io,
          { ...t, local: t.local },
          options.yes,
          options.approved.get(t.appId),
        );
      }
      outcome[t.appId] = result;
      if (result.cloud === "updated" || result.local === "updated") {
        progress.finished.push(t.appId);
      }
    } finally {
      lock.release();
    }
  }
  return outcome;
}

/**
 * Leave the apps in `ids` as they are. Returns the repositories in `roots` that
 * hold none of them, the apps that go on, and an outcome for every other app: a
 * repository moves as a whole, so an app that shares one stays put too.
 */
function holdBack(
  io: Io,
  from: { roots: string[]; targets: Target[] },
  ids: { has(appId: string): boolean },
  why: { outcome: "declined" | "refused"; sharedWith: string },
): { roots: string[]; targets: Target[]; held: Record<string, Outcome> } {
  const held: Record<string, Outcome> = {};
  const blocked = new Set(from.targets.filter((t) => ids.has(t.appId)).map((t) => t.repo));
  blocked.delete(null);
  for (const t of from.targets) {
    const itself = ids.has(t.appId);
    if (!itself && !blocked.has(t.repo)) continue;
    io.print(
      `Not updated: ${t.appId}${itself ? "" : `, which shares a repository with ${why.sharedWith}`}.`,
    );
    held[t.appId] = {
      ...(t.cloud ? { cloud: why.outcome } : {}),
      ...(t.local ? { local: why.outcome } : {}),
    };
  }
  return {
    roots: from.roots.filter((r) => !blocked.has(r)),
    targets: from.targets.filter((t) => !(t.appId in held)),
    held,
  };
}

/** Whether the folder holds something a target's installs do not run yet. */
function needsApply(t: Target): boolean {
  if (t.cloud && (t.cloud.behind !== false || t.cloud.codeBehind !== false)) return true;
  if (!t.local) return false;
  const folder = readFolderManifest(t.local.sourceDir);
  return folder.kind !== "valid" || !sameManifest(t.local.manifest, folder.manifest);
}

/** What an update covers, from the "what" options. */
interface What {
  names: string[];
  /** `--apps` or `--all`: every installed app. */
  apps: boolean;
  /** `--platform` or `--all`. */
  platform: boolean;
  bootstrap: boolean;
  /** `--cleanup`, which goes alone. */
  cleanup: boolean;
}

const CHOICES = [
  "Name what to update:",
  "  <app>...     the named apps, from their repositories",
  "  --apps       every installed app",
  "  --platform   this checkout, the data server and Drive, and the cloud data server and Drive",
  "  --all        the platform and every app",
  "  --bootstrap  the bootstrap stack, with this terminal's AWS credentials",
  "  --cleanup    the cloud's old copies of the stored files, after the move to common-data/",
].join("\n");

const TO_ONE_REPOSITORY =
  "--to names a commit in one repository. Name --platform, or apps that share one repository.";

function whatOf(args: ParsedArgs): What {
  const all = flag(args, "all");
  const what: What = {
    names: args.positionals,
    apps: all || flag(args, "apps"),
    platform: all || flag(args, "platform"),
    bootstrap: flag(args, "bootstrap"),
    cleanup: flag(args, "cleanup"),
  };
  if (what.cleanup) {
    const others = Object.keys(args.flags).filter((n) => !["cleanup", "yes", "json"].includes(n));
    if (others.length > 0 || what.names.length > 0) {
      throw usageError("--cleanup updates nothing, so it goes alone or with --yes.");
    }
    return what;
  }
  if (!what.apps && !what.platform && !what.bootstrap && what.names.length === 0) {
    throw usageError(CHOICES);
  }
  if (what.apps && what.names.length > 0) {
    throw usageError("--apps and --all update every installed app, so name no apps with them.");
  }
  if (flag(args, "redeploy-apps") && !what.apps && what.names.length === 0) {
    throw usageError(
      "--redeploy-apps redeploys apps, so name them, or pass --apps or --all with it.",
    );
  }
  if (flag(args, "drop-unpushed") && stringFlag(args, "to") === undefined) {
    throw usageError("--drop-unpushed goes with --to.");
  }
  if (stringFlag(args, "to") !== undefined) {
    const repositories = (what.platform ? 1 : 0) + (what.apps ? 2 : what.names.length > 0 ? 1 : 0);
    if (repositories !== 1) throw usageError(TO_ONE_REPOSITORY);
  }
  return what;
}

/**
 * The command that applies a pending bootstrap change and then finishes this
 * update: the person's own command with `--bootstrap`, so the apps it holds
 * back come along.
 */
function applyCommandOf(args: ParsedArgs): string {
  return `${commandWithout(args, ["bootstrap"])} --bootstrap`;
}

/**
 * `args` with the commit that `--to` moved to. After the move, a name such as
 * `HEAD~1` means an earlier commit, so a second run would move again.
 */
function movedArgs(args: ParsedArgs, commit: string): ParsedArgs {
  return { ...args, flags: { ...args.flags, to: commit.slice(0, 8) } };
}

/** The person's command without `flags`, for `names` in place of its apps. */
function commandWithout(args: ParsedArgs, flags: string[], names = args.positionals): string {
  const skip = new Set(["yes", "json", "after-platform-pull", ...flags]);
  const kept = Object.fromEntries(Object.entries(args.flags).filter(([n]) => !skip.has(n)));
  return ["starkeep", ...argvOf({ ...args, positionals: names, flags: kept })].join(" ");
}

const NOT_FOR_APPS = ["all", "apps", "platform", "bootstrap", "redeploy-apps"];

/** The command that updates the apps `args` names, and nothing else. */
function appsAloneCommand(args: ParsedArgs, what: What): string {
  const command = commandWithout(args, NOT_FOR_APPS);
  const flags = [
    ...(what.apps ? ["--apps"] : []),
    ...(flag(args, "redeploy-apps") ? ["--redeploy-apps"] : []),
  ];
  return [command, ...flags].join(" ");
}

/** The command that updates what `args` names beside the apps. */
function withoutAppsCommand(args: ParsedArgs, what: What): string {
  const places = ["local", "cloud", "force"].filter((n) => flag(args, n)).map((n) => `--${n}`);
  return [
    "starkeep update",
    ...(what.platform ? ["--platform"] : []),
    ...(what.bootstrap ? ["--bootstrap"] : []),
    ...places,
  ].join(" ");
}

/** The arguments that run this command again. */
function argvOf(args: ParsedArgs): string[] {
  const flags = Object.entries(args.flags).flatMap(([name, value]) =>
    value === true ? [`--${name}`] : typeof value === "string" ? [`--${name}`, value] : [],
  );
  return ["update", ...args.positionals, ...flags];
}

/**
 * The platform's part: pull or move the checkout, and continue in a new
 * process when it moved; then apply the platform on this process's code.
 * Returns "continued" when the new process ran the rest of the update.
 *
 * A checkout pulled by hand needs nothing here: `scripts/starkeep.mjs`
 * installed it before this process started and left the restart-pending
 * marker, which `applyPlatform` acts on.
 */
async function updatePlatform(
  io: Io,
  args: ParsedArgs,
  what: What,
  scope: Scope,
  to: string | null,
  later: {
    /** Check the apps before the pull, as far as the code from before it can. */
    beforePull: () => Promise<void>;
    beforeCloud: () => Promise<void>;
    bootstrapApplied: () => void;
  },
): Promise<PlatformOutcome | "continued"> {
  const root = repoRoot();
  let held: string[] | null = null;
  if (!flag(args, "after-platform-pull")) {
    let moved: RepoUpdate | null = null;
    let behind: string[] = [];
    const nameAppsAlone = (err: unknown): unknown => {
      const apps = what.apps ? "--apps" : what.names.join(" ");
      if (!apps || !(err instanceof CliError)) return err;
      // Keep a place the person named, so the suggestion never widens the update.
      const where = scope.local && scope.cloud ? "" : scope.local ? " --local" : " --cloud";
      return new CliError(
        `${err.message}\nTo update only the apps, run \`starkeep update ${apps}${where}\`.`,
        err.exitCode,
        err.code,
      );
    };
    try {
      if (to !== null) {
        const plan = planMove(io, root, to, {
          platform: true,
          dropUnpushed: flag(args, "drop-unpushed"),
        });
        // The cloud moves with the checkout, and no migration runs backward.
        if (scope.cloud && cloudInstalled()) {
          await checkMoveOfCloud(io, root, plan.commit, to);
        }
        moved = moveRepo(io, plan);
        held = heldBy(plan.before, plan.upstream);
      } else {
        behind = checkRoots(io, [root]);
      }
    } catch (err) {
      throw nameAppsAlone(err);
    }
    if (behind.length > 0) {
      await later.beforePull();
      try {
        moved = pullRepos(io, behind, platformCommand)[0] ?? null;
      } catch (err) {
        throw nameAppsAlone(err);
      }
    }
    if (moved) {
      markRestartPending();
      // The new process prints the rest, and the result.
      const code = continueAfterPull(io, argvOf(args), to !== null && moved ? moved.before : null);
      // The new process already printed why it stopped, and its result.
      if (code !== 0) throw new ReportedFailure(code);
      return "continued";
    }
  } else if (to !== null) {
    held = heldBy(process.env[MOVED_FROM_ENV] ?? null, upstreamCommit(root));
  }
  return applyPlatform(io, {
    scope,
    yes: flag(args, "yes"),
    force: flag(args, "force"),
    pulled: flag(args, "after-platform-pull"),
    bootstrap: what.bootstrap,
    held,
    applyCommand: applyCommandOf(args),
    beforeCloud: later.beforeCloud,
    bootstrapApplied: later.bootstrapApplied,
  });
}

/**
 * Stop before anything changes when a later part of this update cannot work:
 * `--bootstrap` without AWS credentials or a cloud (CLOUD-SETUP-1046), or a
 * run that would have to sign in and has no terminal (CLOUD-SETUP-1047).
 */
async function checkNeeds(io: Io, what: What, scope: Scope): Promise<void> {
  if (what.bootstrap) await checkBootstrapNeeds();
  if (scope.cloud && cloudInstalled() && !adminSessionOpen() && !io.interactive()) {
    throw new CliError(
      "The cloud's update needs an admin sign-in. Run `starkeep login --admin` first, or pass --local to update only this computer.",
      EXIT_NEEDS_INPUT,
      "NOT_SIGNED_IN",
    );
  }
}

/**
 * Check the apps before the platform's update changes the cloud, and change
 * nothing: their names, their repositories and, unless a pull of the platform
 * follows, whether anybody can answer their questions (APP-LIFE-1044,
 * CLI-1045). New platform code may judge different access otherwise, so only
 * the code that applies the apps checks the questions. The questions
 * themselves stay in the apps' own part. A check that cannot tell passes.
 */
async function checkApps(
  io: Io,
  args: ParsedArgs,
  what: What,
  scope: Scope,
  address: MoveAddress | undefined,
  { pullFollows }: { pullFollows: boolean },
): Promise<void> {
  io.event({ type: "progress", message: "Checking the apps first…" });
  // The apps' own part prints these lines again.
  const quiet: Io = { ...io, print: () => {}, event: () => {}, warn: () => {} };
  // A fetch that fails now can work later, so it only warns (APP-LIFE-1049).
  const warnUnfetched = (err: unknown) => {
    if (err instanceof CliError) throw err;
    io.warn(`${(err as Error).message}\nThe update tries again when it reaches the apps.`);
  };
  try {
    const found = await installedTargets(quiet, what.names, scope, { early: true });
    const to = stringFlag(args, "to");
    if (to !== undefined) {
      // Only `--bootstrap` goes with a move of apps. Without a terminal, it
      // changes the stack only with --yes, which answers the apps' questions too.
      try {
        if (found.length > 0) planAppsMove(quiet, found, to, flag(args, "drop-unpushed"));
      } catch (err) {
        warnUnfetched(err);
      }
      return;
    }
    const behind = new Set<string>();
    const unfetched = new Set<string>();
    for (const root of new Set(found.map((t) => t.repo))) {
      if (root === null) continue;
      try {
        if (checkRoots(quiet, [root]).length > 0) behind.add(root);
      } catch (err) {
        warnUnfetched(err);
        unfetched.add(root);
      }
    }
    if (pullFollows || flag(args, "yes")) return;
    const targets = found
      .filter((t) => t.repo === null || !unfetched.has(t.repo))
      // A cloud install without a stored manifest says nothing about its access.
      .map((t) => (t.cloud?.manifest === null ? { ...t, cloud: null } : t));
    const revOf = (t: Target) => (t.repo !== null && behind.has(t.repo) ? "@{u}" : null);
    const { targets: possible } = holdBack(
      quiet,
      { roots: [], targets },
      refusedApps(targets, revOf),
      { outcome: "refused", sharedWith: "" },
    );
    requireConsentTerminal(io, consentQuestions(possible, revOf), false);
    if (address) {
      requireMoveTerminal(
        io,
        exposedMoves(possible, what.names, address, (t) => manifestAt(t, revOf(t))),
        false,
      );
    }
  } catch (err) {
    // Any other error tells nothing about the apps, and their own part meets it again.
    if (!(err instanceof CliError)) return;
    throw new CliError(
      `${err.message}\nTo update only ${what.platform ? "the platform" : "the bootstrap stack"}, run \`${withoutAppsCommand(args, what)}\`.`,
      err.exitCode,
      err.code,
    );
  }
}

/**
 * After an update limited to this computer, warn about each app whose cloud
 * install now runs other code than the folder. The read uses an admin
 * session that is already open, so a local-only update never signs in.
 * `movedTo` is the commit a `--to` move named: the cloud may then run newer
 * code than the folder, and only the same `--to` brings it there.
 */
async function warnCloudBehind(
  io: Io,
  outcome: Record<string, Outcome>,
  movedTo: string | null,
): Promise<void> {
  const updated = Object.keys(outcome).filter((id) => outcome[id]!.local === "updated");
  if (updated.length === 0 || !cloudInstalled()) return;
  let apps: CloudApp[] | null;
  try {
    apps = await readCloudApps(io, { signIn: false, markUsed: false });
  } catch {
    return;
  }
  for (const app of apps ?? []) {
    if (!updated.includes(app.appId)) continue;
    if (app.behind !== true && app.codeBehind !== true) continue;
    io.warn(
      movedTo !== null
        ? `${app.appId} runs other code in the cloud than this folder now holds. To move the cloud there too, run \`starkeep update ${app.appId} --cloud --to ${movedTo.slice(0, 8)}\`.`
        : `${app.appId} runs older code in the cloud. Until the cloud catches up, this computer's uploads for ${app.appId} can stall. Run \`starkeep update ${app.appId} --cloud\`.`,
    );
  }
}

/** The apps' part: get new code for each app's repository and apply it. */
async function updateApps(
  io: Io,
  args: ParsedArgs,
  what: What,
  scope: Scope,
  to: string | null,
  address: MoveAddress | undefined,
  progress: Progress,
): Promise<{
  pulled: RepoUpdate[];
  moved: RepoUpdate | null;
  apps: Record<string, Outcome>;
  toMove: Moves;
  /** Why each app that cannot follow its new version stayed as it was. */
  refused: Map<string, string[]>;
}> {
  const yes = flag(args, "yes");
  const redeploy = flag(args, "redeploy-apps");
  if (scope.local) await ensureDataServer(io);
  const targets = await installedTargets(io, what.names, scope);
  if (targets.length === 0) {
    io.print("No apps installed from a folder, here or in the cloud.");
    const toMove = { approved: [], declined: [] };
    return { pulled: [], moved: null, apps: {}, toMove, refused: new Map() };
  }
  let plan: MovePlan | null = null;
  let behind = new Set<string>();
  if (to !== null) {
    plan = planAppsMove(io, targets, to, flag(args, "drop-unpushed"));
  } else {
    behind = new Set(checkRepos(io, targets));
  }
  // Every question comes before the first change, so a "no" leaves the
  // folder, the grant and the running app as they were.
  const revOf = (t: Target) =>
    plan !== null ? plan.commit : t.repo !== null && behind.has(t.repo) ? "@{u}" : null;
  const refused = refusedApps(targets, revOf);
  for (const problem of [...refused.values()].flat()) io.warn(problem);
  const possible = holdBack(io, { roots: plan ? [plan.root] : [...behind], targets }, refused, {
    outcome: "refused",
    sharedWith: "an app whose tables cannot follow its new version",
  });
  const questions = consentQuestions(possible.targets, revOf);
  const { approved, declined } = await askConsents(io, questions, yes);
  const kept = holdBack(io, possible, declined, {
    outcome: "declined",
    sharedWith: "an app you declined",
  });
  const held = { ...possible.held, ...kept.held };
  const names = what.names.filter((appId) => !refused.has(appId));
  const toMove = address
    ? await askMoves(io, targets, names, address, yes, (t) =>
        t.appId in held ? null : manifestAt(t, revOf(t)),
      )
    : { approved: [], declined: [] };
  // An app that updated may still wait for its move to the address.
  const due = address ? toMove.approved : [];
  const restArgs = plan ? movedArgs(args, plan.commit) : args;
  const restOf = (left: string[]) => {
    const apps = [...new Set([...due, ...left])];
    // The folders hold the new code by now, and an update that finds nothing
    // to pull skips an app whose manifest did not change.
    return `${commandWithout(restArgs, NOT_FOR_APPS, apps)} --redeploy-apps`;
  };
  let pulled: RepoUpdate[] = [];
  let moved: RepoUpdate | null = null;
  if (plan) {
    if (kept.roots.length > 0) moved = moveRepo(io, plan);
  } else {
    // A pull that fails can follow one that moved another app's folder.
    if (kept.roots.length > 1) progress.rest = restOf(kept.targets.map((t) => t.appId));
    pulled = pullRepos(io, kept.roots, appsCommand(targets));
  }
  const movedFrom = new Map(
    [...pulled, ...(moved ? [moved] : [])].map((m) => [m.root, m.before] as const),
  );
  const toApply = kept.targets.filter(
    (t) =>
      redeploy ||
      t.repo === null ||
      movedFrom.has(t.repo) ||
      upstreamOf(t.repo) === null ||
      needsApply(t),
  );
  for (const t of kept.targets) {
    if (toApply.includes(t)) continue;
    io.event({
      type: "progress",
      message: t.local
        ? `${t.appId} is up to date.`
        : `${t.appId}: the cloud already runs this folder.`,
    });
  }
  const outcome = {
    ...held,
    ...(await applyAll(
      io,
      toApply,
      {
        yes,
        force: flag(args, "force"),
        redeploy,
        approved,
        movedFrom,
        movedTo: plan !== null,
        held: plan ? heldBy(plan.before, plan.upstream) : null,
      },
      progress,
      restOf,
    )),
  };
  // Every app is updated by now, so only the moves are left.
  if (address) progress.rest = commandWithout(restArgs, NOT_FOR_APPS, due);
  if (scope.local && !scope.cloud) await warnCloudBehind(io, outcome, plan?.commit ?? null);
  return { pulled, moved, apps: outcome, toMove, refused };
}

export const updateCommand: Command = {
  name: "update",
  summary: "Get new code for the platform or installed apps, and apply it",
  usage:
    "(<app>... | --apps | --platform | --all | --bootstrap)... [--local | --cloud] [--to <commit> [--drop-unpushed]] [--redeploy-apps] [--own-address | --shared-address | --default-address] [--yes] [--force]",
  lane: "update",
  flags: {
    apps: { type: "boolean", description: "Update every installed app." },
    platform: {
      type: "boolean",
      description:
        "Update the platform: this checkout, the data server and Drive, and the cloud data server and Drive.",
    },
    all: { type: "boolean", description: "Update the platform and every installed app." },
    bootstrap: {
      type: "boolean",
      description: "Update the bootstrap stack, with this terminal's AWS credentials.",
    },
    cleanup: {
      type: "boolean",
      description: "Delete the cloud's old copies of the stored files under shared/.",
    },
    local: { type: "boolean", description: "Update only this computer." },
    cloud: { type: "boolean", description: "Update only the cloud." },
    to: {
      type: "string",
      description: "Move the repository to this commit instead of to its upstream.",
    },
    "drop-unpushed": {
      type: "boolean",
      description: "With --to, move even when the move drops commits no remote holds.",
    },
    "after-platform-pull": {
      type: "boolean",
      hidden: true,
      description:
        "(Internal) The platform checkout was pulled by the process that started this one.",
    },
    yes: { type: "boolean", short: "y", description: "Approve changed access without asking." },
    force: {
      type: "boolean",
      description: "Deploy to the cloud even when the cloud runs commits the checkout lacks.",
    },
    "redeploy-apps": {
      type: "boolean",
      description:
        "Redeploy each app's cloud surfaces and restart it here, even when nothing changed.",
    },
    ...MOVE_ADDRESS_FLAGS,
  },
  details:
    "Name what to update: apps, --apps, --platform, --all (the platform and every app), or\n" +
    "--bootstrap. The update pulls each repository with `git pull --ff-only`. The platform goes\n" +
    "first, on this computer and then in the cloud. The apps follow, each in the cloud first, then\n" +
    "on this computer. --local or --cloud limits the update to one place.\n" +
    "\n" +
    "--platform pulls this checkout, installs and rebuilds, restarts the data server and Drive,\n" +
    "and redeploys the cloud data server and Drive when they differ from the checkout. Before the\n" +
    "redeploys, it previews the bootstrap stack's update with this terminal's AWS credentials. A\n" +
    "pending change holds back the cloud redeploys and the apps, and the update exits 1. Without\n" +
    "AWS credentials, the update warns, skips the preview and continues.\n" +
    "--bootstrap applies that update with this terminal's AWS credentials after confirmation.\n" +
    "--all never includes --bootstrap or --cleanup. A redeploy that would remove commits the\n" +
    "cloud runs needs --force.\n" +
    "\n" +
    "--cleanup deletes the files that the move to common-data/ left under shared/, after a\n" +
    "question. Run it once members' devices work, then run --bootstrap.\n" +
    "\n" +
    "An app's update never adds a target: it redeploys the surfaces the app already has. A cloud\n" +
    "install whose manifest and web code match the folder is skipped, unless --redeploy-apps asks\n" +
    "for a redeploy anyway, such as after a platform change that every cloud app must pick up. The\n" +
    "flag also restarts each running app here. A repository with uncommitted changes to tracked\n" +
    "files, or a branch that has diverged from its upstream, refuses the update.\n" +
    "Every question about an app's new access comes before any app's repository changes.\n" +
    "Before the cloud changes, the update checks the apps' repositories, the AWS credentials for\n" +
    "--bootstrap and, without a terminal, the admin sign-in and the need for --yes. An update of\n" +
    "apps on this computer starts a stopped data server, which keeps running.\n" +
    "An app whose tables cannot follow its new version stays as it is, with every app in its\n" +
    "repository. The update names the reason, goes on with the other apps and exits 1.\n" +
    "\n" +
    "--to <commit> moves one repository, the platform's or the named apps', to a commit on its\n" +
    "branch or its upstream, such as the commit before a pull, and applies it as an update does.\n" +
    "A move that would drop commits no remote holds needs --drop-unpushed.\n" +
    "\n" +
    "--own-address or --shared-address moves the named apps' cloud web apps to that address after\n" +
    "the update, and --default-address returns them to the cloud's default, which follows the\n" +
    "custom domain. Links to the old address open the same page at the new one, and members sign\n" +
    "in once more there. A move to the shared address of an app that keeps offline copies in\n" +
    "members' browsers asks first, because other apps there can read the copies; --yes approves.\n" +
    "`starkeep install <app> --local` applies a folder as it is, without a pull.",
  async run(io, args) {
    const what = whatOf(args);
    if (what.cleanup) {
      const cleanup = await cleanUpOldFiles(io, { yes: flag(args, "yes") });
      io.event({ type: "result", ok: true, data: { cleanup } });
      return;
    }
    const to = stringFlag(args, "to") ?? null;
    const only = { local: flag(args, "local"), cloud: flag(args, "cloud") };
    const scope: Scope = only.local || only.cloud ? only : { local: true, cloud: true };
    const address = moveAddressOf(args, scope.cloud);
    if (address && what.names.length === 0) {
      throw usageError(`Name the apps to move with --${address}-address.`);
    }
    const appsAsked = what.apps || what.names.length > 0;
    // A single part checks its own needs before its first change.
    if (!flag(args, "after-platform-pull") && (what.platform || (what.bootstrap && appsAsked))) {
      await checkNeeds(io, what, scope);
    }
    const progress: Progress = { finished: [], rest: "" };
    let done: Finished | "continued";
    try {
      done = await runParts(io, args, what, scope, to, address, progress);
    } catch (err) {
      throw withProgress(err, progress);
    }
    if (done === "continued") return;
    const { data, refused } = done;
    if (refused.size > 0) {
      throw new CliError(
        done.changed ? `The update left out ${[...refused.keys()].join(", ")}.` : "No app changed.",
        EXIT_FAILED,
        "UPDATE_REFUSED",
        undefined,
        { ...data, refused: Object.fromEntries(refused) },
      );
    }
    io.event({ type: "result", ok: true, data });
  },
};

/** A finished update: the result's data, and the apps that could not follow their new version. */
interface Finished {
  data: Record<string, unknown>;
  refused: Map<string, string[]>;
  /** Whether any app changed. */
  changed: boolean;
}

/** The update's parts in order: the platform, or the bootstrap stack alone, and then the apps. */
async function runParts(
  io: Io,
  args: ParsedArgs,
  what: What,
  scope: Scope,
  to: string | null,
  address: MoveAddress | undefined,
  progress: Progress,
): Promise<Finished | "continued"> {
  const appsAsked = what.apps || what.names.length > 0;
  let platform: PlatformOutcome | undefined;
  let bootstrap: string | undefined;
  const beforeCloud = async () => {
    if (!appsAsked) return;
    if (scope.local) await ensureDataServer(io);
    await checkApps(io, args, what, scope, address, { pullFollows: false });
  };
  const bootstrapApplied = () => {
    progress.finished.push("the bootstrap stack");
    // The platform's checkout moved before this, and an app's repository did not.
    const rest = what.platform && to !== null ? movedArgs(args, headCommit(repoRoot())) : args;
    progress.rest = commandWithout(rest, ["bootstrap"]);
  };
  if (what.platform) {
    const done = await updatePlatform(io, args, what, scope, to, {
      beforePull: async () => {
        if (appsAsked) await checkApps(io, args, what, scope, address, { pullFollows: true });
      },
      beforeCloud,
      bootstrapApplied,
    });
    if (done === "continued") return done;
    platform = done;
  } else if (what.bootstrap) {
    await beforeCloud();
    bootstrap = await updateBootstrap(io, { apply: true, yes: flag(args, "yes") });
    if (bootstrap === "applied") bootstrapApplied();
  }
  // A pending bootstrap change holds back the cloud data server and Drive.
  // An app's cloud redeploy may need what the change grants, such as the
  // sign-in's callback address, and its local update waits for the cloud
  // (see the top of this file). The update then did not do all it was
  // asked, so it fails.
  if (platform?.bootstrap === "previewed") {
    throw new CliError(
      "The cloud data server and Drive updates were not applied. " +
        `Update the bootstrap first with \`${applyCommandOf(args)}\`.` +
        (appsAsked ? "\nThe update leaves the apps alone until then." : ""),
      EXIT_FAILED,
      "BOOTSTRAP_PENDING",
      undefined,
      { platform, ...(appsAsked ? { apps: "held" } : {}) },
    );
  }
  if (!appsAsked) return { data: { platform, bootstrap }, refused: new Map(), changed: false };
  if (platform) progress.finished.push("the platform");
  progress.rest = appsAloneCommand(args, what);
  const updated = await updateApps(io, args, what, scope, to, address, progress);
  const { toMove, refused, ...apps } = updated;
  const moved = address ? await moveApps(io, toMove.approved, address) : undefined;
  return {
    data: {
      platform,
      bootstrap,
      ...apps,
      ...(moved ? { moved } : {}),
      ...(toMove.declined.length > 0 ? { notMoved: toMove.declined } : {}),
    },
    refused,
    changed:
      apps.pulled.length > 0 ||
      apps.moved !== null ||
      (moved ?? []).length > 0 ||
      Object.values(apps.apps).some((o) => o.cloud === "updated" || o.local === "updated"),
  };
}

/** Where `--own-address` and its siblings move an app's cloud web app. */
type MoveAddress = "own" | "shared" | "default";

/** The apps a move takes, and the ones the person kept where they are. */
interface Moves {
  approved: string[];
  declined: string[];
}

/**
 * The apps in `appIds` whose move to the shared address needs a question: the
 * app keeps offline copies on its own address, and other apps on the shared
 * address can read the copies (APP-LIFE-312). This reads the manifest the
 * cloud runs and the one this update deploys (`requested`, or null for an app
 * the update holds back), so an update that adds the offline flag and moves the
 * app in one command asks too. `--default-address` asks when the default is the
 * shared address.
 */
function exposedMoves(
  targets: Target[],
  appIds: readonly string[],
  address: MoveAddress,
  requested: (t: Target) => FolderManifest | null,
): string[] {
  if (address === "own" || (address === "default" && consentAddress() === "own")) return [];
  const offline = (m: unknown) =>
    (m as { infraRequirements?: { offline?: { replica?: boolean } } } | null | undefined)
      ?.infraRequirements?.offline?.replica === true;
  return appIds.filter((appId) => {
    const target = targets.find((t) => t.appId === appId);
    if (!target?.cloud?.ownAddress) return false;
    const next = requested(target);
    return offline(target.cloud.manifest) || (next?.kind === "valid" && offline(next.manifest));
  });
}

/** Stop with status 3 when nobody can answer the question of a move of `exposed`. */
function requireMoveTerminal(io: Io, exposed: string[], yes: boolean): void {
  if (exposed.length === 0 || yes) return;
  requireTerminal(io, `Move ${exposed.join(", ")} to the shared address?`, "--yes");
}

/**
 * Ask before each move that {@link exposedMoves} names. An app the cloud's
 * registry does not show moves unasked, and the move's own check reports it.
 * Every question comes before the first change.
 */
async function askMoves(
  io: Io,
  targets: Target[],
  appIds: readonly string[],
  address: MoveAddress,
  yes: boolean,
  requested: (t: Target) => FolderManifest | null,
): Promise<Moves> {
  const exposed = exposedMoves(targets, appIds, address, requested);
  if (exposed.length === 0) return { approved: [...appIds], declined: [] };
  requireMoveTerminal(io, exposed, yes);
  const declined: string[] = [];
  for (const appId of exposed) {
    const target = targets.find((t) => t.appId === appId)!;
    const next = requested(target);
    const words = sharedAddressMoveConsent(
      (target.cloud?.manifest ?? {}) as ConsentManifest,
      next?.kind === "valid" ? next.manifest : {},
    );
    if (!io.json) {
      io.print();
      io.print(words);
    } else {
      io.event({ type: "prompt-needed", reason: "confirm", detail: words });
    }
    if (!(await io.confirm(`Move ${appId} to the shared address?`, { yes }))) {
      io.print(`Not moved: ${appId}.`);
      declined.push(appId);
    }
  }
  return { approved: appIds.filter((a) => !declined.includes(a)), declined };
}

/** Move each named app's cloud web app to `address` (APP-LIFE-292, APP-LIFE-302). */
async function moveApps(
  io: Io,
  appIds: readonly string[],
  address: MoveAddress,
): Promise<string[]> {
  const moved: string[] = [];
  for (const appId of appIds) {
    await runCloud(io, {
      name: "set-cloud-app-address",
      input: { appId, address },
      owner: `${appId} (address)`,
      lock: `app-${appId}`,
      command: `starkeep update ${appId} --cloud --${address}-address`,
    });
    moved.push(appId);
  }
  return moved;
}
