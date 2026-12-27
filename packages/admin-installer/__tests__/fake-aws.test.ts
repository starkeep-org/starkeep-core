/**
 * The fake `aws` CLI's own contract (./helpers/fake-aws.ts): state changes
 * during a run (`Account.changes`), which the teardown tests rely on to model
 * races, and calls that get no answer.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSandbox, emptyAccount, type Account, type Sandbox } from "./helpers/fake-aws";

// Three reads of one bucket, each printing "found" or "missing".
const THREE_READS = `#!/usr/bin/env bash
for i in 1 2 3; do
  if aws s3api head-bucket --bucket b >/dev/null 2>&1; then echo found; else echo missing; fi
done
`;

let sandbox: Sandbox;
beforeEach(() => {
  sandbox = createSandbox({});
  sandbox.stub("three-reads.sh", THREE_READS);
});
afterEach(() => sandbox.cleanup());

function accountWith(after: number): Account {
  const account = emptyAccount();
  account.buckets = ["b"];
  account.changes = [
    {
      match: "head-bucket --bucket b",
      after,
      apply: (a) => {
        a.buckets = [];
      },
    },
  ];
  return account;
}

describe("fake aws state changes", () => {
  it("applies a change after the after-th matching call has finished", () => {
    const { status, output, account } = sandbox.run("three-reads.sh", [], accountWith(2));
    expect(status, output).toBe(0);
    expect(output.trim().split("\n")).toEqual(["found", "found", "missing"]);
    expect(account.buckets).toEqual([]);
  });

  it("passes a change its data, so the change can use values only the test knows", () => {
    const account = accountWith(2);
    account.changes![0].data = { gone: "b", added: ["c", "d"] };
    account.changes![0].apply = (a, d: { gone: string; added: string[] }) => {
      a.buckets = [...a.buckets.filter((b) => b !== d.gone), ...d.added];
    };
    const { status, output, account: after } = sandbox.run("three-reads.sh", [], account);
    expect(status, output).toBe(0);
    expect(output.trim().split("\n")).toEqual(["found", "found", "missing"]);
    expect(after.buckets).toEqual(["c", "d"]);
  });

  it("fails the call that a throwing change follows", () => {
    sandbox.stub(
      "one-read.sh",
      '#!/usr/bin/env bash\naws s3api head-bucket --bucket b\necho "rc=$?"\n',
    );
    const account = accountWith(1);
    account.changes![0].apply = () => {
      throw new Error("broken change");
    };
    const { output } = sandbox.run("one-read.sh", [], account);
    expect(output).toContain("An error occurred (FakeStateChange): broken change");
    expect(output).toContain("rc=254");
  });

  it("fails the run when a change never applied", () => {
    expect(() => sandbox.run("three-reads.sh", [], accountWith(4))).toThrow(
      /never applied: 3 of 4 matching calls/,
    );
  });

  it("refuses a change whose count is not a positive whole number", () => {
    expect(() => sandbox.run("three-reads.sh", [], accountWith(0))).toThrow(/positive whole/);
  });
});

describe("fake aws calls without an answer", () => {
  it("fails the run, even when the script hides the call's error", () => {
    sandbox.stub(
      "unanswered.sh",
      "#!/usr/bin/env bash\nFAKE_AWS_TOKEN=other aws s3api head-bucket --bucket b 2>/dev/null || true\n",
    );
    expect(() => sandbox.run("unanswered.sh", [], emptyAccount())).toThrow(
      /no answer to s3api head-bucket/,
    );
  });
});
