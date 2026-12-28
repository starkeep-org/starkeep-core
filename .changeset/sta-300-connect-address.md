---
"@starkeep/protocol-primitives": minor
---

A cloud with a custom domain serves its consent and connections pages on `connect.<domain>`. An update of the platform sets the address up. The bootstrap needs an update first, with `starkeep update --platform --bootstrap`. For a domain at another DNS provider, `starkeep cloud domain` and Admin show one more record to add. Programs that members connected before keep working.

`CONSENT_ROUTES` says which pages forward from the gateway's own address to `connect.<domain>`. `ConnectAddress`, `parseConnectAddress` and `connectAddressParameterName` describe the parameter that names the two addresses.
