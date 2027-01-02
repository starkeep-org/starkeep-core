#!/bin/sh
# Runs every model and compares TLC's verdict with expected.txt. Fails also for a
# model in models/ that expected.txt does not list.
# Usage: ./check-all.sh [name-filter]
# With QUICK=1, only the models tiered "quick" in expected.txt run (CI does this).
# With PART=1/3, every third model of these runs, from the first one on, so each
# model runs in exactly one part. CI runs the parts of one folder side by side.
# The scripts of ../shared-copy set SPEC_DIR and SPEC_MODULE, and use this one.
scripts=$(cd "$(dirname "$0")" && pwd)
cd "${SPEC_DIR:-$scripts}"
fail=0
number=0
# A model without one row and a known tier would never run, and nobody would notice.
for cfg in models/*.cfg; do
  name=$(basename "$cfg" .cfg)
  rows=$(awk -v name="$name" '$1 == name && ($3 == "quick" || $3 == "slow")' expected.txt | wc -l)
  if [ "$rows" -ne 1 ]; then
    echo "$name needs exactly one row in expected.txt, with the tier quick or slow"
    fail=1
  fi
done
while read -r name expect tier; do
  case "$name" in ''|'#'*) continue;; esac
  [ -n "$QUICK" ] && [ "$tier" != quick ] && continue
  [ -n "$1" ] && case "$name" in *$1*) ;; *) continue;; esac
  number=$((number + 1))
  [ -n "$PART" ] && [ $(((number - ${PART%/*}) % ${PART#*/})) -ne 0 ] && continue
  out=$("$scripts/run.sh" "models/$name.cfg" check "${SECONDS_PER_MODEL:-600}" 2>&1)
  if echo "$out" | grep -q "No error has been found"; then got=pass
  elif v=$(echo "$out" | sed -n 's/^Error: Invariant \([A-Za-z]*\) is violated.*/\1/p' | head -1); [ -n "$v" ]; then got=$v
  # TLC does not name the property, so a model that has to fail checks only one.
  elif echo "$out" | grep -q "Temporal properties were violated"; then
    got=$(sed -n 's/^PROPERTY //p' "models/$name.cfg")
  else got=incomplete; fi
  states=$(echo "$out" | sed -n 's/.* \([0-9,]*\) distinct states found.*/\1/p' | tail -1)
  depth=$(echo "$out" | sed -n 's/^The depth of the complete state graph search is \([0-9]*\).*/\1/p')
  if [ "$got" = "$expect" ]; then mark=ok; else mark=UNEXPECTED; fail=1; fi
  printf '%-28s expected %-26s got %-26s states %-10s depth %s  %s\n' "$name" "$expect" "$got" "${states:--}" "${depth:--}" "$mark"
  mkdir -p traces; echo "$out" > "traces/$name.out"
done < expected.txt
exit $fail
