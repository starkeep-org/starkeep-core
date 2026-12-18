# STA-353 owner questions

## Needs an answer

## Proceeding on a recommendation

## Answered

### A170. May devices use a small in-house MQTT subscriber instead of the MQTT.js library? — STA-353, Provisional

Problem: App developers ship `@starkeep/app-client` inside every offline-ready app, and computers and phones need the same notice connection. A library dependency there grows every app's bundle and adds a protocol stack to maintain, while devices only listen and never publish.

The connection needs only MQTT 3.1.1's CONNECT, SUBSCRIBE, PUBLISH receipt with PUBACK, PINGREQ and DISCONNECT over the platform's `WebSocket`, which Node, browsers and React Native all provide. The plan's probe ran exactly that exchange from Node 24 against a real IoT custom authorizer in about 90 lines (`pipeline/sta-353/plan.md`, section "P2. Throwaway authorizer and Node client").

- Option 1: An in-house subscriber of about 300 lines in `packages/protocol-primitives/src/notices/`, tested against a fake socket and against the aedes broker. No runtime dependency, one code path on every platform; the project owns its correctness.
- Option 2: MQTT.js (`mqtt` 5.x) in `protocol-primitives`, `app-client` and the computer. A mature client with publish, sessions and MQTT 5, most of which devices never use; it adds a runtime dependency to every app bundle, and its React Native path needs `buffer` and `url` polyfills.
- Recommendation: Option 1, because devices use a small, fixed part of the protocol, the probe already proved that part against IoT Core, and app bundles stay free of a broker library. Option 2 stays as contingency K6 if React Native refuses the in-house client.
- Scope: Provisional. Option 2 replaces one module behind the same interface, and the change waits for the answer because it decides a published package's dependencies.

Answer: Option 1 (owner, in chat on 2026-12-18, verbatim: "The in house client approach as you described it sounds good for A170"). The approach is option 1: the in-house MQTT 3.1.1 subscriber in `packages/protocol-primitives/src/notices/`, shipped inside the published `@starkeep/protocol-primitives` package with no new runtime dependency, and aedes only as a development dependency of `testkit`. The package is marked side-effect-free (`"sideEffects": false`), so app bundles drop the client when they do not use it; a `@starkeep/protocol-primitives/notices` subpath export follows only if a bundle check shows the client leaking into a bundle that does not use it.
