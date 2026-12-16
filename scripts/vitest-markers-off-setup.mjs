// The setup file of a run without markers (vitest-markers-off-reporter.mjs). Before each
// test that carries `it.fails`, it records the marker in the test's `meta` and clears it, so
// the runner reports the test's real result, and the marks tool tells the test apart.
import { beforeEach } from "vitest";

beforeEach((context) => {
  if (!context.task.fails) return;
  context.task.meta.expectedFailure = true;
  context.task.meta.markersOff = true;
  context.task.fails = false;
});
