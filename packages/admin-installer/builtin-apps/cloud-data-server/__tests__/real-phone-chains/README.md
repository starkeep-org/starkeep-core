# Attestation chains of real phones

These certificate chains come from real phones, where every other test makes its
own chains. `mobile-attestation.test.ts` checks them against Google's pinned
roots.

Google publishes the chains in https://github.com/android/keyattestation, folder
`testdata/`, under the Apache License 2.0 (`LICENSE` in this folder). The files
are unchanged copies from commit `a933713dc758d7f2d224fe78a9fa77b113bae587`:

| File                           | Source                               |
| ------------------------------ | ------------------------------------ |
| `sony-xperia10-iii-tee.pem`    | `sony-xperia10-iii/sdk33/TEE_EC.pem` |
| `pixel-tegu-strongbox.pem`     | `tegu/sdk36/SB_EC_2026_ROOT.pem`     |
| `pixel-frankel-tee.pem`        | `frankel/sdk37/TEE_EC_2026.pem`      |
| `pixel-akita-unlocked-tee.pem` | `akita/sdk34/TEE_EC_NONE.pem`        |

No chain names a phone's serial number, IMEI or MEID. Never add one of the
source's `+IMEI` files.
