import { defineConfig } from "vitest/config";
import { unitProject } from "../../vitest.shared.js";

export default defineConfig({ test: { projects: [unitProject()] } });
