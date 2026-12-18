/**
 * Where change notices travel (STA-353).
 *
 * The cloud data server publishes a change notice to one MQTT topic per
 * library and channel:
 *
 *     starkeep/<prefix>/lib/<libraryId>/ch/<channelAppId>
 *
 * `<prefix>` is the deployment's stack prefix, so several deployments share
 * one account's IoT endpoint without hearing each other. `<libraryId>` is the
 * member's Cognito `sub` today. `<channelAppId>` is {@link DRIVE_CHANNEL_ID}
 * for common data or the app id for the app's own data.
 *
 * MQTT gives `/` a meaning in topics, and `+` and `#` a meaning in filters, so
 * every part must match a pattern that holds none of the three. The builders
 * throw on any other value, which keeps a hostile id from widening a grant.
 */

/** The channel of common data: Drive's app id. */
export const DRIVE_CHANNEL_ID = "starkeep-drive";

/** A stack prefix, as the bootstrap template allows it. */
const PREFIX_RE = /^[a-z][a-z0-9-]*$/;

/** A library id: a Cognito `sub` today, letters, digits and hyphens. */
const LIBRARY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

/** A channel id: an app id as the cloud installer accepts it. */
const CHANNEL_ID_RE = /^[a-z0-9][a-z0-9._-]*$/;

/** True when `id` can name a channel in a topic. */
export function isNoticeChannelId(id: string): boolean {
  return CHANNEL_ID_RE.test(id);
}

function check(kind: string, value: string, re: RegExp): void {
  if (!re.test(value)) {
    throw new Error(`notice topic: ${kind} ${JSON.stringify(value)} must match ${re}`);
  }
}

/** The topic root of one deployment, `starkeep/<prefix>`. */
export function noticeTopicRoot(prefix: string): string {
  check("prefix", prefix, PREFIX_RE);
  return `starkeep/${prefix}`;
}

/** The topic of one library's channel. */
export function noticeTopic(prefix: string, libraryId: string, channelId: string): string {
  check("library id", libraryId, LIBRARY_ID_RE);
  check("channel id", channelId, CHANNEL_ID_RE);
  return `${noticeTopicRoot(prefix)}/lib/${libraryId}/ch/${channelId}`;
}

/** The filter that covers every channel of one library, `.../lib/<id>/ch/*` in IAM terms. */
export function noticeLibraryTopicPrefix(prefix: string, libraryId: string): string {
  check("library id", libraryId, LIBRARY_ID_RE);
  return `${noticeTopicRoot(prefix)}/lib/${libraryId}/ch/`;
}

/**
 * The channel id of a topic within one deployment and library, or null when
 * the topic belongs elsewhere.
 */
export function noticeChannelOfTopic(
  prefix: string,
  libraryId: string,
  topic: string,
): string | null {
  const head = noticeLibraryTopicPrefix(prefix, libraryId);
  if (!topic.startsWith(head)) return null;
  const channel = topic.slice(head.length);
  return CHANNEL_ID_RE.test(channel) ? channel : null;
}
