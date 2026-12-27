export interface PutOptions {
  contentType?: string;
  /** Free-form user metadata; preserved by adapters that support it. */
  metadata?: Record<string, string>;
  /**
   * Base64 SHA-256 of `data`. Backends that support it hand this to the store,
   * which rejects a mismatched body instead of storing it — see
   * {@link SignedPutUrlOptions.checksumSha256} for why that matters.
   */
  checksumSha256?: string;
}

export interface GetResult {
  data: Uint8Array;
  contentType?: string;
  /** User metadata supplied at write time. */
  metadata?: Record<string, string>;
  size: number;
}

/**
 * A half-open-at-neither-end byte range: both bounds are inclusive.
 *
 * Inclusive because every wire format this crosses is inclusive — HTTP's
 * `Range: bytes=0-99` and S3's `Range` header both mean "100 bytes" — and a
 * type that flipped to exclusive here would put an off-by-one at every
 * boundary, in the direction that silently truncates the last byte of a file
 * rather than failing loudly.
 */
export interface ByteRange {
  /** First byte to read, inclusive. */
  readonly start: number;
  /**
   * Last byte to read, inclusive. Omit to read to the end.
   *
   * A `<video>` element's opening request is `bytes=0-` — open-ended is the
   * common case, not an edge case.
   */
  readonly end?: number;
}

export interface PutStreamOptions {
  contentType?: string;
  metadata?: Record<string, string>;
  /**
   * Total size when known. Lets an adapter stream the body straight through
   * in one request; without it an adapter that needs a length up front, as
   * S3 does, has to spool the body first. Omitted is fine — adapters must not
   * require it, because a stream from a peer may not know its length until it
   * ends.
   */
  sizeBytes?: number;
  /**
   * Lowercase-hex SHA-256 the streamed bytes must hash to. The write **fails**
   * on a mismatch rather than storing the object: the store checks it where
   * it can, and the adapter hashes as it streams where it cannot.
   *
   * Every object carries a whole-object SHA-256, because that is what lets a
   * node prove the cloud holds a file before letting its own copy go. S3 can
   * store one only for a single-request upload — a multipart upload's SHA-256
   * is a composite over the parts — so the S3 adapter never uploads in parts.
   */
  expectedSha256Hex?: string;
}

export interface ListOptions {
  limit?: number;
  cursor?: string;
}

export interface ListResult {
  keys: string[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface SignedUrlOptions {
  expiresIn?: number;
  /**
   * The `Content-Type` and `Content-Disposition` of the answer, bound into the
   * signature. The holder of the link cannot change them, and the values that
   * the uploader sent count for nothing.
   */
  responseContentType?: string;
  responseContentDisposition?: string;
}

export interface SignedPutUrlOptions {
  contentType?: string;
  expiresIn?: number;
  /**
   * Base64 SHA-256 of the exact bytes the holder of this URL is permitted to
   * write, bound into the signature. The uploader must send it back as
   * `x-amz-checksum-sha256`; a body that hashes to anything else is **rejected
   * rather than stored**.
   *
   * This is what turns "the store returned 200" into "the store confirmed
   * these bytes are the bytes this key names". Our record keys already *are*
   * the SHA-256, so the signer derives this from the key and never trusts a
   * client-supplied value — the uploader has no say in what it is allowed to
   * write there. Costs no extra request.
   *
   * Note the encoding difference: `contentHash` is lowercase hex throughout
   * Starkeep; S3 wants base64 of the raw digest. Use `sha256HexToBase64`.
   */
  checksumSha256?: string;
  /**
   * The exact number of bytes that the holder of this URL may write, bound into
   * the signature as `Content-Length`. The store refuses a longer body by its
   * header, before a byte of the body counts.
   */
  contentLength?: number;
  /**
   * Backend storage class the object must land in, bound into the signature.
   *
   * Set at write time rather than moved afterwards: a transition costs a
   * request per object and, for a large library, more than the storage it
   * saves. It is signed for the same reason the checksum is — otherwise the
   * uploader chooses, and "this app's blobs are all in the cheap tier" would be
   * a hope rather than a property.
   */
  storageClass?: string;
  /**
   * Object tags to write, bound into the signature.
   *
   * Tags are how a bucket-wide lifecycle rule selects objects without the rule
   * needing to know anything about records. Signing them means an uploader
   * cannot tag its way into (or out of) a rule it was not granted.
   */
  tagging?: Record<string, string>;
}

/** What a multipart upload is created with. Same meaning as on {@link SignedPutUrlOptions}. */
export interface MultipartUploadOptions {
  contentType?: string;
  storageClass?: string;
  tagging?: Record<string, string>;
}

/**
 * One uploaded part, as the uploader reports it at completion.
 *
 * The uploader learns the ETag from S3's response to the part's PUT. S3 refuses
 * a completion whose ETag or checksum disagrees with the part it stored, so
 * nothing the uploader reports here can assemble bytes S3 did not verify.
 */
export interface CompletedPart {
  readonly partNumber: number;
  readonly etag: string;
  /** Base64 SHA-256 of the part, as the part's PUT pinned it. */
  readonly checksumSha256: string;
}

/**
 * What the storage backend actually knows about a stored object — everything a
 * single HEAD-equivalent call already returns. Same call and same cost as a
 * bare existence check, which is why {@link ObjectStorageAdapter.stat} exists
 * rather than a family of accessors.
 *
 * Existence is *not* readability: an archived object exists and cannot be read.
 * Anything deciding whether it is safe to drop a local copy, or whether a read
 * will succeed, must consult {@link availability} and {@link checksumSha256}
 * rather than presence alone.
 */
export interface ObjectFacts {
  sizeBytes: number;
  /**
   * Base64 SHA-256 the *store* verified at write time, when it carries one.
   * `null` for objects written before checksums were sent, and for backends
   * with no such concept — which is why callers must treat `null` as "unknown",
   * never as "mismatch" and never as "verified".
   */
  checksumSha256: string | null;
  /**
   * Backend-specific storage class (`"STANDARD"`, `"INTELLIGENT_TIERING"`,
   * `"DEEP_ARCHIVE"`, …). `null` for backends without storage classes.
   * Informational — decide on {@link availability}, not on this string.
   */
  storageClass: string | null;
  availability: ObjectAvailability;
  contentType?: string;
  metadata?: Record<string, string>;
}

/**
 * Whether an object's bytes can be read *right now*, and if not, what it would
 * take. Mirrors the record-level `availability` reported by the data servers,
 * minus `absent` — at this layer "not held" is `stat()` returning `null`.
 */
export type ObjectAvailability =
  | { state: "instant" }
  /** A restore is in flight. `readyAt` is null when the backend won't estimate. */
  | { state: "restoring"; readyAt: string | null }
  | { state: "archived"; tier: string; expectedLatencyHours: number };
