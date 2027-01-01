/** Stands in for `../signed-ask.ts` in the page's bundle, which holds no key. */
export function signedAsk(): never {
  throw new Error("In a page, name the client of `openOfflineData` in the caller as `copy`.");
}
