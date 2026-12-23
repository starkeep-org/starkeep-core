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

# Any process that has the database open is using these files, whichever port it
# serves on and whichever checkout it runs from. lsof exits 1 when none has.
if [[ -f "$DB_FILE" ]]; then
  HOLDERS="$(lsof -t "$DB_FILE" 2>/dev/null | tr '\n' ' ' || true)"
  if [[ -n "$HOLDERS" ]]; then
    HOLDERS="${HOLDERS% }"
    echo "Deleted nothing. $DB_FILE is in use by pid $HOLDERS. Stop the data server first: run \`starkeep stop data-server\`, or \`kill $HOLDERS\`." >&2
    exit 1
  fi
fi

if [[ -d "$OBJECTS_DIR" ]]; then
  rm -rf "$OBJECTS_DIR"
  echo "Deleted $OBJECTS_DIR"
else
  echo "Objects directory not found, skipping: $OBJECTS_DIR"
fi

for f in "$DB_FILE" "$DB_WAL" "$DB_SHM" "$WATCHES_FILE"; do
  if [[ -f "$f" ]]; then
    rm "$f"
    echo "Deleted $f"
  fi
done

echo "Done. Start the data server to reinitialize."
