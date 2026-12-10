/**
 * Every handler test starts against a database at this build's newest
 * migration with no maintenance flag, so a test that is not about the
 * platform's state never reaches the database for it. Tests of the state set
 * their own reader (STA-295).
 */
import { beforeEach } from "vitest";
import { __setPlatformStateReaderForTests, currentPlatformState } from "../src/platform-state.js";

beforeEach(() => {
  __setPlatformStateReaderForTests(async () => currentPlatformState());
});
