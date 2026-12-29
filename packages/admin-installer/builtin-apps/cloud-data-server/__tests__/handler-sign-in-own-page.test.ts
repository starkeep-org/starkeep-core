/** Every case of `handler-sign-in.test.ts`, on a cloud whose sign-in page answers on `auth.<domain>`. */
import { runWithSignInPage } from "./sign-in-page.js";

runWithSignInPage("auth.example.com");
await import("./handler-sign-in.test.js");
