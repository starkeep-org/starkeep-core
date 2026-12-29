/**
 * The own address of the sign-in page in the current run of a test file, or
 * null on a cloud without one. `handler-sign-in.test.ts` and
 * `every-route.test.ts` run once as they stand, and once more from their
 * `-own-page` files, which name an address first.
 */
let page: string | null = null;

export const SIGN_IN_PARAMETER = "/teststack/app-creds/_sign-in-address";

export function runWithSignInPage(host: string): void {
  page = host;
}

export function signInPage(): string | null {
  return page;
}
