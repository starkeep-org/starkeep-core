/**
 * The code of the app's server for a session that nobody can check now, as in an outage of
 * the sign-in service. The server itself answers, so a person can still sign out. The
 * server and the browser both use this file, so it imports nothing.
 */
export const SESSION_UNKNOWN = "SESSION_UNKNOWN";
