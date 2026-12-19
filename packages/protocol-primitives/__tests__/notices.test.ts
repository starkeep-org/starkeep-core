/**
 * Change notices (STA-353): topics, the notice body, the ticket codec and the
 * reconnect timing.
 */

import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DRIVE_CHANNEL_ID,
  MAX_TICKET_CHANNELS,
  MIN_TICKET_REMAINING_SECONDS,
  NOTICE_TIMING,
  TICKET_KEY_LABEL,
  base64UrlDecode,
  base64UrlEncode,
  buildChangeNotice,
  encodeChangeNotice,
  encodeNoticeTicket,
  noticeChannelOfTopic,
  noticeClientIdPrefix,
  noticeConnectUsername,
  noticeLibraryTopicPrefix,
  noticeTopic,
  noticeTopicRoot,
  parseChangeNotice,
  readNoticeTicketPayload,
  reconnectDelayMs,
  renewalLeadMs,
  startupDelayMs,
  utf8Decode,
  utf8Encode,
  verifyNoticeTicket,
  type NoticeTicketPayload,
} from "../src/index.js";

const SUB = "6b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8";

describe("notice topics", () => {
  it("builds the topic of a library's channel", () => {
    expect(noticeTopic("sktest", SUB, DRIVE_CHANNEL_ID)).toBe(
      `starkeep/sktest/lib/${SUB}/ch/starkeep-drive`,
    );
    expect(noticeTopic("sktest", SUB, "photos.app")).toBe(
      `starkeep/sktest/lib/${SUB}/ch/photos.app`,
    );
    expect(noticeTopicRoot("sktest")).toBe("starkeep/sktest");
    expect(noticeLibraryTopicPrefix("sktest", SUB)).toBe(`starkeep/sktest/lib/${SUB}/ch/`);
  });

  it.each([
    ["prefix", ["a/b", SUB, "drive"]],
    ["prefix", ["Upper", SUB, "drive"]],
    ["library", ["sktest", "a/b", "drive"]],
    ["library", ["sktest", "+", "drive"]],
    ["library", ["sktest", "#", "drive"]],
    ["library", ["sktest", "", "drive"]],
    ["channel", ["sktest", SUB, "a/b"]],
    ["channel", ["sktest", SUB, "+"]],
    ["channel", ["sktest", SUB, "#"]],
    ["channel", ["sktest", SUB, ""]],
    ["channel", ["sktest", SUB, "-lead"]],
  ] as const)("refuses an illegal %s id: %j", (_kind, [prefix, lib, ch]) => {
    expect(() => noticeTopic(prefix, lib, ch)).toThrow(/notice topic/);
  });

  it("reads the channel of a topic only within its prefix and library", () => {
    const topic = noticeTopic("sktest", SUB, "notes");
    expect(noticeChannelOfTopic("sktest", SUB, topic)).toBe("notes");
    expect(noticeChannelOfTopic("other", SUB, topic)).toBeNull();
    expect(noticeChannelOfTopic("sktest", "0000", topic)).toBeNull();
    expect(noticeChannelOfTopic("sktest", SUB, `${topic}/extra`)).toBeNull();
  });
});

describe("change notice body", () => {
  it("holds exactly the four fields of R1", () => {
    const notice = buildChangeNotice("rows", "0001:0002:node", "node-a");
    const sent = JSON.parse(utf8Decode(encodeChangeNotice(notice))) as Record<string, unknown>;
    expect(Object.keys(sent).sort()).toEqual(["hlc", "kind", "origin", "v"]);
    expect(sent).toEqual({ v: 1, kind: "rows", hlc: "0001:0002:node", origin: "node-a" });
  });

  it("drops a field that a caller smuggles into the notice", () => {
    const notice = { ...buildChangeNotice("bytes", null, null), key: "secret.jpg" };
    const sent = JSON.parse(utf8Decode(encodeChangeNotice(notice))) as Record<string, unknown>;
    expect(sent).toEqual({ v: 1, kind: "bytes", hlc: null, origin: null });
  });

  it("reads a notice of an unknown version and ignores extra fields", () => {
    expect(
      parseChangeNotice(JSON.stringify({ v: 7, kind: "rows", hlc: "h", origin: null, more: 1 })),
    ).toEqual({ v: 7, kind: "rows", hlc: "h", origin: null });
  });

  it.each([["not json"], ["[1,2]"], ["null"], ["42"], ['{"kind":"teleport","v":"x"}']])(
    "reads a malformed body %j as a notice with null fields, never an error",
    (body) => {
      expect(parseChangeNotice(utf8Encode(body))).toEqual({
        v: null,
        kind: null,
        hlc: null,
        origin: null,
      });
    },
  );
});

describe("notice ticket", () => {
  const KEY = "ticket-key";
  const NOW = 1_800_000_000;
  const payload: NoticeTicketPayload = {
    v: 1,
    p: "sktest",
    lib: SUB,
    ch: [DRIVE_CHANNEL_ID, "notes"],
    cid: noticeClientIdPrefix("sktest", SUB),
    exp: NOW + 900,
  };

  it("round-trips a signed payload", () => {
    const ticket = encodeNoticeTicket(payload, KEY);
    expect(verifyNoticeTicket(ticket, KEY, { nowSeconds: NOW, prefix: "sktest" })).toEqual({
      ok: true,
      payload,
    });
  });

  it("signs base64url(payload) with HMAC-SHA256 under the key's UTF-8 bytes", () => {
    const [body, mac] = encodeNoticeTicket(payload, KEY).split(".");
    expect(mac).toBe(createHmac("sha256", KEY).update(body!).digest("base64url"));
    expect(JSON.parse(utf8Decode(base64UrlDecode(body!)))).toEqual(payload);
  });

  it("refuses a flipped bit in the payload or the signature", () => {
    const ticket = encodeNoticeTicket(payload, KEY);
    const [body, mac] = ticket.split(".");
    const bytes = base64UrlDecode(body!);
    bytes[5] = bytes[5]! ^ 1;
    const altered = `${base64UrlEncode(bytes)}.${mac}`;
    expect(verifyNoticeTicket(altered, KEY, { nowSeconds: NOW })).toEqual({
      ok: false,
      reason: "signature",
    });
    const macBytes = base64UrlDecode(mac!);
    macBytes[0] = macBytes[0]! ^ 1;
    expect(
      verifyNoticeTicket(`${body}.${base64UrlEncode(macBytes)}`, KEY, { nowSeconds: NOW }),
    ).toEqual({ ok: false, reason: "signature" });
  });

  it("refuses a ticket signed under a foreign key", () => {
    const ticket = encodeNoticeTicket(payload, "another-deployment");
    expect(verifyNoticeTicket(ticket, KEY, { nowSeconds: NOW })).toEqual({
      ok: false,
      reason: "signature",
    });
  });

  it("refuses an expired ticket and one with too little life left", () => {
    const ticket = encodeNoticeTicket(payload, KEY);
    expect(verifyNoticeTicket(ticket, KEY, { nowSeconds: NOW + 900 }).ok).toBe(false);
    expect(
      verifyNoticeTicket(ticket, KEY, {
        nowSeconds: NOW + 900 - (MIN_TICKET_REMAINING_SECONDS - 1),
        minRemainingSeconds: MIN_TICKET_REMAINING_SECONDS,
      }),
    ).toEqual({ ok: false, reason: "expired" });
    expect(
      verifyNoticeTicket(ticket, KEY, {
        nowSeconds: NOW + 900 - MIN_TICKET_REMAINING_SECONDS,
        minRemainingSeconds: MIN_TICKET_REMAINING_SECONDS,
      }).ok,
    ).toBe(true);
  });

  it("refuses another deployment's prefix", () => {
    const ticket = encodeNoticeTicket(payload, KEY);
    expect(verifyNoticeTicket(ticket, KEY, { nowSeconds: NOW, prefix: "sktest95" })).toEqual({
      ok: false,
      reason: "prefix",
    });
  });

  it.each([["no-dot"], ["a.b.c"], [".sig"]])("refuses the malformed ticket %j", (ticket) => {
    expect(verifyNoticeTicket(ticket, KEY, { nowSeconds: NOW })).toEqual({
      ok: false,
      reason: "malformed",
    });
  });

  it("refuses a signed payload with an illegal channel or too many channels", () => {
    const illegal = encodeNoticeTicket({ ...payload, ch: ["a/#"] }, KEY);
    expect(verifyNoticeTicket(illegal, KEY, { nowSeconds: NOW }).ok).toBe(false);
    const many = Array.from({ length: MAX_TICKET_CHANNELS + 1 }, (_, i) => `app${i}`);
    const tooMany = encodeNoticeTicket({ ...payload, ch: many }, KEY);
    expect(verifyNoticeTicket(tooMany, KEY, { nowSeconds: NOW }).ok).toBe(false);
  });

  it("lets the holder read its own ticket's prefix, library and channels without the key", () => {
    // A device builds its topics from its ticket; the authorizer alone verifies it.
    expect(readNoticeTicketPayload(encodeNoticeTicket(payload, KEY))).toEqual(payload);
    expect(readNoticeTicketPayload("no-dot")).toBeNull();
    expect(readNoticeTicketPayload(`${base64UrlEncode(utf8Encode("{}"))}.sig`)).toBeNull();
  });

  it("names the client id prefix and the CONNECT username", () => {
    expect(noticeClientIdPrefix("sktest", SUB)).toBe("sktest-6b1c2d3e4f504a618b7293a4b5c6d7e8-");
    expect(noticeConnectUsername("sktest-push")).toBe("?x-amz-customauthorizer-name=sktest-push");
    expect(TICKET_KEY_LABEL).toBe("starkeep-push-ticket");
  });
});

describe("notice timing", () => {
  it("waits up to 10 s before the first ticket", () => {
    expect(startupDelayMs(() => 0)).toBe(0);
    expect(startupDelayMs(() => 0.999999)).toBeLessThan(10_000);
  });

  it("waits up to 30 s before the first reconnect, then doubles that window up to 5 minutes (R14)", () => {
    expect(reconnectDelayMs(0, () => 0.999999)).toBeLessThan(30_000);
    expect(reconnectDelayMs(0, () => 0.999999)).toBeGreaterThan(29_000);
    expect(reconnectDelayMs(1, () => 0.999999)).toBeLessThan(60_000);
    expect(reconnectDelayMs(1, () => 0.999999)).toBeGreaterThan(59_000);
    expect(reconnectDelayMs(2, () => 0.5)).toBe(60_000);
    expect(reconnectDelayMs(3, () => 0.5)).toBe(120_000);
    for (const attempt of [4, 5, 9, 20, 1000]) {
      expect(reconnectDelayMs(attempt, () => 0.999999)).toBeLessThan(NOTICE_TIMING.reconnectCapMs);
      expect(reconnectDelayMs(attempt, () => 0.999999)).toBeGreaterThan(299_000);
    }
    expect(reconnectDelayMs(5, () => 0)).toBe(0);
  });

  it("never narrows the reconnect window from one attempt to the next (R14)", () => {
    let previous = 0;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const ceiling = reconnectDelayMs(attempt, () => 0.999999);
      expect(ceiling).toBeGreaterThanOrEqual(previous);
      previous = ceiling;
    }
  });

  it("starts a renewal 60 to 180 s before the ticket ends", () => {
    expect(renewalLeadMs(() => 0)).toBe(60_000);
    expect(renewalLeadMs(() => 0.999999)).toBeLessThan(180_000);
    expect(renewalLeadMs(() => 0.999999)).toBeGreaterThan(179_000);
  });
});
