/**
 * A CloudFront control plane for the two functions that carry the address map
 * and the distribution (STA-409). It answers the commands that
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

interface FakeFunction {
  development: string;
  live: string;
  etag: number;
  comment: string;
}

export class FakeCloudFront implements CloudFrontSender {
  readonly calls: string[] = [];
  readonly functions = new Map<string, FakeFunction>();
  /** The statuses `GetDistribution` answers in turn; the last one repeats. */
  statuses: string[] = ["Deployed"];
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
      etag: 0,
      comment: "Host rules, the origin's trusted headers, and the signed-out redirect.",
    });
    this.functions.set(`${stackPrefix}-app-asset-host`, {
      development: "",
      live: "",
      etag: 0,
      comment: "Serves an own address only its own app's build files.",
    });
    this.deploy(map ?? { own: [], shared: [], moved: {} }, domain);
  }

  /** Both functions built from `map` and published, as a cloud data server deploy leaves them. */
  deploy(map: AddressMap, domain = "cloud.example.com"): void {
    const opts = { ownAddressDomain: domain };
    const router = this.functions.get(`${this.stackPrefix}-signed-out-redirect`)!;
    router.development = router.live = edgeRouterFunctionCode(map, opts);
    router.etag++;
    const asset = this.functions.get(`${this.stackPrefix}-app-asset-host`)!;
    asset.development = asset.live = appAssetHostFunctionCode(map, opts);
    asset.etag++;
  }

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
        return {};
      case "GetDistribution": {
        const status = this.statuses.length > 1 ? this.statuses.shift()! : this.statuses[0]!;
        return { Distribution: { Id: input.Id, Status: status } };
      }
      default:
        throw new Error(`The fake CloudFront answers no ${kind}`);
    }
  }
}
