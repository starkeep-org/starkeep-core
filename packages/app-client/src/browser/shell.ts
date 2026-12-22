/**
 * `registerShellWorker`: the page's half of the shell service worker (STA-95),
 * exported from `@starkeep/app-client/browser`.
 *
 * The worker serves the app's pages with no network (`src/shell/runtime.ts`),
 * which is only useful when the browser also keeps the offline copy. A window
 * that refuses storage, as a private window may, gets no worker, and loses
 * one it had, so the app never opens offline without its data (SYNC-072).
 */

import { watchLeaving, whenStaying } from "./leaving.js";

export interface RegisterShellWorkerOptions {
  /**
   * The app's mount prefix, e.g. `/apps/notes`, or `""` when the app owns its
   * origin. The worker script is `<basePath>/shell-worker.js` and its scope is
   * `<basePath>/`.
   */
  basePath: string;
}

/**
 * Register the app's shell worker when the browser offers storage, and
 * unregister it otherwise. The page reloads when the worker says the app
 * moved to another address, so the worker can serve the moving page (F4),
 * unless the browser is leaving the page (`leaving.ts`). Resolves with the
 * registration, or `null` when no worker runs: no service worker support,
 * refused storage, or a failed registration, as during local development
 * without the built script.
 */
export async function registerShellWorker(
  opts: RegisterShellWorkerOptions,
): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  const base = opts.basePath.replace(/\/+$/, "");
  const scope = `${base}/`;
  const container = navigator.serviceWorker;
  watchLeaving();
  let storage = false;
  try {
    await navigator.storage.getDirectory();
    storage = true;
  } catch {
    storage = false;
  }
  try {
    if (!storage) {
      const existing = await container.getRegistration(scope);
      // `getRegistration` answers the closest enclosing scope; leave another app's alone.
      if (existing && new URL(existing.scope).pathname === scope) await existing.unregister();
      return null;
    }
    // The page hears the move twice when its own question and the worker's
    // message cross, and a second reload would cancel the first.
    let reloading = false;
    container.addEventListener("message", (event: MessageEvent) => {
      const message = event.data as { type?: unknown } | null;
      if (message?.type !== "starkeep-moved" || reloading) return;
      reloading = true;
      whenStaying(() => location.reload());
    });
    // A page that loaded while the worker learned of the move missed its message.
    container.controller?.postMessage({ type: "starkeep-moved?" });
    return await container.register(`${base}/shell-worker.js`, { scope });
  } catch {
    return null;
  }
}
