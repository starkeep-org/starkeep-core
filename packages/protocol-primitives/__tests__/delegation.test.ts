/**
 * The table of the consent and connections routes.
 */
import { describe, expect, it } from "vitest";
import {
  CONSENT_ROUTES,
  connectionRevokePath,
  findConsentRoute,
  jobRevokePath,
  jobSchedulePath,
} from "../src/index.js";

const find = (method: string, path: string) => {
  const found = findConsentRoute(method, path);
  return found && [found.route.name, found.id];
};

describe("findConsentRoute", () => {
  it("finds each route of the table by its method and path", () => {
    for (const route of CONSENT_ROUTES) {
      const named = route.path.includes("{id}");
      expect(find(route.method, route.path.replace("{id}", "abc_DEF-1")), route.name).toEqual([
        route.name,
        named ? "abc_DEF-1" : undefined,
      ]);
    }
  });

  it("tells a job's paths from a delegation's", () => {
    expect(find("POST", connectionRevokePath("abc"))).toEqual(["connections-revoke", "abc"]);
    expect(find("POST", jobRevokePath("abc"))).toEqual(["connections-job-revoke", "abc"]);
    expect(find("POST", jobSchedulePath("abc"))).toEqual(["connections-job-schedule", "abc"]);
  });

  it("finds nothing for another method or path", () => {
    for (const [method, path] of [
      ["DELETE", "/connect"],
      ["GET", "/connect/token"],
      ["GET", "/connections/abc/revoke"],
      ["GET", "/connect/"],
      ["GET", "/connect/jwksXjson"],
      ["POST", "/connections/{id}/revoke"],
      ["POST", `/connections/${"a".repeat(65)}/revoke`],
      ["POST", "/connections/jobs/a.b/revoke"],
      ["POST", "/connections/jobs/abc/delete"],
      ["POST", "/connections/jobs//revoke"],
    ] as const) {
      expect(find(method, path), `${method} ${path}`).toBeNull();
    }
  });

  it("names the two routes that a program reads", () => {
    expect(CONSENT_ROUTES.filter((r) => !r.browserPage).map((r) => r.path)).toEqual([
      "/connect/jwks.json",
      "/connect/token",
    ]);
  });

  it("names the four pages whose links forward, none of them a form", () => {
    const forwarded = CONSENT_ROUTES.filter((r) => r.forwards);
    expect(forwarded.map((r) => `${r.method} ${r.path}`)).toEqual([
      "GET /connect",
      "GET /connect/job",
      "GET /connect/authorize",
      "GET /connections",
    ]);
  });
});
