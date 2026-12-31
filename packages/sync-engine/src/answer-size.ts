/**
 * The size of one request and of one answer. The cloud's function takes and
 * sends at most 6 MB and has 256 MB for everything, so each message holds a part
 * of what waits, and the device sends or asks again.
 */

/**
 * The bytes that the rows of an answer may take together: records with their
 * metadata, labels, app rows, and the versions that won over a push. The rest
 * of the answer needs a place as well. One time that alone takes more travels
 * by itself (`cutRound`).
 *
 * An answer of 4,000,000 bytes leaves the function too little of its 256 MB.
 */
export const MAX_ANSWER_BYTES = 3_000_000;

/**
 * The bytes that the rows of a request may take together. The function holds
 * the request and the answer that brings these rows back, so a request takes
 * less than an answer. With 3,000,000 bytes, the function used 241 of its 256 MB.
 */
export const MAX_REQUEST_BYTES = 2_500_000;

/**
 * The bytes of `rows` in the function's reply, which holds the answer's JSON as
 * a string inside JSON. The function receives a request in the same form. The
 * second JSON would only escape quotation marks and backslashes, and a copy of a
 * large row costs memory, so this counts instead.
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
