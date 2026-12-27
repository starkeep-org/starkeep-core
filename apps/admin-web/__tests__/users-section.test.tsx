/**
 * @vitest-environment jsdom
 *
 * The dashboard's Users section.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("@/lib/operator-session", () => ({
  operatorSession: async () => ({
    stackPrefix: "sktest",
    region: "us-east-2",
    userSub: "sub-admin",
  }),
}));

const { UsersSection } = await import("../src/components/UsersSection");

interface Call {
  url: string;
  body: Record<string, unknown>;
}

let calls: Call[];
/** The accounts as the cloud stores them. */
let users: Array<Record<string, unknown>>;
/** The accounts as the routes answer them: "all" allows no app without common data. */
const answered = () => users.map((u) => (u.apps === "all" && !u.data ? { ...u, apps: [] } : u));
/** The apps the cloud has installed, or null while its database does not answer. */
let cloudApps: Array<{ id: string; name: string; usesCommonData: boolean }> | null;
/** The views between members. */
let views: Array<Record<string, unknown>>;
/** What the route of this path answers instead of doing its work. */
let refusal: { url: string; status: number; error: string } | null;

beforeEach(() => {
  calls = [];
  refusal = null;
  views = [];
  cloudApps = [
    { id: "photos", name: "Photos", usesCommonData: true },
    { id: "planner", name: "Planner", usesCommonData: false },
    { id: "probe", name: "Probe", usesCommonData: false },
  ];
  users = [
    {
      username: "sub-admin",
      email: "admin@example.com",
      enabled: true,
      status: "CONFIRMED",
      admin: true,
      data: true,
      apps: "all",
      name: "",
    },
    {
      username: "sub-sam",
      email: "sam@example.com",
      enabled: true,
      status: "FORCE_CHANGE_PASSWORD",
      admin: false,
      data: true,
      // Notes was uninstalled with its data kept.
      apps: ["photos", "notes"],
      name: "Sam",
    },
  ];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ url, body });
      if (refusal?.url === url)
        return Response.json({ error: refusal.error }, { status: refusal.status });
      if (url === "/api/users/views/end") views = views.filter((v) => v.id !== body.id);
      if (url.startsWith("/api/users/views/")) return Response.json({ views });
      if (url === "/api/users") {
        users = [
          ...users,
          {
            username: "sub-kim",
            email: body.email,
            enabled: true,
            status: "FORCE_CHANGE_PASSWORD",
            admin: body.admin,
            data: body.data,
            apps: body.apps,
            name: String(body.name).trim(),
          },
        ];
      }
      if (url === "/api/users/name") {
        const name = String(body.name).trim();
        users = users.map((u) => (u.username === body.username ? { ...u, name } : u));
      }
      if (url === "/api/users/group") {
        users = users.map((u) =>
          u.username === body.username
            ? { ...u, [body.group === "starkeep-admins" ? "admin" : "data"]: body.member }
            : u,
        );
      }
      if (url === "/api/users/apps") {
        users = users.map((u) => (u.username === body.username ? { ...u, apps: body.apps } : u));
      }
      if (url === "/api/users/password") {
        return Response.json({
          users: answered(),
          cloudApps,
          temporaryPassword: "Temp2345abcdWXYZ",
        });
      }
      if (url === "/api/users/enabled") {
        users = users.map((u) =>
          u.username === body.username ? { ...u, enabled: body.enabled } : u,
        );
        return Response.json({ users: answered(), cloudApps });
      }
      return Response.json({ users: answered(), cloudApps });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function open() {
  const user = userEvent.setup();
  render(<UsersSection />);
  return user;
}

describe("the users section", () => {
  it("lists each account with its groups and marks an invited one", async () => {
    await open();
    const list = await screen.findByRole("list", { name: "Users" });
    expect(within(list).getByText("sam@example.com")).toBeTruthy();
    expect(within(list).getByText("Invited")).toBeTruthy();
    expect(within(list).getAllByText("Common data")).toHaveLength(2);
    const roles = within(screen.getByRole("group", { name: "New user's roles" }));
    expect((roles.getByLabelText("Common data") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText("sam@example.com is an admin") as HTMLInputElement).checked).toBe(
      false,
    );
    expect(
      (screen.getByLabelText("sam@example.com has common data") as HTMLInputElement).checked,
    ).toBe(true);
  });

  it("adds a user with the chosen groups", async () => {
    const user = await open();
    await user.type(screen.getByLabelText("New user's email"), "kim@example.com");
    await user.click(screen.getByRole("button", { name: "Add user" }));
    expect(await screen.findByText(/Created kim@example.com/)).toBeTruthy();
    expect(calls.find((c) => c.url === "/api/users")!.body).toMatchObject({
      email: "kim@example.com",
      admin: false,
      data: true,
    });
  });

  it("makes a user an admin, and disables one, signing them out everywhere", async () => {
    const user = await open();
    await user.click(await screen.findByLabelText("sam@example.com is an admin"));
    expect(calls.find((c) => c.url === "/api/users/group")!.body).toMatchObject({
      username: "sub-sam",
      group: "starkeep-admins",
      member: true,
    });
    const list = screen.getByRole("list", { name: "Users" });
    const samRow = within(list).getByText("sam@example.com").closest("li")!;
    await user.click(within(samRow).getByRole("button", { name: "Disable" }));
    expect(
      await screen.findByText(/Disabled sam@example.com and signed them out of every device/),
    ).toBeTruthy();
    expect(calls.find((c) => c.url === "/api/users/enabled")!.body).toMatchObject({
      username: "sub-sam",
      enabled: false,
    });
    // The server knows who is signed in; the page sends no identity of its own.
    expect(calls.find((c) => c.url === "/api/users/enabled")!.body).not.toHaveProperty("userSub");
  });

  it("signs a user out of every device without disabling them", async () => {
    const user = await open();
    const list = await screen.findByRole("list", { name: "Users" });
    const samRow = within(list).getByText("sam@example.com").closest("li")!;
    await user.click(within(samRow).getByRole("button", { name: "Sign out all devices" }));
    expect(await screen.findByText(/Signed sam@example.com out of every device/)).toBeTruthy();
    expect(calls.find((c) => c.url === "/api/users/sign-out")!.body).toMatchObject({
      username: "sub-sam",
    });
    expect(calls.some((c) => c.url === "/api/users/enabled")).toBe(false);
  });

  it("resets a user's password and shows the temporary one once", async () => {
    const user = await open();
    const list = await screen.findByRole("list", { name: "Users" });
    const samRow = within(list).getByText("sam@example.com").closest("li")!;
    await user.click(within(samRow).getByRole("button", { name: "Reset password" }));
    expect(
      await screen.findByText(/New temporary password for sam@example.com: Temp2345abcdWXYZ/),
    ).toBeTruthy();
    expect(calls.find((c) => c.url === "/api/users/password")!.body).toMatchObject({
      username: "sub-sam",
    });
  });
});

describe("an account's apps", () => {
  const rowOf = async (email: string) => {
    const list = await screen.findByRole("list", { name: "Users" });
    return within(within(list).getByText(email).closest("li")!);
  };
  /** The row while an open dialog hides the page from role queries. */
  const rowOfHidden = async (email: string) =>
    within((await screen.findByText(email)).closest("li")!);
  const editApps = async (email: string) => {
    const user = await open();
    await user.click((await rowOf(email)).getByRole("button", { name: "Edit apps" }));
    return { user, dialog: within(screen.getByRole("dialog", { name: `Apps for ${email}` })) };
  };
  /** Every checkbox of a checklist: its name, with * when ticked and - when disabled. */
  const boxes = (scope: ReturnType<typeof within>) =>
    (scope.getAllByRole("checkbox") as HTMLInputElement[]).map(
      (box) => `${box.labels![0]!.textContent}${box.checked ? "*" : ""}${box.disabled ? "-" : ""}`,
    );
  const saved = () => calls.filter((c) => c.url === "/api/users/apps").map((c) => c.body);

  it("[ACCESS-260] are limited to chosen ones in the dialog", async () => {
    const { user, dialog } = await editApps("admin@example.com");
    expect((await rowOfHidden("admin@example.com")).getByText("All apps")).toBeTruthy();
    expect(boxes(dialog)).toEqual(["All apps*", "Photos-", "Planner-", "Probe-"]);
    await user.click(dialog.getByLabelText("All apps"));
    expect(boxes(dialog)).toEqual(["All apps", "Photos", "Planner", "Probe"]);
    await user.click(dialog.getByLabelText("Photos"));
    await user.click(dialog.getByLabelText("Probe"));
    await user.click(dialog.getByRole("button", { name: "Save" }));

    expect(await screen.findByText("Updated admin@example.com.")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(saved()).toEqual([{ username: "sub-admin", apps: ["photos", "probe"] }]);
    const row = await rowOf("admin@example.com");
    expect(row.getByText("2 apps")).toBeTruthy();
    await user.click(row.getByRole("button", { name: "Edit apps" }));
    expect(boxes(within(screen.getByRole("dialog")))).toEqual([
      "All apps",
      "Photos*",
      "Planner",
      "Probe*",
    ]);
  });

  it("[ACCESS-261] become every app again", async () => {
    const { user, dialog } = await editApps("sam@example.com");
    await user.click(dialog.getByLabelText("All apps"));
    expect(boxes(dialog)).toEqual(["All apps*", "Photos-", "Planner-", "Probe-"]);
    await user.click(dialog.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Updated sam@example.com.")).toBeTruthy();
    expect(saved()).toEqual([{ username: "sub-sam", apps: "all" }]);
    expect((await rowOf("sam@example.com")).getByText("All apps")).toBeTruthy();
  });

  it("[APP-LIFE-322] count and list installed apps only, and may be none", async () => {
    const { user, dialog } = await editApps("sam@example.com");
    expect((await rowOfHidden("sam@example.com")).getByText("1 app")).toBeTruthy();
    expect(boxes(dialog)).toEqual(["All apps", "Photos*", "Planner", "Probe"]);
    await user.click(dialog.getByLabelText("Photos"));
    await user.click(dialog.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Updated sam@example.com.")).toBeTruthy();
    expect(saved()).toEqual([{ username: "sub-sam", apps: [] }]);
    expect((await rowOf("sam@example.com")).getByText("No apps")).toBeTruthy();
  });

  it("stay as they were after Cancel", async () => {
    const { user, dialog } = await editApps("sam@example.com");
    await user.click(dialog.getByLabelText("Probe"));
    await user.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(saved()).toEqual([]);
  });

  it("say so in the dialog when no cloud app is installed", async () => {
    cloudApps = [];
    const { dialog } = await editApps("admin@example.com");
    expect(dialog.getByText("No cloud apps")).toBeTruthy();
    expect(boxes(dialog)).toEqual(["All apps*"]);
  });

  it("keep the dialog and its ticks after a failed save", async () => {
    refusal = { url: "/api/users/apps", status: 500, error: "read ECONNRESET" };
    const { user, dialog } = await editApps("sam@example.com");
    await user.click(dialog.getByLabelText("Probe"));
    await user.click(dialog.getByRole("button", { name: "Save" }));
    expect((await dialog.findByRole("alert")).textContent).toBe("Could not save apps.");
    expect(boxes(dialog)).toEqual(["All apps", "Photos*", "Planner", "Probe*"]);
    refusal = null;
    await user.click(dialog.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Updated sam@example.com.")).toBeTruthy();
    expect(saved().at(-1)).toEqual({ username: "sub-sam", apps: ["photos", "probe"] });
  });

  it("show what the cloud holds after a save whose answer got lost", async () => {
    const { user, dialog } = await editApps("sam@example.com");
    await user.click(dialog.getByLabelText("Probe"));
    refusal = { url: "/api/users/apps", status: 500, error: "read ECONNRESET" };
    users = users.map((u) => (u.username === "sub-sam" ? { ...u, apps: ["photos", "probe"] } : u));
    await user.click(dialog.getByRole("button", { name: "Save" }));
    expect((await dialog.findByRole("alert")).textContent).toBe("Could not save apps.");
    await user.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(await (await rowOf("sam@example.com")).findByText("2 apps")).toBeTruthy();
  });

  it("cannot be saved again before the list after a failed save arrived, so an old list never covers a new save", async () => {
    const { user, dialog } = await editApps("sam@example.com");
    const answer = globalThis.fetch;
    let arrive!: () => void;
    const listed = new Promise<void>((resolve) => (arrive = resolve));
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const res = await answer(url, init);
      if (url === "/api/users/list") await listed;
      return res;
    });
    await user.click(dialog.getByLabelText("Probe"));
    refusal = { url: "/api/users/apps", status: 500, error: "read ECONNRESET" };
    const save = dialog.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    await user.click(save);
    await vi.waitFor(() => expect(calls.at(-1)!.url).toBe("/api/users/list"));
    refusal = null;
    expect(save.disabled).toBe(true);
    arrive();
    await dialog.findByRole("alert");
    await user.click(save);
    expect(await screen.findByText("Updated sam@example.com.")).toBeTruthy();
    expect((await rowOf("sam@example.com")).getByText("2 apps")).toBeTruthy();
  });

  it("drop an app that was uninstalled while the dialog was open", async () => {
    const { user, dialog } = await editApps("sam@example.com");
    await user.click(dialog.getByLabelText("Probe"));
    cloudApps = cloudApps!.filter((app) => app.id !== "probe");
    const error = "No app called probe is installed in the cloud.";
    refusal = { url: "/api/users/apps", status: 400, error };
    await user.click(dialog.getByRole("button", { name: "Save" }));
    expect((await dialog.findByRole("alert")).textContent).toBe(error);
    expect(boxes(dialog)).toEqual(["All apps", "Photos*", "Planner"]);
    refusal = null;
    await user.click(dialog.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Updated sam@example.com.")).toBeTruthy();
    expect(saved().at(-1)).toEqual({ username: "sub-sam", apps: ["photos"] });
  });

  it("[ACCESS-262] are chosen for a new account in the add form", async () => {
    const user = await open();
    await user.type(screen.getByLabelText("New user's email"), "kim@example.com");
    await user.click(await screen.findByRole("button", { name: "Apps: All apps" }));
    const checklist = within(screen.getByRole("group", { name: "New user's apps" }));
    await user.click(checklist.getByLabelText("All apps"));
    expect(screen.getByRole("button", { name: "Apps: none" })).toBeTruthy();
    await user.click(checklist.getByLabelText("Photos"));
    expect(screen.getByRole("button", { name: "Apps: 1 app" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Add user" }));
    expect(await screen.findByText(/Created kim@example.com/)).toBeTruthy();
    expect(calls.find((c) => c.url === "/api/users")!.body.apps).toEqual(["photos"]);
    expect((await rowOf("kim@example.com")).getByText("1 app")).toBeTruthy();
    // The next person starts from every app again.
    expect(screen.getByRole("button", { name: "Apps: All apps" })).toBeTruthy();
    expect(screen.queryByRole("group", { name: "New user's apps" })).toBeNull();
  });

  it("[ACCESS-521] are ticked one by one for a new account without common data", async () => {
    const user = await open();
    await user.type(screen.getByLabelText("New user's email"), "kim@example.com");
    await screen.findByRole("button", { name: "Apps: All apps" });
    const roles = within(screen.getByRole("group", { name: "New user's roles" }));
    await user.click(roles.getByLabelText("Common data"));
    await user.click(screen.getByRole("button", { name: "Apps: none" }));
    const checklist = within(screen.getByRole("group", { name: "New user's apps" }));
    expect(boxes(checklist)).toEqual(["PhotosUses common data", "Planner", "Probe"]);
    await user.click(checklist.getByLabelText("Planner"));
    expect(screen.getByRole("button", { name: "Apps: 1 app" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Add user" }));
    expect(await screen.findByText(/Created kim@example.com/)).toBeTruthy();
    expect(calls.find((c) => c.url === "/api/users")!.body).toEqual({
      email: "kim@example.com",
      name: "",
      admin: false,
      data: false,
      apps: ["planner"],
    });
    const row = await rowOf("kim@example.com");
    expect(row.getByText("1 app")).toBeTruthy();
    expect(
      (row.getByLabelText("kim@example.com has common data") as HTMLInputElement).checked,
    ).toBe(false);
  });

  it("stay every app in the add form when the operator clears and ticks common data", async () => {
    const user = await open();
    await screen.findByRole("button", { name: "Apps: All apps" });
    const roles = within(screen.getByRole("group", { name: "New user's roles" }));
    await user.click(roles.getByLabelText("Common data"));
    expect(screen.getByRole("button", { name: "Apps: none" })).toBeTruthy();
    await user.click(roles.getByLabelText("Common data"));
    expect(screen.getByRole("button", { name: "Apps: All apps" })).toBeTruthy();
  });

  it("[ACCESS-524] name the ones that use common data for an account without it", async () => {
    users = users.map((u) => (u.username === "sub-sam" ? { ...u, data: false, apps: [] } : u));
    const { user, dialog } = await editApps("sam@example.com");
    expect(boxes(dialog)).toEqual(["PhotosUses common data", "Planner", "Probe"]);
    await user.click(dialog.getByLabelText(/Photos/));
    await user.click(dialog.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Updated sam@example.com.")).toBeTruthy();
    expect(saved()).toEqual([{ username: "sub-sam", apps: ["photos"] }]);
    expect((await rowOf("sam@example.com")).getByText("1 app")).toBeTruthy();
  });

  it("[ACCESS-528] go with common data and come back with it", async () => {
    const user = await open();
    const row = await rowOf("admin@example.com");
    const box = () => row.getByLabelText("admin@example.com has common data");
    expect(row.getByText("All apps")).toBeTruthy();
    await user.click(box());
    expect(await row.findByText("No apps")).toBeTruthy();
    await user.click(box());
    expect(await row.findByText("All apps")).toBeTruthy();
    expect(saved()).toEqual([]);
  });

  it("show the account that a half-failed creation left", async () => {
    const user = await open();
    await rowOf("sam@example.com");
    await user.type(screen.getByLabelText("New user's email"), "kim@example.com");
    const error = "Created kim@example.com, but could not save its apps: no answer.";
    refusal = { url: "/api/users", status: 500, error };
    users = [
      ...users,
      { ...users[1], username: "sub-kim", email: "kim@example.com", data: false, apps: "all" },
    ];
    await user.click(screen.getByRole("button", { name: "Add user" }));
    expect((await rowOf("kim@example.com")).getByText("No apps")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe(error);
  });

  it("are hidden while they are unknown, and every other action works", async () => {
    cloudApps = null;
    users = users.map((u) => ({ ...u, apps: null }));
    const user = await open();
    const row = await rowOf("sam@example.com");
    expect(screen.getAllByText("Could not load apps.")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /apps/i })).toBeNull();
    await user.click(row.getByRole("button", { name: "Reset password" }));
    expect(await screen.findByText(/Temp2345abcdWXYZ/)).toBeTruthy();
    await user.type(screen.getByLabelText("New user's email"), "kim@example.com");
    await user.click(screen.getByRole("button", { name: "Add user" }));
    expect(await screen.findByText(/Created kim@example.com/)).toBeTruthy();
    expect(calls.find((c) => c.url === "/api/users")!.body.apps).toBe("all");
  });

  it("stay chosen in the add form when a later read fails", async () => {
    const user = await open();
    await user.click(await screen.findByRole("button", { name: "Apps: All apps" }));
    const checklist = within(screen.getByRole("group", { name: "New user's apps" }));
    await user.click(checklist.getByLabelText("All apps"));
    await user.click(checklist.getByLabelText("Photos"));
    cloudApps = null;
    await user.click(screen.getByLabelText("sam@example.com is an admin"));
    expect(await screen.findByText("Could not load apps.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Apps: 1 app" })).toBeTruthy();
    await user.type(screen.getByLabelText("New user's email"), "kim@example.com");
    await user.click(screen.getByRole("button", { name: "Add user" }));
    expect(await screen.findByText(/Created kim@example.com/)).toBeTruthy();
    expect(calls.find((c) => c.url === "/api/users")!.body.apps).toEqual(["photos"]);
  });
});

describe("the views between members", () => {
  const VIEW = {
    id: "v1",
    ownerEmail: "ada@example.com",
    viewerEmail: "bob@example.com",
    app: { id: "photos", name: "Photos" },
  };
  const listed = () => screen.queryByRole("list", { name: "Views between members" });

  it("[ACCESS-598] show both people and the app, and go when the operator ends one", async () => {
    views = [VIEW, { ...VIEW, id: "v2", viewerEmail: "cyd@example.com" }];
    const user = await open();
    const rows = async () =>
      within(await screen.findByRole("list", { name: "Views between members" }))
        .getAllByRole("listitem")
        .map((row) => row.textContent);
    expect(await rows()).toEqual([
      "bob@example.com views the library of ada@example.comPhotosEnd",
      "cyd@example.com views the library of ada@example.comPhotosEnd",
    ]);
    await user.click(screen.getByRole("button", { name: /^End: bob@example.com/ }));
    await waitFor(async () => expect(await rows()).toHaveLength(1));
    expect(calls.at(-1)).toEqual({ url: "/api/users/views/end", body: { id: "v1" } });
    await user.click(screen.getByRole("button", { name: /^End: cyd@example.com/ }));
    await waitFor(() => expect(listed()).toBeNull());
  });

  it("[ACCESS-599] offer no way to start one", async () => {
    await open();
    await screen.findByRole("list", { name: "Users" });
    await waitFor(() => expect(calls.at(-1)!.url).toBe("/api/users/views/list"));
    expect(listed()).toBeNull();
    expect(screen.queryByText(/views/i)).toBeNull();
  });

  it("stay listed when the end fails, and a failed read says so", async () => {
    views = [VIEW];
    const user = await open();
    const end = await screen.findByRole("button", { name: /^End: / });
    refusal = { url: "/api/users/views/end", status: 500, error: "no answer" };
    await user.click(end);
    expect((await screen.findByRole("alert")).textContent).toBe("Could not end the view.");
    expect(listed()).toBeTruthy();
    cleanup();
    refusal = { url: "/api/users/views/list", status: 500, error: "no answer" };
    await open();
    expect((await screen.findByRole("alert")).textContent).toBe("Could not load views.");
    expect(await screen.findByRole("list", { name: "Users" })).toBeTruthy();
  });
});

describe("a person's name", () => {
  const field = async (email: string) =>
    (await screen.findByLabelText(`Name of ${email}`)) as HTMLInputElement;
  const saveButton = (email: string) =>
    screen.queryByRole("button", { name: `Save name of ${email}` });
  const saved = () => calls.filter((c) => c.url === "/api/users/name").map((c) => c.body);

  it("[ACCESS-616] is typed, changed and cleared in the account's row", async () => {
    const user = await open();
    expect((await field("admin@example.com")).value).toBe("");
    const sam = await field("sam@example.com");
    expect(sam.value).toBe("Sam");
    expect(saveButton("sam@example.com")).toBeNull();

    await user.type(sam, " O'Neil ");
    await user.click(saveButton("sam@example.com")!);
    expect(await screen.findByText("Updated sam@example.com.")).toBeTruthy();
    expect((await field("sam@example.com")).value).toBe("Sam O'Neil");
    expect(saveButton("sam@example.com")).toBeNull();

    await user.type(await field("admin@example.com"), "Ana{Enter}");
    expect(await screen.findByText("Updated admin@example.com.")).toBeTruthy();
    await user.clear(await field("sam@example.com"));
    await user.click(saveButton("sam@example.com")!);
    expect(await screen.findByText("Updated sam@example.com.")).toBeTruthy();
    expect((await field("sam@example.com")).value).toBe("");
    expect((await field("admin@example.com")).value).toBe("Ana");
    expect(saved()).toEqual([
      { username: "sub-sam", name: "Sam O'Neil " },
      { username: "sub-admin", name: "Ana" },
      { username: "sub-sam", name: "" },
    ]);
    expect(calls.some((c) => c.url === "/api/users/apps")).toBe(false);
  });

  it("[ACCESS-617] is typed in the add form for a new account", async () => {
    const user = await open();
    await user.type(screen.getByLabelText("New user's email"), "kim@example.com");
    const add = screen.getByLabelText("New user's name") as HTMLInputElement;
    await user.type(add, "Kim Lee");
    await user.click(screen.getByRole("button", { name: "Add user" }));
    expect(await screen.findByText(/Created kim@example.com/)).toBeTruthy();
    expect((await field("kim@example.com")).value).toBe("Kim Lee");
    expect(add.value).toBe("");
  });

  it("shows markup as typed, and never as a part of the page (ACCESS-618)", async () => {
    const markup = '<img src=x onerror="alert(1)">';
    users = users.map((u) => ({ ...u, name: markup }));
    await open();
    expect((await field("sam@example.com")).value).toBe(markup);
    expect(document.querySelector("img")).toBeNull();
  });

  it("stays in the field after a refusal, and through another action on the page", async () => {
    const error = "A name can have at most 100 characters.";
    refusal = { url: "/api/users/name", status: 400, error };
    const user = await open();
    await user.type(await field("sam@example.com"), " O'Neil{Enter}");
    expect((await screen.findByText(error)).className).toContain("destructive");
    await user.click(screen.getByLabelText("sam@example.com is an admin"));
    expect(await screen.findByText("Updated sam@example.com.")).toBeTruthy();
    expect((await field("sam@example.com")).value).toBe("Sam O'Neil");
    refusal = null;
    await user.click(saveButton("sam@example.com")!);
    await vi.waitFor(() => expect(saveButton("sam@example.com")).toBeNull());
    expect(saved()).toHaveLength(2);
  });

  it("reads in the direction of its own letters, in the row and in the add form", async () => {
    await open();
    expect((await field("sam@example.com")).dir).toBe("auto");
    expect((screen.getByLabelText("New user's name") as HTMLInputElement).dir).toBe("auto");
  });

  it("shows what another admin saved, also in a field that this admin changed and changed back", async () => {
    const user = await open();
    await user.type(await field("sam@example.com"), "x{Backspace}");
    users = users.map((u) => ({ ...u, name: "Samuel" }));
    await user.click(screen.getByLabelText("sam@example.com is an admin"));
    expect(await screen.findByText("Updated sam@example.com.")).toBeTruthy();
    expect((await field("sam@example.com")).value).toBe("Samuel");
    expect(saveButton("sam@example.com")).toBeNull();
  });

  it("is hidden while it is unknown, and the apps still show (ACCESS-622)", async () => {
    users = users.map((u) => ({ ...u, name: null }));
    await open();
    expect(await screen.findByText("Could not load names.")).toBeTruthy();
    expect(screen.queryByLabelText("Name of sam@example.com")).toBeNull();
    expect(screen.getByText("All apps")).toBeTruthy();
    cleanup();
    users = users.map((u) => ({ ...u, apps: null }));
    await open();
    expect(await screen.findByText("Could not load apps and names.")).toBeTruthy();
  });
});
