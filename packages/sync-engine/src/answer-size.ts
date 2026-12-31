/**
 * The size of one answer. The cloud's function answers with at most 6 MB and
 * has 256 MB for everything, so an answer holds a part of what waits, and the
 * caller asks again.
 */

/**
 * The bytes that the rows of an answer may take together: records with their
 * metadata, labels, app rows, and the versions that won over a push. The rest
 * of the answer needs a place as well. One time that alone takes more travels
 * by itself (`cutRound`).
 *
 * In a real cloud, the function used up to 242 of its 256 MB with 4,000,000
 * bytes, and up to 216 MB with 3,000,000.
 */
export const MAX_ANSWER_BYTES = 3_000_000;

/**
 * The bytes of `rows` in the function's reply, which holds the answer's JSON as
 * a string inside JSON. The second JSON would only escape quotation marks and
 * backslashes, and a copy of a large row costs memory, so this counts instead.
 */
export function bytesInReply(rows: unknown): number {
  const json = JSON.stringify(rows);
  let bytes = json.length + 2;
  for (let i = 0; i < json.length; i += 1) {
    const unit = json.charCodeAt(i);
    if (unit === 0x22 || unit === 0x5c) bytes += 1;
    else if (unit >= 0x80) {
      // One of the two units of a character beyond the BMP takes two bytes.
      const half = unit >= 0xd800 && unit <= 0xdfff;
      bytes += unit < 0x800 || half ? 1 : 2;
    }
  }
  return bytes;
}
