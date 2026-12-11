// A Vitest reporter that scenario-marks.mjs adds to each run. Vitest's JSON report shows an
// expected failure (`it.fails`) as passed with no flag, so this reporter writes the marker
// into each test's `meta`, which the JSON report carries.
export default class MarkerReporter {
  onTestModuleEnd(module) {
    for (const test of module.children.allTests())
      test.meta().expectedFailure = test.options.fails === true;
  }
}
