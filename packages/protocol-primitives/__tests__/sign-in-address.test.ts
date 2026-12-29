import { describe, expect, it } from "vitest";
import {
  formatSignInAddress,
  parseSignInAddress,
  signInAddressParameterName,
  signInAddressProblem,
  signInCookieDeletions,
  signInHostOf,
} from "../src/index";

describe("the sign-in page's address on a domain (STA-300)", () => {
  it("is auth.<domain>, and has a parameter of its own", () => {
    expect(signInHostOf("photos.example.com")).toBe("auth.photos.example.com");
    expect(signInAddressParameterName("starkeep")).toBe("/starkeep/app-creds/_sign-in-address");
  });

  it("reads back what the installer writes", () => {
    const host = "auth.photos.example.com";
    expect(parseSignInAddress(formatSignInAddress(host))).toBe(host);
  });

  it.each([
    ["no JSON", "auth.photos.example.com"],
    ["null", "null"],
    ["no host", "{}"],
    ["another label", JSON.stringify({ signInHost: "photos.example.com" })],
    ["an address with a path", JSON.stringify({ signInHost: "auth.example.com/login" })],
    ["a port", JSON.stringify({ signInHost: "auth.example.com:8443" })],
    ["an ending that older phone apps refuse", JSON.stringify({ signInHost: "auth.x.xn--p1ai" })],
  ])("names no address for %s", (_label, raw) => {
    expect(parseSignInAddress(raw)).toBeNull();
  });

  // AWS takes 63 characters for the whole name (CLOUD-SETUP-848).
  it("fits a domain of 58 characters and no longer one", () => {
    const domain = (length: number) => `${"a".repeat(length - 4)}.com`;
    expect(signInAddressProblem(domain(58))).toBeNull();
    expect(signInAddressProblem(domain(59))).toBe("too-long");
  });

  it.each(["example.xn--p1ai", "example.a1"])(
    "fits no domain whose ending older phone apps refuse: %s",
    (domain) => expect(signInAddressProblem(domain)).toBe("ending"),
  );

  it("fits a domain of many parts only while a sign-in needs at most four redirects", () => {
    for (const domain of ["example.com", "cloud.home.example.com", "a.b.c.example-name.com"]) {
      expect(signInAddressProblem(domain), domain).toBeNull();
    }
    const many = "family.photos.cloud.home.example-name.com";
    expect(many.length).toBeLessThan(58);
    expect(signInCookieDeletions(many).length).toBeGreaterThan(5);
    expect(signInAddressProblem(many)).toBe("too-many-parts");
  });
});

describe("the deletions of planted cookies (ACCESS-860)", () => {
  const PATHS = ["/", "/oauth2", "/oauth2/", "/oauth2/authorize", "/login"];
  const NAMES = ["cognito", "csrf-state", "csrf-state-legacy", "XSRF-TOKEN", "lang", "page-data"];

  /** Domains of every number of parts, with parts of every length that fits. */
  const domains = Array.from({ length: 28 }, (_, extra) => extra + 2).flatMap((parts) =>
    [1, 2, 5, 12, 50].flatMap((length) => {
      const domain = [...Array(parts - 1).fill("a".repeat(length)), "com"].join(".");
      return domain.length <= 58 ? [domain] : [];
    }),
  );

  it("reach every name, path, scope and kind, in at most five answers, for each domain with an address", () => {
    const fits = domains.filter((domain) => signInAddressProblem(domain) === null);
    expect(fits.length).toBeGreaterThan(5);
    for (const domain of fits) {
      const labels = domain.split(".");
      const scopes = labels.slice(0, -1).map((_, i) => labels.slice(i).join("."));
      const wanted = ["", "; Secure; Partitioned"].flatMap((kind) =>
        scopes.flatMap((scope) =>
          PATHS.flatMap((path) =>
            NAMES.map((name) => `${name}=; Domain=${scope}; Path=${path}; Max-Age=0${kind}`),
          ),
        ),
      );
      const answers = signInCookieDeletions(domain);
      expect(answers.flat(), domain).toEqual(wanted);
      expect(answers.length, domain).toBeLessThanOrEqual(5);
      for (const answer of answers) {
        expect(answer.length, domain).toBeLessThanOrEqual(60);
        const bytes = answer.map((c) => `set-cookie: ${c}\r\n`).join("").length;
        expect(bytes, domain).toBeLessThanOrEqual(4_800);
      }
    }
  });
});
