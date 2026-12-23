import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { unitProject } from "../../vitest.shared.js";

export default defineConfig({
  // One resolver for the build and the tests: `vite.config.ts`'s plugin and
  // alias come in wholesale, so `@/` cannot mean one thing to the bundler and
  // another to a test.
  plugins: [react()],
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    // Node by default: most of this suite is route handlers against plain
    // `Request`/`Response`. The page test opts into jsdom with a
    // `@vitest-environment jsdom` docblock, so a DOM is only built where one is
    // actually needed.
    environment: "node",
    // The page test renders and searches lists of 800 files, which can take more
    // than Vitest's default of 5 s on a busy machine.
    testTimeout: 30_000,
    // The unit project names the setup file, because a root-level one would run
    // before the shared unit setup.
    projects: [
      unitProject({
        setupFiles: ["./__tests__/setup.ts"],
        include: ["__tests__/**/*.test.ts", "__tests__/**/*.test.tsx"],
      }),
    ],
  },
});
