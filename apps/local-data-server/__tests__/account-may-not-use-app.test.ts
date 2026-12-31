import { describe, expect, it } from "vitest";
import {
  ACCOUNT_APPS_UNAVAILABLE,
  ACCOUNT_APPS_UNAVAILABLE_MESSAGE,
  APP_NOT_ALLOWED,
  NO_COMMON_DATA,
  NO_COMMON_DATA_MESSAGE,
  appNotAllowedMessage,
} from "@starkeep/protocol-primitives";
import { accountMayNotUseApp } from "../sync-supervisor.js";

/** The error text of a failed exchange, as the HTTP transport builds it. */
const failed = (status: string, body: unknown) =>
  `/sync/exchange failed: ${status} ${JSON.stringify(body)}`;

describe("accountMayNotUseApp", () => {
  it("recognizes the cloud's refusal of an app the account may not use", () => {
    const body = { error: appNotAllowedMessage("Planner"), code: APP_NOT_ALLOWED };
    expect(accountMayNotUseApp(failed("403 Forbidden", body))).toBe(true);
  });

  it("recognizes the refusal of an app while the account has no common data", () => {
    const body = { error: NO_COMMON_DATA_MESSAGE, code: NO_COMMON_DATA };
    expect(accountMayNotUseApp(failed("403 Forbidden", body))).toBe(true);
  });

  it("claims no other failure, so each of those is still logged in full", () => {
    for (const message of [
      failed("403 Forbidden", { error: "A signed-in device may not call GET /jobs" }),
      failed("503 Service Unavailable", {
        error: ACCOUNT_APPS_UNAVAILABLE_MESSAGE,
        code: ACCOUNT_APPS_UNAVAILABLE,
      }),
      failed("401 Unauthorized", { error: "Unknown app: planner" }),
      "fetch failed",
    ]) {
      expect(accountMayNotUseApp(message), message).toBe(false);
    }
  });
});
