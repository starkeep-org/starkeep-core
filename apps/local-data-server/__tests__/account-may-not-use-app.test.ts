import { describe, expect, it } from "vitest";
import {
  ACCOUNT_APPS_UNAVAILABLE,
  ACCOUNT_APPS_UNAVAILABLE_MESSAGE,
  APP_NOT_ALLOWED,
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

  it("claims no other failure, so each of those is still logged in full", () => {
    for (const message of [
      failed("403 Forbidden", {
        error: "This account has no common data on this cloud",
        code: "NO_COMMON_DATA",
      }),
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
