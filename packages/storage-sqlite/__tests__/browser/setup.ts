import { ready } from "./sqlite-module.js";

// The shims are synchronous, so the module must load before any test file
// constructs a database.
await ready;
