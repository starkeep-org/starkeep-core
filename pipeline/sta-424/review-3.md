Reviewed head: 9ba1e3b7c4272893c30a94811751bbbf5ea15b92

# STA-424 review 3

Reviewer C reviewed only Reviewer B's commits, b2230299 and 0ce6c38c, with the `write-self-code-review` skill in autonomous mode and the pipeline checks of step 5. The commits between the reviewed head and this file are the review's own fixes.

The same agent wrote Reviewer B's commits and this review, because the step-6 brief gave both reviews to one agent. Decision "One agent ran reviews 2 and 3" in `decisions.md` records the choice. The review rested on the code and the commands below, not on review 2's reasoning.

## Findings

1. The app authoring guide said that a file URL works for `expiresIn` seconds, but the local data server rounds a read token's expiry up to the next full hour, so a local URL can work up to an hour longer than its stated lifetime. [fixed]

## Fixed

### 1. The guide says that a local URL may outlive its stated lifetime

`createFileToken` in `apps/local-data-server/server.ts` passes the clamped lifetime to `quantisedExpiry`, which rounds the expiry up to the next hour; SHARED-443's note states the same. Options: state the rounding in the guide; or drop the lifetime from the guide again. The first kept the bound that app authors need and made it accurate on both surfaces. Section "5. Write a data client" of `docs/authoring-an-app.md` now says that the URL expires after `expiresIn` seconds, an hour by default and six hours at most, and that the local data server may round the expiry up by as much as an hour (commit 742cc96f).

## Declined

None.

## For the user

None.

## Question 1: problems and framing

No concerns. Both commits answer review 2's findings.

## Question 2: functional solution and decisions

No concerns. Neither commit changes behaviour.

## Question 3: design and reachability

No concerns. The commits change a test name, scenario marks and a guide, and add no capability.

## Question 4: test coverage

No concerns. `git grep` finds the old test name nowhere, and `scenarios/test-states.json` holds the new name. The run that wrote CLOUD-SETUP-118's mark, `pnpm scenario-marks unit --filter @starkeep/admin-installer --workers 2 -- __tests__/teardown-cloud-data-server-script.test.ts`, passed 29 of 29 and logged one entry in `scenarios/run-log.md`.

## Question 5: simplicity

No concerns.

## Question 6: scenarios

CLOUD-SETUP-118's new test line names the renamed test, and its mark came from the marks tool after a reset to `not run yet`. `pnpm check:scenarios` reports 0 errors.

## Strings

The guide text reaches app authors and follows the prose rules. No string reaches a member.
