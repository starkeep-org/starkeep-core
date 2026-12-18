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
