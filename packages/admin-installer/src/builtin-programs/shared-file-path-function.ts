// The viewer-request CloudFront Function on the `shared/*` behavior (STA-118).
//
// Shared file URLs leave out the key's two-character shard:
//   URL path: /shared/<userId>/<category>/<hash>
//   S3 key:   /shared/<userId>/<category>/<hash[0:2]>/<hash>
// Ad blockers block the path segment `/ad/`, and one hash in 256 starts with
// `ad`, so a URL that carried the shard failed for that share of files. This
// function puts the shard back before the request reaches S3.
//
// SECURITY: CloudFront checks the URL signature against the URI the viewer
// sent, before this function runs. A tier-3 spike confirmed that order on
// 2026-11-28 (~/projects/starkeep/plan-sta-118-ad-blocker-shard-urls-2026-11-28.md,
// "Spike result"). Every request therefore still needs a signature for the
// exact path it names. The rewrite is a pure function of that path and adds
// only the shard its hash already implies, so a signature never reaches an
// object other than the one the signer approved.
//
// A URI that does not match exactly passes through unchanged. Pass-through
// keeps the five-segment URLs signed before this change working until they
// expire, and any other shape still ends in S3's 403 or 404.
//
// The pattern must accept every path that `shardlessUrlPathFromDataRecordObjectKey`
// in protocol-primitives returns. The user segment mirrors USER_SEGMENT_PATTERN
// and the category accepts every category id; the tests check both.

export const SHARED_FILE_PATH_FUNCTION_CODE = `function handler(event) {
  var request = event.request;
  var m = request.uri.match(/^\\/shared\\/([A-Za-z0-9_-]{1,64})\\/([a-z0-9]+)\\/([0-9a-f]{64})$/);
  if (m) {
    request.uri = "/shared/" + m[1] + "/" + m[2] + "/" + m[3].substring(0, 2) + "/" + m[3];
  }
  return request;
}`;
