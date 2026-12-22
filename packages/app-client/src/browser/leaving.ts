/**
 * A page that the browser is leaving (STA-294).
 *
 * While the page a member opens still loads, the page before it stays alive. A
 * redirect or a reload that the old page starts then replaces the member's
 * navigation, and the browser forgets the page the member opened. The browser
 * tells the old page with `beforeunload`, before the new page answers.
 *
 * A download and a load that the member stops fire `beforeunload` too, and the
 * page stays, so a held action runs after a while. Safari on an iPhone fires no
 * `beforeunload`; there the shell worker names the opened page to the moving
 * page instead (`../shell/runtime.ts`).
 */

/** How long a page that announced its end holds back; the worker waits as long for a new page. */
export const LEAVING_WAIT_MS = 10_000;

let watching = false;
let leavingUntil = -Infinity;

/** Listen for the page's end from now on. */
export function watchLeaving(): void {
  if (watching || typeof window === "undefined") return;
  watching = true;
  window.addEventListener("beforeunload", () => {
    leavingUntil = performance.now() + LEAVING_WAIT_MS;
  });
}

/**
 * Run `action`, which takes the member to another page: at once on a page that
 * stays, or once a page that the browser is leaving is still there after
 * `LEAVING_WAIT_MS`. Answers a function that cancels the held action, or null
 * when the action ran at once.
 */
export function whenStaying(action: () => void): (() => void) | null {
  const left = () => leavingUntil - performance.now();
  if (left() <= 0) {
    action();
    return null;
  }
  let timer: ReturnType<typeof setTimeout>;
  const hold = () => {
    timer = setTimeout(() => (left() > 0 ? hold() : action()), left());
  };
  hold();
  return () => clearTimeout(timer);
}
