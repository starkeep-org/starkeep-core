Reviewed head: fa5f7c2e6944189e887c289db0ae51836bf55197

# STA-392 review 3 (Reviewer C)

Scope: b275d0ac and 16bf15cc (Reviewer B's tests and the LDS-172 test line), da335b01 and 2d71d0f2 (the fixes of review 2's section "2. Functional solution").

## Problems found

1. Two integration test comments cited APP-LIFE-342's Given for the deploy, which da335b01 moved into the When (fixed).

## 1. Problems and framing

No concerns.

## 2. Functional solution

- Review 2's first question is resolved. APP-LIFE-342 and APP-LIFE-344 now ask only after an update that deploys. `applyToCloud` in `packages/cli/src/commands/update.ts` skips the "up to date" return under `--redeploy-apps`, and that flag accepts a named app, so the scenario's note holds.
- Review 2's second question is resolved. `main.ts` creates one `Io` per command run, and `update --all` passes it to both the platform step and the app step, so the `WeakMap` in `own-address-offer.ts` spans exactly one run.
- Both new decision entries (step 5, 14:33 and 14:34) meet the rules: each names the question, the alternatives, the choice with its reason, and the cost to reverse.

## 3. Design and behaviour

No concerns.

## 4. Tests

- `own-address-offer.test.ts` fails without 2d71d0f2: the second call would ask about photos, take the "y", and move photos. It sets `STARKEEP_DIR` to a temporary folder.
- The route test and the Drive section test check what review 2 states. The scoped unit runs pass: CLI 103 tests, admin-web 5 tests.

## 5. Simplicity

No concerns.

## 6. Scenarios

The checker with `--questions --feature-questions pipeline` reports 0 errors in 2033 scenarios.

## UI strings

No new or changed strings.

## Fixed

1. 1ac175e5: the two comments in `packages/cli/__tests__/integration/cloud-commands.test.ts` cite APP-LIFE-342's When.

## Declined

None.

## For the user

Nothing new. F102 stays open, Merge-safe.
