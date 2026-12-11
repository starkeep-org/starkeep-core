# STA-359 Reviewer B: the sample

Reviewed head: 3aadefc7b271fdf63f4627cf6cc1a0e96305e41a

Reviewed head, starkeep-apps: 8cc448e52a3aa1cd5844c017a75dcf70ab56c3b7

Reviewer revB-359 reviewed both repositories on 2026-12-11 by decision D22. The review covers a sample of the confirmed rows, every commit that an earlier reviewer made, the marks tool in both repositories, the disconfirmed row and the row that no tier can exercise.

## Findings

1. PHOTOS-SHARE-015 was confirmed by a fake that differs from the data server, and the product does not have the defect (defect in the test, fixed). The verdict is now disconfirmed.
2. The marks tool recorded an expected failure as passing in three cases (defect, fixed in both repositories). Section "The marks tool" lists them.
3. The PHOTOS-LIB-018 test failed for a setup reason when its whole file ran (defect in the test, fixed). Review commit `f06894a` made the PHOTOS-LIB-017 test run on the cloud page, and the cached runtime config kept the next three tests there. A fix of STA-210 would not have turned the test green. The verdict stands.
4. The DRIVE-031 test compared the two versions only when both answers carried one (weak assertion, fixed). The verdict stands.

## The overturned verdict

STA-263 says that a photo added a second time drops out of every album until the member reloads the page. "Add Photo" writes the photo's metadata after every registration, a repeated one included. The real data server moves the record's `updated_at` on that write (`packages/common-data-api/src/common-records/routes.ts`, `writeMetadata`, and `putMetadata` in `packages/sdk/src/sdk.ts`). The refresh after the add therefore returns the photo again, with its labels. The cloud's handler moves `updated_at` too. The fake in `photos/__tests__/album-fake-plane.tsx` answered the metadata write with `{}` and changed nothing.

A temporary Playwright test ran the scenario in a browser on the real local stack. The album card read "1 photo", then "0 photos" for about 5 ms, then "1 photo", and it still read "1 photo" 46 seconds later.

### The same flaw in other rows

A fake that leaves out a side effect can overturn a row only when the claim says that something stays wrong. Three steps covered the other rows.

- The 12 other rows of batch B12 use the same fake. All 12 still fail as expected with the corrected fake. PHOTOS-SHARE-005, 025 and 026 also showed the claimed behaviour in a browser on the real local stack. The first run for PHOTOS-SHARE-025 showed the photo in the open album without a reload, because Photos was still making previews, and that also moves `updated_at`. With the library settled, the album showed 1 photo for 47 seconds and 2 photos after a reload. The other nine rest on fixed dialog text, on a missing message or on code with no later step, which the review read.
- The defect lines of all confirmed rows were read for claims of that kind. The product code of each such row in Photos holds no step that the test leaves out. The rows are PHOTOS-IMPORT-032 and 043, PHOTOS-LIB-018 and 061, PHOTOS-SHARE-021, 051 and 052, PHOTOS-PEOPLE-020, 024, 029 and 065, PHOTOS-MOBSYNC-004 and 033, and PHOTOS-MOB-074, 077 and 112.
- The core rows of that kind are BYTES-013, which runs a real data server, and DRIVE-020, where Drive has no reconnect or poll of its own.

**A full second read is not needed.** Every local test of a confirmed row ran without its marker, and each failure was compared with the scenario's `# Fails with:` line. The one overturned row failed in the fake, and the search above looked for that cause in the other rows.

## The sample

"Run" means that the test ran without its marker and failed with the text on the scenario's `# Fails with:` line. "Holds" means that the product would fail the same way.

| Batch | Row                               | Run by this review             | Why the product fails the same way, or not                                                                          | Verdict    |
| ----- | --------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------- | ---------- |
| B2    | CLOUD-RUN-022                     | yes                            | The client sends one request, with no retry.                                                                        | holds      |
| B2    | CLOUD-RUN-027                     | yes                            | The route returns the database's raw message.                                                                       | holds      |
| B2    | APP-DEV-010                       | yes                            | The local server's guard checks only the two headers.                                                               | holds      |
| B2    | APP-DEV-110                       | yes                            | The job never flags a file that the cloud names as uploading.                                                       | holds      |
| B3    | DRIVE-020                         | yes                            | A 502 from Drive's events route ends the browser's reconnects, and the page has no reconnect or poll of its own.    | holds      |
| B3    | DRIVE-021                         | yes                            | The page shows the route's own error text.                                                                          | holds      |
| B3    | DRIVE-036                         | yes                            | The link has `target="_blank"` and no `download`.                                                                   | holds      |
| B3    | DRIVE-044                         | yes                            | The page replaces the table with the error.                                                                         | holds      |
| B3    | DRIVE-074                         | yes                            | The page shows the refusal and keeps both choices.                                                                  | holds      |
| B4    | APP-LIFE-109                      | yes                            | The tile reads a registry that failed as "Not installed".                                                           | holds      |
| B4    | LDS-015                           | yes                            | The card ignores the start's answer.                                                                                | holds      |
| B5    | CLOUD-SETUP-050                   | yes                            | The deploy writes the typed name and reads no existing one.                                                         | holds      |
| B5    | CLOUD-SETUP-140                   | yes                            | The page checks no prefix rule.                                                                                     | holds      |
| B5    | APP-LIFE-295                      | yes                            | The removal moves every app to the shared address.                                                                  | holds      |
| B6    | BYTES-011, BYTES-013, BYTES-017   | yes                            | The tests run real data servers. The check compares row counts only, and nothing restores the bytes.                | holds      |
| B6    | BYTES-041                         | yes                            | The test runs the real upload route.                                                                                | holds      |
| B6    | LDS-058                           | yes                            | `evictFromDisk` answers "evicted" when another path holds the bytes, with no look at the cloud.                     | holds      |
| B6    | LDS-096                           | yes                            | The test runs the real script.                                                                                      | holds      |
| B6    | RESIDENCY-036                     | yes                            | The fake refusal `no-canonical` equals the report that sync-engine's own test shows.                                | holds      |
| B8    | PHOTOS-IMPORT-032                 | yes                            | `on-demand-derivation.ts` keeps the key after a refused request, so no second request leaves.                       | holds      |
| B9    | PHOTOS-LIB-018                    | yes, again after the fix       | No success clears the error.                                                                                        | holds      |
| B9    | PHOTOS-LIB-061                    | yes                            | `saveCaption` ignores the answer, and the route refuses more than 2,000 characters.                                 | holds      |
| B10   | PHOTOS-PEOPLE-020, 024            | yes                            | Only the scan route calls `startScan`, so nothing else starts or resumes a scan.                                    | holds      |
| B12   | PHOTOS-SHARE-015                  | yes, and on the real stack     | The refresh after the add restores the album.                                                                       | overturned |
| B12   | PHOTOS-SHARE-005, 025, 026        | yes, and on the real stack     | A browser on the real local stack showed the claimed behaviour.                                                     | holds      |
| B12   | PHOTOS-SHARE-021                  | yes                            | `use-albums.ts` stops a link only when the link list is known, and no later code looks for links of deleted albums. | holds      |
| B13   | PHOTOS-SHARE-052                  | yes                            | The public page never asks for a listed photo's address again.                                                      | holds      |
| B14   | PHOTOS-MOBSYNC-004, 033           | yes                            | The test's limit of 60 equals `FOREGROUND_IMPORT_LIMIT`, and the hook is the real one.                              | holds      |
| B14   | PHOTOS-MOBSYNC-006                | yes                            | `import.ts` never streams a still, so one above 64 MB is refused.                                                   | holds      |
| B14   | PHOTOS-MOBSYNC-017                | yes                            | The test runs the real node over an in-process cloud.                                                               | holds      |
| B15   | PHOTOS-MOB-077                    | yes                            | The sync transport and the phone's `fetch` have no retry.                                                           | holds      |
| B16   | PHOTOS-MOB-112                    | yes                            | `deleteAlbum` in `HomeScreen.tsx` stops a link only when the list is loaded.                                        | holds      |
| B17   | PHOTOS-LIB-068, PHOTOS-IMPORT-009 | yes, on the real stack         | The tests drive a browser on the real local stack.                                                                  | holds      |
| B17   | PHOTOS-PEOPLE-054                 | yes, on the real stack         | As above.                                                                                                           | holds      |
| B18   | BYTES-038, APP-LIFE-170           | no; read from `results/B18.md` | The tests ran on a real AWS account.                                                                                | holds      |
| B19   | PHOTOS-LIB-076, PHOTOS-SHARE-061  | no; read from `results/B19.md` | The tests ran on a real AWS account.                                                                                | holds      |
| B20   | PHOTOS-IMPORT-044                 | yes, on the real stack         | The stack's processes cannot find ffmpeg.                                                                           | holds      |
| B20   | RESIDENCY-145                     | yes                            | The test runs real data servers.                                                                                    | holds      |

## The marks tool

An expected failure must never read as passing, and a test that starts to pass must turn the run red. The second rule holds in every runner: Vitest, Jest and Playwright report the test as failed, the `expectFailure` helper throws "Expected to fail, but passed.", and the tool writes a plain failing mark. The first rule broke in three cases, in both copies of `scripts/scenario-marks.mjs`.

- A saved report was read after the test had moved in its file. The location then named another line, and the tool wrote a passing mark. The tool now stops with "changed since the run" and changes no file.
- Two reports held the same test, and the later one passed it without a marker. The later pass replaced the expected failure. The expected failure now stays.
- A Playwright expected failure passed on one of several attempts. Playwright calls such a test "flaky", and the tool wrote a passing mark. The tool now writes "fails as expected". No Playwright config of the two repositories sets retries today, but the tool passes `--retries` on.

The fixed tool read fresh reports of every marked Photos test: 84 of 84 expected failures (55 Vitest web, 12 Vitest phone, 17 Jest). The saved core reports gave 52 of 52.

## The two rows without a confirmed defect

- DRIVE-031 stays disconfirmed. Its test runs two real data servers over the testkit's fake cloud and takes the claimed path. The test now requires a version from both answers.
- PHOTOS-MOBSYNC-020 stays not exercisable. The scenario needs a week in which nobody opens the app, and Android's scheduler decides when the work starts. `MediaTriggerWorker.request()` asks for no network, charging, battery level or idle phone, as the named test checks.

## The earlier reviewers' commits

The review read all of them in both repositories. Only `f06894a` had a defect (finding 3). Checksums show that `7083dfa` and `a2675b6` change nothing but the joiners in test names.

## Fixed

- Finding 1 (apps `14a14f4`): the fake moves `updated_at` on a metadata write, the test runs without a marker, and the scenario loses its `# Fails with:` and `# Defect:` lines. The alternative was a browser test on the real stack, which takes a minute for one row.
- Finding 2 (core `420e26d5`, apps `f193e09`): the same change and the same tests in both copies. The new tests failed before the change, three in each repository. Reading the source at the run's commit was the alternative for the moved test, and it fails for a run on uncommitted changes.
- Finding 3 (apps `4d32c12`): each test of the file loads the page's modules anew.
- Finding 4 (core `8f0df126`): the version check has no condition.

## Declined

- PHOTOS-SHARE-015 gets no defect line for the 5 ms flash. The scenario says what the album shows after the add, and the album shows it. By code reading, the photo would stay out of its albums until a reload if the metadata write itself failed, for example on a busy cloud. No run has shown that, so it is no defect.
- The tool does not read `{ fails: true }`, `.fails.each` or a conditional marker. Neither repository uses them, and the scenario README names only the supported forms.
- The tool exits 0 after a red run. The marks then show the failure, and the behaviour is older than this feature.

## For the user

Nothing is open.

## Notes for the next step

- The set now has 143 confirmed rows, 2 disconfirmed rows (DRIVE-031 and PHOTOS-SHARE-015) and 1 row that no tier can exercise. Section "The whole set" of `review-rest.md` gives the earlier count.
- STA-263 closes with a comment that names the PHOTOS-SHARE-015 test, by the outcome rule in `state.md`.

## Checks done

- Every local test of a confirmed row ran without its marker, at core `b86a7e2c` and apps `8cc448e`. Core: 57 failures, 2 of them from tests older than the feature. Apps: 56 in `photos`, 12 in `photos-mobile` under Vitest and 17 under Jest. Each failure had the text of its `# Fails with:` line, except PHOTOS-LIB-018 (finding 3).
- `STARKEEP_CORE_DIR=<this worktree> pnpm --filter photos-web test:e2e photos-system-flows` at apps `f193e09`, without the four markers: "4 failed", each on the claimed behaviour.
- The same command with two temporary spec files, for PHOTOS-SHARE-015 and for PHOTOS-SHARE-005, 025 and 026, gave the observations above. The files are not committed.
- `npx vitest run --project unit --maxWorkers=2` in `photos` at `f193e09`: 1200 passed, 55 expected fail, 5 skipped.
- `npx vitest run --project unit --maxWorkers=2 __tests__/scenario-marks.test.ts`: 96 passed in `packages/cli` (core `420e26d5`), and 94 passed in `photos` (apps `f193e09`).
- `npx vitest run --project integration --maxWorkers=2 __tests__/integration/sync-over-wire.test.ts` in `apps/local-data-server` at `8f0df126`: 17 passed, 3 expected fail.
- `pnpm check:scenarios`: core 1975 scenarios and apps 422 scenarios, 0 errors each.
- No cloud tier ran, because the review holds no environment lock.
