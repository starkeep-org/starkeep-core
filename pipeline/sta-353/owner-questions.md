# STA-353 owner questions

## Needs an answer

## Proceeding on a recommendation

### A171. Should uploads reach the push broker through a queue? — STA-353, step 5, Provisional

Problem: Devices upload file bytes straight to S3, so the cloud learns that an upload finished only from an S3 event. With push on, every object that lands under `common-data/` or `apps/` invokes the cloud data server Lambda once. A 10,000-photo import with stand-ins adds about 30,000 invocations, and the old-layout move adds one per copied object. These invocations share the account's Lambda concurrency cap of 10 with the members' own requests, and one cloud app page load already uses about 14. Each bytes notice also makes every connected device sync at once and again 7 seconds later, so devices sync about every 5 seconds during an import instead of every 30.

Throttling of the members' requests is a hypothesis: no run has measured it, and no probe confirmed how Lambda retries throttled S3 events. Review 1 records the finding (`pipeline/sta-353/review-1.md`, section "Findings", finding 1).

- Option 1: Keep the direct S3 event and measure first. The tier-3 run imports about 1,000 files while a client calls a cloud app route, and counts 429 and 503 answers and the function's `Throttles` metric. Devices skip the second sync while one is pending and slow their bytes throttle during a burst. A queue follows only if the measurement shows throttling.
- Option 2: Put an SQS queue between S3 and the broker now, with a batching window and at most 2 concurrent invocations. Uploads can never take more than 2 of the 10 slots, and one invocation sends the notices for a batch. SQS is a new kind of infrastructure for Starkeep, with its own teardown entry and permissions, and stays inside the free tier for a household.
- Option 3: Send no notice for uploads. Devices learn about new bytes at their next sync, which with push on happens only after some other change or after the 30-second timer.
- Recommendation: Option 1, because the risk is unmeasured, the device changes help in every option, and option 2 still remains a contained addition if the measurement shows throttling.
- Scope: Provisional. The implementer builds option 1 now. Option 2 adds a queue, an event source mapping, teardown entries and one IAM grant, and changes no device code.

Answer:

## Answered

### A170. May devices use a small in-house MQTT subscriber instead of the MQTT.js library? — STA-353, Provisional

Problem: App developers ship `@starkeep/app-client` inside every offline-ready app, and computers and phones need the same notice connection. A library dependency there grows every app's bundle and adds a protocol stack to maintain, while devices only listen and never publish.

The connection needs only MQTT 3.1.1's CONNECT, SUBSCRIBE, PUBLISH receipt with PUBACK, PINGREQ and DISCONNECT over the platform's `WebSocket`, which Node, browsers and React Native all provide. The plan's probe ran exactly that exchange from Node 24 against a real IoT custom authorizer in about 90 lines (`pipeline/sta-353/plan.md`, section "P2. Throwaway authorizer and Node client").

- Option 1: An in-house subscriber of about 300 lines in `packages/protocol-primitives/src/notices/`, tested against a fake socket and against the aedes broker. No runtime dependency, one code path on every platform; the project owns its correctness.
- Option 2: MQTT.js (`mqtt` 5.x) in `protocol-primitives`, `app-client` and the computer. A mature client with publish, sessions and MQTT 5, most of which devices never use; it adds a runtime dependency to every app bundle, and its React Native path needs `buffer` and `url` polyfills.
- Recommendation: Option 1, because devices use a small, fixed part of the protocol, the probe already proved that part against IoT Core, and app bundles stay free of a broker library. Option 2 stays as contingency K6 if React Native refuses the in-house client.
- Scope: Provisional. Option 2 replaces one module behind the same interface, and the change waits for the answer because it decides a published package's dependencies.

Answer: Option 1 (owner, in chat on 2026-12-18, verbatim: "The in house client approach as you described it sounds good for A170"). The approach is option 1: the in-house MQTT 3.1.1 subscriber in `packages/protocol-primitives/src/notices/`, shipped inside the published `@starkeep/protocol-primitives` package with no new runtime dependency, and aedes only as a development dependency of `testkit`. The package is marked side-effect-free (`"sideEffects": false`), so app bundles drop the client when they do not use it; a `@starkeep/protocol-primitives/notices` subpath export follows only if a bundle check shows the client leaking into a bundle that does not use it.
