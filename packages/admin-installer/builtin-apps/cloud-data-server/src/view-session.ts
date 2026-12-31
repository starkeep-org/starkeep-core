/** What every session policy names. */
interface SessionPlace {
  region: string;
  accountId: string;
  /** The host of the DSQL cluster, which starts with the cluster's ID. */
  databaseHost: string;
}

/** The right to open the database, where the app's role holds its own tables alone. */
const opensDatabase = ({ region, accountId, databaseHost }: SessionPlace) => ({
  Effect: "Allow",
  Action: "dsql:DbConnect",
  Resource: `arn:aws:dsql:${region}:${accountId}:cluster/${databaseHost.split(".")[0]}`,
});

/**
 * The AWS session of an app's shared entries (STA-463). The entries are rows
 * alone, so the session opens the database and reaches no file. The rows about
 * shared files go through it, too.
 */
export function setSessionPolicy(place: SessionPlace): string {
  return JSON.stringify({ Version: "2012-10-17", Statement: [opensDatabase(place)] });
}

/**
 * The AWS session for the bytes of an app's shared files (STA-463). It reaches
 * the files of one owner alone, which is the set of all users or one group, and no
 * database. Every link to a shared file ends with it.
 */
export function setFilesSessionPolicy({
  bucket,
  appId,
  ownerId,
}: {
  bucket: string;
  appId: string;
  /** The ID of the set or of the group. */
  ownerId: string;
}) {
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
        Resource: `arn:aws:s3:::${bucket}/apps/${appId}/${ownerId}/syncable/*`,
      },
    ],
  });
}

/**
 * The AWS session of the cleanup of shared files (STA-625). One cleanup can meet
 * the leftovers of many groups, so this session names no owner. It deletes files of
 * the app's sets and groups, and it reads, stores and signs nothing. The ID of a
 * person never starts with `set-`, so no personal file stands below the prefix.
 */
export function leftoversSessionPolicy({ bucket, appId }: { bucket: string; appId: string }) {
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Action: "s3:DeleteObject",
        Resource: `arn:aws:s3:::${bucket}/apps/${appId}/set-*/syncable/*`,
      },
    ],
  });
}

/**
 * The AWS session of a view of another person's library (STA-461). The session
 * carries the owner's tag, which alone would let it write the owner's files. This
 * policy leaves it two rights: it opens the database, and it reads files of
 * common data. STS grants only what both the role and the policy allow.
 *
 * `e2e-aws/src/library-view-proof` runs each attempt against AWS with this policy.
 */
export function viewSessionPolicy(
  input: SessionPlace & {
    bucket: string;
    /** The person whose library the view opens. */
    owner: string;
  },
): string {
  const { bucket, owner } = input;
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      opensDatabase(input),
      {
        Effect: "Allow",
        Action: "s3:GetObject",
        Resource: `arn:aws:s3:::${bucket}/common-data/${owner}/*`,
      },
    ],
  });
}
