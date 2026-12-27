/**
 * @vitest-environment jsdom
 *
 * The cloud apps on the dashboard: one tile per surface an app's manifest
 * offers, what each tile says is installed, and which surface each of its
 * actions asks the installer for.
 *
 * The registry reports two surfaces per app, the cloud web app and the mobile
 * app. Each tile reads only its own column and installs only its own surface,
 * and the install route turns the surface into the installer's `--web` or
 * `--mobile` flag (`install-stream.test.ts`). The Cognito exchange and the
 * install stream are mocked; the section's own logic is real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { LocalAppEntry } from "../src/lib/app-types";
import { NOT_SIGNED_IN } from "../src/lib/admin-session-client";

const installs = vi.hoisted(() => [] as Array<{ url: string; body: Record<string, unknown> }>);
/** How the mocked install stream ends, or null for a run that never settles. */
const stream = vi.hoisted(() => ({ outcome: null as unknown }));

/** What the cloud config adds, such as a custom domain (STA-95). */
const cloudConfig = vi.hoisted(() => ({ extra: {} as Record<string, unknown> }));

vi.mock("@/lib/cloud-config", () => ({
  readCloudConfig: async () => ({
    region: "us-east-2",
    publicBaseUrl: "https://d1.cloudfront.net",
    cognitoConfig: {},
    ...cloudConfig.extra,
  }),
}));

vi.mock("@/lib/admin-session-client", async (original) => ({
  ...(await original<typeof import("../src/lib/admin-session-client")>()),
  readAdminSession: async () => ({
    signedIn: true,
    email: "admin@example.com",
    sub: "sub-admin",
    expiresAt: null,
    browserSignIn: { available: true },
  }),
}));

vi.mock("@/lib/install-stream-client", () => ({
  runInstallStream: async (url: string, body: Record<string, unknown>) => {
    installs.push({ url, body });
    // By default it never settles: the dialog stays open on a running install.
    return stream.outcome ?? new Promise(() => {});
  },
}));

const { CloudAppsSection } = await import("../src/components/CloudAppsSection");
const { AppUpdateProvider } = await import("../src/components/AppUpdate");

/** The section inside the update flow the Dashboard provides. */
function section(apps: LocalAppEntry[], refreshApps: () => void = () => {}) {
  return (
    <AppUpdateProvider cloudAdministered signedIn refreshApps={refreshApps}>
      <CloudAppsSection apps={apps} />
    </AppUpdateProvider>
  );
}

/** What the registry answers for each app id. */
let registry: Array<{
  appId: string;
  webApp: boolean;
  mobileApp: boolean;
  name?: string | null;
  version?: string;
  manifest?: unknown;
  ownAddress?: string | null;
  hasViews?: boolean;
}>;

/** What `GET /api/apps/photos/dependencies` answers. */
const PHOTOS_DEPS = { kind: "run", display: "pnpm install --frozen-lockfile", cwd: "/apps/photos" };

beforeEach(() => {
  installs.length = 0;
  stream.outcome = null;
  registry = [];
  cloudConfig.extra = {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url === "/api/apps/cloud/list") return Response.json({ apps: registry });
      if (url === "/api/apps/photos/dependencies") return Response.json(PHOTOS_DEPS);
      return Response.json({ error: `unexpected ${url}` }, { status: 404 });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function app(appId: string, name: string, offers: { web: boolean; mobile: boolean }) {
  return {
    appId,
    sourceDir: `/apps/${appId}`,
    status: "not_installed",
    manifest: {
      name,
      version: "0.1.0",
      targets: ["local", "cloud"],
      infraRequirements: { compute: { enabled: offers.web } },
      ...(offers.mobile
        ? {
            mobile: {
              android: {
                package: `app.starkeep.${appId}`,
                signingCertSha256: ["a".repeat(64)],
                callbackScheme: `starkeep-${appId}`,
              },
            },
          }
        : {}),
    },
  } as LocalAppEntry;
}

const PHOTOS = app("photos", "Photos", { web: true, mobile: true });
const RECIPES = app("recipes", "Recipes", { web: true, mobile: false });
const NOTES = app("notes", "Notes", { web: true, mobile: false });

/** The tile named `name`. */
async function tile(name: string): Promise<HTMLElement> {
  const heading = await screen.findByText(name, { selector: "[data-slot=card-title] > span" });
  return heading.closest("[data-slot=card]") as HTMLElement;
}

/** Approves the open consent dialog, whichever surface it installs. */
async function approve(): Promise<void> {
  await userEvent
    .setup()
    .click(await screen.findByRole("button", { name: /^Approve & (Install|Register)$/ }));
}

/** The tile names on screen, in order. */
function tileNames(): string[] {
  return Array.from(document.querySelectorAll("[data-slot=card-title] > span:first-child")).map(
    (el) => el.textContent ?? "",
  );
}

async function renderWith(
  rows: typeof registry,
  apps: LocalAppEntry[] = [PHOTOS, RECIPES],
  refreshApps: () => void = () => {},
) {
  registry = rows;
  render(section(apps, refreshApps));
  // The registry read is what turns "Not installed" into its answer.
  await vi.waitFor(() =>
    expect(fetch).toHaveBeenCalledWith("/api/apps/cloud/list", expect.anything()),
  );
}

/** The labels in the tile's "More actions" menu, or none when it has no menu. */
async function menuLabels(name: string): Promise<string[]> {
  const trigger = within(await tile(name)).queryByRole("button", {
    name: `More actions for ${name}`,
  });
  if (!trigger) return [];
  await userEvent.setup().click(trigger);
  const items = await screen.findAllByRole("menuitem");
  const labels = items.map((item) => item.textContent ?? "");
  await userEvent.setup().keyboard("{Escape}");
  return labels;
}

/** Choose `label` from the tile's "More actions" menu. */
async function chooseFromMenu(name: string, label: string) {
  const user = userEvent.setup();
  await user.click(
    within(await tile(name)).getByRole("button", { name: `More actions for ${name}` }),
  );
  await user.click(await screen.findByRole("menuitem", { name: label }));
}

describe("tiles", () => {
  it("gives an app with compute and an Android build a web tile and a mobile tile", async () => {
    await renderWith([]);
    await tile("Photos Mobile");
    expect(tileNames()).toEqual(["Photos", "Photos Mobile", "Recipes"]);
  });

  it("gives an app with an Android build and no compute only a mobile tile", async () => {
    await renderWith([], [app("photos", "Photos", { web: false, mobile: true })]);
    await tile("Photos Mobile");
    expect(tileNames()).toEqual(["Photos Mobile"]);
  });

  it("describes the mobile tile as the mobile app, and the web tile with the manifest's description", async () => {
    const described = {
      ...PHOTOS,
      manifest: { ...PHOTOS.manifest, description: "Your photos." },
    } as LocalAppEntry;
    await renderWith([], [described]);
    expect(within(await tile("Photos")).getByText("Your photos.")).toBeTruthy();
    expect(
      within(await tile("Photos Mobile")).getByText(
        "The Photos mobile app can sign in and sync with this cloud.",
      ),
    ).toBeTruthy();
  });
});

describe("badges", () => {
  it.each([
    [{ webApp: false, mobileApp: false }, "Not installed", "Not registered"],
    [{ webApp: true, mobileApp: false }, "Installed", "Not registered"],
    [{ webApp: false, mobileApp: true }, "Not installed", "Registered"],
    [{ webApp: true, mobileApp: true }, "Installed", "Registered"],
  ])("reads each tile's own registry column for %j", async (row, web, mobile) => {
    await renderWith([{ appId: "photos", ...row }]);
    await vi.waitFor(async () => {
      expect(within(await tile("Photos")).getByText(web)).toBeTruthy();
      expect(within(await tile("Photos Mobile")).getByText(mobile)).toBeTruthy();
    });
  });

  it("reads an app the registry does not list as neither installed nor registered", async () => {
    await renderWith([]);
    expect(within(await tile("Photos")).getByText("Not installed")).toBeTruthy();
    expect(within(await tile("Photos Mobile")).getByText("Not registered")).toBeTruthy();
  });
});

describe("a cloud registry that cannot be read", () => {
  // STA-162: the web tile reads Not installed while the registry is unread.
  it.fails(
    "says the web tile's cloud status is unknown, and offers a sign-in that shows it (APP-LIFE-109)",
    async () => {
      // A signed-out session, and a signed-in account without cloud operator rights.
      const answers = [
        () => Response.json({ code: NOT_SIGNED_IN, error: "Not signed in" }, { status: 401 }),
        () => Response.json({ error: "AccessDenied: not a cloud operator" }, { status: 403 }),
      ];
      const seen: string[] = [];
      for (const answer of answers) {
        vi.stubGlobal(
          "fetch",
          vi.fn(async (url: string) =>
            url === "/api/apps/cloud/list"
              ? answer()
              : Response.json({ error: `unexpected ${url}` }, { status: 404 }),
          ),
        );
        render(section([PHOTOS]));
        await vi.waitFor(() =>
          expect(fetch).toHaveBeenCalledWith("/api/apps/cloud/list", expect.anything()),
        );
        const web = await tile("Photos");
        const state = () => {
          const text = web.textContent ?? "";
          const signIn = [
            ...within(web).queryAllByRole("button", { name: /sign in/i }),
            ...within(web).queryAllByRole("link", { name: /sign in/i }),
          ];
          return `${/unknown/i.test(text) ? "unknown" : "not unknown"}, ${
            text.includes("Not installed") ? "Not installed" : "no Not installed"
          }, ${signIn.length > 0 ? "sign-in" : "no sign-in"}`;
        };
        // The tile changes once the failed read settles.
        await vi
          .waitFor(() => expect(state()).toBe("unknown, no Not installed, sign-in"))
          .catch(() => undefined);
        seen.push(`${state()}: ${web.textContent}`);
        cleanup();
      }
      expect(seen.map((s) => s.split(":")[0])).toEqual([
        "unknown, no Not installed, sign-in",
        "unknown, no Not installed, sign-in",
      ]);
    },
  );
});

describe("the actions each tile offers", () => {
  it("offers only the primary action on tiles that are not installed", async () => {
    await renderWith([]);
    const web = await tile("Photos");
    expect(within(web).getByRole("button", { name: "Install Photos in cloud" })).toBeTruthy();
    const mobile = await tile("Photos Mobile");
    expect(within(mobile).getByRole("button", { name: "Register Photos Mobile" })).toBeTruthy();
    expect(await menuLabels("Photos")).toEqual([]);
    expect(await menuLabels("Photos Mobile")).toEqual([]);
  });

  it("opens an installed web app and offers a redeploy from the menu", async () => {
    await renderWith([{ appId: "photos", webApp: true, mobileApp: false }]);
    const link = await within(await tile("Photos")).findByRole("link", { name: "Open Photos ↗" });
    expect(link.getAttribute("href")).toBe("https://d1.cloudfront.net/apps/photos/");
    expect(await menuLabels("Photos")).toEqual(["Redeploy Photos"]);
  });

  it("gives a registered mobile app no primary action and offers a re-register from the menu", async () => {
    await renderWith([{ appId: "photos", webApp: false, mobileApp: true }]);
    await vi.waitFor(async () =>
      expect(within(await tile("Photos Mobile")).getByText("Registered")).toBeTruthy(),
    );
    expect(await menuLabels("Photos Mobile")).toEqual(["Re-register Photos Mobile"]);
    expect(
      within(await tile("Photos Mobile"))
        .queryAllByRole("button")
        .map((b) => b.getAttribute("aria-label") ?? b.textContent),
    ).toEqual(["More actions for Photos Mobile"]);
  });
});

describe("an installed app whose folder no scanned folder holds", () => {
  const EXAMPLE = { appId: "example-app", name: "Example App", version: "0.2.0" };

  it("keeps a tile for each installed surface, from the registry row", async () => {
    await renderWith([{ ...EXAMPLE, webApp: true, mobileApp: true }], [RECIPES]);
    await tile("Example App Mobile");
    expect(tileNames()).toEqual(["Recipes", "Example App", "Example App Mobile"]);
    const web = await tile("Example App");
    expect(within(web).getByText("Installed")).toBeTruthy();
    expect(within(web).getByText("v0.2.0")).toBeTruthy();
    const link = within(web).getByRole("link", { name: "Open Example App ↗" });
    expect(link.getAttribute("href")).toBe("https://d1.cloudfront.net/apps/example-app/");
    const mobile = await tile("Example App Mobile");
    expect(within(mobile).getByText("Registered")).toBeTruthy();
    expect(within(mobile).queryByRole("link")).toBeNull();
  });

  it.each([
    ["Example App", "Redeploy Example App", "redeploy"],
    ["Example App Mobile", "Re-register Example App Mobile", "re-register"],
  ])("disables %s's %s, and says the folder is missing", async (name, label, verb) => {
    await renderWith([{ ...EXAMPLE, webApp: true, mobileApp: true }], []);
    const user = userEvent.setup();
    await user.click(
      within(await tile(name)).getByRole("button", { name: `More actions for ${name}` }),
    );
    const item = await screen.findByRole("menuitem", { name: label });
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(item.getAttribute("title")).toBe(`Add the app's folder in Discover apps to ${verb}`);
    await user.click(item);
    expect(installs).toHaveLength(0);
  });

  it("shows no tile for a surface the registry row does not have", async () => {
    await renderWith([{ ...EXAMPLE, webApp: false, mobileApp: false }], [RECIPES]);
    await tile("Recipes");
    expect(tileNames()).toEqual(["Recipes"]);
  });

  it("names the tile by the app id when the row has no name", async () => {
    await renderWith([{ ...EXAMPLE, name: null, webApp: true, mobileApp: false }], []);
    expect(await tile("example-app")).toBeTruthy();
    expect(screen.queryByText("No cloud apps found.")).toBeNull();
  });
});

describe("a locally installed app whose folder holds a changed manifest", () => {
  const DICE = app("dice", "Dice", { web: true, mobile: false });
  const CHANGED_TITLE =
    "Its folder holds a changed manifest. Choose Start or Redeploy to update it.";

  it("disables a first cloud install, and says to update through Start or Redeploy", async () => {
    await renderWith([], [{ ...DICE, status: "active", sourceState: "changed" }]);
    const button = within(await tile("Dice")).getByRole("button", {
      name: "Install Dice in cloud",
    });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(button.parentElement!.getAttribute("title")).toBe(CHANGED_TITLE);
  });

  it("opens the update dialog from Redeploy, and deploys nothing until approved", async () => {
    await renderWith(
      [{ appId: "dice", webApp: true, mobileApp: false }],
      [{ ...DICE, status: "active", sourceState: "changed" }],
    );
    await vi.waitFor(async () =>
      expect(within(await tile("Dice")).getByText("Installed")).toBeTruthy(),
    );
    await chooseFromMenu("Dice", "Redeploy Dice");
    expect(await screen.findByRole("heading", { name: "Update Dice?" })).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: "Update Dice on this computer" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Update" })).toBeTruthy();
    expect(installs).toHaveLength(0);
  });
});

describe("the surface each action asks for, and the dialog it opens", () => {
  it.each([
    ["Photos", "Install Photos in cloud", ["web"], "Install Photos in cloud"],
    ["Photos Mobile", "Register Photos Mobile", ["mobile"], "Register Photos Mobile"],
  ])("%s's %s asks for %j", async (name, button, surfaces, title) => {
    const user = userEvent.setup();
    await renderWith([]);
    await user.click(await within(await tile(name)).findByRole("button", { name: button }));
    await approve();
    await vi.waitFor(() => expect(installs).toHaveLength(1));
    expect(installs[0]).toMatchObject({
      url: "/api/apps/photos/cloud-install",
      body: { surfaces },
    });
    expect(await screen.findByRole("heading", { name: title })).toBeTruthy();
  });

  it.each([
    ["Photos", "Redeploy Photos", ["web"], "Install Photos in cloud"],
    ["Photos Mobile", "Re-register Photos Mobile", ["mobile"], "Register Photos Mobile"],
  ])("%s's %s asks for %j alone", async (name, label, surfaces, title) => {
    await renderWith([{ appId: "photos", webApp: true, mobileApp: true }]);
    await vi.waitFor(async () =>
      expect(within(await tile("Photos Mobile")).getByText("Registered")).toBeTruthy(),
    );
    await chooseFromMenu(name, label);
    await approve();
    await vi.waitFor(() => expect(installs).toHaveLength(1));
    expect(installs[0]!.body["surfaces"]).toEqual(surfaces);
    expect(await screen.findByRole("heading", { name: title })).toBeTruthy();
  });
});

describe("one run at a time", () => {
  it("disables every tile's actions while a run is in progress", async () => {
    const user = userEvent.setup();
    await renderWith([{ appId: "recipes", webApp: true, mobileApp: false }]);
    await vi.waitFor(async () =>
      expect(within(await tile("Recipes")).getByText("Installed")).toBeTruthy(),
    );
    await user.click(
      await within(await tile("Photos")).findByRole("button", { name: "Install Photos in cloud" }),
    );
    await approve();
    // The mocked install never settles, so the run stays in progress.
    await screen.findByRole("heading", { name: "Install Photos in cloud" });

    // The open dialog hides the tiles from the accessibility tree.
    const register = within(await tile("Photos Mobile")).getByRole("button", {
      name: "Register Photos Mobile",
      hidden: true,
    });
    await vi.waitFor(() => expect((register as HTMLButtonElement).disabled).toBe(true));
    expect(register.parentElement!.getAttribute("title")).toBe("Another cloud install is running");
    const install = within(await tile("Photos")).getByRole("button", {
      name: "Install Photos in cloud",
      hidden: true,
    });
    expect((install as HTMLButtonElement).disabled).toBe(true);
    expect(installs).toHaveLength(1);
  });
});

describe("consent before a cloud install", () => {
  const SHARING = {
    ...PHOTOS,
    manifest: {
      ...PHOTOS.manifest,
      infraRequirements: {
        compute: { enabled: true },
        fileAccess: [{ types: ["image/jpeg"], access: "read" as const }],
        publicSharing: true,
      },
    },
  } as LocalAppEntry;

  it("shows what an app asks for before installing one that was never approved locally", async () => {
    const user = userEvent.setup();
    await renderWith([], [SHARING]);
    await user.click(
      await within(await tile("Photos")).findByRole("button", { name: "Install Photos in cloud" }),
    );
    expect(
      await screen.findByRole("heading", { name: "Install Photos in the cloud?" }),
    ).toBeTruthy();
    expect(screen.getByText("asks for access to these files.", { exact: false })).toBeTruthy();
    expect(screen.getByText("Images")).toBeTruthy();
    expect(screen.getByText("Public links")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Approve & Install" })).toBeTruthy();
    expect(installs).toHaveLength(0);

    await approve();
    await vi.waitFor(() => expect(installs).toHaveLength(1));
    expect(installs[0]!.body["surfaces"]).toEqual(["web"]);
    // The route deploys only when the folder still holds the manifest the
    // dialog showed.
    expect(installs[0]!.body["approvedManifest"]).toEqual(SHARING.manifest);
  });

  it("installs nothing when the person cancels", async () => {
    const user = userEvent.setup();
    await renderWith([], [SHARING]);
    await user.click(
      await within(await tile("Photos")).findByRole("button", { name: "Install Photos in cloud" }),
    );
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("heading", { name: "Install Photos in the cloud?" })).toBeNull();
    expect(installs).toHaveLength(0);
  });

  it("asks before registering a mobile app too, since its grants are the app's", async () => {
    const user = userEvent.setup();
    await renderWith([], [SHARING]);
    await user.click(
      await within(await tile("Photos Mobile")).findByRole("button", {
        name: "Register Photos Mobile",
      }),
    );
    expect(await screen.findByRole("heading", { name: "Register Photos Mobile?" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Approve & Register" })).toBeTruthy();
    expect(installs).toHaveLength(0);
  });

  // A cloud web install runs the app's install command in its folder before
  // the bundle build, the same command a local install runs.
  it("names the dependency command a cloud web install runs", async () => {
    const user = userEvent.setup();
    await renderWith([], [SHARING]);
    await user.click(
      await within(await tile("Photos")).findByRole("button", { name: "Install Photos in cloud" }),
    );
    const line = await screen.findByText(/which runs the app.s own install scripts/);
    expect(line.textContent).toBe(
      "Install runs pnpm install --frozen-lockfile in /apps/photos, which runs the app\u2019s own install scripts.",
    );
  });

  // A mobile registration runs no command, so the dialog must not claim one.
  it("names no dependency command for a mobile registration", async () => {
    const user = userEvent.setup();
    await renderWith([], [SHARING]);
    await user.click(
      await within(await tile("Photos Mobile")).findByRole("button", {
        name: "Register Photos Mobile",
      }),
    );
    await screen.findByRole("heading", { name: "Register Photos Mobile?" });
    expect(fetch).not.toHaveBeenCalledWith("/api/apps/photos/dependencies");
    expect(screen.queryByText(/Install runs/)).toBeNull();
  });

  // The quality step sets the local library's stand-in standards. Photos reads
  // images, so a local install of it would ask the daemon whether to show it.
  it("leaves out the local install's quality step", async () => {
    const user = userEvent.setup();
    await renderWith([], [SHARING]);
    await user.click(
      await within(await tile("Photos")).findByRole("button", { name: "Install Photos in cloud" }),
    );
    await screen.findByRole("heading", { name: "Install Photos in the cloud?" });
    expect(fetch).not.toHaveBeenCalledWith("/api/library/stand-in-standards");
    expect(screen.queryByText("Quality kept when originals archive")).toBeNull();
  });

  // Until the registry answers, no deployed manifest is known, so nothing
  // counts as approved. Defaulting to "approved" while loading would deploy
  // grants nobody was shown.
  it("asks while the registry list has not answered yet", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {})),
    );
    const user = userEvent.setup();
    render(section([SHARING]));
    await vi.waitFor(() =>
      expect(fetch).toHaveBeenCalledWith("/api/apps/cloud/list", expect.anything()),
    );
    await user.click(
      await within(await tile("Photos")).findByRole("button", { name: "Install Photos in cloud" }),
    );
    expect(
      await screen.findByRole("heading", { name: "Install Photos in the cloud?" }),
    ).toBeTruthy();
    expect(installs).toHaveLength(0);
  });

  it("redeploys without asking when the deployed manifest asks for the same access", async () => {
    await renderWith(
      [{ appId: "photos", webApp: true, mobileApp: false, manifest: SHARING.manifest }],
      [SHARING],
    );
    await vi.waitFor(async () =>
      expect(within(await tile("Photos")).getByText("Installed")).toBeTruthy(),
    );
    await chooseFromMenu("Photos", "Redeploy Photos");
    await vi.waitFor(() => expect(installs).toHaveLength(1));
    expect(screen.queryByRole("heading", { name: "Install Photos in the cloud?" })).toBeNull();
    // The deployed manifest's approval covers the folder's, which the card shows.
    expect(installs[0]!.body["approvedManifest"]).toEqual(SHARING.manifest);
  });

  it("registers a second surface without asking when the first one's manifest covers it", async () => {
    const user = userEvent.setup();
    await renderWith(
      [{ appId: "photos", webApp: true, mobileApp: false, manifest: SHARING.manifest }],
      [SHARING],
    );
    await user.click(
      await within(await tile("Photos Mobile")).findByRole("button", {
        name: "Register Photos Mobile",
      }),
    );
    await vi.waitFor(() => expect(installs).toHaveLength(1));
    expect(installs[0]!.body["surfaces"]).toEqual(["mobile"]);
  });

  it("asks before a redeploy when the folder's manifest asks for more than the deployed one", async () => {
    const deployed = {
      ...SHARING.manifest,
      infraRequirements: { compute: { enabled: true }, fileAccess: [] },
    };
    await renderWith(
      [{ appId: "photos", webApp: true, mobileApp: false, manifest: deployed }],
      [SHARING],
    );
    await vi.waitFor(async () =>
      expect(within(await tile("Photos")).getByText("Installed")).toBeTruthy(),
    );
    await chooseFromMenu("Photos", "Redeploy Photos");
    expect(
      await screen.findByRole("heading", { name: "Install Photos in the cloud?" }),
    ).toBeTruthy();
    expect(installs).toHaveLength(0);
  });

  it("asks before a redeploy when the registry row predates the recorded manifest", async () => {
    await renderWith([{ appId: "photos", webApp: true, mobileApp: false }], [SHARING]);
    await vi.waitFor(async () =>
      expect(within(await tile("Photos")).getByText("Installed")).toBeTruthy(),
    );
    await chooseFromMenu("Photos", "Redeploy Photos");
    expect(
      await screen.findByRole("heading", { name: "Install Photos in the cloud?" }),
    ).toBeTruthy();
    expect(installs).toHaveLength(0);
  });

  it("skips the dialog for an app installed locally, whose approved manifest the cloud deploys", async () => {
    const user = userEvent.setup();
    await renderWith([], [{ ...SHARING, status: "active" }]);
    await user.click(
      await within(await tile("Photos")).findByRole("button", { name: "Install Photos in cloud" }),
    );
    await vi.waitFor(() => expect(installs).toHaveLength(1));
    expect(screen.queryByRole("heading", { name: "Install Photos in the cloud?" })).toBeNull();
    // The local install's approved manifest.
    expect(installs[0]!.body["approvedManifest"]).toEqual(SHARING.manifest);
  });
});

// APP-LIFE-311: a local approval never showed what only a cloud install creates.
describe("a locally approved app that asks for a cloud-only permission", () => {
  const local = (extra: Record<string, unknown>) =>
    ({
      ...PHOTOS,
      status: "active",
      manifest: {
        ...PHOTOS.manifest,
        infraRequirements: {
          compute: { enabled: true },
          fileAccess: [{ types: ["image/jpeg"], access: "read" as const }],
          ...extra,
        },
      },
    }) as LocalAppEntry;

  it.each<[string, Record<string, unknown>, string]>([
    ["a public website", { publicSite: { bundleDir: "site" } }, "Public website"],
    [
      "a background job",
      { jobs: [{ name: "digest", mode: "read", description: "Mails a summary." }] },
      "Background jobs",
    ],
    ["an offline copy", { offline: { replica: true } }, "Offline copy"],
    [
      "app shared data",
      { appSharedData: { tables: [{ name: "albums", changeBy: "everyone" }] } },
      "Shared by all users",
    ],
  ])(
    "opens the dialog for %s, with the file grants marked approved, and deploys only after approval",
    async (_case, extra, panel) => {
      const user = userEvent.setup();
      await renderWith([], [local(extra)]);
      await user.click(
        await within(await tile("Photos")).findByRole("button", {
          name: "Install Photos in cloud",
        }),
      );
      expect(
        await screen.findByRole("heading", { name: "Install Photos in the cloud?" }),
      ).toBeTruthy();
      expect(screen.getByText(panel)).toBeTruthy();
      expect(screen.getByText("Images")).toBeTruthy();
      expect(screen.getByText("Approved locally")).toBeTruthy();
      expect(installs).toHaveLength(0);
      await approve();
      await vi.waitFor(() => expect(installs).toHaveLength(1));
    },
  );
});

// The route refuses with a 409 before any deploy starts. A folder that no
// longer holds the approved manifest refuses every retry of the same request,
// so the card must re-read the folder. Another install running is worth a
// retry once it ends.
describe("a cloud install the route refuses", () => {
  async function installRefused(outcome: Record<string, unknown>) {
    stream.outcome = Promise.resolve({ kind: "error", tokenExpired: false, ...outcome });
    const refreshApps = vi.fn();
    const user = userEvent.setup();
    await renderWith([], [{ ...PHOTOS, status: "active" }], refreshApps);
    await user.click(
      await within(await tile("Photos")).findByRole("button", { name: "Install Photos in cloud" }),
    );
    await screen.findByText(`Error: ${outcome.message as string}`);
    return refreshApps;
  }

  it("re-reads the app list, and offers no Retry, when the folder changed after the approval", async () => {
    const refreshApps = await installRefused({
      message: "App photos's folder /apps/photos changed after you approved its manifest.",
      status: 409,
      code: "MANIFEST_NOT_APPROVED",
    });
    expect(refreshApps).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.queryByText(/fixed with a retry/)).toBeNull();
  });

  it("re-reads the app list, and keeps Retry, when another install is running", async () => {
    const refreshApps = await installRefused({
      message: "Another cloud install is running (recipes (web)). Try again once it ends.",
      status: 409,
    });
    expect(refreshApps).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("leaves the app list alone for a deploy that failed after it started", async () => {
    const refreshApps = await installRefused({ message: "pulumi up failed" });
    expect(refreshApps).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });
});

describe("an app with a public site", () => {
  const withSite = (compute: boolean): LocalAppEntry =>
    ({
      ...PHOTOS,
      manifest: {
        ...PHOTOS.manifest,
        mobile: undefined,
        infraRequirements: { compute: { enabled: compute }, publicSite: { bundleDir: "site" } },
      },
    }) as LocalAppEntry;

  // SITES-009
  it("links the installed app's public site, and no other app's tile shows one", async () => {
    const site = withSite(true);
    await renderWith(
      [
        { appId: "photos", webApp: true, mobileApp: false, manifest: site.manifest },
        { appId: "notes", webApp: true, mobileApp: false, manifest: NOTES.manifest },
      ],
      [site, NOTES],
    );
    const photos = await tile("Photos");
    const link = await within(photos).findByRole("link", { name: "Public site ↗" });
    expect(link.getAttribute("href")).toBe("https://d1.cloudfront.net/sites/photos/");
    expect(within(photos).getByRole("link", { name: "Open Photos ↗" })).toBeTruthy();
    await within(await tile("Notes")).findByRole("link", { name: "Open Notes ↗" });
    expect(within(await tile("Notes")).queryByRole("link", { name: "Public site ↗" })).toBeNull();
  });

  it("gives a site-only app a web tile that links only the site", async () => {
    const site = withSite(false);
    await renderWith(
      [{ appId: "photos", webApp: true, mobileApp: false, manifest: site.manifest }],
      [site],
    );
    expect(tileNames()).toEqual(["Photos"]);
    const photos = await tile("Photos");
    await within(photos).findByRole("link", { name: "Public site ↗" });
    expect(within(photos).queryByRole("link", { name: "Open Photos ↗" })).toBeNull();
  });

  /** Chooses Redeploy on an app whose folder changed from `deployed` to `folder`. */
  async function redeploy(deployed: unknown, folder: LocalAppEntry, hasViews = false) {
    await renderWith(
      [{ appId: "photos", webApp: true, mobileApp: false, manifest: deployed, hasViews }],
      [folder],
    );
    await vi.waitFor(async () =>
      expect(within(await tile("Photos")).getByText("Installed")).toBeTruthy(),
    );
    await chooseFromMenu("Photos", "Redeploy Photos");
    expect(
      await screen.findByRole("heading", { name: "Install Photos in the cloud?" }),
    ).toBeTruthy();
    expect(await screen.findByText("Public website")).toBeTruthy();
    expect(installs).toHaveLength(0);
  }

  // SITES-024
  it("asks before a redeploy whose manifest adds a public site", async () => {
    await redeploy(NOTES.manifest, withSite(true));
    await approve();
    await vi.waitFor(() => expect(installs).toHaveLength(1));
  });

  it.each([true, false])(
    "speaks of old views in a redeploy after a version without a list only when one remains: %s (ACCESS-645)",
    async (remains) => {
      const again = withSite(true);
      again.manifest!.infraRequirements!.libraryViews = { consent: { library: "photos" } };
      await redeploy(NOTES.manifest, again, remains);
      expect(screen.getByText("You can let another person view your photos.")).toBeTruthy();
      const line = screen.queryByText(/^People who already view another person's photos in Photos/);
      expect(line !== null).toBe(remains);
    },
  );

  // SITES-031
  it("asks before a redeploy whose manifest turns a public site's sandbox off", async () => {
    const site = withSite(true);
    const unsandboxed = structuredClone(site);
    unsandboxed.manifest!.infraRequirements!.publicSite!.sandbox = false;
    await redeploy(site.manifest, unsandboxed);
    expect(await screen.findByText(/turns off its sandbox/)).toBeTruthy();
    await approve();
    await vi.waitFor(() => expect(installs).toHaveLength(1));
  });
});

describe("an app's own address (STA-95)", () => {
  // A web app without dependencies, so its install starts at once.
  const DICE = app("dice", "Dice", { web: true, mobile: false });
  const ON_DOMAIN = {
    publicBaseUrl: "https://cloud.example.com",
    customDomainStatus: {
      name: "cloud.example.com",
      mode: "route53",
      status: "active",
      aliasTarget: "d1.cloudfront.net",
      wildcard: true,
    },
  };

  it("shows the own address turned on in the install dialog, and installs on the default (APP-LIFE-288)", async () => {
    cloudConfig.extra = ON_DOMAIN;
    await renderWith([], [PHOTOS, DICE]);
    await userEvent
      .setup()
      .click(within(await tile("Dice")).getByRole("button", { name: "Install Dice in cloud" }));
    const box = await screen.findByRole("checkbox", {
      name: /Own address: dice.cloud.example.com/,
    });
    expect((box as HTMLInputElement).checked).toBe(true);
    await approve();
    await vi.waitFor(() => expect(installs).toHaveLength(1));
    expect(installs[0]!.url).toBe("/api/apps/dice/cloud-install");
    expect(installs[0]!.body.address).toBeUndefined();
  });

  it("installs on the shared address when the operator turns the own address off (APP-LIFE-291)", async () => {
    cloudConfig.extra = ON_DOMAIN;
    await renderWith([], [PHOTOS, DICE]);
    const user = userEvent.setup();
    await user.click(
      within(await tile("Dice")).getByRole("button", { name: "Install Dice in cloud" }),
    );
    await user.click(await screen.findByRole("checkbox", { name: /Own address/ }));
    await approve();
    await vi.waitFor(() => expect(installs).toHaveLength(1));
    expect(installs[0]!.body.address).toBe("shared");
  });

  it("leaves an installed app's address to its card when a redeploy asks for consent", async () => {
    cloudConfig.extra = ON_DOMAIN;
    await renderWith([{ appId: "dice", webApp: true, mobileApp: false, ownAddress: null }], [DICE]);
    await vi.waitFor(async () =>
      expect(within(await tile("Dice")).getByText("Installed")).toBeTruthy(),
    );
    await chooseFromMenu("Dice", "Redeploy Dice");
    await screen.findByRole("button", { name: "Approve & Install" });
    expect(screen.queryByRole("checkbox", { name: /Own address/ })).toBeNull();
    await approve();
    await vi.waitFor(() => expect(installs).toHaveLength(1));
    expect(installs[0]!.body.address).toBeUndefined();
  });

  // APP-LIFE-297
  describe("an offline-ready app's install dialog", () => {
    const TALLY = {
      ...DICE,
      appId: "tally",
      sourceDir: "/apps/tally",
      manifest: {
        ...DICE.manifest,
        name: "Tally",
        infraRequirements: { compute: { enabled: true }, offline: { replica: true } },
      },
    } as LocalAppEntry;
    const copy =
      "Keeps a copy of your data for this app in each browser you use it in, so it works offline.";
    const shared = "Other apps on the shared address can read this copy.";

    it("adds the shared address's sentence only while the own address is off", async () => {
      cloudConfig.extra = ON_DOMAIN;
      await renderWith([], [TALLY]);
      const user = userEvent.setup();
      await user.click(
        within(await tile("Tally")).getByRole("button", { name: "Install Tally in cloud" }),
      );
      expect(await screen.findByText(copy)).toBeTruthy();
      expect(screen.queryByText(shared)).toBeNull();
      await user.click(await screen.findByRole("checkbox", { name: /Own address/ }));
      expect(screen.getByText(shared)).toBeTruthy();
      await user.click(screen.getByRole("checkbox", { name: /Own address/ }));
      expect(screen.queryByText(shared)).toBeNull();
    });

    it("adds the sentence on a cloud that offers no own address", async () => {
      await renderWith([], [TALLY]);
      await userEvent
        .setup()
        .click(within(await tile("Tally")).getByRole("button", { name: "Install Tally in cloud" }));
      expect(await screen.findByText(copy)).toBeTruthy();
      expect(screen.getByText(shared)).toBeTruthy();
    });
  });

  // STA-95: on a cloud without a custom domain the dialog shows no "Own address" setting.
  it.fails(
    "shows the own address turned off on a cloud without a custom domain, and installs on the shared address (APP-LIFE-289)",
    async () => {
      await renderWith([], [PHOTOS, DICE]);
      await userEvent
        .setup()
        .click(within(await tile("Dice")).getByRole("button", { name: "Install Dice in cloud" }));
      await screen.findByRole("button", { name: "Approve & Install" });
      const box = screen.queryByRole("checkbox", { name: /Own address/ });
      expect(box).not.toBeNull();
      expect((box as HTMLInputElement).checked).toBe(false);
      expect(
        screen.getByText(/An own address keeps this app's browser data apart from other apps\./),
      ).toBeTruthy();
      await approve();
      await vi.waitFor(() => expect(installs).toHaveLength(1));
      expect(installs[0]!.body.address).not.toBe("own");
    },
  );

  // STA-95: on a cloud without a custom domain the dialog shows no "Own address" setting.
  it.fails(
    "installs on an own address when the operator turns it on, on a cloud without a custom domain (APP-LIFE-290)",
    async () => {
      await renderWith([], [PHOTOS, DICE]);
      const user = userEvent.setup();
      await user.click(
        within(await tile("Dice")).getByRole("button", { name: "Install Dice in cloud" }),
      );
      await screen.findByRole("button", { name: "Approve & Install" });
      const box = screen.queryByRole("checkbox", { name: /Own address/ });
      expect(box).not.toBeNull();
      await user.click(box!);
      await approve();
      await vi.waitFor(() => expect(installs).toHaveLength(1));
      expect(installs[0]!.body.address).toBe("own");
    },
  );

  it("asks before moving an offline-ready app to the shared address, and moves only on Move (APP-LIFE-312)", async () => {
    cloudConfig.extra = ON_DOMAIN;
    const offline = {
      ...PHOTOS.manifest,
      infraRequirements: { compute: { enabled: true }, offline: { replica: true } },
    };
    await renderWith(
      [
        {
          appId: "photos",
          webApp: true,
          mobileApp: false,
          ownAddress: "photos.cloud.example.com",
          manifest: offline,
        },
      ],
      [{ ...PHOTOS, manifest: offline } as LocalAppEntry],
    );
    const user = userEvent.setup();
    await chooseFromMenu("Photos", "Use shared address");
    expect(await screen.findByRole("heading", { name: "Move Photos?" })).toBeTruthy();
    expect(
      screen.getByText("Other apps on the shared address can read members' offline copies."),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("heading", { name: "Move Photos?" })).toBeNull();
    expect(installs).toHaveLength(0);

    await chooseFromMenu("Photos", "Use shared address");
    await user.click(await screen.findByRole("button", { name: "Move" }));
    await vi.waitFor(() => expect(installs).toHaveLength(1));
    expect(installs[0]).toEqual({
      url: "/api/apps/photos/cloud-address",
      body: { address: "shared" },
    });
  });

  // The move deploys nothing, so the manifest the cloud runs is the one the
  // app keeps on the shared address, whatever its folder holds.
  it.each([
    ["asks when the cloud runs the offline flag that the folder drops", true, false, true],
    ["moves at once when only the folder adds the offline flag", false, true, false],
  ])("%s (APP-LIFE-312)", async (_name, deployedOffline, folderOffline, asks) => {
    cloudConfig.extra = ON_DOMAIN;
    const withFlag = (on: boolean) => ({
      ...PHOTOS.manifest,
      infraRequirements: {
        compute: { enabled: true },
        ...(on ? { offline: { replica: true } } : {}),
      },
    });
    await renderWith(
      [
        {
          appId: "photos",
          webApp: true,
          mobileApp: false,
          ownAddress: "photos.cloud.example.com",
          manifest: withFlag(deployedOffline),
        },
      ],
      [{ ...PHOTOS, manifest: withFlag(folderOffline) } as LocalAppEntry],
    );
    await chooseFromMenu("Photos", "Use shared address");
    if (asks) {
      expect(await screen.findByRole("heading", { name: "Move Photos?" })).toBeTruthy();
      expect(installs).toHaveLength(0);
    } else {
      await vi.waitFor(() => expect(installs).toHaveLength(1));
      expect(screen.queryByRole("heading", { name: "Move Photos?" })).toBeNull();
    }
  });

  it("opens an app on its own address, and moves it back to the shared address (APP-LIFE-292)", async () => {
    cloudConfig.extra = ON_DOMAIN;
    await renderWith([
      { appId: "photos", webApp: true, mobileApp: false, ownAddress: "photos.cloud.example.com" },
    ]);
    const link = await within(await tile("Photos")).findByRole("link", { name: "Open Photos ↗" });
    expect(link.getAttribute("href")).toBe("https://photos.cloud.example.com/apps/photos/");
    expect(await menuLabels("Photos")).toEqual(["Redeploy Photos", "Use shared address"]);
    await chooseFromMenu("Photos", "Use shared address");
    await vi.waitFor(() => expect(installs).toHaveLength(1));
    expect(installs[0]).toEqual({
      url: "/api/apps/photos/cloud-address",
      body: { address: "shared" },
    });
  });

  describe("a site-only app (SITES-039)", () => {
    const BLOG = {
      ...app("blog", "Blog", { web: false, mobile: false }),
    } as LocalAppEntry;
    BLOG.manifest = {
      ...BLOG.manifest,
      infraRequirements: { compute: { enabled: false }, publicSite: { bundleDir: "site" } },
    };

    it("offers no own address in the install dialog", async () => {
      cloudConfig.extra = ON_DOMAIN;
      await renderWith([], [PHOTOS, BLOG]);
      await userEvent
        .setup()
        .click(within(await tile("Blog")).getByRole("button", { name: "Install Blog in cloud" }));
      await screen.findByRole("button", { name: "Approve & Install" });
      expect(screen.queryByRole("checkbox", { name: /Own address/ })).toBeNull();
      await approve();
      await vi.waitFor(() => expect(installs).toHaveLength(1));
      expect(installs[0]!.body.address).toBeUndefined();
    });

    it("offers no move to an own address on the card", async () => {
      cloudConfig.extra = ON_DOMAIN;
      await renderWith(
        [
          {
            appId: "blog",
            webApp: true,
            mobileApp: false,
            ownAddress: null,
            manifest: BLOG.manifest,
          },
        ],
        [BLOG],
      );
      await within(await tile("Blog")).findByRole("link", { name: "Public site ↗" });
      expect(await menuLabels("Blog")).toEqual(["Redeploy Blog"]);
    });
  });

  it("moves an app on the shared address to its own address once the cloud serves one", async () => {
    cloudConfig.extra = ON_DOMAIN;
    await renderWith([{ appId: "photos", webApp: true, mobileApp: false, ownAddress: null }]);
    await within(await tile("Photos")).findByRole("link", { name: "Open Photos ↗" });
    await vi.waitFor(async () =>
      expect(await menuLabels("Photos")).toEqual(["Redeploy Photos", "Use own address"]),
    );
    await chooseFromMenu("Photos", "Use own address");
    await vi.waitFor(() => expect(installs).toHaveLength(1));
    expect(installs[0]!.body).toEqual({ address: "own" });
  });
});
