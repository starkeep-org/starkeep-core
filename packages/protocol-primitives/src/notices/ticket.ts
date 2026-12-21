/**
 * The notice ticket (STA-353, requirement R19).
 *
 * A device asks the cloud data server for a ticket at
 * `POST /apps/<appId>/push/ticket` ({@link PUSH_TICKET_ROUTE}) and presents it
 * as the MQTT CONNECT password. The account's IoT custom authorizer verifies
 * it and grants the connection exactly the topics it names.
 *
 * The ticket is `base64url(payload) + "." + base64url(HMAC-SHA256(key,
 * base64url(payload)))`, where the payload is JSON of
 * {@link NoticeTicketPayload}. It names channel ids instead of full topics,
 * so a computer with many apps keeps a short password; the authorizer builds
 * the topics from `p`, `lib` and `ch` with `noticeTopic`.
 *
 * The key is per deployment. The cloud data server's program derives it from
 * the delegation signing key, as HMAC-SHA256(pem, {@link TICKET_KEY_LABEL}) in
 * base64url, and passes the string to the broker and the authorizer. The
 * codec uses the string's UTF-8 bytes as the HMAC key.
 */

import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha2";
import { base64UrlDecode, base64UrlEncode, utf8Decode, utf8Encode } from "../encoding/bytes.js";
import { isNoticeChannelId } from "./topics.js";

/** Where a device asks for a ticket, below `/apps/<appId>`. */
export const PUSH_TICKET_ROUTE = "/push/ticket";

/** The label the program derives the ticket key under. */
export const TICKET_KEY_LABEL = "starkeep-push-ticket";

/** The ticket format's version. */
export const TICKET_VERSION = 1;

/** A ticket lives at most this long, and never past the presented credential. */
export const TICKET_LIFETIME_SECONDS = 15 * 60;

/**
 * The authorizer refuses a ticket with less life left than this, because IoT
 * cannot end a connection sooner than 300 seconds after it opens.
 */
export const MIN_TICKET_REMAINING_SECONDS = 300;

/** IoT allows 50 subscriptions per connection; a ticket names at most 49 channels. */
export const MAX_TICKET_CHANNELS = 49;

/** The signed content of a ticket. */
export interface NoticeTicketPayload {
  v: typeof TICKET_VERSION;
  /** The deployment's stack prefix. */
  p: string;
  /** The library id: the member's Cognito `sub`. */
  lib: string;
  /** The channel ids the holder may listen to. */
  ch: string[];
  /** The client id prefix every connection's client id starts with. */
  cid: string;
  /** Expiry, epoch seconds. */
  exp: number;
}

/** What the ticket route answers. */
export interface PushTicketResponse {
  ticket: string;
  /** When the cloud issued the ticket, epoch seconds by the cloud's clock. */
  iat: number;
  /** The ticket's expiry, epoch seconds by the cloud's clock. */
  exp: number;
  /** The channel ids the ticket names. */
  channels: string[];
  /** The account's IoT data endpoint host name. */
  endpoint: string;
  /** The custom authorizer's name, for the CONNECT username. */
  authorizer: string;
  /** The prefix of every client id the ticket admits. */
  clientIdPrefix: string;
}

/**
 * How long a ticket lives from its issue, in milliseconds. The cloud's clock
 * wrote both times, so a device whose own clock is wrong reads the same life.
 * Times that make no life count as {@link TICKET_LIFETIME_SECONDS}, the
 * longest a ticket lives.
 */
export function ticketLifeMs(ticket: Pick<PushTicketResponse, "iat" | "exp">): number {
  const seconds = ticket.exp - ticket.iat;
  return (
    (seconds > 0 && seconds < TICKET_LIFETIME_SECONDS ? seconds : TICKET_LIFETIME_SECONDS) * 1000
  );
}

/**
 * The block that `GET /apps/starkeep-drive/deployment/settings` adds as
 * `push` when the cloud can send notices (R4).
 */
export interface PushSettings {
  v: 1;
  endpoint: string;
  authorizer: string;
  topicPrefix: string;
}

/** A library id without hyphens: IoT's principal id and part of the client id prefix. */
export function compactLibraryId(libraryId: string): string {
  return libraryId.replace(/-/g, "");
}

/** The prefix of every client id a library's ticket admits: `<prefix>-<sub without hyphens>-`. */
export function noticeClientIdPrefix(prefix: string, libraryId: string): string {
  return `${prefix}-${compactLibraryId(libraryId)}-`;
}

/** The MQTT CONNECT username that selects a custom authorizer. */
export function noticeConnectUsername(authorizer: string): string {
  return `?x-amz-customauthorizer-name=${authorizer}`;
}

function keyBytes(key: Uint8Array | string): Uint8Array {
  return typeof key === "string" ? utf8Encode(key) : key;
}

function sign(key: Uint8Array | string, body: string): string {
  return base64UrlEncode(hmac(sha256, keyBytes(key), utf8Encode(body)));
}

/** Signs a ticket payload. */
export function encodeNoticeTicket(payload: NoticeTicketPayload, key: Uint8Array | string): string {
  const body = base64UrlEncode(utf8Encode(JSON.stringify(payload)));
  return `${body}.${sign(key, body)}`;
}

/** Why a ticket was refused. */
export type NoticeTicketRefusal = "malformed" | "signature" | "expired" | "prefix";

/** The result of {@link verifyNoticeTicket}. */
export type NoticeTicketCheck =
  | { ok: true; payload: NoticeTicketPayload }
  | { ok: false; reason: NoticeTicketRefusal };

function equalStrings(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function readPayload(body: string): NoticeTicketPayload | null {
  let value: unknown;
  try {
    value = JSON.parse(utf8Decode(base64UrlDecode(body)));
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (raw.v !== TICKET_VERSION) return null;
  if (typeof raw.p !== "string" || typeof raw.lib !== "string" || typeof raw.cid !== "string") {
    return null;
  }
  if (typeof raw.exp !== "number" || !Number.isFinite(raw.exp)) return null;
  if (!Array.isArray(raw.ch) || raw.ch.length > MAX_TICKET_CHANNELS) return null;
  if (!raw.ch.every((c) => typeof c === "string" && isNoticeChannelId(c))) return null;
  return {
    v: TICKET_VERSION,
    p: raw.p,
    lib: raw.lib,
    ch: raw.ch as string[],
    cid: raw.cid,
    exp: raw.exp,
  };
}

/**
 * The payload of a ticket, read without checking its signature, or null when
 * the ticket is malformed. A device reads its own ticket's prefix, library
 * and channels to build its topics; only the authorizer verifies a ticket.
 */
export function readNoticeTicketPayload(ticket: string): NoticeTicketPayload | null {
  const dot = ticket.indexOf(".");
  if (dot <= 0 || dot !== ticket.lastIndexOf(".")) return null;
  return readPayload(ticket.slice(0, dot));
}

/**
 * Verifies a ticket's signature, its expiry against `nowSeconds` and, when
 * given, its prefix. `minRemainingSeconds` refuses a ticket that ends sooner.
 */
export function verifyNoticeTicket(
  ticket: string,
  key: Uint8Array | string,
  options: { nowSeconds: number; prefix?: string; minRemainingSeconds?: number },
): NoticeTicketCheck {
  const dot = ticket.indexOf(".");
  if (dot <= 0 || dot !== ticket.lastIndexOf(".")) return { ok: false, reason: "malformed" };
  const body = ticket.slice(0, dot);
  const mac = ticket.slice(dot + 1);
  if (!equalStrings(sign(key, body), mac)) return { ok: false, reason: "signature" };
  const payload = readPayload(body);
  if (payload === null) return { ok: false, reason: "malformed" };
  if (options.prefix !== undefined && payload.p !== options.prefix) {
    return { ok: false, reason: "prefix" };
  }
  const remaining = payload.exp - options.nowSeconds;
  if (remaining <= 0 || remaining < (options.minRemainingSeconds ?? 0)) {
    return { ok: false, reason: "expired" };
  }
  return { ok: true, payload };
}
