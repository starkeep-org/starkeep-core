/**
 * An in-memory files bucket for the old-layout tests. It answers the S3
 * commands that the move sends, pages every listing at two entries, and
 * follows the behaviour the probe of 2026-12-11 recorded: a copy keeps the
 * tags and the checksum, and takes `STANDARD` unless the call names a class.
 */
import type { S3Client } from "@aws-sdk/client-s3";
import { vi } from "vitest";

export interface FakeObject {
  size: number;
  storageClass: string;
  tags: Record<string, string>;
  checksum: string;
  lastModified: Date;
  contentType: string;
  /** A restored archive object, which S3 can copy. */
  restored?: boolean;
  /** An Intelligent-Tiering object in an archive tier. */
  archiveStatus?: string;
}

const PAGE = 2;

type Input = Record<string, never> & {
  Key: string;
  Prefix: string;
  ContinuationToken?: string;
  CopySource: string;
  CopySourceRange: string;
  StorageClass?: string;
  UploadId: string;
  Tagging?: string;
  ContentType?: string;
  PartNumber: number;
  KeyMarker?: string;
  UploadIdMarker?: string;
  Delete: { Objects: { Key: string }[] };
  MultipartUpload: { Parts: { PartNumber: number; ChecksumSHA256: string }[] };
};

export class FakeFilesBucket {
  constructor(readonly name = "sk-files-1-us-east-2") {}
  readonly objects = new Map<string, FakeObject>();
  /** Uploads in progress, by their ID. */
  readonly uploads = new Map<string, { key: string; input: Partial<Input>; size?: number }>();
  readonly sent: { name: string; input: Input }[] = [];
  archivesTiers = false;
  /** Refuses the deletion of these keys in the answer's body, as S3 does. */
  readonly undeletable = new Set<string>();
  /** Runs before each command, for a test that interrupts one. */
  before: (name: string, input: Input) => void = () => {};
  copiesInFlight = 0;
  mostCopiesInFlight = 0;

  put(key: string, over: Partial<FakeObject> = {}): void {
    this.objects.set(key, {
      size: 10,
      storageClass: "STANDARD",
      tags: {},
      checksum: `sum:${key.split("/").at(-1)}`,
      lastModified: new Date("2026-12-01T00:00:00Z"),
      contentType: "image/jpeg",
      ...over,
    });
  }

  keys(prefix = ""): string[] {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
  }

  commands(name: string): Input[] {
    return this.sent.filter((c) => c.name === name).map((c) => c.input);
  }

  /** The `call` of a files bucket: no retry, because nothing here propagates. */
  get access() {
    return {
      bucket: this.name,
      call: <T>(_label: string, use: (s3: S3Client) => Promise<T>) => use(this.client),
    };
  }

  readonly client = {
    send: vi.fn(async (command: { constructor: { name: string }; input: Input }) => {
      const name = command.constructor.name.replace(/Command$/, "");
      this.sent.push({ name, input: command.input });
      this.before(name, command.input);
      return this.answer(name, command.input);
    }),
  } as unknown as S3Client;

  private source(input: Input): FakeObject {
    const key = decodeURIComponent(input.CopySource.slice(this.name.length + 1));
    const object = this.objects.get(key);
    if (!object) throw Object.assign(new Error(key), { name: "NoSuchKey" });
    if (["GLACIER", "DEEP_ARCHIVE"].includes(object.storageClass) && !object.restored) {
      throw Object.assign(new Error(key), { name: "InvalidObjectState" });
    }
    return object;
  }

  private async answer(name: string, input: Input): Promise<unknown> {
    switch (name) {
      case "ListObjectsV2": {
        const keys = this.keys(input.Prefix).filter((k) => k > (input.ContinuationToken ?? ""));
        const page = keys.slice(0, PAGE);
        return {
          Contents: page.map((Key) => {
            const o = this.objects.get(Key)!;
            return {
              Key,
              Size: o.size,
              StorageClass: o.storageClass,
              LastModified: o.lastModified,
              ...(o.restored
                ? {
                    RestoreStatus: {
                      IsRestoreInProgress: false,
                      RestoreExpiryDate: new Date("2027-01-01"),
                    },
                  }
                : {}),
            };
          }),
          IsTruncated: keys.length > PAGE,
          NextContinuationToken: page.at(-1),
        };
      }
      case "ListBucketIntelligentTieringConfigurations":
        return {
          IntelligentTieringConfigurationList: this.archivesTiers ? [{ Id: "archive" }] : undefined,
        };
      case "HeadObject": {
        const o = this.objects.get(input.Key)!;
        return {
          ContentLength: o.size,
          ContentType: o.contentType,
          ArchiveStatus: o.archiveStatus,
        };
      }
      case "GetObjectTagging":
        return {
          TagSet: Object.entries(this.objects.get(input.Key)!.tags).map(([Key, Value]) => ({
            Key,
            Value,
          })),
        };
      case "CopyObject": {
        const source = this.source(input);
        this.copiesInFlight += 1;
        this.mostCopiesInFlight = Math.max(this.mostCopiesInFlight, this.copiesInFlight);
        await new Promise((r) => setImmediate(r));
        this.copiesInFlight -= 1;
        this.objects.set(input.Key, {
          ...source,
          storageClass: input.StorageClass ?? "STANDARD",
          lastModified: new Date(),
        });
        return {};
      }
      case "CreateMultipartUpload": {
        const id = `upload-${this.uploads.size + 1}`;
        this.uploads.set(id, { key: input.Key, input });
        return { UploadId: id };
      }
      case "UploadPartCopy": {
        this.source(input);
        const [from, to] = /^bytes=(\d+)-(\d+)$/.exec(input.CopySourceRange)!.slice(1).map(Number);
        const upload = this.uploads.get(input.UploadId)!;
        upload.size = (upload.size ?? 0) + to! - from! + 1;
        return {
          CopyPartResult: {
            ETag: `etag-${input.PartNumber}`,
            ChecksumSHA256: `part-${input.PartNumber}`,
          },
        };
      }
      case "CompleteMultipartUpload": {
        const { key, input: created, size = 0 } = this.uploads.get(input.UploadId)!;
        this.uploads.delete(input.UploadId);
        this.objects.set(key, {
          size,
          storageClass: created.StorageClass ?? "STANDARD",
          tags: Object.fromEntries(new URLSearchParams(created.Tagging ?? "")),
          checksum: input.MultipartUpload.Parts.map((p) => p.ChecksumSHA256).join(","),
          contentType: created.ContentType ?? "",
          lastModified: new Date(),
        });
        return {};
      }
      case "ListMultipartUploads": {
        const all = [...this.uploads]
          .filter(([, u]) => u.key.startsWith(input.Prefix))
          .filter(([id]) => id > (input.UploadIdMarker ?? ""))
          .sort(([a], [b]) => (a < b ? -1 : 1));
        const page = all.slice(0, PAGE);
        return {
          Uploads: page.map(([UploadId, u]) => ({ UploadId, Key: u.key })),
          IsTruncated: all.length > PAGE,
          NextKeyMarker: page.at(-1)?.[1].key,
          NextUploadIdMarker: page.at(-1)?.[0],
        };
      }
      case "AbortMultipartUpload":
        this.uploads.delete(input.UploadId);
        return {};
      case "DeleteObjects": {
        const errors = [];
        for (const { Key } of input.Delete.Objects) {
          if (this.undeletable.has(Key)) errors.push({ Key, Code: "InternalError" });
          else this.objects.delete(Key);
        }
        return { Errors: errors };
      }
      default:
        throw new Error(`The fake bucket has no ${name}.`);
    }
  }
}
