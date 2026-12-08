# STA-316: decisions

### STA-316 · step 1 · 2026-12-08

- Question: How does Photos' tier-3 run get past the STA-95 browser-key step while Photos pins a published app-client without browser keys?
- Alternatives: (a) the journey gates app-client features that apps adopt after release on the app's adoption; (b) release app-client with browser keys and bump Photos, a manual release and the owner's step; (c) link core's app-client into Photos, uncommitted, for one run.
- Choice: (a). Probe tests unreleased app-client through `workspace:*` and covers every platform feature, so the step keeps running for Probe in core's own tier 3. An app that has not adopted the feature skips the step with a visible skip reason, never a silent pass. The coordinator decided.
- Cost to reverse: low, remove the gate from the STA-95 step in `e2e-aws/src/journey.ts`.
- Tags: e2e, app-client, scope

### STA-316 · step 3 · 2026-12-08

- Question: Which signal tells the journey that an app has adopted an app-client feature?
- Alternatives: the app-client that the app's directory resolves, checked for the feature's marker export; an opt-in field on `JourneyApp`; a probe of the deployed session route.
- Choice: the resolved app-client, because the app's dependency already states the adoption, core keeps no per-app list, and a bump of the dependency turns the step on with no other edit. The workspace app-client always counts as serving every feature, so Probe fails rather than skips when the feature breaks. A route probe would let a broken Probe skip.
- Cost to reverse: low, one function in `e2e-aws/src/app-client-adoption.ts`.
- Tags: e2e, app-client
