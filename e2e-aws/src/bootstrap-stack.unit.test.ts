import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CreateStackCommand,
  DescribeStacksCommand,
  GetTemplateCommand,
  UpdateStackCommand,
  type Parameter,
} from "@aws-sdk/client-cloudformation";

/** The stack the fake account holds, with its parameters resolved as CloudFormation does. */
interface FakeStack {
  template: string;
  parameters: Record<string, string>;
  userPoolId: string;
  /** What Cognito fixed when it created the pool. */
  poolEmailCanChange: string;
}

const account = vi.hoisted(() => ({
  stack: undefined as FakeStack | undefined,
  updates: [] as { Parameters?: Parameter[] }[],
  /** Set to make an update replace the user pool. */
  replacesPool: false,
}));

const OUTPUT_KEYS = [
  "UserPoolClientId",
  "DeviceUserPoolClientId",
  "CognitoDomain",
  "IdentityPoolId",
  "AdminAppRoleArn",
  "ManagerRoleArn",
  "AppPermissionsBoundaryArn",
  "AppFoundationalPermissionsBoundaryArn",
  "UserDataOwnerPermissionsBoundaryArn",
  "InstallDdlRoleArn",
  "InstallInfraRoleArn",
  "PulumiStateBucketName",
  "ArtifactsBucketName",
];

/** The template's default for the setting; undefined for a template from before it. */
function settingDefault(template: string): string | undefined {
  return /EmailCanChange:\n {4}Type: String\n {4}Default: '(yes|no)'/.exec(template)?.[1];
}

/** The setting a create or an update ends up with. A left-out value falls back to the default. */
function resolveSetting(template: string, sent: Parameter[], stored?: string): string | undefined {
  const given = sent.find((p) => p.ParameterKey === "EmailCanChange");
  if (given?.UsePreviousValue) return stored;
  return given?.ParameterValue ?? settingDefault(template);
}

async function answer(command: unknown): Promise<unknown> {
  if (command instanceof DescribeStacksCommand) {
    const { stack } = account;
    if (!stack) throw Object.assign(new Error("does not exist"), { name: "ValidationError" });
    return {
      Stacks: [
        {
          StackName: command.input.StackName,
          StackStatus: account.updates.length > 0 ? "UPDATE_COMPLETE" : "CREATE_COMPLETE",
          Parameters: Object.entries(stack.parameters).map(([ParameterKey, ParameterValue]) => ({
            ParameterKey,
            ParameterValue,
          })),
          Outputs: [
            { OutputKey: "UserPoolId", OutputValue: stack.userPoolId },
            ...OUTPUT_KEYS.map((OutputKey) => ({ OutputKey, OutputValue: `${OutputKey}-value` })),
          ],
        },
      ],
    };
  }
  if (command instanceof GetTemplateCommand) return { TemplateBody: account.stack!.template };
  if (command instanceof CreateStackCommand) {
    const { TemplateBody, Parameters } = command.input;
    const setting = resolveSetting(TemplateBody!, Parameters!)!;
    account.stack = {
      template: TemplateBody!,
      parameters: { StackPrefix: "sktestunit", EmailCanChange: setting },
      userPoolId: "us-west-2_pool",
      poolEmailCanChange: setting,
    };
    return {};
  }
  if (command instanceof UpdateStackCommand) {
    const stack = account.stack!;
    const { TemplateBody, Parameters } = command.input;
    account.updates.push(command.input);
    const setting = resolveSetting(TemplateBody!, Parameters!, stack.parameters.EmailCanChange)!;
    if (setting !== stack.poolEmailCanChange) {
      throw new Error("Existing schema attributes cannot be modified or deleted.");
    }
    stack.template = TemplateBody!;
    stack.parameters.EmailCanChange = setting;
    if (account.replacesPool) stack.userPoolId = "us-west-2_other";
    return {};
  }
  throw new Error("the unit test reached CloudFormation");
}

vi.mock("@aws-sdk/client-cloudformation", async (original) => ({
  ...(await original<typeof import("@aws-sdk/client-cloudformation")>()),
  CloudFormationClient: class {
    send = answer;
  },
}));

const { ensureBootstrapStack } = await import("./bootstrap-stack.js");

const STACK = { stackPrefix: "sktestunit", region: "us-west-2" };

/** A test cloud that a checkout from before the setting created. */
function olderCloud(): FakeStack {
  return {
    template: "Resources: {}\n",
    parameters: { StackPrefix: "sktestunit" },
    userPoolId: "us-west-2_pool",
    poolEmailCanChange: "no",
  };
}

describe("the email address setting of a test cloud (STA-474)", () => {
  beforeEach(() => {
    account.stack = undefined;
    account.updates = [];
    account.replacesPool = false;
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("creates a test cloud as a new cloud, and a later update keeps the setting", async () => {
    expect((await ensureBootstrapStack(STACK)).created).toBe(true);
    expect(account.stack!.poolEmailCanChange).toBe("yes");

    account.stack!.template = "Resources: {}\n";
    expect((await ensureBootstrapStack(STACK)).created).toBe(false);
    expect(account.updates).toHaveLength(1);
    expect(account.updates[0]!.Parameters).toContainEqual({
      ParameterKey: "EmailCanChange",
      UsePreviousValue: true,
    });
    expect(account.stack!.parameters.EmailCanChange).toBe("yes");
  });

  it("updates a test cloud from before the setting without touching its pool's setting", async () => {
    account.stack = olderCloud();
    const { outputs } = await ensureBootstrapStack(STACK);
    expect(outputs.userPoolId).toBe("us-west-2_pool");
    expect(account.updates[0]!.Parameters).toEqual([
      { ParameterKey: "StackPrefix", UsePreviousValue: true },
    ]);
    expect(account.stack.parameters.EmailCanChange).toBe("no");
  });

  it("fails the run when an update replaced the user pool", async () => {
    account.stack = olderCloud();
    account.replacesPool = true;
    await expect(ensureBootstrapStack(STACK)).rejects.toThrow("replaced its user pool");
  });
});
