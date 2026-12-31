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

/** Names as programs write them into one segment of an address. */
export const ORDINARY_NAMES = [
  "a..b.js",
  "..hidden",
  "wait...",
  "...",
  ".well-known",
  "v1.2..v1.3",
  "100%.jpg",
  "100%25.jpg",
  "%2e",
  "50% off..pdf",
  "%zz %e2%80",
  "AC\\DC.jpg",
  "a+b c.txt",
  "what? #1..2.txt",
  "夏の写真..jpg",
  "Ελλάδα.pdf",
  "🏖 beach.png",
  "https://example.com/a?b=c%20d",
].flatMap((name) => [encodeURIComponent(name), encodeURIComponent(encodeURIComponent(name))]);

/**
 * An address of 8 KB, CloudFront's limit, that holds no step up and changes
 * again each time a program decodes it, about 4,000 times over.
 */
export const ENCODED_OVER_AND_OVER = `/apps/photos/${"%".repeat(2040)}3${"253".repeat(2038)}252ex`;
