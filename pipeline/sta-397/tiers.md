# STA-397 step 7: test tiers

Shipper `ship-397`, 2026-12-16. Neither main moved since the branches' bases (core 9388948f, apps c97f974), so no rebase took place. The code commits are core 73515c11 and apps 5720b93. Later commits change only the run logs, the feature documents and one comment line in the apps tool.

## Problems found

1. Core's unit tier without markers can never exit 0 on main's tests. The sibling test "stepFailedRun > counts neither of them as a failure of the run" in `e2e-aws/src/failure-record.unit.test.ts` reads the `fails` flag of the marked test "a step that fails as expected", so the run without markers turns the sibling red.
2. Core holds 33 `# Fails with:` lines that the run without markers reads as "different" (24 unit, 9 integration), and 3 known failures without a line.
3. The apps unit tier holds 30 lines that read "different", 4 more than the 26 photos-mobile lines that STA-402 covers, and 11 known failures without a line.
4. The summary line of a run without markers counts rows per scenario, not tests: core's unit run printed "40 known failures" for 39 tests, because two scenarios cite one test. Core 7f4ea007 and apps cc92ee4 count each test once and name the rows apart.

None of these is a failure of the tiers that this change matches: every marks run passed, and no known failure timed out, failed in setup or passed.

## Tiers that ran

Each run went through `pnpm scenario-marks`, which logged it in the repository's `scenarios/run-log.md`. No run changed a mark or a stored test state.

| Repository | Commit   | Command                                                                                                         | Exit | Result                                                                 |
| ---------- | -------- | --------------------------------------------------------------------------------------------------------------- | ---- | ---------------------------------------------------------------------- |
| core       | 73515c11 | `pnpm scenario-marks unit --workers 2`                                                                          | 0    | 6812/0/0                                                               |
| core       | 73515c11 | `pnpm scenario-marks integration --workers 2`                                                                   | 0    | 1183/0/0                                                               |
| core       | 73515c11 | `pnpm scenario-marks unit --markers-off --workers 2`                                                            | 1    | 40 rows: 13 same, 24 different, 3 not recorded; 1 unexpected failure   |
| core       | 73515c11 | `pnpm scenario-marks integration --markers-off --workers 2`                                                     | 1    | 14 rows: 5 same, 9 different                                           |
| apps       | 5720b93  | `pnpm scenario-marks unit --workers 2`                                                                          | 0    | 2641/0/5                                                               |
| apps       | 5720b93  | `pnpm scenario-marks integration --workers 2`, after `pnpm --filter photos-web build` and `derive:build-worker` | 0    | 96/0/15                                                                |
| apps       | 5720b93  | `pnpm scenario-marks unit --markers-off --workers 2`                                                            | 1    | 84 rows: 43 same, 30 different, 11 not recorded; 0 unexpected failures |
| apps       | 5720b93  | `pnpm scenario-marks integration --markers-off --workers 2`                                                     | 0    | no known failure                                                       |

The apps integration run skipped the 15 tests of `photos/__tests__/integration/vision-engine.integration.test.ts`, which the suite skips on this machine.

The static checks of both CI workflows passed on the final commits: core `pnpm format:check`, `pnpm check:scenarios`, `pnpm check:icons`, `pnpm changeset status --since=origin/main`, the vendored-package check and `pnpm turbo run lint typecheck`; apps `pnpm check:links`, `pnpm check:scenarios` and `pnpm typecheck`.

## Tiers that did not run

The triggers of each repository's `skill-profiles/test-changes.md`, section "Tiers", decide:

- Core browser tier: the change touches no package with a `test:browser` script.
- Core tier 2 and apps tier 2: the change touches no platform, app-client or Photos web code.
- Core exchange-round model: the change touches neither the protocol nor its specification.
- Core tier 3, custom domain and apps tier 3: the change touches no cloud code. Not run; the trigger does not match, so no cloud lock is needed.
- Apps device flows: the change touches nothing under `photos-mobile/maestro/`. Not run; the trigger does not match, so no device lock is needed.

The hosted CI jobs that these tiers mirror run on the PRs' heads at the merge gate.

## Runs without markers

The results come from the tool's output on the commits above.

### Core

- Problem 1: the one unexpected failure. The marked test stays marked; only its sibling reads the marker.
- The 24 unit lines that read "different" sit in `apps/admin-web`, `apps/drive`, `packages/admin-installer` (CLOUD-SETUP-055) and `packages/sync-engine` (BYTES-022). In each, the assertion and its expected value agree, and the lines differ where Vitest elides a long string or object to `…` or `…(n)` in the actual message, or where the recorded line joins several messages or adds a clause.
- The 9 integration lines that read "different" differ in run-specific values, such as ports, temporary paths and content hashes (APP-LIFE-063, LDS-058, LDS-074), in elided values (APP-LIFE-015, BYTES-017), and in the wording of the recorded line (LDS-075, LDS-096).
- The 3 known failures without a line are `e2e-aws/src/failure-record.unit.test.ts` "a step that fails as expected" and the two tests of `packages/sync-engine/__tests__/exchange-round-findings.test.ts`. No scenario cites them.

### Apps

- 26 of the 30 lines that read "different" sit in `photos-mobile`, as STA-402 expects.
- PHOTOS-IMPORT-004 and PHOTOS-IMPORT-035 differ only in form: the recorded line joins two messages.
- PHOTOS-SHARE-017 fails with different text: the recorded line expects the page text `''`, and the actual page text reads "The cloud isn't answering.".
- PHOTOS-SHARE-059 fails with a different value: the recorded URL path holds `/shared/`, and the actual one holds `/common-data/`.
- 11 scenarios cite a known failure without a `# Fails with:` line: PHOTOS-LIB-002, 012, 013, 014, 017, 018, 019, 052, 053, 061 and 066.
