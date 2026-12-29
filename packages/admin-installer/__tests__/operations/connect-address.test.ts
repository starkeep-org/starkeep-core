/**
 * The consent pages' and the sign-in page's own addresses inside the platform's
 * install, update and uninstall (STA-300): what each run hands to the phase, what it stores for the
 * next one, and what the operator reads. The phase itself has its own tests
 * (`../connect-address.test.ts`).
 */
import { describe, expect, it } from "vitest";
import type { ConnectAddressInput, ConnectAddressOutcome } from "../../src/connect-address.js";
import type { ConnectAddressState } from "../../src/custom-domain.js";
import { installCloudDataServerOp } from "../../src/operations/install-cloud-data-server.js";
import { uninstallCloudDataServerOp } from "../../src/operations/uninstall-cloud-data-server.js";
import { INSTALLED_CONFIG, readConfigIn, starkeepDirWith, testContext } from "./helpers.js";

const FIRST = "photos.example.com";
const SECOND = "pics.example.com";
const READY: ConnectAddressOutcome = { state: "ready", host: `connect.${FIRST}`, leftovers: [] };

const domainStatus = (name: string, status = "active") => ({
  name,
  mode: "route53" as const,
  status,
  hostedZoneId: "Z1",
  aliasTarget: "d123.cloudfront.net",
  wildcard: true,
});

interface Run {
  input: ConnectAddressInput;
  /** What config.json held while the phase ran. */
  during: ConnectAddressState | undefined;
}

function setup(config: Record<string, unknown>, phase: (input: ConnectAddressInput) => unknown) {
  const dir = starkeepDirWith({
    ...INSTALLED_CONFIG,
    auroraEndpoint: undefined,
    ...config,
  });
  const runs: Run[] = [];
  const customDomain = config.customDomain as string | undefined;
  const t = testContext(dir, {
    bootstrapCapabilities: async () => new Set(["push", "connect"]),
    runCommand: async () => 0,
    ensurePulumiPassphrase: async () => "already-exists",
    installCloudDataServer: async () => ({
      ...INSTALLED_CONFIG,
      apiGatewayUrl: "https://gw.execute-api.us-east-1.amazonaws.com",
      cloudfrontDomain: "d123.cloudfront.net",
      bucketName: "files",
      auroraHostname: "new.dsql.us-east-1.on.aws",
      ...(customDomain
        ? { customDomain: domainStatus(customDomain, (config.status as string) ?? "active") }
        : {}),
    }),
    createDsqlRegistry: () => ({
      listInstalledApps: async () => [{ appId: "photos" }, { appId: "probe" }],
      close: async () => {},
    }),
    reconcileConnectAddress: async (input: ConnectAddressInput) => {
      runs.push({ input, during: stored() });
      return phase(input) as ConnectAddressOutcome;
    },
  } as never);
  const stored = () => readConfigIn(dir).connectAddress as ConnectAddressState | undefined;
  return { dir, t, runs, stored };
}

describe("the install and the update", () => {
  it("set up the address of an active domain, and store that the pages answer there", async () => {
    const { t, runs, stored } = setup({ customDomain: FIRST }, () => READY);
    const result = await installCloudDataServerOp(t.ctx, {}, t.emit);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.input).toMatchObject({
      domain: FIRST,
      earlierDomains: [],
      gatewayHost: "gw.execute-api.us-east-1.amazonaws.com",
      cloudfrontDomain: "d123.cloudfront.net",
      bootstrapCapabilities: ["push", "connect"],
      installedApps: ["photos", "probe"],
    });
    expect(result.connectAddress).toEqual(READY);
    expect(stored()).toEqual({ state: "ready", host: `connect.${FIRST}`, domains: [FIRST] });
    expect(t.progress()).toContain(`consent pages  : https://connect.${FIRST}/connections`);
  });

  it("want no address before the domain is active", async () => {
    const { t, runs, stored } = setup({ customDomain: FIRST, status: "awaiting-dns" }, () => ({
      state: "off",
      leftovers: [],
    }));
    await installCloudDataServerOp(t.ctx, {}, t.emit);
    expect(runs[0]!.input.domain).toBeUndefined();
    expect(stored()).toBeUndefined();
  });

  it("succeed with what is left and what to do, when the address cannot be finished", async () => {
    const message = `The consent pages stay on gw. connect.${FIRST} does not lead there yet.`;
    const record = { name: `connect.${FIRST}`, type: "CNAME", value: "d-1.execute-api" };
    const { t, stored } = setup({ customDomain: FIRST }, () => ({
      state: "waiting",
      host: `connect.${FIRST}`,
      message,
      record,
      leftovers: [],
    }));
    await expect(installCloudDataServerOp(t.ctx, {}, t.emit)).resolves.toMatchObject({
      connectAddress: { state: "waiting", message },
    });
    expect(stored()).toEqual({
      state: "waiting",
      host: `connect.${FIRST}`,
      message,
      record,
      domains: [FIRST],
    });
    expect(t.progress()).toContain(message);
  });

  it("keep the record of a live address at another provider, which only its setup names", async () => {
    const record = { name: `connect.${FIRST}`, type: "CNAME", value: "d-1.execute-api" };
    const { t, runs, stored } = setup({ customDomain: FIRST }, () =>
      runs.length === 1 ? { ...READY, record } : READY,
    );
    await installCloudDataServerOp(t.ctx, {}, t.emit);
    await installCloudDataServerOp(t.ctx, {}, t.emit);
    expect(runs[1]!.during).toMatchObject({ state: "waiting", record });
    expect(stored()).toEqual({
      state: "ready",
      host: `connect.${FIRST}`,
      record,
      domains: [FIRST],
    });
  });

  it("succeed when the phase itself breaks", async () => {
    const { t, stored } = setup({ customDomain: FIRST }, () => {
      throw new Error("disk full");
    });
    await installCloudDataServerOp(t.ctx, {}, t.emit);
    expect(stored()).toMatchObject({ state: "waiting", domains: [FIRST] });
    expect(t.progress()).toContain("is not finished: disk full. The next update continues.");
  });

  it("clean up after each earlier domain until a run reports nothing left", async () => {
    const busy = `connect.${FIRST} is not removed completely.`;
    const { dir, t, runs, stored } = setup(
      { customDomain: SECOND, connectAddress: { state: "ready", domains: [FIRST] } },
      () => ({
        state: "ready",
        host: `connect.${SECOND}`,
        message: busy,
        leftovers: runs.length === 1 ? [FIRST] : [],
      }),
    );
    await installCloudDataServerOp(t.ctx, {}, t.emit);
    expect(stored()!.domains).toEqual([FIRST, SECOND]);
    await installCloudDataServerOp(t.ctx, {}, t.emit);
    expect(runs.map((r) => r.input.earlierDomains)).toEqual([[FIRST], [FIRST]]);
    expect(stored()!.domains).toEqual([SECOND]);
    expect(readConfigIn(dir).apiGatewayUrl).toBe("https://gw.execute-api.us-east-1.amazonaws.com");
  });

  it("name the domains and the next step already while the phase works, for a run that is stopped", async () => {
    const { t, runs } = setup(
      { customDomain: SECOND, connectAddress: { state: "ready", domains: [FIRST] } },
      () => READY,
    );
    await installCloudDataServerOp(t.ctx, {}, t.emit);
    expect(runs[0]!.during).toEqual({
      state: "waiting",
      host: `connect.${SECOND}`,
      message:
        "The last run stopped before the consent pages' own address was finished. " +
        "Update the platform again.",
      domains: [FIRST, SECOND],
      signIn: {
        state: "waiting",
        host: `auth.${SECOND}`,
        message:
          "The last run stopped before the sign-in page's own address was finished. " +
          "Update the platform again.",
      },
    });
  });

  it("leave the address to the install after a pending upgrade", async () => {
    const { t, runs } = setup({ customDomain: FIRST }, () => READY);
    await installCloudDataServerOp(t.ctx, { stopBeforeBreaking: true }, t.emit);
    expect(runs).toEqual([]);
  });
});

describe("the sign-in page's address (CLOUD-SETUP-843)", () => {
  const record = { name: `auth.${FIRST}`, type: "CNAME", value: "dauth.cloudfront.net" };

  it("moves with the domain, and the update names it", async () => {
    const { t, runs, stored } = setup({ customDomain: FIRST }, () => ({
      ...READY,
      signIn: { state: "ready", host: `auth.${FIRST}`, leftovers: [] },
    }));
    await installCloudDataServerOp(t.ctx, {}, t.emit);
    expect(runs[0]!.input.signIn).toMatchObject({
      userPoolId: INSTALLED_CONFIG.userPoolId,
      clientId: INSTALLED_CONFIG.deviceUserPoolClientId,
      awsHost: INSTALLED_CONFIG.cognitoDomain,
      withdrawn: false,
    });
    expect(stored()!.signIn).toEqual({ state: "ready", host: `auth.${FIRST}` });
    expect(t.progress()).toContain(`sign-in page   : https://auth.${FIRST}`);
  });

  it("does not fail the update, which says why the page stays (CLOUD-SETUP-844)", async () => {
    const message = "The sign-in page stays on sktest.auth. AWS refused to create it.";
    const { t, runs, stored } = setup({ customDomain: FIRST }, () =>
      runs.length === 1
        ? {
            ...READY,
            signIn: { state: "waiting", host: `auth.${FIRST}`, message, record, leftovers: [] },
          }
        : { ...READY, signIn: { state: "ready", host: `auth.${FIRST}`, leftovers: [] } },
    );
    await installCloudDataServerOp(t.ctx, {}, t.emit);
    expect(stored()!.signIn).toEqual({ state: "waiting", host: `auth.${FIRST}`, message, record });
    expect(t.progress()).toContain(message);
    // The record that the operator then added must stay, so the config keeps it.
    await installCloudDataServerOp(t.ctx, {}, t.emit);
    expect(stored()!.signIn).toEqual({ state: "ready", host: `auth.${FIRST}`, record });
  });

  it.each([
    ["changes", SECOND],
    ["is removed", undefined],
  ])("is withdrawn before the install when the domain %s (CLOUD-SETUP-850)", async (_l, next) => {
    const order: string[] = [];
    const { t, runs } = setup(
      { customDomain: next, customDomainStatus: domainStatus(FIRST) },
      () => ({ state: "off", leftovers: [] }),
    );
    const overrides = t.ctx.overrides!;
    const install = overrides.installCloudDataServer!;
    overrides.installCloudDataServer = async (config) => {
      order.push("install");
      return install(config);
    };
    overrides.deleteSignInAddress = async () => {
      order.push("withdraw");
      return true;
    };
    overrides.sleep = async (ms) => void order.push(`wait ${ms}`);
    await installCloudDataServerOp(t.ctx, {}, t.emit);
    expect(order).toEqual(["withdraw", "wait 65000", "install"]);
    expect(runs[0]!.input.signIn!.withdrawn).toBe(true);
  });

  it("stays named while the domain stays, and a failed withdrawal stops no update", async () => {
    let asked = 0;
    const failing = async () => {
      asked++;
      throw new Error("no answer");
    };
    const same = setup(
      { customDomain: FIRST, customDomainStatus: domainStatus(FIRST) },
      () => READY,
    );
    same.t.ctx.overrides!.deleteSignInAddress = failing;
    await installCloudDataServerOp(same.t.ctx, {}, same.t.emit);
    expect(asked).toBe(0);

    const changed = setup(
      { customDomain: SECOND, customDomainStatus: domainStatus(FIRST) },
      () => READY,
    );
    changed.t.ctx.overrides!.deleteSignInAddress = failing;
    await installCloudDataServerOp(changed.t.ctx, {}, changed.t.emit);
    expect(asked).toBe(1);
    expect(changed.runs[0]!.input.signIn!.withdrawn).toBe(false);
  });

  it("keeps an earlier domain in play until an install has deleted its certificate", async () => {
    const { t, stored } = setup(
      { customDomain: SECOND, connectAddress: { state: "ready", domains: [FIRST] } },
      () => ({
        state: "ready",
        host: `connect.${SECOND}`,
        leftovers: [],
        signIn: { state: "ready", host: `auth.${SECOND}`, leftovers: [] },
      }),
    );
    const overrides = t.ctx.overrides!;
    const install = overrides.installCloudDataServer!;
    const swept: unknown[] = [];
    // The address of the earlier domain held the certificate during the first sweep.
    let left = [FIRST];
    overrides.installCloudDataServer = async (config) => {
      swept.push(config.earlierDomains);
      return { ...(await install(config)), certificatesLeft: left };
    };
    await installCloudDataServerOp(t.ctx, {}, t.emit);
    expect(stored()!.domains).toEqual([FIRST, SECOND]);
    left = [];
    await installCloudDataServerOp(t.ctx, {}, t.emit);
    expect(stored()!.domains).toEqual([SECOND]);
    expect(swept).toEqual([[FIRST], [FIRST, SECOND]]);
  });

  it("keeps the CNAMEs that the operator added through a run that fails", async () => {
    const consent = { name: `connect.${FIRST}`, type: "CNAME", value: "d-1.execute-api" };
    const failed = { state: "waiting", message: "AWS did not answer.", leftovers: [] };
    const { t, runs, stored } = setup({ customDomain: FIRST }, () =>
      runs.length === 1
        ? {
            ...READY,
            record: consent,
            signIn: { state: "ready", host: `auth.${FIRST}`, record, leftovers: [] },
          }
        : runs.length === 2
          ? {
              ...failed,
              host: `connect.${FIRST}`,
              signIn: { ...failed, host: `auth.${FIRST}` },
            }
          : { ...READY, signIn: { state: "ready", host: `auth.${FIRST}`, leftovers: [] } },
    );
    for (let i = 0; i < 3; i++) {
      await installCloudDataServerOp(t.ctx, {}, t.emit);
      expect(stored(), `run ${i + 1}`).toMatchObject({ record: consent, signIn: { record } });
    }
  });
});

describe("the uninstall (CLOUD-SETUP-871)", () => {
  const LEFT = `connect.${FIRST} is not removed completely. Run the uninstall again to finish.`;

  /** `uninstallCloudDataServer` as far as the address goes: twice at most, then an error. */
  const removal = async (config: { removeConnectAddress?: () => Promise<string | null> }) => {
    if ((await config.removeConnectAddress!()) === null) return;
    const left = await config.removeConnectAddress!();
    if (left !== null) throw new Error(left);
  };

  it("removes the address of every domain that the config names, and forgets it", async () => {
    const { dir, t, runs } = setup(
      {
        customDomain: SECOND,
        customDomainStatus: domainStatus(FIRST),
        connectAddress: { state: "ready", domains: ["old.example.com"] },
      },
      () => ({ state: "off", leftovers: [] }),
    );
    t.ctx.overrides!.uninstallCloudDataServer = removal as never;
    t.ctx.overrides!.uninstallDrive = async () => {};
    await uninstallCloudDataServerOp(t.ctx, { confirm: true }, t.emit);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.input.domain).toBeUndefined();
    expect(runs[0]!.input.earlierDomains).toEqual(["old.example.com", SECOND, FIRST]);
    expect(readConfigIn(dir).connectAddress).toBeUndefined();
  });

  it("fails with what is left, and keeps the domains for the next uninstall", async () => {
    const { t, runs, stored } = setup({ customDomain: FIRST }, () => ({
      state: "waiting",
      message: LEFT,
      leftovers: [FIRST],
    }));
    t.ctx.overrides!.uninstallCloudDataServer = removal as never;
    t.ctx.overrides!.uninstallDrive = async () => {};
    await expect(uninstallCloudDataServerOp(t.ctx, { confirm: true }, t.emit)).rejects.toThrow(
      LEFT,
    );
    expect(runs).toHaveLength(2);
    expect(runs[0]!.input.continues).toBe("Run the uninstall again to finish.");
    expect(stored()).toEqual({ state: "waiting", message: LEFT, domains: [FIRST] });
  });

  it("fails also with what is left of the sign-in page's address (CLOUD-SETUP-852)", async () => {
    const left = `auth.${FIRST} is not removed completely. Run the uninstall again to finish.`;
    const { t, runs, stored } = setup({ customDomain: FIRST }, () => ({
      state: "off",
      leftovers: [],
      signIn: { state: "waiting", message: left, leftovers: [FIRST] },
    }));
    t.ctx.overrides!.uninstallCloudDataServer = removal as never;
    t.ctx.overrides!.uninstallDrive = async () => {};
    await expect(uninstallCloudDataServerOp(t.ctx, { confirm: true }, t.emit)).rejects.toThrow(
      left,
    );
    expect(runs[0]!.input.signIn!.keepCertificatesOf).toBeUndefined();
    expect(stored()!.domains).toEqual([FIRST]);
    // Admin and the terminal show it until a later run finishes.
    expect(stored()!.signIn).toEqual({ state: "waiting", message: left });
  });
});
