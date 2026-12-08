# STA-309 Platform database backups

- ID: STA-309
- Short name: Database backups
- Ticket: STA-309
- Size: normal
- Order: 3
- Step: 6 Reviewer C done (~/projects/starkeep/2026-12-08-sta-309-review-3.md; four commits 2871c4c5..7c99736c, one of which changes logic: 42e078ec adds the error code BUSY to runCloud's busy refusals; tier 3 not run)
- Next: 7 rebase onto main after #271 merges (real worst-case template headroom about 68 bytes after #271), then tier 3 standard and extended, which must run the off/on step (review 2, V2; cleanup added at review 3); PR C must decide the update's handling of BUSY (review 3, C1); owner answered F63 (option 2: prompt, Yes by default), F64, F65 and F67 (option 1) on 2026-12-08, so the next agent records them in requirements R13 and R26 and in the scenarios' intent lines (CLOUD-SETUP-252 changes to the prompt); F62 awaits the owner, with the restore plan for F62 at pipeline/sta-309/restore-plan.md (the coordinator updates owner-questions.md from its draft entry); F66 and F68 still Provisional; the restore document awaits one run on a throwaway cluster, with U6's two checks
- Blocked by: —
- PR: #273 (draft)
- IDs: CLOUD-SETUP-240…259, CLI-060…069, F62…69
- Updated: 2026-12-08 (review 3 done; restore plan for F62 added)

## Request

Owner, verbatim (2026-12-08, answer to STA-295's F50): "Option 1, however instead of a one-off we should add a platform level database backup feature as a preliminary, and then use it. The feature could default to a daily backup with 30 days retention and support backup on demand; the admin could change the backup frequency and retention or turn off the feature completely."

## Intake notes

- STA-309 blocks STA-295's PR C, whose pre-upgrade backup uses this feature's backup on demand (STA-295 `pipeline/sta-295/owner-questions.md`, F50 under "Answered").
- STA-295's step-3 probe (plan on `feat/sta-295-versioned-migrations`) found that AWS Backup takes on-demand backups of a DSQL cluster (3.6 minutes for a small one) and restores only into a new cluster, and that the account holds no backup vault or backup role today.

## Slice B note

- The busy message of `runCloud` says "follow it in admin-web", but slice A builds no admin-web view of backup runs. Slice B adds the view or changes the message (Reviewer C item C2, ~/projects/starkeep/2026-12-08-sta-309-review-3.md).
