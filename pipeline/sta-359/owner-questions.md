# STA-359 owner questions

## Needs an answer

## Proceeding on a recommendation

### F80. Does a reinstalled app keep its local address? — STA-359 B4 (APP-LIFE-063), Merge-safe

Repository question: Q65 in `scenarios/questions.md`.

Problem: On a computer, reinstalling an app gives it a new port. An app's first port is a hash of its app id, and later starts reuse the recorded port. An uninstall retires the recorded port for good, so the reinstall cannot take its hash port back and moves to the next free one (`packages/operator/src/app-ports.ts`, header comment). The app's browser storage stays behind at the old address, so the reinstalled app starts with an empty browser cache, and its old offline copy is orphaned. Scenario APP-LIFE-063 says the app keeps its port; today's code gives a new one (STA-161, confirmed by a test).

The code's recorded reason for a new port is "the reinstalled app's local data is gone". Since kept-data uninstalls (APP-LIFE-138, APP-LIFE-142), that holds only after "Delete data".

- Option A: Always keep the old port.
- Option B: Keep the old port when the reinstall brings back kept data; give a fresh port after "Delete data".
- Option C: Keep today's behaviour (new port on every reinstall) and change APP-LIFE-063.
- Recommendation: B, because browser storage then always matches the app's data. After "Delete data", the old browser storage would pair stale cached items with an empty library; B avoids that, A does not.
- Scope: Merge-safe. STA-359 only adds tests. The tests follow the scenario (A and B both keep them); C reverts two tests and the scenario line. The fix itself is STA-161's.

Answer:

### F81. Does an original stay on the computer after an app read it only to make a smaller copy? — STA-359 B20 (PHOTOS-IMPORT-045, RESIDENCY-145), Merge-safe

Repository question: Q66 in `scenarios/questions.md`. The answer also settles starkeep-apps Q13.

Problem: A phone's video uploads to the cloud, and Photos on the computer fetches the original to make the playable copy. The original then stays on the computer, although the computer's settings keep no video originals, and the disk fills with files that the member never opened there. Only "Free up space" removes them (STA-206, confirmed by a core test).

Two statements of the intended behaviour conflict. Apps question Q13 recommends that the original leaves once the playable copy is made (PHOTOS-IMPORT-045). Core says that an original a member opens once opens offline from then on (RESIDENCY-014) and counts among the originals here (RESIDENCY-144). The core test "brings an original here when something reads it, and keeps it" applies the core rule to every read, whoever asks. An answer to F81 also answers Q13.

- Option A: A read that only makes a smaller copy does not keep the original. A member's opening still keeps it. The platform needs a way to tell the two reads apart, so the read request or the residency rule changes.
- Option B: Every read keeps the original, as today. PHOTOS-IMPORT-045 and RESIDENCY-145 go, and STA-206 closes. Each phone video then costs the computer its full size until the local operator frees the space.
- Recommendation: A, because the member never asked for the original on this computer, and the playable copy already plays offline. Option B needs no platform change, but fills the disk with files nobody opened.
- Scope: Merge-safe. STA-359 only adds tests. RESIDENCY-145 and its expected-failure test follow option A; option B deletes both scenarios and the test. The fix itself is STA-206's.

```gherkin
@local
Scenario: [RESIDENCY-145] A local operator finds a video's original left out of the originals here once an app made its canonical stand-in from it
  # Intent: unclear Q66
  Given the computer listed a video whose original sat only in the cloud
  And nobody changed the computer's ceilings, and "Keep originals here" is off
  And an app on the computer read the original to make the video's canonical stand-in
  And no member opened the original
  When the local operator opens the Storage page
  Then the Storage page does not count the video's original among the originals here
```

Answer:

## Answered
