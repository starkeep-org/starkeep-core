/** Credentials for a run that may outlast one session (STA-295, plan C5). */
import { describe, expect, it } from "vitest";
import { renewing } from "../src/session";

const MINUTE = 60_000;

function sessions(lifeMs: number) {
  const clock = { now: 0 };
  let opened = 0;
  const open = async () => ({
    accessKeyId: `AK${++opened}`,
    secretAccessKey: "SK",
    sessionToken: "ST",
    expiration: new Date(clock.now + lifeMs),
  });
  const credentials = renewing(open, () => clock.now);
  return { clock, key: async () => (await credentials()).accessKeyId };
}

describe("renewing", () => {
  it("keeps a session until five minutes before its end, then opens the next", async () => {
    const { clock, key } = sessions(60 * MINUTE);
    expect(await key()).toBe("AK1");
    clock.now = 54 * MINUTE;
    expect(await key()).toBe("AK1");
    clock.now = 55 * MINUTE;
    expect(await key()).toBe("AK2");
    clock.now = 100 * MINUTE;
    expect(await key()).toBe("AK2");
  });

  it("opens one session for callers that ask at once", async () => {
    const { key } = sessions(60 * MINUTE);
    expect(await Promise.all([key(), key(), key()])).toEqual(["AK1", "AK1", "AK1"]);
  });

  it("opens again after an open that failed", async () => {
    let fail = true;
    const credentials = renewing(async () => {
      if (fail) throw new Error("no network");
      return {
        accessKeyId: "AK",
        secretAccessKey: "SK",
        sessionToken: "ST",
        expiration: new Date(Date.now() + 60 * MINUTE),
      };
    });
    await expect(credentials()).rejects.toThrow("no network");
    fail = false;
    expect((await credentials()).accessKeyId).toBe("AK");
  });
});
