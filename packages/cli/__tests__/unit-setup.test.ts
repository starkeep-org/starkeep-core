/**
 * The shared unit-test setup in vitest.shared.ts and vitest.unit-setup.ts, which
 * keeps unit tests away from the network and from the operator's AWS account.
 *
 * Each test runs a separate vitest on fixture test files under a project built
 * by `unitProject()`, and reads the run's JSON report, so the fixtures can fail
 * without failing this suite.
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const CHECKOUT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const VITEST = join(CHECKOUT, "node_modules", "vitest", "vitest.mjs");
/** An AWS SDK client, which builds the SDK's default credential chain. */
const SDK_CLIENT = createRequire(
  join(CHECKOUT, "packages", "admin-installer", "package.json"),
).resolve("@aws-sdk/client-sts");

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

  it("refuses every other form of a TCP connection to another host", () => {
    // Each fixture aims at its own TEST-NET-3 address (RFC 5737), which routes nowhere, and
    // swallows the error. Node reads a string port such as "0x1bb" as a number, and a path
    // that is empty or null as no path at all.
    const results = runFixture(
      `
import tls from "node:tls";
import https from "node:https";

const swallow = (socket: net.Socket) =>
  new Promise<void>((done) => {
    socket.on("error", () => done());
    socket.on("connect", () => { socket.destroy(); done(); });
  });

it("a string port", async () => {
  await swallow(new net.Socket().connect("0x1bb" as unknown as number, "203.0.113.1"));
}, 3_000);

it("an empty path", async () => {
  await swallow(net.connect({ path: "", host: "203.0.113.2", port: 443 } as net.NetConnectOpts));
}, 3_000);

it("a null path", async () => {
  await swallow(net.connect({ path: null, host: "203.0.113.3", port: 443 } as unknown as net.NetConnectOpts));
}, 3_000);

it("tls", async () => {
  await swallow(tls.connect(443, "203.0.113.4"));
}, 3_000);

it("https", async () => {
  await new Promise<void>((done) => {
    https.get("https://203.0.113.5/", () => done()).on("error", () => done());
  });
}, 3_000);
`,
    );
    for (const [title, where] of [
      ["a string port", "203.0.113.1"],
      ["an empty path", "203.0.113.2:443"],
      ["a null path", "203.0.113.3:443"],
      ["tls", "203.0.113.4:443"],
      ["https", "203.0.113.5:443"],
    ] as const) {
      const result = results.get(title)!;
      expect({ title, status: result.status }).toEqual({ title, status: "failed" });
      expect(result.failureMessages.join("\n")).toContain(where);
    }
  }, 60_000);

  it("refuses UDP to another host, and a name under .localhost, which DNS may answer", () => {
    const results = runFixture(
      `
import dgram from "node:dgram";

it("udp send", async () => {
  const socket = dgram.createSocket("udp4");
  socket.on("error", () => {});
  await new Promise<void>((done) => socket.send("x", 53, "203.0.113.6", () => done()));
  socket.close();
}, 3_000);

it("udp connect", async () => {
  const socket = dgram.createSocket("udp4");
  socket.on("error", () => {});
  await new Promise<void>((done) => {
    socket.connect(53, "203.0.113.7", () => done());
    socket.once("error", () => done());
  });
  socket.close();
}, 3_000);

it("udp to loopback", async () => {
  const socket = dgram.createSocket("udp4");
  await new Promise<void>((done, fail) => socket.send("x", 9, "127.0.0.1", (e) => (e ? fail(e) : done())));
  socket.close();
}, 3_000);

it("a .localhost name", async () => {
  await new Promise<void>((done) => {
    const socket = net.connect(443, "starkeep-unit-guard.localhost");
    socket.on("error", () => done());
    socket.on("connect", () => { socket.destroy(); done(); });
  });
}, 3_000);
`,
    );
    for (const [title, where] of [
      ["udp send", "203.0.113.6:53"],
      ["udp connect", "203.0.113.7:53"],
      ["a .localhost name", "starkeep-unit-guard.localhost:443"],
    ] as const) {
      const result = results.get(title)!;
      expect({ title, status: result.status }).toEqual({ title, status: "failed" });
      expect(result.failureMessages.join("\n")).toContain(where);
    }
    expect(results.get("udp to loopback")?.status).toBe("passed");
  }, 60_000);

  it("refuses localhost when a custom lookup resolves it to another host", () => {
    const results = runFixture(
      `
const elsewhere = (_host: string, options: { all?: boolean }, callback: Function) =>
  options.all ? callback(null, [{ address: "203.0.113.8", family: 4 }]) : callback(null, "203.0.113.8", 4);

it("a lookup that moves localhost", async () => {
  await new Promise<void>((done) => {
    const socket = net.connect({ host: "localhost", port: 443, lookup: elsewhere as never });
    socket.on("error", () => done());
    socket.on("connect", () => { socket.destroy(); done(); });
  });
}, 3_000);

it("a lookup that refuses on its own", async () => {
  const refuse = (_host: string, _options: unknown, callback: Function) =>
    callback(Object.assign(new Error("not public"), { code: "ENOTPUBLIC" }));
  const error = await new Promise<NodeJS.ErrnoException>((done) => {
    net.connect({ host: "localhost", port: 443, lookup: refuse as never }).on("error", done);
  });
  expect(error.code).toBe("ENOTPUBLIC");
}, 3_000);
`,
    );
    const moved = results.get("a lookup that moves localhost")!;
    expect(moved.status).toBe("failed");
    expect(moved.failureMessages.join("\n")).toContain("203.0.113.8:443");
    expect(results.get("a lookup that refuses on its own")).toMatchObject({ status: "passed" });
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
it("sees no AWS variable but the empty profile files", () => {
  expect(atLoad.sort()).toEqual(["AWS_CONFIG_FILE", "AWS_SHARED_CREDENTIALS_FILE"]);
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
    expect(results.get("sees no AWS variable but the empty profile files")?.status).toBe("passed");
  }, 60_000);

  it("keeps the SDK's default credential chain away from the operator's ~/.aws files", () => {
    // A home folder whose default profile holds keys, as an operator's does.
    const home = mkdtempSync(join(tmpdir(), "unit-setup-home-"));
    try {
      mkdirSync(join(home, ".aws"));
      writeFileSync(
        join(home, ".aws", "credentials"),
        "[default]\naws_access_key_id = AKIAOPERATOR\naws_secret_access_key = secret\n",
      );
      writeFileSync(join(home, ".aws", "config"), "[default]\nregion = us-east-1\n");
      const results = runFixture(
        `
import { STSClient } from ${JSON.stringify(SDK_CLIENT)};
it("finds no credentials", async () => {
  // IMDS is the chain's last source; the guard would refuse its request.
  process.env.AWS_EC2_METADATA_DISABLED = "true";
  const client = new STSClient({ region: "us-east-1" });
  await expect(client.config.credentials()).rejects.toThrow(/Could not load credentials/);
});
it("still reads a profile file a test names itself", async () => {
  process.env.AWS_SHARED_CREDENTIALS_FILE = ${JSON.stringify(join(home, ".aws", "credentials"))};
  const client = new STSClient({ region: "us-east-1" });
  expect((await client.config.credentials()).accessKeyId).toBe("AKIAOPERATOR");
});
`,
        { HOME: home },
      );
      expect(results.get("finds no credentials")).toMatchObject({ status: "passed" });
      expect(results.get("still reads a profile file a test names itself")).toMatchObject({
        status: "passed",
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
});
