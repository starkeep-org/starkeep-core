#!/bin/sh
# Usage: ./run.sh models/<name>.cfg [check|simulate] [seconds]
# Runs one model of this folder. See ../exchange-round/run.sh.
here=$(cd "$(dirname "$0")" && pwd)
SPEC_DIR=$here SPEC_MODULE=SharedCopy exec "$here/../exchange-round/run.sh" "$@"
