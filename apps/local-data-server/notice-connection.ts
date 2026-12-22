/**
 * The cloud side of a computer's notice connection (STA-353).
 *
 * The connection itself, `NoticeConnection`, lives in protocol-primitives,
 * because a browser copy's worker runs it too. A computer gives it this
 * client, which reads the cloud's offer from the deployment settings and asks
 * the ticket route for a ticket naming the computer's channels, with an ID
 * token that keeps at least ten minutes of life while the pool answers.
 */
import {
  DEPLOYMENT_SETTINGS_ROUTE,
  PUSH_TICKET_ROUTE,
  type NoticeConnectionOptions,
  type PushSettings,
  type PushTicketResponse,
} from "@starkeep/protocol-primitives";

/**
 * The life a computer's ID token keeps when it asks for a ticket. A ticket
 * ends with the token it came from, and the ticket route refuses a token
 * with under five minutes left, so the computer refreshes a token below this
 * first, and each ticket lasts ten to fifteen minutes. While the pool does not
 * answer, the token has less life: the ticket is shorter, or the route refuses
 * and the connection backs off.
 */
export const TICKET_TOKEN_MIN_REMAINING_MS = 10 * 60_000;

/** A failed answer of the cloud, with its status. */
export class NoticeRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The cloud side of a computer's notice connection, over the Drive channel:
 * the settings' `push` block and the ticket route. `fetch` adds the ID token
 * to every request under `channelUrl`; `ensureFreshToken` refreshes a token
 * with under {@link TICKET_TOKEN_MIN_REMAINING_MS} left before a ticket
 * request.
 */
export function noticeCloudClient(options: {
  channelUrl: string;
  fetch: typeof globalThis.fetch;
  ensureFreshToken: () => Promise<void>;
  timeoutMs?: number;
}): Pick<NoticeConnectionOptions, "readPushSettings" | "requestTicket"> {
  const timeout = () => AbortSignal.timeout(options.timeoutMs ?? 10_000);
  return {
    async readPushSettings() {
      const res = await options.fetch(`${options.channelUrl}${DEPLOYMENT_SETTINGS_ROUTE}`, {
        method: "GET",
        signal: timeout(),
      });
      if (!res.ok) {
        throw new NoticeRequestError(res.status, `the settings answered ${res.status}`);
      }
      const body = (await res.json()) as { push?: PushSettings };
      return body.push && body.push.v === 1 ? body.push : null;
    },
    async requestTicket(channels) {
      await options.ensureFreshToken();
      const res = await options.fetch(`${options.channelUrl}${PUSH_TICKET_ROUTE}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channels }),
        signal: timeout(),
      });
      if (res.status === 404) return null;
      if (!res.ok) {
        throw new NoticeRequestError(res.status, `the ticket route answered ${res.status}`);
      }
      return (await res.json()) as PushTicketResponse;
    },
  };
}
