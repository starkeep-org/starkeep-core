/**
 * `spawnSync` options that start the child in its own session, with no
 * controlling terminal. Without them, a CLI run from a test in a person's
 * terminal opens /dev/tty, asks its question there and waits, where CI, which
 * has no terminal, gets the refusal the tests expect.
 *
 * Node's `spawnSync` honors `detached` as `spawn` does, but @types/node
 * declares it for `spawn` only, so the option comes in through this spread.
 */
export const NO_TERMINAL: { detached: boolean } = { detached: true };
