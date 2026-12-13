/**
 * @vitest-environment jsdom
 *
 * The Drive section's badge: Running, or "Restart needed" with the fix when
 * Drive runs older code than the checkout (STA-392, LDS-172).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { LocalDriveSection } from "../src/components/LocalDriveSection";

vi.mock("@/lib/runtime-config", async (original) => ({
  ...(await original<typeof import("../src/lib/runtime-config")>()),
  getRuntimeConfig: async () => ({ driveUrl: "http://127.0.0.1:1/" }),
}));

function stubFetch(stale: boolean) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url.startsWith("/api/exec/daemon/status")
        ? new Response(JSON.stringify({ running: true, stale }), { status: 200 })
        : new Response("", { status: 200 }),
    ),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the Drive section", () => {
  it("shows Restart needed and the fix while Drive runs older code than the checkout (LDS-172)", async () => {
    stubFetch(true);
    render(<LocalDriveSection cloudDeployed={false} signedIn={false} />);
    expect(await screen.findByText("Restart needed")).toBeTruthy();
    expect(screen.getByText("Run `starkeep restart`.")).toBeTruthy();
    expect(screen.queryByText("Running")).toBeNull();
  });

  it("shows Running while Drive runs the checkout's code (LDS-172)", async () => {
    stubFetch(false);
    render(<LocalDriveSection cloudDeployed={false} signedIn={false} />);
    expect(await screen.findByText("Running")).toBeTruthy();
    // "Running" shows before the status answer; judge only after it lands.
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith("/api/exec/daemon/status?id=drive", expect.anything()),
    );
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(screen.getByText("Running")).toBeTruthy();
    expect(screen.queryByText("Restart needed")).toBeNull();
  });
});
