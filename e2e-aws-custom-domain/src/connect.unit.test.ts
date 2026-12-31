/**
 * The logic of the live suite's steps for `connect.<domain>`, without AWS: the
 * tags that select the stack's own resources, the page's host behind the
 * gateway's link, and the watch over a change.
 */
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ACMClient } from "@aws-sdk/client-acm";
import { ApiGatewayV2Client } from "@aws-sdk/client-apigatewayv2";
import { SSMClient } from "@aws-sdk/client-ssm";
import {
  NO_CONNECT_ADDRESS,
  connectResources,
  connectionsPageHost,
  lateness,
  look,
  plantedCookies,
  plantedHeaders,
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
  afterEach(() => vi.restoreAllMocks());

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

  it("names the host and the cause when a connection fails", async () => {
    const server = createServer().listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    server.close();
    await once(server, "close");
    await expect(connectionsPageHost(`http://127.0.0.1:${port}`)).rejects.toThrow(
      `127.0.0.1:${port} did not answer: ECONNREFUSED`,
    );
  });

  it("looks a missing name up once more, says so, and fails when the name stays away", async () => {
    const said = vi.spyOn(console, "log").mockImplementation(() => {});
    const missing = new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
    const asked = vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(missing);
    asked.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(look(`https://${HOST}/connections`)).resolves.toEqual({
      status: 204,
      location: null,
    });
    expect(said.mock.calls).toEqual([
      [expect.stringMatching(new RegExp(`^\\[custom-domain\\] \\d{4}-.*Z ${HOST} was not found`))],
    ]);
    asked.mockRejectedValue(missing);
    await expect(look(`https://${HOST}/connections`)).rejects.toThrow(
      `${HOST} did not answer: ENOTFOUND`,
    );
    expect(asked).toHaveBeenCalledTimes(4);
  });

  it("asks a host that refuses the connection only once", async () => {
    const refused = new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    const asked = vi.spyOn(globalThis, "fetch").mockRejectedValue(refused);
    await expect(look(`https://${HOST}/connections`)).rejects.toThrow("ECONNREFUSED");
    expect(asked).toHaveBeenCalledTimes(1);
  });
});

describe("watchConnectionsPage", () => {
  it("reports each single look that found no page, with its time", async () => {
    let asked = 0;
    const forward = { status: 302, location: `https://${HOST}/connections` };
    const answers: Record<number, () => { status: number; location: string | null }> = {
      4: () => ({ status: 404, location: null }),
      6: () => {
        throw new Error("no way to the gateway");
      },
    };
    let done = () => {};
    const enough = new Promise<void>((resolve) => (done = resolve));
    const watched = watchConnectionsPage(GATEWAY, {
      open: async (url) => {
        if (url.startsWith(`https://${HOST}`)) return { status: 200, location: null };
        if (++asked === 12) done();
        return answers[asked]?.() ?? forward;
      },
      everyMs: 1,
      lingerMs: 5,
    });
    await enough;
    const { failures, lost, hosts } = await watched.stop();
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z Error: .* answered 404$/);
    expect(lost).toHaveLength(1);
    expect(lost[0]).toContain("no way to the gateway");
    expect(hosts).toEqual([HOST]);
  });

  it("counts a forward to an address that does not answer as a failure", async () => {
    const watched = watchConnectionsPage(GATEWAY, {
      open: async (url) => {
        if (url.startsWith(`https://${HOST}`)) throw new Error("no such name");
        return { status: 302, location: `https://${HOST}/connections` };
      },
      everyMs: 1,
      lingerMs: 5,
    });
    const { failures, lost } = await watched.stop();
    expect(failures.length).toBeGreaterThan(0);
    expect(lost).toEqual([]);
  });
});

describe("lateness", () => {
  /** A store whose reads return a write only `lateMs` after its answer. */
  async function measure(lateMs: number) {
    let writtenAt = 0;
    return lateness(
      async () => (writtenAt = Date.now()),
      "new",
      async () => (Date.now() - writtenAt < lateMs ? "old" : "new"),
      { quietMs: 60, everyMs: 5 },
    );
  }

  it("is 0 when every read gets the new value", async () => {
    expect(await measure(0)).toBe(0);
  });

  it("is the time of the last read that got the earlier value", async () => {
    const late = await measure(40);
    expect(late).toBeGreaterThan(10);
    expect(late).toBeLessThanOrEqual(40);
  });
});

describe("plantedHeaders", () => {
  it("writes each form as the bytes that a browser sends", () => {
    const forms = plantedHeaders("__Host-x", "v");
    expect(forms.exact).toBe("__Host-x=v");
    expect(Buffer.from(forms["after U+2000"]!, "latin1").toString("utf8")).toBe("\u2000__Host-x=v");
    expect(Buffer.from(forms["after U+00A0"]!, "latin1").toString("utf8")).toBe("\u00a0__Host-x=v");
    expect(forms["in quotes"]).toBe('a="1; __Host-x=v; b="');
    // Node refuses a header with a character above one byte.
    for (const h of Object.values(forms)) expect(new Headers({ cookie: h }).get("cookie")).toBe(h);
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
