import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appClientServes } from "./app-client-adoption.js";
import { probeApp } from "./probe-app.js";

/** Every path the gate loads through `createRequire`. */
const loaded = vi.hoisted(() => [] as string[]);

vi.mock("node:module", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:module")>();
  return {
    ...actual,
    createRequire: (from: string | URL) => {
      const require = actual.createRequire(from);
      return Object.assign((id: string) => {
        loaded.push(id);
        return require(id);
      }, require);
    },
  };
});

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  loaded.splice(0);
});

/** A fresh directory that the test removes afterwards. */
function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "app-client-adoption-"));
  roots.push(root);
  return root;
}

/** An app directory with only a package.json. */
function appAt(dir: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "some-app", version: "1.0.0" }));
  return dir;
}

/** A published-looking app-client under `<dir>/node_modules`, exporting `exports`. */
function installAppClient(dir: string, version: string, exports: string[]): void {
  const pkg = join(dir, "node_modules", "@starkeep", "app-client");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({ name: "@starkeep/app-client", version, main: "./index.cjs" }),
  );
  writeFileSync(
    join(pkg, "index.cjs"),
    exports.map((name) => `exports.${name} = function ${name}() {};`).join("\n"),
  );
}

describe("appClientServes", () => {
  it("serves the browser key for an app whose app-client exports registerBrowserKey", () => {
    const app = appAt(join(tempRoot(), "app"));
    installAppClient(app, "0.16.0", ["createSessionRoutes", "registerBrowserKey"]);

    expect(appClientServes(app, "browserKey")).toEqual({ serves: true });
  });

  it("does not serve the browser key for an app whose app-client lacks the export, and names the version", () => {
    const app = appAt(join(tempRoot(), "app"));
    installAppClient(app, "0.12.0", ["createSessionRoutes"]);

    const result = appClientServes(app, "browserKey");
    expect(result.serves).toBe(false);
    if (result.serves) return;
    expect(result.reason).toContain("@starkeep/app-client 0.12.0");
    expect(result.reason).toContain("registerBrowserKey");
    expect(result.reason).toContain("STA-95");
  });

  it("does not serve the browser key for an app whose app-client fails to load, and says why", () => {
    const app = appAt(join(tempRoot(), "app"));
    installAppClient(app, "0.16.0", ["registerBrowserKey"]);
    writeFileSync(
      join(app, "node_modules", "@starkeep", "app-client", "index.cjs"),
      'throw new Error("broken build");',
    );

    const result = appClientServes(app, "browserKey");
    expect(result.serves).toBe(false);
    if (result.serves) return;
    expect(result.reason).toContain("@starkeep/app-client 0.16.0");
    expect(result.reason).toContain("failed to load (broken build)");
  });

  it("does not serve the browser key for an app that resolves no app-client", () => {
    const app = appAt(join(tempRoot(), "app"));

    const result = appClientServes(app, "browserKey");
    expect(result.serves).toBe(false);
    if (result.serves) return;
    expect(result.reason).toContain("resolves no @starkeep/app-client");
  });

  it("finds an app-client hoisted to a parent node_modules, as in a workspace", () => {
    const root = tempRoot();
    installAppClient(root, "0.16.0", ["registerBrowserKey"]);
    const app = appAt(join(root, "apps", "some-app"));

    expect(appClientServes(app, "browserKey")).toEqual({ serves: true });
  });

  it("serves every feature for Probe, which resolves core's workspace app-client", () => {
    // The workspace app-client may have no dist/ outside a build, so the gate
    // must not load it; Probe runs every step and fails if a feature broke.
    expect(appClientServes(probeApp.appDir, "browserKey")).toEqual({ serves: true });
    expect(loaded).toEqual([]);
  });
});
