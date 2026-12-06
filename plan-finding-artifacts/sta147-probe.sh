#!/usr/bin/env bash
# STA-147 live probe for an `aws signup` project account.
#
# Settles the rows AWS's documentation leaves open:
#   P1  D12  cur:PutReportDefinition / bcm-data-exports:CreateExport (expect SCP deny),
#            ce:GetCostAndUsage (expect success; one Cost Explorer API request is billed)
#   P2  D13  service quotas that per-app installs consume
#   P3  R1   Cognito identity pool (enhanced flow) -> STS AssumeRoleWithWebIdentity under the RCP
#       R1b  the web-identity session reading S3 (s3:* is in the RCP)
#       R2   S3 presigned URL GET from an anonymous client (curl)
#   P4  RCP  control test: does the RCP actually apply? An account OUTSIDE the org reads the
#            probe bucket through a bucket policy that grants it. Expect 403 if the RCP is
#            enforced, 200 if not. Needs OUTSIDE_PROFILE (a CLI profile for any AWS account that
#            is not in this project's organization); skipped otherwise.
#
# Every resource is named sta147-<random> and deleted on exit (trap), including on failure.
# P1 creates nothing: it points at a bucket name that does not exist, so an SCP deny is the
# only way the call can fail with AccessDenied before bucket validation.
#
# Usage:  REGION=<the project's region, e.g. us-east-2> [OUTSIDE_PROFILE=<profile>] \
#           ./sta147-probe.sh 2>&1 | tee sta147-probe.log
# Needs:  aws CLI v2, jq, curl; credentials for the project account (e.g. `aws login`).
set -uo pipefail

: "${REGION:?Set REGION to the project region (AWS Settings > Project > Additional Info)}"
export AWS_REGION="$REGION" AWS_DEFAULT_REGION="$REGION" AWS_PAGER=""
PFX="sta147-$(head -c4 /dev/urandom | od -An -tx1 | tr -d ' \n')"
ACCOUNT=$(aws sts get-caller-identity --query Account --output text) || { echo "no credentials"; exit 1; }
BUCKET="${PFX}-probe-${ACCOUNT}-${REGION}"
ROLE="${PFX}-webid"
PASSWORD="Pr0be-$(head -c12 /dev/urandom | od -An -tx1 | tr -d ' \n')!"
USERNAME="${PFX}-user"
POOL_ID="" ; IDP_ID=""

say() { printf '\n== %s  [%s]\n' "$*" "$(date -u +%FT%TZ)"; }
result() { printf 'RESULT %-28s %s\n' "$1" "$2"; }

cleanup() {
  say "cleanup ($PFX)"
  [ -n "$IDP_ID" ] && aws cognito-identity delete-identity-pool --identity-pool-id "$IDP_ID" && echo "deleted identity pool $IDP_ID"
  [ -n "$POOL_ID" ] && aws cognito-idp delete-user-pool --user-pool-id "$POOL_ID" && echo "deleted user pool $POOL_ID"
  if aws iam get-role --role-name "$ROLE" >/dev/null 2>&1; then
    aws iam delete-role-policy --role-name "$ROLE" --policy-name read-probe-bucket
    aws iam delete-role --role-name "$ROLE" && echo "deleted role $ROLE"
  fi
  if aws s3api head-bucket --bucket "$BUCKET" >/dev/null 2>&1; then
    aws s3 rm "s3://$BUCKET" --recursive >/dev/null
    aws s3api delete-bucket --bucket "$BUCKET" && echo "deleted bucket $BUCKET"
  fi
  say "leftovers check (expect nothing)"
  aws s3api list-buckets --query "Buckets[?starts_with(Name,'$PFX')].Name" --output text
  aws iam list-roles --query "Roles[?starts_with(RoleName,'$PFX')].RoleName" --output text
  aws cognito-idp list-user-pools --max-results 60 --query "UserPools[?starts_with(Name,'$PFX')].Id" --output text
  aws cognito-identity list-identity-pools --max-results 60 --query "IdentityPools[?starts_with(IdentityPoolName,'${PFX//-/_}')].IdentityPoolId" --output text
}
trap cleanup EXIT

say "P0 context"
echo "prefix=$PFX account=$ACCOUNT region=$REGION"
aws sts get-caller-identity
aws organizations describe-organization 2>&1 | head -20
# describe-organization's AvailablePolicyTypes is deprecated ("doesn't provide complete
# information"); AWS points to ListRoots, which may be management-account only. Record either way.
aws organizations list-roots --query 'Roots[].PolicyTypes' --output json 2>&1 | head -20

# ---------------------------------------------------------------- P1 cost data (D12)
say "P1a cur:PutReportDefinition (expect explicit deny in an SCP)"
aws cur put-report-definition --region us-east-1 --report-definition "{
  \"ReportName\":\"${PFX}-cur\",\"TimeUnit\":\"DAILY\",\"Format\":\"textORcsv\",\"Compression\":\"GZIP\",
  \"AdditionalSchemaElements\":[],\"S3Bucket\":\"${PFX}-does-not-exist\",\"S3Prefix\":\"reports\",\"S3Region\":\"$REGION\",
  \"RefreshClosedReports\":true,\"ReportVersioning\":\"OVERWRITE_REPORT\"}" 2>&1 | tee /tmp/p1a.txt
if grep -q "service control policy" /tmp/p1a.txt; then result D12-cur "BLOCKED (SCP)"
elif grep -q "ValidationException" /tmp/p1a.txt; then result D12-cur "INCONCLUSIVE (input validation ran first)"
else result D12-cur "see output"; fi
aws cur delete-report-definition --region us-east-1 --report-name "${PFX}-cur" >/dev/null 2>&1 || true

say "P1b bcm-data-exports:CreateExport (expect explicit deny in an SCP)"
aws bcm-data-exports create-export --region us-east-1 --export "{
  \"Name\":\"${PFX}-export\",
  \"DataQuery\":{\"QueryStatement\":\"SELECT line_item_product_code FROM COST_AND_USAGE_REPORT\",
    \"TableConfigurations\":{\"COST_AND_USAGE_REPORT\":{\"TIME_GRANULARITY\":\"DAILY\",\"INCLUDE_RESOURCES\":\"FALSE\",
    \"INCLUDE_SPLIT_COST_ALLOCATION_DATA\":\"FALSE\",\"INCLUDE_MANUAL_DISCOUNT_COMPATIBILITY\":\"FALSE\"}}},
  \"DestinationConfigurations\":{\"S3Destination\":{\"S3Bucket\":\"${PFX}-does-not-exist\",\"S3Prefix\":\"e\",\"S3Region\":\"$REGION\",
    \"S3OutputConfigurations\":{\"OutputType\":\"CUSTOM\",\"Format\":\"TEXT_OR_CSV\",\"Compression\":\"GZIP\",\"Overwrite\":\"OVERWRITE_REPORT\"}}},
  \"RefreshCadence\":{\"Frequency\":\"SYNCHRONOUS\"}}" 2>&1 | tee /tmp/p1b.txt
grep -q "service control policy" /tmp/p1b.txt && result D12-data-exports "BLOCKED (SCP)" || result D12-data-exports "see output"

say "P1c ce:GetCostAndUsage grouped by service (expect success)"
START=$(date -u +%Y-%m-01); END=$(date -u -d tomorrow +%F 2>/dev/null || date -u -v+1d +%F)
if aws ce get-cost-and-usage --region us-east-1 --time-period "Start=$START,End=$END" --granularity MONTHLY \
     --metrics UnblendedCost --group-by Type=DIMENSION,Key=SERVICE --output json | tee /tmp/p1c.json | jq '.ResultsByTime[0].Groups | length'; then
  result D12-cost-explorer "WORKS"
else result D12-cost-explorer "FAILED (see output)"; fi

# ---------------------------------------------------------------- P2 quotas (D13)
say "P2 quotas"
q() { aws service-quotas get-service-quota --region "$1" --service-code "$2" --quota-code "$3" \
        --query 'Quota.[ServiceCode,QuotaName,Value]' --output text 2>&1; }
q "$REGION" lambda L-B99A9384          # Concurrent executions
q us-east-1 iam L-FE177D64             # Roles per account
q us-east-1 iam L-E95E4862             # Customer managed policies per account
q us-east-1 cloudfront L-24B04930      # Distributions per account
aws service-quotas list-aws-default-service-quotas --region "$REGION" --service-code apigateway \
  --query "Quotas[?contains(QuotaName,'Route') || contains(QuotaName,'route')].[QuotaName,Value]" --output text 2>&1
aws service-quotas list-service-quotas --region "$REGION" --service-code apigateway \
  --query "Quotas[?contains(QuotaName,'Route') || contains(QuotaName,'route')].[QuotaName,Value]" --output text 2>&1
aws service-quotas list-service-quotas --region "$REGION" --service-code dsql --query 'Quotas[].[QuotaName,Value]' --output text 2>&1 | head
aws lambda get-account-settings --query 'AccountLimit' --output json

# ---------------------------------------------------------------- P3 runtime (R1, R1b, R2)
say "P3 setup: bucket, user pool, client, user, identity pool, web-identity role"
aws s3api create-bucket --bucket "$BUCKET" --create-bucket-configuration "LocationConstraint=$REGION" >/dev/null \
  || aws s3api create-bucket --bucket "$BUCKET" >/dev/null   # us-east-1 takes no LocationConstraint
echo "probe-object $PFX" | aws s3 cp - "s3://$BUCKET/probe.txt"

POOL_ID=$(aws cognito-idp create-user-pool --pool-name "$PFX" --query UserPool.Id --output text)
CLIENT_ID=$(aws cognito-idp create-user-pool-client --user-pool-id "$POOL_ID" --client-name "$PFX" \
  --explicit-auth-flows ALLOW_USER_PASSWORD_AUTH ALLOW_REFRESH_TOKEN_AUTH --query UserPoolClient.ClientId --output text)
aws cognito-idp admin-create-user --user-pool-id "$POOL_ID" --username "$USERNAME" --message-action SUPPRESS >/dev/null
aws cognito-idp admin-set-user-password --user-pool-id "$POOL_ID" --username "$USERNAME" --password "$PASSWORD" --permanent
PROVIDER="cognito-idp.${REGION}.amazonaws.com/${POOL_ID}"
IDP_ID=$(aws cognito-identity create-identity-pool --identity-pool-name "${PFX//-/_}" --no-allow-unauthenticated-identities \
  --cognito-identity-providers "ProviderName=$PROVIDER,ClientId=$CLIENT_ID,ServerSideTokenCheck=false" \
  --query IdentityPoolId --output text)

aws iam create-role --role-name "$ROLE" --assume-role-policy-document "{
  \"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",
  \"Principal\":{\"Federated\":\"cognito-identity.amazonaws.com\"},
  \"Action\":[\"sts:AssumeRoleWithWebIdentity\",\"sts:TagSession\"],
  \"Condition\":{\"StringEquals\":{\"cognito-identity.amazonaws.com:aud\":\"$IDP_ID\"},
  \"ForAnyValue:StringLike\":{\"cognito-identity.amazonaws.com:amr\":\"authenticated\"}}}]}" >/dev/null
aws iam put-role-policy --role-name "$ROLE" --policy-name read-probe-bucket --policy-document "{
  \"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":\"s3:GetObject\",\"Resource\":\"arn:aws:s3:::$BUCKET/*\"}]}"
ROLE_ARN="arn:aws:iam::${ACCOUNT}:role/${ROLE}"
aws cognito-identity set-identity-pool-roles --identity-pool-id "$IDP_ID" --roles "authenticated=$ROLE_ARN"
echo "pool=$POOL_ID client=$CLIENT_ID identityPool=$IDP_ID role=$ROLE_ARN"

say "R1 sign in and get AWS credentials through the identity pool (enhanced flow, unsigned calls)"
ID_TOKEN=$(aws cognito-idp initiate-auth --client-id "$CLIENT_ID" --auth-flow USER_PASSWORD_AUTH \
  --auth-parameters "USERNAME=$USERNAME,PASSWORD=$PASSWORD" --query AuthenticationResult.IdToken --output text)
LOGINS="{\"$PROVIDER\":\"$ID_TOKEN\"}"
IDENTITY_ID=$(aws cognito-identity get-id --identity-pool-id "$IDP_ID" --logins "$LOGINS" --no-sign-request --query IdentityId --output text)
CREDS=""
for i in 1 2 3 4 5 6; do   # IAM role propagation can take a few seconds
  if CREDS=$(aws cognito-identity get-credentials-for-identity --identity-id "$IDENTITY_ID" --logins "$LOGINS" \
               --no-sign-request --output json 2>/tmp/r1.err); then break; fi
  cat /tmp/r1.err; CREDS=""; sleep 10
done
if [ -n "$CREDS" ]; then result R1-identity-pool-creds "WORKS"; else result R1-identity-pool-creds "BLOCKED/FAILED (see output)"; fi

if [ -n "$CREDS" ]; then
  say "R1b the web-identity session reads S3"
  export_creds() (
    AK=$(jq -r .Credentials.AccessKeyId <<<"$CREDS")
    SK=$(jq -r .Credentials.SecretKey <<<"$CREDS")
    ST=$(jq -r .Credentials.SessionToken <<<"$CREDS")
    unset AWS_PROFILE
    export AWS_ACCESS_KEY_ID="$AK" AWS_SECRET_ACCESS_KEY="$SK" AWS_SESSION_TOKEN="$ST"
    "$@"
  )
  export_creds aws sts get-caller-identity
  if export_creds aws s3 cp "s3://$BUCKET/probe.txt" - ; then result R1b-webid-s3-read "WORKS"
  else result R1b-webid-s3-read "BLOCKED/FAILED"; fi

  say "R2 presigned URL signed by the web-identity session, fetched anonymously"
  URL=$(export_creds aws s3 presign "s3://$BUCKET/probe.txt" --expires-in 300)
  CODE=$(curl -s -o /tmp/r2.body -w '%{http_code}' "$URL"); cat /tmp/r2.body; echo
  [ "$CODE" = 200 ] && result R2-presigned-webid "WORKS (HTTP 200)" || result R2-presigned-webid "BLOCKED (HTTP $CODE)"
fi

say "R2 presigned URL signed by the caller's own credentials, fetched anonymously"
URL=$(aws s3 presign "s3://$BUCKET/probe.txt" --expires-in 300)
CODE=$(curl -s -o /tmp/r2b.body -w '%{http_code}' "$URL"); cat /tmp/r2b.body; echo
[ "$CODE" = 200 ] && result R2-presigned-caller "WORKS (HTTP 200)" || result R2-presigned-caller "BLOCKED (HTTP $CODE)"

# ---------------------------------------------------------------- P4 RCP control test
if [ -n "${OUTSIDE_PROFILE:-}" ]; then
  say "P4 RCP control: an account outside the org reads the probe bucket via a bucket policy grant"
  OUTSIDE_ACCOUNT=$(aws sts get-caller-identity --profile "$OUTSIDE_PROFILE" --query Account --output text)
  OUTSIDE_ORG=$(aws organizations describe-organization --profile "$OUTSIDE_PROFILE" --query Organization.Id --output text 2>/dev/null || echo none)
  THIS_ORG=$(aws organizations describe-organization --query Organization.Id --output text)
  echo "outside account=$OUTSIDE_ACCOUNT outside org=$OUTSIDE_ORG this org=$THIS_ORG"
  if [ "$OUTSIDE_ACCOUNT" = "$ACCOUNT" ] || [ "$OUTSIDE_ORG" = "$THIS_ORG" ]; then
    result P4-rcp-control "SKIPPED (OUTSIDE_PROFILE is not outside this org)"
  else
    aws s3api put-bucket-policy --bucket "$BUCKET" --policy "{
      \"Version\":\"2012-10-17\",\"Statement\":[{\"Sid\":\"Sta147OutsideRead\",\"Effect\":\"Allow\",
      \"Principal\":{\"AWS\":\"arn:aws:iam::${OUTSIDE_ACCOUNT}:root\"},
      \"Action\":\"s3:GetObject\",\"Resource\":\"arn:aws:s3:::$BUCKET/probe.txt\"}]}"
    sleep 5
    # get-object, not `s3 cp`: cp sends HeadObject first, and a HEAD error has no body to name a policy.
    if aws s3api get-object --bucket "$BUCKET" --key probe.txt /dev/stdout --profile "$OUTSIDE_PROFILE" --region "$REGION" 2>/tmp/p4.err; then
      result P4-rcp-control "NOT ENFORCED (outside account read the object)"
    else
      cat /tmp/p4.err
      if grep -q "resource control policy" /tmp/p4.err; then result P4-rcp-control "ENFORCED (denied by RCP)"
      else result P4-rcp-control "DENIED (403; message doesn't name the RCP - see output)"; fi
    fi
  fi
else
  say "P4 skipped: set OUTSIDE_PROFILE to a CLI profile for an account outside this org"
fi

say "done: grep '^RESULT' sta147-probe.log for the verdict lines"
