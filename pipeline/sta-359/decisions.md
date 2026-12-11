# STA-359 decisions

### D1. STA-359 plan · 2026-12-11

- Question: What does a test assert for the 99 rows whose scenarios carry `# Intent: unclear`?
- Alternatives: assert the scenario as written, which states the recommended behaviour; keep those rows on their `# Review:` lines until the owner answers each question.
- Choice: assert the scenario as written, because the owner asked for tests now, and most claims, such as raw error text or a missing message, fail under every option the questions offer. A later answer that picks another behaviour changes the test and the `# Defect:` text in the same commit as the scenario.
- Cost to reverse: low; an answer touches one scenario and one test.
- Tags: scenarios, tests

### D2. STA-359 plan · 2026-12-11

- Question: What happens to a passing test that asserts the failure a suspected defect line claims, such as `apps/admin-web/__tests__/integration/daemon-pinned.test.ts` for APP-LIFE-060?
- Alternatives: rewrite the test's assertion to the scenario's outcome under the expected-failure marker; keep the test and add a second, correct test beside it.
- Choice: rewrite, because section "Write tests" of the `test-changes` skill forbids asserting today's output, and a kept wrong test would break as soon as the fix lands. For APP-LIFE-063 the implementer first looks for a recorded reason to retire the port, and raises an owner question if one exists.
- Cost to reverse: low.
- Tags: tests

### D3. STA-359 plan · 2026-12-11

- Question: How does a confirmed row get its `fails as expected` mark, when Vitest's JSON report shows an `it.fails` test as passed?
- Alternatives: teach `scripts/scenario-marks.mjs` to recognise expected-failure tests and take the defect from the scenario's `# Defect:` line; write those marks by hand; wrap every confirming test in a helper that reports a custom status.
- Choice: teach the tool (batch B1), because the README forbids hand edits to marks the tool writes, and a helper would replace the profile's `<expected-failure marker>` (`it.fails`). The tool also turns an expected failure that passes into a failing mark, so a fix shows at once.
- Cost to reverse: low; the change stays inside the marks tool and its tests.
- Tags: tooling, scenarios

### D4. STA-359 plan · 2026-12-11

- Question: Where does starkeep-apps get its marks tool, which its README requires with the first `# Test:` lines?
- Alternatives: batch B7 in the apps PR, copied from core after B1; a separate apps PR before the test batches; postpone `# Test:` lines in apps.
- Choice: B7 in the apps PR, because the README ties the tool to the first test lines, and a separate PR would add a level to a stack that already waits on #91. The copy reads Vitest, Jest, Playwright and JUnit reports, because the apps batches run all four.
- Cost to reverse: low.
- Tags: tooling, process

### D5. STA-359 plan · 2026-12-11

- Question: Do the four STA-95 rows (APP-LIFE-289, APP-LIFE-290, APP-LIFE-291, APP-LIFE-295), which name parts of the own-address feature that STA-95 still builds, belong in this feature?
- Alternatives: test them here in B5; leave them to STA-95 PR 6.
- Choice: test them here, because the owner asked for every suspected defect, and APP-LIFE-289's cited test already asserts the claimed gap. STA-95 PR 6 then turns the expected failures into passes. The branch that merges second rebases over the shared admin-web test file.
- Cost to reverse: low; four rows move to STA-95.
- Tags: tests, collision

### D6. STA-359 plan · 2026-12-11

- Question: Which tier tests a row whose full scenario needs a cloud or a device, but whose claimed failure sits in code that a unit test reaches?
- Alternatives: the unit tier with a `# Coverage: partial.` line; the tier that covers the whole scenario.
- Choice: the unit tier, by rule 1 of section "Choose and run a tier" of the `test-changes` skill: run the cheapest tier that observes the claim. Only BYTES-038 and PHOTOS-LIB-076 need tier 3, because only the real Lambda shows the request-size limit.
- Cost to reverse: low; a row can gain a slower test later.
- Tags: tests, environments

### D7. STA-359 plan · 2026-12-11

- Question: How does a ticket that carries several rows close?
- Alternatives: close when every row is disconfirmed; close per row by splitting the ticket.
- Choice: close only when every row is disconfirmed, and otherwise comment with each row's result, because splitting 13 tickets adds tickets to a Linear workspace near its free limit.
- Cost to reverse: low.
- Tags: tickets
