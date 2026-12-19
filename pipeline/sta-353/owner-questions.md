# STA-353 owner questions

## Needs an answer

## Proceeding on a recommendation

## Answered

### F170. Does a deployment whose existing custom domain no longer fits beside the notice grants keep updating? — STA-353, Merge-safe

Problem: A cloud operator whose deployment uses a long stack prefix and a long custom domain cannot update, change the domain, clear the domain or uninstall the cloud data server after this change. Every one of those installs names the existing domain, and the notice grants leave too little room for it in the role's inline-policy quota, so the install refuses with "Choose a shorter domain" before it changes anything. In us-east-2, the longest domain that fits alone drops from 245 to 188 characters at the 16-character maximum prefix, and the drop starts at a 10-character prefix (253 to 244). The default prefix `starkeep` keeps the full 253 characters. Decision "The custom domain cap drops to fit the IoT grants" judged new domains only. Evidence: `pipeline/sta-353/review-5.md`, section "Question 3: design and correctness".

- Option 1: Keep the lower cap and the refusal. An affected operator stays on the release before this change until a later release frees room. No code.
- Option 2: Free room by granting each domain's record writes for two names, the domain and `*.<domain>`, instead of three. By an estimate from the measured sizes, a single domain then fits up to DNS's 253-character limit at every prefix, and the install's temporary grant reaches every record name under the domain, not only the alias and validation names.
- Option 3: Leave the notice grants out of an install that names a domain too long to fit beside them, so the deployment updates without notices and the install prints why.
- Recommendation: Option 1, because only a deployment whose domain exceeds the new cap for its prefix is affected (244 characters at a 10-character prefix, 188 at 16), the refusal names the cause before any change, and option 2 or 3 can ship later as one local change.
- Scope: Merge-safe. Each other option is a change inside the installer's policy builder, with no stored record to migrate.

Answer: Option 1 (owner, in chat on 2026-12-19, verbatim: "F170 option 1, and file a ticket to address this limit more generally, it does not need to specify a solution"). The lower cap and the refusal stay. STA-432 tracks the limit in general.

### A171. Should uploads reach the push broker through a queue? — STA-353, step 5, Provisional

Problem: Devices upload file bytes straight to S3, so the cloud learns that an upload finished only from an S3 event. With push on, every object that lands under `common-data/` or `apps/` invokes the cloud data server Lambda once. A 10,000-photo import with stand-ins adds about 30,000 invocations, and the old-layout move adds one per copied object, 16 copies at a time. These invocations share the account's Lambda concurrency cap of 10 with the members' own requests, and one cloud app page load already uses about 14. A throttled member request fails: an app page or API call answers 503, a sync exchange retries later, a file link fails to load. Each bytes notice also makes every connected device sync at once and again 7 seconds later, and those syncs use the same cap.

A lost notice costs at most a delay: the device's next catch-up exchange brings the change within about fifteen minutes (R12). By default, Lambda queues a throttled S3 event and retries it for up to six hours, so retries keep competing with members' requests after an import ends, to deliver notices that no longer matter. Concurrency depends on the rate objects arrive times each invocation's duration, not on the file count. A phone's first backup is limited by its upload speed; the old-layout move is the fastest burst. Review 1 records the finding (`pipeline/sta-353/review-1.md`, section "Findings", finding 1).

- Option 1: Keep the direct S3 event and drop what throttling refuses. The S3 event path gets no retries and a short maximum event age. Devices skip the second sync while one is pending and slow their bytes throttle during a burst. The normal tier-3 run logs the warm and cold durations of the S3 handler and of a sync exchange from a handful of uploads. A model then estimates peak concurrency for a phone's first backup, a household importing at once, and the old-layout move, each with the device syncs it triggers. A queue follows only if the model shows members' requests crowded out.
- Option 2: Put an SQS queue between S3 and the broker now, with a batching window and at most 2 concurrent invocations. Uploads can never take more than 2 of the 10 slots, and one invocation sends the notices for a batch. SQS is a new kind of infrastructure for Starkeep, with its own teardown entry and permissions, and stays inside the free tier for a household.
- Option 3: Send no notice for uploads. Connected devices learn about new bytes after some other change or at their next catch-up exchange, up to fifteen minutes later.
- Recommendation: Option 1, because a lost notice is harmless, dropping throttled events stops the retry pile-up at once, and a model covers more scenarios than one live import.
- Scope: Provisional. Option 2 adds a queue, an event source mapping, teardown entries and one IAM grant, and changes no device code.

Answer: Option 1 as written above (owner, in chat on 2026-12-18). The owner asked whether a 1,000-file live import was justified and noted that clients need not receive every notice; the coordinator proposed the revised option 1, and the owner answered, verbatim: "Yes, update A171 to relect those changes". The earlier draft's 1,000-file tier-3 import is dropped.

### A170. May devices use a small in-house MQTT subscriber instead of the MQTT.js library? — STA-353, Provisional

Problem: App developers ship `@starkeep/app-client` inside every offline-ready app, and computers and phones need the same notice connection. A library dependency there grows every app's bundle and adds a protocol stack to maintain, while devices only listen and never publish.

The connection needs only MQTT 3.1.1's CONNECT, SUBSCRIBE, PUBLISH receipt with PUBACK, PINGREQ and DISCONNECT over the platform's `WebSocket`, which Node, browsers and React Native all provide. The plan's probe ran exactly that exchange from Node 24 against a real IoT custom authorizer in about 90 lines (`pipeline/sta-353/plan.md`, section "P2. Throwaway authorizer and Node client").

- Option 1: An in-house subscriber of about 300 lines in `packages/protocol-primitives/src/notices/`, tested against a fake socket and against the aedes broker. No runtime dependency, one code path on every platform; the project owns its correctness.
- Option 2: MQTT.js (`mqtt` 5.x) in `protocol-primitives`, `app-client` and the computer. A mature client with publish, sessions and MQTT 5, most of which devices never use; it adds a runtime dependency to every app bundle, and its React Native path needs `buffer` and `url` polyfills.
- Recommendation: Option 1, because devices use a small, fixed part of the protocol, the probe already proved that part against IoT Core, and app bundles stay free of a broker library. Option 2 stays as contingency K6 if React Native refuses the in-house client.
- Scope: Provisional. Option 2 replaces one module behind the same interface, and the change waits for the answer because it decides a published package's dependencies.

Answer: Option 1 (owner, in chat on 2026-12-18, verbatim: "The in house client approach as you described it sounds good for A170"). The approach is option 1: the in-house MQTT 3.1.1 subscriber in `packages/protocol-primitives/src/notices/`, shipped inside the published `@starkeep/protocol-primitives` package with no new runtime dependency, and aedes only as a development dependency of `testkit`. The package is marked side-effect-free (`"sideEffects": false`), so app bundles drop the client when they do not use it; a `@starkeep/protocol-primitives/notices` subpath export follows only if a bundle check shows the client leaking into a bundle that does not use it.
