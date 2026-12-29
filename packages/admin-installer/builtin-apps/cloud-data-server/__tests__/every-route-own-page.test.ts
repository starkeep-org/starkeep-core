/** Every case of `every-route.test.ts`, on a cloud whose sign-in page answers on `auth.<domain>`. */
import { runWithSignInPage } from "./sign-in-page.js";

runWithSignInPage("auth.cloud.example.com");
await import("./every-route.test.js");
