/**
 * The moving page's steps (STA-95, F4), apart from the page so a unit test
 * drives them.
 *
 * The page first moves the waiting changes without deleting any. Only the
 * edge knows whether its 30-day window is still open, and a browser's clock
 * may run ahead of it, so the page deletes the changes only when that drain
 * fails and the window also looks closed by the browser's clock. The second
 * drain runs a round of its own before it deletes, so changes the cloud
 * still takes reach it.
 */

/** What the drain answers: null when the browser remembers no member for the app. */
export interface DrainResult {
  wiped: boolean;
  pending: number;
  signedOut?: true;
}

/** `leave`: go to the new address. `sign-in`: offer "Sign in". `try-again`: offer "Try again". */
export type MoveStep = "leave" | "sign-in" | "try-again";

/**
 * Drain the remembered copy, and say what the page does next. `drainUntil` is
 * the edge's window end in seconds since the epoch, or null when the edge
 * recorded no move; the page then leaves and keeps the copy.
 */
export async function drainForMove(
  drainUntil: number | null,
  drain: (discardPending: boolean) => Promise<DrainResult | null>,
  now: () => number = Date.now,
): Promise<MoveStep> {
  if (drainUntil === null) return "leave";
  const kept = await drain(false);
  if (kept === null || kept.wiped) return "leave";
  // Read after the drain, which may run until the sign-out's deadline.
  if (now() / 1000 < drainUntil) return kept.signedOut ? "sign-in" : "try-again";
  const dropped = await drain(true);
  return dropped === null || dropped.wiped ? "leave" : "try-again";
}
