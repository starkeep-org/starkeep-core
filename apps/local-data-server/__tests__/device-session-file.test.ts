/**
 * What the session file says about common data (STA-634): a file without the
 * field, a new token, and the end of the session.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DEVICE_SESSION_FILE, openDeviceSessionFile } from "../device-session-file.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "device-session-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const AUTH = { region: "us-east-1", userPoolId: "pool", deviceClientId: "client" };
const SESSION = { refreshToken: "r1", email: "sam@example.com" };

it("takes an account of a file from before the field as one with common data", () => {
  const before = { auth: AUTH, userId: "sam", session: SESSION, confirmAccount: false };
  writeFileSync(join(dir, DEVICE_SESSION_FILE), JSON.stringify(before));
  const file = openDeviceSessionFile(dir);
  expect(file.commonData()).toBe(true);
  expect(file.userId()).toBe("sam");
});

it("keeps the last answer over a restart, beside the session", async () => {
  const file = openDeviceSessionFile(dir);
  file.writeSignIn(AUTH, "sam", SESSION, false, true);
  file.writeCommonData(false);
  const next = openDeviceSessionFile(dir);
  expect(next.commonData()).toBe(false);
  expect(await next.store.read()).toEqual(SESSION);
});

it("forgets the answer with the session", async () => {
  const file = openDeviceSessionFile(dir);
  file.writeSignIn(AUTH, "sam", SESSION, false, false);
  await file.store.clear();
  expect(file.commonData()).toBe(true);
});
