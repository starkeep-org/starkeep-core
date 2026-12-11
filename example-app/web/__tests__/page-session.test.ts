// @vitest-environment jsdom
/**
 * The page's Connection section in the cloud, against a stubbed `fetch` that
 * plays the app's own server: the member signs in, the session ends, and the
 * member clicks "Refresh session".
 */
import { beforeAll, describe, expect, it, vi } from "vitest";

const GATEWAY = "https://abc123.execute-api.us-east-1.amazonaws.com";
const server = { signedIn: true };

function answer(url: string, method: string): Response {
  const path = new URL(url, "http://page.example").pathname;
  if (path === "/starkeep-runtime-config") return Response.json({ apiGatewayUrl: GATEWAY });
  if (path === "/api/session") {
    return Response.json(
      server.signedIn ? { signedIn: true, email: "member@example.com" } : { signedIn: false },
    );
  }
  // The platform's refresh route, for a session that has ended.
  if (path === "/api/session/refresh" && method === "POST") {
    return Response.json({ error: "Session expired" }, { status: 401 });
  }
  return Response.json({});
}

const status = () => document.getElementById("status")!.textContent ?? "";

async function settled(): Promise<string> {
  await vi.waitFor(() => expect(status()).not.toMatch(/…$/), { timeout: 5_000 });
  return status();
}

function connectionValue(item: string): string | undefined {
  const table = document.querySelector('table[aria-label="Connection"]')!;
  const row = [...table.querySelectorAll("tr")].find(
    (tr) => tr.querySelector("td")?.textContent === item,
  );
  return row?.querySelectorAll("td")[1]?.textContent ?? undefined;
}

beforeAll(async () => {
  document.body.innerHTML = '<div id="app"></div>';
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) =>
    answer(url, init?.method ?? "GET"),
  );
  await import("../src/browser/main.js");
  await settled();
});

describe("Refresh session in the cloud", () => {
  // STA-156: the page ignores the refresh route's refusal and reports "Refresh session: done."
  it.fails(
    "reports a refused refresh in the status line, and shows the member signed out (APP-DEV-128)",
    async () => {
      expect(connectionValue("Session")).toBe("signed in as member@example.com");
      server.signedIn = false;

      const refresh = [...document.querySelectorAll("button")].find(
        (b) => b.textContent === "Refresh session",
      )!;
      refresh.click();

      expect(await settled()).toBe("Refresh session failed: Session expired");
      expect(connectionValue("Session")).toBe("signed out");
    },
  );
});
