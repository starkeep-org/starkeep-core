/**
 * The ID of a group in app shared data. Your app's server and its page both use
 * this file, so it imports nothing.
 */

/** The form that the cloud takes, as `GROUP_ID_PATTERN` of the protocol states it. */
const GROUP_ID = /^set-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * An ID that no group has yet. A page can make it too, and show the new group
 * before the server has created it.
 */
export const newGroupId = (): string => `set-${crypto.randomUUID()}`;

/** Whether a text has the form of a group's ID. It does not say that the group exists. */
export const isGroupId = (text: unknown): text is string =>
  typeof text === "string" && GROUP_ID.test(text);
