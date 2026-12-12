/**
 * Every handler test starts against a database at this build's newest
 * migration with no maintenance flag, so a test that is not about the
 * platform's state never reaches the database for it. Tests of the state set
 * their own reader (STA-295). It starts with no account's apps in memory too,
 * as a new container does (STA-351).
 */
import { beforeEach } from "vitest";
import { __resetAccountAppsForTests } from "../src/account-apps.js";
import { __setPlatformStateReaderForTests } from "../src/platform-state.js";
import { currentPlatformState } from "./platform-state-fixtures.js";

beforeEach(() => {
  __setPlatformStateReaderForTests(async () => currentPlatformState());
  __resetAccountAppsForTests();
});
