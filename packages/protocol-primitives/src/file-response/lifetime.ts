/**
 * The lifetime of a file link from a `file-url` or `file-urls` route.
 *
 * A file link works for anyone who holds it, so it must expire. The routes
 * take the lifetime an app asks for and clamp it to between a minute and six
 * hours, the bound the cloud's `content-url` route already used. A request
 * that names no lifetime, or names no number, gets an hour.
 */

export const FILE_URL_DEFAULT_LIFETIME_SECONDS = 60 * 60;
export const FILE_URL_MIN_LIFETIME_SECONDS = 60;
export const FILE_URL_MAX_LIFETIME_SECONDS = 6 * 60 * 60;

/**
 * The lifetime in seconds a file link gets for the asked value: a number from
 * a JSON body, or a string from a query parameter.
 */
export function fileUrlLifetime(requested: unknown): number {
  const asked =
    typeof requested === "number"
      ? requested
      : typeof requested === "string"
        ? parseInt(requested, 10)
        : NaN;
  const seconds = Number.isFinite(asked) && asked !== 0 ? asked : FILE_URL_DEFAULT_LIFETIME_SECONDS;
  return Math.floor(
    Math.min(Math.max(seconds, FILE_URL_MIN_LIFETIME_SECONDS), FILE_URL_MAX_LIFETIME_SECONDS),
  );
}
