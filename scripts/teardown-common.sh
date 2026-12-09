#!/usr/bin/env bash
# Shared helpers for the three teardown scripts. Meant to be *sourced*:
#
#   source "$SCRIPT_DIR/teardown-common.sh"
#
# Failure reporting. A teardown keeps going after a failed AWS call, so one
# stuck resource does not leave the rest of the deployment standing. The script
# then fails at the end and lists every failure. A resource that does not exist
# is not a failure: a teardown that finds nothing to delete has succeeded.
# Failures go into one file rather than a bash array, so a failure recorded in
# a command substitution or in a python block still counts.
#
# A failing child teardown script stops its parent before the parent deletes
# its own layer, because each parent runs its child under `set -e`.

TEARDOWN_FAILURES=$(mktemp)
export TEARDOWN_FAILURES
trap 'rm -f "$TEARDOWN_FAILURES"' EXIT

# --dry-run, set by each script's flag parsing. A dry run resolves and prints
# every resource the teardown would delete, then exits without deleting.
DRY_RUN=false

# is_not_found <aws-error-text>: whether an AWS CLI error means "no such
# resource". Services name the case differently: ResourceNotFoundException,
# NotFoundException, ParameterNotFound, NoSuchEntity, NoSuchBucket, a bare 404
# from HeadBucket, and "Stack ... does not exist" from CloudFormation.
is_not_found() {
  case "$1" in
    *NotFound*|*NoSuch*|*"(404)"*|*"does not exist"*) return 0 ;;
  esac
  return 1
}

# record_failure <message>: prints the failure and records it for the summary.
# Prints to stderr, so a caller that captures stdout still shows the error.
record_failure() {
  local msg="${1//$'\n'/ }"
  echo "  ERROR $msg" >&2
  printf '%s\n' "$msg" >> "$TEARDOWN_FAILURES"
}

# is_throttled <aws-error-text>: whether an AWS CLI error means the account
# hit a rate limit. Services name the case Throttling, ThrottlingException,
# TooManyRequestsException or RequestLimitExceeded, some say "Rate exceeded",
# and S3 says SlowDown.
is_throttled() {
  case "$1" in
    *Throttl*|*TooManyRequests*|*RequestLimitExceeded*|*"Rate exceeded"*|*SlowDown*) return 0 ;;
  esac
  return 1
}

# AWS_ERROR holds the stderr of the last failed aws_probe call.
AWS_ERROR=""

# aws_probe <aws args...>: runs one AWS CLI call and prints its stdout. Returns
# 0 on success, 1 when the resource does not exist, and 2 on any other failure.
# Records nothing; aws_call is the recording form.
#
# A throttled call is tried again after 5, 10 and 20 seconds. The CLI already
# retries throttling a few times within a second or two; these waits cover a
# limit that lasts longer, so one busy moment does not fail a whole teardown.
aws_probe() {
  local err_file out delay
  err_file=$(mktemp)
  for delay in 5 10 20 ""; do
    if out=$(aws "$@" 2>"$err_file"); then
      rm -f "$err_file"
      printf '%s' "$out"
      return 0
    fi
    AWS_ERROR=$(cat "$err_file")
    if [[ -n "$delay" ]] && is_throttled "$AWS_ERROR"; then
      echo "  aws $1 $2 was throttled; retrying in ${delay}s." >&2
      sleep "$delay"
      continue
    fi
    break
  done
  rm -f "$err_file"
  is_not_found "$AWS_ERROR" && return 1
  return 2
}

# aws_call <aws args...>: aws_probe, but records any failure other than "does
# not exist". A lookup uses `x=$(aws_call ...) || true`: the failure is already
# recorded, and the empty result lets the teardown go on.
aws_call() {
  local rc=0
  aws_probe "$@" || rc=$?
  if [[ $rc -eq 2 ]]; then
    record_failure "aws $1 $2: $AWS_ERROR"
  fi
  return $rc
}

# exists <aws read args...>: returns 0 when the read succeeds. Otherwise it
# prints why the step is skipped and returns 1. A failed read is recorded.
exists() {
  local rc=0
  aws_call "$@" >/dev/null || rc=$?
  [[ $rc -eq 0 ]] && return 0
  [[ $rc -eq 1 ]] && echo "  Not found, skipping."
  return 1
}

# try_delete <what> <aws args...>: runs one destructive call. Prints "Deleted
# <what>." on success, and treats a resource that is already gone as deleted.
# Records any other failure. Always returns 0, so the teardown goes on.
try_delete() {
  local what="$1" rc=0
  shift
  aws_probe "$@" >/dev/null || rc=$?
  case $rc in
    0) echo "  Deleted $what." ;;
    1) echo "  $what: not found or already deleted." ;;
    *) record_failure "could not delete $what: $AWS_ERROR" ;;
  esac
  return 0
}

# try_quiet <aws args...>: runs one cleanup call, such as removing a
# permissions boundary, where "nothing to remove" is normal. Prints nothing
# unless the call fails for another reason, which it records.
try_quiet() {
  aws_call "$@" >/dev/null || true
}

# empty_versioned_bucket <bucket>: deletes all object versions and delete markers
# of an S3 bucket. An unversioned bucket works too: S3 lists each object once,
# with the version id "null".
empty_versioned_bucket() {
  local bucket="$1"
  python3 << PYEOF
import json, os, subprocess, sys, tempfile

bucket = "$bucket"

# The throttling retry of aws_probe in teardown-common.sh, for calls made here.
# The wait runs the external sleep, as aws_probe does, so tests can skip it.
THROTTLED = ("Throttl", "TooManyRequests", "RequestLimitExceeded", "Rate exceeded", "SlowDown")

def run_aws(args):
    for delay in (5, 10, 20, None):
        r = subprocess.run(["aws", *args], capture_output=True, text=True)
        if r.returncode == 0 or delay is None or not any(t in r.stderr for t in THROTTLED):
            return r
        print(f"  aws {args[0]} {args[1]} was throttled; retrying in {delay}s.", file=sys.stderr)
        subprocess.run(["sleep", str(delay)])

def aws_json(*args):
    r = run_aws(list(args))
    if r.returncode != 0:
        raise RuntimeError(r.stderr.strip())
    return json.loads(r.stdout) if r.stdout.strip() else {}

def delete_batch(objs):
    """Batch-delete up to 1000 objects in one call.

    The payload is written to a temp file and passed as --delete file://...,
    not as an inline JSON argument. Inline JSON is what produced the
    'MalformedXML' errors (shell/CLI mangling of the argument); file:// hands
    the bytes to the CLI verbatim. S3's delete-objects also caps each call at
    1000 keys, so callers must chunk to that limit."""
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
        json.dump({"Objects": objs, "Quiet": True}, f)
        path = f.name
    try:
        r = run_aws(["s3api", "delete-objects", "--bucket", bucket,
                     "--delete", "file://" + path])
        if r.returncode != 0:
            raise RuntimeError(r.stderr.strip())
    finally:
        os.unlink(path)

deleted = 0
while True:
    data = aws_json("s3api", "list-object-versions", "--bucket", bucket,
                    "--max-items", "1000", "--output", "json")
    objs = [{"Key": o["Key"], "VersionId": o["VersionId"]}
            for o in data.get("Versions", []) + data.get("DeleteMarkers", [])]
    if not objs:
        break
    for i in range(0, len(objs), 1000):
        delete_batch(objs[i:i + 1000])
    deleted += len(objs)
    print(f"  Deleted {deleted} versions/markers so far...", flush=True)

print("  Bucket empty." if deleted == 0 else f"  Emptied {deleted} total versions/markers.")
PYEOF
}

# finish_teardown <name> [<closing line>]: lists the recorded failures and
# exits 1, or prints "<name> complete.". A dry run reports that nothing was
# deleted instead, and then prints <closing line> when one is given.
finish_teardown() {
  echo ""
  if [[ -s "$TEARDOWN_FAILURES" ]]; then
    if [[ "$DRY_RUN" == "true" ]]; then
      echo "Dry run of $1 is incomplete. These lookups failed:"
    else
      echo "$1 finished, but these steps failed:"
    fi
    sed 's/^/  /' "$TEARDOWN_FAILURES"
    exit 1
  fi
  if [[ "$DRY_RUN" == "true" ]]; then
    echo "Dry run of $1: nothing was deleted."
    [[ -n "${2:-}" ]] && echo "$2"
  else
    echo "$1 complete."
  fi
  exit 0
}

# ── The database's backups (STA-309) ─────────────────────────────────────────
# find_backups <prefix>: finds the backup vault <prefix>-backups by name, never
# from a stack or the config, since the vault outlives both when a teardown
# keeps the backups. Sets BACKUP_VAULT, BACKUP_VAULT_FOUND, BACKUP_ROWS (one
# "<recovery point ARN>\t<expiry>" per line), BACKUP_COUNT and
# BACKUP_LAST_EXPIRY. A failed read is a recorded failure.
#
# The vault is found in the account's list of vaults, not read by name. AWS
# Backup answers a read of a vault that does not exist with
# AccessDeniedException, even for an administrator, so a read by name cannot
# tell a missing vault from a refused one.
find_backups() {
  BACKUP_VAULT="$1-backups"
  BACKUP_VAULT_FOUND=false
  BACKUP_ROWS=""
  BACKUP_COUNT=0
  BACKUP_LAST_EXPIRY=""
  local rc=0 arn expiry found
  found=$(aws_probe backup list-backup-vaults \
    --query "BackupVaultList[?BackupVaultName=='${BACKUP_VAULT}'].BackupVaultName" --output text) || rc=$?
  if [[ $rc -ne 0 ]]; then
    record_failure "could not read the backup vault $BACKUP_VAULT: ${AWS_ERROR//$'\n'/ }"
    return 0
  fi
  [[ "$found" == "$BACKUP_VAULT" ]] && BACKUP_VAULT_FOUND=true
  [[ "$BACKUP_VAULT_FOUND" == "true" ]] || return 0
  BACKUP_ROWS=$(aws_call backup list-recovery-points-by-backup-vault --backup-vault-name "$BACKUP_VAULT" \
    --query 'RecoveryPoints[].[RecoveryPointArn,CalculatedLifecycle.DeleteAt]' --output text) || true
  while IFS=$'\t' read -r arn expiry; do
    [[ -z "${arn:-}" || "$arn" == "None" ]] && continue
    BACKUP_COUNT=$((BACKUP_COUNT + 1))
    if [[ -n "${expiry:-}" && "$expiry" != "None" && "$expiry" > "$BACKUP_LAST_EXPIRY" ]]; then
      BACKUP_LAST_EXPIRY="$expiry"
    fi
  done <<< "$BACKUP_ROWS"
}

# list_backups: one line per backup find_backups found, with its expiry date.
list_backups() {
  local arn expiry
  while IFS=$'\t' read -r arn expiry; do
    [[ -z "${arn:-}" || "$arn" == "None" ]] && continue
    echo "    $arn (expires ${expiry:0:10})"
  done <<< "$BACKUP_ROWS"
}

# backups_count: "<n> backups", or "1 backup".
backups_count() {
  if [[ "$BACKUP_COUNT" -eq 1 ]]; then printf '1 backup'; else printf '%s backups' "$BACKUP_COUNT"; fi
}

# kept_backups_line: "Kept <n> backups of the database. The last expires on <date>."
kept_backups_line() {
  local noun="backups"
  [[ "$BACKUP_COUNT" -eq 1 ]] && noun="backup"
  local line="Kept $BACKUP_COUNT $noun of the database."
  [[ -n "$BACKUP_LAST_EXPIRY" ]] && line+=" The last expires on ${BACKUP_LAST_EXPIRY:0:10}."
  printf '%s' "$line"
}
