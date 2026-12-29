/**
 * @vitest-environment jsdom
 *
 * The dashboard's Custom Domain section. An external-DNS domain needs two
 * records at the operator's provider: the certificate's validation record and
 * the CNAME to the distribution. The domain becomes the cloud's address only
 * once both work, so "Finish" waits for both checks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { CustomDomainStatus } from "@starkeep/admin-installer/custom-domain";

let config: Record<string, unknown>;
vi.mock("@/lib/cloud-config", () => ({ readCloudConfig: async () => config }));
vi.mock("@/lib/operator-session", () => ({
  operatorSession: async () => ({ stackPrefix: "sk", region: "us-east-2", userSub: "sub-admin" }),
}));
const runInstallStream = vi.fn(async () => ({ kind: "done" as const }));
vi.mock("@/lib/install-stream-client", () => ({ runInstallStream }));

const { CustomDomainSection } = await import("../src/components/CustomDomainSection");

const DOMAIN = "photos.example.com";
const CLOUDFRONT = "d1.cloudfront.net";
const VALIDATION = {
  name: "_abc.photos.example.com.",
  type: "CNAME",
  value: "_x.acm-validations.aws.",
};

function external(status: CustomDomainStatus["status"]): CustomDomainStatus {
  return {
    name: DOMAIN,
    mode: "external",
    status,
    validationRecord: VALIDATION,
    certificateArn: "arn:cert",
    aliasTarget: CLOUDFRONT,
  };
}

let checkResult: {
  certificateStatus?: string;
  pointsAtDistribution: boolean;
  wildcardPointsAtDistribution?: boolean;
  wildcardCertificateStatus?: string;
  connectAnswers?: boolean;
  signInAnswers?: boolean;
};
/** The account zone /zone reports for the domain, or null for external DNS. */
let zone: string | null;
let requests: Array<{ url: string; method: string; body: unknown }>;

beforeEach(() => {
  requests = [];
  runInstallStream.mockClear();
  checkResult = { pointsAtDistribution: false };
  zone = null;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      requests.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (url === "/api/custom-domain/check") return Response.json(checkResult);
      if (url === "/api/custom-domain/zone") return Response.json({ domain: DOMAIN, zone });
      return Response.json({});
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function open() {
  render(<CustomDomainSection onChanged={() => {}} />);
  await userEvent.click(await screen.findByRole("button", { name: /Custom Domain/ }));
}

const finish = () => screen.getByRole("button", { name: "Finish" }) as HTMLButtonElement;

describe("external mode, certificate pending", () => {
  beforeEach(() => {
    config = { customDomain: DOMAIN, customDomainStatus: external("pending-validation") };
  });

  it("shows the validation record and the CNAME together", async () => {
    await open();
    expect(screen.getByText(VALIDATION.name)).toBeDefined();
    expect(screen.getByText(VALIDATION.value)).toBeDefined();
    expect(screen.getAllByText(CLOUDFRONT)).toHaveLength(2);
    // The wildcard name, which apps' own addresses need (CLOUD-SETUP-097).
    expect(screen.getByText(`*.${DOMAIN}`)).toBeDefined();
    expect(screen.getAllByText("CNAME")).toHaveLength(3);
  });

  it.each([
    [
      "neither check passes",
      { certificateStatus: "PENDING_VALIDATION", pointsAtDistribution: false },
    ],
    [
      "only the certificate is issued",
      { certificateStatus: "ISSUED", pointsAtDistribution: false },
    ],
    [
      "only the CNAME resolves",
      { certificateStatus: "PENDING_VALIDATION", pointsAtDistribution: true },
    ],
  ])("keeps Finish off while %s", async (_label, result) => {
    checkResult = result;
    await open();
    await userEvent.click(screen.getByRole("button", { name: "Check now" }));
    await screen.findByRole("status");
    expect(finish().disabled).toBe(true);
  });

  it("turns Finish on when both pass, and Finish runs the install", async () => {
    checkResult = { certificateStatus: "ISSUED", pointsAtDistribution: true };
    await open();
    expect(finish().disabled).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Check now" }));
    expect((await screen.findByRole("status")).textContent).toMatch(/Press "Finish"/);
    expect(finish().disabled).toBe(false);
    await userEvent.click(finish());
    expect(runInstallStream).toHaveBeenCalledOnce();
  });
});

describe("Route53 mode", () => {
  it("shows no records to add", async () => {
    config = {
      customDomain: "aaron.starkeep.app",
      customDomainStatus: {
        name: "aaron.starkeep.app",
        mode: "route53",
        status: "active",
        aliasTarget: CLOUDFRONT,
      },
    };
    await open();
    expect(screen.getByText(/The cloud answers on/)).toBeDefined();
    expect(screen.queryByText("CNAME")).toBeNull();
    expect(screen.queryByRole("button", { name: "Check now" })).toBeNull();
  });
});

describe("Route53 mode while someone else's record holds the wildcard name (CLOUD-SETUP-177)", () => {
  const record = "CNAME *.aaron.starkeep.app (other.example.net)";
  beforeEach(() => {
    config = {
      customDomain: "aaron.starkeep.app",
      customDomainStatus: {
        name: "aaron.starkeep.app",
        mode: "route53",
        status: "active",
        aliasTarget: CLOUDFRONT,
        wildcard: false,
        wildcardRecord: record,
      },
    };
  });

  it("names the record and says apps use the shared address until it goes", async () => {
    await open();
    const note = screen.getByText(/Apps use the shared address/);
    expect(note.textContent).toContain(record);
    expect(note.textContent).toContain("Remove it and update the cloud");
  });

  // `starkeep update` skips a cloud that already runs its checkout, so the
  // section offers the update the note asks for.
  it("offers Update cloud, which runs the install that picks up the record's removal", async () => {
    await open();
    await userEvent.click(screen.getByRole("button", { name: "Update cloud" }));
    expect(runInstallStream).toHaveBeenCalledOnce();
  });

  it("deletes only the domain's own A record on Remove, and leaves the other record", async () => {
    await open();
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("deletes the A record at aaron.starkeep.app from");
    expect(dialog.textContent).not.toContain("*.aaron.starkeep.app");
  });
});

describe("an active domain whose apps wait only on an update (CLOUD-SETUP-178)", () => {
  it("offers Update cloud while someone else's record held the wildcard name, and runs the install", async () => {
    config = {
      customDomain: DOMAIN,
      customDomainStatus: {
        name: DOMAIN,
        mode: "route53",
        status: "active",
        aliasTarget: CLOUDFRONT,
        wildcard: false,
        wildcardRecord: `CNAME *.${DOMAIN} (other.example.net)`,
      },
    };
    await open();
    await userEvent.click(screen.getByRole("button", { name: "Update cloud" }));
    expect(runInstallStream).toHaveBeenCalledTimes(1);
    expect(requests.filter((r) => r.method === "PUT")).toEqual([]);
  });

  it("offers no Update cloud for a Route53 domain that awaits nothing", async () => {
    config = {
      customDomain: DOMAIN,
      customDomainStatus: {
        name: DOMAIN,
        mode: "route53",
        status: "active",
        aliasTarget: CLOUDFRONT,
        wildcard: true,
      },
    };
    await open();
    expect(screen.queryByRole("button", { name: "Update cloud" })).toBeNull();
  });

  const old = () => ({ ...external("active"), wildcard: false });

  it("says the certificate for the wildcard name is issued, and offers Update cloud", async () => {
    config = { customDomain: DOMAIN, customDomainStatus: old() };
    checkResult = {
      certificateStatus: "ISSUED",
      pointsAtDistribution: true,
      wildcardPointsAtDistribution: true,
      wildcardCertificateStatus: "ISSUED",
    };
    await open();
    expect(screen.queryByRole("button", { name: "Update cloud" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Check now" }));
    expect((await screen.findByRole("status")).textContent).toContain(
      `The certificate for *.${DOMAIN} is issued.`,
    );
    await userEvent.click(screen.getByRole("button", { name: "Update cloud" }));
    expect(runInstallStream).toHaveBeenCalledTimes(1);
  });

  it("says the certificate for the wildcard name is not issued yet, and offers no update", async () => {
    config = { customDomain: DOMAIN, customDomainStatus: old() };
    checkResult = {
      certificateStatus: "ISSUED",
      pointsAtDistribution: true,
      wildcardPointsAtDistribution: true,
      wildcardCertificateStatus: "PENDING_VALIDATION",
    };
    await open();
    await userEvent.click(screen.getByRole("button", { name: "Check now" }));
    expect((await screen.findByRole("status")).textContent).toContain(
      `The certificate for *.${DOMAIN} is not issued yet (PENDING_VALIDATION).`,
    );
    expect(screen.queryByRole("button", { name: "Update cloud" })).toBeNull();
  });
});

describe("external mode, awaiting DNS", () => {
  beforeEach(() => {
    config = { customDomain: DOMAIN, customDomainStatus: external("awaiting-dns") };
  });

  it("says the CNAME is missing and shows it", async () => {
    await open();
    expect(screen.getByText(/does not point at the cloud yet/)).toBeDefined();
    expect(screen.getAllByText(CLOUDFRONT)).toHaveLength(2);
    expect(screen.queryByText(VALIDATION.name)).toBeNull();
  });

  it("turns Finish on once the CNAME resolves", async () => {
    checkResult = { certificateStatus: "ISSUED", pointsAtDistribution: true };
    await open();
    expect(finish().disabled).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Check now" }));
    await screen.findByRole("status");
    expect(finish().disabled).toBe(false);
  });
});

describe("external mode, active, before the wildcard name points at the cloud (CLOUD-SETUP-176)", () => {
  beforeEach(() => {
    config = {
      customDomain: DOMAIN,
      customDomainStatus: { ...external("active"), wildcard: true },
    };
  });

  it("shows the wildcard CNAME and says apps get their own addresses once it points at the cloud", async () => {
    checkResult = { pointsAtDistribution: true, wildcardPointsAtDistribution: false };
    await open();
    expect(screen.getByText(`*.${DOMAIN}`)).toBeDefined();
    await userEvent.click(screen.getByRole("button", { name: "Check now" }));
    expect((await screen.findByRole("status")).textContent).toContain(
      `*.${DOMAIN} does not point at the cloud yet. Apps get their own addresses once it does.`,
    );
  });

  it("says the wildcard name points at the cloud once it does", async () => {
    checkResult = { pointsAtDistribution: true, wildcardPointsAtDistribution: true };
    await open();
    await userEvent.click(screen.getByRole("button", { name: "Check now" }));
    expect((await screen.findByRole("status")).textContent).toContain(
      `*.${DOMAIN} points at the cloud.`,
    );
  });
});

describe("the consent pages' own address (STA-300)", () => {
  const host = `connect.${DOMAIN}`;
  const record = { name: host, type: "CNAME", value: "d-1.execute-api.us-east-2.amazonaws.com" };
  const route53 = { ...external("active"), mode: "route53", wildcard: true };
  const active = { ...external("active"), wildcard: true };
  const show = async (status: unknown, connectAddress: Record<string, unknown>) => {
    config = {
      customDomain: DOMAIN,
      customDomainStatus: status,
      connectAddress: { host, domains: [DOMAIN], ...connectAddress },
    };
    await open();
  };
  const update = () => screen.queryByRole("button", { name: "Update cloud" });

  it("says that the pages answer on connect.<domain> (CLOUD-SETUP-861)", async () => {
    await show(route53, { state: "ready" });
    expect(screen.getByText(/The consent pages answer on/).textContent).toContain(host);
    expect(update()).toBeNull();
  });

  it("names the obstacle, and offers the update that looks again (CLOUD-SETUP-862)", async () => {
    await show(route53, { state: "waiting", message: `The installed app "connect" holds it.` });
    expect(screen.getByText(/The installed app "connect" holds it/)).toBeDefined();
    await userEvent.click(update()!);
    expect(runInstallStream).toHaveBeenCalledOnce();
  });

  it("shows the record for another provider, and offers the update once it exists (CLOUD-SETUP-862)", async () => {
    checkResult = {
      pointsAtDistribution: true,
      wildcardPointsAtDistribution: true,
      connectAnswers: true,
    };
    await show(active, { state: "waiting", message: "Add the record.", record });
    expect(screen.getByText(record.value)).toBeDefined();
    expect(update()).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Check now" }));
    expect(await screen.findByText(/Update the cloud to open the consent pages/)).toBeDefined();
    expect(update()).not.toBeNull();
  });

  it("says that a dead address does not answer, beside the record to restore (CLOUD-SETUP-870)", async () => {
    checkResult = {
      pointsAtDistribution: true,
      wildcardPointsAtDistribution: true,
      connectAnswers: false,
    };
    await show(active, { state: "ready", record });
    await userEvent.click(screen.getByRole("button", { name: "Check now" }));
    expect((await screen.findByText(/The consent pages do not open/)).textContent).toContain(
      "Restore its record",
    );
    expect(screen.getByText(record.value)).toBeDefined();
    expect(update()).not.toBeNull();
  });

  it.each([
    ["the account's Route53 zone", route53, `*.${DOMAIN} and ${host} from`],
    ["another provider", active, `CNAME ${host}`],
  ])(
    "names the record in %s and the programs to connect again on Remove (CLOUD-SETUP-863)",
    async (_place, status, words) => {
      await show(status, { state: "ready", record });
      await userEvent.click(screen.getByRole("button", { name: "Remove" }));
      const dialog = await screen.findByRole("dialog");
      expect(dialog.textContent).toContain(words);
      expect(dialog.textContent).toContain(
        "Programs that members connected on the domain must be connected again.",
      );
    },
  );

  it("shows what a removal left for the next update", async () => {
    config = { connectAddress: { state: "waiting", message: "AWS holds it.", domains: [DOMAIN] } };
    await open();
    expect(screen.getByText("AWS holds it.")).toBeDefined();
  });
});

describe("the sign-in page's own address (STA-300)", () => {
  const host = `auth.${DOMAIN}`;
  const record = { name: host, type: "CNAME", value: "d9.cloudfront.net" };
  const active = { ...external("active"), wildcard: true };
  const show = async (signIn: Record<string, unknown>) => {
    config = {
      customDomain: DOMAIN,
      customDomainStatus: active,
      connectAddress: { state: "off", domains: [DOMAIN], signIn },
    };
    await open();
  };
  const update = () => screen.queryByRole("button", { name: "Update cloud" });
  const checkFinds = (signInAnswers: boolean) => {
    checkResult = { pointsAtDistribution: true, wildcardPointsAtDistribution: true, signInAnswers };
  };

  it("says that the page answers on auth.<domain> (CLOUD-SETUP-843)", async () => {
    await show({ state: "ready", host });
    expect(screen.getByText(/The sign-in page answers on/).textContent).toContain(host);
    expect(update()).toBeNull();
  });

  it("names the obstacle, and offers the update that looks again (CLOUD-SETUP-844, CLOUD-SETUP-847)", async () => {
    await show({ state: "waiting", host, message: `The installed app "auth" holds it.` });
    expect(screen.getByText(/The installed app "auth" holds it/)).toBeDefined();
    await userEvent.click(update()!);
    expect(runInstallStream).toHaveBeenCalledOnce();
  });

  it("shows the record for another provider, and offers the update once it exists (CLOUD-SETUP-845)", async () => {
    checkFinds(true);
    await show({ state: "waiting", host, message: "The page stays. Add the record.", record });
    expect(screen.getByText(record.value)).toBeDefined();
    expect(screen.getByText(/The page stays/)).toBeDefined();
    expect(update()).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Check now" }));
    expect(await screen.findByText(/Update the cloud to open sign-ins there/)).toBeDefined();
    expect(update()).not.toBeNull();
  });

  it("says that a dead page does not answer, beside the record to restore (CLOUD-SETUP-851)", async () => {
    checkFinds(false);
    await show({ state: "ready", host, record });
    await userEvent.click(screen.getByRole("button", { name: "Check now" }));
    expect((await screen.findByText(/The sign-in page does not open/)).textContent).toContain(
      "return it to the AWS address",
    );
    expect(screen.getByText(record.value)).toBeDefined();
    expect(update()).not.toBeNull();
  });

  it("says on Remove that the page returns to the AWS address (CLOUD-SETUP-849)", async () => {
    await show({ state: "ready", host, record });
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("The sign-in page returns to the AWS address.");
    expect(dialog.textContent).toContain(`CNAME ${host}`);
  });
});

describe("Set up", () => {
  const saves = () => requests.filter((r) => r.method === "PUT");

  async function pressSetUp() {
    config = {};
    await open();
    await userEvent.type(screen.getByRole("textbox", { name: "Custom domain" }), DOMAIN);
    await userEvent.click(screen.getByRole("button", { name: "Set up" }));
  }

  it("asks for the domain's zone, and sends no credentials: the server acts as the admin", async () => {
    await pressSetUp();
    expect(requests).toContainEqual({
      url: "/api/custom-domain/zone",
      method: "POST",
      body: { domain: DOMAIN },
    });
  });

  it("names a Route53 domain's records and saves nothing until the operator approves", async () => {
    zone = "example.com";
    await pressSetUp();
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Route53 zone example.com");
    expect(dialog.textContent).toContain(`The sign-in page moves to auth.${DOMAIN}.`);
    expect(within(dialog).getByText(`A ${DOMAIN}`)).toBeDefined();
    expect(within(dialog).getByText(`CNAME _<code>.${DOMAIN}`)).toBeDefined();
    expect(saves()).toEqual([]);

    await userEvent.click(within(dialog).getByRole("button", { name: "Set up" }));
    expect(saves()).toEqual([
      { url: "/api/custom-domain", method: "PUT", body: { domain: DOMAIN } },
    ]);
    expect(runInstallStream).toHaveBeenCalledOnce();
  });

  it("Cancel saves nothing and runs no install", async () => {
    zone = "example.com";
    await pressSetUp();
    await userEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }),
    );
    expect(screen.queryByRole("dialog", { name: `Set up ${DOMAIN}` })).toBeNull();
    expect(saves()).toEqual([]);
    expect(runInstallStream).not.toHaveBeenCalled();
  });

  it("lists the steps for a domain hosted elsewhere, and saves nothing until approved", async () => {
    await pressSetUp();
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("lives outside this AWS account");
    expect(dialog.textContent).toContain("changes no DNS records");
    expect(dialog.textContent).toContain('"Finish" runs a second cloud update');
    expect(saves()).toEqual([]);
    expect(runInstallStream).not.toHaveBeenCalled();

    await userEvent.click(within(dialog).getByRole("button", { name: "Set up" }));
    expect(saves()).toEqual([
      { url: "/api/custom-domain", method: "PUT", body: { domain: DOMAIN } },
    ]);
    expect(runInstallStream).toHaveBeenCalledOnce();
  });
});

describe("Remove", () => {
  const removeRequests = () => requests.filter((r) => r.method === "PUT");

  it("names the Route53 records it deletes and the one it keeps, and removes only once approved", async () => {
    config = {
      customDomain: DOMAIN,
      customDomainStatus: {
        name: DOMAIN,
        mode: "route53",
        status: "active",
        aliasTarget: CLOUDFRONT,
      },
    };
    await open();
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    const dialog = screen.getByRole("dialog");
    // CLOUD-SETUP-110: the domain's A record and its wildcard name's.
    expect(dialog.textContent).toContain(`deletes the A records at ${DOMAIN} and *.${DOMAIN}`);
    expect(dialog.textContent).toContain(`_<code>.${DOMAIN} stays`);
    expect(dialog.textContent).toContain("certificate stays on the cloud");
    expect(dialog.textContent).toContain("every link sent with");
    expect(removeRequests()).toEqual([]);

    await userEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    expect(removeRequests()).toEqual([
      { url: "/api/custom-domain", method: "PUT", body: { domain: null } },
    ]);
    expect(runInstallStream).toHaveBeenCalledOnce();
  });

  it("lists the provider's records for an external domain, and breaks no link before it is active", async () => {
    config = { customDomain: DOMAIN, customDomainStatus: external("pending-validation") };
    await open();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("deletes the certificate requested");
    expect(dialog.textContent).toContain("changes no DNS records");
    expect(within(dialog).getByText(`CNAME ${VALIDATION.name}`)).toBeDefined();
    expect(within(dialog).getByText(`CNAME ${DOMAIN}`)).toBeDefined();
    expect(dialog.textContent).toContain("no link stops working");
    expect(dialog.textContent).not.toContain("certificate stays on the cloud");

    await userEvent.click(within(dialog).getByRole("button", { name: "Keep it" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(removeRequests()).toEqual([]);
    expect(runInstallStream).not.toHaveBeenCalled();
  });
});

describe("Remove, for an attached external domain", () => {
  it("asks to delete the domain's CNAME and its wildcard CNAME, and keep the validation record", async () => {
    config = { customDomain: DOMAIN, customDomainStatus: external("active") };
    await open();
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(`CNAME ${DOMAIN}`)).toBeDefined();
    // CLOUD-SETUP-111.
    expect(within(dialog).getByText(`CNAME *.${DOMAIN}`)).toBeDefined();
    expect(dialog.textContent).toContain(`Keep the record CNAME ${VALIDATION.name}`);
    expect(dialog.textContent).toContain("certificate stays on the cloud");
  });
});

describe("a cleared domain whose removal has not run yet", () => {
  it.each([
    ["pending-validation", "never served"],
    ["awaiting-dns", "no link uses it"],
    ["active", "still answers on"],
  ] as const)("describes a %s domain truthfully", async (state, text) => {
    config = { customDomainStatus: external(state) };
    await open();
    expect(screen.getByText(new RegExp(text))).toBeDefined();
    expect(screen.getByRole("button", { name: "Update cloud" })).toBeDefined();
  });
});

describe("a saved domain no install has applied", () => {
  it("offers Remove, which clears the domain without running the install", async () => {
    config = { customDomain: DOMAIN };
    await open();
    expect(screen.getByText(/has not set up/)).toBeDefined();
    config = {};
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(requests).toContainEqual({
      url: "/api/custom-domain",
      method: "PUT",
      body: { domain: null },
    });
    expect(runInstallStream).not.toHaveBeenCalled();
    expect(screen.queryByText(/has not set up/)).toBeNull();
  });
});
