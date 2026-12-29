---
"@starkeep/protocol-primitives": minor
---

A cloud with a custom domain shows its sign-in page on `auth.<domain>`. An update of the platform sets the address up. The bootstrap needs an update first, with `starkeep update --platform --bootstrap`. For a domain at another DNS provider, `starkeep cloud domain` and Admin show one more record when the page needs it. Everybody who is signed in stays signed in. Each browser asks for the password once more at the next sign-in. Installed apps and devices need no update, with one exception. On a cloud whose domain ends in a part with a digit or a hyphen, such as `.xn--p1ai`, a phone or a computer with an older version cannot sign in until its update. A device that is signed in stays signed in.

An app's page, or another website under the same parent domain, can disturb a sign-in on this address. The start of a sign-in clears what fits into one answer, which includes cookies of the same names that other websites set for the whole domain. In a password manager, set the entry to match the exact address `auth.<domain>`.

A computer that signs in for the first time names the account and asks before it uploads a file. In a script, `starkeep login --sync` stops at this question with status 3.

`signInHostOf` and `signInAddressProblem` name the address and say which domain cannot carry it. `signInAddressParameterName`, `formatSignInAddress` and `parseSignInAddress` describe the parameter that switches new sign-ins to the address.

`isCognitoDomain`, `parseMobileAuthConfig` and `parseDeviceAuthConfig` accept a sign-in address with any ending now, and still no scheme, path, port or IP address. A mobile app needs this version to sign people in on a domain such as `example.xn--p1ai`.
