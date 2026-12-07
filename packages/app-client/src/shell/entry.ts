/**
 * The shell service worker's script body, built as an IIFE into
 * `dist/shell/runtime.js`. `writeShellWorker` prepends the build's constants
 * as `self.__starkeepShell`; see `runtime.ts`.
 */
import { startShellWorker, type ShellConfig, type ShellWorkerScope } from "./runtime.js";

const scope = globalThis as unknown as ShellWorkerScope & { __starkeepShell?: ShellConfig };
if (!scope.__starkeepShell) {
  throw new Error("Starkeep shell worker: the script carries no build constants.");
}
startShellWorker(scope, scope.__starkeepShell);
