/**
 * @vitest-environment jsdom
 *
 * The terminal installs print their consent words from consent-text.ts, and
 * Admin's consent dialog renders the same words with markup. This test holds
 * the cloud web install's dialog to those functions, so a wording change in
 * either place fails here rather than letting the two installs ask for
 * approval in different words. The local dialog leaves out every cloud-only
 * permission, as the terminal's local install does (F13a).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { ConsentDialog } from "../src/components/ConsentDialog";
import {
  accessLead,
  dependencyConsent,
  jobsConsent,
  libraryViewsConsent,
  offlineConsent,
  publicSharingConsent,
  publicSiteConsent,
  groupsConsent,
  sharedDataConsent,
  type ConsentAddress,
  type DependencyPlan,
  type LocalAppEntry,
} from "../src/lib/app-types";

vi.mock("@/lib/operator-session", () => ({ operatorSessionIfSignedIn: async () => null }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function entry(infraRequirements: LocalAppEntry["manifest"]["infraRequirements"]): LocalAppEntry {
  return {
    appId: "notes",
    sourceDir: "/apps/notes",
    configuredDir: "/apps",
    status: "not_installed",
    manifest: { id: "notes", name: "Notes", infraRequirements },
  };
}

/** The dialog's text with whitespace collapsed, once the dependency plan loads. */
async function dialogText(
  app: LocalAppEntry,
  plan: DependencyPlan,
  where: { surface: "local" } | { surface: "web"; address: ConsentAddress } = {
    surface: "web",
    address: "own",
  },
): Promise<string> {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url === `/api/apps/${app.appId}/dependencies`
        ? Response.json(plan)
        : Response.json({ error: "not here" }, { status: 404 }),
    ),
  );
  render(
    <ConsentDialog
      entry={app}
      surface={where.surface}
      {...(where.surface === "web" ? { address: where.address } : {})}
      onApprove={() => {}}
      onCancel={() => {}}
    />,
  );
  await screen.findByRole("button", { name: "Approve & Install" });
  if (plan.kind !== "skip") await screen.findByText(plan.display);
  return document.body.textContent!.replace(/\s+/g, " ");
}

const offlineReady: LocalAppEntry["manifest"]["infraRequirements"] = {
  fileAccess: [{ types: ["image/jpeg"], access: "read", rationale: "photos" }],
  offline: { replica: true },
};
const skip: DependencyPlan = { kind: "skip", reason: "none" };
const libraryViews = {
  consent: { library: "photos", extras: "captions and albums" },
  labelKeys: ["album"],
  tables: [
    { name: "albums", columns: ["album_id", "title"], onlyWhere: { deleted: false } },
    { name: "image_enriched", columns: ["record_id", "caption"], recordColumn: "record_id" },
  ],
};

describe("the consent dialog and the terminal install say the same words", () => {
  // APP-LIFE-297
  it.each<[ConsentAddress, boolean]>([
    ["own", false],
    ["shared", true],
  ])("for an offline copy on the %s address", async (address, sharedLine) => {
    const app = entry(offlineReady);
    const text = await dialogText(app, skip, { surface: "web", address });
    expect(text).toContain("Offline copy");
    for (const line of offlineConsent(app.manifest, address)) expect(text).toContain(line);
    expect(text.includes("Other apps on the shared address can read this copy.")).toBe(sharedLine);
  });

  // APP-LIFE-1254
  it.each<ConsentAddress>(["own", "shared"])(
    "for copies of shared tables on the %s address",
    async (address) => {
      const table = { name: "games", changeBy: "everyone" as const, offline: true, columns: [] };
      const app = entry({ offline: { replica: true }, appSharedData: { tables: [table] } });
      const text = await dialogText(app, skip, { surface: "web", address });
      const lines = offlineConsent(app.manifest, address);
      expect(lines).toHaveLength(address === "shared" ? 2 : 1);
      for (const line of lines) expect(text).toContain(line);
    },
  );

  it.each<[string, LocalAppEntry["manifest"]["infraRequirements"], DependencyPlan]>([
    ["no file grants and no dependency install", {}, { kind: "skip", reason: "none" }],
    [
      "file grants, public links and a dependency install",
      {
        fileAccess: [{ types: ["image/jpeg"], access: "readwrite", rationale: "photos" }],
        publicSharing: true,
      },
      { kind: "run", display: "pnpm install --frozen-lockfile", cwd: "/apps/notes" },
    ],
    [
      "background jobs",
      {
        jobs: [
          { name: "sync", mode: "readwrite", description: "Pulls new workouts." },
          { name: "digest", mode: "read", description: "Mails a weekly summary." },
        ],
      },
      { kind: "skip", reason: "none" },
    ],
    ["views of a library", { libraryViews }, { kind: "skip", reason: "none" }],
    [
      "views of a library with files",
      {
        libraryViews,
        fileAccess: [{ types: ["image/png", "video/mp4"], access: "read", rationale: "photos" }],
      },
      { kind: "skip", reason: "none" },
    ],
    [
      "app shared data",
      {
        appSharedData: {
          tables: [
            { name: "results", changeBy: "author" },
            { name: "todos", changeBy: "everyone" },
            { name: "tasks", changeBy: "everyone", in: "groups" },
          ],
          files: "everyone",
        },
      },
      { kind: "skip", reason: "none" },
    ],
    ["a public website", { publicSite: { bundleDir: "site" } }, { kind: "skip", reason: "none" }],
    [
      "a public website with its sandbox off",
      { publicSite: { bundleDir: "site", sandbox: false } },
      { kind: "skip", reason: "none" },
    ],
    [
      "the User-Data-Owner and a refused dependency install",
      { fileAccessAll: true },
      {
        kind: "refused",
        display: "pnpm install",
        cwd: "/apps",
        reason: "/apps/notes/pnpm-workspace.yaml hides the app. Delete it.",
      },
    ],
  ])("for %s", async (_case, infraRequirements, plan) => {
    const app = entry(infraRequirements);
    const text = await dialogText(app, plan);
    expect(text).toContain(accessLead(app.manifest));
    const links = publicSharingConsent(app.manifest);
    if (links) expect(text).toContain(links);
    for (const line of jobsConsent(app.manifest)) expect(text).toContain(line);
    for (const line of libraryViewsConsent(app.manifest)) expect(text).toContain(line);
    for (const line of sharedDataConsent(app.manifest)) expect(text).toContain(line);
    for (const line of groupsConsent(app.manifest)) expect(text).toContain(line);
    expect(text.includes("Shared in groups")).toBe(groupsConsent(app.manifest).length > 0);
    const site = publicSiteConsent(app.manifest);
    if (site) expect(text).toContain(site);
    const dependencies = dependencyConsent(plan);
    if (dependencies) expect(text).toContain(dependencies);
  });
});

// ACCESS-607
describe("the dialog of a cloud update that adds to the views of a library", () => {
  const line =
    "People who already view another person's photos in Notes will also see what this version adds.";
  const before = { manifest: entry({ libraryViews: { ...libraryViews, labelKeys: [] } }).manifest };
  const without = entry({}).manifest;

  it.each([
    ["the addition", before, true],
    ["nothing without an addition", { manifest: entry({ libraryViews }).manifest }, false],
    // ACCESS-645
    ["of old views after a version without a list", { manifest: without, hasViews: true }, true],
    ["nothing when no old view remains", { manifest: without, hasViews: false }, false],
    ["nothing on a first install", null, false],
  ] as const)("tells the operator %s", async (_case, deployed, says) => {
    const app = entry({ libraryViews });
    render(
      <ConsentDialog
        entry={app}
        surface="web"
        deployed={deployed}
        onApprove={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(await screen.findByText("Library views")).toBeTruthy();
    expect(screen.queryByText(line) !== null).toBe(says);
  });
});

// APP-LIFE-019, SITES-023
describe("the local install's dialog", () => {
  it("shows no views of a library", async () => {
    const app = entry({ libraryViews });
    const text = await dialogText(app, skip, { surface: "local" });
    expect(text).toContain(accessLead(app.manifest));
    expect(text).not.toContain("Library views");
    expect(text).not.toContain("captions and albums");
  });

  it("shows no public website, background jobs or offline copy", async () => {
    const app = entry({
      ...offlineReady,
      publicSite: { bundleDir: "site" },
      jobs: [{ name: "digest", mode: "read", description: "Mails a weekly summary." }],
    });
    const text = await dialogText(app, skip, { surface: "local" });
    expect(text).toContain(accessLead(app.manifest));
    expect(text).not.toContain("Public website");
    expect(text).not.toContain("Background jobs");
    expect(text).not.toContain("Offline copy");
    expect(text).not.toContain("Mails a weekly summary.");
  });
});
