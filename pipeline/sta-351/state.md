# STA-351 Per-app entitlements

- ID: STA-351
- Short name: Per-app entitlements
- Ticket: STA-351
- Size: large (platform table, ledger migration, broker checks on six branches, admin-web, consent pages)
- Order: 2 (after STA-295 PR C and PR D; its code stacks on PR D)
- Operator: amkoller
- Status: Paused by the owner on 2026-12-12; STA-295 comes first
- Step: 4, steps S1 to S12 of S20 done
- Next: after #288 merges, move the branch from PR D (4849557b) onto main, run the unit, integration and tier 2 tiers, then start step S13 (plan.md, section "Steps"). Read handoff/4.md first
- Blocked by: the owner's pause, until the STA-295 PRs (#286 and #288) merge
- PR: #289, draft, based on #288
- IDs: ACCESS-260…279, APP-DATA-180…189, SHARED-240…249, APP-LIFE-320…339, CLOUD-SETUP-260…269, CLI-070…079, F90…99, A90…99, core Q72…74, apps Q106…110
- Updated: 2026-12-12 08:31

## Request

Owner, 2026-12-11: "Continue with the work that was dependent on PR 283: the sync push (MQTT) plan, and then the user accounts plan." The accounts plan is step 1 of the sequence in starkeep-internal `plans/brainstorm-accounts-and-roles-2026-12-07.md` (sections "Feature 2: per-app entitlements" and "A possible sequence"), with the owner's answers in starkeep-internal `plans/accounts-and-roles-answers-2026-12-10.md`. Ticket STA-351: "Per-app entitlements: limit which apps each account may use."

Owner, later the same day: push sync (STA-353) waits until the rename fully merges (STA-295 PR C and PR D).

## Intake notes

- Area: broker branches (sign-in start, HMAC, delegated, job, mobile, device), platform tables and their ledger migration (STA-295 release 1 foundation), admin-web account management, connections and job consent pages, installer role grants.
- Collisions: STA-295 PR C (moves platform tables into `platform`, rewrites keys) and PR D (one `app_data` schema). Plan against PR C's result; step 4 starts after PR C merges.
- Not in scope: in-app roles (Feature 3), app-only users (Feature 1), self sign-up (Feature 5). The table's `role` and `source` columns may be planned for them; a departure from the owner's answers is an owner question.
