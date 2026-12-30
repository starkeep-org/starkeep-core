/**
 * `starkeep cloud bootstrap-update`: what it says for each outcome, word for
 * word as `scripts/update-bootstrap.sh` said it, with CloudFormation and STS
 * stood in for.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CreateChangeSetCommand,
  DeleteChangeSetCommand,
  DescribeChangeSetCommand,
  DescribeStacksCommand,
  ExecuteChangeSetCommand,
  type Change,
} from "@aws-sdk/client-cloudformation";
import type { UpdateClients } from "@starkeep/operator/bootstrap";

const dir = mkdtempSync(join(tmpdir(), "cli-bootstrap-update-"));
process.env.STARKEEP_DIR = dir;
const { checkBootstrapAccount, runBootstrapUpdate, updateTarget } =
  await import("../src/commands/cloud");
const { createIo } = await import("../src/io");
const { CliError } = await import("../src/errors");
const { currentLedger, fakeCloudDatabase, fakeCloudDatabaseAccess } =
  await import("./fake-cloud-database");
const { CLOUD_MIGRATION_CATALOG } =
  await import("@starkeep/admin-installer/dsql-migrations/catalog");

function writeConfig(config: Record<string, unknown>): void {
  writeFileSync(join(dir, "config.json"), JSON.stringify(config));
}

const CONFIG = {
  stackPrefix: "sk",
  accountId: "111111111111",
  userPoolId: "us-east-2_abc",
  deploymentName: "Home",
};

const modify = (id: string, replacement = "False"): Change => ({
  Type: "Resource",
  ResourceChange: {
    Action: "Modify",
    LogicalResourceId: id,
    ResourceType: "AWS::Cognito::UserPool",
    Replacement: replacement as never,
    Scope: ["Properties"],
  },
});

function aws(options: {
  account?: string;
  changes?: Change[];
  noChanges?: boolean;
  /** The stack's outputs, by output key. */
  outputs?: Record<string, string>;
}) {
  const sent: string[] = [];
  let template = "";
  const clients: UpdateClients = {
    sts: {
      send: async () => ({
        Account: options.account ?? "111111111111",
        Arn: "arn:aws:iam::111111111111:user/me",
      }),
    } as never,
    cloudFormation: {
      send: async (command: { constructor: { name: string } }) => {
        sent.push(command.constructor.name);
        if (command instanceof CreateChangeSetCommand) template = command.input.TemplateBody ?? "";
        if (command instanceof DescribeStacksCommand)
          return {
            Stacks: [
              {
                StackName: "sk-bootstrap",
                StackStatus: "UPDATE_COMPLETE",
                Parameters: [],
                Outputs: Object.entries(options.outputs ?? {}).map(([OutputKey, OutputValue]) => ({
                  OutputKey,
                  OutputValue,
                })),
              },
            ],
          };
        if (command instanceof DescribeChangeSetCommand)
          return options.noChanges
            ? { StatusReason: "No updates are to be performed." }
            : { Changes: options.changes ?? [modify("UserPool")] };
        return {};
      },
    } as never,
    changeSetName: "update-bootstrap-test",
    waitForChangeSet: async () => {
      if (options.noChanges) throw new Error("FAILED");
    },
    waitForUpdate: async () => {},
  };
  return { sent, clients, template: () => template };
}

function io(answers?: string[]) {
  let out = "";
  let err = "";
  const handle = createIo({
    json: false,
    cwd: dir,
    interactive: answers !== undefined,
    ...(answers ? { answers } : {}),
    stdout: (t) => void (out += t),
    stderr: (t) => void (err += t),
  });
  return { handle, out: () => out, err: () => err };
}

const options = (over: Partial<Parameters<typeof runBootstrapUpdate>[1]> = {}) => ({
  target: updateTarget({}),
  apply: false,
  yes: false,
  allowReplacement: false,
  verbose: false,
  ...over,
});

beforeEach(() => writeConfig(CONFIG));

describe("the old prefix in the permission boundaries (STA-295)", () => {
  const KEEPS = "The permission boundaries keep shared/ until `starkeep update --cleanup` runs.";
  const UNREAD =
    "Could not read the cloud's state, so the permission boundaries keep shared/. " +
    "Run `starkeep login --admin`, then run this update again.";
  const CLOUD = { ...CONFIG, auroraEndpoint: "abc.dsql.us-east-2.on.aws" };
  const apply = () => options({ apply: true, yes: true });
  const cleanedUp = () =>
    currentLedger([
      ...CLOUD_MIGRATION_CATALOG,
      { id: "cleanup/0002_common_data", kind: "additive" },
    ]);
  beforeEach(() => writeConfig(CLOUD));

  it("stays until the cleanup ran, and the update says so (CLOUD-SETUP-226)", async () => {
    const { clients, template } = aws({ outputs: { BootstrapVersion: "1" } });
    const t = io();
    await runBootstrapUpdate(t.handle, apply(), clients);
    expect(t.out()).toContain(KEEPS);
    expect(template()).toContain("/shared/");
  });

  it("goes once the cleanup ran (CLOUD-SETUP-227)", async () => {
    fakeCloudDatabase.ledger = cleanedUp();
    const { clients, template } = aws({ outputs: { BootstrapVersion: "1" } });
    const t = io();
    await runBootstrapUpdate(t.handle, apply(), clients);
    expect(t.out()).not.toContain(KEEPS);
    expect(template()).not.toContain("/shared/");
    expect(template()).toContain("/common-data/");
  });

  it("stays, without the line, while the cloud has not moved yet", async () => {
    fakeCloudDatabase.ledger = currentLedger(CLOUD_MIGRATION_CATALOG.slice(0, 1));
    const { clients, template } = aws({});
    const t = io();
    await runBootstrapUpdate(t.handle, apply(), clients);
    expect(t.out()).not.toContain(KEEPS);
    expect(template()).toContain("/shared/");
  });

  it("stays when the cloud's state cannot be read, and the update says so", async () => {
    fakeCloudDatabase.ledger = cleanedUp();
    const read = vi.spyOn(fakeCloudDatabaseAccess, "read").mockRejectedValue(new Error("expired"));
    try {
      const { clients, template } = aws({ outputs: { BootstrapVersion: "1" } });
      const t = io();
      await runBootstrapUpdate(t.handle, apply(), clients);
      expect(t.out()).toContain(UNREAD);
      expect(template()).toContain("/shared/");
    } finally {
      read.mockRestore();
    }
  });

  it("says nothing of an unread state once the stack dropped shared/", async () => {
    const read = vi.spyOn(fakeCloudDatabaseAccess, "read").mockRejectedValue(new Error("expired"));
    try {
      const { clients, template } = aws({ outputs: { BootstrapVersion: "2" } });
      const t = io();
      await runBootstrapUpdate(t.handle, apply(), clients);
      expect(t.out()).not.toContain(UNREAD);
      expect(template()).not.toContain("/shared/");
    } finally {
      read.mockRestore();
    }
  });

  it("stays in the stack of a deployment other than this computer's, whose database nobody read", async () => {
    fakeCloudDatabase.ledger = cleanedUp();
    const { clients, template } = aws({ outputs: { BootstrapVersion: "1" } });
    const target = { ...updateTarget({}), stackPrefix: "other" };
    await runBootstrapUpdate(io().handle, { ...apply(), target }, clients);
    expect(template()).toContain("/shared/");
  });
});

describe("the check of the AWS credentials before an update (STA-629)", () => {
  const failing = (error: object) =>
    checkBootstrapAccount({
      sts: { send: async () => Promise.reject(Object.assign(new Error("no"), error)) } as never,
    });

  beforeEach(() => writeConfig(CONFIG));

  it("passes with the deployment's account, and refuses another one", async () => {
    await checkBootstrapAccount(aws({}).clients);
    await expect(checkBootstrapAccount(aws({ account: "222222222222" }).clients)).rejects.toThrow(
      "these credentials belong to account 222222222222",
    );
  });

  it("refuses missing and expired credentials", async () => {
    const refusal = "This terminal has no working AWS credentials (no).";
    await expect(failing({ name: "CredentialsProviderError" })).rejects.toThrow(refusal);
    await expect(
      failing({ name: "ExpiredToken", $metadata: { httpStatusCode: 403 } }),
    ).rejects.toThrow(refusal);
  });

  it("passes when AWS gives no answer about them", async () => {
    await failing({ code: "ENOTFOUND", $metadata: { attempts: 3 } });
    await failing({ name: "Throttling", $metadata: { httpStatusCode: 429 } });
    await failing({ name: "InternalFailure", $metadata: { httpStatusCode: 500 } });
  });
});

describe("cloud bootstrap-update", () => {
  it("takes the stack prefix, the deployment name and the user pool's region from config.json", () => {
    expect(updateTarget({})).toEqual({
      stackPrefix: "sk",
      region: "us-east-2",
      deploymentName: "Home",
    });
    expect(updateTarget({ region: "eu-west-1", deploymentName: "Family" })).toMatchObject({
      region: "eu-west-1",
      deploymentName: "Family",
    });
  });

  it("names the flags to pass when config.json lacks a value", () => {
    writeConfig({ stackPrefix: "sk" });
    expect(() => updateTarget({})).toThrow(
      /Error: need a stack prefix, a region and a deployment name\.\n.*pass --prefix, --region and --deployment-name\./,
    );
  });

  it("previews the stack, the account, the region and the change table, and applies nothing without --apply", async () => {
    const { sent, clients } = aws({});
    const t = io();
    expect(await runBootstrapUpdate(t.handle, options(), clients)).toBe("previewed");
    expect(t.out()).toContain("Stack:           sk-bootstrap");
    expect(t.out()).toContain("Account:         111111111111");
    expect(t.out()).toContain("Region:          us-east-2");
    expect(t.out()).toContain("Deployment name: Home");
    expect(t.out()).toMatch(/Action\s+Resource\s+Type\s+Replacement\s+Scope/);
    expect(t.out()).toMatch(/Modify\s+UserPool\s+AWS::Cognito::UserPool\s+False\s+Properties/);
    expect(t.out()).toContain("Preview only: deleted the change set. Nothing was applied.");
    expect(t.out()).toContain("Rerun with --apply to apply this update.");
    expect(sent).toContain(DeleteChangeSetCommand.name);
    expect(sent).not.toContain(ExecuteChangeSetCommand.name);
  });

  it("leaves out the --apply hint for a caller that names its own command", async () => {
    const { clients } = aws({});
    const t = io();
    expect(await runBootstrapUpdate(t.handle, { ...options(), rerunHint: false }, clients)).toBe(
      "previewed",
    );
    expect(t.out()).toContain("Preview only: deleted the change set. Nothing was applied.");
    expect(t.out()).not.toContain("Rerun with --apply");
  });

  it("says there is nothing to do when the stack matches", async () => {
    const { clients } = aws({ noChanges: true });
    const t = io();
    expect(await runBootstrapUpdate(t.handle, options({ apply: true }), clients)).toBe(
      "no-changes",
    );
    expect(t.out()).toContain("The stack already matches this template. Nothing to do.");
  });

  describe("for a caller that records the stack's outputs", () => {
    const OUTPUTS = {
      UserPoolId: "us-east-2_abc",
      UserPoolClientId: "client-1",
      DeviceUserPoolClientId: "device-1",
      CognitoDomain: "sk-home.auth.us-east-2.amazoncognito.com",
      IdentityPoolId: "us-east-2:pool",
    };
    const readBack = () =>
      JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as Record<string, unknown>;

    it("saves an output that config.json lacks after applying, such as CognitoDomain", async () => {
      const { clients } = aws({ outputs: OUTPUTS });
      const t = io();
      expect(
        await runBootstrapUpdate(
          t.handle,
          options({ apply: true, yes: true, recordOutputs: true }),
          clients,
        ),
      ).toBe("applied");
      expect(readBack()).toMatchObject({
        ...CONFIG,
        cognitoDomain: "sk-home.auth.us-east-2.amazoncognito.com",
        userPoolClientId: "client-1",
      });
      expect(t.out()).toContain("Recorded the bootstrap stack's new outputs in config.json.");
    });

    it("saves them when the stack already matches, as after an update by another command", async () => {
      const { clients } = aws({ noChanges: true, outputs: OUTPUTS });
      expect(
        await runBootstrapUpdate(
          io().handle,
          options({ apply: true, recordOutputs: true }),
          clients,
        ),
      ).toBe("no-changes");
      expect(readBack().cognitoDomain).toBe("sk-home.auth.us-east-2.amazoncognito.com");
    });

    it("says nothing and keeps config.json when it already holds the outputs", async () => {
      writeConfig({
        ...CONFIG,
        userPoolClientId: "client-1",
        deviceUserPoolClientId: "device-1",
        cognitoDomain: OUTPUTS.CognitoDomain,
        identityPoolId: "us-east-2:pool",
      });
      const { clients } = aws({ noChanges: true, outputs: OUTPUTS });
      const t = io();
      await runBootstrapUpdate(t.handle, options({ apply: true, recordOutputs: true }), clients);
      expect(t.out()).not.toContain("Recorded");
    });

    it("leaves config.json alone after a preview", async () => {
      const { clients } = aws({ outputs: OUTPUTS });
      await runBootstrapUpdate(io().handle, options({ recordOutputs: true }), clients);
      expect(readBack().cognitoDomain).toBeUndefined();
    });
  });

  it("leaves config.json alone for a caller that does not ask, such as cloud bootstrap-update", async () => {
    const { clients } = aws({ outputs: { CognitoDomain: "d" } });
    await runBootstrapUpdate(io().handle, options({ apply: true, yes: true }), clients);
    expect(
      (JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as Record<string, unknown>)
        .cognitoDomain,
    ).toBeUndefined();
  });

  it("refuses credentials for another account than config.json names, before any change set", async () => {
    const { sent, clients } = aws({ account: "222222222222" });
    const failure = runBootstrapUpdate(io().handle, options(), clients);
    await expect(failure).rejects.toBeInstanceOf(CliError);
    await expect(failure).rejects.toThrow(
      /these credentials belong to account 222222222222, but .*config\.json names 111111111111\.\nSet AWS_PROFILE to a profile for 111111111111\./,
    );
    expect(sent).toEqual([]);
  });

  it("refuses a change set that replaces a resource, even with --apply, unless --allow-replacement", async () => {
    const { sent, clients } = aws({ changes: [modify("UserPool", "True"), modify("Client")] });
    await expect(
      runBootstrapUpdate(io().handle, options({ apply: true, yes: true }), clients),
    ).rejects.toThrow(
      "Error: the change set removes or replaces 1 resource(s). Nothing was applied.\n" +
        "Review the table above, then rerun with --allow-replacement if the change is intended.",
    );
    expect(sent).not.toContain(ExecuteChangeSetCommand.name);
    const allowed = aws({ changes: [modify("UserPool", "True")] });
    expect(
      await runBootstrapUpdate(
        io().handle,
        options({ apply: true, yes: true, allowReplacement: true }),
        allowed.clients,
      ),
    ).toBe("applied");
  });

  it("asks before it applies, and any answer but y deletes the change set", async () => {
    const { sent, clients } = aws({});
    const t = io(["n"]);
    expect(await runBootstrapUpdate(t.handle, options({ apply: true }), clients)).toBe("declined");
    expect(t.err()).toContain("Apply this change set to sk-bootstrap? [y/N]");
    expect(t.out()).toContain("Deleted the change set. Nothing was applied.");
    expect(sent).not.toContain(ExecuteChangeSetCommand.name);
  });

  it("applies after y, or with --yes, and says the stack reached UPDATE_COMPLETE", async () => {
    for (const run of [
      { t: io(["y"]), yes: false },
      { t: io(), yes: true },
    ]) {
      const { sent, clients } = aws({});
      expect(
        await runBootstrapUpdate(run.t.handle, options({ apply: true, yes: run.yes }), clients),
      ).toBe("applied");
      expect(sent).toContain(ExecuteChangeSetCommand.name);
      expect(run.t.out()).toContain("The stack reached UPDATE_COMPLETE.");
    }
  });
});
