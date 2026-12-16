/**
 * A CloudFront control plane for the two functions that carry the address map,
 * and the nearest edge that runs them (STA-409). It answers the commands that
 * `edge-address-publish.ts` sends, checks each ETag as CloudFront does, and
 * logs every command by name, so a test can count calls and prove that none
 * touches a KeyValueStore.
 */
import {
  appAssetHostFunctionCode,
  edgeRouterFunctionCode,
  type AddressMap,
} from "../../src/builtin-programs/edge-functions";
import type { CloudFrontSender } from "../../src/edge-address-publish";
import { MAP_VERSION_PATHS } from "../../src/builtin-programs/edge-functions";
import { cfRequest, loadFunction } from "./cf-function";

interface FakeFunction {
  development: string;
  live: string;
  /** The code the nearest edge runs, which follows `live` after `lag` requests. */
  served: string;
  lag: number;
  etag: number;
  comment: string;
}

export class FakeCloudFront implements CloudFrontSender {
  readonly calls: string[] = [];
  readonly functions = new Map<string, FakeFunction>();
  /** How many edge requests per function still run the old code after a publish. */
  edgeLag = 0;
  /** Every request to the nearest edge, by URL. */
  readonly edgeRequests: string[] = [];
  /** Runs once before an `UpdateFunction`, to stand in for a concurrent writer. */
  beforeUpdate?: (name: string) => void;

  constructor(
    private readonly stackPrefix = "sk1",
    map?: AddressMap,
    domain = "cloud.example.com",
  ) {
    this.functions.set(`${stackPrefix}-signed-out-redirect`, {
      development: "",
      live: "",
      served: "",
      lag: 0,
      etag: 0,
      comment: "Host rules, the origin's trusted headers, and the signed-out redirect.",
    });
    this.functions.set(`${stackPrefix}-app-asset-host`, {
      development: "",
      live: "",
      served: "",
      lag: 0,
      etag: 0,
      comment: "Serves an own address only its own app's build files.",
    });
    this.deploy(map ?? { own: [], shared: [], moved: {} }, domain);
  }

  /** Both functions built from `map` and published, as a cloud data server deploy leaves them. */
  deploy(map: AddressMap, domain = "cloud.example.com"): void {
    const opts = { ownAddressDomain: domain };
    const router = this.functions.get(`${this.stackPrefix}-signed-out-redirect`)!;
    router.development = router.live = router.served = edgeRouterFunctionCode(map, opts);
    router.etag++;
    const asset = this.functions.get(`${this.stackPrefix}-app-asset-host`)!;
    asset.development = asset.live = asset.served = appAssetHostFunctionCode(map, opts);
    asset.etag++;
  }

  /**
   * The nearest edge on the cloudfront.net name: it runs the code it serves
   * for the request's path, and serves the live code once `edgeLag` requests
   * passed since the last publish.
   */
  readonly edgeFetch = (async (url: string) => {
    this.edgeRequests.push(url);
    const path = new URL(url).pathname;
    const name =
      path === MAP_VERSION_PATHS.router
        ? `${this.stackPrefix}-signed-out-redirect`
        : `${this.stackPrefix}-app-asset-host`;
    const fn = this.functions.get(name)!;
    if (fn.lag > 0) fn.lag--;
    else fn.served = fn.live;
    const res = (await loadFunction(fn.served)({
      request: cfRequest(path, { host: new URL(url).host, dest: "empty", mode: "cors" }),
    })) as { statusCode: number; body?: { data: string } };
    return new Response(res.body?.data ?? "", { status: res.statusCode });
  }) as typeof fetch;

  /** The live code's first line, for `name`. */
  liveLine(name: string): string {
    return this.functions.get(name)!.live.split("\n")[0]!;
  }

  /** A write by someone else, which moves the function's ETag on. */
  touch(name: string, code?: string): void {
    const fn = this.functions.get(name)!;
    if (code !== undefined) fn.development = code;
    fn.etag++;
  }

  async send(command: unknown): Promise<unknown> {
    const kind = (command as object).constructor.name.replace(/Command$/, "");
    const input = (command as { input: Record<string, unknown> }).input;
    this.calls.push(kind);
    const fn = this.functions.get(String(input.Name));
    const stale = () =>
      Object.assign(new Error("PreconditionFailed"), {
        name: "PreconditionFailed",
        $metadata: { httpStatusCode: 412 },
      });
    switch (kind) {
      case "GetFunction":
        if (!fn)
          throw Object.assign(new Error("NoSuchFunctionExists"), { name: "NoSuchFunctionExists" });
        return {
          ETag: `E${fn.etag}`,
          FunctionCode: new TextEncoder().encode(input.Stage === "LIVE" ? fn.live : fn.development),
        };
      case "DescribeFunction":
        return {
          ETag: `E${fn!.etag}`,
          FunctionSummary: {
            FunctionConfig: { Comment: fn!.comment, Runtime: "cloudfront-js-2.0" },
          },
        };
      case "UpdateFunction": {
        const hook = this.beforeUpdate;
        this.beforeUpdate = undefined;
        hook?.(String(input.Name));
        if (input.IfMatch !== `E${fn!.etag}`) throw stale();
        const config = input.FunctionConfig as { Comment?: string; Runtime?: string };
        if (config.Comment !== fn!.comment || config.Runtime !== "cloudfront-js-2.0") {
          throw new Error("the update changed the function's configuration");
        }
        fn!.development = new TextDecoder().decode(input.FunctionCode as Uint8Array);
        fn!.etag++;
        return { ETag: `E${fn!.etag}` };
      }
      case "PublishFunction":
        if (input.IfMatch !== `E${fn!.etag}`) throw stale();
        fn!.live = fn!.development;
        fn!.lag = this.edgeLag;
        return {};
      default:
        throw new Error(`The fake CloudFront answers no ${kind}`);
    }
  }
}
