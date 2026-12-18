# Decisions: STA-353

### STA-353 · intake · 2026-12-18 — Sequencing with STA-351

- Question: Which of STA-351 (per-app entitlements, paused at step 4 on draft #289) and STA-353 runs first, given that both change the cloud data server's device, mobile and browser branches?
- Alternatives: run STA-353 now and plan its ticket route so that STA-351's entitlement checks apply to it when STA-351 lands; resume STA-351 first and hold STA-353's code until #289 merges; run both at once.
- Choice: run STA-353 now, because the owner asked for STA-353 on 2026-12-18 and STA-351 stays paused. The planner reads #289's branch and builds the ticket route on the branches' shared checks, so whichever feature merges second adds one call rather than a parallel rule set. Spec and plan work collide with nothing.
- Cost to reverse: low, no code exists yet.
- Tags: process

### STA-353 · intake · 2026-12-18 — ID ranges across repositories

- Question: Which ID ranges does STA-353 reserve, when the board's highest-reserved line scans only starkeep-core?
- Alternatives: the next IDs after the core board's line (scenarios 400 and up, F160 and up); ranges above every repository's known use.
- Choice: scenarios 400…429 in core and 430…439 in starkeep-apps, F170…179 and A170…179 (skills FT-16 used F160…169 and A160…169), core Q141…145 and apps Q131…135 (apps branches reach Q126). The apps checkout's remote refs date from 2026-12-12, because github.com refused git connections on 2026-12-18; the apps ranges sit above every apps ID the board records.
- Cost to reverse: low, no ID is used yet.
- Tags: process

### STA-353 · step 1 · 2026-12-18 — A ticket never outlives its sign-in

- Question: How long may a notice ticket last, when the plan sets fifteen minutes and the ID token that the ticket route checks may itself have up to fifteen minutes left?
- Alternatives: a flat fifteen minutes from issue, which lets push access last up to about thirty minutes after "Sign out all devices"; the earlier of fifteen minutes and the presented credential's expiry.
- Choice: the earlier of the two (requirement R19). Push access then ends within the fifteen minutes that ACCESS-008, ACCESS-017 and ACCESS-022 already promise for sync, and a browser copy's push never outlives its sync (ACCESS-420). The cost is an occasional earlier renewal, which a device makes anyway when its token renews.
- Cost to reverse: low, one expression in the ticket route.
- Tags: auth, sync

### STA-353 · step 1 · 2026-12-18 — Arrival bound in the scenarios

- Question: Which bound do the scenarios state for a change that arrives through a notice?
- Alternatives: "within a few seconds" with no number, which no test can decide; about five seconds; about ten seconds.
- Choice: about ten seconds in each `Then` step, with a note that a change usually arrives in two or three seconds (SYNC-402, SYNC-403, SYNC-404, SYNC-407, SYNC-409). A cold start of the cloud data server can take several seconds, and a tier-3 test must not fail on one.
- Cost to reverse: low, scenario text and test thresholds.
- Tags: sync, scenarios

### STA-353 · step 1 · 2026-12-18 — Plan steps 1 and 2 ship as one slice

- Question: Do the plan's step 1 (cloud, exchange publisher, computer) and step 2 (publishers on the other write paths) ship separately?
- Alternatives: two slices as the plan lists them; one slice.
- Choice: one slice (slice A of `requirements.md`, section "Slices"). Step 1 alone stops a connected computer's 30-second timer while cloud app writes, jobs and file arrivals send no notices, so those changes would reach the computer only at the fifteen-minute catch-up. The owner also prefers fewer PRs.
- Cost to reverse: low, no code exists yet.
- Tags: process, sync

### STA-353 · step 1 · 2026-12-18 — No notices offered without the publish grant

- Question: What does a cloud offer when its operator ran `starkeep update --platform` without the bootstrap update, so the publisher lacks its grant?
- Alternatives: offer notices anyway and let devices wait for the catch-up exchange; refuse the platform update; offer no notices until the grant exists.
- Choice: offer no notices until the cloud can send them (requirement R28, SYNC-408). Devices keep today's timer, which keeps today's behaviour. Whether the platform update also warns or refuses is the planner's choice.
- Cost to reverse: low, nothing depends on it yet.
- Tags: sync, upgrade

### STA-353 · step 1 · 2026-12-18 — A notice of an unknown version still triggers an exchange

- Question: What does a device do with a notice whose `v` it does not know?
- Alternatives: ignore it; treat it as "ask for this channel now".
- Choice: treat it as "ask for this channel now" (requirement R3). An exchange is always correct, so a newer cloud never silences an older device.
- Cost to reverse: low, nothing depends on it yet.
- Tags: sync, device

### STA-353 · step 1 · 2026-12-18 — A hidden browser copy stays paused

- Question: Does a browser copy with no visible tab run rounds on notices?
- Alternatives: run a round on each notice while hidden; keep today's pause and catch up when a tab shows.
- Choice: keep today's pause (requirement R16, SYNC-409's note). A hidden copy shows nothing to the member, and the catch-up on showing a tab brings every change. Whether the connection stays open while hidden is the planner's choice.
- Cost to reverse: low, nothing depends on it yet.
- Tags: sync, browser

### STA-353 · step 1 · 2026-12-18 — Scenario files and terms

- Question: Where do the teardown scenario and the term for the notification go, when the brief names `scenarios/sync.md` and `scenarios/users-and-access.md`?
- Alternatives: fold teardown into a requirement with no scenario; add one scenario to `scenarios/cloud-setup.md`, which owns teardown.
- Choice: CLOUD-SETUP-422 in section "Removing the cloud data server" of `scenarios/cloud-setup.md`, because each behaviour lives in the file that owns it. The scenarios call the notification a "change notice" and the MQTT connection a "notice connection", because "push" already names a device's outbound sync in ACCESS-097 and ACCESS-100.
- Cost to reverse: low, nothing depends on it yet.
- Tags: scenarios
