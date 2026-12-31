/**
 * @vitest-environment jsdom
 *
 * The Storage page's stand-in section.
 *
 * The section edits this node's sync-down ceilings, shows the backlog, and runs
 * "Free up space" — an estimate first, then the removal.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { StandInsSection } from "../src/components/StandInsSection";

// No one is signed in; the route decides where a settings change goes.
vi.mock("@/lib/operator-session", () => ({ operatorSessionIfSignedIn: async () => null }));

/**
 * "Free up space"'s own panel.
 *
 * Three operator passes on this page each offer an "Estimate" — the right word for
 * all three — so each one's section carries its name as a landmark and a case
 * addresses the one it means.
 */
async function freeUpSpacePanel() {
  return within(await screen.findByRole("region", { name: "Free up space" }));
}

async function panel(name: string) {
  return within(await screen.findByRole("region", { name }));
}

/** A reap report, with only what a case cares about overridden. */
function reapReport(over: Record<string, unknown> = {}) {
  return {
    keysConsidered: 3,
    reaped: [{ objectStorageKey: "k1", sizeBytes: 2 * 1024 ** 3 }],
    reclaimedBytes: 2 * 1024 ** 3,
    refused: [{ objectStorageKey: "k2", reason: "live-record", detail: "" }],
    retentionDays: 30,
    archivedSkipped: 0,
    dryRun: true,
    ...over,
  };
}

const STAND_INS = {
  ceilings: { image: 2560, video: null },
  configured: {},
  defaults: { image: 2560, video: null },
  standardSizes: { image: [320, 640, 1280, 2560], video: [2000] },
  canonicalThresholds: { image: 4272, video: 4800 },
  heldBytes: {
    image: { originals: 3 * 1024 ** 3, standIns: 200 * 1024 ** 2 },
    video: { originals: 0, standIns: 0 },
  },
  keepOriginals: false,
  libraryOriginals: {
    image: { count: 1000, bytes: 8 * 1024 ** 3 },
    video: { count: 0, bytes: 0 },
  },
  backlog: {
    "missing-canonical": { count: 42, complete: true },
    "missing-fidelity": { count: 7, complete: false },
  },
};

interface Call {
  url: string;
  method: string;
  body: unknown;
}

let calls: Call[];

function stubFetch(routes: Record<string, (call: Call) => { status?: number; body: unknown }>) {
  calls = [];
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const call: Call = {
      url,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const route = Object.entries(routes).find(([key]) => `${call.method} ${url}` === key);
    if (!route) throw new TypeError(`fetch failed: ${call.method} ${url}`);
    const out = route[1](call);
    return Response.json(out.body, { status: out.status ?? 200 });
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the stand-in section", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      stubFetch({
        "GET /api/residency/stand-ins": () => ({ body: STAND_INS }),
        "PUT /api/residency/stand-ins": () => ({ body: { ok: true } }),
        "POST /api/residency/free-up-space": (call) => {
          const dryRun = (call.body as { dryRun: boolean }).dryRun;
          return {
            body: {
              requestedBytes: 10 * 1024 ** 3,
              freedBytes: 2 * 1024 ** 3,
              removed: [{ recordId: "a", sizeBytes: 2 * 1024 ** 3, kind: "original" }],
              refused: [
                {
                  recordId: "b",
                  sizeBytes: 1024,
                  kind: "original",
                  reason: "not-durable",
                  detail: "",
                },
              ],
              eligibleBytes: 3 * 1024 ** 3,
              dryRun,
              cloudReachable: true,
            },
          };
        },
        "POST /api/residency/reap": (call) => ({
          body: reapReport({ dryRun: (call.body as { dryRun: boolean }).dryRun }),
        }),
        "POST /api/sync/verify": () => ({
          body: {
            channels: [
              {
                appId: "starkeep-drive",
                result: {
                  supported: true,
                  settled: true,
                  localRows: 120,
                  peerRows: 118,
                  missingAtPeer: 1,
                  missingLocally: 0,
                  pendingUpload: 0,
                  pendingDownload: 0,
                  filesOwed: 0,
                  filesOwedCapped: false,
                },
                error: null,
              },
            ],
          },
        }),
      }),
    );
  });

  it("shows the ceilings in force, what is held against them, and the backlog", async () => {
    render(<StandInsSection />);
    const image = (await screen.findByLabelText("Ceiling for Photos")) as HTMLSelectElement;
    expect(image.value).toBe("2560");
    expect((screen.getByLabelText("Ceiling for Videos") as HTMLSelectElement).value).toBe("none");
    expect(screen.getByText("3 GiB")).toBeTruthy();
    expect(screen.getByText("42")).toBeTruthy();
    // A walk that stopped at its limit is stated as a lower bound.
    expect(screen.getByText("at least 7")).toBeTruthy();
  });

  it("offers the standard sizes and the canonical size", async () => {
    render(<StandInsSection />);
    const image = await screen.findByLabelText("Ceiling for Photos");
    const options = within(image)
      .getAllByRole("option")
      .map((o) => o.textContent);
    expect(options).toEqual([
      "none — on demand only",
      "320 px",
      "640 px",
      "1280 px",
      "2560 px",
      "4272 px (canonical)",
    ]);
    const video = screen.getByLabelText("Ceiling for Videos");
    expect(
      within(video)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["none — on demand only", "2000 kbps", "4800 kbps (canonical)"]);
  });

  it("offers a ceiling for photos and videos only, and saves what is shown", async () => {
    const user = userEvent.setup();
    render(<StandInsSection />);
    const save = await screen.findByRole("button", { name: "Save ceilings" });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByLabelText("Kind of node")).toBeNull();
    expect(screen.queryByLabelText("Ceiling for Audio")).toBeNull();

    await user.selectOptions(screen.getByLabelText("Ceiling for Photos"), "1280");
    await user.selectOptions(screen.getByLabelText("Ceiling for Videos"), "2000");
    await user.click(save);

    await screen.findByText(/restarts to apply/);
    const put = calls.find((c) => c.method === "PUT")!;
    expect(put.body).toEqual({ ceilings: { image: 1280, video: 2000 } });
  });

  it("estimates what keeping originals downloads, and saves only that setting", async () => {
    const user = userEvent.setup();
    render(<StandInsSection />);
    const save = (await screen.findByRole("button", { name: "Save" })) as HTMLButtonElement;
    expect(save.disabled).toBe(true);

    await user.click(screen.getByLabelText("Keep every original on this machine"));
    // 8 GiB of originals in the library, 3 GiB of them already here.
    expect((await screen.findByRole("status")).textContent).toBe(
      "About 5 GiB of originals to download.",
    );
    await user.click(save);

    await screen.findByText(/restarts to apply it/);
    expect(calls.find((c) => c.method === "PUT")!.body).toEqual({ keepOriginals: true });
    expect(save.disabled).toBe(true);
  });

  it("shows the daemon's reasons when it refuses the ceilings", async () => {
    vi.stubGlobal(
      "fetch",
      stubFetch({
        "GET /api/residency/stand-ins": () => ({ body: STAND_INS }),
        "PUT /api/residency/stand-ins": () => ({
          status: 422,
          body: { problems: ["video: a ceiling is a positive whole fidelity, or null for none"] },
        }),
      }),
    );
    const user = userEvent.setup();
    render(<StandInsSection />);
    await user.selectOptions(await screen.findByLabelText("Ceiling for Videos"), "2000");
    await user.click(screen.getByRole("button", { name: "Save ceilings" }));
    expect(await screen.findByText(/positive whole fidelity/)).toBeTruthy();
  });

  it("frees space only from an estimate, and reports what each did", async () => {
    const user = userEvent.setup();
    render(<StandInsSection />);
    // Scoped to its own section: three operator passes on this page each offer an
    // "Estimate", which is the right word for all three.
    const panel = await freeUpSpacePanel();
    const free = panel.getByRole("button", { name: "Free up space" }) as HTMLButtonElement;
    expect(free.disabled).toBe(true);

    await user.click(panel.getByRole("button", { name: "Estimate" }));
    expect((await panel.findByRole("status")).textContent).toMatch(
      /^Would free 2 GiB from 1 file\(s\) of 3 GiB eligible\. Kept 1 that the cloud/,
    );
    expect(calls.at(-1)!.body).toEqual({ bytes: 10 * 1024 ** 3, scope: "originals", dryRun: true });

    await user.click(free);
    await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/^Freed 2 GiB/));
    expect(calls.at(-1)!.body).toMatchObject({ dryRun: false });
    // Spent: another removal needs another estimate.
    expect(free.disabled).toBe(true);
  });

  // STA-189: the report puts every kept file under "the cloud could not yet be
  // shown to hold", whatever the data server said kept it.
  it.fails(
    "counts an original with no canonical stand-in among the files kept, without saying the cloud could not be shown to hold it (RESIDENCY-036)",
    async () => {
      // The report the data server gives for this original: the refusal that
      // packages/sync-engine's "keeps a 6000-pixel original with no canonical
      // stand-in although the cloud holds a verified copy" shows.
      vi.stubGlobal(
        "fetch",
        stubFetch({
          "GET /api/residency/stand-ins": () => ({ body: STAND_INS }),
          "POST /api/residency/free-up-space": (call) => ({
            body: {
              requestedBytes: 10 * 1024 ** 3,
              freedBytes: 0,
              removed: [],
              refused: [
                {
                  recordId: "original-6000",
                  objectStorageKey: "common-data/image/ab/abcdef",
                  sizeBytes: 8 * 1024 ** 2,
                  kind: "original",
                  reason: "no-canonical",
                  detail:
                    "the original has no canonical stand-in, so it would leave nothing to show here",
                },
              ],
              eligibleBytes: 8 * 1024 ** 2,
              dryRun: (call.body as { dryRun: boolean }).dryRun,
              cloudReachable: true,
            },
          }),
        }),
      );
      const user = userEvent.setup();
      render(<StandInsSection />);
      const panel = await freeUpSpacePanel();
      await user.click(panel.getByRole("button", { name: "Estimate" }));
      await panel.findByRole("status");
      await user.click(panel.getByRole("button", { name: "Free up space" }));
      await waitFor(() => expect(calls.at(-1)!.body).toMatchObject({ dryRun: false }));

      await waitFor(() => {
        const text = panel.getByRole("status").textContent ?? "";
        expect(text).toMatch(/Kept 1\b/);
        expect(text).not.toMatch(/cloud could not/i);
      });
    },
  );

  it("asks for a fresh estimate when the scope changes", async () => {
    const user = userEvent.setup();
    render(<StandInsSection />);
    const panel = await freeUpSpacePanel();
    await user.click(panel.getByRole("button", { name: "Estimate" }));
    await panel.findByRole("status");
    await user.selectOptions(
      screen.getByLabelText("What to remove"),
      "originals-and-above-ceiling",
    );
    expect(
      (panel.getByRole("button", { name: "Free up space" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it.each([
    ["there is no cloud to prove anything against", {}, "not connected to a cloud"],
    [
      "the account has no common data (RESIDENCY-1142)",
      { library: { syncs: false, reason: "no-common-data" } },
      "No space freed. This account has no common data",
    ],
  ])("says so when %s", async (_, more, text) => {
    vi.stubGlobal(
      "fetch",
      stubFetch({
        "GET /api/residency/stand-ins": () => ({ body: STAND_INS }),
        "POST /api/residency/free-up-space": () => ({
          body: {
            requestedBytes: 1,
            freedBytes: 0,
            removed: [],
            refused: [],
            eligibleBytes: 0,
            dryRun: true,
            cloudReachable: false,
            ...more,
          },
        }),
      }),
    );
    const user = userEvent.setup();
    render(<StandInsSection />);
    const panel = await freeUpSpacePanel();
    await user.click(panel.getByRole("button", { name: "Estimate" }));
    expect((await panel.findByRole("status")).textContent).toContain(text);
  });

  it("explains an offline data server rather than failing", async () => {
    vi.stubGlobal(
      "fetch",
      stubFetch({
        "GET /api/residency/stand-ins": () => ({
          status: 503,
          body: { offline: true, error: "down" },
        }),
      }),
    );
    render(<StandInsSection />);
    expect(await screen.findByText(/isn't running/)).toBeTruthy();
  });

  describe("reclaiming deleted files", () => {
    it("reclaims only from an estimate, like every other destructive pass", async () => {
      const user = userEvent.setup();
      render(<StandInsSection />);
      const reap = await panel("Reclaim deleted files");
      const run = reap.getByRole("button", { name: "Reclaim" }) as HTMLButtonElement;
      expect(run.disabled).toBe(true);

      await user.click(reap.getByRole("button", { name: "Estimate" }));
      expect((await reap.findByRole("status")).textContent).toMatch(
        /^Would reclaim 2 GiB from 1 file\(s\), of 3 deleted more than 30 days ago\. Kept 1\./,
      );
      expect(calls.at(-1)!.body).toEqual({ dryRun: true });

      await user.click(run);
      expect((await reap.findByRole("status")).textContent).toMatch(/^Reclaimed 2 GiB/);
      expect(calls.at(-1)!.body).toEqual({ dryRun: false });
      // Spent: another pass needs another estimate.
      expect(run.disabled).toBe(true);
    });

    it("says it does not know the window rather than reporting a clean run", async () => {
      // A host that cannot read the deployment's settings reaps nothing, because
      // reaping to the default under a deployment whose operator chose a year
      // would destroy bytes the person was promised.
      vi.stubGlobal(
        "fetch",
        stubFetch({
          "GET /api/residency/stand-ins": () => ({ body: STAND_INS }),
          "POST /api/residency/reap": () => ({
            body: reapReport({
              retentionDays: null,
              reaped: [],
              reclaimedBytes: 0,
              refused: [],
              // The read says which of its ways of failing happened, so the
              // operator sees whether to wait for bytes or to fix a file.
              retentionProblems: [
                "reading the deployment's settings failed: the cloud answered 503",
              ],
            }),
          }),
        }),
      );
      const user = userEvent.setup();
      render(<StandInsSection />);
      const reap = await panel("Reclaim deleted files");
      await user.click(reap.getByRole("button", { name: "Estimate" }));
      const status = (await reap.findByRole("status")).textContent;
      expect(status).toMatch(/cannot read the deployment's settings/);
      expect(status).toMatch(/the cloud answered 503/);
    });

    it("names the deep-archive exception, so its standing cost stays visible", async () => {
      vi.stubGlobal(
        "fetch",
        stubFetch({
          "GET /api/residency/stand-ins": () => ({ body: STAND_INS }),
          "POST /api/residency/reap": () => ({ body: reapReport({ archivedSkipped: 4 }) }),
        }),
      );
      const user = userEvent.setup();
      render(<StandInsSection />);
      const reap = await panel("Reclaim deleted files");
      await user.click(reap.getByRole("button", { name: "Estimate" }));
      expect((await reap.findByRole("status")).textContent).toMatch(
        /4 sit in deep archive, which charges a minimum storage period/,
      );
    });
  });

  describe("checking sync integrity", () => {
    it("reports each channel's counts and what diverged", async () => {
      const user = userEvent.setup();
      render(<StandInsSection />);
      const verify = await panel("Check sync integrity");
      await user.click(verify.getByRole("button", { name: "Check now" }));
      expect((await verify.findByRole("status")).textContent).toMatch(
        /starkeep-drive — 120 rows here, 118 in the cloud — 1 missing in the cloud/,
      );
    });

    it("does not read as agreed while files are still to upload", async () => {
      // Rows reach the cloud ahead of their files, so equal row counts are not
      // a backed-up library.
      vi.stubGlobal(
        "fetch",
        stubFetch({
          "GET /api/residency/stand-ins": () => ({ body: STAND_INS }),
          "POST /api/sync/verify": () => ({
            body: {
              channels: [
                {
                  appId: "starkeep-drive",
                  result: {
                    supported: true,
                    settled: true,
                    localRows: 120,
                    peerRows: 120,
                    missingAtPeer: 0,
                    missingLocally: 0,
                    pendingUpload: 0,
                    pendingDownload: 0,
                    filesOwed: 10000,
                    filesOwedCapped: true,
                  },
                  error: null,
                },
              ],
            },
          }),
        }),
      );
      const user = userEvent.setup();
      render(<StandInsSection />);
      const verify = await panel("Check sync integrity");
      await user.click(verify.getByRole("button", { name: "Check now" }));
      const line = (await verify.findByRole("status")).textContent;
      expect(line).toMatch(/120 rows here, 120 in the cloud — 10000\+ files still to upload/);
      expect(line).not.toMatch(/agreed/);
    });

    it("says a peer that could not answer did not agree", async () => {
      // Reporting zero divergence for a peer that cannot answer the digest would read
      // as "verified", which is the one thing it is not.
      vi.stubGlobal(
        "fetch",
        stubFetch({
          "GET /api/residency/stand-ins": () => ({ body: STAND_INS }),
          "POST /api/sync/verify": () => ({
            body: {
              channels: [
                {
                  appId: "photos",
                  result: {
                    supported: false,
                    settled: false,
                    localRows: 0,
                    peerRows: 0,
                    missingAtPeer: 0,
                    missingLocally: 0,
                    pendingUpload: 0,
                    pendingDownload: 0,
                    filesOwed: 0,
                    filesOwedCapped: false,
                  },
                  error: null,
                },
              ],
            },
          }),
        }),
      );
      const user = userEvent.setup();
      render(<StandInsSection />);
      const verify = await panel("Check sync integrity");
      await user.click(verify.getByRole("button", { name: "Check now" }));
      expect((await verify.findByRole("status")).textContent).toMatch(/did not answer the check/);
    });

    it.each([
      [
        { missingLocally: 1 },
        "7 rows here, 7 in the cloud — 1 missing here, fetching it again",
        false,
      ],
      [
        { missingLocally: 3, missingAtPeer: 2 },
        "7 rows here, 7 in the cloud — 3 missing here, fetching them again, 2 missing in the cloud",
        true,
      ],
      [
        { settled: false, pendingUpload: 4, pendingDownload: 5 },
        "7 rows here, 7 in the cloud — 4 still to upload, 5 still to download",
        false,
      ],
      [{ settled: false }, "7 rows here, 7 in the cloud — changes still moving", false],
      [
        { settled: false, filesOwed: 2 },
        "7 rows here, 7 in the cloud — changes still moving, 2 files still to upload",
        false,
      ],
      [{}, "7 rows here, 7 in the cloud — agreed", false],
      [{ localRows: 1, peerRows: 1 }, "1 row here, 1 in the cloud — agreed", false],
    ])("writes %j as %j", async (result, line, red) => {
      vi.stubGlobal(
        "fetch",
        stubFetch({
          "GET /api/residency/stand-ins": () => ({ body: STAND_INS }),
          "GET /api/sync/not-stored": () => ({ body: { protocolVersion: "1.3.0", channels: [] } }),
          "POST /api/sync/verify": () => ({
            body: {
              channels: [
                {
                  appId: "photos",
                  result: {
                    supported: true,
                    settled: true,
                    localRows: 7,
                    peerRows: 7,
                    missingAtPeer: 0,
                    missingLocally: 0,
                    pendingUpload: 0,
                    pendingDownload: 0,
                    filesOwed: 0,
                    filesOwedCapped: false,
                    ...result,
                  },
                  error: null,
                },
              ],
            },
          }),
        }),
      );
      const user = userEvent.setup();
      render(<StandInsSection />);
      const verify = await panel("Check sync integrity");
      await user.click(verify.getByRole("button", { name: "Check now" }));
      const list = await verify.findByRole("status");
      expect(list.textContent).toBe(`photos — ${line}`);
      expect(list.querySelector(".text-destructive") !== null).toBe(red);
    });

    describe("with a change that this computer could not store", () => {
      const CHANGED_AT = new Date(new Date().getFullYear(), 11, 26, 9, 14).getTime();
      const photo = {
        at: { wallTime: CHANGED_AT, counter: 2, nodeId: "phone-1" },
        change: { kind: "record", recordId: "r1", fileName: "photo-1.jpg", type: "image/jpeg" },
        cause: "other",
        error: "the row does not store",
        holdsBack: true,
      };
      const story = {
        ...photo,
        change: {
          kind: "appRow",
          appId: "photos",
          table: "stories",
          rowId: "story-1",
          fileName: null,
        },
        cause: "app-too-old",
        error: 'table "stories" not declared for app "photos"',
      };
      const PHOTOS = { appId: "photos", app: { name: "Photos", version: "1.0.0" } };
      const DRIVE = { appId: "starkeep-drive", app: null };

      /** What the data server answers, which a test changes on the way. */
      let missing: number;
      let notStored: () => { status?: number; body: unknown };
      /** Photos as Admin's app list holds it. */
      let photosApp: Record<string, unknown>;
      beforeEach(() => {
        photosApp = {
          appId: "photos",
          status: "active",
          sourceDir: "~/apps/photos",
          manifest: { id: "photos", name: "Photos", version: "1.0.0" },
        };
      });

      /** Shows the section after one check of `channel`, with `changes` that did not store. */
      async function check(
        channel: { appId: string; app: { name: string; version: string } | null },
        changes: unknown[],
        result: Record<string, unknown> = {},
      ) {
        missing = 1;
        notStored = () => ({
          body: {
            protocolVersion: "1.3.0",
            channels: changes.length > 0 ? [{ ...channel, changes }] : [],
          },
        });
        vi.stubGlobal(
          "fetch",
          stubFetch({
            "GET /api/residency/stand-ins": () => ({ body: STAND_INS }),
            "GET /api/sync/not-stored": () => notStored(),
            "GET /api/apps/list": () => ({ body: { apps: [photosApp] } }),
            "POST /api/sync/verify": () => ({
              body: {
                channels: [
                  {
                    appId: channel.appId,
                    result: {
                      supported: true,
                      settled: true,
                      localRows: 121 - missing,
                      peerRows: 121,
                      missingAtPeer: 0,
                      missingLocally: missing,
                      pendingUpload: 0,
                      pendingDownload: 0,
                      filesOwed: 0,
                      filesOwedCapped: false,
                      ...result,
                    },
                    error: null,
                  },
                ],
              },
            }),
          }),
        );
        const user = userEvent.setup({
          advanceTimers: (ms) => void (vi.isFakeTimers() && vi.advanceTimersByTime(ms)),
        });
        render(<StandInsSection />, { wrapper: MemoryRouter });
        const verify = await panel("Check sync integrity");
        await user.click(verify.getByRole("button", { name: "Check now" }));
        const list = await verify.findByRole("status");
        return { user, verify, list };
      }

      const checks = () => calls.filter(({ url }) => url === "/api/sync/verify").length;

      afterEach(() => {
        vi.useRealTimers();
      });

      it("[SYNC-048] says that the computer fetches a lost change again", async () => {
        const { verify, list } = await check(DRIVE, []);
        expect(list.textContent).toBe(
          "starkeep-drive — 120 rows here, 121 in the cloud — 1 missing here, fetching it again",
        );
        expect(list.querySelector(".text-destructive")).toBeNull();
        expect(verify.queryByRole("group")).toBeNull();
      });

      it("[SYNC-735] says that the app is too old for the change", async () => {
        const { verify, list } = await check(PHOTOS, [story]);
        expect(list.textContent).toMatch(
          /^photos — 120 rows here, 121 in the cloud — 1 missing here/,
        );
        expect(list.textContent).not.toMatch(/fetching/);
        expect(list.querySelector(".text-destructive")?.textContent).toMatch(/1 missing here$/);
        const entry = verify.getByRole("group", { name: "stories" });
        expect(entry.textContent).toMatch(/^stories · changed Dec 26, 9:14\sAM/);
        expect(entry.textContent).toContain("Photos on this computer is too old for this change.");
        expect(entry.textContent).toContain("Newer changes from the same device wait too.");
        expect(within(entry).queryByRole("button", { name: "Try again" })).toBeNull();
      });

      it("[SYNC-736] leads to the update once the app's folder holds another version", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const { verify } = await check(PHOTOS, [story]);
        expect(verify.queryByRole("link", { name: "Update Photos" })).toBeNull();
        photosApp["sourceState"] = "changed";
        await vi.advanceTimersByTimeAsync(10_000);
        const link = await verify.findByRole("link", { name: "Update Photos" });
        expect(link.getAttribute("href")).toBe("/?update=photos");
        expect(verify.getByRole("group").textContent).not.toMatch(/Get the newer version/);
      });

      it("[SYNC-741] names the folder that needs the newer version", async () => {
        const { verify } = await check(PHOTOS, [story]);
        const entry = verify.getByRole("group", { name: "stories" });
        expect(entry.textContent).toContain("Get the newer version into ~/apps/photos first.");
        expect(within(entry).queryByRole("link")).toBeNull();
      });

      it("[SYNC-737] leads from a field that the app lacks to the update, and goes once the change arrived", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        photosApp = {
          appId: "todo",
          status: "active",
          sourceDir: "~/apps/todo",
          sourceState: "changed",
          manifest: { id: "todo", name: "Todo", version: "1.0.0" },
        };
        const task = {
          ...story,
          change: { ...story.change, appId: "todo", table: "tasks", rowId: "task-1" },
          error: 'the table "tasks" of todo has no field "due" here',
        };
        const todo = { appId: "todo", app: { name: "Todo", version: "1.0.0" } };
        const { verify } = await check(todo, [task]);
        const entry = verify.getByRole("group", { name: "tasks" });
        expect(entry.textContent).toContain("Todo on this computer is too old for this change.");
        expect(entry.textContent).not.toContain("no field");
        const link = within(entry).getByRole("link", { name: "Update Todo" });
        expect(link.getAttribute("href")).toBe("/?update=todo");
        expect(within(entry).queryByRole("button", { name: "Try again" })).toBeNull();

        missing = 0;
        notStored = () => ({ body: { protocolVersion: "1.5.0", channels: [] } });
        await vi.advanceTimersByTimeAsync(10_000);
        await waitFor(() => expect(verify.queryByRole("group")).toBeNull());
        await waitFor(() => expect(verify.getByRole("status").textContent).toMatch(/agreed$/));
      });

      it("[SYNC-738] leads to the section that frees space on a full disk", async () => {
        const full = { ...photo, cause: "disk-full", error: "database or disk is full" };
        const { verify, list } = await check(DRIVE, [full], {
          settled: false,
          missingLocally: 0,
          pendingDownload: 400,
        });
        expect(list.textContent).toContain("400 still to download");
        const entry = verify.getByRole("group", { name: "photo-1.jpg" });
        expect(entry.textContent).toContain("This computer's disk is full.");
        const link = within(entry).getByRole("link", { name: "Free up space" });
        const target = document.querySelector(link.getAttribute("href")!);
        expect(target?.getAttribute("aria-label")).toBe("Free up space");
      });

      it("[SYNC-739] shows any other error, and checks again on request", async () => {
        const { user, verify } = await check(DRIVE, [photo]);
        const entry = verify.getByRole("group", { name: "photo-1.jpg" });
        expect(entry.textContent).toContain("the row does not store");
        missing = 0;
        notStored = () => ({ body: { protocolVersion: "1.3.0", channels: [] } });
        await user.click(within(entry).getByRole("button", { name: "Try again" }));
        await waitFor(() =>
          expect(verify.getByRole("status").textContent).toBe(
            "starkeep-drive — 121 rows here, 121 in the cloud — agreed",
          ),
        );
        expect(checks()).toBe(2);
      });

      it("leaves the keyboard focus on Try again while the check runs, and starts no second check", async () => {
        const { user, verify } = await check(DRIVE, [photo]);
        const answer = globalThis.fetch;
        let finish = () => {};
        const running = new Promise<void>((resolve) => (finish = resolve));
        vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) => {
          if (args[0] === "/api/sync/verify") await running;
          return answer(...args);
        });
        const again = verify.getByRole<HTMLButtonElement>("button", { name: "Try again" });
        again.focus();
        await user.keyboard("{Enter}");
        await verify.findByRole("button", { name: "Checking…" });
        // A browser takes the focus from a disabled button, and jsdom does not.
        expect(again.disabled).toBe(false);
        expect(again.getAttribute("aria-disabled")).toBe("true");
        await user.keyboard("{Enter}");
        finish();
        await verify.findByRole("button", { name: "Check now" });
        expect(checks()).toBe(2);
        expect(again.getAttribute("aria-disabled")).toBe("false");
        expect(document.activeElement).toBe(again);
      });

      it("does not have a screen reader read the whole list for a change inside an entry", async () => {
        const { verify } = await check(DRIVE, [photo]);
        // The list is a status, which a screen reader reads whole by default.
        expect(verify.getByRole("group").getAttribute("aria-atomic")).toBe("false");
      });

      it("[SYNC-740] names a photo and a label, without the label's value", async () => {
        const label = {
          ...photo,
          at: { ...photo.at, nodeId: "tablet-1" },
          change: { kind: "label", recordId: "r2", key: "faces" },
          labelledFile: "photo-2.jpg",
        };
        const unknown = {
          ...label,
          at: { ...photo.at, nodeId: "tablet-2" },
          labelledFile: null,
        };
        const { verify } = await check(DRIVE, [photo, label, unknown]);
        const names = verify.getAllByRole("group").map((e) => e.getAttribute("aria-label"));
        expect(names).toEqual(["photo-1.jpg", "faces · photo-2.jpg", "faces"]);
      });

      it("[SYNC-743] does not say that newer changes wait when none does", async () => {
        const { verify, list } = await check(DRIVE, [{ ...photo, holdsBack: false }]);
        expect(verify.getByRole("group").textContent).not.toMatch(/Newer changes/);
        expect(list.textContent).not.toMatch(/fetching/);
      });

      it("[SYNC-744] copies the IDs, times, versions and the error, and no name", async () => {
        const { user, verify } = await check(PHOTOS, [story]);
        await user.click(verify.getByRole("button", { name: "Copy details" }));
        expect(await verify.findByRole("button", { name: "Copied" })).toBeTruthy();
        const lines = (await navigator.clipboard.readText()).split("\n");
        expect(lines).toEqual([
          "Change: row story-1 of table stories",
          `Changed: ${new Date(CHANGED_AT).toISOString()}, counter 2, by device phone-1`,
          expect.stringMatching(/^Copied: \d{4}-\d\d-\d\dT/),
          "App: photos 1.0.0",
          "Starkeep protocol: 1.3.0",
          "Cause: app-too-old",
          'Error: table "stories" not declared for app "photos"',
        ]);
      });

      it("leaves the file's name out of the copied details", async () => {
        const { user, verify } = await check(DRIVE, [photo]);
        await user.click(verify.getByRole("button", { name: "Copy details" }));
        const copied = await navigator.clipboard.readText();
        expect(copied).toContain("Change: record r1 (image/jpeg)");
        expect(copied).not.toContain("photo-1.jpg");
      });

      it("takes the entry away once the change arrived, and checks once more", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const { verify } = await check(DRIVE, [photo]);
        expect(verify.getAllByRole("group")).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(10_000);
        // The change still does not store, so the check does not run again.
        expect(checks()).toBe(1);

        missing = 0;
        notStored = () => ({ body: { protocolVersion: "1.3.0", channels: [] } });
        await vi.advanceTimersByTimeAsync(10_000);
        await waitFor(() => expect(verify.getByRole("status").textContent).toMatch(/agreed$/));
        expect(verify.queryByRole("group")).toBeNull();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(checks()).toBe(2);
      });

      it("checks once more when the last entry of one channel goes and another channel keeps one", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const { user, verify } = await check(DRIVE, [photo]);
        const drive = { ...DRIVE, changes: [photo] };
        const photos = { ...PHOTOS, changes: [story] };
        notStored = () => ({ body: { protocolVersion: "1.3.0", channels: [drive, photos] } });
        const again = await verify.findByRole("button", { name: "Check now" });
        await user.click(again);
        await waitFor(() => expect((again as HTMLButtonElement).disabled).toBe(false));
        await vi.advanceTimersByTimeAsync(10_000);
        expect(checks()).toBe(2);

        notStored = () => ({ body: { protocolVersion: "1.3.0", channels: [photos] } });
        await vi.advanceTimersByTimeAsync(10_000);
        await waitFor(() => expect(checks()).toBe(3));
        await vi.advanceTimersByTimeAsync(30_000);
        expect(checks()).toBe(3);
      });

      it("keeps the entry while the data server does not answer", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const { verify } = await check(DRIVE, [photo]);
        notStored = () => ({ status: 503, body: { offline: true } });
        await vi.advanceTimersByTimeAsync(20_000);
        expect(verify.getAllByRole("group")).toHaveLength(1);
        expect(checks()).toBe(1);
      });

      it("promises no repair when the data server does not say what did not store", async () => {
        const { list, user, verify } = await check(DRIVE, [photo]);
        notStored = () => ({ status: 404, body: { error: "Not found" } });
        await user.click(verify.getByRole("button", { name: "Check now" }));
        await waitFor(() => expect(verify.queryByRole("group")).toBeNull());
        expect(list.textContent).toMatch(/1 missing here$/);
        expect(list.querySelector(".text-destructive")).not.toBeNull();
      });
    });

    it("says so when no channel is running", async () => {
      vi.stubGlobal(
        "fetch",
        stubFetch({
          "GET /api/residency/stand-ins": () => ({ body: STAND_INS }),
          "POST /api/sync/verify": () => ({ body: { channels: [] } }),
        }),
      );
      const user = userEvent.setup();
      render(<StandInsSection />);
      const verify = await panel("Check sync integrity");
      await user.click(verify.getByRole("button", { name: "Check now" }));
      expect((await verify.findByRole("status")).textContent).toMatch(/No sync channels/);
    });
  });
});

describe("the trash window", () => {
  it("shows the deployment's window and saves a change through the settings route", async () => {
    const saved: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      stubFetch({
        "GET /api/residency/stand-ins": () => ({ body: STAND_INS }),
        "GET /api/deployment-settings": () => ({ body: { retentionDays: 30 } }),
        "PUT /api/deployment-settings": (call) => {
          saved.push(call.body);
          return { body: { ok: true } };
        },
      }),
    );
    const user = userEvent.setup();
    render(<StandInsSection />);
    const reap = await panel("Reclaim deleted files");
    const input = await reap.findByLabelText("Days a deleted item is kept");
    expect((input as HTMLInputElement).value).toBe("30");
    expect(reap.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(true);

    await user.clear(input);
    await user.type(input, "90");
    await user.click(reap.getByRole("button", { name: "Save" }));
    expect(await reap.findByText(/use 90 days within a minute/)).toBeTruthy();
    expect(saved).toEqual([{ change: { trash: { retentionDays: 90 } } }]);
  });
});
