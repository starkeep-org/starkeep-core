/**
 * A failed delete of a member's browser keys (STA-95) names what happened.
 * The delete follows "Sign out all devices", "Disable" and removal from
 * starkeep-users, so the message must hold for each of them.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/installer-db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/installer-db")>()),
  installerPool: async () => ({
    query: async () => {
      throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
    },
    end: async () => {},
  }),
}));

const options = {
  hostname: "cluster.example",
  region: "us-east-1",
  stackPrefix: "teststack",
  credentials: { accessKeyId: "a", secretAccessKey: "s", sessionToken: "t" },
};

describe("a failed browser-key delete", () => {
  it("says the account change stands, without claiming a sign-out", async () => {
    const { forgetBrowserKeys } = await import("../src/browser-keys");
    const err = await forgetBrowserKeys(options, "member-sub").catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toMatch(/signed out/);
    expect((err as Error).message).toMatch(/browser keys failed: connection refused/);
  });
});
