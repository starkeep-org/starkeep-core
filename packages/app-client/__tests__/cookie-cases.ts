/**
 * One table of `Cookie` headers for every reader of a cookie: the app-client's
 * session code and origin gate, and in the admin installer the session
 * authorizer, the sign-in and consent pages and the edge function.
 */

/** Characters that are neither a space nor a tab, and their UTF-8 bytes read as Latin-1. */
const OTHER_CHARACTERS: [string, string][] = ["\u00a0", "\u2000", "\ufeff"].flatMap((c) => {
  const code = `U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
  return [
    [code, c],
    [`the bytes of ${code}`, Buffer.from(c, "utf8").toString("latin1")],
  ] as [string, string][];
});

/** Cookies by name, with a list for a name that arrives more than once. */
export type CookieValues = Record<string, string | string[]>;

/**
 * What a CloudFront function gets for `header`: the cookies by name, without the
 * order and without a part that holds no "=". Every character stays.
 */
export function edgeCookies(header: string): CookieValues {
  const values = new Map<string, string[]>();
  for (const part of header.split(";").filter((p) => p.includes("="))) {
    const [name, ...value] = part.replace(/^[ \t]+/, "").split("=");
    if (name) values.set(name, [...(values.get(name) ?? []), value.join("=")]);
  }
  return Object.fromEntries([...values].map(([k, v]) => [k, v.length > 1 ? v : v[0]!]));
}

/**
 * The `event.cookies` that API Gateway hands a function for `cookies` from
 * CloudFront: sorted by name, without blanks, without the closed quotes around a
 * value, and with a changed start of some names.
 * The `Cookie` header that an authorizer gets keeps the start of those names:
 * `trims` is false.
 */
export function originCookies(cookies: CookieValues, trims = true): string[] {
  const text = (s: string) => {
    const decoded = Buffer.from(s, "latin1").toString("utf8");
    return /[^\0-\xff]/.test(s) || decoded.includes("\ufffd") ? s : decoded;
  };
  const blanks = /^[ \t]+|[ \t]+$/g;
  return Object.entries(cookies)
    .flatMap(([name, v]) => [v].flat().map((value) => [name, value] as const))
    .map(([name, value]): [string, string] => [
      text(name)
        .replace(trims ? /^[ \t\u00a0\u2000]+/ : /^[ \t]+/, "")
        .replace(blanks, ""),
      text(value)
        .replace(blanks, "")
        .replace(/^"(.*)"$/s, "$1"),
    ])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`);
}

/** The header that an app's server reads when the edge function removed nothing. */
export function behindCloudFront(header: string, trims = true): string {
  return originCookies(edgeCookies(header), trims).join("; ");
}

export interface CookieCase {
  /** What the header holds. */
  readonly label: string;
  readonly header: string;
  /** The undecoded value that a reader finds under the name, or null for an absent cookie. */
  readonly reads: string | null;
  /** Only the edge function sees this name unchanged. */
  readonly edgeOnly?: boolean;
}

/** Headers around the cookie `name`. `value` is a value that the reader's caller accepts. */
export function cookieCases(name: string, value: string): CookieCase[] {
  const row = (label: string, header: string, reads: string | null = null) => ({
    label,
    header,
    reads,
  });
  const prefixed = name.startsWith("__Host-");
  const trimmed = (label: string) => /U\+(00A0|2000)$/.test(label);
  return [
    row("the name", `${name}=${value}`, value),
    row("the name between other cookies", `a=1; ${name}=${value}; b=2`, value),
    row("spaces and tabs around the pair", `a=1; \t ${name}=${value} \t; b=2`, value),
    row("spaces and tabs around the equals sign", `${name} \t=\t ${value}`, value),
    row("a quoted value", `${name}="${value}"`, `"${value}"`),
    ...OTHER_CHARACTERS.flatMap(([label, c]) => [
      { ...row(`${label} in front`, `${c}${name}=${value}`), edgeOnly: trimmed(label) },
      {
        ...row(`${label} and a space in front`, `a=1; ${c} ${name}=${value}`),
        edgeOnly: trimmed(label),
      },
      row(`${label} behind`, `${name}${c}=${value}`),
      row(`${label} inside`, `${name.slice(0, 4)}${c}${name.slice(4)}=${value}`),
      {
        ...row(`${label} in front, then the name`, `${c}${name}=other; ${name}=${value}`, value),
        edgeOnly: trimmed(label),
      },
      {
        ...row(`the name, then ${label} in front`, `${name}=${value}; ${c}${name}=other`, value),
        edgeOnly: trimmed(label),
      },
    ]),
    row("a letter in front", `x${name}=${value}`),
    row("a letter behind", `${name}x=${value}`),
    row("capital letters", `${name.toUpperCase()}=${value}`),
    row("a quoted name", `"${name}"=${value}`),
    row("an encoded name", `%${name.charCodeAt(0).toString(16)}${name.slice(1)}=${value}`),
    row("an empty name", `=${name}=${value}`),
    row("the name without an equals sign", name),
    row("the name without an equals sign, then the pair", `${name}; ${name}=${value}`, value),
    row("the pair as another cookie's value", `a=${name}=${value}`),
    row("the pair behind a comma", `a=1,${name}=${value}`),
    row("closed quotes on both sides", `a="1"; ${name}=${value}; b="2"`, value),
    row("an apostrophe in names", `a=O'Brien; ${name}=${value}; b=D'Arcy`, value),
    row("JSON on both sides", `a={"list":["a","b"]}; ${name}=${value}; b={"id":"YWI="}`, value),
    ...(prefixed
      ? [
          row("the prefix in small letters", `__host-${name.slice(7)}=${value}`),
          row("the name without its prefix", `${name.slice(7)}=${value}`),
          row("the prefix twice", `__Host-${name}=${value}`),
          row("the name twice", `${name}=${value}; ${name}=${value}`),
          row("the name twice, with another value", `${name}=${value}; a=1; ${name}=other`),
          row("the name twice, first empty", `${name}=; ${name}=${value}`),
          row("the name twice, first malformed", `${name}=%; ${name}=${value}`),
          row("the name twice, once with a space behind", `${name} =other; ${name}=${value}`),
        ]
      : []),
  ];
}
