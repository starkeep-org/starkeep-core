import tseslint from "@typescript-eslint/eslint-plugin";
import tsparser from "@typescript-eslint/parser";
import reactHooks from "eslint-plugin-react-hooks";

export default [
  {
    files: [
      "packages/*/src/**/*.ts",
      "packages/admin-installer/builtin-apps/*/src/**/*.ts",
      "apps/*/src/**/*.ts",
      "apps/*/*.ts",
      "e2e-aws/src/**/*.ts",
    ],
    languageOptions: {
      parser: tsparser,
      parserOptions: {
        projectService: true,
      },
    },
    plugins: {
      "@typescript-eslint": tseslint,
    },
    rules: {
      ...tseslint.configs["recommended"].rules,
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/no-explicit-any": "warn",
      // `return promise` inside a `try` lets the `finally` run before the
      // promise settles. A handler whose `finally` closes its database client
      // then kills the query it is returning, and the rejection reaches Node
      // with no handler attached, which ends the Lambda worker (STA-79).
      "@typescript-eslint/return-await": ["error", "error-handling-correctness-only"],
    },
  },
  {
    /**
     * The portable packages run in Node, under Hermes on the phone, and in a
     * browser worker. `Buffer` and `process` exist only in Node, and the type
     * checker accepts both because `@types/node` is installed for the tests.
     * A `Buffer` call in a paged row query once failed on the phone and then in
     * the browser, so the rule holds the line where the type checker cannot.
     * Use the encoders in `@starkeep/protocol-primitives` instead of `Buffer`.
     *
     * The Node-only files are exempt. The `node:sqlite` driver loads only from
     * the `@starkeep/storage-sqlite/node` entry point. The HTTP sync handler
     * takes Node's request and response objects, so only a Node server can
     * call it.
     */
    files: [
      "packages/storage-adapter/src/**/*.ts",
      "packages/storage-sqlite/src/**/*.ts",
      "packages/sync-engine/src/**/*.ts",
      "packages/shared-space-api/src/**/*.ts",
      "packages/protocol-primitives/src/**/*.ts",
    ],
    ignores: [
      "packages/storage-sqlite/src/node-driver.ts",
      "packages/storage-sqlite/src/node-entry.ts",
      "packages/sync-engine/src/transports/http-server.ts",
    ],
    rules: {
      "no-restricted-globals": [
        "error",
        {
          name: "Buffer",
          message:
            "Buffer exists only in Node. Use the encoders in @starkeep/protocol-primitives " +
            "(utf8Encode, base64UrlEncode, hexToBytes, ...) or a Uint8Array.",
        },
        {
          name: "process",
          message:
            "process exists only in Node. Pass the value in from the caller, or move the code " +
            "to a Node-only entry point.",
        },
      ],
    },
  },
  {
    /**
     * admin-web's browser half must never import the modules that spawn
     * processes and read the filesystem.
     *
     * The line used to be held by a marker package the previous bundler
     * resolved and refused in a client graph. Vite knows no such convention, so
     * the rule below is the enforcement: it catches the edit that writes the
     * import, and `__tests__/server-module-isolation.test.ts` walks the whole
     * graph in CI to catch one that arrives indirectly.
     */
    files: [
      "apps/admin-web/src/components/**/*.{ts,tsx}",
      "apps/admin-web/src/hooks/**/*.{ts,tsx}",
      "apps/admin-web/src/pages/**/*.{ts,tsx}",
      "apps/admin-web/src/App.tsx",
      "apps/admin-web/src/main.tsx",
    ],
    languageOptions: {
      parser: tsparser,
      parserOptions: { projectService: true },
    },
    plugins: {
      // Registered because the components carry `eslint-disable-line
      // react-hooks/exhaustive-deps` directives. Without the plugin those
      // directives name a rule eslint does not know, which is itself an error.
      "react-hooks": reactHooks,
    },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "warn",
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@starkeep/operator", "@starkeep/operator/*"],
              message:
                "@starkeep/operator reaches node:child_process or node:fs and must stay server-side. " +
                "Call the API route that owns it instead; importing it here puts Node built-ins " +
                "in the browser bundle.",
            },
            {
              group: ["node:child_process", "node:fs", "node:fs/promises"],
              message:
                "Node built-ins do not exist in the browser. The work belongs in a route handler.",
            },
          ],
        },
      ],
    },
  },
  {
    ignores: ["**/dist/**", "**/node_modules/**", "**/*.config.*"],
  },
];
