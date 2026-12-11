# STA-359 review of batch B17

Reviewer rev-359-b17 reviewed starkeep-apps commits `3a7c55a`..`e956ca8` (`photos/e2e/photos-system-flows.spec.ts` and three scenario files) on 2026-12-11. The review stopped early on the coordinator's wrap-up request, so section "Not yet reviewed" lists the open checks.

## Findings

1. PHOTOS-LIB-068 could never pass after a fix. The Info panel stays open from the Given, so once the caption comes back the caption box holds the same text. The old locator then matched two elements and failed on a strict-mode violation. A control run that skipped the delete and restore showed that violation.
2. PHOTOS-PEOPLE-054 depended on where a fix runs. The harness gives the data server and admin-web separate `STARKEEP_DIR` folders, so a correct fix in the data server's "Delete data" would still fail the test.

## Fixed

- PHOTOS-LIB-068 (apps `8475774`): the assertion skips the caption box with `.and(locator(':not(textarea)'))` and checks only the caption under the photo. The control run without delete and restore passes with the new locator. The `# Fails with:` line and the results row carry the new locator. Closing the Info panel before the check was the alternative; it adds a step the scenario does not name.
- PHOTOS-PEOPLE-054 (apps `8788fe3`): the test links admin-web's `app-local/` to the data server's before it installs Photos, as one `STARKEEP_DIR` does on a real machine. A temporary fix in the harness worktree's data server (remove `app-local/<app>` on "Delete data", never committed) made the test pass. A removal through admin-web's path follows the link, checked in a scratch folder. Recording the limitation in the scenario lines was the alternative; the link removes the limitation at no cost.

## Declined

- PHOTOS-IMPORT-009 skips the clip assertion when the watcher reports no record for `IMG_0042.MOV`. No record gives no tile, so the guard does not hide a failure.

## Verdicts

All three verdicts hold as confirmed. The unmarked run at `e956ca8` failed each test on the claimed behaviour: the restored photo's caption box reads "Add a caption…", the clip's record has its own tile, and People lists "Alice" with "1 photo" after "Delete data" and a reinstall. The PEOPLE-054 precondition asserts "Alice" before the uninstall, and the "Delete data" dialog stays open on an error, so the test cannot pass without reaching the claimed path.

## Checks done

- The harness folders come from `mkdtemp` only (core `e2e/src/stack.ts` and testkit's data server); every run unset `STARKEEP_DIR`.
- Tier-2 runs of `photos-system-flows.spec.ts` against core `main` `fc48a6a5`: unmarked at `e956ca8`, a control run, a run with the simulated data-server fix, the fixed tests unmarked (three failures as claimed) and marked (three expected failures, "3 passed").
- Every `# Test:` line matches a key that `readReports` read from the marked run's JSON report.
- `pnpm check:scenarios` (422 scenarios, 0 errors) and `pnpm --filter photos-web typecheck:e2e` (exit 0) after the rebase.

## Not yet reviewed

- No test ran after the rebase onto B20's `8127b09`, which changed the same file; the conflict sat only in the import list.
- No full tier-2 suite ran with the `app-local/` link, which stays in place for any later test in the same run.
- The scenario lines got the checker only, not the manual part of section "Review scenarios" of the `write-scenarios` skill.

Reviewed head: e956ca82836ca4d7ac65c84a6e032f62b8bb3373
