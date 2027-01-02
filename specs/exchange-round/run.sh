#!/bin/sh
# Usage: ./run.sh models/<name>.cfg [check|simulate] [seconds]
# Needs Java 11+ and tla2tools.jar: set TLA2TOOLS, or put the jar beside this script.
# The scripts of ../shared-copy set SPEC_DIR and SPEC_MODULE, and use this one.
set -e
here=$(cd "${SPEC_DIR:-$(dirname "$0")}" && pwd)
jar=${TLA2TOOLS:-$here/tla2tools.jar}
cfg=$1
module=${SPEC_MODULE:-ExchangeRound}
case "$(basename "$cfg")" in
  bytes-*) module=BytesWatermark;;
  repair-*) module=OutboundRepair;;
  cloudrows-*) module=CloudRows;;
  repeat-*) module=RepeatedRows;;
  sets-*) module=SharedSets;;
  browser-*) module=BrowserCopy;;
  ends-*) module=CopyEnds;;
  action-*) module=OneAction;;
esac
mode=${2:-check}
seconds=${3:-600}
meta=$(mktemp -d)
trap 'rm -rf "$meta"' EXIT
flags=""
[ "$mode" = simulate ] && flags="-simulate -depth 100"
cd "$here"
java -XX:+UseParallelGC -cp "$jar" tlc2.TLC $flags -workers "${WORKERS:-auto}" \
  -deadlock -metadir "$meta" -config "$cfg" "$module.tla" &
pid=$!
( sleep "$seconds"; kill "$pid" 2>/dev/null ) >/dev/null 2>&1 &
watchdog=$!
wait "$pid" || true
kill "$watchdog" 2>/dev/null || true
