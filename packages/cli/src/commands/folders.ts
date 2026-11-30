/**
 * The `folder` commands: the folders the local data server watches, as
 * admin-web's Local folders dialog manages them. The data server keeps the
 * list and does the work; these commands call its `/watches` routes.
 */
import { resolve } from "node:path";
import { expandHome } from "@starkeep/admin-installer/app-discovery";
import { localDataServerUrlFromEnv } from "@starkeep/operator/urls";
import { requireDataServer } from "../app-steps";
import type { Command, ParsedArgs } from "../command";
import { CliError, usageError } from "../errors";
import type { Io } from "../io";

/** One watched folder, as the data server's `GET /watches` reports it. */
interface WatchedFolder {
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

/**
 * How long `folder add` waits. The data server answers once every file in the
 * folder joined the library, which can take minutes, and it keeps adding them
 * after the command returns.
 */
const ADD_WAIT_MS = 10_000;

/** One call to the data server's watch routes. A refusal comes back with its reason. */
async function watchRoute<T>(
  method: "GET" | "POST" | "DELETE",
  path: string,
  options: { body?: unknown; signal?: AbortSignal } = {},
): Promise<{ ok: true; body: T } | { ok: false; error: string }> {
  const res = await fetch(`${localDataServerUrlFromEnv()}/watches${path}`, {
    method,
    ...(options.body === undefined
      ? {}
      : {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(options.body),
        }),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (res.ok) return { ok: true, body: (await res.json()) as T };
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  return { ok: false, error: body.error ?? `the data server answered ${res.status}` };
}

async function watchedFolders(): Promise<WatchedFolder[]> {
  const answer = await watchRoute<{ watches: WatchedFolder[] }>("GET", "");
  if (!answer.ok) throw new CliError(`Could not read the watched folders: ${answer.error}`);
  return answer.body.watches;
}

/** The full path of the one folder the command names. */
function folderArgument(io: Io, args: ParsedArgs, verb: string): string {
  if (args.positionals.length !== 1) {
    throw usageError(`Name one folder: starkeep folder ${verb} <dir>`);
  }
  return resolve(io.cwd, expandHome(args.positionals[0]!));
}

/** Admin-web keeps a path as it was typed there, such as with a closing slash. */
function isAt(folder: WatchedFolder, path: string): boolean {
  return resolve(expandHome(folder.directoryPath)) === path;
}

const files = (n: number) => (n === 1 ? "1 file" : `${n} files`);

/** The files a folder does not hold as it promises, in the dialog's words. */
function exceptionLines(folder: WatchedFolder): string[] {
  const { possiblyLost, excluded, evicted } = folder;
  return [
    ...(folder.error ? [`  ${folder.error}`] : []),
    ...(possiblyLost.length > 0
      ? [
          `  ${files(possiblyLost.length)} may be lost. These left the folder before the cloud was confirmed to hold`,
          "  them, so Starkeep may have no copy. Put the file back, or delete the item from Drive's Trash.",
          ...possiblyLost.map((p) => `    ${p}`),
        ]
      : []),
    ...(excluded.length > 0
      ? [
          `  ${files(excluded.length)} left out on purpose. These are in the folder and you deleted them from the`,
          "  library, so Starkeep leaves them alone. Admin's Local folders dialog can add one back.",
          ...excluded.map((p) => `    ${p}`),
        ]
      : []),
    ...(evicted.length > 0
      ? [
          `  ${files(evicted.length)} left the folder and ${evicted.length === 1 ? "is" : "are"} kept in the cloud.`,
        ]
      : []),
  ];
}

export const folderAddCommand: Command = {
  name: "folder add",
  summary: "Watch a folder, so its files join the library",
  usage: "<dir>",
  lane: "none",
  flags: {},
  details:
    "Every file in the folder and its subfolders joins the library, and the data server picks up\n" +
    "new and changed files as they appear. Starkeep links to the files, so they stay where they are.\n" +
    "A large folder keeps adding its files after the command returns; `starkeep folder list` shows\n" +
    "the progress.",
  async run(io, args) {
    const path = folderArgument(io, args, "add");
    await requireDataServer();
    io.event({ type: "progress", message: `Adding ${path}…` });
    // Test seam: a shorter wait than ten seconds.
    const waitMs = Number(process.env.STARKEEP_FOLDER_ADD_WAIT_MS) || ADD_WAIT_MS;
    let folder: WatchedFolder | undefined;
    try {
      const answer = await watchRoute<{ watch: WatchedFolder }>("POST", "", {
        body: { directoryPath: path },
        signal: AbortSignal.timeout(waitMs),
      });
      if (!answer.ok) throw new CliError(`Could not add ${path}: ${answer.error}`);
      folder = answer.body.watch;
    } catch (err) {
      if ((err as Error).name !== "TimeoutError") throw err;
      // The data server goes on with a folder it accepted, whoever waits.
      folder = (await watchedFolders()).find((f) => isAt(f, path));
      if (!folder) throw new CliError(`Could not add ${path}: the data server did not answer.`);
      if (folder.state === "error") {
        throw new CliError(`Could not add ${path}: ${folder.error ?? "it could not be read"}`);
      }
    }
    io.event({
      type: "progress",
      message:
        folder.state === "scanning"
          ? `Starkeep is still adding the files in ${path}. \`starkeep folder list\` shows the progress.`
          : `Watching ${path}: ${folder.syncedFiles}/${folder.totalFiles} files.`,
    });
    io.event({ type: "result", ok: true, data: { folder } });
  },
};

export const folderListCommand: Command = {
  name: "folder list",
  summary: "List the watched folders with their state and file counts",
  usage: "",
  lane: "none",
  flags: {},
  details:
    "The FILES column counts the files in the library and the files in the folder. A folder that\n" +
    "does not hold every file it should names the files and what to do about them.",
  async run(io, args) {
    if (args.positionals.length > 0) throw usageError("folder list takes no folder");
    await requireDataServer();
    const folders = await watchedFolders();
    if (io.json) {
      io.event({ type: "result", ok: true, data: { folders } });
      return;
    }
    if (folders.length === 0) {
      io.print("No folders are watched yet. Add one with `starkeep folder add <dir>`.");
      return;
    }
    const pathWidth = Math.max(6, ...folders.map((f) => f.directoryPath.length)) + 2;
    const stateWidth = Math.max(5, ...folders.map((f) => f.state.length)) + 2;
    io.print(`${"FOLDER".padEnd(pathWidth)}${"STATE".padEnd(stateWidth)}FILES`);
    for (const f of folders) {
      io.print(
        `${f.directoryPath.padEnd(pathWidth)}${f.state.padEnd(stateWidth)}${f.syncedFiles}/${f.totalFiles}`,
      );
      for (const line of exceptionLines(f)) io.print(line);
    }
  },
};

export const folderRemoveCommand: Command = {
  name: "folder remove",
  summary: "Stop watching a folder, keeping its files in the library",
  usage: "<dir>",
  lane: "none",
  flags: {},
  details:
    "The folder's files stay in the library and on disk. A file that joins the folder afterward\n" +
    "does not join the library.",
  async run(io, args) {
    const path = folderArgument(io, args, "remove");
    await requireDataServer();
    const folder = (await watchedFolders()).find((f) => isAt(f, path));
    if (!folder) throw new CliError(`${path} is not a watched folder.`);
    const answer = await watchRoute("DELETE", `/${folder.id}`);
    if (!answer.ok) throw new CliError(`Could not remove ${path}: ${answer.error}`);
    io.event({
      type: "progress",
      message: `Stopped watching ${path}. Its files stay in the library and on disk.`,
    });
    io.event({ type: "result", ok: true, data: { removed: path } });
  },
};

export const FOLDER_COMMANDS: Command[] = [
  folderAddCommand,
  folderListCommand,
  folderRemoveCommand,
];
