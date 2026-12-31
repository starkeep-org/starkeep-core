#!/bin/sh
# Runs the models of this folder and compares TLC's verdicts with expected.txt.
# See ../exchange-round/check-all.sh for the filter and for QUICK=1.
here=$(cd "$(dirname "$0")" && pwd)
SPEC_DIR=$here SPEC_MODULE=SharedCopy exec "$here/../exchange-round/check-all.sh" "$@"
