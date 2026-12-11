/**
 * @vitest-environment jsdom
 *
 * The three pages render inside the shell, show their own sections, and
 * navigate between each other.
 *
 * Everything here goes through the real route table in `src/App.tsx` rather
 * than rendering a page component directly. That is what the route group used
 * to express — the header and the credential-refresh gate wrap every page — and
 * it is the part a routing change breaks. `MemoryRouter` supplies the history
 * so a test can start at any path and then click its way to another.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { App } from "../src/App";

/**
 * Every network call the pages make, answered with the shape of a machine that
 * has nothing set up yet: no cloud, no data server, no apps. That is the state
 * a fresh install is in, and the one the pages have to render without a cloud
 * config, a session or a daemon.
 */
function stubFetch(routes: Record<string, unknown> = {}) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    for (const [match, body] of Object.entries(routes)) {
      if (url.includes(match)) return Response.json(body);
    }
    if (url.includes("/api/apps/list")) return Response.json({ apps: [] });
    if (url.includes("/api/config")) return Response.json({ config: null });
    if (url.includes("/api/runtime-config")) {
      return Response.json({
        localDataServerUrl: "http://127.0.0.1:9820",
        driveUrl: "http://localhost:9830",
      });
    }
    // The local data server, which is not running.
    throw new TypeError("fetch failed");
  });
}

/** Mount the app at a path, the way a reload or a pasted URL arrives. */
function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.stubGlobal("fetch", stubFetch());
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the dashboard", () => {
  it("renders both columns", async () => {
    renderAt("/");
    expect(await screen.findByRole("heading", { name: "Local" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Cloud" })).toBeTruthy();
  });

  it("shows the built-in data server card with its offline state", async () => {
    renderAt("/");
    expect(await screen.findByText("Data Server")).toBeTruthy();
    expect(await screen.findByText(/local data server must be running/i)).toBeTruthy();
    expect(await screen.findByRole("button", { name: /Start Data Server/ })).toBeTruthy();
  });

  it("offers two ways in with no cloud: deploy one, or join one that exists", async () => {
    const user = userEvent.setup();
    renderAt("/");
    const deploy = await screen.findByRole("link", { name: /Deploy Starkeep Cloud/ });
    expect(deploy.getAttribute("href")).toBe("/cloud-setup");

    // Each button's line of text shows beneath both while the pointer is on it.
    expect(screen.queryByText(/Creates a new cloud in your AWS account/)).toBeNull();
    await user.hover(deploy);
    expect(screen.getByText(/Creates a new cloud in your AWS account/)).toBeTruthy();
    await user.unhover(deploy);
    expect(screen.queryByText(/Creates a new cloud in your AWS account/)).toBeNull();

    const join = screen.getByRole("button", { name: "Join Existing Cloud" });
    await user.hover(join);
    expect(screen.getByText("Sync this computer with your existing cloud.")).toBeTruthy();
    expect(join.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText(/join a cloud or sign this machine in/)).toBeNull();

    // The button names the form it opens, so the form shows no heading.
    await user.click(join);
    expect(join.getAttribute("aria-expanded")).toBe("true");
    expect(await screen.findByText(/join a cloud or sign this machine in/)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "This machine" })).toBeNull();
  });

  it("surfaces a failed app list rather than rendering an empty library", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : (input as Request).url;
        if (url.includes("/api/apps/list")) return new Response("nope", { status: 500 });
        if (url.includes("/api/config")) return Response.json({ config: null });
        if (url.includes("/api/runtime-config")) {
          return Response.json({
            localDataServerUrl: "http://127.0.0.1:9820",
            driveUrl: "http://localhost:9830",
          });
        }
        throw new TypeError("fetch failed");
      }),
    );
    renderAt("/");
    expect(await screen.findByText(/list failed: 500/)).toBeTruthy();
  });
});

/**
 * A machine whose data server and Drive are stopped, where Start answers with
 * the daemon route's refusal for `id`. Every other call answers as in
 * `stubFetch`.
 */
function stubFailedStart(id: string, answer: { error: string; logPath?: string }) {
  const fallback = stubFetch();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/exec/daemon") && init?.method === "POST") {
        const body = JSON.parse(init.body as string) as { action: string; id: string };
        if (body.action === "start" && body.id === id)
          return Response.json(answer, { status: 500 });
      }
      return fallback(input);
    }),
  );
}

/** The card whose title reads `name`. */
async function card(name: string): Promise<HTMLElement> {
  const title = await screen.findByText(name, {
    selector: "[data-slot=card-title] *, [data-slot=card-title]",
  });
  return title.closest("[data-slot=card]") as HTMLElement;
}

/**
 * Press `button` on the card, then read what the card says a few seconds
 * later: its text, and whether it still shows a spinner.
 */
async function startAndRead(name: string, button: RegExp) {
  const user = userEvent.setup();
  renderAt("/");
  const el = await card(name);
  await user.click(await within(el).findByRole("button", { name: button }));
  const read = () => ({
    text: (el.textContent ?? "").replace(/\s+/g, " "),
    spinner: el.querySelector(".animate-spin") !== null,
  });
  return { el, read };
}

/** Wait up to three seconds for `check` to hold, and return what the card shows then. */
async function settle(
  read: () => { text: string; spinner: boolean },
  check: (shown: { text: string; spinner: boolean }) => void,
) {
  await waitFor(() => check(read()), { timeout: 3000 }).catch(() => undefined);
  return read();
}

describe("a start that fails on the Local cards", () => {
  const LOG = "/home/op/.starkeep/pids/local-data-server.log";

  // STA-172: the card ignores the route's answer, spins for 90 seconds, then shows Offline.
  it.fails(
    "shows which program holds the data server's port, and stops the spinner (LDS-014)",
    async () => {
      const message =
        "Port 9820 is already in use by pid 4242 (python3 -m http.server 9820), which does not look like a Starkeep daemon. Stop that process, then start 'local-data-server' again.";
      stubFailedStart("local-data-server", { error: message });
      const { read } = await startAndRead("Data Server", /Start Data Server/);
      const shown = await settle(read, (s) => {
        expect(s.text).toContain(message);
        expect(s.spinner).toBe(false);
      });
      expect(shown.text).toContain(message);
      expect(shown.spinner).toBe(false);
    },
  );

  // STA-172: the card ignores the route's answer, spins for 90 seconds, then shows Offline.
  it.fails(
    "shows the data server's last log lines and names the log file when it exits during startup (LDS-015)",
    async () => {
      const tail = "Error: cannot read /home/op/.starkeep/config.json: Unexpected token } in JSON";
      stubFailedStart("local-data-server", {
        error: `'local-data-server' exited during startup.\n\nLast log output (${LOG}):\n${tail}`,
        logPath: LOG,
      });
      const { read } = await startAndRead("Data Server", /Start Data Server/);
      const check = (s: { text: string; spinner: boolean }) => {
        expect(s.text).toContain("'local-data-server' exited during startup.");
        expect(s.text).toContain(tail);
        expect(s.text).toContain(LOG);
        expect(s.spinner).toBe(false);
      };
      check(await settle(read, check));
    },
  );

  // STA-172: the card ignores the route's answer, spins for 90 seconds, then shows Offline.
  it.fails(
    "names the missing packages and the install command when the checkout's dependencies are missing (LDS-016)",
    async () => {
      const message =
        "'local-data-server' cannot start: 2 dependencies are not installed (hono, tsx). Run `pnpm install` in /home/op/starkeep-core. Then try again.";
      stubFailedStart("local-data-server", { error: message });
      const { read } = await startAndRead("Data Server", /Start Data Server/);
      const check = (s: { text: string; spinner: boolean }) => {
        expect(s.text).toContain(message);
        expect(s.text).not.toMatch(/\bRunning\b/);
      };
      check(await settle(read, check));
    },
  );

  // STA-172: the card ignores the route's answer, spins for 90 seconds, then shows Offline.
  it.fails(
    "says the environment is at fault, and names the sandbox, when Node cannot start processes (LDS-017)",
    async () => {
      const check =
        "Environment check failed: this Node runtime could not spawn a child process that reads /home/op/starkeep-core and writes under /home/op/.starkeep/pids (spawnSync /usr/bin/node EACCES). No daemon can start until this is fixed.";
      const snap =
        "Node.js is running from a Snap package (SNAP is set in the environment). Snap confinement is a known cause of silent daemon failures — install Node via nvm or a system package instead.";
      stubFailedStart("local-data-server", {
        error: `'local-data-server' exited during startup.\n\nThe log file (${LOG}) is empty.\n\n${check}\n${snap}`,
        logPath: LOG,
      });
      const { read } = await startAndRead("Data Server", /Start Data Server/);
      const expectShown = (s: { text: string; spinner: boolean }) => {
        expect(s.text).toContain(check);
        expect(s.text).toContain("Snap package");
      };
      expectShown(await settle(read, expectShown));
    },
  );

  // STA-172: the card ignores the route's answer, shows "Starting Drive…" for 20 seconds, then "Stopped".
  it.fails(
    "shows why Drive exited during startup, with its last log lines and log file, and stops the spinner (DRIVE-004)",
    async () => {
      const driveLog = "/home/op/.starkeep/pids/drive.log";
      const tail = "Error: Cannot find module '/home/op/starkeep-core/apps/drive/dist/server.js'";
      stubFailedStart("drive", {
        error: `'drive' exited during startup.\n\nLast log output (${driveLog}):\n${tail}`,
        logPath: driveLog,
      });
      const { read } = await startAndRead("Starkeep Drive", /Start Drive/);
      const check = (s: { text: string; spinner: boolean }) => {
        expect(s.text).toContain("'drive' exited during startup.");
        expect(s.text).toContain(tail);
        expect(s.text).toContain(driveLog);
        expect(s.spinner).toBe(false);
      };
      check(await settle(read, check));
    },
  );

  // STA-172: the card ignores the route's answer, shows "Starting Drive…" for 20 seconds, then "Stopped".
  it.fails(
    "shows which program holds Drive's port, and stops the spinner (DRIVE-072)",
    async () => {
      const message =
        "Port 9830 is already in use by pid 4343 (python3 -m http.server 9830), which does not look like a Starkeep daemon. Stop that process, then start 'drive' again.";
      stubFailedStart("drive", { error: message });
      const { read } = await startAndRead("Starkeep Drive", /Start Drive/);
      const check = (s: { text: string; spinner: boolean }) => {
        expect(s.text).toContain(message);
        expect(s.spinner).toBe(false);
      };
      check(await settle(read, check));
    },
  );
});

describe("Drive's sharing switch on a joined computer", () => {
  // STA-173: the card shows the greyed-out checkbox with no explanation.
  it.fails(
    "greys out Enable sharing and says only the computer that deployed the cloud can change it (DRIVE-011)",
    async () => {
      // A joined computer holds the cloud's address but not the identity pool it is administered through.
      vi.stubGlobal(
        "fetch",
        stubFetch({
          "/api/config": {
            config: {
              region: "us-east-2",
              apiGatewayUrl: "https://abc123.execute-api.us-east-2.amazonaws.com",
              publicBaseUrl: "https://d1.cloudfront.net",
            },
          },
        }),
      );
      renderAt("/");
      const el = await card("Starkeep Drive");
      const box = (await within(el).findByRole("checkbox", {
        name: /Enable sharing/,
      })) as HTMLInputElement;
      expect(box.disabled).toBe(true);
      const text = () => (el.textContent ?? "").replace(/\s+/g, " ");
      await waitFor(
        () => expect(text()).toMatch(/only the computer that deployed (the|this) cloud/i),
        {
          timeout: 3000,
        },
      ).catch(() => undefined);
      expect(text()).toMatch(/only the computer that deployed (the|this) cloud/i);
    },
  );
});

describe("the storage page", () => {
  it("renders its heading, its experimental badge and the stand-ins section", async () => {
    renderAt("/storage");
    expect(await screen.findByRole("heading", { name: "Storage" })).toBeTruthy();
    expect(screen.getByText("Experimental")).toBeTruthy();
    expect(screen.getByRole("heading", { name: /Photos & videos/i })).toBeTruthy();
  });

  it("links back to the dashboard", async () => {
    renderAt("/storage");
    const back = await screen.findByRole("link", { name: /← Dashboard/ });
    expect(back.getAttribute("href")).toBe("/");
  });
});

describe("the cloud-setup page", () => {
  it("renders the wizard inside it", async () => {
    renderAt("/cloud-setup");
    expect(await screen.findByRole("heading", { name: "Cloud Setup" })).toBeTruthy();
    // The wizard resumes from the config before it renders its steps.
    expect(await screen.findByText("Steps")).toBeTruthy();
  });

  it("links back to the dashboard", async () => {
    renderAt("/cloud-setup");
    const back = await screen.findByRole("link", { name: /← Dashboard/ });
    expect(back.getAttribute("href")).toBe("/");
  });

  it("starts at step 1 for a machine with no cloud configured", async () => {
    renderAt("/cloud-setup");
    expect(await screen.findByRole("heading", { name: "Bootstrap Stack" })).toBeTruthy();
  });
});

describe("the shell around all three", () => {
  it("renders its header above whichever page is mounted", async () => {
    renderAt("/storage");
    expect(await screen.findByText("Starkeep Admin")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Storage" })).toBeTruthy();
  });

  it("puts the home link on the product name, which is the only nav it has", async () => {
    renderAt("/storage");
    const header = (await screen.findByText("Starkeep Admin")).closest("a");
    expect(header?.getAttribute("href")).toBe("/");
  });
});

describe("navigating between the three pages", () => {
  it("reaches cloud-setup from the dashboard", async () => {
    const user = userEvent.setup();
    renderAt("/");
    await user.click(await screen.findByRole("link", { name: /Deploy Starkeep Cloud/ }));
    expect(await screen.findByRole("heading", { name: "Cloud Setup" })).toBeTruthy();
  });

  it("comes back to the dashboard from cloud-setup", async () => {
    const user = userEvent.setup();
    renderAt("/cloud-setup");
    await user.click(await screen.findByRole("link", { name: /← Dashboard/ }));
    expect(await screen.findByRole("heading", { name: "Local" })).toBeTruthy();
  });

  it("comes back to the dashboard from storage", async () => {
    const user = userEvent.setup();
    renderAt("/storage");
    await user.click(await screen.findByRole("link", { name: /← Dashboard/ }));
    expect(await screen.findByRole("heading", { name: "Local" })).toBeTruthy();
  });

  it("keeps the shell mounted across a navigation", async () => {
    // The gate is a layout route, so moving between pages must not unmount it
    // and re-run the credential refresh it starts.
    const user = userEvent.setup();
    const fetchSpy = stubFetch();
    vi.stubGlobal("fetch", fetchSpy);
    renderAt("/");
    await screen.findByRole("heading", { name: "Local" });
    const configReadsBefore = fetchSpy.mock.calls.filter(([u]) =>
      String(u).includes("/api/config"),
    ).length;

    await user.click(await screen.findByRole("link", { name: /Deploy Starkeep Cloud/ }));
    await screen.findByRole("heading", { name: "Cloud Setup" });
    expect(screen.getByText("Starkeep Admin")).toBeTruthy();

    // The wizard reads the config for itself; the gate must not have read it
    // again on top of that.
    const gateReadsAfter = fetchSpy.mock.calls.filter(([u]) =>
      String(u).includes("/api/config"),
    ).length;
    expect(gateReadsAfter).toBeLessThanOrEqual(configReadsBefore + 1);
  });
});
