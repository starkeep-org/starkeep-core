/**
 * The words Admin's Custom Domain section and `starkeep cloud domain` show
 * alike, and the step the domain awaits (STA-141).
 */
import { describe, expect, it } from "vitest";
import {
  consentPagesSentence,
  customDomainNext,
  domainTextLines,
  recordsToAdd,
  removeWords,
  setUpWords,
  signInPageSentence,
} from "../src/custom-domain-text";
import type {
  ConnectAddressState,
  CustomDomainStatus,
  SignInAddressState,
} from "../src/custom-domain";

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
/** Its `auth.` name passes AWS's 63 characters. */
const LONG_DOMAIN = `${"a".repeat(55)}.example.com`;
const C = `connect.${D}`;
const RECORD = { name: C, type: "CNAME", value: "d-1.execute-api.us-east-2.amazonaws.com" };
const connect = (c: Partial<ConnectAddressState>): ConnectAddressState => ({
  state: "ready",
  host: C,
  domains: [D],
  ...c,
});
const A = `auth.${D}`;
const SIGN_IN_RECORD = { name: A, type: "CNAME", value: "d9.cloudfront.net" };
/** Both addresses, with the consent pages' one finished. */
const signIn = (s: Partial<SignInAddressState>): ConnectAddressState =>
  connect({ signIn: { state: "ready", host: A, ...s } });
const text = (blocks: ReturnType<typeof setUpWords>) => domainTextLines(blocks).join("\n");

describe("setUpWords", () => {
  it("names the records a Route53 setup adds, and what stops it (CLOUD-SETUP-090)", () => {
    const words = text(setUpWords(D, "example.com", "cli"));
    expect(words).toContain("lives in the Route53 zone example.com in this AWS account");
    expect(words).toContain(`- \`A ${D}\` points the domain at the cloud.`);
    expect(words).toContain(`- \`A *.${D}\` points every name under the domain at the cloud`);
    expect(words).toContain(`- \`A ${C}\` points at the cloud's gateway, for the consent pages.`);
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
      expect(words).toContain(`The consent pages move to \`${C}\` after one more record`);
    }
  });
});

describe("removeWords", () => {
  it("warns that links on an active domain stop working (CLOUD-SETUP-109)", () => {
    expect(text(removeWords(D, status({ mode: "route53" })))).toContain(
      `every link sent with ${D} stops working. Programs that members connected on the domain must be connected again. Links on the cloud's cloudfront.net address keep working.`,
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

describe("removeWords for the consent pages' own address (CLOUD-SETUP-863)", () => {
  const route53 = (c?: ConnectAddressState) => text(removeWords(D, status({ mode: "route53" }), c));
  const other = (c?: ConnectAddressState) => text(removeWords(D, status({}), c));

  it("names the record that a Route53 removal deletes", () => {
    expect(route53(connect({}))).toContain(`deletes the A records at ${D}, *.${D} and ${C} from`);
  });

  it("promises no more than the cloud's own record while the setup waits", () => {
    const words = route53(connect({ state: "waiting", message: "Route53 already has A." }));
    expect(words).toContain(`deletes the A records at ${D} and *.${D} from`);
    expect(words).toContain(`It also deletes the A record at ${C}, if the cloud created it.`);
  });

  it("names the CNAME to delete at another provider once the operator was asked for it", () => {
    for (const c of [connect({}), connect({ state: "waiting", record: RECORD })]) {
      expect(other(c)).toContain(`- CNAME *.${D}\n  - CNAME ${C}`);
    }
    const validating = connect({ state: "waiting", record: VALIDATION });
    for (const c of [undefined, validating, connect({ host: "connect.old.example.com" })]) {
      expect(other(c)).not.toContain("connect.");
    }
  });
});

describe("consentPagesSentence", () => {
  it("names the address once the pages answer there, with what an earlier domain left (CLOUD-SETUP-861)", () => {
    expect(consentPagesSentence(connect({}))).toBe(`The consent pages answer on \`${C}\`.`);
    expect(consentPagesSentence(connect({ message: "AWS still holds it." }), true)).toBe(
      `The consent pages answer on \`${C}\`. AWS still holds it.`,
    );
  });

  it("says that a dead address opens no pages, and how to get them back (CLOUD-SETUP-870)", () => {
    expect(consentPagesSentence(connect({ record: RECORD }), false)).toBe(
      `The consent pages do not open, because \`${C}\` does not answer. Restore its record, or ` +
        "update the cloud to open them on the gateway's address.",
    );
    expect(consentPagesSentence(connect({}), false)).toContain("Update the cloud to open them");
  });

  it("gives the obstacle of a setup that waits, until the record exists (CLOUD-SETUP-862)", () => {
    const waiting = connect({ state: "waiting", message: "Add the record.", record: RECORD });
    expect(consentPagesSentence(waiting)).toBe("Add the record.");
    expect(consentPagesSentence(waiting, false)).toBe("Add the record.");
    expect(consentPagesSentence(waiting, true)).toBe(
      `\`${C}\` leads to the gateway. Update the cloud to open the consent pages there.`,
    );
  });

  it("says nothing on a cloud that never had the address", () => {
    expect(consentPagesSentence(undefined)).toBeNull();
  });
});

describe("the sign-in page's own address (STA-300)", () => {
  it("is named before a setup, in both DNS modes (CLOUD-SETUP-843)", () => {
    for (const zone of ["example.com", null]) {
      for (const surface of ["admin", "cli"] as const) {
        expect(text(setUpWords(D, zone, surface))).toContain(`The sign-in page moves to \`${A}\``);
      }
    }
  });

  it("is not promised for a domain that cannot carry it (CLOUD-SETUP-848)", () => {
    for (const zone of ["example.com", null]) {
      expect(text(setUpWords(LONG_DOMAIN, zone, "cli"))).not.toContain("auth.");
    }
  });

  it("is named before a setup for a domain with an international ending too (CLOUD-SETUP-901)", () => {
    for (const zone of ["example.xn--p1ai", null]) {
      expect(text(setUpWords("example.xn--p1ai", zone, "cli"))).toContain(
        "The sign-in page moves to `auth.example.xn--p1ai`",
      );
    }
  });

  it("goes back to the AWS address with a removal, which names a CNAME only when the operator was asked for one (CLOUD-SETUP-849)", () => {
    const back = "The sign-in page returns to the AWS address.";
    const route53 = text(removeWords(D, status({ mode: "route53" }), signIn({})));
    expect(route53).toContain(back);
    expect(route53).not.toContain(A);
    const other = (s: Partial<SignInAddressState>) => text(removeWords(D, status({}), signIn(s)));
    expect(other({})).toContain(back);
    expect(other({})).not.toContain(A);
    expect(other({ record: SIGN_IN_RECORD })).toContain(`- CNAME ${A}`);
    const waiting = other({ state: "waiting", record: SIGN_IN_RECORD });
    expect(waiting).toContain(`- CNAME ${A}`);
    expect(waiting).not.toContain(back);
    expect(
      text(removeWords(D, status({}), signIn({ host: "auth.old.example.com" }))),
    ).not.toContain("sign-in page");
  });

  it("is named in one sentence while the page answers there (CLOUD-SETUP-843)", () => {
    const sentence = `The sign-in page answers on \`${A}\`.`;
    expect(signInPageSentence(status({}), signIn({}))).toBe(sentence);
    expect(signInPageSentence(status({}), signIn({ message: "AWS still holds it." }), true)).toBe(
      `${sentence} AWS still holds it.`,
    );
    expect(signInPageSentence(status({}), undefined)).toBeNull();
    expect(signInPageSentence(status({}), connect({}))).toBeNull();
  });

  it("names the record to restore when the page stopped answering (CLOUD-SETUP-851)", () => {
    const dead = `The sign-in page does not open, because \`${A}\` does not answer.`;
    const update = "update the cloud to return it to the AWS address.";
    expect(signInPageSentence(status({}), signIn({ record: SIGN_IN_RECORD }), false)).toBe(
      `${dead} Restore the record of \`${A}\`, or ${update}`,
    );
    // The wildcard record led there, so the operator never added one for the page.
    expect(signInPageSentence(status({}), signIn({}), false)).toBe(
      `${dead} Restore the record of \`*.${D}\`, or ${update}`,
    );
    expect(signInPageSentence(status({ mode: "route53" }), signIn({}), false)).toBe(
      `${dead} Update the cloud to return it to the AWS address.`,
    );
  });

  it("gives the obstacle while the page waits, until the record exists (CLOUD-SETUP-844, CLOUD-SETUP-845)", () => {
    const waiting = signIn({ state: "waiting", message: "Add it.", record: SIGN_IN_RECORD });
    expect(signInPageSentence(status({}), waiting)).toBe("Add it.");
    expect(signInPageSentence(status({}), waiting, false)).toBe("Add it.");
    expect(signInPageSentence(status({}), waiting, true)).toBe(
      `\`${A}\` shows the sign-in page. Update the cloud to open sign-ins there.`,
    );
  });

  it("gives what a removal left, without an address (CLOUD-SETUP-849)", () => {
    const left: ConnectAddressState = {
      state: "off",
      domains: [D],
      signIn: { state: "waiting", message: "AWS still holds it." },
    };
    expect(signInPageSentence(undefined, left)).toBe("AWS still holds it.");
  });

  it("adds its CNAME for an active domain hosted elsewhere (CLOUD-SETUP-845)", () => {
    for (const state of ["ready", "waiting"] as const) {
      const c = signIn({ state, record: SIGN_IN_RECORD });
      expect(recordsToAdd(status({}), c).at(-1)).toEqual(SIGN_IN_RECORD);
      expect(recordsToAdd(status({ mode: "route53" }), c)).toEqual([]);
    }
  });
});

describe("recordsToAdd", () => {
  it("adds the consent pages' record for an active domain hosted elsewhere", () => {
    for (const c of [connect({ record: RECORD }), connect({ state: "waiting", record: RECORD })]) {
      expect(recordsToAdd(status({}), c).at(-1)).toEqual(RECORD);
    }
    expect(recordsToAdd(status({ mode: "route53" }), connect({ record: RECORD }))).toEqual([]);
  });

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

  describe("for the consent pages' own address", () => {
    const next = (c: ConnectAddressState, connectAnswers?: boolean, s = status({})) =>
      customDomainNext({
        domain: D,
        status: s,
        connect: c,
        ...(connectAnswers === undefined ? {} : { check: { ...checked, connectAnswers } }),
      });

    it("applies an update once the record at another provider leads to the gateway (CLOUD-SETUP-862)", () => {
      const waiting = connect({ state: "waiting", message: "Add it.", record: RECORD });
      expect(next(waiting)).toEqual({ kind: "check" });
      expect(next(waiting, false)).toEqual({
        kind: "wait",
        why: `Waiting for ${C} to point at the gateway.`,
      });
      expect(next(waiting, true)).toEqual({
        kind: "apply",
        why: `open the consent pages on ${C}`,
      });
    });

    it("applies an update for every other obstacle, because only the update looks again", () => {
      const waiting = connect({ state: "waiting", message: "Uninstall it." });
      const route53 = status({ mode: "route53" });
      expect(next(waiting, undefined, route53)).toMatchObject({ kind: "apply" });
      expect(next(waiting, false, route53)).toMatchObject({ kind: "apply" });
    });

    it("applies an update when a live address stopped answering (CLOUD-SETUP-870)", () => {
      expect(next(connect({}))).toEqual({ kind: "done" });
      expect(next(connect({}), true)).toEqual({ kind: "done" });
      expect(next(connect({ record: RECORD }), false)).toEqual({
        kind: "apply",
        why: "open the consent pages on the gateway's address",
      });
    });

    it("lets the domain's own step go first, but not its wait", () => {
      const waiting = connect({ state: "waiting", message: "Uninstall it." });
      expect(next(waiting, true, status({ status: "awaiting-dns" }))).toEqual({
        kind: "apply",
        why: `make ${D} the cloud's address`,
      });
      const check = { ...checked, wildcardPointsAtDistribution: false, connectAnswers: false };
      expect(customDomainNext({ domain: D, status: status({}), check, connect: waiting })).toEqual({
        kind: "apply",
        why: `open the consent pages on ${C}`,
      });
      const ready = connect({});
      expect(
        customDomainNext({
          domain: D,
          status: status({}),
          check: { ...check, connectAnswers: true },
          connect: ready,
        }),
      ).toMatchObject({ kind: "wait", why: `Waiting for *.${D} to point at the cloud.` });
    });
  });

  describe("for the sign-in page's own address (STA-300)", () => {
    const next = (c: ConnectAddressState, check?: Record<string, boolean>, s = status({})) =>
      customDomainNext({
        domain: s.name,
        status: s,
        connect: c,
        ...(check ? { check: { ...checked, ...check } } : {}),
      });
    const waiting = { state: "waiting", message: "Add it.", record: SIGN_IN_RECORD } as const;

    it("applies an update once the record leads to the page (CLOUD-SETUP-845)", () => {
      expect(next(signIn(waiting))).toEqual({ kind: "check" });
      expect(next(signIn(waiting), { signInAnswers: false })).toEqual({
        kind: "wait",
        why: `Waiting for ${A} to show the sign-in page.`,
      });
      expect(next(signIn(waiting), { signInAnswers: true })).toEqual({
        kind: "apply",
        why: `open the sign-in page on ${A}`,
      });
    });

    it("applies an update for every other obstacle that an update can end (CLOUD-SETUP-844, CLOUD-SETUP-847)", () => {
      const other = signIn({ state: "waiting", message: "Uninstall it." });
      expect(next(other)).toMatchObject({ kind: "apply" });
      expect(next(other, { signInAnswers: false })).toMatchObject({ kind: "apply" });
    });

    it("offers no update that cannot help the domain (CLOUD-SETUP-848)", () => {
      const refused = connect({
        signIn: { state: "waiting", host: `auth.${LONG_DOMAIN}`, message: "It stays." },
      });
      expect(next(refused, undefined, status({ name: LONG_DOMAIN }))).toEqual({ kind: "done" });
    });

    it("applies an update when the live page stopped answering (CLOUD-SETUP-851)", () => {
      expect(next(signIn({}))).toEqual({ kind: "done" });
      expect(next(signIn({}), { signInAnswers: true })).toEqual({ kind: "done" });
      expect(next(signIn({}), { signInAnswers: false })).toEqual({
        kind: "apply",
        why: "return the sign-in page to the AWS address",
      });
    });

    it("names both pages when one update helps both, and one wait never holds the other page", () => {
      const both = connect({ state: "waiting", message: "Add it.", record: RECORD });
      both.signIn = { ...waiting, host: A };
      expect(next(both, { signInAnswers: true, connectAnswers: true })).toEqual({
        kind: "apply",
        why: `open the sign-in page on ${A} and open the consent pages on ${C}`,
      });
      expect(next(both, { signInAnswers: false, connectAnswers: true })).toEqual({
        kind: "apply",
        why: `open the consent pages on ${C}`,
      });
      expect(next(both, { signInAnswers: false, connectAnswers: false })).toEqual({
        kind: "wait",
        why: `Waiting for ${A} to show the sign-in page. Waiting for ${C} to point at the gateway.`,
      });
    });
  });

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
