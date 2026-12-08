/**
 * `withOwnAddressStore`: the temp grant on install-infra around a write that
 * deploys nothing (STA-95). AWS is module-mocked. The store answers by
 * session, because a probe on a live stack (2026-12-04) found that a session
 * which met AccessDenied right after the grant went on meeting stale denials,
 * while every session assumed later succeeded.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const aws = vi.hoisted(() => ({
  calls: [] as string[],
  sessions: 0,
  /** Sessions whose every store call meets AccessDenied. */
  denied: new Set<string>(),
  /** How many install-infra role chains still drop their connection. */
  dropped: 0,
  /** How many install-infra role chains STS still denies. */
  assumeDenied: 0,
}));

vi.mock("../src/session", () => ({
  roleChain: vi.fn(async (arns: string[]) => {
    const role = arns.at(-1)!;
    if (!role.endsWith("install-infra-role")) return { accessKeyId: "manager" };
    if (aws.dropped > 0) {
      aws.dropped -= 1;
      aws.calls.push("assume infra dropped");
      throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    }
    if (aws.assumeDenied > 0) {
      aws.assumeDenied -= 1;
      aws.calls.push("assume infra denied");
      throw Object.assign(
        new Error("sk-manager-role is not authorized to perform: sts:AssumeRole"),
        { name: "AccessDenied" },
      );
    }
    aws.sessions += 1;
    aws.calls.push(`assume infra ${aws.sessions}`);
    return { accessKeyId: `infra-${aws.sessions}` };
  }),
}));

vi.mock("@aws-sdk/client-iam", () => ({
  IAMClient: class {
    async send(command: { kind: string; input: { PolicyName: string } }) {
      aws.calls.push(`${command.kind} ${command.input.PolicyName}`);
    }
  },
  PutRolePolicyCommand: class {
    kind = "put";
    constructor(public input: unknown) {}
  },
  DeleteRolePolicyCommand: class {
    kind = "delete";
    constructor(public input: unknown) {}
  },
}));

vi.mock("../src/own-address-sync", () => ({
  keyValueStore: (_arn: string, credentials: { accessKeyId: string }) => {
    const call = async (what: string) => {
      aws.calls.push(`${what} as ${credentials.accessKeyId}`);
      if (aws.denied.has(credentials.accessKeyId)) {
        throw Object.assign(new Error("not authorized to perform: GetKey"), {
          name: "AccessDeniedException",
        });
      }
      return "shared";
    };
    return {
      get: (key: string) => call(`get ${key}`),
      put: async (key: string) => void (await call(`put ${key}`)),
      delete: async (key: string) => void (await call(`delete ${key}`)),
      update: async (key: string) => void (await call(`update ${key}`)),
    };
  },
}));

import { withOwnAddressStore } from "../src/own-address-access";
import { roleChain } from "../src/session";

const access = {
  stackPrefix: "sk",
  managerRoleArn: "arn:aws:iam::111122223333:role/sk-manager-role",
  installInfraRoleArn: "arn:aws:iam::111122223333:role/sk-install-infra-role",
  storeArn: "arn:aws:cloudfront::111122223333:key-value-store/s",
  holder: "platform",
};

beforeEach(() => {
  aws.calls.length = 0;
  aws.sessions = 0;
  aws.denied.clear();
  aws.dropped = 0;
  aws.assumeDenied = 0;
  vi.mocked(roleChain).mockClear();
  vi.useFakeTimers();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("withOwnAddressStore", () => {
  it("assumes a new install-infra session after AccessDenied, instead of retrying a session that met the denial", async () => {
    aws.denied.add("infra-1");
    const done = withOwnAddressStore(access, (store) => store.update("app:probe", async () => "x"));
    const outcome = expect(done).resolves.toBeUndefined();
    await vi.runAllTimersAsync();
    await outcome;
    expect(aws.calls).toEqual([
      "put temp-own-address-platform",
      "assume infra 1",
      "update app:probe as infra-1",
      "assume infra 2",
      "update app:probe as infra-2",
      "delete temp-own-address-platform",
    ]);
  });

  it("assumes a new install-infra session after the assume itself dropped its connection", async () => {
    aws.dropped = 1;
    const done = withOwnAddressStore(access, (store) => store.get("app:a"));
    const outcome = expect(done).resolves.toBe("shared");
    await vi.runAllTimersAsync();
    await outcome;
    expect(aws.calls).toEqual([
      "put temp-own-address-platform",
      "assume infra dropped",
      "assume infra 1",
      "get app:a as infra-1",
      "delete temp-own-address-platform",
    ]);
  });

  // Both roles exist since bootstrap, so a denied assume is a real defect. The
  // store's own retry already waits out propagation; a second retry inside the
  // role chain would multiply the wait before the defect shows.
  it("assumes install-infra with one attempt per hop, inside the store's retry", async () => {
    const done = withOwnAddressStore(access, (store) => store.get("app:a"));
    await vi.runAllTimersAsync();
    await done;
    expect(roleChain).toHaveBeenCalledWith([access.managerRoleArn, access.installInfraRoleArn], {
      assumeAttempts: 1,
    });
  });

  // The role chain makes one attempt per hop, so the store's retry alone waits
  // out a trust policy that has not propagated.
  it("assumes install-infra again after STS denies the assume", async () => {
    aws.assumeDenied = 2;
    const done = withOwnAddressStore(access, (store) => store.get("app:a"));
    const outcome = expect(done).resolves.toBe("shared");
    await vi.runAllTimersAsync();
    await outcome;
    expect(aws.calls).toEqual([
      "put temp-own-address-platform",
      "assume infra denied",
      "assume infra denied",
      "assume infra 1",
      "get app:a as infra-1",
      "delete temp-own-address-platform",
    ]);
  });

  it("fails within the store's budget when STS keeps denying the assume", async () => {
    aws.assumeDenied = Number.POSITIVE_INFINITY;
    const start = Date.now();
    const done = withOwnAddressStore(access, (store) => store.get("app:a"));
    const outcome = expect(done).rejects.toThrow("sts:AssumeRole");
    await vi.runAllTimersAsync();
    await outcome;
    expect(aws.calls.filter((c) => c === "assume infra denied")).toHaveLength(24);
    expect(Date.now() - start).toBeLessThan(4 * 60_000);
    expect(aws.calls.at(-1)).toBe("delete temp-own-address-platform");
  });

  it("keeps one session while the store answers", async () => {
    const done = withOwnAddressStore(access, async (store) => {
      await store.get("app:a");
      await store.put("app:b", "shared");
    });
    const outcome = expect(done).resolves.toBeUndefined();
    await vi.runAllTimersAsync();
    await outcome;
    expect(aws.calls).toEqual([
      "put temp-own-address-platform",
      "assume infra 1",
      "get app:a as infra-1",
      "put app:b as infra-1",
      "delete temp-own-address-platform",
    ]);
  });

  it("detaches the grant when the store never answers", async () => {
    for (let i = 1; i <= 30; i++) aws.denied.add(`infra-${i}`);
    const done = withOwnAddressStore(access, (store) => store.get("app:a"));
    const outcome = expect(done).rejects.toThrow("not authorized");
    await vi.runAllTimersAsync();
    await outcome;
    expect(aws.calls.at(-1)).toBe("delete temp-own-address-platform");
  });
});
