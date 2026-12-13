# STA-392 Stale local services and own-address moves

- ID: STA-392
- Short name: Stale local services and own-address moves
- Ticket: STA-392
- Size: tiny, fast track (three small fixes batched in one PR, one combined document for steps 1 to 3)
- Order: 1 (the owner asked for it now, 2026-12-13)
- Operator: amkoller
- Status: Step 7 done: every tier passed on 42a6a171, tier 3 extended on `sktest` green and torn down; F102 copied to `scenarios/questions.md` as Q111
- Step: 7 test tiers and PR
- Next: the coordinator runs the merge gate (step 8) and starts the hosted CI run; Q111 (F102) stays open, Merge-safe, and goes into `local-questions.md`
- Blocked by: nothing
- PR: #291 (draft)
- IDs: CLI-080…089, LDS-170…179, APP-LIFE-340…349, SYNC-100…109, F100…109, A100…109, core Q111…115
- Updated: 2026-12-13 16:10

## Request

Owner, 2026-12-13, after the findings in ~/projects/starkeep/2026-12-13-photos-sync-and-cloud-sign-in-findings.md:

- "The update should restart local services whenever they run older code than the checkout, not only when it pulls new code."
- "The platform shouldn't move an app to its own address if the app can't read the cookies used there."

"Since these are both small fixes, lets try to complete them now with the coordinator. In addition regarding the stale local data server, nothing in admin-web indicated (let alone warned) that the local data store was stale, everything just looked normal. And the CLI doctor command said everything was fine, see below. We should warn in those two places, and maybe other places, when we detect this or similar conditions."

`starkeep doctor` then printed "ok Port 9820 data-server runs on it" and "Everything checks out." while the local data server ran Dec 10 code and every cloud sync failed with 426 (sync version 1 against the cloud's 2).

The owner is low on tokens: keep the run lean. The weekly allowance stood at 92% against the 95% cap at intake.

## Intake notes

- Area: `packages/cli` (platform update restart condition, `doctor`), the local services' version reporting (data server, Drive), admin-web status display, the own-address move in the app install/update path (`ownAddress`, STA-95), app-client cookie support detection.
- Collisions: STA-295 PR C (#286) and PR D (#288) and STA-351 (#289) are open; their areas are migrations, the platform schema and entitlements. Check `packages/cli/src/commands/platform.ts` and the install path against #286 and #288 before planning.
- Not in scope: a Photos release on a current app-client (the owner's own decision in the findings document), and restarting the operator's live local services.
