/**
 * The logic of the live suite's steps for `connect.<domain>`, without AWS: the
 * tags that select the stack's own resources, the page's host behind the
 * gateway's link, and the watch over a change.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ACMClient } from "@aws-sdk/client-acm";
import { ApiGatewayV2Client } from "@aws-sdk/client-apigatewayv2";
import { SSMClient } from "@aws-sdk/client-ssm";
import {
  NO_CONNECT_ADDRESS,
  connectResources,
  connectionsPageHost,
  plantedCookies,
  watchConnectionsPage,
  type Look,
} from "./connect.js";

const DOMAIN = "sktest-a1b2c3.e2e.example.com";
const HOST = `connect.${DOMAIN}`;
const GATEWAY = "https://gw.execute-api.us-east-2.amazonaws.com";
const GATEWAY_HOST = new URL(GATEWAY).host;
const OWN = { "starkeep:stackPrefix": "sktest", "starkeep:appId": "connect-address" };

describe("connectResources", () => {
  afterEach(() => vi.restoreAllMocks());

  /** Answer each command by its name, as the account would. */
  function account(answers: Record<string, (input: Record<string, string>) => unknown>) {
    const send = async (command: { constructor: { name: string }; input: never }) => {
      const answer = answers[command.constructor.name];
      if (!answer) throw new Error(`unexpected ${command.constructor.name}`);
      return answer(command.input);
    };
    for (const client of [ACMClient, ApiGatewayV2Client, SSMClient]) {
      vi.spyOn(client.prototype, "send").mockImplementation(send as never);
    }
  }
  const missing = () => {
    throw Object.assign(new Error("none"), { name: "ParameterNotFound" });
  };

  it("lists the stack's own address and nothing of another stack or the platform", async () => {
    const others = [
      { "starkeep:stackPrefix": "live", "starkeep:appId": "connect-address" },
      { "starkeep:stackPrefix": "sktest", "starkeep:appId": "cloud-data-server" },
      undefined,
    ];
    account({
      GetApisCommand: ({ NextToken }) =>
        NextToken
          ? { Items: [{ ApiId: "own", Tags: OWN, DisableExecuteApiEndpoint: true }] }
          : { Items: others.map((Tags, i) => ({ ApiId: `other-${i}`, Tags })), NextToken: "2" },
      GetDomainNamesCommand: () => ({
        Items: [
          {
            DomainName: HOST,
            Tags: OWN,
            DomainNameConfigurations: [{ ApiGatewayDomainName: "d-1.example" }],
          },
          { DomainName: "connect.live.example.com", Tags: others[0] },
        ],
      }),
      GetApiMappingsCommand: () => ({ Items: [{ ApiId: "own" }] }),
      ListCertificatesCommand: () => ({
        CertificateSummaryList: [{ CertificateArn: "arn:own" }, { CertificateArn: "arn:cdn" }],
      }),
      ListTagsForCertificateCommand: ({ CertificateArn }) => ({
        Tags: Object.entries(CertificateArn === "arn:own" ? OWN : others[1]!).map(
          ([Key, Value]) => ({ Key, Value }),
        ),
      }),
      DescribeCertificateCommand: () => ({
        Certificate: { DomainName: DOMAIN, Status: "ISSUED" },
      }),
      GetParameterCommand: () => ({
        Parameter: {
          Value: JSON.stringify({ gatewayHost: GATEWAY_HOST, connectHost: HOST, forwards: true }),
        },
      }),
    });
    expect(await connectResources("sktest", "us-east-2")).toEqual({
      apis: [{ id: "own", ownAddress: false }],
      names: [{ host: HOST, target: "d-1.example", apis: ["own"] }],
      certificates: [{ domain: DOMAIN, status: "ISSUED" }],
      live: { gatewayHost: GATEWAY_HOST, connectHost: HOST, forwards: true },
    });
  });

  it("finds nothing on a stack without the address, and hides no other failure", async () => {
    const empty = {
      GetApisCommand: () => ({}),
      GetDomainNamesCommand: () => ({}),
      ListCertificatesCommand: () => ({}),
    };
    account({ ...empty, GetParameterCommand: missing });
    expect(await connectResources("sktest", "us-east-2")).toEqual(NO_CONNECT_ADDRESS);
    account({
      ...empty,
      GetParameterCommand: () => {
        throw Object.assign(new Error("denied"), { name: "AccessDeniedException" });
      },
    });
    await expect(connectResources("sktest", "us-east-2")).rejects.toThrow("denied");
  });
});

describe("connectionsPageHost", () => {
  const SIGN_IN = "https://pool.auth.us-east-2.amazoncognito.com/oauth2/authorize?x=1";
  const answers =
    (pages: Record<string, { status: number; location?: string }>): Look =>
    async (url) => {
      const page = pages[url];
      if (!page) throw new Error(`nothing answers at ${url}`);
      return { status: page.status, location: page.location ?? null };
    };

  it("names the gateway while the page answers there, also by asking for a sign-in", async () => {
    for (const page of [{ status: 200 }, { status: 302, location: SIGN_IN }]) {
      const open = answers({ [`${GATEWAY}/connections`]: page });
      expect(await connectionsPageHost(GATEWAY, open)).toBe(GATEWAY_HOST);
    }
  });

  it("names connect.<domain> once the link leads there and the page answers", async () => {
    const forward = { status: 302, location: `https://${HOST}/connections` };
    const open = answers({
      [`${GATEWAY}/connections`]: forward,
      [`https://${HOST}/connections`]: { status: 302, location: SIGN_IN },
    });
    expect(await connectionsPageHost(GATEWAY, open)).toBe(HOST);
  });

  it("fails when either address does not serve the page", async () => {
    const forward = { status: 302, location: `https://${HOST}/connections` };
    const dead = answers({ [`${GATEWAY}/connections`]: forward });
    await expect(connectionsPageHost(GATEWAY, dead)).rejects.toThrow("nothing answers");
    const refused = answers({
      [`${GATEWAY}/connections`]: forward,
      [`https://${HOST}/connections`]: { status: 404 },
    });
    await expect(connectionsPageHost(GATEWAY, refused)).rejects.toThrow(`${HOST} answered 404`);
    const broken = answers({ [`${GATEWAY}/connections`]: { status: 503 } });
    await expect(connectionsPageHost(GATEWAY, broken)).rejects.toThrow("answered 503");
  });
});

describe("watchConnectionsPage", () => {
  const page = { status: 200, location: null };

  /** Serve `script` in order, true for an answer, and then answer every time. */
  async function watch(script: boolean[]) {
    let asked = 0;
    let done = () => {};
    const served = new Promise<void>((resolve) => (done = resolve));
    const watched = watchConnectionsPage(
      GATEWAY,
      async () => {
        const good = script[asked++] ?? true;
        if (asked > script.length) done();
        if (!good) throw new Error("refused");
        return page;
      },
      1,
    );
    await served;
    return watched.stop();
  }

  it("reports a page that stays closed, and forgives one failed try", async () => {
    expect(await watch([true, false, true])).toEqual({ failures: [], hosts: [GATEWAY_HOST] });
    const { failures } = await watch([true, false, false, true]);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("refused");
  });
});

describe("plantedCookies", () => {
  it("covers each cookie of the consent pages, plain and with the prefix", () => {
    const { plain, prefixed } = plantedCookies(DOMAIN);
    expect(plain).toHaveLength(4);
    expect(plain[0]).toBe(`sk_connect=planted; Domain=${DOMAIN}; Path=/; Secure`);
    expect(prefixed).toEqual(plain.map((c) => `__Host-${c}`));
  });
});
