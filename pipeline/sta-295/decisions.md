# STA-295 decisions

### STA-295 · step 2 · 2026-12-07 19:36 — where the upgrade scenarios live

- Question: Which scenario file owns store upgrades, version refusals and the move's data outcomes?
- Alternatives: a new file `scenarios/data-upgrades.md` with the reserved `MIGRATE` prefix; spreading them over `local-data-server.md` (computers), `sync.md` (phones) and `cloud-setup.md` (the cloud).
- Choice: The new file, because phone upgrades and the cloud's database record have no owning file, and one file keeps each store's upgrade behaviour side by side. `sync.md` keeps the sync version gate (SYNC-075 to SYNC-088), `cloud-setup.md` keeps the update command's flow (CLOUD-SETUP-211 to CLOUD-SETUP-227), and `shared-data.md` keeps file and public links (SHARED-215 to SHARED-217). The reserved LDS, CLI and APP-DATA ranges stay unused.
- Cost to reverse: low, moving scenarios between files keeps their IDs only if the prefix table moves too.
- Tags: process, scenarios

### STA-295 · step 1 · 2026-12-07 19:36 — scenario IDs in PR B

- Question: Does PR B give the renamed `shared-data.md` a new ID prefix?
- Alternatives: keep the `SHARED` prefix and every ID, renaming only the file to `common-data.md`; introduce a `COMMON-DATA` prefix and renumber.
- Choice: Keep the prefix and IDs, because the standard forbids changing a committed ID and starkeep-apps cites 27 `SHARED-` IDs.
- Cost to reverse: medium, a renumbering touches every cross-repository link.
- Tags: process, scenarios

### STA-295 · step 2 · 2026-12-07 19:36 — wire names for the sync version

- Question: What are the header and the health field that carry the sync version called?
- Alternatives: `Starkeep-Sync-Version` and `syncProtocolVersion`; `X-Starkeep-Sync` and `sync`.
- Choice: `Starkeep-Sync-Version` and `syncProtocolVersion`, because they match the constant `SYNC_PROTOCOL_VERSION` and the existing health field style beside the protocol version.
- Cost to reverse: low before release 1 ships; after it ships, a rename needs a sync version bump.
- Tags: protocol

### STA-295 · step 2 · 2026-12-07 19:36 — copy and the backup's name

- Question: What does a computer and a phone show for the sync gate and a migration, and what is the backup file called?
- Alternatives: the copy in SYNC-075, SYNC-077 to SYNC-079 and MIGRATE-011 ("Update required" with one sentence naming the side to update, "Upgrading" on the badge) and `data.db.before-<migration ID>`; longer explanations and a timestamped backup name.
- Choice: The short copy, by the coordinator's UI copy rules (one short sentence only for a state a user would misread), and a backup name that says which upgrade it precedes.
- Cost to reverse: low, copy and a file name.
- Tags: ui

### STA-295 · step 1 · 2026-12-07 19:36 — admin-web's redeploy and breaking migrations

- Question: May admin-web's cloud redeploy run a pending breaking migration?
- Alternatives: refuse and name `starkeep update --platform` (CLOUD-SETUP-218); let admin-web run the whole breaking flow with its own confirmation and maintenance window.
- Choice: Refuse, because the plan runs release 2 through the command alone, and a second surface doubles the confirmation, the maintenance window and the restore refusal. Additive migrations still run from admin-web's redeploy.
- Cost to reverse: medium, admin-web would need the command's flow.
- Tags: ui, data

### STA-295 · step 1 · 2026-12-07 19:36 — the two bootstrap phases

- Question: How does one checkout pick between the phase-one and the phase-two bootstrap templates?
- Alternatives: phase two only after the cloud ledger records the cleanup (CLOUD-SETUP-226, CLOUD-SETUP-227); a separate release for phase two.
- Choice: Gate on the cleanup, because phase two before the cleanup would deny the cleanup's own deletes under `shared/`, and a separate release adds a third upgrade step for every operator.
- Cost to reverse: low, the planner may still split phase two into a later release.
- Tags: infrastructure

### STA-295 · step 1 · 2026-12-07 19:36 — release 1 and the bootstrap version

- Question: Does release 1 require a bootstrap update?
- Alternatives: no minimum in release 1, so a stack without the output passes (R25); require the first `BOOTSTRAP_VERSION` in release 1.
- Choice: No minimum, because release 1 changes no permission, and STA-148's answered F33 already keeps upgrades free of a required bootstrap step. The check still works without AWS credentials (CLOUD-SETUP-217), because CLOUD-SETUP-162 lets an update go on without them.
- Cost to reverse: low, one constant.
- Tags: infrastructure

### STA-295 · step 1 · 2026-12-07 19:36 — the phone in release 1, and app migrations

- Question: Does release 1 need a Photos mobile change, and which slice builds app-registered migrations?
- Alternatives: a dependent starkeep-apps change after core's release 1 (PR A-apps), with app namespaces in PR A's runner; leave the phone until release 2.
- Choice: PR A-apps with namespaces in PR A, because the plan needs every release-1 device to understand "Update required" before release 2, and the runner's interface for app migrations belongs with the runner.
- Cost to reverse: low.
- Tags: device, process

### STA-295 · step 1 · 2026-12-07 19:36 — user-visible words after the rename

- Question: Which words replace "shared records" in user-visible copy in PR B?
- Alternatives: plain words such as "files" or "library" (Drive's "No shared records yet." becomes "No files yet."); "common records" in the UI.
- Choice: Plain words, because the plan reserves "common data" for code and allows a different end-user label, and UI copy stays minimal.
- Cost to reverse: low, copy.
- Tags: ui

### STA-295 · step 2 · 2026-12-07 19:36 — PR C's scenarios on this branch

- Question: Do PR B's and PR C's scenarios wait for their own branches?
- Alternatives: write PR C's scenarios now, marked `no test yet`, on this branch; write only PR A's.
- Choice: Write them now, because the brief asks for them and the owner's decisions settle their intent. They merge with PR A unless the planner moves them to PR C's branch; CLOUD-RUN-080's path edit waits for PR C, because the scenario passes today.
- Cost to reverse: low, moving scenarios between branches.
- Tags: process, scenarios

### STA-295 · step 1 · 2026-12-07 19:36 — devices that skip release 1

- Question: Should release 2's upgrade warn about devices that never sent a sync version?
- Alternatives: no warning, a non-goal; list such devices in the upgrade's report.
- Choice: No warning, because such a device keeps every change and recovers by updating, and the plan names no such report.
- Cost to reverse: low, an extra report line.
- Tags: data
