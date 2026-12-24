/**
 * The AWS session of a view of another person's library (STA-461). The session
 * carries the owner's tag, which alone would let it write the owner's files. This
 * policy leaves it two rights: it opens the database, and it reads files of
 * common data. STS grants only what both the role and the policy allow.
 *
 * `e2e-aws/src/library-view-proof` runs each attempt against AWS with this policy.
 */
export function viewSessionPolicy(input: {
  region: string;
  accountId: string;
  /** The host of the DSQL cluster, which starts with the cluster's ID. */
  databaseHost: string;
  bucket: string;
  /** The person whose library the view opens. */
  owner: string;
}): string {
  const { region, accountId, databaseHost, bucket, owner } = input;
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Action: "dsql:DbConnect",
        Resource: `arn:aws:dsql:${region}:${accountId}:cluster/${databaseHost.split(".")[0]}`,
      },
      {
        Effect: "Allow",
        Action: "s3:GetObject",
        Resource: `arn:aws:s3:::${bucket}/common-data/${owner}/*`,
      },
    ],
  });
}
