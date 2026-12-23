#!/usr/bin/env bash
# Wipes local Starkeep data: object files, the SQLite database, and watches.
# Does NOT touch cloud config, credentials, or other ~/.starkeep files.

set -euo pipefail

# Honor repo-root .env / .env.local (STARKEEP_DIR etc.) before defaulting below.
source "$(dirname "${BASH_SOURCE[0]}")/load-env.sh"

STARKEEP_DIR="${STARKEEP_DIR:-$HOME/.starkeep}"
OBJECTS_DIR="$STARKEEP_DIR/objects"
DB_FILE="$STARKEEP_DIR/data.db"
DB_WAL="$STARKEEP_DIR/data.db-wal"
DB_SHM="$STARKEEP_DIR/data.db-shm"
WATCHES_FILE="$STARKEEP_DIR/watches.json"

echo "This will permanently delete:"
echo "  $OBJECTS_DIR  (all object files)"
echo "  $DB_FILE (and WAL/SHM journal files)"
echo "  $WATCHES_FILE"
echo ""

YES=false
for arg in "$@"; do
  if [[ "$arg" == "--yes" || "$arg" == "-y" ]]; then YES=true; fi
done

if [[ "$YES" != "true" ]]; then
  read -r -p "Continue? [y/N] " confirm
  if [[ "$confirm" != "y" && "$confirm" != "Y" ]]; then
    echo "Aborted."
    exit 0
  fi
fi

# The processes that have the database open. Linux lists every open file in
# /proc, so a Linux computer without lsof gets the same answer. macOS keeps lsof
# in /usr/sbin, which a short PATH leaves out.
database_users() {
  if [[ -d /proc/self/fd ]]; then
    local fd
    for fd in /proc/[0-9]*/fd/*; do
      if [[ "$fd" -ef "$DB_FILE" ]]; then
        fd="${fd#/proc/}"
        echo "${fd%%/*}"
      fi
    done | sort -un
  else
    # lsof exits 1 without a word when no process has the file open. Any other
    # failure answers nothing, and a data server may still run.
    local answer status=0
    answer="$(PATH="$PATH:/usr/sbin" lsof -w -t "$DB_FILE" 2>&1)" || status=$?
    if [[ $status -gt 1 || ($status -eq 1 && -n "$answer") ]]; then
      echo "Deleted nothing. lsof could not say whether a program uses $DB_FILE (exit status $status): $answer" >&2
      echo "Try again. To delete without the check, quit every program that uses Starkeep, then delete the files that \`starkeep reset-local\` lists." >&2
      return 1
    fi
    echo "$answer"
  fi
}

# Any process that has the database open is using these files, whichever port it
# serves on and whichever checkout it runs from.
if [[ -f "$DB_FILE" ]]; then
  PIDS="$(database_users)" || exit 1
  if [[ -n "$PIDS" ]]; then
    USERS=""
    for pid in $PIDS; do
      USERS="${USERS:+$USERS, }pid $pid ($(ps -o command= -p "$pid" || true))"
    done
    echo "Deleted nothing. $DB_FILE is in use by $USERS. Stop the data server first: run \`starkeep stop data-server\`. If another program uses the file, close the program, or run \`kill ${PIDS//$'\n'/ }\`." >&2
    exit 1
  fi
fi

# The database goes first. The object files can take minutes, and a data server
# that starts meanwhile, or after a failure there, must not open a database that
# lists deleted files.
for f in "$DB_FILE" "$DB_WAL" "$DB_SHM" "$WATCHES_FILE"; do
  if [[ -f "$f" ]]; then
    rm "$f"
    echo "Deleted $f"
  fi
done

if [[ -d "$OBJECTS_DIR" ]]; then
  rm -rf "$OBJECTS_DIR"
  echo "Deleted $OBJECTS_DIR"
else
  echo "Objects directory not found, skipping: $OBJECTS_DIR"
fi

echo "Done. Start the data server to reinitialize."
