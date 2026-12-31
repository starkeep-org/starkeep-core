/**
 * The size of one request and of one answer. The cloud's function takes and
 * sends at most 6 MB and has 256 MB for everything, so each message holds a part
 * of what waits, and the device sends or asks again.
 */
import { bytesInReply } from "@starkeep/storage-adapter";

export { bytesInReply };

/**
 * The bytes that the rows of an answer may take together: records with their
 * metadata, labels, app rows, the versions that won over a push, and the shared
 * entries of an app. The rest of the answer needs a place as well. One time that
 * alone takes more travels by itself (`cutRound`), and the last shared entry may
 * go over the limit by its own size.
 *
 * An answer of 4,000,000 bytes leaves the function too little of its 256 MB.
 */
export const MAX_ANSWER_BYTES = 3_000_000;

/**
 * The bytes that the rows of a request may take together. The function holds
 * the request and the answer that brings these rows back, so a request takes
 * less than an answer.
 */
export const MAX_REQUEST_BYTES = 2_500_000;

/**
 * The bytes that an answer with these `rows` has left. The shared entries of an
 * app take what the personal rows leave. An answer full of personal rows leaves
 * them nothing, and the computer then asks for them alone (`shared-entries-transport.ts`).
 */
export function roomBeside(rows: readonly unknown[]): number {
  // One row at a time, because a text of all rows together costs memory.
  return rows.reduce<number>((room, row) => room - bytesInReply(row), MAX_ANSWER_BYTES);
}
