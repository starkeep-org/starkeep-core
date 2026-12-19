# Decisions: STA-424

### STA-424 · intake · 2026-12-18 — Fast track with the Drive defect

- Question: Does STA-424 run as a fast track, and does it carry STA-181's Drive fix?
- Alternatives: a normal feature with separate requirements, plan and review steps; a fast track for the cloud part only, with STA-181 separate; one fast track for the cloud, the local data server and Drive.
- Choice: one fast track for all three surfaces, because the investigation settled the problem and the fix options, every surface needs the same response rule, and the owner prefers fewer PRs. The reviews and the merge gate still apply.
- Cost to reverse: low; no code exists yet.
- Tags: process, security

### STA-424 · intake · 2026-12-18 — Order against STA-353

- Question: STA-353 (push sync) also changes `cloud-data-server-program.ts`, `api-handler.ts` and the local data server. Which merges first?
- Alternatives: STA-424 first, STA-353 rebases; STA-353 first.
- Choice: STA-424 first, because it closes a security flaw on every cloud deployment and its change is small. STA-353 rebases onto it before step 7.
- Cost to reverse: low.
- Tags: process

### STA-424 · intake · 2026-12-18 — ID ranges

- Question: Which ID ranges does STA-424 reserve?
- Alternatives: the next IDs after STA-353's ranges; any free numbers.
- Choice: scenarios 440…449, F180…189, A180…189, core Q146…150, the next ranges above STA-353's reservations in every repository.
- Cost to reverse: low; no ID is used yet.
- Tags: process

### STA-424 · fast track · 2026-12-18 — A viewer-response function, not a headers policy

- Question: Which edge mechanism stops script in `common-data/*` files while photos, PDFs and video keep showing?
- Alternatives: a response headers policy with `nosniff` and `CSP: sandbox` (findings option A); the same with `sandbox allow-same-origin`; the same with `script-src 'none'`; the findings' viewer-response function that downloads HTML (option C); a viewer-response function that sandboxes every type except video and audio (C2).
- Choice: C2. The local browser check showed that Chrome and Chromium never load a video opened in a tab under plain `sandbox`, which breaks SHARED-440. `allow-same-origin` let a stored page's image request carry the member's cookie. `script-src 'none'` leaves forms and frames live. C would change the type apps receive for every type outside its allowlist. C2 costs $0.10 per million file responses beyond the account's free 2,000,000 function invocations a month (AWS pay-as-you-go pricing page, read 2026-12-18). It passes 10 cents a month only above about 33,000 extra file responses a day, which a typical deployment likely stays far below, so it is under the owner's cost bar.
- Cost to reverse: low; the function is one resource and one module.
- Tags: security, cloud, cost

### STA-424 · fast track · 2026-12-18 — Six-hour cap on file links

- Question: What bound do the file-url routes put on a link's lifetime?
- Alternatives: six hours with a 60-second floor, as `content-url` already clamps; one hour, the default; a cap without a floor.
- Choice: six hours with a 60-second floor, on the cloud's and the local data server's `file-url` and `file-urls` and on the local app-data file-url routes, which mint the same tokens. One helper per server serves every route. No first-party caller asks for more than an hour. The answer's `expiresIn` states the clamped value.
- Cost to reverse: low; one constant.
- Tags: security, api

### STA-424 · fast track · 2026-12-18 — Unbounded lifetime is a defect

- Question: Does the unbounded link lifetime get an `# Intent: confirmed` scenario before the fix changes it (section "Step 2: Scenarios")?
- Alternatives: a confirmed scenario of today's unbounded lifetime, committed first; no such scenario, because today's lifetime breaks the flow's own design.
- Choice: no such scenario. SHARED-088 promises a time-limited URL, and a URL that works until 2262 breaks that design. SHARED-443 states the bound.
- Cost to reverse: low.
- Tags: scenarios

### STA-424 · fast track · 2026-12-18 — Option D stays a follow-up

- Question: Does the fix also pin a response type at `signCommonDataCloudFrontUrl`, as the reporter proposed?
- Alternatives: pin the type now; leave it as a follow-up ticket.
- Choice: a follow-up ticket. Links issued before the fix keep their stored type until they expire, so only the edge rule covers them. Pinning needs each caller's record type, which `GET /files/<key>/presign` lacks, and changes every cache key once.
- Cost to reverse: low; the follow-up adds to the signer only.
- Tags: security

### STA-424 · fast track · 2026-12-18 — One rule module for the local data server and Drive

- Question: Where does the response rule live?
- Alternatives: a module in `@starkeep/protocol-primitives`, which all three surfaces depend on; a module in `@starkeep/app-client`, which the local data server has only as a development dependency; a copy per surface.
- Choice: `packages/protocol-primitives/src/file-response/headers.ts`. The cloud function's code interpolates its constants, as `site-headers-function.ts` does.
- Cost to reverse: low.
- Tags: architecture

### STA-424 · fast track · 2026-12-18 — Drive reads the record's type

- Question: Where does Drive get the type it serves a file under, once it ignores the link's `type`?
- Alternatives: the data server's `GET /data/records/:id`; a new `type` field in the `file-url` answer.
- Choice: `GET /data/records/:id`, because it exists and leaves the app-facing `file-url` answer unchanged. The route makes one more local request per opened file.
- Cost to reverse: low.
- Tags: drive

### STA-424 · step 4 · 2026-12-18 — One lifetime helper for both servers

- Question: Where does `fileUrlLifetime` live, which `fast-track.md` section "Lifetime clamp in the cloud" places in `api-handler.ts` and the local data server separately?
- Alternatives: one helper per server, as the plan says; one helper in `packages/protocol-primitives/src/file-response/lifetime.ts` beside the response rule, which both servers already import.
- Choice: one helper in `protocol-primitives`, because the two servers must apply the same bound, and two copies can drift. The cloud's `VARIANT_URL_TTL_SECONDS` and the helper's maximum stay equal at six hours. The local data server's `createFileToken` also calls the helper, so no local route mints a longer read token.
- Cost to reverse: low; two call sites move back to local copies.
- Tags: architecture, security

### STA-424 · step 4 · 2026-12-18 — Drive's file link drops its type

- Question: Does Drive's listing keep putting the record's type into each file link, once the file route ignores it?
- Alternatives: keep the parameter, which the route no longer reads; drop it from `fileLinkHref`, so the link carries only the file's name.
- Choice: drop it, because a parameter the route ignores suggests that the link steers the served type, which DRIVE-440 forbids. The route reads the record through `GET /data/records/:id` in parallel with `file-url`.
- Cost to reverse: low; one helper and its tests.
- Tags: drive, security

### STA-424 · step 4 · 2026-12-18 — Cloud file headers assert on a cache hit in tier 3

- Question: How does the tier-3 journey check that the edge rule covers cached copies and links minted before a fetch (SHARED-442, assumption C1)?
- Alternatives: one fetch per file; a first fetch, a poll until CloudFront answers from its cache, and a second fetch, each checked against `fileResponseSecurityHeaders`.
- Choice: the second, for a page, a drawing, a video and a photo, each created in the cloud through the cloud's own upload route. The step also shows whether S3 serves each file under the type its uploader sent, which the video's exemption relies on.
- Cost to reverse: low; one journey step.
- Tags: tests, cloud

### STA-424 · step 4 · 2026-12-18 — Drive downloads before F181's answer

- Question: Does `fast-track.md` step 6 wait for the owner's answer to F181, as the fast track said, or apply F181's recommendation (option 1, downloads) now?
- Alternatives: leave DRIVE-036 failing under its `it.fails` marker until the owner answers; apply option 1 now and revert it on a different answer.
- Choice: apply option 1 now (commit 5fce66d6). F181 is Merge-safe, so the change may merge before the answer, and the step-4 brief said to build the recommendation. Waiting would leave Drive serving pages and drawings inline under the sandbox, which the recommendation calls the worse experience, and would hold the fast track open for a choice that costs one small commit to reverse. Review 1 (finding 4) found the departure from `fast-track.md` without an entry, so step 6 logged this entry and updated `fast-track.md` in sections "Requirements" (item 11), "Owner questions", "Design", "Test plan" and "Steps" (item 6).
- Cost to reverse: low; on option 2, revert the download branch in `apps/drive/src/routes/record-file.ts` and `savesAsDownload`, and rewrite DRIVE-036 and its test.
- Tags: drive, process

### STA-424 · step 6 · 2026-12-18 — One agent ran reviews 2 and 3

- Question: Who reviews Reviewer B's commits, when the step-6 brief gives both the design finding and the step-6 reviews to one agent and step agents cannot start subagents?
- Alternatives: stop after review 2 and leave review 3 to a fresh agent; run review 3 in the same agent on Reviewer B's commits only.
- Choice: the same agent ran review 3, because the brief named the step-6 reviews, Reviewer B's commits change only a test name, scenario marks and a guide paragraph, and review 3 still found and fixed one inaccuracy. The coordinator may order a fresh review of commits b2230299, 0ce6c38c and 742cc96f if it judges the arrangement too thin; none of the three changes product code.
- Cost to reverse: low; a fresh review covers three small commits.
- Tags: process, review

### STA-424 · step 6 · 2026-12-18 — The coordinator accepts reviews 2 and 3 without a fresh review

- Question: Does the coordinator order a fresh review of commits b2230299, 0ce6c38c and 742cc96f, which one agent both wrote and reviewed?
- Alternatives: start a fresh reviewer on the three commits; accept review 3 and go to step 7.
- Choice: accept review 3. The three commits change a test name, scenario marks and two guide sentences, no product code, and tier 3 at step 7 reruns the tests they touch.
- Cost to reverse: low; a fresh review of three small commits can still run before the PR.
- Tags: process, review

### STA-424 · step 7 · 2026-12-18 — Local CI checks without the model check and the copied-out example

- Question: Which jobs of the `CI` workflow does the shipper run locally on the final head before opening the PR?
- Alternatives: every job, including the exchange-round model check and the copied-out example app; every job but those two.
- Choice: every job but those two: changesets, format, scenarios, icons, the vendored-package check, lint and typecheck, unit, both integration jobs, browser (Chromium and Firefox), tier 2 and the example app's tier 2. The branch changes neither the exchange-round protocol nor its specification, and the copied-out example installs every core package from npm, so neither job reads the change. This machine also holds no `tla2tools.jar`. The hosted run at the merge gate runs both jobs.
- Cost to reverse: low; either job can run locally before the merge.
- Tags: process, ci

### STA-424 · step 8 · 2026-12-19 — No review for four record commits after review 3

- Question: Do 1e2150d0, 0d73e66d, 457fd97b and 08d4f018, which landed after review 3, need a fourth review?
- Alternatives: order a short review of the four commits; exempt each by section "Reviews: judgment over ritual" of the coordinator skill.
- Choice: exempt each. The four commits hold run records, scenario marks and intent, the owner's answer to F181, decision entries and state. None changes product code or a test.
- Cost to reverse: low, one short review.
- Tags: process, review

- Review exemption: 1e2150d08679 — one run-log line only; no code or test changed; by the first bullet's judgment that non-logic changes need no review
- Review exemption: 0d73e66d5148 — the owner's answer to F181, the matching intent mark of DRIVE-036 and its question entry, and state; no code or test changed; first bullet
- Review exemption: 457fd97b9bf2 — run records, scenario marks and the fast-track document's record of the 304 probe; no code or test changed; first bullet
- Review exemption: 08d4f018120d — run records, a decision entry and state only; no code or test changed; first bullet
