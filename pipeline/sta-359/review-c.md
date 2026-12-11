# STA-359 Reviewer C: Reviewer B's commits and batch B11

Reviewed head: fae34c4434ae1ecf6db975bc213dc61468eb760a

Reviewed head, starkeep-apps: f193e09ce71fbc5e7fff3647ff15323afab7c86f

Reviewer revC-359 reviewed both repositories on 2026-12-11. The review covers Reviewer B's commits (core `3aadefc7..fae34c44`, apps `8cc448e..f193e09`) and batch B11, from which Reviewer B sampled no row. No verdict changes.

## Findings

1. The marks tool still recorded an expected failure as passing when another file defines the test, or when a condition picks the marker (defect, fixed in both repositories). Two cited tests are defined that way: BYTES-038 in `e2e-aws/src/probe-app.ts` and APP-LIFE-170 in `e2e-aws/src/journey.ts`. The next tier-3 run would have marked both scenarios as passing.
2. The PHOTOS-SHARE-015 test did not show that the file was added again (weak assertion, fixed). The test now passes without a marker, so a file input that does nothing would have passed it too. The verdict stands.

## Reviewer B's commits

- **The marks tool (core `420e26d5`, apps `f193e09`).** The three fixes are right, and the two copies carry the same change. The apps copy also reads Jest and JUnit reports, which core does not run, so that difference is deliberate. Finding 1 is a fourth case. Vitest places a test at the line of the test file that leads to it, and that line calls `defineCloudJourney(...)`, so the tool found no marker there. Section "Declined" of `review-sample.md` says that neither repository uses a conditional marker, and APP-LIFE-170 does.
- **PHOTOS-SHARE-015 (apps `14a14f4`).** The overturned verdict is right. `writeMetadata` in `packages/common-data-api/src/common-records/routes.ts` writes through `putMetadata` in `packages/sdk/src/sdk.ts`, which sets the record's `updatedAt` to the clock's current time. The cloud's `api-handler.ts` does the same after its own `putMetadata`. `addPhotoFromPath` in Photos sends the metadata after every registration, a repeated one included, and the page refreshes afterwards. The scenario follows the outcome rule: the `# Defect:` and `# Fails with:` lines are gone, no `# Review:` line is left, and the `# Test:`, `# Result: not run yet` and `# Coverage: partial.` lines stay.
- **PHOTOS-LIB-018 (apps `4d32c12`).** The fix is right. With the whole file run without markers, the live stream opens, the grid shows the new photo, and the test then fails with "expected 'Failed to fetch' to be null", which is the claim. The other three tests of the file also fail on the text that their scenarios name.
- **DRIVE-031 (core `8f0df126`).** The fix is right. Both answers must carry a version, and the test passes.

## Batch B11

All five rows ran without their markers, and each failed with the text on its `# Fails with:` line. "Why the product fails the same way" is code reading.

| Row               | Why the product fails the same way                                                                                                                     | Verdict |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- |
| PHOTOS-PEOPLE-052 | The box's handler in `vision-panel.tsx` only saves the setting, and the panel holds no question about the faces.                                       | holds   |
| PHOTOS-PEOPLE-061 | Only the config and People routes call `publishFaceLabels`. The scan worker and the controller's exit handler share nothing.                           | holds   |
| PHOTOS-PEOPLE-063 | `label-publish.ts` drops a name above the byte limit without a word to its caller.                                                                     | holds   |
| PHOTOS-PEOPLE-064 | The sharing box is disabled whenever face detection is off.                                                                                            | holds   |
| PHOTOS-PEOPLE-065 | The config route calls `publishFaceLabels` once and answers with the raw error. Only a change of the sharing setting or an edit in People tries again. | holds   |

The fakes leave out no step that the product takes. The fake data server stores the label writes as the set-valued write does, and PHOTOS-PEOPLE-061 runs the real controller and the real worker module.

## Fixed

- Finding 1 (core `c56a6146`, apps `9fd57ff`): a ten-line Vitest reporter, `scripts/vitest-marker-reporter.mjs`, writes each test's marker into the JSON report, and the tool reads the marker there. The tool no longer asks Vitest for locations. The extended test failed in both repositories before the change. The alternative was to search other source files for the marker, and a title with a variable part, as in APP-LIFE-170, defeats that search (`decisions.md`, D23).
- Finding 2 (apps `840bf70`): the fake records each repeated registration, and the test asserts it.

## Declined

- The report of a hand run still cannot show a marker that another file defines. Nothing in such a report names the marker, and a refusal would also stop every plain test of the journey. The scenario README of each repository says to run such a tier through the tool.

## For the user

Nothing is open.

## Notes for the next step

- Nothing blocks the shipper.
- The shipper marks the `aws` tier only through `pnpm scenario-marks aws`, never from the report of a hand run. A hand run's report would mark BYTES-038 and APP-LIFE-170 as passing.
- The set stays at 143 confirmed rows, 2 disconfirmed rows and 1 row that no tier can exercise.

## Checks done

The fixes were uncommitted during these runs, on core `fae34c44` and apps `f193e09`.

- `npx vitest run --project unit --maxWorkers=2 __tests__/scenario-marks.test.ts`: before the fix, 1 failed in each repository, on the new case. After the fix, 96 passed in `packages/cli` and 94 passed in `photos`.
- `npx vitest run --project unit --maxWorkers=2` in `photos`, on temporary copies without markers of the four B11 files, `photos-app-library-errors.test.tsx` and `albums-on-a-computer.test.tsx`: 20 failed, 20 passed. The PHOTOS-SHARE-015 test passed.
- The two album files and `photos-app-library-errors.test.tsx` as committed: 1 passed, 16 expected fail.
- `npx vitest run --project integration --maxWorkers=2 __tests__/integration/sync-over-wire.test.ts` in `apps/local-data-server`: 17 passed, 3 expected fail.
- `scenario-marks unit --dry-run` on admin-web in core: 680 passed and 15 expected fail, and the tool would mark 15 scenarios "fails as expected". On `vision-panel-settings.test.tsx` in apps: 2 of 2.
- `e2e-aws/src/journey.test.ts` with the new reporter and no AWS access: all 92 tests skipped, and the report flags exactly BYTES-038 and APP-LIFE-170 as expected failures. No tier-3 run has shown their marks.
- `pnpm check:scenarios`: core 1975 scenarios and apps 422 scenarios, 0 errors each. `pnpm format:check` in core and the typechecks of `packages/cli`, `apps/local-data-server` and `photos` passed.
