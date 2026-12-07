/**
 * A worker entry whose sign-out answers after one second of rounds, in place
 * of the published worker's thirty, so a test can hold the cloud's answer past
 * the deadline.
 */
import { serveOfflineCopy } from "../../src/browser/serve.js";

serveOfflineCopy({ wipeDeadlineMs: 1_000 });
