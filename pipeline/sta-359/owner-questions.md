# STA-359 owner questions

## Needs an answer

## Proceeding on a recommendation

### F80. Does a reinstalled app keep its local address? — STA-359 B4 (APP-LIFE-063), Merge-safe

Problem: On a computer, reinstalling an app gives it a new port. An app's first port is a hash of its app id, and later starts reuse the recorded port. An uninstall retires the recorded port for good, so the reinstall cannot take its hash port back and moves to the next free one (`packages/operator/src/app-ports.ts`, header comment). The app's browser storage stays behind at the old address, so the reinstalled app starts with an empty browser cache, and its old offline copy is orphaned. Scenario APP-LIFE-063 says the app keeps its port; today's code gives a new one (STA-161, confirmed by a test).

The code's recorded reason for a new port is "the reinstalled app's local data is gone". Since kept-data uninstalls (APP-LIFE-138, APP-LIFE-142), that holds only after "Delete data".

- Option A: Always keep the old port.
- Option B: Keep the old port when the reinstall brings back kept data; give a fresh port after "Delete data".
- Option C: Keep today's behaviour (new port on every reinstall) and change APP-LIFE-063.
- Recommendation: B, because browser storage then always matches the app's data. After "Delete data", the old browser storage would pair stale cached items with an empty library; B avoids that, A does not.
- Scope: Merge-safe. STA-359 only adds tests. The tests follow the scenario (A and B both keep them); C reverts two tests and the scenario line. The fix itself is STA-161's.

Answer:

## Answered
