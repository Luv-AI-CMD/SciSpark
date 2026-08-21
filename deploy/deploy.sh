#!/usr/bin/env bash
# Creates (or updates) the backend: one DynamoDB table, one Lambda, one public URL.
# Safe to re-run - it updates in place rather than duplicating anything.
set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
PREFIX="sci-oly"
TABLE="${PREFIX}-data"
FUNCTION="${PREFIX}-api"
ROLE="${PREFIX}-lambda-role"
MODEL="${MODEL:-gemini-3.7-flash}"
STUDENTS="${STUDENTS:-Arsh,Anayat}"

cd "$(dirname "$0")"

command -v aws >/dev/null || { echo "AWS CLI not found. Install it first: https://aws.amazon.com/cli/"; exit 1; }
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
echo "Account $ACCOUNT, region $REGION"

# ---------- secrets ----------
if [ -z "${GEMINI_API_KEY:-}" ]; then
  read -rsp "Gemini API key: " GEMINI_API_KEY; echo
fi
if [ -z "${COACH_PIN:-}" ]; then
  read -rsp "Choose a coach passcode: " COACH_PIN; echo
fi
[ -n "$GEMINI_API_KEY" ] || { echo "A Gemini API key is required."; exit 1; }
[ -n "$COACH_PIN" ] || { echo "A coach passcode is required."; exit 1; }

# ---------- table ----------
if aws dynamodb describe-table --table-name "$TABLE" --region "$REGION" >/dev/null 2>&1; then
  echo "Table $TABLE already exists"
else
  echo "Creating table $TABLE"
  aws dynamodb create-table \
    --table-name "$TABLE" --region "$REGION" \
    --attribute-definitions AttributeName=pk,AttributeType=S AttributeName=sk,AttributeType=S \
    --key-schema AttributeName=pk,KeyType=HASH AttributeName=sk,KeyType=RANGE \
    --billing-mode PAY_PER_REQUEST >/dev/null
  aws dynamodb wait table-exists --table-name "$TABLE" --region "$REGION"
fi

# ---------- role ----------
if aws iam get-role --role-name "$ROLE" >/dev/null 2>&1; then
  echo "Role $ROLE already exists"
else
  echo "Creating role $ROLE"
  aws iam create-role --role-name "$ROLE" --assume-role-policy-document '{
    "Version":"2012-10-17",
    "Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]
  }' >/dev/null
  aws iam attach-role-policy --role-name "$ROLE" \
    --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
  echo "Waiting 15s for IAM to propagate..."
  sleep 15
fi

aws iam put-role-policy --role-name "$ROLE" --policy-name "${PREFIX}-table-access" \
  --policy-document "{
    \"Version\":\"2012-10-17\",
    \"Statement\":[{
      \"Effect\":\"Allow\",
      \"Action\":[\"dynamodb:PutItem\",\"dynamodb:GetItem\",\"dynamodb:Query\",\"dynamodb:UpdateItem\",\"dynamodb:DeleteItem\"],
      \"Resource\":\"arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${TABLE}\"
    }]
  }"

ROLE_ARN="arn:aws:iam::${ACCOUNT}:role/${ROLE}"

# ---------- package ----------
rm -f function.zip
(cd lambda && zip -qr ../function.zip .)

ENV_VARS="Variables={TABLE_NAME=${TABLE},GEMINI_API_KEY=${GEMINI_API_KEY},COACH_PIN=${COACH_PIN},MODEL=${MODEL},STUDENTS=${STUDENTS}}"

if aws lambda get-function --function-name "$FUNCTION" --region "$REGION" >/dev/null 2>&1; then
  echo "Updating function $FUNCTION"
  aws lambda update-function-code --function-name "$FUNCTION" --region "$REGION" \
    --zip-file fileb://function.zip >/dev/null
  aws lambda wait function-updated --function-name "$FUNCTION" --region "$REGION"
  aws lambda update-function-configuration --function-name "$FUNCTION" --region "$REGION" \
    --timeout 300 --memory-size 512 --environment "$ENV_VARS" >/dev/null
else
  echo "Creating function $FUNCTION"
  aws lambda create-function --function-name "$FUNCTION" --region "$REGION" \
    --runtime nodejs22.x --handler index.handler --role "$ROLE_ARN" \
    --timeout 300 --memory-size 512 --environment "$ENV_VARS" \
    --zip-file fileb://function.zip >/dev/null
  aws lambda wait function-active --function-name "$FUNCTION" --region "$REGION"
fi

# Caps the blast radius if the URL is ever abused. 5 was too tight for
# normal use - opening a subject alone fires 3 parallel calls from
# SubjectWorkspace.reload(), plus Coach's own refreshSubjects and
# ScoreBoard's allScores alongside it, and React StrictMode doubles that
# in dev - so legitimate traffic was tripping AWS's own 429 throttle.
aws lambda put-function-concurrency --function-name "$FUNCTION" --region "$REGION" \
  --reserved-concurrent-executions 20 >/dev/null

# ---------- public URL ----------

# The Function URL answers CORS preflight itself - the function is never
# invoked for OPTIONS. Applied on every run so existing deployments get fixed.
CORS_JSON='{"AllowOrigins":["*"],"AllowMethods":["POST"],"AllowHeaders":["content-type"],"MaxAge":86400}'

if ! aws lambda get-function-url-config --function-name "$FUNCTION" --region "$REGION" >/dev/null 2>&1; then
  aws lambda create-function-url-config --function-name "$FUNCTION" --region "$REGION" \
    --auth-type NONE --cors "$CORS_JSON" >/dev/null
  aws lambda add-permission --function-name "$FUNCTION" --region "$REGION" \
    --statement-id AllowPublicFunctionUrl --action lambda:InvokeFunctionUrl \
    --principal '*' --function-url-auth-type NONE >/dev/null
  aws lambda add-permission --function-name "$FUNCTION" --region "$REGION" \
    --statement-id AllowPublicInvokeFunction --action lambda:InvokeFunction \
    --principal '*' --invoked-via-function-url >/dev/null
else
  aws lambda update-function-url-config --function-name "$FUNCTION" --region "$REGION" \
    --cors "$CORS_JSON" >/dev/null
fi

URL=$(aws lambda get-function-url-config --function-name "$FUNCTION" --region "$REGION" \
  --query FunctionUrl --output text)

rm -f function.zip

echo
echo "Backend is live."
echo "  API URL: $URL"
echo
echo "Next: put that URL in web/.env as VITE_API_URL, then run the site."
