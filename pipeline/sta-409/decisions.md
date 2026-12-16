# Decisions: STA-409

### STA-409 · step 1 · 2026-12-16

- Question: How soon must an address change reach members after the cloud operator's command reports success (requirement 5)?
- Alternatives: within one minute, with the command waiting when the replacement needs longer; no bound, accepting whatever the replacement's propagation takes; within five minutes.
- Choice: one minute, because the scenarios of own addresses state that the new address works once the command finishes (APP-LIFE-292, APP-LIFE-294), and the KeyValueStore met that within seconds (assumption 9). A longer bound would let a member who follows the command's closing address land on the old one. The bound decides no stored record or value.
- Cost to reverse: low, one value in the plan and in the tier-3 retries.
- Tags: cloud, own-address, timing

### STA-409 · step 1 · 2026-12-16

- Question: How do the fix's tests exercise the upgrade of a deployment that holds the old store, without creating stores that bill calls (requirement 10)?
- Alternatives: run the real upgrade once on the kept-up `sktest` stack, which already holds a store, and cover the rest with fakes; add a tier-3 run that installs the previous release and then updates it.
- Choice: the kept-up `sktest` stack, because a previous-release run creates a new store and bills about 60 calls each time, which breaks the goal the fix serves. The kept-up stack takes the real upgrade only once.
- Cost to reverse: low, a test plan choice.
- Tags: test, cloud, cost
