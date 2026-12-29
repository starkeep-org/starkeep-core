/**
 * Where the admin's browser opens the sign-in page (STA-300). The admin repairs
 * a cloud with this sign-in, so AWS's address stands in for every address that
 * the cloud cannot name or that does not show this cloud's page.
 */
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { adminSignInDomain } from "../src/admin-session";

const AWS = "sk-123456789012.auth.us-east-2.amazoncognito.com";
const OWN = "auth.photos.example.com";
const RETURN = "http://localhost:3000/auth/callback";
const NAMES_OWN = {
  region: "us-east-2",
  userPoolId: "us-east-2_POOL",
  deviceClientId: "device",
  cognitoDomain: OWN,
};

let server: Server;
let base = "";
let config: object | null;
let location: string | null;
let asked: { page: string; query: URLSearchParams }[];

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url!, "http://fake");
    if (url.pathname === "/auth/config") {
      res.writeHead(config ? 200 : 503).end(JSON.stringify(config));
      return;
    }
    asked.push({ page: String(req.headers["x-page"]), query: url.searchParams });
    if (location) res.writeHead(302, { Location: location }).end();
    else res.writeHead(403).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.STARKEEP_COGNITO_LOGIN_BASE = base;
});
afterAll(() => {
  delete process.env.STARKEEP_COGNITO_LOGIN_BASE;
  server.close();
});
beforeEach(() => {
  config = NAMES_OWN;
  location = `https://${OWN}/login?client_id=admin`;
  asked = [];
});

const opens = (cloudUrl: string | null = base, domain: string | null = "photos.example.com") =>
  adminSignInDomain(
    { userPoolId: "us-east-2_POOL", clientId: "admin", cloudUrl, domain },
    AWS,
    RETURN,
  );

describe("the admin's sign-in page (ACCESS-858)", () => {
  it("is auth.<domain> when the cloud names the address and the page accepts the admin's client", async () => {
    expect(await opens()).toBe(OWN);
    expect(asked.map((a) => a.page)).toEqual([OWN]);
    expect(asked[0]!.query.get("client_id")).toBe("admin");
    expect(asked[0]!.query.get("redirect_uri")).toBe(RETURN);
  });

  it("is AWS's address when auth.<domain> shows no sign-in page of this cloud", async () => {
    for (const answer of [
      null,
      `https://${OWN}/error?error=redirect_mismatch`,
      "https://elsewhere.example/login",
    ]) {
      location = answer;
      expect(await opens(), String(answer)).toBe(AWS);
    }
  });

  it("is AWS's address when the cloud names a host that this computer's domain does not", async () => {
    const foreign = "auth.evil.example";
    location = `https://${foreign}/login?client_id=admin`;
    config = { ...NAMES_OWN, cognitoDomain: foreign };
    expect(await opens()).toBe(AWS);
    config = NAMES_OWN;
    location = `https://${OWN}/login?client_id=admin`;
    expect(await opens(base, null)).toBe(AWS);
    expect(asked).toEqual([]);
  });

  it("is AWS's address when the cloud is gone, does not answer or was never deployed", async () => {
    config = null;
    expect(await opens()).toBe(AWS);
    expect(await opens("http://127.0.0.1:1")).toBe(AWS);
    expect(await opens(null)).toBe(AWS);
    expect(asked).toEqual([]);
  });

  it("is AWS's address when the cloud names it, names none, or belongs to another pool", async () => {
    for (const over of [
      { cognitoDomain: AWS },
      { cognitoDomain: undefined },
      { userPoolId: "us-east-2_OTHER" },
    ]) {
      config = { ...NAMES_OWN, ...over };
      expect(await opens(), JSON.stringify(over)).toBe(AWS);
    }
    expect(asked).toEqual([]);
  });
});
