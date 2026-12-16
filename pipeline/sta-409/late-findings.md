# STA-409 late findings

## Step 7: test tiers

1. The integration tier failed 3 tests of `cloud-app-data-migration.test.ts` on f96cef86, because the tests expected `0003_app_data` to be the last migration and migration `0004_own_address_moved_at` now runs after it. No step before step 7 ran the integration tier, so the failure reached the shipper; the tests now expect every migration from the named one on. [fixed]
