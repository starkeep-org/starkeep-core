/**
 * The words Admin's Custom Domain section and `starkeep cloud domain` show
 * alike, and the step the domain awaits (STA-141).
 */
import { describe, expect, it } from "vitest";
import {
  customDomainNext,
  domainTextLines,
  recordsToAdd,
  removeWords,
  setUpWords,
} from "../src/custom-domain-text";
import type { CustomDomainStatus } from "../src/custom-domain";

const D = "photos.example.com";
const ALIAS = "d1.cloudfront.net";
const VALIDATION = { name: `_a.${D}`, type: "CNAME", value: "_b.acm-validations.aws." };
const status = (s: Partial<CustomDomainStatus>): CustomDomainStatus => ({
  name: D,
  mode: "external",
  status: "active",
  aliasTarget: ALIAS,
  wildcard: true,
  ...s,
});
const text = (blocks: ReturnType<typeof setUpWords>) => domainTextLines(blocks).join("\n");

describe("setUpWords", () => {
  it("names the three records a Route53 setup adds, and what stops it (CLOUD-SETUP-090)", () => {
    const words = text(setUpWords(D, "example.com", "cli"));
    expect(words).toContain("lives in the Route53 zone example.com in this AWS account");
    expect(words).toContain(`- \`A ${D}\` points the domain at the cloud.`);
    expect(words).toContain(`- \`A *.${D}\` points every name under the domain at the cloud`);
    expect(words).toContain(`- \`CNAME _<code>.${D}\` proves ownership`);
    expect(words).toContain("The update changes no other record, and stops if");
    // Both surfaces show the same words for a Route53 domain.
    expect(setUpWords(D, "example.com", "admin")).toEqual(setUpWords(D, "example.com", "cli"));
  });

  it("lists the steps at the DNS provider, naming each surface's own controls (CLOUD-SETUP-091, CLOUD-SETUP-180)", () => {
    const admin = text(setUpWords(D, null, "admin"));
    expect(admin).toContain(
      `1. "Set up" runs a cloud update that requests a certificate for ${D}.`,
    );
    expect(admin).toContain('3. "Check now" confirms');
    expect(admin).toContain('4. "Finish" runs a second cloud update');
    const cli = text(setUpWords(D, null, "cli"));
    expect(cli).toContain(
      `1. This command runs a cloud update that requests a certificate for ${D}.`,
    );
    expect(cli).toContain("3. `starkeep cloud domain` confirms");
    expect(cli).toContain("4. `starkeep cloud domain apply` runs a second cloud update");
    for (const words of [admin, cli]) {
      expect(words).toContain("The cloud's cloudfront.net address keeps working throughout.");
    }
  });
});

describe("removeWords", () => {
  it("warns that links on an active domain stop working (CLOUD-SETUP-109)", () => {
    expect(text(removeWords(D, status({ mode: "route53" })))).toContain(
      `every link sent with ${D} stops working. Links on the cloud's cloudfront.net address keep working.`,
    );
  });

  it("names the A records a Route53 removal deletes, and the validation record it keeps (CLOUD-SETUP-110)", () => {
    const words = text(removeWords(D, status({ mode: "route53" })));
    expect(words).toContain(`deletes the A records at ${D} and *.${D}`);
    expect(words).toContain(`The CNAME record at _<code>.${D} stays`);
    expect(words).toContain("The domain's certificate stays on the cloud");
  });

  it("names one A record while someone else's record holds the wildcard name (CLOUD-SETUP-177)", () => {
    const words = text(removeWords(D, status({ mode: "route53", wildcardRecord: "CNAME x" })));
    expect(words).toContain(`deletes the A record at ${D} from`);
  });

  it("lists the provider records to delete and the validation record to keep for an external domain (CLOUD-SETUP-111)", () => {
    const words = text(removeWords(D, status({ validationRecord: VALIDATION })));
    expect(words).toContain("The cloud update changes no DNS records.");
    expect(words).toContain(`- CNAME ${D}\n  - CNAME *.${D}`);
    expect(words).toContain(`Keep the record \`CNAME _a.${D}\``);
  });

  it("breaks no link and deletes the certificate for a domain that never went live (CLOUD-SETUP-112)", () => {
    const words = text(
      removeWords(D, status({ status: "pending-validation", validationRecord: VALIDATION })),
    );
    expect(words).toContain(`Links never used ${D}, so no link stops working.`);
    expect(words).toContain(`- CNAME _a.${D}\n  - CNAME ${D}\n  - CNAME *.${D}`);
    expect(words).not.toContain("certificate stays on the cloud");
  });
});

describe("recordsToAdd", () => {
  it("lists the validation record only while the certificate is pending", () => {
    expect(
      recordsToAdd(status({ status: "pending-validation", validationRecord: VALIDATION })),
    ).toEqual([
      VALIDATION,
      { name: D, type: "CNAME", value: ALIAS },
      { name: `*.${D}`, type: "CNAME", value: ALIAS },
    ]);
    expect(recordsToAdd(status({ validationRecord: VALIDATION }))).toHaveLength(2);
  });

  it("lists nothing for a Route53 domain, whose update writes its records", () => {
    expect(recordsToAdd(status({ mode: "route53" }))).toEqual([]);
  });
});

describe("customDomainNext", () => {
  const checked = { pointsAtDistribution: true, wildcardPointsAtDistribution: true };

  it("names the setup with no domain, and finishing a removal that did not run", () => {
    expect(customDomainNext({})).toEqual({ kind: "set-up" });
    expect(customDomainNext({ status: status({}) })).toEqual({
      kind: "apply",
      why: `finish removing ${D}`,
    });
  });

  it("applies a saved domain no update has acted on", () => {
    expect(customDomainNext({ domain: D })).toEqual({ kind: "apply", why: `set up ${D}` });
    expect(customDomainNext({ domain: "pics.example.com", status: status({}) })).toMatchObject({
      kind: "apply",
    });
  });

  it("applies a pending domain only once the certificate is issued and the domain points at the cloud (CLOUD-SETUP-183)", () => {
    const pending = status({ status: "pending-validation" });
    expect(customDomainNext({ domain: D, status: pending })).toEqual({ kind: "check" });
    expect(
      customDomainNext({
        domain: D,
        status: pending,
        check: { certificateStatus: "PENDING_VALIDATION", pointsAtDistribution: false },
      }),
    ).toEqual({
      kind: "wait",
      why: `Waiting for the certificate to be issued and ${D} to point at the cloud.`,
    });
    expect(
      customDomainNext({
        domain: D,
        status: pending,
        check: { certificateStatus: "ISSUED", pointsAtDistribution: true },
      }),
    ).toEqual({ kind: "apply", why: `attach ${D}` });
  });

  it("applies a domain awaiting DNS once it points at the cloud", () => {
    const awaiting = status({ status: "awaiting-dns" });
    expect(
      customDomainNext({ domain: D, status: awaiting, check: { pointsAtDistribution: false } }),
    ).toEqual({ kind: "wait", why: `Waiting for ${D} to point at the cloud.` });
    expect(
      customDomainNext({ domain: D, status: awaiting, check: { pointsAtDistribution: true } }),
    ).toMatchObject({ kind: "apply" });
  });

  it("applies once the certificate for the wildcard name is issued, or to request one (CLOUD-SETUP-178)", () => {
    const old = status({ wildcard: false });
    const next = (wildcardCertificateStatus?: string) =>
      customDomainNext({
        domain: D,
        status: old,
        check: { ...checked, wildcardCertificateStatus },
      });
    expect(next("PENDING_VALIDATION")).toEqual({
      kind: "wait",
      why: `Waiting for the certificate for *.${D} to be issued.`,
    });
    expect(next("ISSUED")).toEqual({ kind: "apply", why: `attach the certificate for *.${D}` });
    expect(next(undefined)).toEqual({ kind: "apply", why: `request the certificate for *.${D}` });
  });

  it("waits for someone else's wildcard record to go, and applies once it has or cannot be read (CLOUD-SETUP-177)", () => {
    const held = status({ mode: "route53", wildcard: false, wildcardRecord: "CNAME x" });
    expect(
      customDomainNext({
        domain: D,
        status: held,
        check: { ...checked, wildcardRecordNow: "CNAME x" },
      }),
    ).toEqual({ kind: "wait", why: "Waiting for CNAME x to be removed." });
    expect(
      customDomainNext({ domain: D, status: held, check: { ...checked, wildcardRecordNow: null } }),
    ).toEqual({ kind: "apply", why: "give apps their own addresses" });
    expect(customDomainNext({ domain: D, status: held })).toMatchObject({ kind: "apply" });
  });

  it("waits for the wildcard name of an external domain, then moves apps that await their own addresses (CLOUD-SETUP-176)", () => {
    const live = status({});
    expect(
      customDomainNext({
        domain: D,
        status: live,
        check: { pointsAtDistribution: true, wildcardPointsAtDistribution: false },
      }),
    ).toEqual({ kind: "wait", why: `Waiting for *.${D} to point at the cloud.` });
    expect(
      customDomainNext({ domain: D, status: live, check: checked, appsAwaitingOwnAddress: 2 }),
    ).toEqual({ kind: "apply", why: "move 2 app(s) to their own addresses" });
    expect(customDomainNext({ domain: D, status: live, check: checked })).toEqual({
      kind: "done",
    });
  });
});
