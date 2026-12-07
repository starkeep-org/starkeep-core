/**
 * `registerShellWorker`: the page's half of the shell service worker (STA-95),
 * exported from `@starkeep/app-client/browser`.
 *
 * The worker serves the app's pages with no network (`src/shell/runtime.ts`),
 * which is only useful when the browser also keeps the offline copy. A window
 * that refuses storage, as a private window may, gets no worker, and loses
 * one it had, so the app never opens offline without its data (SYNC-072).
 */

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
 * unregister it otherwise. Resolves with the registration, or `null` when no
 * worker runs: no service worker support, refused storage, or a failed
 * registration, as during local development without the built script.
 */
export async function registerShellWorker(
  opts: RegisterShellWorkerOptions,
): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  const base = opts.basePath.replace(/\/+$/, "");
  const scope = `${base}/`;
  const container = navigator.serviceWorker;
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
    return await container.register(`${base}/shell-worker.js`, { scope });
  } catch {
    return null;
  }
}
