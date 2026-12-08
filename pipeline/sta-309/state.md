# STA-309 Platform database backups

- ID: STA-309
- Short name: Database backups
- Ticket: STA-309
- Size: normal
- Order: 3
- Step: 6 Reviewer B done (~/projects/starkeep/2026-12-08-sta-309-review-2.md; seven commits af5ee2fa..1b492c8f, two of which change logic: af5ee2fa, ca873884; tier 3 not run)
- Next: 6 Reviewer C on Reviewer B's commits; then rebase onto main after #271 merges (real worst-case template headroom about 68 bytes after #271); tier 3 must run the new off/on step (review 2, V2); F62 to F68 still Provisional, F68's text corrected at review 2; the restore document awaits one run on a throwaway cluster, with U6's two checks
- Blocked by: —
- PR: #273 (draft)
- IDs: CLOUD-SETUP-240…259, CLI-060…069, F62…69
- Updated: 2026-12-08 (review 2 done)

## Request

Owner, verbatim (2026-12-08, answer to STA-295's F50): "Option 1, however instead of a one-off we should add a platform level database backup feature as a preliminary, and then use it. The feature could default to a daily backup with 30 days retention and support backup on demand; the admin could change the backup frequency and retention or turn off the feature completely."

## Intake notes

- STA-309 blocks STA-295's PR C, whose pre-upgrade backup uses this feature's backup on demand (STA-295 `pipeline/sta-295/owner-questions.md`, F50 under "Answered").
- STA-295's step-3 probe (plan on `feat/sta-295-versioned-migrations`) found that AWS Backup takes on-demand backups of a DSQL cluster (3.6 minutes for a small one) and restores only into a new cluster, and that the account holds no backup vault or backup role today.
