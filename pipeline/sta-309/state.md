# STA-309 Platform database backups

- ID: STA-309
- Short name: Database backups
- Ticket: STA-309
- Size: normal
- Order: 3
- Step: 5 done (review 1 at ~/projects/starkeep/2026-12-08-sta-309-review-1.md: 7 fixes committed, 7 design findings U1 to U7 for the implementer; tier 3 not run)
- Next: implementer addresses review 1's U1 to U7, then 6 Reviewer B (rebase onto main after #271 merges; F62 to F67 still Provisional; the restore document awaits one run on a throwaway cluster, with U6's checks)
- Blocked by: —
- PR: #273 (draft)
- IDs: CLOUD-SETUP-240…259, CLI-060…069, F62…69
- Updated: 2026-12-08 (step 5)

## Request

Owner, verbatim (2026-12-08, answer to STA-295's F50): "Option 1, however instead of a one-off we should add a platform level database backup feature as a preliminary, and then use it. The feature could default to a daily backup with 30 days retention and support backup on demand; the admin could change the backup frequency and retention or turn off the feature completely."

## Intake notes

- STA-309 blocks STA-295's PR C, whose pre-upgrade backup uses this feature's backup on demand (STA-295 `pipeline/sta-295/owner-questions.md`, F50 under "Answered").
- STA-295's step-3 probe (plan on `feat/sta-295-versioned-migrations`) found that AWS Backup takes on-demand backups of a DSQL cluster (3.6 minutes for a small one) and restores only into a new cluster, and that the account holds no backup vault or backup role today.
