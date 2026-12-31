/**
 * @vitest-environment jsdom
 *
 * The Dashboard asks at each opening of the Local folders dialog whether the
 * files of a watched folder stay on this computer (LDS-1146).
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";

vi.mock("@/lib/cloud-config", () => ({ readCloudConfig: async () => null }));
vi.mock("@/lib/admin-session-client", async (original) => ({
  ...(await original<typeof import("../src/lib/admin-session-client")>()),
  readAdminSession: async () => ({
    signedIn: false,
    email: null,
    sub: null,
    expiresAt: null,
    browserSignIn: { available: true },
  }),
}));
const { DashboardPage } = await import("../src/pages/Dashboard");

const STAYS = "This account has no common data. Files on this computer stay here.";
let syncs = false;

beforeEach(() => {
  const answers: Record<string, () => unknown> = {
    "/api/runtime-config": () => ({ localDataServerUrl: "http://lds.test", driveUrl: "" }),
    "http://lds.test/health": () => ({ status: "ok" }),
    "http://lds.test/watches": () => ({ watches: [] }),
    "/api/apps/list": () => ({ apps: [] }),
    "/api/this-machine": () => ({
      cloudUrl: "https://cloud.test",
      state: "signed-in",
      email: "sam@example.com",
      library: syncs ? { syncs } : { syncs, reason: "no-common-data" },
    }),
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const answer = answers[url];
      return answer ? Response.json(answer()) : Response.json({}, { status: 404 });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("shows the line while the account has no common data, and drops it afterwards", async () => {
  syncs = false;
  const user = userEvent.setup();
  render(
    <MemoryRouter>
      <DashboardPage />
    </MemoryRouter>,
  );
  await user.click(await screen.findByRole("button", { name: "Add Local Folder" }));
  expect(await screen.findByText(STAYS)).toBeTruthy();

  await user.keyboard("{Escape}");
  syncs = true;
  await user.click(await screen.findByRole("button", { name: "Add Local Folder" }));
  expect(await screen.findByText(/kept in sync/)).toBeTruthy();
  expect(screen.queryByText(STAYS)).toBeNull();
});
