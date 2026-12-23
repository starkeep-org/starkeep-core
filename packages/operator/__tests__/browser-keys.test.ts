/**
 * A member's browser keys (STA-95) end with "Sign out all devices" and
 * "Disable", and with nothing else.
 */
import { describe, expect, it, vi } from "vitest";
// Plain imports with no STARKEEP_DIR set: admin-web's Users routes load
// users.ts the same way, and nothing on this path may read local state.
import { forgetBrowserKeysStatement } from "../src/browser-keys";
import {
  ADMINS_GROUP,
  DATA_GROUP,
  setEnabled,
  setGroup,
  signOutEverywhere,
  type UserPool,
} from "../src/users";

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

  it.each([
    // The copy of an app on the account's list goes on with its key (ACCESS-512).
    [DATA_GROUP, false],
    [DATA_GROUP, true],
    [ADMINS_GROUP, false],
    [ADMINS_GROUP, true],
  ] as const)("follows no change of a group: %s %s", async (group, member) => {
    const p = pool();
    await setGroup(p.pool, "member-sub", group, member);
    expect(p.sent).toContain(
      member ? "AdminAddUserToGroupCommand" : "AdminRemoveUserFromGroupCommand",
    );
    expect(p.forget).not.toHaveBeenCalled();
  });

  it("deletes by the member's sub, and nothing else", () => {
    const { sql, parameters } = forgetBrowserKeysStatement("member-sub");
    expect(sql).toBe('delete from "platform"."browser_keys" where "user_id" = $1');
    expect(parameters).toEqual(["member-sub"]);
  });
});
