/**
 * @vitest-environment jsdom
 *
 * The page: the table, the sidebar and the live-update wiring.
 *
 * Two hundred lines of rendering and one `EventSource` subscription had no test
 * at all, and the subscription is the part a framework change can break without
 * changing a status code anywhere. `fetch` answers from fixtures and
 * `EventSource` is a stub the test can kick, so what is under test is the
 * component's own behaviour rather than the server's.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import { App as DrivePage } from "../src/App";
import { api } from "../src/api";
import { LDS_URL } from "../src/lib/drive-client";
import { SWITCH_OFF_TEXT } from "../src/PublicLinks";
import {
  FakeLds,
  fakeRecord,
  installDriveRegistry,
  removeCloudConfig,
  removeDriveRegistry,
  writeCloudConfig,
} from "./fake-lds";

interface Row {
  id: string;
  type?: string;
  category?: string;
  origin_app_id?: string;
  updated_at?: string;
  size_bytes?: number | null;
  original_filename?: string | null;
  object_storage_key?: string | null;
  sync_status: string;
  known_here?: boolean;
  cloud_availability?: string | null;
  has_stand_in?: boolean;
}

/** The last stub EventSource the page opened, so a test can kick it. */
let opened: StubEventSource[] = [];

class StubEventSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readyState = 1;
  closed = false;
  constructor(public url: string) {
    super();
    opened.push(this);
  }
  close(): void {
    this.closed = true;
    this.readyState = StubEventSource.CLOSED;
  }
  /** What an LDS kick looks like from the browser's side. */
  kick(): void {
    if (this.closed) return;
    const event = new MessageEvent("message", { data: "" });
    this.onmessage?.(event);
    this.dispatchEvent(event);
  }
  /**
   * What the browser does when its reconnect gets a non-200 answer, as Drive's
   * proxy gives while the data server is down: it fails the connection, sets
   * `readyState` to CLOSED and never tries again.
   */
  fail(): void {
    this.readyState = StubEventSource.CLOSED;
    const event = new Event("error");
    this.onerror?.(event);
    this.dispatchEvent(event);
  }
}

/** The observers that wait for the end of a list to come near the screen. */
let atTheEnd = new Set<() => void>();

class StubIntersectionObserver {
  private readonly reached: () => void;
  constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
    this.reached = () => callback([{ isIntersecting: true }]);
  }
  observe(): void {
    atTheEnd.add(this.reached);
  }
  disconnect(): void {
    atTheEnd.delete(this.reached);
  }
}

/** Bring the end of the list near the screen once. The page watches for it just after it shows the rows. */
async function comeNearTheEnd(): Promise<void> {
  await waitFor(() => expect(atTheEnd.size).toBeGreaterThan(0));
  act(() => atTheEnd.forEach((reached) => reached()));
}

/** Scroll to the end of what is loaded, as often as the list grows. */
async function scrollToTheEnd(): Promise<void> {
  await waitFor(
    () => {
      act(() => atTheEnd.forEach((reached) => reached()));
      expect(screen.queryByText("Loading more…")).toBeNull();
    },
    { timeout: 25_000, interval: 5 },
  );
}

/** What each route answers. Reassigned per test. */
let typesBody: unknown;
let recordsBody: unknown;
let recordsStatus = 200;
/** Every /api/records URL the page asked for, in order. */
let recordsCalls: string[] = [];
let linksBody: unknown;
/** Every write to /api/public-links, with its body. */
let linkWrites: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
let createStatus = 201;
let createBody: unknown;

function row(over: Partial<Row> = {}): Row {
  return {
    id: "rec-1",
    type: "image/png",
    category: "image",
    origin_app_id: "starkeep-photos",
    updated_at: "2026-01-01T00:00:00Z",
    size_bytes: 2048,
    original_filename: "holiday.png",
    object_storage_key: "obj/abc",
    sync_status: "synced",
    known_here: true,
    has_stand_in: true,
    ...over,
  };
}

beforeEach(() => {
  opened = [];
  recordsCalls = [];
  recordsStatus = 200;
  typesBody = { types: [{ record_type: "image/png", count: 1 }], cloud: { available: true } };
  recordsBody = { records: [row()], cloud: { available: true } };
  linksBody = { available: true, mayPublish: true, links: [] };
  linkWrites = [];
  createStatus = 201;
  createBody = {
    link: {
      id: "s-1",
      recordId: "rec-1",
      serves: "stand-in",
      title: "holiday.png",
      url: "https://d1.cloudfront.net/public-shares/TTTTTTTTTTTTTTTTTTTTTT/file/holiday.png",
      createdAtMs: 1,
      expiresAtMs: null,
    },
  };

  atTheEnd = new Set();
  vi.stubGlobal("EventSource", StubEventSource);
  vi.stubGlobal("IntersectionObserver", StubIntersectionObserver);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      if (input.startsWith("/api/types")) return Response.json(typesBody);
      if (input.startsWith("/api/public-links")) {
        if (!init?.method || init.method === "GET") return Response.json(linksBody);
        linkWrites.push({
          method: init.method,
          url: input,
          body: JSON.parse((init.body as string | undefined) ?? "{}") as Record<string, unknown>,
        });
        return Response.json(createBody, { status: createStatus });
      }
      recordsCalls.push(input);
      const changes = input === "/api/records/refresh" ? { gone: [], next: null } : {};
      return Response.json({ ...changes, ...(recordsBody as object) }, { status: recordsStatus });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the records table", () => {
  it("lists a record with its origin app, sync badge and size", async () => {
    render(<DrivePage />);

    const tr = await screen.findByRole("row", { name: /holiday\.png/ });
    expect(within(tr).getByText("Synced")).toBeDefined();
    expect(within(tr).getByText("starkeep-photos")).toBeDefined();
    expect(within(tr).getByText("2.0 KB")).toBeDefined();
  });

  it("links the name to the bytes when the file is on this device", async () => {
    render(<DrivePage />);

    const link = await screen.findByRole("link", { name: "holiday.png" });
    expect(link.getAttribute("href")).toBe("/api/records/rec-1/file?name=holiday.png");
  });

  it("leaves a cloud-only row unlinked, because its bytes are not here", async () => {
    recordsBody = {
      records: [
        row({ sync_status: "cloud-only", known_here: false, original_filename: "remote.png" }),
      ],
      cloud: { available: true },
    };
    render(<DrivePage />);

    await screen.findByRole("row", { name: /remote\.png/ });
    expect(screen.queryByRole("link", { name: "remote.png" })).toBeNull();
  });

  it.fails(
    "says on the name of a cloud-only row that the file has not reached this computer yet (DRIVE-035)",
    async () => {
      // STA-180: the name is plain text with no explanation.
      recordsBody = {
        records: [
          row({ sync_status: "cloud-only", known_here: false, original_filename: "plan.md" }),
        ],
        cloud: { available: true },
      };
      render(<DrivePage />);

      await screen.findByRole("row", { name: /plan\.md/ });
      expect(screen.queryByRole("link", { name: "plan.md" })).toBeNull();
      const name = screen.getByText("plan.md");
      fireEvent.mouseOver(name);
      fireEvent.mouseEnter(name);
      const cell = name.closest("td")!;
      const said = [
        cell.textContent,
        ...[cell, ...cell.querySelectorAll("*")].map((el) => el.getAttribute("title")),
        screen.queryByRole("tooltip")?.textContent,
      ]
        .filter(Boolean)
        .join(" ");
      expect(said).toMatch(/(not|n't) (yet )?(reached|on) this computer/i);
    },
  );

  it("says so when there are no files yet", async () => {
    recordsBody = { records: [], cloud: { available: true } };
    render(<DrivePage />);

    expect(await screen.findByText("No files yet.")).toBeDefined();
  });

  it("surfaces a failed load instead of rendering an empty table", async () => {
    recordsStatus = 503;
    recordsBody = { error: "Starkeep Drive is not installed locally" };
    render(<DrivePage />);

    expect(await screen.findByText(/not installed locally/)).toBeDefined();
  });

  it("warns when the cloud view is unavailable, and still shows the local rows", async () => {
    recordsBody = { records: [row()], cloud: { available: false, error: "not signed in" } };
    render(<DrivePage />);

    expect(await screen.findByText(/Showing local data only.*not signed in/)).toBeDefined();
    expect(screen.getByRole("row", { name: /holiday\.png/ })).toBeDefined();
  });
});

describe("the type sidebar", () => {
  it("lists a chip per type, with its count", async () => {
    typesBody = {
      types: [
        { record_type: "image/png", count: 3 },
        { record_type: "document/pdf", count: 1 },
      ],
      cloud: { available: true },
    };
    render(<DrivePage />);

    expect(await screen.findByRole("button", { name: "image/png (3)" })).toBeDefined();
    expect(screen.getByRole("button", { name: "document/pdf (1)" })).toBeDefined();
  });

  it("re-asks for the records filtered when a chip is clicked", async () => {
    render(<DrivePage />);
    const chip = await screen.findByRole("button", { name: "image/png (1)" });

    chip.click();

    await waitFor(() => {
      expect(recordsCalls).toContain("/api/records?type=image%2Fpng");
    });
  });

  it("goes back to everything when All is clicked", async () => {
    render(<DrivePage />);
    (await screen.findByRole("button", { name: "image/png (1)" })).click();
    await waitFor(() => expect(recordsCalls.length).toBe(2));

    screen.getByRole("button", { name: "All" }).click();

    await waitFor(() => expect(recordsCalls[2]).toBe("/api/records"));
  });
});

describe("live updates", () => {
  it("subscribes to the same-origin SSE proxy", async () => {
    render(<DrivePage />);

    await waitFor(() => expect(opened.length).toBe(1));
    expect(opened[0].url).toBe("/api/events");
  });

  it("re-fetches the records when a kick arrives, with no reload", async () => {
    render(<DrivePage />);
    await screen.findByRole("row", { name: /holiday\.png/ });
    const before = recordsCalls.length;

    recordsBody = {
      records: [row(), row({ id: "rec-2", original_filename: "just-added.png" })],
      cloud: { available: true },
    };
    opened[0].kick();

    expect(await screen.findByRole("row", { name: /just-added\.png/ })).toBeDefined();
    expect(recordsCalls.length).toBeGreaterThan(before);
  });

  it.fails(
    "keeps updating after the data server restarts, even when the browser's reconnect found it down (DRIVE-020)",
    async () => {
      // STA-175: when the data server is still down at the browser's reconnect,
      // Drive's /api/events proxy answers 502, the browser closes the stream for
      // good, and Drive stops updating until the member reloads the page.
      render(<DrivePage />);
      await screen.findByRole("row", { name: /holiday\.png/ });
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        opened[0]!.fail();

        // The data server runs again, and the member imports a photo with Photos.
        recordsBody = {
          records: [row(), row({ id: "rec-2", original_filename: "just-added.png" })],
          cloud: { available: true },
        };
        await vi.advanceTimersByTimeAsync(60_000);
        for (const stream of opened.slice(1)) stream.kick();

        await waitFor(() => expect(tableRows().join(" | ")).toContain("just-added.png"));
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("does not replace the table with a loading state on a live refresh", async () => {
    // A silent refresh is the point: flashing "Loading…" on every remote write
    // would make an idle page unreadable.
    render(<DrivePage />);
    await screen.findByRole("row", { name: /holiday\.png/ });

    opened[0].kick();

    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.getByRole("row", { name: /holiday\.png/ })).toBeDefined();
  });

  it("closes the stream when the page goes away", async () => {
    const { unmount } = render(<DrivePage />);
    await waitFor(() => expect(opened.length).toBe(1));

    unmount();

    expect(opened[0].closed).toBe(true);
  });

  it("keeps one stream open across a type change", async () => {
    // The loaders' identity changes with the filter; reconnecting the
    // EventSource each time would drop kicks in the gap.
    render(<DrivePage />);
    await waitFor(() => expect(opened.length).toBe(1));

    (await screen.findByRole("button", { name: "image/png (1)" })).click();
    await waitFor(() => expect(recordsCalls.length).toBe(2));

    expect(opened.length).toBe(1);
    expect(opened[0].closed).toBe(false);
  });
});

describe("sharing a link", () => {
  async function openDialog(over: Partial<Row> = {}) {
    recordsBody = { records: [row(over)], cloud: { available: true } };
    render(<DrivePage />);
    const tr = await screen.findByRole("row", { name: /holiday|notes/ });
    const button = within(tr).getByRole("button", { name: "Share link…" });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    button.click();
    return screen.findByRole("dialog", { name: "Share link" });
  }

  it("is offered for a synced or cloud-only row, and for no other", async () => {
    recordsBody = {
      records: [
        row({ id: "a", original_filename: "here.png", sync_status: "synced" }),
        row({ id: "b", original_filename: "away.png", sync_status: "cloud-only" }),
        row({ id: "c", original_filename: "local.png", sync_status: "local-only" }),
        row({ id: "d", original_filename: "coming.png", sync_status: "not-in-cloud-yet" }),
        row({ id: "e", original_filename: "unsure.png", sync_status: "unknown" }),
        row({ id: "f", original_filename: "changed.png", sync_status: "modified-locally" }),
      ],
      cloud: { available: true },
    };
    render(<DrivePage />);
    const button = async (name: RegExp) =>
      within(await screen.findByRole("row", { name })).getByRole("button", {
        name: "Share link…",
      }) as HTMLButtonElement;
    await waitFor(async () => expect((await button(/here\.png/)).disabled).toBe(false));
    expect((await button(/away\.png/)).disabled).toBe(false);
    const local = await button(/local\.png/);
    expect(local.disabled).toBe(true);
    expect(local.title).toBe("This file is not in the cloud yet.");
    const coming = await button(/coming\.png/);
    expect(coming.disabled).toBe(true);
    expect(coming.title).toBe("This file is not in the cloud yet.");
    const changed = await button(/changed\.png/);
    expect(changed.disabled).toBe(true);
    expect(changed.title).toBe("This file has changes that are not in the cloud yet.");
    const unsure = await button(/unsure\.png/);
    expect(unsure.disabled).toBe(true);
    expect(unsure.title).toBe("Drive does not know whether the cloud holds this file.");
  });

  it("shares a photo's stand-in by default, and says what a visitor sees", async () => {
    const dialog = await openDialog();
    const standIn = within(dialog).getByRole("radio", { name: /Largest stand-in/ });
    expect((standIn as HTMLInputElement).checked).toBe(true);
    expect(within(dialog).getByText(/no location or camera details/)).toBeDefined();

    within(dialog).getByRole("button", { name: "Create link" }).click();

    await waitFor(() => expect(linkWrites).toHaveLength(1));
    expect(linkWrites[0]!.body).toEqual({
      recordId: "rec-1",
      serves: "stand-in",
      title: "holiday.png",
      lifetime: "30d",
    });
    expect(
      await within(dialog).findByDisplayValue(
        "https://d1.cloudfront.net/public-shares/TTTTTTTTTTTTTTTTTTTTTT/file/holiday.png",
      ),
    ).toBeDefined();
  });

  it("shares the original when chosen, and warns about its metadata", async () => {
    const dialog = await openDialog();
    fireEvent.click(within(dialog).getByRole("radio", { name: /Original/ }));
    expect(within(dialog).getByText(/including its location and camera details/)).toBeDefined();
    within(dialog).getByRole("button", { name: "Create link" }).click();
    await waitFor(() => expect(linkWrites[0]?.body["serves"]).toBe("original"));
  });

  it("offers no stand-in for a photo the cloud holds none for, and shares the original", async () => {
    const dialog = await openDialog({ has_stand_in: false });
    expect(within(dialog).queryByRole("radio")).toBeNull();
    expect(within(dialog).getByText(/including its location and camera details/)).toBeDefined();
    within(dialog).getByRole("button", { name: "Create link" }).click();
    await waitFor(() => expect(linkWrites[0]?.body["serves"]).toBe("original"));
  });

  it("cannot share an archived photo that has no stand-in", async () => {
    const dialog = await openDialog({ has_stand_in: false, cloud_availability: "archived" });
    expect(within(dialog).queryByRole("radio")).toBeNull();
    expect(within(dialog).getByText(/archived, so it cannot be shared until/)).toBeDefined();
    expect(
      (within(dialog).getByRole("button", { name: "Create link" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("keeps the file's extension on a retitled link", async () => {
    const dialog = await openDialog();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Title" }), {
      target: { value: "Our holiday" },
    });
    within(dialog).getByRole("button", { name: "Create link" }).click();
    await waitFor(() => expect(linkWrites[0]?.body["title"]).toBe("Our holiday.png"));
  });

  it("cannot offer an archived original", async () => {
    const dialog = await openDialog({ cloud_availability: "archived" });
    const original = within(dialog).getByRole("radio", { name: /Original/ }) as HTMLInputElement;
    expect(original.disabled).toBe(true);
    expect(within(dialog).getByText(/archived, so it cannot be shared as itself/)).toBeDefined();
  });

  it("shows the archive state in the Sync column", async () => {
    recordsBody = {
      records: [row({ cloud_availability: "restoring" })],
      cloud: { available: true },
    };
    render(<DrivePage />);
    const tr = await screen.findByRole("row", { name: /holiday\.png/ });
    expect(within(tr).getByText("Restoring")).toBeDefined();
  });

  it("shows the platform's refusal", async () => {
    createStatus = 409;
    createBody = { error: "This original is archived. Share the largest stand-in instead." };
    const dialog = await openDialog();
    fireEvent.click(within(dialog).getByRole("radio", { name: /Original/ }));
    within(dialog).getByRole("button", { name: "Create link" }).click();
    expect(await within(dialog).findByText(/Share the largest stand-in instead/)).toBeDefined();
  });

  it("asks before sharing a file over 100 MB, and does nothing when declined", async () => {
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    const dialog = await openDialog({
      category: "document",
      type: "document/pdf",
      original_filename: "notes.pdf",
      size_bytes: 150 * 1024 * 1024,
    });
    expect(within(dialog).getByText(/including any metadata inside it/)).toBeDefined();
    expect(within(dialog).queryByRole("radio")).toBeNull();
    within(dialog).getByRole("button", { name: "Create link" }).click();
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("150 MB"));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("transfer allowance"));
    expect(linkWrites).toEqual([]);
  });

  it("does not ask for a large photo's stand-in", async () => {
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    const dialog = await openDialog({ size_bytes: 150 * 1024 * 1024 });
    within(dialog).getByRole("button", { name: "Create link" }).click();
    await waitFor(() => expect(linkWrites).toHaveLength(1));
    expect(confirm).not.toHaveBeenCalled();
  });

  it("points to admin-web when Drive's switch is off", async () => {
    linksBody = { available: true, mayPublish: false, links: [] };
    const dialog = await openDialog();
    expect(within(dialog).getByText(/Turn on “Enable sharing” on the Drive card/)).toBeDefined();
    expect(
      (within(dialog).getByRole("button", { name: "Create link" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});

describe("the Links view", () => {
  it("lists Drive's links with their file, and stops one", async () => {
    vi.stubGlobal("confirm", () => true);
    linksBody = {
      available: true,
      mayPublish: false,
      links: [
        {
          id: "s-1",
          recordId: "rec-1",
          serves: "original",
          title: "Beach",
          url: "https://d1.cloudfront.net/public-shares/T/file/Beach.png",
          createdAtMs: 1,
          expiresAtMs: null,
        },
      ],
    };
    render(<DrivePage />);
    await screen.findByRole("row", { name: /holiday\.png/ });
    screen.getByRole("button", { name: "Links" }).click();

    const tr = await screen.findByRole("row", { name: /Beach/ });
    expect(within(tr).getByText("holiday.png")).toBeDefined();
    expect(within(tr).getByText("Original")).toBeDefined();
    // The switch is off: no replacing, but stopping still works.
    expect(within(tr).queryByRole("button", { name: "Replace link" })).toBeNull();
    within(tr).getByRole("button", { name: "Stop sharing" }).click();
    await waitFor(() =>
      expect(linkWrites).toEqual([
        expect.objectContaining({ method: "DELETE", url: "/api/public-links/s-1" }),
      ]),
    );
  });
});

/** Each body row's text, in the order on screen. */
function tableRows(): string[] {
  return [...document.querySelectorAll("tbody tr")].map((tr) => tr.textContent ?? "");
}

/** What the page says below its heading and introduction. */
function pageText(): string {
  const main = document.querySelector("main")!.cloneNode(true) as HTMLElement;
  main.querySelectorAll("h1, .subtitle").forEach((el) => el.remove());
  return main.textContent ?? "";
}

/**
 * Drive's real routes and client, with the client's requests answered by a
 * fake data server rather than fixtures. These scenarios turn on what the
 * client and the routes make of the data server's answers.
 */
describe("against Drive's own routes and a fake data server", () => {
  let lds: FakeLds;

  beforeEach(() => {
    lds = new FakeLds();
    installDriveRegistry();
    removeCloudConfig();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        if (input.startsWith("/api/"))
          return api.fetch(new Request(`http://drive.local${input}`, init));
        if (input.startsWith(LDS_URL)) return lds.handle(input, init);
        throw new Error(`unexpected fetch ${input}`);
      }),
    );
  });

  afterEach(() => {
    removeDriveRegistry();
    removeCloudConfig();
  });

  /** Wait until the page has finished loading what it shows. */
  async function loaded(): Promise<void> {
    await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());
  }

  /** The names in the first rows of the table. */
  const firstNames = (n: number) =>
    tableRows()
      .slice(0, n)
      .map((r) => r.match(/file-\d+\.png/)?.[0]);

  /** 800 files, `file-799.png` changed last. Their ids run the other way. */
  function eightHundredFiles() {
    return Array.from({ length: 800 }, (_, i) =>
      fakeRecord({
        id: `rec-${String(800 - i).padStart(4, "0")}`,
        original_filename: `file-${i}.png`,
        updated_at: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(),
      }),
    );
  }

  it("lets the member reach every one of 800 files, the most recently changed first (DRIVE-017)", async () => {
    lds.local = eightHundredFiles();
    render(<DrivePage />);
    await screen.findByRole("table");
    expect(tableRows()).toHaveLength(100);
    expect(firstNames(3)).toEqual(["file-799.png", "file-798.png", "file-797.png"]);

    await scrollToTheEnd();
    const names = tableRows().map((r) => r.match(/file-\d+\.png/)?.[0]);
    expect(names).toEqual(Array.from({ length: 800 }, (_, i) => `file-${799 - i}.png`));
  });

  it("shows the right sync state on every one of 800 rows (DRIVE-080)", async () => {
    writeCloudConfig();
    lds.cloud = "signed-in";
    lds.local = eightHundredFiles();
    lds.cloudRecords = [...lds.local];
    render(<DrivePage />);
    await screen.findByRole("table");
    await scrollToTheEnd();
    const states = [...document.querySelectorAll("tbody tr td:first-child")].map(
      (td) => td.textContent,
    );
    expect(states).toEqual(Array.from({ length: 800 }, () => "Synced"));
  });

  it("misses no other file when one is deleted while the member scrolls (DRIVE-081)", async () => {
    lds.local = eightHundredFiles();
    render(<DrivePage />);
    await screen.findByRole("table");
    await comeNearTheEnd();
    await waitFor(() => expect(tableRows()).toHaveLength(200));

    const deleted = lds.local.find((r) => r.original_filename === "file-750.png")!;
    deleted.deleted_at = deleted.updated_at = "2026-06-01T00:00:00.000Z";
    opened[0]!.kick();
    await waitFor(() => expect(tableRows()).toHaveLength(199));

    await scrollToTheEnd();
    const names = tableRows().map((r) => r.match(/file-\d+\.png/)?.[0]);
    expect(names).toEqual(
      Array.from({ length: 800 }, (_, i) => `file-${799 - i}.png`).filter(
        (name) => name !== "file-750.png",
      ),
    );
  });

  it("keeps the loaded files when the next ones fail to load, and loads them on Try again (DRIVE-082)", async () => {
    lds.local = eightHundredFiles();
    render(<DrivePage />);
    await screen.findByRole("table");

    lds.running = false;
    await comeNearTheEnd();
    expect(await screen.findByText("Couldn't load more.")).toBeDefined();
    expect(tableRows()).toHaveLength(100);

    lds.running = true;
    screen.getByRole("button", { name: "Try again" }).click();
    await waitFor(() => expect(tableRows()).toHaveLength(200));
    await scrollToTheEnd();
    expect(tableRows()).toHaveLength(800);
  });

  it.each(["Library", "Trash"])("asks for no page after the last one (%s)", async (view) => {
    const deleted = view === "Trash";
    lds.local = eightHundredFiles()
      .slice(0, 150)
      .map((r) => ({ ...r, deleted_at: deleted ? r.updated_at : null }));
    render(<DrivePage />);
    await loaded();
    screen.getByRole("button", { name: view }).click();
    await waitFor(() => expect(tableRows()).toHaveLength(100));

    const asked = vi.mocked(fetch);
    asked.mockClear();
    // The end of the list comes near the screen again while the last page loads.
    await comeNearTheEnd();
    act(() => atTheEnd.forEach((reached) => reached()));
    await waitFor(() => expect(tableRows()).toHaveLength(150));
    await new Promise((done) => setTimeout(done, 50));
    const pages = asked.mock.calls.filter(([url]) =>
      /^\/api\/(records\/more|trash\?page_token=)/.test(url as string),
    );
    expect(pages).toHaveLength(1);
  });

  it("refreshes once more, and not more often, for the changes that arrive during a refresh", async () => {
    lds.local = eightHundredFiles();
    render(<DrivePage />);
    await screen.findByRole("table");
    const asked = vi.mocked(fetch);
    asked.mockClear();
    for (let i = 0; i < 10; i++) opened[0]!.kick();
    const requests = (path: string) => asked.mock.calls.filter(([url]) => url === path).length;
    const refreshes = () => requests("/api/records/refresh");
    await waitFor(() => expect(refreshes()).toBeGreaterThan(0));
    await new Promise((done) => setTimeout(done, 100));
    expect(refreshes()).toBeLessThanOrEqual(2);
    // Each count of the types is a request to the cloud as well.
    expect(requests("/api/types")).toBe(2);
  });

  it.fails(
    "says the data server is not running and names its card in admin-web, with no table (DRIVE-021)",
    async () => {
      // STA-176: Drive shows "Couldn't load records: fetch failed" for a stopped
      // data server, and the client's raw registry message for one that never ran.
      lds.running = false;
      for (const state of ["is stopped", "has never run on this computer"]) {
        if (state === "is stopped") installDriveRegistry();
        else removeDriveRegistry();
        render(<DrivePage />);
        await loaded();

        const text = pageText();
        expect.soft(text, state).toMatch(/data server (is not|isn't) running/i);
        expect.soft(text, state).toMatch(/Data Server card/i);
        expect.soft(text, state).toMatch(/admin-web/);
        expect.soft(screen.queryByRole("table"), state).toBeNull();
        cleanup();
      }
    },
  );

  it.fails(
    "shows the library with no warning about a cloud on a computer without one (DRIVE-029)",
    async () => {
      // STA-177: Drive warns "Showing local data only — cloud view unavailable:
      // Cloud is not configured (…)" on every visit.
      lds.local = [fakeRecord({ id: "rec-1", original_filename: "notes.txt" })];
      render(<DrivePage />);
      await screen.findByRole("row", { name: /notes\.txt/ });
      await loaded();

      expect(pageText()).not.toMatch(/cloud/i);
    },
  );

  /** A file on this computer whose entry the cloud lists. */
  function fileOnBothSides(name: string): void {
    const record = fakeRecord({ id: `rec-${name}`, original_filename: name });
    lds.local.push(record);
    lds.bytesHere.add(record.id);
    lds.cloudRecords.push(record);
  }

  /** The words in the Sync column of a file's row. */
  async function syncColumn(name: string): Promise<string> {
    const tr = await screen.findByRole("row", { name: new RegExp(name.replace(".", "\\.")) });
    return tr.querySelector("td")!.textContent ?? "";
  }

  it("says each file's cloud state is unknown while the cloud cannot be reached (DRIVE-030)", async () => {
    writeCloudConfig();
    lds.cloud = "unreachable";
    fileOnBothSides("report.pdf");
    render(<DrivePage />);

    expect(await syncColumn("report.pdf")).toBe("Unknown");
    expect(pageText()).toMatch(/Showing local data only — cloud view unavailable: \S/);
  });

  it("says that files stay here for an account without common data, and lists them until the cloud takes them (DRIVE-1145)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      writeCloudConfig();
      lds.cloud = "no-common-data";
      fileOnBothSides("report.pdf");
      render(<DrivePage />);

      expect(await syncColumn("report.pdf")).toBe("Local only");
      expect(pageText()).toContain(
        "This account has no common data. Files on this computer stay here.",
      );
      expect(pageText()).not.toContain("cloud view unavailable");

      lds.cloud = "signed-in";
      await vi.advanceTimersByTimeAsync(30_000);
      await waitFor(async () => expect(await syncColumn("report.pdf")).toBe("Synced"));
      expect(pageText()).not.toContain("no common data");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not say Local only on a file that left this computer before common data went (DRIVE-1151)", async () => {
    writeCloudConfig();
    lds.cloud = "no-common-data";
    fileOnBothSides("holiday.mp4");
    fileOnBothSides("report.pdf");
    lds.bytesHere.delete("rec-holiday.mp4");
    render(<DrivePage />);
    expect(await syncColumn("holiday.mp4")).toBe("Unknown");
    expect(await syncColumn("report.pdf")).toBe("Local only");
  });

  it("does not say Local only on a lost file that the cloud never had, once common data comes back (DRIVE-1152)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      writeCloudConfig();
      lds.cloud = "no-common-data";
      fileOnBothSides("holiday.mp4");
      lds.bytesHere.delete("rec-holiday.mp4");
      lds.cloudRecords = [];
      render(<DrivePage />);
      expect(await syncColumn("holiday.mp4")).toBe("Unknown");

      lds.cloud = "signed-in";
      await vi.advanceTimersByTimeAsync(30_000);
      await waitFor(async () =>
        expect(await syncColumn("holiday.mp4")).toBe("Not in the cloud yet"),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not take a data server that gives no answer for an account without common data", async () => {
    writeCloudConfig();
    lds.cloud = "no-common-data";
    lds.statusFails = true;
    fileOnBothSides("report.pdf");
    render(<DrivePage />);
    expect(await syncColumn("report.pdf")).toBe("Unknown");
    expect(pageText()).toContain("cloud view unavailable");
    expect(pageText()).not.toContain("Files on this computer stay here.");
  });

  it("never says Synced on a file whose upload has not finished, and says it once the upload has (DRIVE-077)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      writeCloudConfig();
      lds.cloud = "signed-in";
      fileOnBothSides("holiday.mp4");
      fileOnBothSides("done.mp4");
      lds.cloudFiles.set("rec-holiday.mp4", "awaiting-upload");
      render(<DrivePage />);
      expect(await syncColumn("holiday.mp4")).toBe("Local only");
      expect(await syncColumn("done.mp4")).toBe("Synced");

      await vi.advanceTimersByTimeAsync(30_000);
      expect(await syncColumn("holiday.mp4")).toBe("Local only");
      const asked = lds.cloudRequests.at(-1)!.searchParams.get("where");
      expect(asked).toBe(JSON.stringify({ id: { in: ["rec-holiday.mp4"] } }));

      // The upload finishes. No event reaches the page, and nobody reloads it.
      lds.cloudFiles.delete("rec-holiday.mp4");
      await vi.advanceTimersByTimeAsync(30_000);
      await waitFor(async () => expect(await syncColumn("holiday.mp4")).toBe("Synced"));

      // Nothing waits any more, so the page leaves the cloud alone.
      const requests = lds.cloudRequests.length;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(lds.cloudRequests).toHaveLength(requests);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says Synced on a locally modified file once its change has reached the cloud, without a reload", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      writeCloudConfig();
      lds.cloud = "signed-in";
      lds.local = [fakeRecord({ id: "rec-1", original_filename: "photo.jpg", version: 2 })];
      lds.cloudRecords = [fakeRecord({ id: "rec-1", original_filename: "photo.jpg" })];
      render(<DrivePage />);
      expect(await syncColumn("photo.jpg")).toBe("Modified locally");

      // The change goes up. A finished push sends the page no event.
      lds.cloudRecords[0]!.version = 2;
      await vi.advanceTimersByTimeAsync(30_000);
      await waitFor(async () => expect(await syncColumn("photo.jpg")).toBe("Synced"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers a button for every one of 120 types", async () => {
    lds.local = Array.from({ length: 120 }, (_, i) =>
      fakeRecord({ id: `rec-${i}`, type: `other/x${i}` }),
    );
    render(<DrivePage />);
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: /^other\/x\d+ \(1\)$/ })).toHaveLength(120),
    );
  });

  it("says a file from another device is not in the cloud yet, and does not offer to share it (DRIVE-078)", async () => {
    writeCloudConfig();
    lds.cloud = "signed-in";
    const record = fakeRecord({ id: "rec-1", original_filename: "beach.jpg" });
    lds.local = [record];
    lds.cloudRecords = [record];
    lds.cloudFiles.set("rec-1", "awaiting-upload");
    render(<DrivePage />);

    expect(await syncColumn("beach.jpg")).toBe("Not in the cloud yet");
    const share = screen.getByRole("button", { name: "Share link…" }) as HTMLButtonElement;
    expect(share.disabled).toBe(true);
    await waitFor(() => expect(share.title).toBe("This file is not in the cloud yet."));
  });

  it("says Unknown on a file that the cloud could not check (DRIVE-079)", async () => {
    writeCloudConfig();
    lds.cloud = "signed-in";
    fileOnBothSides("report.pdf");
    lds.cloudFiles.set("rec-report.pdf", "check-fails");
    render(<DrivePage />);

    expect(await syncColumn("report.pdf")).toBe("Unknown");
    expect(pageText()).not.toContain("cloud view unavailable");
  });

  it("lists the cloud's files and drops the warning once the cloud answers again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      writeCloudConfig();
      lds.cloud = "unreachable";
      fileOnBothSides("report.pdf");
      lds.cloudRecords.push(fakeRecord({ id: "rec-away", original_filename: "away.pdf" }));
      render(<DrivePage />);
      expect(await syncColumn("report.pdf")).toBe("Unknown");

      lds.cloud = "signed-in";
      await vi.advanceTimersByTimeAsync(30_000);
      await waitFor(async () => expect(await syncColumn("away.pdf")).toBe("Cloud only"));
      expect(await syncColumn("report.pdf")).toBe("Synced");
      expect(pageText()).not.toContain("cloud view unavailable");
    } finally {
      vi.useRealTimers();
    }
  });

  it.fails(
    "says why a refused restore failed, and keeps the Trash on screen (DRIVE-044)",
    async () => {
      // STA-183: Drive shows "Couldn't load records:" and the refusal, and hides
      // the Trash table until the member switches views.
      vi.stubGlobal("confirm", () => true);
      lds.local = [
        fakeRecord({
          id: "rec-1",
          type: "text/plain",
          category: "text",
          original_filename: "notes.txt",
          deleted_at: "2026-12-01T00:00:00.000Z",
        }),
      ];
      render(<DrivePage />);
      await loaded();
      screen.getByRole("button", { name: "Trash" }).click();
      const tr = await screen.findByRole("row", { name: /notes\.txt/ });

      // Another app restored it a moment before the Trash could refresh.
      lds.local[0]!.deleted_at = null;
      within(tr).getByRole("button", { name: "Restore" }).click();

      await waitFor(() => expect(screen.queryByText("Restoring…")).toBeNull());
      await waitFor(() =>
        expect(pageText()).toMatch(/notes\.txt.{0,40}(could not|couldn't) be restored/i),
      );
      expect(screen.queryByRole("table")).not.toBeNull();
    },
  );

  it("lets the member reach every one of 800 deleted files, the most recent deletions first (DRIVE-045)", async () => {
    // A deletion is a record's last change, so both carry one moment.
    lds.local = eightHundredFiles().map((r) => ({ ...r, deleted_at: r.updated_at }));
    render(<DrivePage />);
    await loaded();
    screen.getByRole("button", { name: "Trash" }).click();
    await screen.findByRole("table");
    expect(tableRows()).toHaveLength(100);
    expect(firstNames(3)).toEqual(["file-799.png", "file-798.png", "file-797.png"]);

    // One is restored in another app while the member scrolls.
    await comeNearTheEnd();
    await waitFor(() => expect(tableRows()).toHaveLength(200));
    lds.local.find((r) => r.original_filename === "file-750.png")!.deleted_at = null;
    opened[0]!.kick();
    await waitFor(() => expect(tableRows()).toHaveLength(199));

    await scrollToTheEnd();
    const names = tableRows().map((r) => r.match(/file-\d+\.png/)?.[0]);
    expect(names).toEqual(
      Array.from({ length: 800 }, (_, i) => `file-${799 - i}.png`).filter(
        (name) => name !== "file-750.png",
      ),
    );
  });

  describe("public links", () => {
    const SHARE_A = "0b9c7c58-6a43-4b37-9f6e-0f5f1a7c2a11";
    const SHARE_B = "1c8d6b47-5b32-4a26-8e5d-1e4e2b6d3b22";

    function share(id: string, recordId: string, title: string) {
      return {
        id,
        linkToken: "T".repeat(22),
        source: { kind: "record" as const, recordId },
        serves: "original" as const,
        title,
        createdAtMs: 1,
        expiresAtMs: null,
      };
    }

    function signedInWithTwoFiles(): void {
      writeCloudConfig();
      lds.cloud = "signed-in";
      lds.local = [
        fakeRecord({
          id: "rec-pdf",
          type: "document/pdf",
          category: "document",
          original_filename: "report.pdf",
        }),
        fakeRecord({
          id: "rec-jpg",
          type: "image/jpeg",
          category: "image",
          original_filename: "beach.jpg",
        }),
      ];
      lds.cloudRecords = [...lds.local];
      lds.shares = [share(SHARE_A, "rec-pdf", "Link A"), share(SHARE_B, "rec-jpg", "Link B")];
    }

    it.fails(
      "says in the Links view that public links need a cloud, on a computer without one (DRIVE-075)",
      async () => {
        // STA-177: Drive shows "Public links are unavailable: Cloud is not
        // configured (no apiGatewayUrl / STARKEEP_CLOUD_URL)".
        render(<DrivePage />);
        await loaded();
        screen.getByRole("button", { name: "Links" }).click();
        await loaded();
        const text = pageText();
        expect(text).toMatch(/need(s)? a cloud/i);
        expect(text).toMatch(/this computer (has none|has no cloud)/i);
      },
    );

    it.fails(
      "points to Enable sharing and drops the link controls when a change is refused because sharing was turned off (DRIVE-074)",
      async () => {
        // STA-184: Drive shows the cloud's refusal in red and keeps offering
        // "Replace link" and the expiry choice until the member reopens the view.
        vi.stubGlobal("confirm", () => true);
        signedInWithTwoFiles();
        render(<DrivePage />);
        await screen.findByRole("row", { name: /report\.pdf/ });
        screen.getByRole("button", { name: "Links" }).click();
        const tr = await screen.findByRole("row", { name: /Link A/ });

        // The cloud operator turns the switch off.
        lds.mayPublish = false;
        within(tr).getByRole("button", { name: "Replace link" }).click();

        await waitFor(() => expect(pageText()).toContain(SWITCH_OFF_TEXT));
        expect(screen.queryAllByRole("button", { name: "Replace link" })).toEqual([]);
        expect(screen.queryAllByRole("combobox", { name: /Lifetime of/ })).toEqual([]);
      },
    );

    it("copies a link at the cloud's custom domain on a computer that joined at the cloudfront.net address (DRIVE-1076)", async () => {
      const copied: string[] = [];
      vi.stubGlobal("navigator", {
        ...navigator,
        clipboard: { writeText: async (text: string) => void copied.push(text) },
      });
      signedInWithTwoFiles();
      lds.mainBaseUrl = "https://files.example.com";
      render(<DrivePage />);
      await screen.findByRole("row", { name: /report\.pdf/ });
      screen.getByRole("button", { name: "Links" }).click();
      const tr = await screen.findByRole("row", { name: /Link A/ });
      within(tr).getByRole("button", { name: "Copy link" }).click();
      expect(copied).toEqual([
        `https://files.example.com/public-shares/${"T".repeat(22)}/file/Link%20A`,
      ]);
    });

    it("shows each link's file name after the library was filtered by type (DRIVE-070)", async () => {
      signedInWithTwoFiles();
      render(<DrivePage />);
      await screen.findByRole("row", { name: /report\.pdf/ });
      (await screen.findByRole("button", { name: "image/jpeg (1)" })).click();
      await waitFor(() => expect(tableRows().join(" | ")).not.toContain("report.pdf"));
      screen.getByRole("button", { name: "Links" }).click();

      const a = await screen.findByRole("row", { name: /Link A/ });
      const b = screen.getByRole("row", { name: /Link B/ });
      expect(a.textContent).toContain("report.pdf");
      expect(b.textContent).toContain("beach.jpg");
    });
  });
});
