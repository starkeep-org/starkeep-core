/**
 * An app's own CloudFront distribution (STA-95 PR 6): the address stack's
 * ensure and destroy, the wait for CloudFront's deployment with its progress
 * lines, and the temp policy's attach when install-infra has no room.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GetDistributionCommand } from "@aws-sdk/client-cloudfront";
import { DeleteRolePolicyCommand, PutRolePolicyCommand } from "@aws-sdk/client-iam";

const pulumiUpInline = vi.fn();
const pulumiDestroyInline = vi.fn();
const getCloudFrontOriginParameter = vi.fn();
vi.mock("../src/compute-stack", () => ({ pulumiUpInline, pulumiDestroyInline }));
vi.mock("../src/app-creds", () => ({ getCloudFrontOriginParameter }));

const {
  OwnDistributionBootstrapError,
  OwnDistributionTimeoutError,
  attachOwnDistributionPolicy,
  destroyOwnDistribution,
  detachOwnDistributionPolicy,
  ensureOwnDistribution,
  formatWait,
  ownDistributionStackName,
  waitLine,
  waitOwnDistributions,
} = await import("../src/own-distribution");

const creds = { accessKeyId: "A", secretAccessKey: "S", sessionToken: "T", expiration: new Date() };
const TARGET = {
  stackPrefix: "sk",
  region: "us-west-2",
  accountId: "111122223333",
  pulumiStateBucket: "sk-pulumi-state-111122223333-us-west-2",
  apiGatewayUrl: "https://gw123.execute-api.us-west-2.amazonaws.com",
  parts: { routerArn: "arn:router", oacId: "oac1", frameOptionsPolicyId: "rhp1" },
};

beforeEach(() => {
  pulumiUpInline.mockReset();
  pulumiDestroyInline.mockReset();
  getCloudFrontOriginParameter.mockReset();
});

describe("ensureOwnDistribution", () => {
  it("runs the app's address stack with the origin secret and returns the distribution", async () => {
    getCloudFrontOriginParameter.mockResolvedValue("s3cret");
    pulumiUpInline.mockResolvedValue({ host: "d222.cloudfront.net", distributionId: "E222" });
    expect(await ensureOwnDistribution(TARGET, "dice", creds)).toEqual({
      host: "d222.cloudfront.net",
      distributionId: "E222",
    });
    const [run] = pulumiUpInline.mock.calls[0]!;
    expect(run).toMatchObject({
      stackName: "sk-address-dice",
      projectName: "sk-apps",
      pulumiStateBucket: TARGET.pulumiStateBucket,
      awsCreds: creds,
    });
    expect(ownDistributionStackName("sk", "dice")).toBe("sk-address-dice");
  });

  it("stops before any distribution exists when the bootstrap's boundary refuses CloudFront (APP-LIFE-308)", async () => {
    getCloudFrontOriginParameter.mockResolvedValue("s3cret");
    pulumiUpInline.mockRejectedValue(
      new Error(
        "creating CloudFront Distribution: AccessDenied: User: arn:aws:sts::1:assumed-role/sk-install-infra-role/x " +
          "is not authorized to perform: cloudfront:CreateDistribution because no permissions boundary allows the cloudfront:CreateDistribution action",
      ),
    );
    await expect(ensureOwnDistribution(TARGET, "dice", creds)).rejects.toBeInstanceOf(
      OwnDistributionBootstrapError,
    );
    expect(pulumiUpInline).toHaveBeenCalledTimes(1);
  });

  it("says the bootstrap needs an update when the boundary refuses the origin secret", async () => {
    getCloudFrontOriginParameter.mockRejectedValue(
      Object.assign(new Error("not authorized: no permissions boundary allows the ssm:GetParameter action"), {
        name: "AccessDeniedException",
      }),
    );
    const err = await ensureOwnDistribution(TARGET, "dice", creds).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OwnDistributionBootstrapError);
    expect((err as Error).message).toContain("starkeep update --bootstrap");
    expect(pulumiUpInline).not.toHaveBeenCalled();
  });

  it("asks for a platform update when no cloud data server install wrote the origin secret", async () => {
    getCloudFrontOriginParameter.mockResolvedValue(null);
    await expect(ensureOwnDistribution(TARGET, "dice", creds)).rejects.toThrow(
      "starkeep update --platform",
    );
    expect(pulumiUpInline).not.toHaveBeenCalled();
  });
});

describe("waitOwnDistributions", () => {
  /** A clock that sleeps by moving forward, and a CloudFront that deploys each id at a set time. */
  function world(deployedAt: Record<string, number>) {
    let t = 0;
    const send = vi.fn(async (cmd: GetDistributionCommand) => ({
      Distribution: { Status: t >= deployedAt[cmd.input.Id!]! ? "Deployed" : "InProgress" },
    }));
    const lines: string[] = [];
    return {
      lines,
      send,
      opts: {
        creds,
        onProgress: (l: string) => lines.push(l),
        now: () => t,
        sleep: async (ms: number) => void (t += ms),
        client: { send } as never,
      },
    };
  }

  it("reports the wait every 30 seconds until CloudFront deploys the distribution (APP-LIFE-290)", async () => {
    const w = world({ E1: 95_000 });
    await waitOwnDistributions([{ appId: "dice", distributionId: "E1" }], w.opts);
    expect(w.lines).toEqual([
      waitLine("dice", 30_000),
      waitLine("dice", 60_000),
      waitLine("dice", 90_000),
    ]);
    expect(w.lines[2]).toBe(
      "Waiting for CloudFront to deploy dice's own address (1 min 30 s; about 3 min)",
    );
  });

  it("waits for several apps together, with one line per app still deploying", async () => {
    const w = world({ E1: 20_000, E2: 50_000 });
    await waitOwnDistributions(
      [
        { appId: "dice", distributionId: "E1" },
        { appId: "notes", distributionId: "E2" },
      ],
      w.opts,
    );
    expect(w.lines).toEqual([waitLine("notes", 30_000)]);
  });

  it("fails after 25 minutes, naming the apps still deploying (APP-LIFE-309)", async () => {
    const w = world({ E1: Infinity });
    const err = await waitOwnDistributions([{ appId: "dice", distributionId: "E1" }], w.opts).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(OwnDistributionTimeoutError);
    expect((err as InstanceType<typeof OwnDistributionTimeoutError>).appIds).toEqual(["dice"]);
    expect(w.lines.at(-1)).toContain("(24 min 30 s; about 3 min)");
  });

  it("keeps polling while a fresh grant has not reached CloudFront", async () => {
    const w = world({ E1: 0 });
    w.send.mockRejectedValueOnce(Object.assign(new Error("AccessDenied"), { name: "AccessDenied" }));
    await waitOwnDistributions([{ appId: "dice", distributionId: "E1" }], w.opts);
    expect(w.send).toHaveBeenCalledTimes(2);
  });

  it("formats waits", () => {
    expect(formatWait(45_000)).toBe("45 s");
    expect(formatWait(120_000)).toBe("2 min");
    expect(formatWait(90_400)).toBe("1 min 30 s");
  });
});

describe("destroyOwnDistribution", () => {
  it("destroys the address stack and reports the removal every 30 seconds (APP-LIFE-296)", async () => {
    vi.useFakeTimers();
    try {
      let finish!: () => void;
      pulumiDestroyInline.mockReturnValue(new Promise<void>((r) => (finish = r)));
      const lines: string[] = [];
      const done = destroyOwnDistribution(TARGET, "dice", creds, (l) => lines.push(l), {
        now: () => Date.now(),
      });
      await vi.advanceTimersByTimeAsync(65_000);
      finish();
      await done;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(lines).toEqual([
        "Removing dice's own address from CloudFront (30 s; about 4 min)",
        "Removing dice's own address from CloudFront (1 min; about 4 min)",
      ]);
      expect(pulumiDestroyInline.mock.calls[0]![0]).toMatchObject({
        stackName: "sk-address-dice",
        projectName: "sk-apps",
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the temp-own-distribution policy", () => {
  const policy = {
    stackPrefix: "sk",
    accountId: "111122223333",
    region: "us-west-2",
    storeArn: "arn:aws:cloudfront::111122223333:key-value-store/abc",
    holder: "dice",
  };

  it("attaches under the app's name with the app's tag conditions", async () => {
    const send = vi.fn(async () => ({}));
    await attachOwnDistributionPolicy(policy, creds, () => {}, { iam: { send } as never });
    const input = (send.mock.calls[0] as unknown as [PutRolePolicyCommand])[0].input;
    expect(input.RoleName).toBe("sk-install-infra-role");
    expect(input.PolicyName).toBe("temp-own-distribution-dice");
    expect(input.PolicyDocument).toContain('"aws:ResourceTag/starkeep:ownAddressApp":"dice"');
  });

  it("drops the app tag for the platform's sync", async () => {
    const send = vi.fn(async () => ({}));
    await attachOwnDistributionPolicy({ ...policy, holder: "platform" }, creds, () => {}, {
      iam: { send } as never,
    });
    const input = (send.mock.calls[0] as unknown as [PutRolePolicyCommand])[0].input;
    expect(input.PolicyName).toBe("temp-own-distribution-platform");
    expect(input.PolicyDocument).not.toContain("ownAddressApp");
  });

  it("waits for room when install-infra's inline policies are full, and says so", async () => {
    let t = 0;
    const full = Object.assign(new Error("Maximum policy size exceeded"), {
      name: "LimitExceededException",
    });
    const send = vi.fn().mockRejectedValueOnce(full).mockRejectedValueOnce(full).mockResolvedValue({});
    const lines: string[] = [];
    await attachOwnDistributionPolicy(policy, creds, (l) => lines.push(l), {
      iam: { send } as never,
      now: () => t,
      sleep: async (ms) => void (t += ms),
    });
    expect(send).toHaveBeenCalledTimes(3);
    expect(lines).toEqual(["Waiting for another install to finish before CloudFront work starts"]);
  });

  it("detaches by name, and treats a missing policy as detached", async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("gone"), { name: "NoSuchEntityException" }));
    await detachOwnDistributionPolicy(policy, creds, { send } as never);
    const input = (send.mock.calls[0] as unknown as [DeleteRolePolicyCommand])[0].input;
    expect(input.PolicyName).toBe("temp-own-distribution-dice");
  });
});
