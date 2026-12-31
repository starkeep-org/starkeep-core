/**
 * A per-app session reaches one user's objects, and only through the tag the
 * broker sets.
 *
 * The broker tags every per-app session with `starkeep:userId`. The per-app and
 * Drive boundaries and runtime policies scope common data and the app's own
 * prefix to that user, so IAM refuses one user's session another user's
 * objects. Manager's install and uninstall sessions name no user: they reach
 * the app's own prefix whole, for the `.keep` marker and the uninstall cleanup,
 * and no common data at all. See
 * `~/projects/starkeep/plan-multi-user-roles-2026-10-16.md`, steps 4.6–4.7.
 */
import { describe, expect, test } from "vitest";
import { buildContext } from "../src/contexts";
import { simulateOne } from "../src/simulate";
import {
  leftoversSessionPolicy,
  setFilesSessionPolicy,
  setSessionPolicy,
  viewSessionPolicy,
} from "../../admin-installer/builtin-apps/cloud-data-server/src/view-session";

const INPUT = {
  stackPrefix: "starkeep",
  accountId: "000000000000",
  region: "us-east-2",
  appId: "photos",
};
// A concrete bucket: a literal `*` in a requested ARN matches any path under
// the policy's own `starkeep-files-*`, which would allow every key.
const BUCKET = "arn:aws:s3:::starkeep-files-000000000000-us-east-2";

function context(name: string, user: string | null, bootstrapVersion?: 1 | 2) {
  const ctx = buildContext(name, { ...INPUT, ...(bootstrapVersion ? { bootstrapVersion } : {}) });
  const vars = { ...ctx.contextVariables };
  delete vars["aws:PrincipalTag/starkeep:userId"];
  return {
    ...ctx,
    contextVariables: user === null ? vars : { ...vars, "aws:PrincipalTag/starkeep:userId": user },
  };
}

async function verdict(name: string, user: string | null, action: string, resource: string) {
  const r = await simulateOne(context(name, user), INPUT.accountId, action, resource);
  return r.verdict;
}

// The bootstrap stack keeps `shared/` allowed until the cleanup (STA-295, R44).
describe.each([
  ["runtime-app", 1],
  ["runtime-app", 2],
  ["runtime-user-data-owner", 1],
  ["runtime-user-data-owner", 2],
] as const)("%s under bootstrap version %i", (name, bootstrapVersion) => {
  const reads = async (resource: string, everything = false) => {
    const ctx = buildContext(name, { ...INPUT, bootstrapVersion });
    const vars = { ...ctx.contextVariables, "aws:PrincipalTag/starkeep:userId": "user-a" };
    const identityPolicies = everything
      ? [
          {
            name: "everything",
            policy: {
              Version: "2012-10-17",
              Statement: [{ Effect: "Allow", Action: "*", Resource: "*" }],
            },
          },
        ]
      : ctx.identityPolicies;
    const r = await simulateOne(
      { ...ctx, contextVariables: vars, identityPolicies },
      INPUT.accountId,
      "s3:GetObject",
      resource,
    );
    return r.verdict === "Allowed";
  };

  test("reaches the session user's files under common-data/", async () => {
    expect(await reads(`${BUCKET}/common-data/user-a/image/ab/abc`)).toBe(true);
  });

  test("caps shared/ at the session's user in version 1, and allows none in version 2", async () => {
    // The role's own policy names common-data/ alone, so the boundary is
    // tested with a policy that allows everything.
    expect(await reads(`${BUCKET}/shared/user-a/image/ab/abc`, true)).toBe(bootstrapVersion === 1);
    expect(await reads(`${BUCKET}/shared/user-b/image/ab/abc`, true)).toBe(false);
    expect(await reads(`${BUCKET}/shared/user-a/image/ab/abc`)).toBe(false);
  });
});

describe.each(["runtime-app", "runtime-user-data-owner"])("%s", (name) => {
  test("reaches the session user's common-data objects", async () => {
    expect(
      await verdict(name, "user-a", "s3:GetObject", `${BUCKET}/common-data/user-a/image/ab/abc`),
    ).toBe("Allowed");
  });

  test("is refused another user's common-data objects", async () => {
    for (const action of ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]) {
      expect(
        await verdict(name, "user-a", action, `${BUCKET}/common-data/user-b/image/ab/abc`),
      ).not.toBe("Allowed");
    }
  });

  test("is refused the old layout, which names no user", async () => {
    expect(
      await verdict(name, "user-a", "s3:GetObject", `${BUCKET}/common-data/image/ab/abc`),
    ).not.toBe("Allowed");
  });

  test("reaches no common-data object without a user", async () => {
    expect(
      await verdict(name, null, "s3:GetObject", `${BUCKET}/common-data/user-a/image/ab/abc`),
    ).not.toBe("Allowed");
  });
});

describe("the app's own prefix", () => {
  test("a user's session reaches its own part, and not another user's", async () => {
    expect(
      await verdict(
        "runtime-app",
        "user-a",
        "s3:PutObject",
        `${BUCKET}/apps/photos/user-a/syncable/cover`,
      ),
    ).toBe("Allowed");
    expect(
      await verdict(
        "runtime-app",
        "user-a",
        "s3:GetObject",
        `${BUCKET}/apps/photos/user-b/syncable/cover`,
      ),
    ).not.toBe("Allowed");
    expect(
      await verdict("runtime-app", "user-a", "s3:PutObject", `${BUCKET}/apps/photos/.keep`),
    ).not.toBe("Allowed");
  });

  test("a session with no user reaches it whole, for install and uninstall", async () => {
    expect(
      await verdict("install-app-role", null, "s3:PutObject", `${BUCKET}/apps/photos/.keep`),
    ).toBe("Allowed");
    expect(
      await verdict(
        "install-app-role",
        null,
        "s3:DeleteObject",
        `${BUCKET}/apps/photos/user-b/syncable/cover`,
      ),
    ).toBe("Allowed");
  });

  test("never reaches another app's prefix", async () => {
    expect(
      await verdict(
        "runtime-app",
        "user-a",
        "s3:GetObject",
        `${BUCKET}/apps/notes/user-a/syncable/x`,
      ),
    ).not.toBe("Allowed");
    expect(
      await verdict("install-app-role", null, "s3:GetObject", `${BUCKET}/apps/notes/.keep`),
    ).not.toBe("Allowed");
  });
});

// The broker opens the session of a view of another person's library with the
// owner's tag and one more policy (STA-461, ACCESS-595).
describe("a view of another person's library", () => {
  const CLUSTER = `arn:aws:dsql:${INPUT.region}:${INPUT.accountId}:cluster/abc123`;
  const OWN = `${BUCKET}/common-data/user-a/image/ab/abc`;
  const session = async (action: string, resource: string, view: boolean) => {
    const policy = JSON.parse(
      viewSessionPolicy({
        region: INPUT.region,
        accountId: INPUT.accountId,
        databaseHost: `abc123.dsql.${INPUT.region}.on.aws`,
        bucket: BUCKET.replace("arn:aws:s3:::", ""),
        owner: "user-a",
      }),
    ) as unknown;
    const ctx = context("runtime-app", "user-a");
    const r = await simulateOne(
      ctx,
      INPUT.accountId,
      action,
      resource,
      undefined,
      view ? policy : undefined,
    );
    expect(r.errorMessage).toBeUndefined();
    return r.verdict === "Allowed";
  };

  test("opens the database and reads the owner's files", async () => {
    for (const [action, resource] of [
      ["dsql:DbConnect", CLUSTER],
      ["s3:GetObject", OWN],
    ] as const) {
      expect(await session(action, resource, false), action).toBe(true);
      expect(await session(action, resource, true), action).toBe(true);
    }
  });

  test("writes nothing that the owner's own session may write", async () => {
    for (const [action, resource] of [
      ["s3:PutObject", OWN],
      ["s3:DeleteObject", OWN],
      ["s3:GetObject", `${BUCKET}/apps/photos/user-a/syncable/cover`],
      ["s3:PutObject", `${BUCKET}/apps/photos/user-a/syncable/cover`],
      ["s3:DeleteObject", `${BUCKET}/apps/photos/user-a/syncable/cover`],
    ] as const) {
      expect(await session(action, resource, false), `${action} ${resource}`).toBe(true);
      expect(await session(action, resource, true), `${action} ${resource}`).toBe(false);
    }
  });

  test("reads no file of a third person", async () => {
    const file = OWN.replace("user-a", "user-b");
    expect(await session("s3:GetObject", file, true)).toBe(false);
  });
});

// The broker opens the bytes of an app's shared files with the ID of the set as
// the tag and one more policy (STA-463).
describe("the files that all users of an app keep together", () => {
  const SET = "set-everyone";
  const ID = "5b7a4d1e-0000-4000-8000-000000000001";
  const FILE = `${BUCKET}/apps/photos/${SET}/syncable/${ID}`;
  const CLUSTER = `arn:aws:dsql:${INPUT.region}:${INPUT.accountId}:cluster/abc123`;
  const ACTIONS = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"] as const;
  const policies = {
    files: setFilesSessionPolicy({
      bucket: BUCKET.replace("arn:aws:s3:::", ""),
      appId: "photos",
      ownerId: SET,
    }),
    entries: setSessionPolicy({
      region: INPUT.region,
      accountId: INPUT.accountId,
      databaseHost: `abc123.dsql.${INPUT.region}.on.aws`,
    }),
  };
  const session = async (
    action: string,
    resource: string,
    policy: keyof typeof policies | null,
    tag = SET,
  ) => {
    const r = await simulateOne(
      context("runtime-app", tag),
      INPUT.accountId,
      action,
      resource,
      undefined,
      policy === null ? undefined : (JSON.parse(policies[policy]) as unknown),
    );
    expect(r.errorMessage).toBeUndefined();
    return r.verdict === "Allowed";
  };

  test("open through the session of the files, by role, boundary and policy", async () => {
    for (const action of ACTIONS) expect(await session(action, FILE, "files"), action).toBe(true);
  });

  test("are all that the session of the files reaches", async () => {
    const others = [
      `${BUCKET}/apps/photos/user-a/syncable/${ID}`,
      `${BUCKET}/apps/notes/${SET}/syncable/${ID}`,
      `${BUCKET}/apps/photos/${SET}/other/${ID}`,
      `${BUCKET}/apps/photos/${SET}-2/syncable/${ID}`,
      `${BUCKET}/common-data/${SET}/image/ab/abc`,
      `${BUCKET}/common-data/user-a/image/ab/abc`,
    ];
    for (const action of ACTIONS) {
      for (const resource of others) {
        const label = `${action} ${resource}`;
        expect(await session(action, resource, "files"), label).toBe(false);
        // The policy holds alone, too: a session with the tag of a person, whose
        // role and boundary allow the person's files, still reaches none.
        expect(await session(action, resource, "files", "user-a"), label).toBe(false);
      }
    }
    expect(await session("s3:PutObject", others[0]!, null, "user-a")).toBe(true);
    expect(await session("dsql:DbConnect", CLUSTER, null)).toBe(true);
    expect(await session("dsql:DbConnect", CLUSTER, "files")).toBe(false);
    expect(await session("s3:ListBucket", BUCKET, "files")).toBe(false);
  });

  test("stay out of reach of a person's session and of the session of the entries", async () => {
    for (const action of ACTIONS) {
      expect(await session(action, FILE, null, "user-a"), action).toBe(false);
      expect(await session(action, FILE, "entries"), action).toBe(false);
    }
    expect(await session("dsql:DbConnect", CLUSTER, "entries")).toBe(true);
  });
});

// The files of a group have a session of their own, with the group's ID as the tag
// and in the policy. The cleanup meets the leftovers of many groups, so its session
// has no tag and a policy that only deletes (STA-625).
describe.each([1, 2] as const)("the files of a group, under bootstrap version %i", (version) => {
  const group = (letter: string) => `set-5b7a4d1e-0000-4000-8000-00000000000${letter}`;
  const [G, OTHER] = [group("a"), group("b")];
  const file = (owner: string, app = "photos") =>
    `${BUCKET}/apps/${app}/${owner}/syncable/5b7a4d1e-0000-4000-8000-000000000001`;
  const place = { bucket: BUCKET.replace("arn:aws:s3:::", ""), appId: "photos" };
  const CLUSTER = `arn:aws:dsql:${INPUT.region}:${INPUT.accountId}:cluster/abc123`;
  const allows = async (
    action: string,
    resource: string,
    { tag, policy }: { tag: string | null; policy?: string },
  ) => {
    const r = await simulateOne(
      context("runtime-app", tag, version),
      INPUT.accountId,
      action,
      resource,
      undefined,
      policy === undefined ? undefined : (JSON.parse(policy) as unknown),
    );
    expect(r.errorMessage).toBeUndefined();
    return r.verdict === "Allowed";
  };
  const ACTIONS = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"] as const;
  const ofGroup = setFilesSessionPolicy({ ...place, ownerId: G });
  const cleanup = { tag: null, policy: leftoversSessionPolicy(place) };

  test("open through the session of the group, which reaches no other file", async () => {
    for (const action of ACTIONS) {
      expect(await allows(action, file(G), { tag: G, policy: ofGroup }), action).toBe(true);
      for (const other of [
        file(OTHER),
        file("set-everyone"),
        file("user-a"),
        file(G, "notes"),
        `${BUCKET}/common-data/${G}/image/ab/abc`,
      ]) {
        const label = `${action} ${other}`;
        expect(await allows(action, other, { tag: G, policy: ofGroup }), label).toBe(false);
        // The tag and the policy each hold without the other.
        expect(await allows(action, other, { tag: G }), label).toBe(
          other.startsWith(`${BUCKET}/common-data/`),
        );
      }
      expect(await allows(action, file(OTHER), { tag: OTHER, policy: ofGroup }), action).toBe(
        false,
      );
    }
    expect(await allows("dsql:DbConnect", CLUSTER, { tag: G, policy: ofGroup })).toBe(false);
  });

  test("are deleted, and never read or stored, by the session of the cleanup", async () => {
    for (const owner of [G, OTHER, "set-everyone"]) {
      expect(await allows("s3:DeleteObject", file(owner), cleanup), owner).toBe(true);
      expect(await allows("s3:GetObject", file(owner), cleanup), owner).toBe(false);
      expect(await allows("s3:PutObject", file(owner), cleanup), owner).toBe(false);
    }
    for (const action of ACTIONS) {
      for (const other of [
        file("user-a"),
        file(G, "notes"),
        `${BUCKET}/apps/photos/.keep`,
        `${BUCKET}/common-data/user-a/image/ab/abc`,
        `${BUCKET}/common-data/${G}/image/ab/abc`,
      ]) {
        expect(await allows(action, other, cleanup), `${action} ${other}`).toBe(false);
      }
    }
    // The policy alone keeps the personal files of the app out of reach.
    expect(await allows("s3:DeleteObject", file("user-a"), { tag: null })).toBe(true);
    expect(await allows("dsql:DbConnect", CLUSTER, cleanup)).toBe(false);
    expect(await allows("s3:ListBucket", BUCKET, cleanup)).toBe(false);
  });
});
