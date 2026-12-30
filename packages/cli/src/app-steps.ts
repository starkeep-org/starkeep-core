/**
 * Steps that install and update share: resolving an app reference, running
 * the approved dependency install, and registering the app locally.
 */
import { spawn } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { starkeepDir } from "@starkeep/app-client";
import {
  expandHome,
  readFolderManifest,
  type FolderManifest,
} from "@starkeep/admin-installer/app-discovery";
import {
  resolveInstallCommand,
  unattendedArgs,
  type CommandResolution,
  type CommandSource,
} from "@starkeep/admin-installer/approved-commands";
import { installLocalApp } from "@starkeep/admin-installer/local-app-install";
import { appParentDirs, appSource, scanApps } from "@starkeep/operator/apps";
import { patchConfig, readConfigSeeded } from "@starkeep/operator/config";
import { liveDaemon, PIDS_DIR } from "@starkeep/operator/daemons";
import { readDataServerState } from "@starkeep/operator/data-server-state";
import { localDataServerUp } from "@starkeep/operator/local-apps";
import { localDataServerUrlFromEnv } from "@starkeep/operator/urls";
import { startOne } from "./commands/services";
import { CliError, EXIT_FAILED } from "./errors";
import { openOperationLog, type Io } from "./io";

/** Whether a typed reference names a folder rather than an app id. */
export function isPathReference(ref: string): boolean {
  return ref.startsWith(".") || ref.startsWith("/") || ref.startsWith("~") || ref.includes("/");
}

export interface ResolvedApp {
  appId: string;
  appDir: string;
  folder: Extract<FolderManifest, { kind: "valid" }>;
}

/** Read and validate the manifest in `appDir`, or fail with the reason. */
export function validFolder(appDir: string): Extract<FolderManifest, { kind: "valid" }> {
  const folder = readFolderManifest(appDir);
  if (folder.kind === "missing") throw new CliError(`${appDir} holds no starkeep.manifest.json.`);
  if (folder.kind === "invalid") {
    throw new CliError(`The manifest in ${appDir} failed validation: ${folder.error}`);
  }
  return folder;
}

/**
 * Resolve an app id through the installed pin or the discovery folders, or a
 * path to the folder it names. Installing by path registers the folder with
 * discovery, so later commands accept the id.
 */
export async function resolveAppReference(io: Io, ref: string): Promise<ResolvedApp> {
  if (isPathReference(ref)) {
    const appDir = resolve(io.cwd, expandHome(ref));
    if (!existsSync(appDir) || !statSync(appDir).isDirectory()) {
      throw new CliError(`${appDir} is not a folder.`);
    }
    const folder = validFolder(appDir);
    registerFolder(io, appDir, folder.manifest.id);
    return { appId: folder.manifest.id, appDir, folder };
  }
  const source = await appSource(ref);
  if (source.kind === "not-found") {
    throw new CliError(
      `No app "${ref}" in the discovery folders. Add its folder with \`starkeep source add <dir>\`, or install it by path.`,
    );
  }
  if (source.kind === "pinned-missing") {
    throw new CliError(
      `${ref}'s source folder ${source.appDir} no longer holds a starkeep.manifest.json. Restore the folder first.`,
    );
  }
  const folder = validFolder(source.appDir);
  if (folder.manifest.id !== ref) {
    throw new CliError(`${source.appDir} now holds the app "${folder.manifest.id}", not "${ref}".`);
  }
  return { appId: ref, appDir: source.appDir, folder };
}

function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Add `appDir` to the discovery folders unless the scan already finds the app there. */
function registerFolder(io: Io, appDir: string, appId: string): void {
  readConfigSeeded();
  const found = scanApps().apps.find((a) => a.appId === appId);
  if (found && realOrSelf(found.appDir) === realOrSelf(appDir)) return;
  const dirs = appParentDirs();
  patchConfig({ appParentDirs: [...dirs, appDir] });
  io.event({ type: "progress", message: `Added ${appDir} to the discovery folders.` });
}

export async function requireDataServer(): Promise<void> {
  if (!(await localDataServerUp())) {
    throw new CliError(
      `The local data server at ${localDataServerUrlFromEnv()} is not answering. Run \`starkeep start data-server\`, then try again.`,
    );
  }
}

const DATA_SERVER = "local-data-server";

/** How long a data server that started, or that another terminal is starting, gets to answer. */
const ANSWER_WAIT_MS = 10_000;

/** Wait for the data server's answer. An upgrade of its data takes as long as it takes. */
async function dataServerAnswers(waitMs: number): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (await localDataServerUp()) return true;
    const upgrading =
      readDataServerState(starkeepDir())?.state === "upgrading" && liveDaemon(DATA_SERVER) !== null;
    if (!upgrading && Date.now() >= deadline) return false;
    await new Promise((next) => setTimeout(next, 250));
  }
}

/**
 * Start the local data server when it is stopped, and leave it running, as
 * `starkeep start data-server` does (LDS-1040). A server that another terminal
 * is starting gets time to answer first, so no second one starts beside it.
 */
export async function ensureDataServer(io: Io, waitMs = ANSWER_WAIT_MS): Promise<void> {
  if (await localDataServerUp()) return;
  if (liveDaemon(DATA_SERVER) !== null && (await dataServerAnswers(waitMs))) return;
  const log = join(PIDS_DIR, `${DATA_SERVER}.log`);
  const stopped = (why: string) =>
    new CliError(`${why}, so the update stopped. Its log: ${log}`, EXIT_FAILED, undefined, log);
  if (!(await startOne(io, DATA_SERVER))) throw stopped("The data server did not start");
  if (!(await dataServerAnswers(waitMs))) {
    throw stopped(`The data server at ${localDataServerUrlFromEnv()} does not answer`);
  }
  io.event({
    type: "progress",
    message:
      "The data server keeps running after this update. To stop it, run `starkeep stop data-server`.",
  });
}

export function installCommandFor(app: ResolvedApp): CommandResolution {
  return resolveInstallCommand(app.appDir, app.folder.raw as CommandSource);
}

/**
 * Run the approved dependency install, with its output in a log file. A
 * command off the approved list never runs: the consent words leave it to the
 * person, and starting the app refuses while a dependency is missing.
 */
export async function runDependencyInstall(
  io: Io,
  appId: string,
  install: CommandResolution,
): Promise<void> {
  if (install.kind === "skip") return;
  if (install.kind === "refused") {
    io.warn(
      `Install did not run \`${install.display}\`: ${install.reason} Run it yourself in ${install.cwd} before you start ${appId}.`,
    );
    return;
  }
  const log = openOperationLog(`install-deps-${appId}`);
  io.event({
    type: "progress",
    message: `Installing dependencies (${install.display} in ${install.cwd})…`,
  });
  log.write(`$ ${install.display}  (in ${install.cwd})`);
  const code = await new Promise<number | null>((done) => {
    const child = spawn(install.command, unattendedArgs(install.command, install.args), {
      cwd: install.cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const onData = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      log.write(text);
      for (const line of text.split("\n")) if (line.trim()) io.event({ type: "log", line });
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (err) => {
      log.write(`Could not run ${install.command}: ${err.message}`);
      done(null);
    });
    child.on("close", (c) => done(c));
  });
  if (code !== 0) {
    throw new CliError(
      `The dependency install failed (${install.display} exited ${code ?? "without a code"}). See ${log.path}.`,
      1,
      "INSTALL_FAILED",
      log.path,
    );
  }
}

/** Register the app with the local data server and write its credentials file. */
export async function registerLocally(app: ResolvedApp): Promise<string> {
  const result = await installLocalApp({
    manifest: app.folder.raw,
    sourceDir: app.appDir,
    dataServerUrl: localDataServerUrlFromEnv(),
  });
  if (!result.ok) {
    const details = result.details?.length ? `\n  - ${result.details.join("\n  - ")}` : "";
    throw new CliError(`${result.error}${details}`);
  }
  return result.secretPath;
}
