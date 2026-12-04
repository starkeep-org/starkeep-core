# Questions

Questions about intended behaviour that the developer-operator has not yet decided, then decided questions. Scenarios that depend on an open question carry `# Intent: unclear <ID>`. The owner review document holds each open question's context, options and the full text of its scenarios.

## Open

### Q1. Should the example app report a refused session refresh as a failure?

Scenarios: [APP-DEV-128] in [app-development.md](app-development.md)

Recommendation: Report "Refresh session failed: <reason>" and show "signed out".

### Q2. Should "Load sample data" leave alone a sample collection the member deleted?

Scenarios: [APP-DEV-045] in [app-development.md](app-development.md)

Recommendation: Keep the deletion; the status line counts the collections the load wrote.

### Q3. Should "Notes per day" count each note on the local day it was saved, across a daylight-saving change?

Scenarios: [APP-DEV-129] in [app-development.md](app-development.md)

Recommendation: Count each note by its own date's offset, from the browser's time zone name.

### Q4. Should a member who runs a job that is off read the platform's refusal code, "Run digest failed: not-enabled"?

Scenarios: [APP-DEV-090] in [app-development.md](app-development.md)

Recommendation: Keep "Run digest failed: not-enabled".

### Q5. What should a second digest run on the same day produce?

Scenarios: [APP-DEV-101] in [app-development.md](app-development.md)

Recommendation: A second run on one day replaces that day's digest.

### Q6. When should the keywords job give up on a file whose bytes never reach the cloud?

Scenarios: [APP-DEV-110] in [app-development.md](app-development.md)

Recommendation: Retry for seven days, then flag the file and say it has no bytes to read.

### Q7. Should the dashboard show "Offline" when the cloud answers its check with "503 Service Unavailable"?

Scenarios: [CLOUD-RUN-070] in [cloud-runtime.md](cloud-runtime.md)

Recommendation: Show "Busy" for a 503, and keep "Offline" for no answer.

### Q8. Should the dashboard's cloud card show "Running" while the cloud's database refuses every connection?

Scenarios: [CLOUD-RUN-003] in [cloud-runtime.md](cloud-runtime.md)

Recommendation: The check queries the database, and the card shows "Database unreachable" when it fails.

### Q9. Should the Costs table always list Lambda, S3 and Aurora DSQL, even at $0.00?

Scenarios: [CLOUD-RUN-007] in [cloud-runtime.md](cloud-runtime.md)

Recommendation: Always list Lambda, S3 and Aurora DSQL.

### Q10. Should the Costs table hide another AWS service whose cost rounds to $0.00?

Scenarios: [CLOUD-RUN-009] in [cloud-runtime.md](cloud-runtime.md)

Recommendation: Hide other services whose cost rounds to $0.00.

### Q11. Should the cloud data server's function run with no reserved concurrency?

Scenarios: [CLOUD-RUN-019] in [cloud-runtime.md](cloud-runtime.md)

Recommendation: Keep no reserved concurrency; the gateway's rate limit caps a flood.

### Q12. Should an app's first data request after its cloud install wait for the database, instead of the install waiting?

Scenarios: [CLOUD-RUN-024] in [cloud-runtime.md](cloud-runtime.md)

Recommendation: Keep the data server's retries for a new app's first request.

### Q13. Should a row request that fails inside the cloud get a server error instead of a 400?

Scenarios: [CLOUD-RUN-027] in [cloud-runtime.md](cloud-runtime.md)

Recommendation: Internal failures get a logged 500; only wrong requests get a 400.

### Q14. Should the data server's "Handler error:" log line name the request's method, path and calling app?

Scenarios: [CLOUD-RUN-069] in [cloud-runtime.md](cloud-runtime.md)

Recommendation: The "Handler error:" line names the method, the path and the calling app.

### Q15. Is a log line enough when the cloud's signing parameter is damaged?

Scenarios: [CLOUD-RUN-065] in [cloud-runtime.md](cloud-runtime.md)

Recommendation: Keep the failure with the log line; a redeploy repairs the parameter.

### Q16. Should the cloud test suites refuse to start without a region, and suggest one that no live deployment uses?

Scenarios: [CLOUD-SETUP-136] in [cloud-setup.md](cloud-setup.md)

Recommendation: Keep the guard; the suites need a region and suggest an unused one.

### Q17. Should a cloud test suite pointed at a live deployment's region warn and continue, or refuse?

Scenarios: [CLOUD-SETUP-137] in [cloud-setup.md](cloud-setup.md)

Recommendation: Warn and continue.

### Q18. Should the custom-domain suite run only in a dedicated, delegated test zone, and write no name outside its own?

Scenarios: [CLOUD-SETUP-138] in [cloud-setup.md](cloud-setup.md)

Recommendation: Keep the rule: a dedicated, delegated test zone and no name outside the run's own.

### Q19. Should `scripts/setup-e2e-dns-zone.sh` refuse a name delegated elsewhere, and refuse to delete a zone that still holds records?

Scenarios: [CLOUD-SETUP-139] in [cloud-setup.md](cloud-setup.md)

Recommendation: Keep both refusals.

### Q20. Should Drive's sharing switch look unchecked before the cloud operator signs in?

Scenarios: [DRIVE-076] in [drive.md](drive.md)

Recommendation: Show the switch's state as unknown until the sign-in.

### Q21. Should Drive's card on a joined computer say where the sharing switch can be changed?

Scenarios: [DRIVE-011] in [drive.md](drive.md)

Recommendation: Say that only the computer that deployed the cloud can change the switch.

### Q22. Should Drive say that the data server is not running, and name admin-web's Data Server card, instead of showing the fetch error?

Scenarios: [DRIVE-021] in [drive.md](drive.md)

Recommendation: Say that the data server is not running, and name the Data Server card.

### Q23. Should Drive show no cloud warning to a member who uses no cloud?

Scenarios: [DRIVE-029] in [drive.md](drive.md)

Recommendation: No cloud warning without a cloud.

### Q24. Should Drive mark each file's cloud state as unknown while the cloud cannot be reached?

Scenarios: [DRIVE-030] in [drive.md](drive.md)

Recommendation: Show the cloud state as unknown while the cloud is unreachable.

### Q25. How should Drive treat a "Cloud only" file's name?

Scenarios: [DRIVE-035] in [drive.md](drive.md)

Recommendation: Explain on hover that the file has not reached this computer.

### Q26. Should Drive download HTML and SVG files instead of opening them?

Scenarios: [DRIVE-036] in [drive.md](drive.md)

Recommendation: Download HTML and SVG files.

### Q27. Should a member whose file's bytes cannot be fetched read why in plain words?

Scenarios: [DRIVE-037] in [drive.md](drive.md)

Recommendation: Explain in plain words that the bytes are neither here nor fetchable.

### Q28. What should Drive do when a restore is refused because another app restored the file first?

Scenarios: [DRIVE-044] in [drive.md](drive.md)

Recommendation: Treat an already-live file as restored and refresh the Trash.

### Q29. Should Drive's Links view say that public links need a cloud, on a computer without one?

Scenarios: [DRIVE-075] in [drive.md](drive.md)

Recommendation: Say that public links need a cloud and this computer has none.

### Q30. When sharing is turned off under an open Links view, should Drive say what to do and stop offering link changes?

Scenarios: [DRIVE-074] in [drive.md](drive.md)

Recommendation: Point to "Enable sharing" in admin-web and remove the link controls.

### Q31. Should a photo that no device has judged against the quality threshold need a network connection to view?

Scenarios: [RESIDENCY-142] in [residency-and-stand-ins.md](residency-and-stand-ins.md)

Recommendation: Keep the photo network-only until a device judges it.

### Q32. Should the scenarios keep stating what the platform's "keep out of the cloud" mark does, while no app can set it?

Scenarios: [RESIDENCY-011] in [residency-and-stand-ins.md](residency-and-stand-ins.md)

Recommendation: Keep the scenario as the contract of the enforced mark.

### Q33. Should the data servers refuse an empty file?

Scenarios: [SHARED-206] in [shared-data.md](shared-data.md)

Recommendation: Keep refusing empty files.

### Q34. Should an app be unable to rename or reparent a record in place?

Scenarios: [SHARED-016] in [shared-data.md](shared-data.md)

Recommendation: Keep the rule; a rename feature needs its own plan.

### Q35. Should the cloud refuse a thaw while 100 thaws are already in flight?

Scenarios: [SHARED-137] in [shared-data.md](shared-data.md)

Recommendation: Keep the limit of 100 thaws in flight.

### Q36. Should a public link show at most 2,000 photos, and say when the album holds more?

Scenarios: [SHARED-159] in [shared-data.md](shared-data.md)

Recommendation: Keep the 2,000-photo cap with its notice.

### Q37. Should all of a computer's changes wait while it runs a newer app version than the cloud?

Scenarios: [SYNC-040] in [sync.md](sync.md)

Recommendation: Keep halting the computer's changes until the cloud's app updates.

### Q38. Should "Check sync integrity" count records rather than spans of days?

Scenarios: [SYNC-052] in [sync.md](sync.md)

Recommendation: Report the number of missing records.

### Q39. What should "Check sync integrity" say for an app whose version differs between this computer and the cloud?

Scenarios: [SYNC-054] in [sync.md](sync.md)

Recommendation: Say the check skipped the app because its versions differ.

### Q40. Should "Check sync integrity" show "sync not configured" in red on a computer without a cloud?

Scenarios: [SYNC-057] in [sync.md](sync.md)

Recommendation: Say in plain colour that there is no cloud to check against.

### Q41. Should a channel's error in "Check sync integrity" read in plain words?

Scenarios: [SYNC-058] in [sync.md](sync.md)

Recommendation: Say that the app is not installed in the cloud.

### Q42. Should originals reach the cloud oldest first?

Scenarios: [BYTES-004] in [uploads-and-file-bytes.md](uploads-and-file-bytes.md)

Recommendation: Keep oldest first.

### Q43. Should a member learn that a photo's original is gone when the phone lost it before uploading?

Scenarios: [BYTES-011] in [uploads-and-file-bytes.md](uploads-and-file-bytes.md)

Recommendation: Show that the original is not available anywhere.

### Q44. Should a computer notice and repair a file the cloud's storage lost after the upload?

Scenarios: [BYTES-013] in [uploads-and-file-bytes.md](uploads-and-file-bytes.md)

Recommendation: Keep repair on an app's request; restate the scenario.

### Q45. Should a computer upload a video larger than 5 GB?

Scenarios: [BYTES-017] in [uploads-and-file-bytes.md](uploads-and-file-bytes.md)

Recommendation: Upload large files in parts.

### Q46. Should the Storage page say that the cloud's copy of a video looks damaged?

Scenarios: [BYTES-022] in [uploads-and-file-bytes.md](uploads-and-file-bytes.md)

Recommendation: Say that the cloud's copy looks damaged.

### Q47. Should the cloud check at most 512 files per request before handing out stand-in links?

Scenarios: [BYTES-027] in [uploads-and-file-bytes.md](uploads-and-file-bytes.md)

Recommendation: Keep the cap of 512 checked files per request.

### Q48. What limit should a one-request upload have on a computer?

Scenarios: [BYTES-037] in [uploads-and-file-bytes.md](uploads-and-file-bytes.md)

Recommendation: One limit everywhere that the cloud can take, such as 4 MB.

### Q49. Should the cloud's refusal of a too-large one-request upload name the limit?

Scenarios: [BYTES-038] in [uploads-and-file-bytes.md](uploads-and-file-bytes.md)

Recommendation: The route's limit sits below the function's, and the error names it.

### Q50. Should a computer check a private file's content hash, as the cloud does?

Scenarios: [BYTES-041] in [uploads-and-file-bytes.md](uploads-and-file-bytes.md)

Recommendation: Check the hash on the computer and refuse a mismatch.

### Q51. Should a photo carrying the platform's "keep out of the cloud" mark never reach the cloud's storage?

Scenarios: [BYTES-052] in [uploads-and-file-bytes.md](uploads-and-file-bytes.md)

Recommendation: Keep the scenario as the contract of the enforced mark.

## Answered

None yet.
