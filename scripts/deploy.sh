#!/usr/bin/env bash
# Deploys the agent to AWS Lambda behind a public Function URL.
# Idempotent: creates the role/function/URL the first time, updates code+config after.
# Reads model settings from .env (never committed) and passes them as Lambda env vars.
set -euo pipefail
cd "$(dirname "$0")/.."

FN=${FN:-context-war}
REGION=${AWS_REGION:-us-east-1}
ROLE=${FN}-lambda-role
export AWS_PAGER=""
export MSYS_NO_PATHCONV=1  # Git Bash on Windows: keep /aws/lambda/... as is

npm run build >/dev/null
(cd dist && rm -f ../function.zip && powershell -NoProfile -Command "Compress-Archive -Force -Path index.js -DestinationPath ../function.zip" 2>/dev/null || zip -q ../function.zip index.js)

# --- environment for the function (from .env, if present) ---
ENV_JSON=$(node -e '
  try { process.loadEnvFile(); } catch {}
  const keys = ["LLM_PROVIDER","ANTHROPIC_API_KEY","ANTHROPIC_MODEL","EFFORT","BEDROCK_MODEL","BEDROCK_REGION","THINKING_BUDGET","LLM_TIMEOUT_MS"];
  const v = {}; for (const k of keys) if (process.env[k]) v[k] = process.env[k];
  console.log(JSON.stringify({ Variables: v }));')

# --- IAM role ---
if ! ROLE_ARN=$(aws iam get-role --role-name "$ROLE" --query Role.Arn --output text 2>/dev/null); then
  ROLE_ARN=$(aws iam create-role --role-name "$ROLE" --query Role.Arn --output text \
    --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}')
  aws iam attach-role-policy --role-name "$ROLE" --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
  aws iam put-role-policy --role-name "$ROLE" --policy-name bedrock-invoke --policy-document \
    '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["bedrock:InvokeModel","bedrock:InvokeModelWithResponseStream"],"Resource":"*"}]}'
  echo "created role, waiting for IAM propagation..."; sleep 12
fi

# --- function ---
if aws lambda get-function --function-name "$FN" --region "$REGION" >/dev/null 2>&1; then
  aws lambda update-function-code --function-name "$FN" --region "$REGION" --zip-file fileb://function.zip >/dev/null
  aws lambda wait function-updated --function-name "$FN" --region "$REGION"
  aws lambda update-function-configuration --function-name "$FN" --region "$REGION" --environment "$ENV_JSON" --timeout 90 --memory-size 1024 >/dev/null
  aws lambda wait function-updated --function-name "$FN" --region "$REGION"
else
  aws lambda create-function --function-name "$FN" --region "$REGION" --runtime nodejs22.x --handler index.handler \
    --role "$ROLE_ARN" --zip-file fileb://function.zip --timeout 90 --memory-size 1024 --environment "$ENV_JSON" >/dev/null
  aws lambda wait function-active-v2 --function-name "$FN" --region "$REGION"
fi

# --- public Function URL ---
if ! URL=$(aws lambda get-function-url-config --function-name "$FN" --region "$REGION" --query FunctionUrl --output text 2>/dev/null); then
  URL=$(aws lambda create-function-url-config --function-name "$FN" --region "$REGION" --auth-type NONE \
    --cors '{"AllowOrigins":["*"],"AllowMethods":["*"],"AllowHeaders":["content-type"]}' --query FunctionUrl --output text)
  aws lambda add-permission --function-name "$FN" --region "$REGION" --statement-id public-url \
    --action lambda:InvokeFunctionUrl --principal "*" --function-url-auth-type NONE >/dev/null
  aws lambda add-permission --function-name "$FN" --region "$REGION" --statement-id public-invoke \
    --action lambda:InvokeFunction --principal "*" --invoked-via-function-url >/dev/null 2>&1 || true
fi
# --- logs: keep 14 days (stated in the privacy policy) ---
aws logs create-log-group --log-group-name "/aws/lambda/$FN" --region "$REGION" >/dev/null 2>&1 || true
aws logs put-retention-policy --log-group-name "/aws/lambda/$FN" --retention-in-days 14 --region "$REGION"
rm -f function.zip
echo "Deployed: ${URL}"
echo "API:      ${URL}api/context-war"
