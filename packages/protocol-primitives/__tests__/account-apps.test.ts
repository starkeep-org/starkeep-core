import { describe, expect, it } from "vitest";
import {
  ACCOUNT_APPS_UNAVAILABLE,
  ACCOUNT_APPS_UNAVAILABLE_MESSAGE,
  APP_NOT_ALLOWED,
  appNotAllowedMessage,
} from "../src/index.js";

// Apps and devices built earlier compare these, so a released one never changes.
describe("the answers about an account's apps", () => {
  it("tell an app that the account may not use from a check that failed", () => {
    expect(APP_NOT_ALLOWED).toBe("APP_NOT_ALLOWED");
    expect(ACCOUNT_APPS_UNAVAILABLE).toBe("ACCOUNT_APPS_UNAVAILABLE");
  });

  it("name the app in the refusal, and promise nothing in the other answer", () => {
    expect(appNotAllowedMessage("Planner")).toBe("This account cannot use Planner on this cloud.");
    expect(ACCOUNT_APPS_UNAVAILABLE_MESSAGE).toBe(
      "The cloud could not check this account's apps. Try again.",
    );
  });
});
