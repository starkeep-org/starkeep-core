/**
 * How long a token lives from its issue, in milliseconds, or `longestSeconds`
 * when its times make no life between 0 and that. The cloud's clock wrote both
 * times, so a device whose own clock is wrong reads the same life.
 */
export function tokenLifeMs(
  times: { readonly iat: number | null; readonly exp: number | null },
  longestSeconds: number,
): number {
  const seconds = times.iat === null || times.exp === null ? 0 : times.exp - times.iat;
  return (seconds > 0 && seconds < longestSeconds ? seconds : longestSeconds) * 1000;
}
