/**
 * When a sync carries the shared entries of an app, and what a fault of either
 * part does to the other (STA-463).
 */
import {
  APP_NOT_ALLOWED,
  NO_COMMON_DATA,
  type SharedExchangeAnswer,
} from "@starkeep/protocol-primitives";
import { beforeEach, describe, expect, it } from "vitest";
import { SyncError, SyncRefusedError } from "../src/errors.js";
import { createHttpSyncTransport } from "../src/transports/http-transport.js";
import { createSharedEntriesTransport } from "../src/transports/shared-entries-transport.js";
import type { SyncExchangeRequest, SyncExchangeResponse } from "../src/types.js";

const personal: SyncExchangeResponse = {
  records: [],
  labels: [],
  appSyncableRows: [],
  responderWatermarks: {},
  hasMore: false,
};
const answer: SharedExchangeAnswer = { member: [], sets: [] };
const position = { L: { wallTime: 7, counter: 0, nodeId: "L" } };
const REST = { moved: false, more: false };

type Exchange = SyncExchangeRequest & { shared?: unknown };
let exchanges: Exchange[];
/** What the cloud does with each exchange, and with nothing left, it answers both parts. */
let cloud: (() => unknown)[];
let outcomes: { moved: boolean; more: boolean; unanswered?: true }[];
let taken: unknown[];
let refusals: string[];
let request: (first: boolean) => { request: { sets: never[] }; sent: number } | null;
const running = { aborted: false };

beforeEach(() => {
  exchanges = [];
  cloud = [];
  outcomes = [];
  taken = [];
  refusals = [];
  request = () => ({ request: { sets: [] }, sent: exchanges.length });
});

const transport = () =>
  createSharedEntriesTransport<number>(
    {
      async exchange(sent) {
        exchanges.push(sent);
        const next = cloud.shift();
        return (next ? next() : { ...personal, shared: answer }) as SyncExchangeResponse;
      },
    },
    {
      request: (first) => request(first),
      take: (sent, got) => {
        taken.push([sent, got]);
        return outcomes.shift() ?? REST;
      },
      refused: (code) => {
        refusals.push(code);
      },
    },
  );
const carried = () => exchanges.map((one) => one.shared !== undefined);
const fails = (error: Error) => () => {
  throw error;
};
/** An exchange that pushes a personal row. */
const push = { watermarks: position, appSyncableRows: [{}] } as unknown as SyncExchangeRequest;
/** A sync of the engine with this many exchanges that only fetch. */
const rounds = (one: ReturnType<typeof transport>, count: number) => async () => {
  for (let i = 0; i < count; i += 1) await one.exchange({ watermarks: position, limit: 50 });
  return "done";
};

describe("a sync", () => {
  it("carries the shared part in each exchange without a personal row, and sends no more at rest", async () => {
    const one = transport();
    const pushing = async () => {
      await rounds(one, 2)();
      await one.exchange(push);
      return rounds(one, 1)();
    };
    expect(await one.sync(pushing, running)).toBe("done");
    expect(carried()).toEqual([true, true, false, true]);
    expect(taken).toEqual([
      [0, answer],
      [1, answer],
      [3, answer],
    ]);
    await one.sync(rounds(one, 1), running);
    expect(carried().slice(4)).toEqual([true]);
    // A request outside a sync goes alone, such as the check that a person asks for.
    await one.exchange({ watermarks: {}, requestDigest: true });
    expect(carried().at(-1)).toBe(false);
  });

  it("goes on for shared entries alone while they move, and asks for no personal row", async () => {
    const one = transport();
    outcomes = [
      { moved: true, more: true },
      { moved: true, more: true },
      { moved: true, more: false },
    ];
    await one.sync(rounds(one, 1), running);
    expect(carried()).toEqual([true, true, true]);
    expect(exchanges[1]).toMatchObject({ watermarks: {}, limit: 0 });
  });

  it("ends when a round moves nothing, so a change that the cloud puts off waits for the next sync", async () => {
    const one = transport();
    outcomes = Array.from({ length: 9 }, () => ({ moved: false, more: true }));
    await one.sync(rounds(one, 1), running);
    // One round alone, because the first answer may have been full of personal rows.
    expect(carried()).toEqual([true, true]);
  });

  it("names the first request of each sync, which begins without an earlier answer", async () => {
    const asked: boolean[] = [];
    request = (first) => {
      asked.push(first);
      return { request: { sets: [] }, sent: 0 };
    };
    const one = transport();
    outcomes = [REST, { moved: true, more: true }];
    await one.sync(rounds(one, 2), { aborted: false });
    await one.sync(rounds(one, 1), { aborted: false });
    expect(asked).toEqual([true, false, false, true]);
  });

  it("ends when the server stops", async () => {
    const one = transport();
    outcomes = Array.from({ length: 9 }, () => ({ moved: true, more: true }));
    const signal = { aborted: false };
    const stopping = async () => {
      await rounds(one, 1)();
      signal.aborted = true;
      return "stopped";
    };
    expect(await one.sync(stopping, signal)).toBe("stopped");
    expect(exchanges).toHaveLength(1);
    expect(one.inStep).toBe(false);
  });

  it("says whether shared entries are left, and an app without a copy has none", async () => {
    const one = transport();
    expect(one.inStep).toBe(false);
    outcomes = [
      { moved: true, more: true },
      { moved: true, more: false },
    ];
    await one.sync(rounds(one, 1), running);
    expect(one.inStep).toBe(true);
    outcomes = [
      { moved: false, more: true },
      { moved: false, more: true },
    ];
    await one.sync(rounds(one, 1), running);
    expect(one.inStep).toBe(false);
    request = () => null;
    await one.sync(rounds(one, 1), running);
    expect(one.inStep).toBe(true);
  });

  it("is not in step when the cloud answers nothing about the shared entries, and asks no more", async () => {
    const one = transport();
    await one.sync(rounds(one, 1), running);
    expect(one.inStep).toBe(true);
    outcomes = [{ ...REST, unanswered: true }];
    await one.sync(rounds(one, 1), running);
    expect(one.inStep).toBe(false);
    await one.sync(rounds(one, 1), running);
    expect(one.inStep).toBe(true);
    // A cloud that knows no shared part.
    cloud = [() => personal];
    await one.sync(rounds(one, 1), running);
    expect(one.inStep).toBe(false);
    expect(exchanges).toHaveLength(4);
  });

  it("sends nothing about shared entries for an app or a person without a copy", async () => {
    request = () => null;
    const one = transport();
    await one.sync(rounds(one, 1), running);
    expect(carried()).toEqual([false]);
  });

  it("works with a cloud that knows no shared part", async () => {
    cloud = [() => personal];
    const one = transport();
    expect(await one.sync(rounds(one, 1), running)).toBe("done");
    expect(taken).toEqual([]);
    expect(exchanges).toHaveLength(1);
  });
});

describe("a fault", () => {
  it.each<[string, () => void]>([
    [
      "the cloud's answer about the shared part",
      () => (cloud = [() => ({ ...personal, shared: { error: "no" } })]),
    ],
    [
      "building the shared part",
      () =>
        (request = () => {
          throw new Error("no");
        }),
    ],
  ])("in %s keeps the personal rows, and reports itself after them", async (_what, prepare) => {
    prepare();
    const one = transport();
    let finished = false;
    const all = async () => {
      await rounds(one, 3)();
      finished = true;
    };
    await expect(one.sync(all, running)).rejects.toThrow(
      "The app's shared entries did not sync: no",
    );
    expect(finished).toBe(true);
    // The rest of the sync goes on without the part.
    expect(carried().slice(1)).toEqual([false, false]);
    expect(exchanges).toHaveLength(3);
    expect(taken).toEqual([]);
  });

  it("in taking the answer keeps the personal rows, too", async () => {
    const one = createSharedEntriesTransport(
      { exchange: async () => ({ ...personal, shared: { sets: 7 } }) as never },
      {
        request: () => ({ request: { sets: [] }, sent: 0 }),
        take: () => {
          throw new TypeError("no list");
        },
        refused: () => {},
      },
    );
    await expect(one.sync(rounds(one, 1), running)).rejects.toThrow(SyncError);
  });

  it("of the first request changes nothing for the next sync, which carries both parts again", async () => {
    const one = transport();
    cloud = [fails(new SyncError("offline"))];
    await expect(one.sync(rounds(one, 1), running)).rejects.toThrow("offline");
    // The first request works from here on, and a later personal row fails every time.
    const failing = async () => {
      await rounds(one, 1)();
      throw new SyncError("a later row");
    };
    for (let i = 0; i < 3; i += 1) {
      await expect(one.sync(failing, running)).rejects.toThrow("a later row");
    }
    expect(carried()).toEqual([true, true, true, true]);
    expect(taken).toHaveLength(3);
  });

  it("of a pushed row does not reach the shared part, which travels without it", async () => {
    cloud = [fails(new SyncRefusedError("the row"))];
    const one = transport();
    const splitting = async () => {
      await one.exchange(push).catch(() => {});
      return one.exchange(push);
    };
    await one.sync(splitting, running);
    // No exchange of the engine carried the part, so one follows for it alone.
    expect(carried()).toEqual([false, false, true]);
    expect(taken).toHaveLength(1);
  });

  it("of the last request, which the engine survives, lets one follow for the shared part alone", async () => {
    // The engine's own check is such a request: its failure ends no sync.
    cloud = [() => ({ ...personal, shared: answer }), fails(new SyncError("offline"))];
    const one = transport();
    const checking = async () => {
      await rounds(one, 1)();
      await one.exchange({ watermarks: {}, requestDigest: true }).catch(() => {});
    };
    await one.sync(checking, running);
    expect(carried()).toEqual([true, true, true]);
    expect(exchanges[2]).toMatchObject({ watermarks: {}, limit: 0 });
    expect(taken).toHaveLength(2);
  });
});

describe("the refusal of the app", () => {
  /** What the real transport throws for an answer. */
  const thrown = async (status: number, body: string): Promise<Error> => {
    const http = createHttpSyncTransport({
      baseUrl: "https://cloud.example/apps/league",
      fetch: async () => new Response(body, { status }),
    });
    return http.exchange({ watermarks: {} }).then(
      () => new Error("no error"),
      (error: Error) => error,
    );
  };

  it("counts by the code in the cloud's own answer alone", async () => {
    const refusal = { error: "Your account may not use League", code: APP_NOT_ALLOWED };
    const quoted = `the row "${APP_NOT_ALLOWED}" does not fit`;
    const noCommonData = { error: "This account has no common data", code: NO_COMMON_DATA };
    for (const [status, body, codes] of [
      [403, JSON.stringify(refusal), [APP_NOT_ALLOWED]],
      [403, JSON.stringify(noCommonData), [NO_COMMON_DATA]],
      // A cloud from before the codes names none.
      [403, JSON.stringify({ error: noCommonData.error }), []],
      [403, JSON.stringify({ error: quoted, code: "INVALID" }), []],
      [403, JSON.stringify({ error: JSON.stringify(refusal) }), []],
      [403, `<html>"code":"${APP_NOT_ALLOWED}"</html>`, []],
      [503, JSON.stringify(refusal), []],
      [503, JSON.stringify(noCommonData), []],
      [413, '{"message":"Request Entity Too Large"}', []],
      [401, JSON.stringify({ error: "Unknown app: league" }), []],
    ] as const) {
      refusals = [];
      const error = await thrown(status, body);
      cloud = [fails(error)];
      const one = transport();
      await expect(one.sync(rounds(one, 1), running)).rejects.toBe(error);
      expect(refusals, body).toEqual(codes);
    }
  });
});
