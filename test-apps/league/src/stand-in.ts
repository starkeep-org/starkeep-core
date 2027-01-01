/** League on testkit's stand-in for the cloud, for `pnpm dev` and the tests. */
import { appManifestSchema } from "@starkeep/admin-manifest";
import { createFakeSharedData, type FakePerson, type FakeSharedData } from "@starkeep/testkit";
import type { FakeSharedEntries } from "@starkeep/testkit/shared-entries";
import type { Hono } from "hono";
import rawManifest from "../starkeep.manifest.json" with { type: "json" };
import { APP_ID, createApp } from "./app.js";

export const SAM = "11111111-1111-4111-8111-111111111111";
export const KIM = "22222222-2222-4222-8222-222222222222";
export const ALEX = "33333333-3333-4333-8333-333333333333";

export const { tables } = appManifestSchema.parse(rawManifest).infraRequirements.appSharedData!;

/** League's server for each person. `entries` names the entries of a fake cloud, if one runs. */
export function startStandIn(entries?: FakeSharedEntries): {
  cloud: FakeSharedData;
  leagueOf: (person: string) => Hono;
} {
  const people: FakePerson[] = [
    { id: SAM, name: "Sam", mayUseApp: true, admin: false },
    { id: KIM, name: "Kim", mayUseApp: true, admin: false },
    { id: ALEX, name: "Alex", mayUseApp: true, admin: true },
  ];
  const cloud = createFakeSharedData({ appId: APP_ID, tables, people, files: true, entries });
  return {
    cloud,
    leagueOf: (id) =>
      createApp(async () => ({ id, caller: { userToken: cloud.tokenOf(id), creds: cloud.creds } })),
  };
}
