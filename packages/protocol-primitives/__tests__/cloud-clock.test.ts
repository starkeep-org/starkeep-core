/**
 * What may correct the time a device signs with. Only a refusal from the
 * cloud's own address over a secure connection may, and only when its time
 * proves the signed one wrong.
 */
import { describe, expect, it } from "vitest";
import { createCloudClock } from "../src/index.js";

const EXCHANGE_URL = "https://cloud.example.com/apps/photos/sync/exchange";
const HOUR = 60 * 60_000;
const NOON = Date.UTC(2026, 11, 22, 12);
const httpDate = (ms: number) => new Date(ms).toUTCString();

interface Answer {
  status?: number;
  date?: string | null;
  /** The answer's own URL, as `fetch` reports it after redirects. */
  from?: string;
  /** How long the device waits for the answer. */
  tookMs?: number;
}

/** A device whose clock reads noon, and the times it signed each request with, from noon. */
function device(answers: Answer[]) {
  let time = NOON;
  const clock = createCloudClock(() => time);
  const signed: number[] = [];
  const queue = [...answers];
  const send = (url = EXCHANGE_URL) =>
    clock.send(url, async (signedAtMs) => {
      signed.push(signedAtMs - NOON);
      const answer = queue.shift() ?? { status: 200 };
      time += answer.tookMs ?? 0;
      const date = answer.date === undefined ? httpDate(time) : answer.date;
      const response = new Response("{}", {
        status: answer.status ?? 401,
        headers: date === null ? {} : { Date: date },
      });
      if (answer.from !== undefined) Object.defineProperty(response, "url", { value: answer.from });
      return response;
    });
  return { send, signed };
}

const HOUR_AHEAD = httpDate(NOON + HOUR);

describe("the time a device signs with", () => {
  it("becomes the cloud's after a refusal, for the second try and every later request", async () => {
    const { send, signed } = device([{ date: HOUR_AHEAD, from: EXCHANGE_URL }]);
    expect((await send()).status).toBe(200);
    await send();
    expect(signed).toEqual([0, HOUR, HOUR]);
  });

  it("stays the device's own after an answer that proves nothing", async () => {
    const cases: Array<[string, Answer, string?]> = [
      ["no date", { date: null }],
      ["an empty date", { date: "" }],
      ["a malformed date", { date: "yesterday" }],
      ["two dates", { date: `${HOUR_AHEAD}, ${HOUR_AHEAD}` }],
      ["an ISO date", { date: new Date(NOON + HOUR).toISOString() }],
      ["a day the month lacks", { date: "Tue, 31 Feb 2026 13:00:00 GMT" }],
      ["a month that does not exist", { date: "Tue, 22 Foo 2026 13:00:00 GMT" }],
      ["an accepted request", { status: 200, date: HOUR_AHEAD }],
      ["a forbidden request", { status: 403, date: HOUR_AHEAD }],
      ["plain HTTP", { date: HOUR_AHEAD }, "http://cloud.example.com/apps/photos/x"],
      ["a host named like loopback", { date: HOUR_AHEAD }, "http://localhost.example.com/x"],
      ["loopback as a user name", { date: HOUR_AHEAD }, "http://localhost@example.com/x"],
      ["another origin", { date: HOUR_AHEAD, from: "https://portal.example.net/login" }],
      [
        "a redirect to plain HTTP",
        { date: HOUR_AHEAD, from: EXCHANGE_URL.replace("https", "http") },
      ],
    ];
    for (const [label, answer, url] of cases) {
      const { send, signed } = device([answer]);
      expect((await send(url)).status, label).toBe(answer.status ?? 401);
      await send(url);
      // One request per call, each signed with the device's own time.
      expect(signed, label).toEqual([0, 0]);
    }
  });

  it("follows a cloud on loopback over plain HTTP, as the test clouds run", async () => {
    for (const url of ["http://127.0.0.1:4000/x", "http://localhost/x", "http://[::1]:4000/x"]) {
      const { send, signed } = device([{ date: HOUR_AHEAD, from: url }]);
      expect((await send(url)).status, url).toBe(200);
      expect(signed, url).toEqual([0, HOUR]);
    }
  });

  it("stays a right clock's own when the cloud refuses for another reason", async () => {
    const { send, signed } = device([{}, {}]);
    expect((await send()).status).toBe(401);
    expect(signed).toEqual([0]);
  });

  it("stays a right clock's own through a slow upload or a sleep before the answer", async () => {
    // The cloud dates its answer at the end of a six-minute upload.
    const upload = device([{ tookMs: 6 * 60_000 }]);
    expect((await upload.send()).status).toBe(401);
    expect(upload.signed).toEqual([0]);
    // The cloud answers at once, and the phone sleeps for an hour before it reads the answer.
    const sleep = device([{ tookMs: HOUR, date: httpDate(NOON) }]);
    expect((await sleep.send()).status).toBe(401);
    expect(sleep.signed).toEqual([0]);
  });

  it("sends no third request when the cloud refuses the second, and learns from that refusal", async () => {
    const { send, signed } = device([
      { date: HOUR_AHEAD },
      { date: httpDate(NOON + 2 * HOUR) },
      { status: 200 },
    ]);
    expect((await send()).status).toBe(401);
    expect(signed).toEqual([0, HOUR]);
    expect((await send()).status).toBe(200);
    expect(signed).toEqual([0, HOUR, 2 * HOUR]);
  });

  it("gives each of several requests refused at once its own second try", async () => {
    const signed: number[] = [];
    const clock = createCloudClock(() => NOON);
    const send = () =>
      clock.send(EXCHANGE_URL, async (signedAtMs) => {
        signed.push(signedAtMs - NOON);
        const status = signedAtMs === NOON ? 401 : 200;
        return new Response("{}", { status, headers: { Date: HOUR_AHEAD } });
      });
    const answers = await Promise.all([send(), send(), send()]);
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200]);
    expect(signed).toEqual([0, 0, 0, HOUR, HOUR, HOUR]);
  });

  it("keeps the correction that one refusal taught when an older refusal arrives after a sleep", async () => {
    let time = NOON;
    const cloudTime = () => time + 2 * HOUR;
    const clock = createCloudClock(() => time);
    const signed: number[] = [];
    let wake = () => {};
    const asleep = new Promise<void>((resolve) => (wake = resolve));
    const send = (arrival?: Promise<void>) =>
      clock.send(EXCHANGE_URL, async (signedAtMs) => {
        signed.push(signedAtMs - time);
        const status = Math.abs(cloudTime() - signedAtMs) > 5 * 60_000 ? 401 : 200;
        const answer = new Response("{}", { status, headers: { Date: httpDate(cloudTime()) } });
        if (status === 401) await arrival;
        return answer;
      });
    const older = send(asleep);
    expect((await send()).status).toBe(200);
    // The phone sleeps for an hour before it reads the older refusal.
    time += HOUR;
    wake();
    expect((await older).status).toBe(200);
    expect((await send()).status).toBe(200);
    expect(signed).toEqual([0, 0, 2 * HOUR, 2 * HOUR, 2 * HOUR]);
  });
});
