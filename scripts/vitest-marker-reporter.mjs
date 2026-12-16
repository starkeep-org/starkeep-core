// A Vitest reporter that scenario-marks.mjs adds to each run. Vitest's JSON report shows an
// expected failure (`it.fails`) as passed with no flag, so this reporter writes the marker
// into each test's `meta`, which the JSON report carries.
//
// It also writes a status file beside the JSON report, `<report>.status.json`: once when the
// run starts and again when it ends, with the end reason and every signal that an unhandled
// error names. pnpm turns a runner's death by a signal into exit 1, so the status file is how
// the marks tool tells a run that a signal stopped from a run with failing tests.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

// The first error of the suite or the file that stopped a test before it ran, such as a
// failing beforeAll. Vitest's JSON report drops that error.
function setupError(test, module) {
  for (let parent = test.parent; parent; parent = parent.parent) {
    const errors = parent.errors?.() ?? [];
    if (errors.length) return errors[0].message;
    if (parent === module) break;
  }
  return undefined;
}

export default class MarkerReporter {
  onInit(vitest) {
    const out = vitest.config.outputFile;
    const json = typeof out === "string" ? out : out?.json;
    this.statusFile = json ? `${resolve(vitest.config.root, json)}.status.json` : null;
    // Vitest ends a run that --bail cancels after a failing test with the reason
    // "interrupted", so the status file keeps the bail limit that tells such a run apart.
    this.status = { startedAt: new Date().toISOString(), bail: vitest.config.bail || 0 };
    this.writeStatus();
  }

  writeStatus() {
    if (!this.statusFile) return;
    mkdirSync(dirname(this.statusFile), { recursive: true });
    writeFileSync(this.statusFile, `${JSON.stringify(this.status)}\n`);
  }

  onTestModuleEnd(module) {
    for (const test of module.children.allTests()) {
      const meta = test.meta();
      // In a run without markers, the setup file recorded the marker before it cleared it.
      if (!meta.markersOff) meta.expectedFailure = test.options.fails === true;
      if (test.result().state === "skipped") {
        const error = setupError(test, module);
        if (error) meta.setupError = error;
      }
    }
  }

  onTestRunEnd(_modules, errors, reason) {
    const text = errors
      .flatMap((e) => [e?.message, e?.cause?.message])
      .filter(Boolean)
      .join("\n");
    const signals = [...new Set([...text.matchAll(/\bsignal[ =](SIG[A-Z]+)/g)].map((m) => m[1]))];
    this.status = { ...this.status, endedAt: new Date().toISOString(), reason, signals };
    this.writeStatus();
  }
}
