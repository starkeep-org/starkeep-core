/**
 * `registerShellWorker` (STA-95): a worker only where the browser keeps the
 * copy (SYNC-072), against stubbed browser objects.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerShellWorker } from "../src/browser/index.js";

function stubBrowser(opts: { storage: boolean; existingScope?: string; registerFails?: boolean }) {
  const registration = {
    scope: "https://cloud.test/apps/notes/",
    unregister: vi.fn(async () => true),
  };
  const existing = opts.existingScope
    ? { scope: opts.existingScope, unregister: vi.fn(async () => true) }
    : undefined;
  const serviceWorker = {
    register: vi.fn(async () => {
      if (opts.registerFails) throw new TypeError("script 404");
      return registration;
    }),
    getRegistration: vi.fn(async () => existing),
    addEventListener: vi.fn(),
  };
  vi.stubGlobal("navigator", {
    serviceWorker,
    storage: {
      getDirectory: opts.storage
        ? async () => ({})
        : async () => {
            throw new DOMException("refused", "SecurityError");
          },
    },
  });
  return { serviceWorker, registration, existing };
}

afterEach(() => vi.unstubAllGlobals());

describe("registerShellWorker", () => {
  it("registers the app's worker for its mount when the browser offers storage", async () => {
    const { serviceWorker, registration } = stubBrowser({ storage: true });
    await expect(registerShellWorker({ basePath: "/apps/notes/" })).resolves.toBe(registration);
    expect(serviceWorker.register).toHaveBeenCalledWith("/apps/notes/shell-worker.js", {
      scope: "/apps/notes/",
    });
  });

  it("reloads the page when the worker says the app moved, and on no other message (APP-LIFE-316)", async () => {
    const { serviceWorker } = stubBrowser({ storage: true });
    const reload = vi.fn();
    vi.stubGlobal("location", { reload });
    await registerShellWorker({ basePath: "/apps/notes" });
    expect(serviceWorker.addEventListener).toHaveBeenCalledWith("message", expect.any(Function));
    const listener = serviceWorker.addEventListener.mock.calls[0]![1] as (e: unknown) => void;
    listener({ data: { type: "other" } });
    listener({ data: null });
    expect(reload).not.toHaveBeenCalled();
    listener({ data: { type: "starkeep-moved" } });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reloads once when the worker's answer to the page and its message to every page both arrive (STA-294)", async () => {
    const { serviceWorker } = stubBrowser({ storage: true });
    const reload = vi.fn();
    vi.stubGlobal("location", { reload });
    await registerShellWorker({ basePath: "/apps/notes" });
    const listener = serviceWorker.addEventListener.mock.calls[0]![1] as (e: unknown) => void;
    listener({ data: { type: "starkeep-moved" } });
    listener({ data: { type: "starkeep-moved" } });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("does not reload over the navigation of a page the browser is leaving, and reloads when the page is still there after ten seconds (APP-LIFE-316)", async () => {
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const page = new EventTarget();
      vi.stubGlobal("window", page);
      const { serviceWorker } = stubBrowser({ storage: true });
      const reload = vi.fn();
      vi.stubGlobal("location", { reload });
      // A module of its own, which starts to listen on this test's window.
      const { registerShellWorker: register } = await import("../src/browser/index.js");
      await register({ basePath: "/apps/notes" });
      const listener = serviceWorker.addEventListener.mock.calls[0]![1] as (e: unknown) => void;
      page.dispatchEvent(new Event("beforeunload"));
      listener({ data: { type: "starkeep-moved" } });
      await vi.advanceTimersByTimeAsync(9_900);
      expect(reload).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("registers at the origin's root for an app on its own address", async () => {
    const { serviceWorker } = stubBrowser({ storage: true });
    await registerShellWorker({ basePath: "" });
    expect(serviceWorker.register).toHaveBeenCalledWith("/shell-worker.js", { scope: "/" });
  });

  it("registers nothing and removes the app's worker when the browser refuses storage (SYNC-072)", async () => {
    const { serviceWorker, existing } = stubBrowser({
      storage: false,
      existingScope: "https://cloud.test/apps/notes/",
    });
    await expect(registerShellWorker({ basePath: "/apps/notes" })).resolves.toBeNull();
    expect(serviceWorker.register).not.toHaveBeenCalled();
    expect(serviceWorker.getRegistration).toHaveBeenCalledWith("/apps/notes/");
    expect(existing!.unregister).toHaveBeenCalledTimes(1);
  });

  it("leaves a worker of an enclosing scope alone", async () => {
    const { existing } = stubBrowser({ storage: false, existingScope: "https://cloud.test/" });
    await registerShellWorker({ basePath: "/apps/notes" });
    expect(existing!.unregister).not.toHaveBeenCalled();
  });

  it("resolves quietly when the registration fails or the browser has no service workers", async () => {
    stubBrowser({ storage: true, registerFails: true });
    await expect(registerShellWorker({ basePath: "/apps/notes" })).resolves.toBeNull();
    vi.stubGlobal("navigator", { storage: { getDirectory: async () => ({}) } });
    await expect(registerShellWorker({ basePath: "/apps/notes" })).resolves.toBeNull();
  });
});
