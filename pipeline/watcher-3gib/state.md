# Watched files up to 3 GiB

- ID: watcher-3gib
- Short name: Watched files up to 3 GiB
- Operator: amkoller
- Ticket: Linear tools are unavailable.
- Size: tiny
- Order: 1
- Step: 3 done
- Next: Implement the watched file limit and integration tests.
- Blocked by: —
- PR: —
- IDs: BYTES-350…354, F110…119, A110…119, Q116…120
- Updated: 2026-12-14

## Request

STA 192 is a different issue and I believe one already fixed.

This 100 MB limit on watched data is far too low. Increase it to 3 GB, and use the coordinator skill to open and ready a PR on core.
