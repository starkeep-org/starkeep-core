import { defineConfig } from "tsup";

export default defineConfig({
  entry: [
    "src/index.ts",
    "src/conformance/app-syncable-applier.ts",
    "src/conformance/app-syncable-query.ts",
    "src/conformance/batch.ts",
  ],
  format: ["esm", "cjs"],
  dts: true,
  clean: true,
  sourcemap: true,
  platform: "browser",
});
