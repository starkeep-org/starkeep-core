/**
 * The time a device signs its requests with.
 *
 * The cloud refuses a signed time more than five minutes from its own, and a
 * device's clock may be wrong by any amount. The cloud's refusal names the
 * cloud's time in its `Date` header, so the device signs the refused request
 * once more with that time, and keeps the correction for later requests.
 *
 * The cloud's check stays the only judge of a signed time. The correction
 * lives in memory, because a stored one turns wrong when the member sets the
 * clock. It never enters the life of a token or the stamp on a change, which
 * both follow the device's own clock.
 */

/**
 * How far a signed time may lie from the cloud's before a refusal corrects it.
 * Wide enough for the whole seconds of a `Date` header and a clock that drifts,
 * and well inside the cloud's five minutes.
 */
const TOLERANCE_MS = 60_000;

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
const HTTP_DATE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) ([A-Z][a-z]{2}) (\d{4}) ([01]\d|2[0-3]):([0-5]\d):([0-5]\d) GMT$/;

/**
 * Epoch milliseconds of one HTTP date, or null for anything else, such as an
 * ISO date or two dates that a proxy joined. Reads the fields itself, because
 * engines differ in what `Date.parse` accepts.
 */
function parseHttpDate(value: string | null): number | null {
  const match = HTTP_DATE.exec(value ?? "");
  if (!match) return null;
  const [day, month, year] = [Number(match[1]), MONTHS.indexOf(match[2]!), Number(match[3])];
  const ms = Date.UTC(year, month, day, Number(match[4]), Number(match[5]), Number(match[6]));
  // `Date.UTC` rolls a day the month lacks into the next month.
  return month >= 0 && new Date(ms).getUTCDate() === day ? ms : null;
}

/**
 * The origin of a URL whose answers TLS authenticates, or of a loopback test
 * cloud; null for every other URL. By pattern rather than `new URL(...)`,
 * which React Native does not implement on every version a phone runs.
 */
function trustedOrigin(url: string): string | null {
  const match = /^(https?):\/\/([^/?#\\]+)/i.exec(url);
  if (!match) return null;
  const scheme = match[1]!.toLowerCase();
  const host = match[2]!.toLowerCase().replace(scheme === "https" ? /:443$/ : /:80$/, "");
  if (scheme === "http" && !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)) return null;
  return `${scheme}://${host}`;
}

export interface CloudClock {
  /**
   * Send one signed request to `url`. `send` signs with the time it is given
   * and sends the request. When the cloud refuses the request and names a time
   * away from the signed one, `send` runs once more with the cloud's time, so
   * it must be able to send the same body twice. The caller gets the last
   * answer.
   */
  send(url: string, send: (signedAtMs: number) => Promise<Response>): Promise<Response>;
}

/** A clock that follows `now`, the device's own, until a refusal corrects it. */
export function createCloudClock(now: () => number = Date.now): CloudClock {
  let offsetMs = 0;

  /** Correct the offset by a refusal of a request signed with `signedOffsetMs`; false when the signed time was right or the answer proves nothing. */
  function learn(
    response: Response,
    url: string,
    signedOffsetMs: number,
    sentAtMs: number,
  ): boolean {
    const receivedAtMs = now();
    if (response.status !== 401) return false;
    const origin = trustedOrigin(url);
    if (origin === null) return false;
    // A redirect may have led to another origin. Some runtimes name no URL.
    if (response.url && trustedOrigin(response.url) !== origin) return false;
    const cloudMs = parseHttpDate(response.headers.get("Date"));
    if (cloudMs === null) return false;
    // The cloud named its time somewhere between the sending and the answer's
    // arrival, so a slow upload or a phone asleep in between proves no wrong
    // clock.
    const lowest = cloudMs - receivedAtMs;
    const highest = cloudMs - sentAtMs;
    const fits = (candidateMs: number) =>
      candidateMs >= lowest - TOLERANCE_MS && candidateMs <= highest + TOLERANCE_MS;
    if (fits(signedOffsetMs)) return false;
    // Another request's refusal may have corrected the offset since. A refusal
    // read late, as after a sleep, names a less exact time and must not undo it.
    if (!fits(offsetMs)) offsetMs = lowest;
    return true;
  }

  return {
    async send(url, send) {
      const attempt = async () => {
        const signedOffsetMs = offsetMs;
        const sentAtMs = now();
        const response = await send(sentAtMs + signedOffsetMs);
        return { response, corrected: learn(response, url, signedOffsetMs, sentAtMs) };
      };
      const first = await attempt();
      if (!first.corrected) return first.response;
      // Nobody reads the refusal, so let its connection go.
      void first.response.body?.cancel().catch(() => {});
      return (await attempt()).response;
    },
  };
}
