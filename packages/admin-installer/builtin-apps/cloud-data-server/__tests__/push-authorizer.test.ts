/**
 * The notice authorizer (STA-353): the IoT Core custom authorizer that admits
 * a device's notice connection on a ticket from the ticket route.
 *
 * - ACCESS-415: the policy grants Subscribe and Receive on the ticket's own
 *   library and channels, under this deployment's prefix, and nothing else.
 * - ACCESS-416: an altered, foreign, expired or nearly expired ticket, or one
 *   for another prefix, gets no connection.
 * - ACCESS-417: the policy never grants Publish.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DRIVE_CHANNEL_ID,
  MAX_TICKET_CHANNELS,
  base64Encode,
  encodeNoticeTicket,
  noticeClientIdPrefix,
  noticeConnectUsername,
  utf8Encode,
  type NoticeTicketPayload,
} from "@starkeep/protocol-primitives";
import { handler, type PushAuthorizerResponse } from "../src/push-authorizer.js";

const KEY = "push-ticket-key";
const PREFIX = "sktest";
const ACCOUNT = "111122223333";
const REGION = "us-west-2";
const SUB = "6b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8";
const NOW = 1_800_000_000;
const saved = { ...process.env };

function payload(overrides: Partial<NoticeTicketPayload> = {}): NoticeTicketPayload {
  return {
    v: 1,
    p: PREFIX,
    lib: SUB,
    ch: [DRIVE_CHANNEL_ID, "notes"],
    cid: noticeClientIdPrefix(PREFIX, SUB),
    exp: NOW + 900,
    ...overrides,
  };
}

/** IoT Core passes the MQTT password base64-encoded (plan, probe P2 run A). */
function event(ticket: string, encode = true) {
  return {
    token: "",
    signatureVerified: false,
    protocols: ["mqtt"],
    protocolData: {
      mqtt: {
        username: noticeConnectUsername(`${PREFIX}-push`),
        password: encode ? base64Encode(utf8Encode(ticket)) : ticket,
        clientId: `${noticeClientIdPrefix(PREFIX, SUB)}0123456789abcdef`,
      },
    },
    connectionMetadata: { id: "conn-1" },
  };
}

interface Statement {
  Effect: string;
  Action: string | string[];
  Resource: string | string[];
}

function statements(res: PushAuthorizerResponse): Statement[] {
  return res.policyDocuments.flatMap(
    (doc) => (JSON.parse(doc) as { Statement: Statement[] }).Statement,
  );
}

function resourcesFor(res: PushAuthorizerResponse, action: string): string[] {
  return statements(res)
    .filter((s) => s.Effect === "Allow" && [s.Action].flat().includes(action))
    .flatMap((s) => [s.Resource].flat());
}

const arn = (rest: string) => `arn:aws:iot:${REGION}:${ACCOUNT}:${rest}`;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW * 1000);
  process.env.STARKEEP_PUSH_TICKET_KEY = KEY;
  process.env.STARKEEP_STACK_PREFIX = PREFIX;
  process.env.STARKEEP_AWS_ACCOUNT_ID = ACCOUNT;
  process.env.AWS_REGION = REGION;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  process.env = { ...saved };
});

describe("the notice authorizer admits a valid ticket", () => {
  it("names the library as the principal and ends the connection with the ticket", async () => {
    const res = await handler(event(encodeNoticeTicket(payload(), KEY)));
    expect(res).toMatchObject({
      isAuthenticated: true,
      principalId: "6b1c2d3e4f504a618b7293a4b5c6d7e8",
      disconnectAfterInSeconds: 900,
      refreshAfterInSeconds: 900,
    });
    expect(res.principalId).toMatch(/^[a-zA-Z0-9]{1,128}$/);
  });

  it("grants Connect on the ticket's client id prefix only (ACCESS-415)", async () => {
    const res = await handler(event(encodeNoticeTicket(payload(), KEY)));
    expect(resourcesFor(res, "iot:Connect")).toEqual([
      arn(`client/${noticeClientIdPrefix(PREFIX, SUB)}*`),
    ]);
  });

  it("grants Subscribe on each channel's exact topic and Receive on the library's channels (ACCESS-415)", async () => {
    const res = await handler(event(encodeNoticeTicket(payload(), KEY)));
    expect(resourcesFor(res, "iot:Subscribe").sort()).toEqual(
      [
        arn(`topicfilter/starkeep/${PREFIX}/lib/${SUB}/ch/starkeep-drive`),
        arn(`topicfilter/starkeep/${PREFIX}/lib/${SUB}/ch/notes`),
      ].sort(),
    );
    expect(resourcesFor(res, "iot:Receive")).toEqual([
      arn(`topic/starkeep/${PREFIX}/lib/${SUB}/ch/*`),
    ]);
  });

  // A client that resumes a session keeps its earlier subscriptions, so Receive decides alone.
  it("lets a ticket receive common data's notices only when it names Drive's channel (ACCESS-531)", async () => {
    const topic = (channel: string) => arn(`topic/starkeep/${PREFIX}/lib/${SUB}/ch/${channel}`);
    /** AWS IoT's rule: a Deny wins over an Allow, and `*` stands for any text. */
    const mayReceive = async (ch: string[], channel: string) => {
      const res = await handler(event(encodeNoticeTicket(payload({ ch }), KEY)));
      const effects = statements(res)
        .filter((s) => [s.Action].flat().includes("iot:Receive"))
        .filter((s) =>
          [s.Resource]
            .flat()
            .some((r) =>
              r.endsWith("*") ? topic(channel).startsWith(r.slice(0, -1)) : r === topic(channel),
            ),
        )
        .map((s) => s.Effect);
      return effects.includes("Allow") && !effects.includes("Deny");
    };
    expect(await mayReceive(["notes"], DRIVE_CHANNEL_ID)).toBe(false);
    expect(await mayReceive([], DRIVE_CHANNEL_ID)).toBe(false);
    expect(await mayReceive(["notes"], "notes")).toBe(true);
    expect(await mayReceive([DRIVE_CHANNEL_ID, "notes"], DRIVE_CHANNEL_ID)).toBe(true);
    expect(await mayReceive([DRIVE_CHANNEL_ID, "notes"], "notes")).toBe(true);
  });

  it("never grants Publish, a wildcard action or a wildcard resource (ACCESS-417)", async () => {
    const res = await handler(event(encodeNoticeTicket(payload(), KEY)));
    const all = statements(res);
    expect(all.every((s) => s.Effect === "Allow")).toBe(true);
    const actions = all.flatMap((s) => [s.Action].flat());
    expect([...new Set(actions)].sort()).toEqual(["iot:Connect", "iot:Receive", "iot:Subscribe"]);
    for (const resource of all.flatMap((s) => [s.Resource].flat())) {
      expect(resource.startsWith(arn(""))).toBe(true);
      expect(resource).not.toContain("starkeep/sktest/lib/*");
    }
  });

  it("fits 49 channels at the longest prefix and region into IoT's document limits", async () => {
    process.env.AWS_REGION = "ap-southeast-2";
    const prefix = "x".repeat(16);
    process.env.STARKEEP_STACK_PREFIX = prefix;
    const channels = Array.from(
      { length: MAX_TICKET_CHANNELS },
      (_, i) => `app-${String(i).padStart(2, "0")}-${"a".repeat(33)}`,
    );
    const res = await handler(
      event(
        encodeNoticeTicket(
          payload({ p: prefix, ch: channels, cid: noticeClientIdPrefix(prefix, SUB) }),
          KEY,
        ),
      ),
    );
    expect(res.isAuthenticated).toBe(true);
    expect(res.policyDocuments.length).toBeLessThanOrEqual(10);
    for (const doc of res.policyDocuments) expect(doc.length).toBeLessThanOrEqual(2048);
    expect(resourcesFor(res, "iot:Subscribe")).toHaveLength(49);
  });

  it("ends the connection at the ticket's end when less than fifteen minutes remain", async () => {
    const res = await handler(event(encodeNoticeTicket(payload({ exp: NOW + 400 }), KEY)));
    expect(res).toMatchObject({
      isAuthenticated: true,
      disconnectAfterInSeconds: 400,
      refreshAfterInSeconds: 400,
    });
  });
});

describe("the notice authorizer refuses (ACCESS-416)", () => {
  function altered(): string {
    const ticket = encodeNoticeTicket(payload(), KEY);
    const last = ticket.at(-1) === "A" ? "B" : "A";
    return ticket.slice(0, -1) + last;
  }

  it.each([
    ["an altered ticket", () => altered()],
    ["a ticket under a foreign key", () => encodeNoticeTicket(payload(), "other-deployment")],
    ["an expired ticket", () => encodeNoticeTicket(payload({ exp: NOW - 1 }), KEY)],
    [
      "a ticket with 299 seconds left, under IoT's 300-second floor",
      () => encodeNoticeTicket(payload({ exp: NOW + 299 }), KEY),
    ],
    ["a ticket for another prefix", () => encodeNoticeTicket(payload({ p: "sktest95" }), KEY)],
    [
      "a ticket whose client id prefix names another library",
      () => encodeNoticeTicket(payload({ cid: noticeClientIdPrefix(PREFIX, "0000-ffff") }), KEY),
    ],
    ["no ticket at all", () => ""],
    ["a password that is not a ticket", () => "hunter2"],
  ])("%s", async (_name, ticket) => {
    const res = await handler(event(ticket()));
    expect(res).toEqual({
      isAuthenticated: false,
      principalId: "refused",
      disconnectAfterInSeconds: 300,
      refreshAfterInSeconds: 300,
      policyDocuments: [],
    });
  });

  it("refuses everything when the deployment has no ticket key", async () => {
    delete process.env.STARKEEP_PUSH_TICKET_KEY;
    const res = await handler(event(encodeNoticeTicket(payload(), KEY)));
    expect(res.isAuthenticated).toBe(false);
  });

  it("refuses a malformed event without throwing", async () => {
    const res = await handler({} as never);
    expect(res.isAuthenticated).toBe(false);
  });
});
