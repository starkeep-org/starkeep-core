import { randomBytes } from "node:crypto";

/**
 * The edge's rule for addresses, as a table: an address that holds a step up
 * gets 404, in whichever spelling, and every other address keeps its answer.
 */

/**
 * One segment that steps up, or that ends the path with a step up. The rule
 * reads the address as the visitor sent it, also with two forms in a row.
 */
export const STEP_UPS = [
  "..",
  "%2e%2e",
  "%2E.",
  ".%2e",
  "%252e%252e",
  "%25252e%25252e",
  "%252e%252e%2f/..",
  "%25%32%65.",
  "%2%65.",
  "%252%2565.",
  "%25%2532e.",
  "x%2f..",
  "..%2f",
  "..%252fx",
  "..%5c",
  "..\\",
  "x\\..",
  "x%5C%2e%2E",
  ".%09.",
  ".%0d%0a.",
  "%2%09e.",
  "%20..",
  "..%20",
  "..%00",
  "..%3fx",
  "..%23x",
] as const;

/**
 * The step ups that never reach the rule on a real cloud. CloudFront itself
 * answers 400 to an address with a `%` that no two hex digits follow, or with an
 * encoded null character, whether or not the address holds a step up.
 */
export const REFUSED_BY_CLOUDFRONT: readonly (typeof STEP_UPS)[number][] = [
  "%2%65.",
  "%2%09e.",
  "..%00",
];

/**
 * Step ups behind an incomplete letter. CloudFront's decoder drops the encoded
 * character that follows one, so these fail when the decoder changes in a way
 * that the rule does not cover.
 */
export const STEP_UPS_BEHIND_A_BROKEN_LETTER = [
  "x%e3%2f..",
  "x%e3%81%2f%2e%2e",
  "x%c3%5c..",
  "x%f0%9f%8f%2f..",
  "x%e9%252f..",
] as const;

/** Names that hold no step up, as people give them to files. */
const NAMES = [
  "a..b.js",
  "..hidden",
  "wait...",
  "...",
  ".well-known",
  "v1.2..v1.3",
  "100%.jpg",
  "100% wool.jpg",
  "100%20off.jpg",
  "50% off..pdf",
  "%zz %e2%80",
  "AC\\DC.jpg",
  "a+b c.txt",
  "Q&A (final), v2.txt",
  "what? #1..2.txt",
  "夏の写真..jpg",
  "夏 写真.jpg",
  "Ελλάδα.pdf",
  "🏖 beach.png",
  "broken \ufffd name.jpg",
  "https://example.com/a?b=c%20d",
];

/**
 * The names as programs write them into one segment of an address. A name may
 * also be encoded twice, unless it holds one of `/ \ ? # %`.
 */
export const ORDINARY_NAMES = [
  ...NAMES.map((name) => encodeURIComponent(name)),
  ...NAMES.filter((name) => !/[/\\?#%]/.test(name)).map((name) =>
    encodeURIComponent(encodeURIComponent(name)),
  ),
  "caf%E9%20old.jpg",
  "..+%20",
];

/** Names without a step up that the rule refuses all the same, encoded once and then twice. */
export const REFUSED_NAMES = [
  ...["100%25.jpg", "50%30.txt", "a%2Fb.txt", "%2e"].map((name) => encodeURIComponent(name)),
  ...["100%.jpg", "AC/DC.jpg", "AC\\DC.jpg", "what?.txt", "#1.txt"].map((name) =>
    encodeURIComponent(encodeURIComponent(name)),
  ),
];

/** Long names, up to what the edge's limit on an address leaves for one. */
export const LONG_NAMES = [
  ...["写", "ض", "ह", "д", "Ω", "ก", "한", "é"].map((letter) => letter.repeat(85)),
  "🏖".repeat(60),
  "ab ".repeat(85),
  "100% ab ".repeat(30),
  "%".repeat(255),
  "写".repeat(215),
  "x".repeat(1950),
].map((name) => encodeURIComponent(name));

/** Pieces that random addresses consist of. */
const PIECES = [
  ..."%%%2255eE309cC8a..;?+-\\/#",
  ...["..", "/..", "%2e", "%2E", "%2f", "%5c", "%25", "%20", "%09", "%00", "%0a", "%3f", "%23"],
  ...["%2b", "%32", "%65", "%252e", "%255c", "%252f", "%2520", "%2509", "%25252e", "%7f", "%4"],
  ...["%2532", "%2565"],
  ...["%e3", "%81%82", "%c3", "%f0%9f", "%ff", "%ef%bf%bd", "%c0", "%ae", "%e9"],
];

/** `count` random paths of up to 15 pieces. */
export function randomPaths(count: number): string[] {
  return Array.from({ length: count }, () => {
    const [length, ...picks] = randomBytes(16) as unknown as number[];
    return `/${picks
      .slice(0, 1 + (length! % 15))
      .map((pick) => PIECES[pick % PIECES.length])
      .join("")}`;
  });
}

/**
 * The rule once more, written for exactness and not for the edge: it reads the
 * path from left to right, and replaces each encoded ASCII character as soon as
 * it is complete, until nothing is left to decode.
 */
export function holdsStepUp(path: string): boolean {
  const read: string[] = [];
  const push = (character: string) => {
    if (character > "\x1f") read.push(character);
  };
  for (const character of path) {
    push(character);
    let encoded;
    while ((encoded = /^%([0-7][0-9a-f])$/i.exec(read.slice(-3).join("")))) {
      read.length -= 3;
      push(String.fromCharCode(parseInt(encoded[1]!, 16)));
    }
  }
  const [beforeQuery] = read.join("").split(/[?#]/);
  return beforeQuery!
    .split(/[/\\]/)
    .slice(1)
    .some((segment) => segment.replaceAll(" ", "") === "..");
}

/**
 * An address just below the edge's limit that holds no step up and changes again
 * each time a program decodes it, about 900 times over.
 */
export const ENCODED_OVER_AND_OVER = `/apps/photos/${"%".repeat(490)}3${"253".repeat(488)}252ex`;
