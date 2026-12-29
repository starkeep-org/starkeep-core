/**
 * `starkeep cloud domain` and its subcommands (STA-141): the words they show
 * before a change, the refusals they share with Admin, when `apply` updates
 * the cloud, and the result a script reads. The install, the check, the
 * zone lookup and the cloud reads are stood in for; the install's stand-in
 * writes the status the real install would.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CustomDomainStatus } from "@starkeep/admin-installer/custom-domain";

const dir = mkdtempSync(join(tmpdir(), "cli-cloud-domain-"));
process.env.STARKEEP_DIR = dir;

const state = vi.hoisted(() => ({
  runs: [] as { name: string; command: string; customDomain: unknown }[],
  /** What the install's stand-in writes into config.json. */
  install: (() => {}) as (config: Record<string, unknown>) => void,
  zone: null as { id: string; name: string } | null,
  blockers: [] as string[] | null,
  check: { pointsAtDistribution: true, wildcardPointsAtDistribution: true } as Record<
    string,
    unknown
  >,
  /** The config that the check received. */
  checkedConfig: undefined as unknown,
  /** Thrown by the check's stand-in, as a failed ACM read would. */
  checkError: null as Error | null,
  apps: [] as Record<string, unknown>[],
  platform: { kind: "current", record: {} } as Record<string, unknown>,
  signIns: 0,
}));

const configPath = () => join(dir, "config.json");
const readJson = () => JSON.parse(readFileSync(configPath(), "utf-8")) as Record<string, unknown>;

vi.mock("../src/cloud", async (original) => ({
  ...(await original<typeof import("../src/cloud")>()),
  cloudInstalled: () => true,
  adminCredentialsOrSignIn: async () => {
    state.signIns++;
    return { credentials: { accessKeyId: "a", secretAccessKey: "s", sessionToken: "t" } };
  },
  readCloudApps: async () => state.apps,
  runCloud: async (_io: unknown, run: { name: string; command: string }) => {
    const config = readJson();
    state.runs.push({ name: run.name, command: run.command, customDomain: config.customDomain });
    state.install(config);
    writeFileSync(configPath(), JSON.stringify(config));
    return {};
  },
}));
vi.mock("../src/commands/cloud", async (original) => ({
  ...(await original<typeof import("../src/commands/cloud")>()),
  readCloudPlatform: async () => state.platform,
}));
vi.mock("@starkeep/admin-installer/custom-domain", async (original) => ({
  ...(await original<typeof import("@starkeep/admin-installer/custom-domain")>()),
  findHostedZone: async () => state.zone,
  setUpBlockers: async () => state.blockers,
  checkCustomDomain: async (_status: unknown, _creds: unknown, config: unknown) => {
    state.checkedConfig = config;
    if (state.checkError) throw state.checkError;
    return state.check;
  },
}));

const { main } = await import("../src/main");
const { CliError } = await import("../src/errors");

const D = "photos.example.com";
const ALIAS = "d1.cloudfront.net";
const VALIDATION = { name: `_a.${D}`, type: "CNAME", value: "_b.acm-validations.aws." };

function writeConfig(extra: Record<string, unknown>): void {
  writeFileSync(
    configPath(),
    JSON.stringify({
      stackPrefix: "sk",
      userPoolId: "us-east-2_abc",
      auroraEndpoint: "db",
      cloudfrontDomain: ALIAS,
      publicBaseUrl: `https://${ALIAS}`,
      ...extra,
    }),
  );
}

const route53Active = (extra: Partial<CustomDomainStatus> = {}): CustomDomainStatus => ({
  name: D,
  mode: "route53",
  status: "active",
  hostedZoneId: "Z1",
  aliasTarget: ALIAS,
  wildcard: true,
  ...extra,
});
const external = (status: CustomDomainStatus["status"], extra: Partial<CustomDomainStatus> = {}) =>
  ({
    name: D,
    mode: "external",
    status,
    validationRecord: VALIDATION,
    certificateArn: "arn:c",
    aliasTarget: ALIAS,
    wildcard: true,
    ...extra,
  }) as CustomDomainStatus;

async function run(argv: string[], answers?: string[]) {
  let out = "";
  let err = "";
  const code = await main(argv, {
    cwd: dir,
    interactive: answers !== undefined,
    ...(answers ? { answers } : {}),
    stdout: (t) => void (out += t),
    stderr: (t) => void (err += t),
  });
  const lines = out.split("\n").filter((l) => l.startsWith("{"));
  const result = lines.length > 0 ? (JSON.parse(lines.at(-1)!) as Record<string, any>) : null;
  return { code, out, err, result };
}

beforeEach(() => {
  state.runs = [];
  state.install = () => {};
  state.zone = null;
  state.blockers = [];
  state.check = { pointsAtDistribution: true, wildcardPointsAtDistribution: true };
  state.checkError = null;
  state.apps = [];
  state.platform = { kind: "current", record: {} };
  state.signIns = 0;
  writeConfig({});
});

describe("starkeep cloud domain (CLOUD-SETUP-179)", () => {
  it("names the cloud's address and the setup command with no domain, and signs nobody in", async () => {
    const { code, out } = await run(["cloud", "domain"]);
    expect(code).toBe(0);
    expect(out).toContain(`STATE   no custom domain; the cloud answers on https://${ALIAS}`);
    expect(out).toContain("Next: run `starkeep cloud domain set <domain>`");
    expect(state.signIns).toBe(0);
  });

  it("lists the records to add, the check, and the step a pending external domain awaits", async () => {
    writeConfig({ customDomain: D, customDomainStatus: external("pending-validation") });
    state.check = {
      certificateStatus: "PENDING_VALIDATION",
      pointsAtDistribution: false,
      wildcardPointsAtDistribution: false,
    };
    const { code, out } = await run(["cloud", "domain"]);
    expect(code).toBe(0);
    expect(out).toContain(`DOMAIN  ${D}`);
    expect(out).toContain("DNS     hosted at another DNS provider");
    expect(out).toContain("STATE   the certificate awaits validation");
    expect(out).toContain("Add these records at your DNS provider:");
    expect(out).toMatch(new RegExp(`CNAME {2}_a\\.${D.replace(/\./g, "\\.")} +_b\\.acm`));
    expect(out).toMatch(new RegExp(`CNAME {2}\\*\\.${D.replace(/\./g, "\\.")} +${ALIAS}`));
    expect(out).toContain("The certificate is not issued yet (PENDING_VALIDATION).");
    expect(out).toContain(`${D} does not point at the cloud yet.`);
    expect(out).toContain(`*.${D} does not point at the cloud yet.`);
    expect(out).toContain(
      `Waiting for the certificate to be issued and ${D} to point at the cloud. Then run \`starkeep cloud domain apply\`.`,
    );
    expect(state.runs).toEqual([]);
  });

  it("says apps get their own addresses on an active Route53 domain, and gives a script the same facts", async () => {
    writeConfig({ customDomain: D, customDomainStatus: route53Active() });
    const text = await run(["cloud", "domain"]);
    expect(text.out).toContain("DNS     the Route53 zone in this AWS account");
    expect(text.out).toContain(`STATE   active; the cloud answers on ${D}`);
    expect(text.out).toContain(`APPS    own addresses by default, such as <app>.${D}`);
    expect(text.out).toContain("Nothing is left to do.");
    const json = await run(["cloud", "domain", "--json"]);
    expect(json.result).toMatchObject({
      ok: true,
      data: { domain: D, ownAddresses: true, next: { kind: "done" }, records: [] },
    });
  });

  it("names the record that keeps apps on the shared address (CLOUD-SETUP-177)", async () => {
    const record = `CNAME *.${D} (other.example.net)`;
    writeConfig({
      customDomain: D,
      customDomainStatus: route53Active({ wildcard: false, wildcardRecord: record }),
    });
    state.check = {
      pointsAtDistribution: true,
      wildcardPointsAtDistribution: false,
      wildcardRecordNow: record,
    };
    const { out } = await run(["cloud", "domain"]);
    expect(out).toContain("APPS    the shared address");
    expect(out).toContain(
      `Apps use the shared address, because the zone already has \`${record}\`.`,
    );
    expect(out).toContain(`Waiting for ${record} to be removed.`);
  });

  it("refuses a word it does not know", async () => {
    const { code, err } = await run(["cloud", "domain", "photos.example.com"]);
    expect(code).toBe(2);
    expect(err).toContain('Unknown command "cloud domain photos.example.com"');
  });
});

describe("starkeep cloud domain and the consent pages' own address (STA-300)", () => {
  const host = `connect.${D}`;
  const record = { name: host, type: "CNAME", value: "d-1.execute-api.us-east-2.amazonaws.com" };
  const show = async (connectAddress: Record<string, unknown>, status = external("active")) => {
    writeConfig({
      customDomain: D,
      customDomainStatus: status,
      apiGatewayUrl: "https://gw.example",
      connectAddress: { host, domains: [D], ...connectAddress },
    });
    return run(["cloud", "domain"]);
  };

  it("says that the pages answer on connect.<domain> (CLOUD-SETUP-861)", async () => {
    state.check.connectAnswers = true;
    const { code, out } = await show({ state: "ready" }, route53Active());
    expect(code).toBe(0);
    expect(out).toContain(`The consent pages answer on \`${host}\`.`);
    expect(out).toContain("Nothing is left to do.");
    expect(state.checkedConfig).toMatchObject({
      apiGatewayUrl: "https://gw.example",
      connectAddress: { host },
    });
  });

  it("says that a dead address does not answer, shows the record to restore, and offers the update (CLOUD-SETUP-870)", async () => {
    state.check.connectAnswers = false;
    const { code, out } = await show({ state: "ready", record });
    expect(code).toBe(0);
    expect(out).toContain(`\`${host}\` does not answer. Restore its record`);
    expect(out).toMatch(new RegExp(`CNAME {2}${host.replace(/\./g, "\\.")} +d-1\\.execute-api`));
    expect(out).toContain(
      "Next: run `starkeep cloud domain apply` to open the consent pages on the gateway's address.",
    );
  });

  it("refuses to apply before the record exists, and updates once it does (CLOUD-SETUP-862)", async () => {
    const message = `The consent pages stay on gw.example. ${host} does not lead there yet.`;
    state.check.connectAnswers = false;
    const { out } = await show({ state: "waiting", message, record });
    expect(out).toContain(message);
    const refused = await run(["cloud", "domain", "apply", "--yes"]);
    expect(refused.code).toBe(1);
    expect(state.runs).toEqual([]);
    state.check.connectAnswers = true;
    const applied = await run(["cloud", "domain", "apply", "--yes"]);
    expect(applied.code).toBe(0);
    expect(applied.out).toContain(`The update will open the consent pages on ${host}.`);
    expect(state.runs).toHaveLength(1);
  });

  it("names the record that a removal deletes, and the programs to connect again (CLOUD-SETUP-863)", async () => {
    await show({ state: "ready" }, route53Active());
    const { out } = await run(["cloud", "domain", "remove"], ["n"]);
    expect(out).toContain(`deletes the A records at ${D}, *.${D} and ${host} from`);
    expect(out).toContain("Programs that members connected on the domain must be connected again.");
    expect(state.runs).toEqual([]);
  });

  it("shows what a removal left for the next update", async () => {
    writeConfig({ connectAddress: { state: "waiting", message: "AWS holds it.", domains: [D] } });
    expect((await run(["cloud", "domain"])).out).toContain("AWS holds it.");
  });
});

describe("starkeep cloud domain and the sign-in page's own address (STA-300)", () => {
  const host = `auth.${D}`;
  const AWS_HOST = "sk-1.auth.us-east-2.amazoncognito.com";
  const record = { name: host, type: "CNAME", value: "d9.cloudfront.net" };
  const show = async (signIn: Record<string, unknown> | undefined, argv: string[] = []) => {
    writeConfig({
      customDomain: D,
      customDomainStatus: external("active"),
      cognitoDomain: AWS_HOST,
      deviceUserPoolClientId: "device",
      connectAddress: { state: "ready", host: `connect.${D}`, domains: [D], signIn },
    });
    return run(["cloud", "domain", ...argv]);
  };

  it("names the page's address on the domain, for a script too (CLOUD-SETUP-853)", async () => {
    state.check.signInAnswers = true;
    const { code, out } = await show({ state: "ready", host });
    expect(code).toBe(0);
    expect(out).toContain(`SIGN-IN ${host}\n`);
    expect(out).toContain(`The sign-in page answers on \`${host}\`.`);
    expect(out).toContain("Nothing is left to do.");
    expect(state.checkedConfig).toMatchObject({ deviceUserPoolClientId: "device" });
    const { result } = await show({ state: "ready", host }, ["--json"]);
    expect(result!.data).toMatchObject({ signInPage: host, connectAddress: { signIn: { host } } });
  });

  it("names the AWS address, what the move awaits, and the next command (CLOUD-SETUP-845, CLOUD-SETUP-853)", async () => {
    const message = `The sign-in page stays on ${AWS_HOST}. ${host} does not show it yet.`;
    state.check.signInAnswers = false;
    const { out } = await show({ state: "waiting", host, message, record });
    expect(out).toContain(`SIGN-IN ${AWS_HOST}\n`);
    expect(out).toContain(message);
    expect(out).toMatch(new RegExp(`CNAME {2}${host.replace(/\./g, "\\.")} +d9\\.cloudfront`));
    expect(out).toContain(
      `Waiting for ${host} to show the sign-in page. Then run \`starkeep cloud domain apply\`.`,
    );
    state.check.signInAnswers = true;
    const applied = await run(["cloud", "domain", "apply", "--yes"]);
    expect(applied.out).toContain(`The update will open the sign-in page on ${host}.`);
    expect(state.runs).toHaveLength(1);
  });

  it("says that a dead page does not answer, and offers the way back (CLOUD-SETUP-851)", async () => {
    state.check.signInAnswers = false;
    const { out } = await show({ state: "ready", host, record });
    expect(out).toContain(`\`${host}\` does not answer. Restore the record of \`${host}\``);
    expect(out).toContain(
      "Next: run `starkeep cloud domain apply` to return the sign-in page to the AWS address.",
    );
  });

  it("names the AWS address before the first update that looks for the page's own", async () => {
    const { out } = await show(undefined);
    expect(out).toContain(`SIGN-IN ${AWS_HOST}\n`);
    expect(out).not.toContain(host);
  });

  it("names no sign-in page on a cloud without a domain", async () => {
    writeConfig({ cognitoDomain: AWS_HOST });
    expect((await run(["cloud", "domain"])).out).not.toMatch(/sign-in/i);
  });

  it("says before a setup and a removal where the page goes (CLOUD-SETUP-843, CLOUD-SETUP-849)", async () => {
    await show({ state: "ready", host });
    const removal = await run(["cloud", "domain", "remove"], ["n"]);
    expect(removal.out).toContain("The sign-in page returns to the AWS address.");
    writeConfig({});
    const setup = await run(["cloud", "domain", "set", D], ["n"]);
    expect(setup.out).toContain(`The sign-in page moves to \`${host}\`.`);
    expect(state.runs).toEqual([]);
  });
});

describe("starkeep cloud domain set (CLOUD-SETUP-180)", () => {
  it("shows the Route53 records it adds, asks, and saves and updates only on yes", async () => {
    state.zone = { id: "Z1", name: "example.com" };
    const declined = await run(["cloud", "domain", "set", "Photos.Example.com."], ["n"]);
    expect(declined.code).toBe(0);
    expect(declined.out).toContain("lives in the Route53 zone example.com in this AWS account");
    expect(declined.out).toContain(`- \`A *.${D}\` points every name under the domain`);
    expect(declined.err).toContain(`Set up ${D}? [y/N]`);
    expect(declined.out).toContain("Nothing changed.");
    expect(readJson().customDomain).toBeUndefined();
    expect(state.runs).toEqual([]);

    state.install = (config) => {
      config.customDomainStatus = route53Active();
      config.publicBaseUrl = `https://${D}`;
    };
    const approved = await run(["cloud", "domain", "set", D], ["y"]);
    expect(approved.code).toBe(0);
    expect(state.runs).toEqual([
      { name: "install-cloud-data-server", command: "starkeep cloud domain set", customDomain: D },
    ]);
    expect(approved.out).toContain(`STATE   active; the cloud answers on ${D}`);
  });

  it("lists the terminal's steps for a domain hosted elsewhere, and exits 0 with the records once the first update is done (CLOUD-SETUP-181)", async () => {
    state.install = (config) => {
      config.customDomainStatus = external("pending-validation");
    };
    state.check = {
      certificateStatus: "PENDING_VALIDATION",
      pointsAtDistribution: false,
      wildcardPointsAtDistribution: false,
    };
    const { code, result } = await run(["cloud", "domain", "set", D, "--yes", "--json"]);
    expect(code).toBe(0);
    expect(result).toMatchObject({
      ok: true,
      data: { changed: true, status: { status: "pending-validation" }, next: { kind: "wait" } },
    });
    expect(result!.data.records).toHaveLength(3);
    expect(result!.data.nextCommand).toBe("starkeep cloud domain apply");
    const text = await run(["cloud", "domain", "set", "pics.example.com", "--yes"]);
    expect(text.out).toContain("1. This command runs a cloud update that requests a certificate");
    expect(text.out).toContain("4. `starkeep cloud domain apply` runs a second cloud update");
  });

  it("refuses a record in the zone that the cloud did not create, before anything is saved (CLOUD-SETUP-186)", async () => {
    state.zone = { id: "Z1", name: "example.com" };
    state.blockers = [`CNAME ${D} (other.example.net)`];
    const { code, err } = await run(["cloud", "domain", "set", D, "--yes"]);
    expect(code).toBe(1);
    expect(err).toContain(
      `Route53 already has CNAME ${D} (other.example.net), which the cloud did not create. Remove it, then set up ${D}.`,
    );
    expect(readJson().customDomain).toBeUndefined();
    expect(state.runs).toEqual([]);
  });

  it("goes on with a warning when this sign-in cannot read the zone's records yet", async () => {
    state.zone = { id: "Z1", name: "example.com" };
    state.blockers = null;
    const { code, err } = await run(["cloud", "domain", "set", D, "--yes"]);
    expect(code).toBe(0);
    expect(err).toContain("cannot read the zone's records yet, so the update checks them instead");
    expect(state.runs).toHaveLength(1);
  });

  it("says the update deploys this checkout too, and refuses a cloud that runs commits the checkout lacks (CLOUD-SETUP-185)", async () => {
    state.platform = {
      kind: "behind",
      record: { commit: "abcdef12", dirty: false, branch: "main" },
      cloudLacks: [{ commit: "c", subject: "s" }],
    };
    const behind = await run(["cloud", "domain", "set", D, "--yes"]);
    expect(behind.out).toContain(
      "The update also deploys this checkout's cloud data server, which differs from the one the cloud runs: behind this checkout by 1 commit(s)",
    );
    expect(state.runs).toHaveLength(1);
  });

  it("refuses a cloud that runs commits this checkout lacks, before anything is saved (CLOUD-SETUP-185)", async () => {
    state.platform = {
      kind: "ahead",
      record: { commit: "abcdef12", dirty: false, branch: "feature" },
      checkoutLacks: [{ commit: "c0ffee00", subject: "s" }],
    };
    const { code, err } = await run(["cloud", "domain", "set", D, "--yes"]);
    expect(code).toBe(1);
    expect(err).toContain("starkeep update --platform --force");
    expect(readJson().customDomain).toBeUndefined();
    expect(state.runs).toEqual([]);
  });

  it("changes from an active domain in one update, showing the removal's words first", async () => {
    writeConfig({
      customDomain: "old.example.com",
      customDomainStatus: route53Active({ name: "old.example.com" }),
    });
    state.zone = { id: "Z1", name: "example.com" };
    const { out } = await run(["cloud", "domain", "set", D, "--yes"]);
    expect(out).toContain(`Changing from old.example.com to ${D}.`);
    expect(out).toContain("every link sent with old.example.com stops working");
    expect(out.indexOf("old.example.com stops working")).toBeLessThan(
      out.indexOf("lives in the Route53 zone"),
    );
    expect(state.runs).toHaveLength(1);
  });

  it("changes nothing for the domain the cloud already uses", async () => {
    writeConfig({ customDomain: D, customDomainStatus: route53Active() });
    const { code, out } = await run(["cloud", "domain", "set", D, "--yes"]);
    expect(code).toBe(0);
    expect(out).toContain(`${D} is already the cloud's custom domain.`);
    expect(state.runs).toEqual([]);
  });

  it("prints the state without the check and exits 0 when the check after the update cannot read ACM (CLOUD-SETUP-188)", async () => {
    state.install = (config) => {
      config.customDomainStatus = external("pending-validation");
      state.checkError = new Error("AccessDeniedException: acm:DescribeCertificate");
    };
    const { code, out, err, result } = await run(["cloud", "domain", "set", D, "--yes"]);
    expect(code).toBe(0);
    expect(state.runs).toHaveLength(1);
    expect(out).toContain("STATE   the certificate awaits validation");
    expect(out).not.toContain("Check:");
    expect(out).toContain("Next: run `starkeep cloud domain` to check the domain.");
    expect(err).toContain(
      `The update finished, but the check of ${D} failed (AccessDeniedException: acm:DescribeCertificate).`,
    );
    const json = await run(["cloud", "domain", "apply", "--json"]);
    expect(json.code).toBe(1);
  });

  it("keeps the saved domain when the update fails, and `cloud domain` then names apply (CLOUD-SETUP-189)", async () => {
    state.zone = { id: "Z1", name: "example.com" };
    state.install = (config) => {
      // The real install records the attempt before it touches AWS, and the
      // run reports its failure as a CliError with exit status 1.
      config.customDomainAttempted = D;
      writeFileSync(configPath(), JSON.stringify(config));
      throw new CliError("The install failed: the certificate request was refused.");
    };
    const failed = await run(["cloud", "domain", "set", D, "--yes"]);
    expect(failed.code).toBe(1);
    expect(failed.err).toContain("The install failed");
    expect(state.runs).toHaveLength(1);
    expect(readJson().customDomain).toBe(D);
    expect(readJson().customDomainStatus).toBeUndefined();

    const shown = await run(["cloud", "domain"]);
    expect(shown.code).toBe(0);
    expect(shown.out).toContain(`DOMAIN  ${D}`);
    expect(shown.out).toContain("STATE   saved, but no update has acted on it yet");
    expect(shown.out).toContain(`Next: run \`starkeep cloud domain apply\` to set up ${D}.`);
  });

  it("asks a script for --yes with exit status 3", async () => {
    const { code } = await run(["cloud", "domain", "set", D]);
    expect(code).toBe(3);
    expect(state.runs).toEqual([]);
  });
});

describe("starkeep cloud domain set refusals (CLOUD-SETUP-182)", () => {
  it("refuses a name the cloud could not answer on with a bad-usage status", async () => {
    const { code, err } = await run(["cloud", "domain", "set", "*.example.com", "--yes"]);
    expect(code).toBe(2);
    expect(err).toContain(
      "Custom domain *.example.com has a wildcard; name one host, such as photos.example.com.",
    );
    expect(readJson().customDomain).toBeUndefined();
  });

  it("refuses another domain while a failed attempt waits", async () => {
    writeConfig({ customDomainAttempted: D });
    const { code, err } = await run(["cloud", "domain", "set", "pics.example.com", "--yes"]);
    expect(code).toBe(1);
    expect(err).toContain(
      `An install for ${D} failed and may have left records behind. Remove ${D} and update the cloud, then set another domain.`,
    );
    expect(state.runs).toEqual([]);
  });
});

describe("starkeep cloud domain apply (CLOUD-SETUP-183)", () => {
  it("refuses with the check while the certificate or the CNAME is not ready", async () => {
    writeConfig({ customDomain: D, customDomainStatus: external("pending-validation") });
    state.check = {
      certificateStatus: "ISSUED",
      pointsAtDistribution: false,
      wildcardPointsAtDistribution: false,
    };
    const { code, out, err } = await run(["cloud", "domain", "apply", "--yes"]);
    expect(code).toBe(1);
    expect(out).toContain("The certificate is issued.");
    expect(out).toContain(`${D} does not point at the cloud yet.`);
    expect(err).toContain(`Nothing applied. Waiting for ${D} to point at the cloud.`);
    expect(state.runs).toEqual([]);
  });

  it("attaches the domain once both checks pass", async () => {
    writeConfig({ customDomain: D, customDomainStatus: external("pending-validation") });
    state.check = {
      certificateStatus: "ISSUED",
      pointsAtDistribution: true,
      wildcardPointsAtDistribution: true,
    };
    state.install = (config) => {
      config.customDomainStatus = external("active");
    };
    const { code, out } = await run(["cloud", "domain", "apply", "--yes"]);
    expect(code).toBe(0);
    expect(out).toContain(`The update will attach ${D}.`);
    expect(state.runs).toEqual([
      {
        name: "install-cloud-data-server",
        command: "starkeep cloud domain apply",
        customDomain: D,
      },
    ]);
    expect(out).toContain(`STATE   active; the cloud answers on ${D}`);
  });

  it("attaches the certificate for the wildcard name once it is issued (CLOUD-SETUP-178)", async () => {
    writeConfig({ customDomain: D, customDomainStatus: external("active", { wildcard: false }) });
    state.check = {
      certificateStatus: "ISSUED",
      pointsAtDistribution: true,
      wildcardPointsAtDistribution: true,
      wildcardCertificateStatus: "ISSUED",
    };
    const { code, out } = await run(["cloud", "domain", "apply", "--yes"]);
    expect(code).toBe(0);
    expect(out).toContain(`The update will attach the certificate for *.${D}.`);
    expect(state.runs).toHaveLength(1);
  });

  it("moves apps that await their own addresses (CLOUD-SETUP-176)", async () => {
    writeConfig({ customDomain: D, customDomainStatus: external("active") });
    state.apps = [
      { appId: "dice", webApp: true, addressChoice: null, ownAddress: null },
      { appId: "chess", webApp: true, addressChoice: "shared", ownAddress: null },
      { appId: "notes", webApp: true, addressChoice: "own", ownAddress: `notes.${D}` },
    ];
    const { out } = await run(["cloud", "domain", "apply", "--yes"]);
    expect(out).toContain("The update will move 1 app(s) to their own addresses.");
    expect(state.runs).toHaveLength(1);
  });

  it("does not count a site-only app, which stays on the shared address (SITES-039)", async () => {
    writeConfig({ customDomain: D, customDomainStatus: external("active") });
    state.apps = [
      {
        appId: "blog",
        webApp: true,
        addressChoice: null,
        ownAddress: null,
        manifest: { infraRequirements: { compute: { enabled: false }, publicSite: {} } },
      },
    ];
    const { code, out } = await run(["cloud", "domain", "apply", "--yes"]);
    expect(code).toBe(0);
    expect(out).toContain("Nothing is left to do.");
    expect(state.runs).toHaveLength(0);
  });

  it("prints the state without the check and exits 0 when the check after the update cannot read ACM (CLOUD-SETUP-188)", async () => {
    writeConfig({ customDomain: D, customDomainStatus: external("pending-validation") });
    state.check = {
      certificateStatus: "ISSUED",
      pointsAtDistribution: true,
      wildcardPointsAtDistribution: true,
    };
    state.install = (config) => {
      config.customDomainStatus = external("active");
      state.checkError = new Error("Throttled");
    };
    const { code, out, err } = await run(["cloud", "domain", "apply", "--yes", "--json"]);
    expect(code).toBe(0);
    expect(state.runs).toHaveLength(1);
    const result = JSON.parse(
      out
        .split("\n")
        .filter((l) => l.startsWith("{"))
        .at(-1)!,
    );
    expect(result).toMatchObject({
      ok: true,
      data: { applied: true, check: null, checkError: "Throttled", status: { status: "active" } },
    });
    expect(err).toContain(`The update finished, but the check of ${D} failed (Throttled).`);
  });

  it("finishes a removal that did not run", async () => {
    writeConfig({ customDomainStatus: route53Active() });
    state.install = (config) => {
      delete config.customDomainStatus;
    };
    const { code, out } = await run(["cloud", "domain", "apply", "--yes"]);
    expect(code).toBe(0);
    expect(out).toContain(`The update will finish removing ${D}.`);
    expect(state.runs).toHaveLength(1);
  });

  it("says nothing is left to apply, and exits 0", async () => {
    writeConfig({ customDomain: D, customDomainStatus: route53Active() });
    const done = await run(["cloud", "domain", "apply", "--yes"]);
    expect(done.code).toBe(0);
    expect(done.out).toContain("Nothing is left to do.");
    writeConfig({});
    const none = await run(["cloud", "domain", "apply", "--yes"]);
    expect(none.code).toBe(0);
    expect(none.out).toContain("The cloud has no custom domain, so nothing is left to apply.");
    expect(state.runs).toEqual([]);
  });
});

describe("starkeep cloud domain remove (CLOUD-SETUP-184)", () => {
  it("shows the links that break and the records that go, and removes only on yes", async () => {
    writeConfig({ customDomain: D, customDomainStatus: route53Active() });
    const declined = await run(["cloud", "domain", "remove"], ["n"]);
    expect(declined.out).toContain(`every link sent with ${D} stops working`);
    expect(declined.out).toContain(`deletes the A records at ${D} and *.${D}`);
    expect(declined.err).toContain(`Remove ${D}? [y/N]`);
    expect(readJson().customDomain).toBe(D);
    expect(state.runs).toEqual([]);

    state.install = (config) => {
      delete config.customDomainStatus;
      config.publicBaseUrl = `https://${ALIAS}`;
    };
    const approved = await run(["cloud", "domain", "remove"], ["y"]);
    expect(approved.code).toBe(0);
    expect(state.runs).toEqual([
      {
        name: "install-cloud-data-server",
        command: "starkeep cloud domain remove",
        customDomain: undefined,
      },
    ]);
    expect(approved.out).toContain(`The cloud answers on https://${ALIAS}.`);
  });

  it("lists the provider records for an external domain", async () => {
    writeConfig({ customDomain: D, customDomainStatus: external("active") });
    const { out } = await run(["cloud", "domain", "remove"], ["n"]);
    expect(out).toContain("The cloud update changes no DNS records.");
    expect(out).toContain(`- CNAME *.${D}`);
    expect(out).toContain(`Keep the record \`CNAME _a.${D}\``);
  });

  it("clears a saved domain no update applied, without an update (CLOUD-SETUP-115)", async () => {
    writeConfig({ customDomain: D });
    const { code, out } = await run(["cloud", "domain", "remove"]);
    expect(code).toBe(0);
    expect(out).toContain(`Removed ${D}, which no update had applied.`);
    expect(readJson().customDomain).toBeUndefined();
    expect(state.runs).toEqual([]);
  });
});

describe("starkeep cloud status (CLOUD-SETUP-187)", () => {
  it("names the domain and the step it awaits", async () => {
    const { domainStatusLine } = await import("../src/commands/domain-state");
    writeConfig({ customDomain: D, customDomainStatus: route53Active() });
    expect(domainStatusLine()).toBe(`${D}, active; the cloud answers on ${D}`);
    writeConfig({ customDomain: D, customDomainStatus: external("pending-validation") });
    expect(domainStatusLine()).toBe(
      `${D}, the certificate awaits validation; run \`starkeep cloud domain\` to check it`,
    );
    writeConfig({ customDomain: D });
    expect(domainStatusLine()).toBe(
      `${D}, saved, but no update has acted on it yet; run \`starkeep cloud domain apply\` to set up ${D}`,
    );
    writeConfig({});
    expect(domainStatusLine()).toBe("none");
  });
});
