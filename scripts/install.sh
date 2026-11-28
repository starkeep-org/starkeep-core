#!/bin/sh
# Install Starkeep on this computer:
#
#   curl -fsSL https://starkeep.app/install.sh | sh
#   curl -fsSL https://starkeep.app/install.sh | sh -s -- --dir ~/src/starkeep
#
# The script clones starkeep-core into ~/.starkeep/platform (or --dir), or
# pulls there when a checkout already exists, so a second run repairs or
# updates the first. --dir may also name a checkout cloned by hand. Then it
# runs `starkeep setup` in the checkout with every other argument passed
# through. Setup checks Node and pnpm, installs the workspace and starts the
# local services. When the pull brought new commits, setup restarts the data
# server and Drive that run, so they run the new code. A run that stops before
# the restart leaves it pending, so the next run or `starkeep update
# --platform --local` restarts them.
#
# Under `curl | sh`, standard input is the download, so setup reads its
# answers from the terminal (/dev/tty). Without a terminal, setup needs --yes.
#
# Options the script reads itself:
#   --dir <path>    Where the checkout lives (default ~/.starkeep/platform).
#   --repo <url>    The repository to clone (default starkeep-core on GitHub).

set -eu

DIR="${HOME}/.starkeep/platform"
REPO="https://github.com/starkeep-org/starkeep-core.git"

fail() {
  printf '\n%s\n\n' "$1" >&2
  exit 1
}

# Split our own options from the ones setup receives, keeping their order.
SETUP_ARGS=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dir)
      [ $# -ge 2 ] || fail "--dir needs a folder."
      DIR="$2"
      shift 2
      ;;
    --repo)
      [ $# -ge 2 ] || fail "--repo needs a repository URL."
      REPO="$2"
      shift 2
      ;;
    *)
      # Quote each argument for the `eval set --` below.
      quoted=$(printf '%s\n' "$1" | sed "s/'/'\\\\''/g")
      SETUP_ARGS="$SETUP_ARGS '$quoted'"
      shift
      ;;
  esac
done
eval "set -- $SETUP_ARGS"

command -v git >/dev/null 2>&1 ||
  fail "Starkeep needs git. Install it (on macOS: xcode-select --install), then run this again."
command -v node >/dev/null 2>&1 ||
  fail "Starkeep needs Node 24 or later. Install it (for example with nvm: nvm install 24), then run this again."

# Set when the pull below brings new commits, so setup restarts the running
# data server and Drive on the new code.
PULLED=""
if [ -d "$DIR/.git" ]; then
  [ -f "$DIR/scripts/starkeep.mjs" ] ||
    fail "$DIR is a git repository but not a Starkeep checkout. Pick a Starkeep checkout or an empty folder with --dir."
  printf 'Updating the Starkeep checkout in %s…\n' "$DIR"
  BEFORE=$(git -C "$DIR" rev-parse HEAD)
  git -C "$DIR" pull --ff-only ||
    fail "Could not update $DIR with git pull --ff-only. Commit or stash your changes there, then run this again."
  if [ "$(git -C "$DIR" rev-parse HEAD)" != "$BEFORE" ]; then
    PULLED="--after-platform-pull"
    # The marker `starkeep update --platform` leaves, so a run that stops
    # before setup restarts the services gets the restart on the next run.
    MARKER_DIR="${STARKEEP_DIR:-$HOME/.starkeep}"
    mkdir -p "$MARKER_DIR"
    (umask 077 && date -u +%Y-%m-%dT%H:%M:%SZ >"$MARKER_DIR/platform-restart-pending")
  fi
elif [ -e "$DIR" ] && [ -n "$(ls -A "$DIR" 2>/dev/null)" ]; then
  fail "$DIR exists and is not a Starkeep checkout. Move it away, or pick another folder with --dir."
else
  printf 'Cloning Starkeep into %s…\n' "$DIR"
  mkdir -p "$(dirname "$DIR")"
  git clone "$REPO" "$DIR" || fail "Could not clone $REPO."
fi

cd "$DIR"
[ -z "$PULLED" ] || set -- "$@" "$PULLED"
if (exec </dev/tty) 2>/dev/null; then
  exec node scripts/starkeep.mjs setup "$@" </dev/tty
else
  exec node scripts/starkeep.mjs setup "$@"
fi
