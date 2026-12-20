# Questions

Questions about intended behaviour that the developer-operator has not yet decided, then decided questions. Scenarios that depend on an open question carry `# Intent: unclear`, and the question names them on its `Scenarios:` line. The owner review document holds each open question's context, options and the full text of its scenarios.

## Open

### Q1. What should a member see when a session refresh is refused?

Scenarios: [APP-DEV-128] in [app-development.md](app-development.md)

Recommendation: The status line reports the failure, and the Connection table reads "signed out".

### Q2. Should "Load sample data" bring back a sample collection the member deleted?

Scenarios: [APP-DEV-045] in [app-development.md](app-development.md)

Recommendation: The load restores the whole sample set, deleted collections included.

### Q3. On which day should "Notes per day" count a note saved before a daylight-saving change?

Scenarios: [APP-DEV-129] in [app-development.md](app-development.md)

Recommendation: Each note counts on the local day it was saved.

### Q4. What should a member read after clicking "Run digest now" while the digest job is off?

Scenarios: [APP-DEV-090] in [app-development.md](app-development.md)

Recommendation: Say that the digest is off and how to turn it on.

### Q5. What should a second digest run on the same day produce?

Scenarios: [APP-DEV-101] in [app-development.md](app-development.md)

Recommendation: A second run on one day replaces that day's digest.

### Q6. When should the keywords job give up on a file whose bytes never reach the cloud?

Scenarios: [APP-DEV-110] in [app-development.md](app-development.md)

Recommendation: Try for seven days, then flag the file and say it has no bytes to read.

### Q7. What should the dashboard's cloud card show when the cloud is too busy to answer its check?

Scenarios: [CLOUD-RUN-070] in [cloud-runtime.md](cloud-runtime.md)

Recommendation: Show "Busy" for a 503, and keep "Offline" for no answer.

### Q8. What should the dashboard's cloud card show while the cloud's database refuses every connection?

Scenarios: [CLOUD-RUN-003] in [cloud-runtime.md](cloud-runtime.md)

Recommendation: The card shows "Database unreachable".

### Q9. Should the Costs table always list Lambda, S3 and Aurora DSQL, even at $0.00?

Scenarios: [CLOUD-RUN-007] in [cloud-runtime.md](cloud-runtime.md)

Recommendation: Always list Lambda, S3 and Aurora DSQL.

### Q10. Should the Costs table hide another AWS service whose cost rounds to $0.00?

Scenarios: [CLOUD-RUN-009] in [cloud-runtime.md](cloud-runtime.md)

Recommendation: Hide other services whose cost rounds to $0.00.

### Q11. Should a cloud operator find a cap on how many copies of the data server run at once?

Scenarios: [CLOUD-RUN-019] in [cloud-runtime.md](cloud-runtime.md)

Recommendation: No cap on the data server; the gateway's rate limit bounds a flood.

### Q12. Right after an app's cloud install, should the app's first data request wait, or the install?

Scenarios: [CLOUD-RUN-024] in [cloud-runtime.md](cloud-runtime.md)

Recommendation: The first request waits up to about twelve seconds with no error.

### Q13. What should an app receive when its row request fails inside the cloud?

Scenarios: [CLOUD-RUN-027] in [cloud-runtime.md](cloud-runtime.md)

Recommendation: Internal failures get a server error; only wrong requests get a 400.

### Q14. What should the data server's "Handler error:" log line tell a cloud operator?

Scenarios: [CLOUD-RUN-069] in [cloud-runtime.md](cloud-runtime.md)

Recommendation: The line names the method, the path and the calling app.

### Q15. Where should a cloud operator learn that the cloud's signing parameter is damaged?

Scenarios: [CLOUD-RUN-065] in [cloud-runtime.md](cloud-runtime.md)

Recommendation: The log names the damage; a redeploy repairs it.

### Q16. Should a cloud test suite refuse to start without a region, and suggest one that no live deployment uses?

Scenarios: [CLOUD-SETUP-136] in [cloud-setup.md](cloud-setup.md)

Recommendation: The suites refuse to start without a region, and suggest a free one.

### Q17. Should a cloud test suite pointed at a live deployment's region warn and continue, or refuse?

Scenarios: [CLOUD-SETUP-137] in [cloud-setup.md](cloud-setup.md)

Recommendation: Warn and continue.

### Q18. Should the custom-domain suite run only in a dedicated, delegated test zone, and write no name outside its own?

Scenarios: [CLOUD-SETUP-138] in [cloud-setup.md](cloud-setup.md)

Recommendation: A dedicated, delegated test zone, and no name outside the run's own.

### Q19. Should the test-zone script refuse a name delegated elsewhere, and refuse to delete a zone that still holds records?

Scenarios: [CLOUD-SETUP-139] in [cloud-setup.md](cloud-setup.md)

Recommendation: Refuse both.

### Q20. What should Drive's sharing switch show before the cloud operator signs in with cloud operator rights?

Scenarios: [DRIVE-076] in [drive.md](drive.md)

Recommendation: Show the switch's state as unknown until the sign-in.

### Q21. What should Drive's card tell a local operator on a joined computer about the sharing switch?

Scenarios: [DRIVE-011] in [drive.md](drive.md)

Recommendation: Say that only the computer that deployed the cloud can change the switch.

### Q22. What should Drive tell a member whose data server is stopped or has never run?

Scenarios: [DRIVE-021] in [drive.md](drive.md)

Recommendation: Say that the data server is not running, and name the Data Server card.

### Q23. Should Drive warn about a cloud on a computer that uses none?

Scenarios: [DRIVE-029] in [drive.md](drive.md)

Recommendation: No cloud warning without a cloud.

### Q24. What should Drive show for each file's cloud state while the cloud cannot be reached?

Scenarios: [DRIVE-030] in [drive.md](drive.md)

Recommendation: Show the cloud state as unknown.

### Q25. What should a member see on the name of a "Cloud only" file in Drive?

Scenarios: [DRIVE-035] in [drive.md](drive.md)

Recommendation: The name opens the file from the cloud.

### Q27. What should a member read when a file's bytes cannot be fetched?

Scenarios: [DRIVE-037] in [drive.md](drive.md)

Recommendation: Explain in plain words that the bytes are neither here nor in the cloud.

### Q28. What should Drive do when a member restores a file that another app restored a moment earlier?

Scenarios: [DRIVE-044] in [drive.md](drive.md)

Recommendation: Treat the file as restored and refresh the Trash.

### Q29. What should Drive's Links view say on a computer without a cloud?

Scenarios: [DRIVE-075] in [drive.md](drive.md)

Recommendation: Say that public links need a cloud and this computer has none.

### Q30. What should Drive's Links view do when sharing was turned off while it was open?

Scenarios: [DRIVE-074] in [drive.md](drive.md)

Recommendation: Point to "Enable sharing" in admin-web, and remove the link controls.

### Q31. Should a member need a network connection to view a photo that no device has yet judged against the library's quality threshold?

Scenarios: [RESIDENCY-142] in [residency-and-stand-ins.md](residency-and-stand-ins.md)

Recommendation: The photo needs a network connection until a device judges it.

### Q32. Should a photo carrying the platform's "keep out of the cloud" mark stay openable on its computer while the member's other devices cannot open its file?

Scenarios: [RESIDENCY-011] in [residency-and-stand-ins.md](residency-and-stand-ins.md)

Recommendation: Keep the scenario; it states the mark's promise.

### Q33. Should a member be able to create an empty file?

Scenarios: [SHARED-206] in [common-data.md](common-data.md)

Recommendation: Empty files are files like any other.

### Q34. Should apps be able to rename or move a member's file?

Scenarios: [SHARED-016] in [common-data.md](common-data.md)

Recommendation: Apps can rename and move files; file the feature.

### Q35. Should the cloud refuse a thaw while 100 thaws are already in flight?

Scenarios: [SHARED-137] in [common-data.md](common-data.md)

Recommendation: Refuse past 100 thaws in flight.

### Q36. Should a public link show at most 2,000 photos, and say when the album holds more?

Scenarios: [SHARED-159] in [common-data.md](common-data.md)

Recommendation: Page through every photo.

### Q37. While a computer runs a newer app version than the cloud, which of its changes should wait?

Scenarios: [SYNC-040] in [sync.md](sync.md)

Recommendation: Only the new table's rows wait.

### Q38. What number should "Check sync integrity" report when the cloud lost records?

Scenarios: [SYNC-052] in [sync.md](sync.md)

Recommendation: Report the number of missing records.

### Q39. What should "Check sync integrity" say for an app whose version differs between this computer and the cloud?

Scenarios: [SYNC-054] in [sync.md](sync.md)

Recommendation: Say that the check skipped the app because its versions differ.

### Q40. What should "Check sync integrity" say on a computer without a cloud?

Scenarios: [SYNC-057] in [sync.md](sync.md)

Recommendation: Say in plain colour that there is no cloud to check against.

### Q41. What should "Check sync integrity" say for an app installed on this computer but not in the cloud?

Scenarios: [SYNC-058] in [sync.md](sync.md)

Recommendation: Say that the app is not installed in the cloud.

### Q42. In which order should a computer's originals reach the cloud?

Scenarios: [BYTES-004] in [uploads-and-file-bytes.md](uploads-and-file-bytes.md)

Recommendation: Oldest first, by the 2026-08-12 plan.

### Q43. What should a member see when the phone lost a photo's original before uploading it?

Scenarios: [BYTES-011] in [uploads-and-file-bytes.md](uploads-and-file-bytes.md)

Recommendation: Show that the original is not available anywhere.

### Q44. Should a computer put back a file the cloud's storage lost after the upload?

Scenarios: [BYTES-013] in [uploads-and-file-bytes.md](uploads-and-file-bytes.md)

Recommendation: The computer puts the file back on its own.

### Q45. Should a computer upload a video larger than 5 GB?

Scenarios: [BYTES-017] in [uploads-and-file-bytes.md](uploads-and-file-bytes.md)

Recommendation: Upload videos larger than 5 GB.

### Q46. What should the Storage page tell a local operator when the cloud's copy of a video does not match the computer's?

Scenarios: [BYTES-022] in [uploads-and-file-bytes.md](uploads-and-file-bytes.md)

Recommendation: Say that the cloud's copy looks damaged.

### Q47. Should an app that asks about more than 512 files at once get unchecked links for the rest?

Scenarios: [BYTES-027] in [uploads-and-file-bytes.md](uploads-and-file-bytes.md)

Recommendation: Check 512 files per request, and hand out the rest unchecked.

### Q48. Should a one-request upload have the same size limit on a computer as in the cloud?

Scenarios: [BYTES-037] in [uploads-and-file-bytes.md](uploads-and-file-bytes.md)

Recommendation: One limit everywhere.

### Q49. What should an app read when its one-request upload is too large for the cloud?

Scenarios: [BYTES-038] in [uploads-and-file-bytes.md](uploads-and-file-bytes.md)

Recommendation: The error names the cloud's limit.

### Q50. Should a computer refuse a private file whose bytes do not match the content hash, as the cloud does?

Scenarios: [BYTES-041] in [uploads-and-file-bytes.md](uploads-and-file-bytes.md)

Recommendation: Refuse a mismatch, as the cloud does.

### Q51. Should a photo carrying the platform's "keep out of the cloud" mark never reach the cloud's storage?

Scenarios: [BYTES-052] in [uploads-and-file-bytes.md](uploads-and-file-bytes.md)

Recommendation: Keep the scenario; it states the mark's promise.

### Q54. How soon should a browser's offline copy stop syncing after a cloud operator disables the member or signs the member out of all devices?

Scenarios: [ACCESS-244] in [users-and-access.md](users-and-access.md)

Recommendation: Keep ACCESS-244's fifteen minutes, with a cloud-apps ID token that lasts fifteen minutes.

### Q56. Should a redeploy succeed for an app that already answers on its own address after a new DNS record hides that address?

Scenarios: none

Recommendation: The redeploy succeeds, as the platform update does, because the record breaks the address whether or not the redeploy runs.

### Q57. What should a request for an app on the cloud's main address get when the edge cannot read the app's address?

Scenarios: none

Recommendation: The request passes without the own-address rules, and the docs say so, because failing closed takes down every app on the main address.

### Q58. Does the "Update cloud" button in the custom-domain section's note look right, for a domain whose wildcard record belonged to someone else?

Scenarios: none

Recommendation: Keep the button as built, in the custom-domain section of admin-web.

### Q65. Does a reinstalled app keep its local address?

Scenarios: [APP-LIFE-063] in [app-lifecycle.md](app-lifecycle.md)

Recommendation: The app keeps its old port when the reinstall brings back its kept data, and gets a fresh port after "Delete data".

### Q111. Does `--yes` approve the move of an app off an own address it cannot use?

Scenarios: [APP-LIFE-344] in [app-lifecycle.md](app-lifecycle.md)

Recommendation: `--yes` leaves the app where it is, because the move changes the address for every member and needs an answer at the terminal or the named command.

### Q66. Does an original stay on the computer after an app read it only to make a smaller copy?

Scenarios: [RESIDENCY-145] in [residency-and-stand-ins.md](residency-and-stand-ins.md)

Recommendation: The original leaves once the smaller copy is made, and stays only when a member opened it. The answer also settles starkeep-apps Q13.

### Q67. What should the cloud's upgrade do when two apps' tables would get one name?

Scenarios: [MIGRATE-035] in [data-upgrades.md](data-upgrades.md)

Recommendation: The update says which name two tables would share, changes nothing, and the cloud keeps running the old release.

## Answered

### Q26. What should happen when a member opens an HTML or SVG file from Drive?

Scenarios: [DRIVE-036] in [drive.md](drive.md)

Recommendation: Download HTML and SVG files.

Answer: Option 1 (owner, 2026-12-18). Drive saves an HTML or SVG file as a download under its own name, as the branch builds.

### Q59. Should admin-web's cost report dialog say that the update also deploys this computer's newer cloud data server code?

Scenarios: [CLOUD-SETUP-210] in [cloud-setup.md](cloud-setup.md)

Recommendation: Add "The update also deploys this computer's code." when this computer's code differs from the cloud's, as the CLI's note does.

Answer: Option 1 (owner, 2026-12-08). The dialog adds "The update also deploys this computer's code." when this computer's code differs from the cloud's, as the branch builds.

### Q52. What should an offline-ready app's data client do on a member's computer?

Scenarios: [APP-DEV-139] in [app-development.md](app-development.md)

Answer: Option 1 (owner, 2026-12-01). The client passes calls to the computer's data server.

Reversed (owner, 2026-12-05): an offline copy works wherever the app's page runs. On a member's computer, the copy syncs with the computer's data server, and the client answers from the copy while the data server is stopped.

### Q53. What should a member see who opens an app with its own address at the cloud's cloudfront.net address?

Scenarios: [ACCESS-246] in [users-and-access.md](users-and-access.md)

Answer: Option 1 (owner, 2026-12-01). The cloudfront.net address forwards an own-address app; CLOUD-SETUP-104, CLOUD-SETUP-107 and CLOUD-SETUP-145 cover shared-address apps.

### Q55. Should a member's offline changes made on an app's old address reach the cloud after the app moves to a new address?

Scenarios: [APP-LIFE-293] in [app-lifecycle.md](app-lifecycle.md)

Answer: Option 1 (owner, 2026-12-05). For 30 days after a move, the edge lets the old copy's sync exchange and key route carry the member's session, and the exchange must carry a browser key.
