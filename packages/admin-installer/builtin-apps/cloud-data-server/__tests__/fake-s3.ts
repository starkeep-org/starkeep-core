/**
 * A stand-in for S3 that knows the sessions that the broker took. It refuses a key
 * outside the session's tag and policy, a link after its time, and a link whose
 * signature does not fit the request. So a refusal comes from the same walls as in
 * AWS.
 */
import { createHash } from "node:crypto";
import {
  DeleteObjectCommand,
  HeadObjectCommand,
  S3Client,
  type S3ClientResolvedConfig,
  type ServiceInputTypes,
  type ServiceOutputTypes,
} from "@aws-sdk/client-s3";
import type { AssumeRoleCommand } from "@aws-sdk/client-sts";
import type { AwsStub } from "aws-sdk-client-mock";
import { vi } from "vitest";
import { S3ObjectStorageAdapter } from "@starkeep/storage-s3";

export const BUCKET = "fake-bucket";
export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes);

const signatureOf = (link: URL) => link.searchParams.get("X-Amz-Signature")!;

/** Whether a resource of a policy, with `*` for any text, names the key. */
function names(resource: string, key: string): boolean {
  const parts = resource.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${parts.join(".*")}$`).test(`arn:aws:s3:::${BUCKET}/${key}`);
}

export type FakeS3 = ReturnType<typeof createFakeS3>;

export function createFakeS3() {
  const bucket = new Map<string, Uint8Array>();
  /** What each session of the broker may reach, by its access key. */
  const sessions = new Map<string, { prefix: string; policy: string | undefined }>();
  /** Every key that a request of the broker or a link named, since the last reset. */
  const named: string[] = [];
  /** How many minutes have passed since the last reset, and at which one each link went out. */
  let passed = 0;
  const signedAt = new Map<string, number>();

  /** What AWS answers: the role's prefix with the session's tag, and the session's policy. */
  function mayReach(accessKeyId: string, action: string, key: string): boolean {
    named.push(key);
    const session = sessions.get(accessKeyId);
    if (!session?.prefix || !key.startsWith(session.prefix)) return false;
    if (session.policy === undefined) return true;
    const { Statement } = JSON.parse(session.policy) as {
      Statement: { Action: string | string[]; Resource: string }[];
    };
    return Statement.some(
      ({ Action, Resource }) => [Action].flat().includes(action) && names(Resource, key),
    );
  }

  async function checkSession(client: S3Client, action: string, key: string): Promise<void> {
    const config = client.config as unknown as { credentials(): Promise<{ accessKeyId: string }> };
    if (mayReach((await config.credentials()).accessKeyId, action, key)) return;
    throw Object.assign(new Error("Forbidden"), {
      name: "AccessDenied",
      $metadata: { httpStatusCode: 403 },
    });
  }

  return {
    bucket,
    sessions,
    named,
    mayReach,

    /** Forget the files and the links. The sessions stay, because the broker keeps them. */
    reset(): void {
      bucket.clear();
      named.length = 0;
      passed = 0;
    },

    /** Let time pass for the links. */
    wait(minutes: number): void {
      passed += minutes;
    },

    /** Note when the links of an answer went out. */
    noteLinks(answer: string): void {
      for (const [, signature] of answer.matchAll(/X-Amz-Signature=([0-9a-f]+)/g)) {
        signedAt.set(signature!, passed);
      }
    },

    /** The answer of STS for a session of an app's role. */
    assume(input: AssumeRoleCommand["input"]) {
      const AccessKeyId = `AKIA${sessions.size}`;
      const app = /teststack-app-(.+)-role$/.exec(input.RoleArn!)?.[1];
      const tag = input.Tags?.[0]?.Value;
      sessions.set(AccessKeyId, {
        // Without a tag, the role reaches the whole folder of the app.
        prefix: app ? `apps/${app}/${tag === undefined ? "" : `${tag}/`}` : "",
        policy: input.Policy,
      });
      return {
        Credentials: {
          AccessKeyId,
          SecretAccessKey: "fake-secret",
          SessionToken: `token-${AccessKeyId}`,
          Expiration: new Date(Date.now() + 900_000),
        },
      };
    },

    /** Answer the requests of the broker about one file. */
    answer(s3: AwsStub<ServiceInputTypes, ServiceOutputTypes, S3ClientResolvedConfig>): void {
      s3.on(HeadObjectCommand).callsFake(
        async ({ Key }: { Key: string }, getClient: () => S3Client) => {
          await checkSession(getClient(), "s3:GetObject", Key);
          const bytes = bucket.get(Key);
          if (!bytes) {
            throw Object.assign(new Error("NotFound"), {
              name: "NotFound",
              $metadata: { httpStatusCode: 404 },
            });
          }
          return { ContentLength: bytes.length, ChecksumSHA256: sha256(bytes).digest("base64") };
        },
      );
      s3.on(DeleteObjectCommand).callsFake(
        async ({ Key }: { Key: string }, getClient: () => S3Client) => {
          await checkSession(getClient(), "s3:DeleteObject", Key);
          bucket.delete(Key);
          return {};
        },
      );
    },

    /** A browser follows a link of S3. */
    async follow(url: URL, init: RequestInit = {}): Promise<Response> {
      const key = decodeURIComponent(url.pathname.slice(1));
      const q = url.searchParams;
      const [accessKeyId = ""] = (q.get("X-Amz-Credential") ?? "").split("/");
      const at = q
        .get("X-Amz-Date")!
        .replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z");
      const expiresIn = Number(q.get("X-Amz-Expires"));
      const since = passed - (signedAt.get(signatureOf(url)) ?? 0);
      if (Date.now() + since * 60_000 > Date.parse(at) + expiresIn * 1000) {
        return new Response("Request has expired", { status: 403 });
      }
      // Sign the same request again: S3 compares the signatures.
      const signer = new S3ObjectStorageAdapter({
        bucketName: BUCKET,
        region: "us-east-1",
        credentials: {
          accessKeyId,
          secretAccessKey: "fake-secret",
          sessionToken: q.get("X-Amz-Security-Token")!,
        },
      });
      const put = init.method === "PUT";
      const body = put ? new Uint8Array(init.body as Uint8Array) : new Uint8Array();
      const checksum = new Headers(init.headers).get("x-amz-checksum-sha256") ?? "";
      const type = q.get("response-content-type");
      const disposition = q.get("response-content-disposition");
      vi.useFakeTimers({ toFake: ["Date"], now: new Date(at) });
      const again = await (
        put
          ? signer.getSignedPutUrl(key, {
              expiresIn,
              checksumSha256: checksum,
              contentLength: body.length,
            })
          : signer.getSignedUrl(key, {
              expiresIn,
              ...(type ? { responseContentType: type } : {}),
              ...(disposition ? { responseContentDisposition: disposition } : {}),
            })
      ).finally(() => vi.useRealTimers());
      const action = put ? "s3:PutObject" : "s3:GetObject";
      if (signatureOf(new URL(again)) !== signatureOf(url) || !mayReach(accessKeyId, action, key)) {
        return new Response("SignatureDoesNotMatch", { status: 403 });
      }
      if (put) {
        if (sha256(body).digest("base64") !== checksum)
          return new Response("BadDigest", { status: 400 });
        bucket.set(key, body);
        return new Response(null, { status: 200 });
      }
      const bytes = bucket.get(key);
      if (!bytes) return new Response("NoSuchKey", { status: 404 });
      return new Response(Buffer.from(bytes), {
        status: 200,
        headers: { "Content-Type": type ?? "", "Content-Disposition": disposition ?? "" },
      });
    },
  };
}
