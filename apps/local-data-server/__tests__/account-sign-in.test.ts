/**
 * What a computer makes of the cloud's answer about an account without common
 * data (STA-634), for answers that the fake cloud does not give.
 */
import { createServer, type ServerResponse } from "node:http";
import { expect, it } from "vitest";
import { ACCOUNT_APPS_UNAVAILABLE_MESSAGE } from "@starkeep/protocol-primitives";
import { signInRefusalWithoutCommonData } from "../account-sign-in.js";

const TRY_AGAIN = { status: 503, error: ACCOUNT_APPS_UNAVAILABLE_MESSAGE };

async function refusalFor(answer: (res: ServerResponse) => void) {
  const server = createServer((_, res) => answer(res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  try {
    return await signInRefusalWithoutCommonData(`http://127.0.0.1:${port}/`, "token", 200);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

it.each([
  ["a page in place of an answer", (res: ServerResponse) => res.end("<html></html>")],
  ["an answer without the apps", (res: ServerResponse) => res.end("{}")],
  ["an answer that ends in the middle", (res: ServerResponse) => res.write('{"apps":["a')],
  ["a broken connection", (res: ServerResponse) => res.destroy()],
  ["no answer at all", () => undefined],
  ["a busy cloud", (res: ServerResponse) => res.writeHead(429).end("{}")],
])("asks the person to try again after %s", async (_, answer) => {
  expect(await refusalFor(answer)).toEqual(TRY_AGAIN);
});

it("lets an account with an app sign in", async () => {
  expect(await refusalFor((res) => res.end('{"commonData":false,"apps":["todo"]}'))).toBeNull();
});
