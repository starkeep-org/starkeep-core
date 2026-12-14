# Watched files up to 3 GiB

- ID: watcher-3gib
- Short name: Watched files up to 3 GiB
- Operator: amkoller
- Ticket: #292
- Size: tiny
- Order: 1
- Step: 7 local test tiers passed
- Next: Verify hosted CI and the merge gate.
- Blocked by: —
- PR: [Watch files through 3 GiB](https://github.com/starkeep-org/starkeep-core/pulls?q=is%3Apr+head%3Afix%2Fgh-292-watcher-3gib)
- IDs: BYTES-350…354, F110…119, A110…119, Q116…120
- Updated: 2026-12-14

## Request

STA 192 is a different issue and I believe one already fixed.

This 100 MB limit on watched data is far too low. Increase it to 3 GB, and use the coordinator skill to open and ready a PR on core.
