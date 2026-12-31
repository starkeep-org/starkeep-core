/**
 * The notice ticket route's pieces (STA-353, plan section "D4. The ticket
 * route"): the deployment's push configuration, the settings' `push` block,
 * a computer's requested channels and the signed ticket.
 *
 * `POST /apps/<appId>/push/ticket` answers on the device, mobile and browser
 * branches of `api-handler.ts`, after each branch's own admission, so a
 * request the branch would refuse for an exchange gets the same refusal for
 * a ticket. The route reads no user data and assumes no app role.
 *
 * A cloud without notices answers the route with 404, so a device falls back
 * to today's timer.
 */
import {
  MAX_TICKET_CHANNELS,
  MIN_TICKET_REMAINING_SECONDS,
  TICKET_LIFETIME_SECONDS,
  TICKET_VERSION,
  encodeNoticeTicket,
  isNoticeChannelId,
  noticeClientIdPrefix,
  noticeTopicRoot,
  type PushSettings,
  type PushTicketResponse,
} from "@starkeep/protocol-primitives";
import type { AccountScope, OwnScope } from "./request-scope.js";

/** What the deployment's program set when it can send notices. */
export interface PushConfig {
  prefix: string;
  endpoint: string;
  authorizer: string;
  key: string;
  /** A ticket's longest life, in seconds. */
  lifetimeSeconds: number;
}

/**
 * The deployment's push configuration, or null when it sends no notices. The
 * program sets these only with the bootstrap's `push` capability, never from
 * the operator-written settings (R4, R28).
 */
export function pushConfig(env: NodeJS.ProcessEnv = process.env): PushConfig | null {
  const prefix = env.STARKEEP_STACK_PREFIX ?? env.STACK_PREFIX;
  const endpoint = env.STARKEEP_PUSH_ENDPOINT;
  const authorizer = env.STARKEEP_PUSH_AUTHORIZER;
  const key = env.STARKEEP_PUSH_TICKET_KEY;
  if (!prefix || !endpoint || !authorizer || !key) return null;
  // The tier-3 suite shortens tickets. IoT cannot end a connection sooner
  // than 300 seconds after it opens, which bounds the life from below.
  const asked = Number(env.STARKEEP_PUSH_TICKET_SECONDS);
  const lifetimeSeconds = Number.isFinite(asked)
    ? Math.min(TICKET_LIFETIME_SECONDS, Math.max(MIN_TICKET_REMAINING_SECONDS, Math.floor(asked)))
    : TICKET_LIFETIME_SECONDS;
  return { prefix, endpoint, authorizer, key, lifetimeSeconds };
}

/** The `push` block of `GET /apps/starkeep-drive/deployment/settings`. */
export function pushSettings(config: PushConfig): PushSettings {
  return {
    v: 1,
    endpoint: config.endpoint,
    authorizer: config.authorizer,
    topicPrefix: noticeTopicRoot(config.prefix),
  };
}

/**
 * A computer's requested channels from the body `{ channels: [...] }`, each
 * once, in the computer's order, without ids no topic can carry. Null when
 * the body holds no channel list.
 */
export function requestedChannels(body: Buffer | string): string[] | null {
  let value: unknown;
  try {
    value = JSON.parse(typeof body === "string" ? body : body.toString("utf8"));
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object") return null;
  const channels = (value as { channels?: unknown }).channels;
  if (!Array.isArray(channels)) return null;
  const out: string[] = [];
  for (const channel of channels) {
    if (typeof channel !== "string" || !isNoticeChannelId(channel)) continue;
    if (!out.includes(channel)) out.push(channel);
  }
  return out;
}

/** Why a ticket cannot be issued, or the ticket. */
export type TicketOutcome =
  | { ok: true; answer: PushTicketResponse }
  | { ok: false; status: number; message: string };

/**
 * Signs a ticket for the person's own library naming at most 49 of `channels`. Its `exp`
 * is the earlier of the deployment's ticket life and the presented
 * credential's `exp`, so a ticket never outlives its sign-in. A
 * credential that ends sooner than the authorizer's 300-second floor gets no
 * ticket: the device refreshes its sign-in and asks again.
 */
export function issueTicket(
  config: PushConfig,
  req: {
    scope: OwnScope | AccountScope;
    channels: string[];
    credentialExp: number;
    nowSeconds: number;
  },
): TicketOutcome {
  // The person's own library in both scopes.
  const libraryId = req.scope.personId;
  const exp = Math.min(req.nowSeconds + config.lifetimeSeconds, req.credentialExp);
  if (exp - req.nowSeconds < MIN_TICKET_REMAINING_SECONDS) {
    return {
      ok: false,
      status: 401,
      message: "The sign-in ends in under five minutes; refresh it and ask again",
    };
  }
  const channels = req.channels.slice(0, MAX_TICKET_CHANNELS);
  const clientIdPrefix = noticeClientIdPrefix(config.prefix, libraryId);
  const ticket = encodeNoticeTicket(
    {
      v: TICKET_VERSION,
      p: config.prefix,
      lib: libraryId,
      ch: channels,
      cid: clientIdPrefix,
      exp,
    },
    config.key,
  );
  return {
    ok: true,
    answer: {
      ticket,
      iat: req.nowSeconds,
      exp,
      channels,
      endpoint: config.endpoint,
      authorizer: config.authorizer,
      clientIdPrefix,
    },
  };
}
