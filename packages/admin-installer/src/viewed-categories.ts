import { typeCategory, type Category } from "@starkeep/protocol-primitives";

/**
 * The kinds of files that a view of a member's library opens, from the file
 * types that the app's manifest asks for (STA-461). The cloud data server opens
 * files by this answer, and the consent names it, so the two cannot differ.
 */
export function viewedCategories(types: readonly string[]): Category[] {
  return [...new Set(types.map((type) => typeCategory(type)))];
}
