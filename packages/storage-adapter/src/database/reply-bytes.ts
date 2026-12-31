/**
 * The bytes of `rows` in the reply of the cloud's function, which holds the
 * answer's JSON as a string inside JSON. The function receives a request in the
 * same form. The second JSON would only escape quotation marks and backslashes,
 * and a copy of a large row costs memory, so this counts instead.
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
