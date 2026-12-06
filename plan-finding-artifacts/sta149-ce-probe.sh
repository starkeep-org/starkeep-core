#!/usr/bin/env bash
# STA-149 live probe: how Cost Explorer behaves, for STA-148's cost reader.
#
# Read-only. It creates, changes and deletes nothing. Every call is a Cost Explorer read in
# us-east-1. AWS bills each Cost Explorer API request $0.01; this script makes at most 11.
#
# Run it once in each account (a plain AWS account, and an `aws signup` project account):
#   AWS_PROFILE=<profile> ./sta149-ce-probe.sh 2>&1 | tee sta149-ce-probe-<account kind>.log
#
# What it records:
#   C1  the reader's own request: this month, MONTHLY, UnblendedCost, grouped by SERVICE, with
#       TimePeriod.End = the first of next month (a future date). Shows whether a future End is
#       accepted, the SERVICE strings, and what an account with no cost data returns.
#       C1b/C1c run only if C1 fails: End = tomorrow, then End = today.
#   C2  the RECORD_TYPE values (GetDimensionValues, last 12 months).
#   C3  the SERVICE values (GetDimensionValues, last 12 months).
#   C4  which RECORD_TYPE values occur under which SERVICE (GetCostAndUsage grouped by both).
#   C5  the reader's request with its record-type filter, using the strings the current reader
#       skips. Shows whether Cost Explorer accepts filter values the account has never had.
#   C6  how far back a month can be read: 14, then 13, then 12 months ago, stopping at the first
#       that succeeds.
#
# The log prints the account ID and service names. Amounts are printed only as 0 or <nonzero>.
# Raw responses, with amounts, go to $OUT (default: a new temp directory). Commit neither.
# Needs: aws CLI v2, jq, python3.
set -uo pipefail

export AWS_PAGER=""
CE_REGION=us-east-1
OUT="${OUT:-$(mktemp -d "${TMPDIR:-/tmp}/sta149-ce-probe.XXXXXX")}"
mkdir -p "$OUT"
CALLS=0

say() { printf '\n== %s  [%s]\n' "$*" "$(date -u +%FT%TZ)"; }
result() { printf 'RESULT %-28s %s\n' "$1" "$2"; }

# First day of the UTC month that is $1 months from the current one (0 = this month).
month_start() {
  python3 -c 'import sys, datetime as d
t = d.datetime.now(d.timezone.utc).date()
m = t.year * 12 + t.month - 1 + int(sys.argv[1])
print("%04d-%02d-01" % (m // 12, m % 12 + 1))' "$1"
}
# The UTC date $1 days from today.
day() {
  python3 -c 'import sys, datetime as d
print(d.datetime.now(d.timezone.utc).date() + d.timedelta(days=int(sys.argv[1])))' "$1"
}

# ce <name> <subcommand> [args...]: one billed request. Response in $OUT/<name>.json.
ce() {
  local name="$1"; shift
  CALLS=$((CALLS + 1))
  if aws ce "$@" --region "$CE_REGION" --output json >"$OUT/$name.json" 2>"$OUT/$name.err"; then
    return 0
  fi
  sed 's/^/  /' "$OUT/$name.err"
  return 1
}
# Print a response with every amount reduced to 0 or <nonzero>.
redacted() {
  jq '(.. | objects | select(has("Amount")) | .Amount) |= (if (tonumber == 0) then "0" else "<nonzero>" end)' "$1"
}

ACCOUNT=$(aws sts get-caller-identity --query Account --output text) || { echo "no credentials"; exit 1; }
THIS_MONTH=$(month_start 0); NEXT_MONTH=$(month_start 1)
TODAY=$(day 0); TOMORROW=$(day 1); YEAR_AGO=$(month_start -12)

say "C0 context"
aws sts get-caller-identity
echo "today(UTC)=$TODAY this_month=$THIS_MONTH next_month=$NEXT_MONTH raw_output=$OUT"

# ---------------------------------------------------------------- C1 the reader's request
GROUP_SERVICE='Type=DIMENSION,Key=SERVICE'
END=""
say "C1 GetCostAndUsage this month, End = first of next month ($NEXT_MONTH, a future date)"
if ce c1 get-cost-and-usage --time-period "Start=$THIS_MONTH,End=$NEXT_MONTH" --granularity MONTHLY \
     --metrics UnblendedCost --group-by "$GROUP_SERVICE"; then
  END="$NEXT_MONTH"; C1=c1
  result future-end "ACCEPTED (End = first of next month)"
else
  result future-end "REJECTED (End = first of next month)"
  say "C1b same request, End = tomorrow ($TOMORROW)"
  if ce c1b get-cost-and-usage --time-period "Start=$THIS_MONTH,End=$TOMORROW" --granularity MONTHLY \
       --metrics UnblendedCost --group-by "$GROUP_SERVICE"; then
    END="$TOMORROW"; C1=c1b
    result end-tomorrow "ACCEPTED"
  else
    result end-tomorrow "REJECTED"
    say "C1c same request, End = today ($TODAY)"
    if ce c1c get-cost-and-usage --time-period "Start=$THIS_MONTH,End=$TODAY" --granularity MONTHLY \
         --metrics UnblendedCost --group-by "$GROUP_SERVICE"; then
      END="$TODAY"; C1=c1c
      result end-today "ACCEPTED"
    else
      result end-today "REJECTED"
    fi
  fi
fi

if [ -n "$END" ]; then
  echo "-- response (amounts reduced to 0 or <nonzero>):"
  redacted "$OUT/$C1.json"
  GROUPS_N=$(jq '[.ResultsByTime[].Groups[]] | length' "$OUT/$C1.json")
  PERIODS_N=$(jq '.ResultsByTime | length' "$OUT/$C1.json")
  NONZERO_N=$(jq '[.ResultsByTime[].Groups[] | select((.Metrics.UnblendedCost.Amount | tonumber) != 0)] | length' "$OUT/$C1.json")
  echo "-- SERVICE values this month:"
  jq -r '.ResultsByTime[].Groups[].Keys[0]' "$OUT/$C1.json" | sort -u | sed 's/^/  /'
  result this-month-shape "periods=$PERIODS_N groups=$GROUPS_N nonzero_groups=$NONZERO_N next_page=$(jq -r '.NextPageToken // "none"' "$OUT/$C1.json")"
else
  result this-month-shape "NO REQUEST SUCCEEDED (see errors above)"
  END="$TODAY"
fi

# ---------------------------------------------------------------- C2, C3 dimension values
say "C2 GetDimensionValues RECORD_TYPE, $YEAR_AGO to $END"
if ce c2 get-dimension-values --time-period "Start=$YEAR_AGO,End=$END" --dimension RECORD_TYPE; then
  jq -r '.DimensionValues[].Value' "$OUT/c2.json" | sort | sed 's/^/  /'
  result record-types "count=$(jq '.DimensionValues | length' "$OUT/c2.json")"
else result record-types "FAILED (see output)"; fi

say "C3 GetDimensionValues SERVICE, $YEAR_AGO to $END"
if ce c3 get-dimension-values --time-period "Start=$YEAR_AGO,End=$END" --dimension SERVICE; then
  jq -r '.DimensionValues[].Value' "$OUT/c3.json" | sort | sed 's/^/  /'
  result services "count=$(jq '.DimensionValues | length' "$OUT/c3.json")"
else result services "FAILED (see output)"; fi

# ---------------------------------------------------------------- C4 record types per service
say "C4 GetCostAndUsage grouped by SERVICE and RECORD_TYPE, $YEAR_AGO to $END"
if ce c4 get-cost-and-usage --time-period "Start=$YEAR_AGO,End=$END" --granularity MONTHLY \
     --metrics UnblendedCost --group-by "$GROUP_SERVICE" Type=DIMENSION,Key=RECORD_TYPE; then
  echo "-- record type <tab> service (first page):"
  jq -r '.ResultsByTime[].Groups[].Keys | "\(.[1])\t\(.[0])"' "$OUT/c4.json" | sort -u | sed 's/^/  /'
  result service-by-record-type "periods=$(jq '.ResultsByTime | length' "$OUT/c4.json") next_page=$(jq -r 'if .NextPageToken then "yes" else "none" end' "$OUT/c4.json")"
else result service-by-record-type "FAILED (see output)"; fi

# ---------------------------------------------------------------- C5 the reader's filter
SKIP='["Tax","Credit","Refund","RIFee","SavingsPlanRecurringFee"]'
say "C5 the reader's request with Filter: Not RECORD_TYPE in $SKIP"
if ce c5 get-cost-and-usage --time-period "Start=$THIS_MONTH,End=$END" --granularity MONTHLY \
     --metrics UnblendedCost --group-by "$GROUP_SERVICE" \
     --filter "{\"Not\":{\"Dimensions\":{\"Key\":\"RECORD_TYPE\",\"Values\":$SKIP}}}"; then
  echo "-- SERVICE values left after the filter:"
  jq -r '.ResultsByTime[].Groups[].Keys[0]' "$OUT/c5.json" | sort -u | sed 's/^/  /'
  result filtered-request "ACCEPTED groups=$(jq '[.ResultsByTime[].Groups[]] | length' "$OUT/c5.json")"
else result filtered-request "REJECTED (see output)"; fi

# ---------------------------------------------------------------- C6 how far back
say "C6 how far back one month can be read"
LOOKBACK=""
for back in 14 13 12; do
  S=$(month_start "-$back"); E=$(month_start "$((1 - back))")
  echo "-- $back months ago: $S to $E"
  if ce "c6-$back" get-cost-and-usage --time-period "Start=$S,End=$E" --granularity MONTHLY \
       --metrics UnblendedCost --group-by "$GROUP_SERVICE"; then
    echo "  ok: periods=$(jq '.ResultsByTime | length' "$OUT/c6-$back.json") groups=$(jq '[.ResultsByTime[].Groups[]] | length' "$OUT/c6-$back.json")"
    LOOKBACK="$back"; break
  fi
done
if [ "$LOOKBACK" = 14 ]; then result lookback "month starting 14 months ago ACCEPTED (limit not reached)"
elif [ -n "$LOOKBACK" ]; then result lookback "month starting $LOOKBACK months ago ACCEPTED; $((LOOKBACK + 1)) REJECTED"
else result lookback "12, 13 and 14 months ago all REJECTED"; fi

say "done: $CALLS Cost Explorer requests (about \$$(python3 -c "print('%.2f' % ($CALLS * 0.01))")). Verdicts: grep '^RESULT' in the log"
