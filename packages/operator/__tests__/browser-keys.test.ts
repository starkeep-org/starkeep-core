/**
 * A member's browser keys (STA-95) end with "Sign out all devices",
 * "Disable" and removal from starkeep-users, and with nothing else.
 */
import { describe, expect, it, vi } from "vitest";
import { makeDataDir } from "./helpers";

process.env.STARKEEP_DIR = makeDataDir("operator-browser-keys-");

const { forgetBrowserKeysStatement } = await import("../src/browser-keys");
const { ADMINS_GROUP, DATA_GROUP, setEnabled, setGroup, signOutEverywhere } =
  await import("../src/users");
type UserPool = import("../src/users").UserPool;

function pool(): { pool: UserPool; forget: ReturnType<typeof vi.fn>; sent: string[] } {
  const sent: string[] = [];
  const forget = vi.fn(async () => {});
  return {
    sent,
    forget,
    pool: {
      poolId: "pool",
      actingAs: "admin-sub",
      forgetBrowserKeys: forget,
      client: {
        // Every list answers no one, so no account is the last admin.
        send: (async (command: { constructor: { name: string } }) => {
          sent.push(command.constructor.name);
          return { Users: [] };
        }) as UserPool["client"]["send"],
      },
    },
  };
}

describe("deleting a member's browser keys", () => {
  it("follows Sign out all devices", async () => {
    const p = pool();
    await signOutEverywhere(p.pool, "member-sub");
    expect(p.sent).toEqual(["AdminUserGlobalSignOutCommand"]);
    expect(p.forget).toHaveBeenCalledWith("member-sub");
  });

  it("follows Disable, and not Enable", async () => {
    const p = pool();
    await setEnabled(p.pool, "member-sub", false);
    expect(p.forget).toHaveBeenCalledWith("member-sub");
    const q = pool();
    await setEnabled(q.pool, "member-sub", true);
    expect(q.forget).not.toHaveBeenCalled();
  });

  it("follows removal from starkeep-users only", async () => {
    const p = pool();
    await setGroup(p.pool, "member-sub", DATA_GROUP, false);
    expect(p.forget).toHaveBeenCalledWith("member-sub");
    for (const [group, member] of [
      [DATA_GROUP, true],
      [ADMINS_GROUP, false],
      [ADMINS_GROUP, true],
    ] as const) {
      const q = pool();
      await setGroup(q.pool, "member-sub", group, member);
      expect(q.forget, `${group} ${member}`).not.toHaveBeenCalled();
    }
  });

  it("deletes by the member's sub, and nothing else", () => {
    const { sql, parameters } = forgetBrowserKeysStatement("member-sub");
    expect(sql).toBe('delete from "platform"."browser_keys" where "user_id" = $1');
    expect(parameters).toEqual(["member-sub"]);
  });
});
