/**
 * The moving page's script (STA-95, F4), built as an IIFE into
 * `dist/shell/moving.js`. `writeShellWorker` copies it into the app's
 * `_immutable/` files, and the shell worker serves the page that loads it on
 * a navigation to a retired address (`runtime.ts`).
 *
 * The page moves the remembered member's waiting changes to the cloud through
 * the old address, which the edge allows for 30 days after the move, then
 * deletes the copy, the worker and its caches, and lands on the page the member
 * opened at the new address:
 *
 *   - No remembered member: nothing waits here, so the page leaves at once
 *     (APP-LIFE-316).
 *   - A member inside the window: the sign-out path runs, rounds first. A
 *     complete wipe leaves (APP-LIFE-293); changes that could not move stay,
 *     and the page offers "Try again" (APP-LIFE-314).
 *   - A member whose session on the old address ended: the page offers
 *     "Sign in", which signs in on the old address with `drain=1`, a sign-in
 *     the edge allows there inside the window (F12, APP-LIFE-315). The
 *     sign-in returns to the same page, which the worker answers with this
 *     page again.
 *   - A member past the window: the edge passes no drain any more, so the
 *     drain fails, and the page deletes the copy with its waiting changes and
 *     leaves (APP-LIFE-317). The page decides that only after a drain that
 *     keeps the changes fails, because the browser's clock may run ahead of
 *     the edge's (`drain.ts`).
 *   - No window known, as after a move the edge did not record: the page
 *     leaves and keeps the copy, since it can neither move nor safely drop it.
 */
import { drainRememberedCopy } from "../browser/client.js";
import { drainForMove } from "./drain.js";

interface MovingData {
  appId: string;
  scope: string;
  address: string;
  drainUntil: number | null;
  /** The page the member opened, when the worker serves this page at `/sign-in`. */
  page?: string;
}

const data = JSON.parse(document.getElementById("starkeep-moving")!.textContent!) as MovingData;
/** The path and query to return to after a sign-in, and to land on at the new address. */
const page = data.page ?? location.pathname + location.search;
const problem = document.getElementById("problem")!;
const retry = document.getElementById("retry") as HTMLButtonElement;

/** Unregister this origin's worker, delete the app's caches, and go to the new address. */
async function leave(): Promise<void> {
  try {
    const registration = await navigator.serviceWorker?.getRegistration(data.scope);
    if (registration && registration.scope === data.scope) await registration.unregister();
    for (const name of await caches.keys()) {
      if (
        name.startsWith(`starkeep-shell:${data.appId}:`) ||
        name === `starkeep-retired:${data.appId}`
      ) {
        await caches.delete(name);
      }
    }
  } finally {
    location.replace(data.address + page + location.hash);
  }
}

function show(message: string, button: string, action: () => void): void {
  problem.textContent = message;
  problem.hidden = false;
  retry.textContent = button;
  retry.hidden = false;
  retry.onclick = action;
}

async function move(): Promise<void> {
  problem.hidden = true;
  retry.hidden = true;
  const step = await drainForMove(data.drainUntil, (discard) =>
    drainRememberedCopy(data.appId, discard),
  );
  if (step === "leave") return leave();
  if (step === "sign-in") {
    const signIn =
      `/auth/start?app=${encodeURIComponent(data.appId)}` +
      `&return=${encodeURIComponent(page)}&drain=1`;
    show("Sign in to move your changes.", "Sign in", () => location.assign(signIn));
    return;
  }
  show("Your changes could not move yet.", "Try again", () => void move());
}

void move();
