/**
 * The shared unit-test setup in vitest.shared.ts and vitest.unit-setup.ts, which
 * keeps unit tests away from the network and from the operator's AWS account.
 *
 * Each test runs a separate vitest on fixture test files under a project built
 * by `unitProject()`, and reads the run's JSON report, so the fixtures can fail
 * without failing this suite.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const CHECKOUT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const VITEST = join(CHECKOUT, "node_modules", "vitest", "vitest.mjs");

type Assertion = { title: string; status: string; failureMessages: string[] };

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

/** Run `body` as one fixture test file under a unit project, with `env` added. */
function runFixture(body: string, env: Record<string, string> = {}): Map<string, Assertion> {
  dir = mkdtempSync(join(tmpdir(), "unit-setup-"));
  writeFileSync(
    join(dir, "vitest.config.ts"),
    [
      `import { defineConfig } from ${JSON.stringify(import.meta.resolve("vitest/config"))};`,
      `import { unitProject } from ${JSON.stringify(pathToFileURL(join(CHECKOUT, "vitest.shared.ts")).href)};`,
      `export default defineConfig({ test: { projects: [unitProject({ include: ["*.test.ts"] })] } });`,
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "fixture.test.ts"),
    `import { expect, it } from "vitest";\nimport net from "node:net";\nimport http from "node:http";\n${body}`,
  );
  const report = join(dir, "report.json");
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")),
  );
  spawnSync(
    process.execPath,
    [
      VITEST,
      "run",
      "--project",
      "unit",
      "--root",
      dir,
      "--reporter=json",
      `--outputFile=${report}`,
    ],
    { cwd: dir, env: { ...inherited, ...env }, encoding: "utf-8" },
  );
  const results = (
    JSON.parse(readFileSync(report, "utf-8")) as {
      testResults: { assertionResults: Assertion[] }[];
    }
  ).testResults.flatMap((f) => f.assertionResults);
  return new Map(results.map((r) => [r.title, r]));
}

describe("the unit project's setup", () => {
  it("fails a test that connects to another host, even when the test swallows the error", () => {
    const results = runFixture(
      `
it("swallows a refused socket", async () => {
  await new Promise<void>((done) => {
    const socket = net.connect(443, "203.0.113.7");
    socket.on("error", () => done());
    socket.on("connect", () => { socket.destroy(); done(); });
  });
}, 3_000);

it("swallows a refused fetch", async () => {
  await fetch("http://starkeep-unit-guard.test/").catch(() => undefined);
});

it("aims at a reserved unreachable name", async () => {
  const error = await fetch("http://db.invalid:5432/").catch((e: Error & { cause?: Error }) => e.cause);
  expect(String(error)).toContain("db.invalid:5432");
});
`,
    );
    const socket = results.get("swallows a refused socket")!;
    expect(socket.status).toBe("failed");
    expect(socket.failureMessages.join("\n")).toContain("203.0.113.7:443");
    // The socket errors at once, as a refused connection does, rather than hanging.
    expect(socket.failureMessages.join("\n")).not.toContain("timed out");
    const fetched = results.get("swallows a refused fetch")!;
    expect(fetched.status).toBe("failed");
    expect(fetched.failureMessages.join("\n")).toContain("starkeep-unit-guard.test:80");
    // A name under the reserved `.invalid` domain can never reach a host, so a test may aim
    // at one to model an unreachable service: the connection fails, and the test passes.
    expect(results.get("aims at a reserved unreachable name")?.status).toBe("passed");
  }, 60_000);

  it("lets a test connect to loopback", () => {
    const results = runFixture(
      `
it("talks to a loopback server", async () => {
  const server = http.createServer((_req, res) => res.end("ok"));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as net.AddressInfo;
  try {
    for (const host of ["127.0.0.1", "localhost"]) {
      expect(await (await fetch(\`http://\${host}:\${port}/\`)).text()).toBe("ok");
    }
    await new Promise<void>((done, fail) => {
      const socket = net.connect({ port, host: "127.0.0.1" }, () => { socket.destroy(); done(); });
      socket.on("error", fail);
    });
  } finally {
    server.close();
  }
});
`,
    );
    expect(results.get("talks to a loopback server")?.status).toBe("passed");
  }, 60_000);

  it("removes the AWS variables before a test file loads", () => {
    const results = runFixture(
      `
const atLoad = Object.keys(process.env).filter((k) => k.startsWith("AWS_"));
it("sees no AWS variable", () => {
  expect(atLoad).toEqual([]);
  expect(process.env.AWS_PROFILE).toBeUndefined();
});
`,
      {
        AWS_PROFILE: "live-admin",
        AWS_ACCESS_KEY_ID: "AKIAEXAMPLE",
        AWS_SECRET_ACCESS_KEY: "secret",
        AWS_SESSION_TOKEN: "token",
        AWS_REGION: "us-east-1",
      },
    );
    expect(results.get("sees no AWS variable")?.status).toBe("passed");
  }, 60_000);
});
