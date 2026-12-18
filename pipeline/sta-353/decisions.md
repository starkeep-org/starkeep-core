# Decisions: STA-353

### STA-353 · intake · 2026-12-18 — Sequencing with STA-351

- Question: Which of STA-351 (per-app entitlements, paused at step 4 on draft #289) and STA-353 runs first, given that both change the cloud data server's device, mobile and browser branches?
- Alternatives: run STA-353 now and plan its ticket route so that STA-351's entitlement checks apply to it when STA-351 lands; resume STA-351 first and hold STA-353's code until #289 merges; run both at once.
- Choice: run STA-353 now, because the owner asked for STA-353 on 2026-12-18 and STA-351 stays paused. The planner reads #289's branch and builds the ticket route on the branches' shared checks, so whichever feature merges second adds one call rather than a parallel rule set. Spec and plan work collide with nothing.
- Cost to reverse: low; no code exists yet.

### STA-353 · intake · 2026-12-18 — ID ranges across repositories

- Question: Which ID ranges does STA-353 reserve, when the board's highest-reserved line scans only starkeep-core?
- Alternatives: the next IDs after the core board's line (scenarios 400 and up, F160 and up); ranges above every repository's known use.
- Choice: scenarios 400…429 in core and 430…439 in starkeep-apps, F170…179 and A170…179 (skills FT-16 used F160…169 and A160…169), core Q141…145 and apps Q131…135 (apps branches reach Q126). The apps checkout's remote refs date from 2026-12-12, because github.com refused git connections on 2026-12-18; the apps ranges sit above every apps ID the board records.
- Cost to reverse: low; no ID is used yet.
