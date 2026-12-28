/**
 * Headers in which a reader must not find a cookie. A browser keeps every
 * character of a name except the spaces and tabs around it, so a name with any
 * other character at an end is another cookie.
 */

/** Characters that `String.trim` removes and a browser keeps, and their UTF-8 bytes read as Latin-1. */
const OTHER_CHARACTERS: [string, string][] = ["\u00a0", "\u2000", "\ufeff"].flatMap((c) => {
  const code = `U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
  return [
    [code, c],
    [`the bytes of ${code}`, Buffer.from(c, "utf8").toString("latin1")],
  ] as [string, string][];
});

/** Each header that holds `name` with another character at one end, by what differs. */
export function otherNames(name: string, value: string): [string, string][] {
  return OTHER_CHARACTERS.flatMap(([label, c]) => [
    [`${label} in front`, `${c}${name}=${value}`],
    [`${label} behind`, `${name}${c}=${value}`],
  ]);
}
