# STA-309 Platform database backups

- ID: STA-309
- Short name: Database backups
- Ticket: STA-309
- Size: normal
- Order: 3
- Step: 7 shipper done (rebased onto main 6d006a8b after #254 merged, without conflicts; unit tier green at ee063cf8, 6281/0/0; tier 3 standard green on sktest95 at 778d787b, 168/0/1, stack kept up; earlier on 9946352c: tier 3 standard green at 1d79ee32 after one ECONNRESET rerun, 168/0/1; restore document run once on a throwaway cluster from sktest's backup and corrected, 68098d87; tier 3 extended green from cold at c6ee3aab, 169/0/0; sktest torn down)
- Next: owner review of #273 and marking it ready; PR C (STA-295) decides the update's handling of BUSY (review 3, C1); STA-339 builds the recover command for BACKUP-015 and BACKUP-016; Slice C follows the F66 spike and waits for STA-340; STA-338 fixes the TypeScript listing's read of a missing vault; operators run `starkeep update --platform --bootstrap` to gain backups
- Blocked by: —
- PR: #273 (draft)
- IDs: CLOUD-SETUP-240…259, CLI-060…069, F62…69
- Updated: 2026-12-09 (step 7: rebase onto 6d006a8b, unit and tier 3 standard reruns; earlier: rebase, owner answers F62 to F68, plan-tagging fix, restore run, tier 3 standard and extended)

## Request

Owner, verbatim (2026-12-08, answer to STA-295's F50): "Option 1, however instead of a one-off we should add a platform level database backup feature as a preliminary, and then use it. The feature could default to a daily backup with 30 days retention and support backup on demand; the admin could change the backup frequency and retention or turn off the feature completely."

## Intake notes

- STA-309 blocks STA-295's PR C, whose pre-upgrade backup uses this feature's backup on demand (STA-295 `pipeline/sta-295/owner-questions.md`, F50 under "Answered").
- STA-295's step-3 probe (plan on `feat/sta-295-versioned-migrations`) found that AWS Backup takes on-demand backups of a DSQL cluster (3.6 minutes for a small one) and restores only into a new cluster, and that the account holds no backup vault or backup role today.

## Slice B note

- The busy message of `runCloud` says "follow it in admin-web", but slice A builds no admin-web view of backup runs. Slice B adds the view or changes the message (Reviewer C item C2, ~/projects/starkeep/2026-12-08-sta-309-review-3.md).
