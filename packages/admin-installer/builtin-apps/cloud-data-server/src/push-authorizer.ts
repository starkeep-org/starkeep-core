/**
 * The notice authorizer (STA-353): the AWS IoT Core custom authorizer
 * `<prefix>-push`, which admits a device's change-notice connection.
 *
 * A device connects to the account's IoT endpoint with the username
 * `?x-amz-customauthorizer-name=<prefix>-push` and a notice ticket from
 * `POST /apps/<appId>/push/ticket` as its password. IoT Core invokes this
 * function on every such CONNECT, with the password base64-encoded.
 *
 * The function verifies only the ticket's HMAC, its prefix and its expiry,
 * with the key from its environment. It calls neither Cognito, SSM nor the
 * database. The ticket route already ran the branch's admission, so a
 * ticket names only channels its holder may sync.
 *
 * The answer grants:
 *
 * - `iot:Connect` on client ids that start with the ticket's prefix,
 *   `<prefix>-<sub without hyphens>-`;
 * - `iot:Subscribe` on each channel's exact topic filter, because IoT closes
 *   the whole connection on one ungranted filter, so a device subscribes only
 *   to the channels its ticket names;
 * - `iot:Receive` on the library's channel topics, without Drive's when the
 *   ticket leaves Drive's channel out. A client that resumes an MQTT session
 *   keeps its earlier subscriptions, and `iot:Subscribe` judges only new ones.
 *   A notice on Drive's topic tells when common data changed.
 *
 * It never grants `iot:Publish`: devices never send notices (ACCESS-417).
 *
 * The connection ends when the ticket does: `disconnectAfterInSeconds` is the
 * ticket's remaining life, and `refreshAfterInSeconds` the same, so IoT runs
 * no refresh invocation. IoT cannot end a connection sooner than 300 seconds
 * after it opens, so the function refuses a ticket with less life left, and
 * no connection outlives its ticket (ACCESS-420).
 *
 * Anyone who knows the endpoint and the authorizer's name can invoke this
 * function, because token signing is off. Each invocation only verifies an
 * HMAC, but a flood of bogus connects takes Lambda concurrency from the broker.
 *
 * It never throws: a thrown authorizer reads as an outage to every device.
 */
import {
  DRIVE_CHANNEL_ID,
  MIN_TICKET_REMAINING_SECONDS,
  base64Decode,
  compactLibraryId,
  noticeClientIdPrefix,
  noticeLibraryTopicPrefix,
  noticeTopic,
  utf8Decode,
  verifyNoticeTicket,
  type NoticeTicketPayload,
} from "@starkeep/protocol-primitives";

/** The part of IoT Core's custom authorizer event this function reads. */
export interface PushAuthorizerEvent {
  protocolData?: { mqtt?: { username?: string; password?: string; clientId?: string } };
}

/** IoT Core's custom authorizer answer. */
export interface PushAuthorizerResponse {
  isAuthenticated: boolean;
  principalId: string;
  disconnectAfterInSeconds: number;
  refreshAfterInSeconds: number;
  policyDocuments: string[];
}

/** IoT Core's limits on an authorizer's answer. */
const MAX_DOCUMENT_LENGTH = 2048;
const MAX_DOCUMENTS = 10;

const REFUSED: PushAuthorizerResponse = {
  isAuthenticated: false,
  principalId: "refused",
  disconnectAfterInSeconds: MIN_TICKET_REMAINING_SECONDS,
  refreshAfterInSeconds: MIN_TICKET_REMAINING_SECONDS,
  policyDocuments: [],
};

function refuse(reason: string): PushAuthorizerResponse {
  console.log(JSON.stringify({ event: "push-auth-refused", reason }));
  return { ...REFUSED, policyDocuments: [] };
}

function documentOf(statements: object[]): string {
  return JSON.stringify({ Version: "2012-10-17", Statement: statements });
}

/**
 * The policy documents for a verified ticket: Connect and Receive in the
 * first, and the Subscribe filters packed into as few documents as IoT's
 * 2,048-character limit allows. Null when they do not fit IoT's limits.
 */
export function noticePolicyDocuments(
  ticket: NoticeTicketPayload,
  region: string,
  accountId: string,
): string[] | null {
  const arn = (rest: string) => `arn:aws:iot:${region}:${accountId}:${rest}`;
  const documents = [
    documentOf([
      { Effect: "Allow", Action: "iot:Connect", Resource: arn(`client/${ticket.cid}*`) },
      {
        Effect: "Allow",
        Action: "iot:Receive",
        Resource: arn(`topic/${noticeLibraryTopicPrefix(ticket.p, ticket.lib)}*`),
      },
      ...(ticket.ch.includes(DRIVE_CHANNEL_ID)
        ? []
        : [
            {
              Effect: "Deny",
              Action: "iot:Receive",
              Resource: arn(`topic/${noticeTopic(ticket.p, ticket.lib, DRIVE_CHANNEL_ID)}`),
            },
          ]),
    ]),
  ];
  const subscribe = (resources: string[]) =>
    documentOf([{ Effect: "Allow", Action: "iot:Subscribe", Resource: resources }]);
  let batch: string[] = [];
  for (const channel of ticket.ch) {
    const resource = arn(`topicfilter/${noticeTopic(ticket.p, ticket.lib, channel)}`);
    if (batch.length > 0 && subscribe([...batch, resource]).length > MAX_DOCUMENT_LENGTH) {
      documents.push(subscribe(batch));
      batch = [];
    }
    batch.push(resource);
  }
  if (batch.length > 0) documents.push(subscribe(batch));
  const fits =
    documents.length <= MAX_DOCUMENTS && documents.every((d) => d.length <= MAX_DOCUMENT_LENGTH);
  return fits ? documents : null;
}

export async function handler(event: PushAuthorizerEvent): Promise<PushAuthorizerResponse> {
  try {
    const key = process.env.STARKEEP_PUSH_TICKET_KEY;
    const prefix = process.env.STARKEEP_STACK_PREFIX;
    const accountId = process.env.STARKEEP_AWS_ACCOUNT_ID;
    const region = process.env.AWS_REGION;
    if (!key || !prefix || !accountId || !region) return refuse("not-configured");

    const encoded = event?.protocolData?.mqtt?.password;
    if (!encoded) return refuse("no-password");
    let ticket: string;
    try {
      ticket = utf8Decode(base64Decode(encoded));
    } catch {
      return refuse("malformed");
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    const check = verifyNoticeTicket(ticket, key, {
      nowSeconds,
      prefix,
      minRemainingSeconds: MIN_TICKET_REMAINING_SECONDS,
    });
    if (!check.ok) return refuse(check.reason);
    const payload = check.payload;
    if (payload.cid !== noticeClientIdPrefix(payload.p, payload.lib)) return refuse("client-id");

    const policyDocuments = noticePolicyDocuments(payload, region, accountId);
    if (policyDocuments === null) return refuse("policy-size");
    const remaining = payload.exp - nowSeconds;
    return {
      isAuthenticated: true,
      principalId: compactLibraryId(payload.lib),
      disconnectAfterInSeconds: remaining,
      refreshAfterInSeconds: remaining,
      policyDocuments,
    };
  } catch (err) {
    console.error("[push-authorizer] unexpected failure:", err);
    return { ...REFUSED, policyDocuments: [] };
  }
}
