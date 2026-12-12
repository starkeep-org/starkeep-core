# STA-295 scenarios for later slices

PR C's scenarios sit in `scenarios/` since step C-0 (2026-12-11), and PR D's since step D-0 (2026-12-12). This file holds the one scenario that no slice has a producer for. Its ID stays reserved. Decision "PR C's and PR D's scenarios leave PR A's branch" in `decisions.md` records why they wait here.

## Waiting for the first upgrade that drops changes

R58's third promise needs this scenario once an upgrade drops a kind of change not yet synced. Release 2's upgrades carry every such change, so no slice of STA-295 has a producer for it (`plan-release-2.md`, C4). Its section text, for the slice that brings such an upgrade: MIGRATE-028 goes into a section "### Changes not yet synced" of `scenarios/data-upgrades.md`, after "Upgrades on a phone", with this introduction: "An upgrade that changes stored data never discards a device's changes not yet synced on its own. Each such upgrade carries them, or drops named kinds of them and tells the member which."

```gherkin
@cloud
Scenario: [MIGRATE-028] A member whose offline changes an upgrade cannot keep is told which changes did not reach the cloud
  # Intent: confirmed
  # Result: no test yet
  # Note: The owner's follow-up on F45 (2026-12-08): each upgrade that changes stored data declares which changes not yet synced it carries and which kinds it drops. Photos on a phone tells the member the same way.
  Given a member made changes offline in an offline-ready app
  And the cloud operator updated the cloud with an upgrade that drops one kind of change not yet synced
  When the member presses "Reload"
  Then the app says "<n> offline changes not kept: <the kind the upgrade names>."
  And the member's other offline changes reach the cloud
```
