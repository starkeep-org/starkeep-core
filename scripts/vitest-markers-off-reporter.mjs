// A Vitest reporter that scenario-marks.mjs adds to a run without markers. Vitest's CLI has
// no option that adds a setup file, so this reporter appends vitest-markers-off-setup.mjs to
// every project's setup files when the run starts. The projects' own setup files still run,
// and no file in the working tree changes.
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SETUP = fileURLToPath(new URL("./vitest-markers-off-setup.mjs", import.meta.url));

export default class MarkersOffReporter {
  onInit(vitest) {
    for (const project of vitest.projects) {
      project.config.setupFiles.push(SETUP);
      // A test in a browser-like environment loads the setup file through Vite's server,
      // which serves only the files under the workspace root, such as the example app's
      // own, unless the setup file's folder is allowed too.
      project.vite?.config?.server?.fs?.allow?.push(dirname(SETUP));
    }
  }
}
