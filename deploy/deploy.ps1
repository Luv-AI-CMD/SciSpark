# Creates (or updates) the backend: one DynamoDB table, one Lambda, one public URL.
# Safe to re-run - it updates in place rather than duplicating anything.
#
#   .\deploy.ps1
#   .\deploy.ps1 -Region us-west-2 -Students "Arsh,Anayat,Sam"

param(
  [string]$Region   = "us-east-1",
  [string]$Model    = "gemini-flash-latest",
  [string]$Students = "Arsh,Anayat"
)

Set-Location $PSScriptRoot

$Prefix   = "sci-oly"
$Table    = "$Prefix-data"
$FnName   = "$Prefix-api"
$RoleName = "$Prefix-lambda-role"
$TmpDir   = ".tmp"

# Runs the AWS CLI without letting its stderr trip PowerShell's error handling,
# which is the usual reason scripts like this die on Windows PowerShell 5.1.
function Invoke-Aws {
  param([string[]]$Arguments, [switch]$Quiet)
  $output = & aws @Arguments 2>&1
  $code = $LASTEXITCODE
  if ($code -ne 0 -and -not $Quiet) {
    Write-Host ($output | Out-String) -ForegroundColor Red
    throw "AWS command failed: aws $($Arguments -join ' ')"
  }
  return [pscustomobject]@{ Output = ($output | Out-String).Trim(); Code = $code }
}

function Test-AwsResource {
  param([string[]]$Arguments)
  return (Invoke-Aws -Arguments $Arguments -Quiet).Code -eq 0
}

function Read-Secret {
  param([string]$Prompt)
  $secure = Read-Host -Prompt $Prompt -AsSecureString
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringAuto($ptr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
}

# ---------- prerequisites ----------

if (-not (Get-Command aws -ErrorAction SilentlyContinue)) {
  Write-Host "AWS CLI not found. Install it with:" -ForegroundColor Red
  Write-Host "    winget install -e --id Amazon.AWSCLI" -ForegroundColor Yellow
  Write-Host "Then close this window, open a new PowerShell, and try again." -ForegroundColor Red
  exit 1
}

$identity = Invoke-Aws -Arguments @("sts","get-caller-identity","--query","Account","--output","text") -Quiet
if ($identity.Code -ne 0) {
  Write-Host "AWS CLI isn't signed in. Run 'aws configure' first." -ForegroundColor Red
  exit 1
}
$Account = $identity.Output
Write-Host "Account $Account, region $Region"

# ---------- secrets ----------

$GeminiKey = $env:GEMINI_API_KEY
if (-not $GeminiKey) { $GeminiKey = Read-Secret "Gemini API key" }
$CoachPin = $env:COACH_PIN
if (-not $CoachPin) { $CoachPin = Read-Secret "Choose a coach passcode" }

if (-not $GeminiKey) { Write-Host "A Gemini API key is required." -ForegroundColor Red; exit 1 }
if (-not $CoachPin)  { Write-Host "A coach passcode is required." -ForegroundColor Red; exit 1 }

New-Item -ItemType Directory -Force -Path $TmpDir | Out-Null

# ---------- table ----------

if (Test-AwsResource @("dynamodb","describe-table","--table-name",$Table,"--region",$Region)) {
  Write-Host "Table $Table already exists"
} else {
  Write-Host "Creating table $Table"
  Invoke-Aws -Arguments @(
    "dynamodb","create-table",
    "--table-name",$Table,"--region",$Region,
    "--attribute-definitions","AttributeName=pk,AttributeType=S","AttributeName=sk,AttributeType=S",
    "--key-schema","AttributeName=pk,KeyType=HASH","AttributeName=sk,KeyType=RANGE",
    "--billing-mode","PAY_PER_REQUEST"
  ) | Out-Null
  Invoke-Aws -Arguments @("dynamodb","wait","table-exists","--table-name",$Table,"--region",$Region) | Out-Null
}

# ---------- role ----------

$trustPath = Join-Path $TmpDir "trust.json"
@'
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Principal": { "Service": "lambda.amazonaws.com" }, "Action": "sts:AssumeRole" }
  ]
}
'@ | Set-Content -Path $trustPath -Encoding ascii

if (Test-AwsResource @("iam","get-role","--role-name",$RoleName)) {
  Write-Host "Role $RoleName already exists"
} else {
  Write-Host "Creating role $RoleName"
  Invoke-Aws -Arguments @(
    "iam","create-role","--role-name",$RoleName,
    "--assume-role-policy-document","file://$TmpDir/trust.json"
  ) | Out-Null
  Invoke-Aws -Arguments @(
    "iam","attach-role-policy","--role-name",$RoleName,
    "--policy-arn","arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
  ) | Out-Null
  Write-Host "Waiting 15s for IAM to propagate..."
  Start-Sleep -Seconds 15
}

$tableArn = "arn:aws:dynamodb:" + $Region + ":" + $Account + ":table/" + $Table
$policyPath = Join-Path $TmpDir "table-policy.json"
$policyJson = @{
  Version = "2012-10-17"
  Statement = @(
    @{
      Effect = "Allow"
      Action = @("dynamodb:PutItem","dynamodb:GetItem","dynamodb:Query","dynamodb:UpdateItem","dynamodb:DeleteItem")
      Resource = $tableArn
    }
  )
} | ConvertTo-Json -Depth 5
$policyJson | Set-Content -Path $policyPath -Encoding ascii

Invoke-Aws -Arguments @(
  "iam","put-role-policy","--role-name",$RoleName,
  "--policy-name","$Prefix-table-access",
  "--policy-document","file://$TmpDir/table-policy.json"
) | Out-Null

$RoleArn = "arn:aws:iam::" + $Account + ":role/" + $RoleName

# ---------- package ----------

if (Test-Path "function.zip") { Remove-Item "function.zip" }
Compress-Archive -Path "lambda\*" -DestinationPath "function.zip"

$envPath = Join-Path $TmpDir "env.json"
@{
  Variables = @{
    TABLE_NAME     = $Table
    GEMINI_API_KEY = $GeminiKey
    COACH_PIN      = $CoachPin
    MODEL          = $Model
    STUDENTS       = $Students
  }
} | ConvertTo-Json -Depth 4 | Set-Content -Path $envPath -Encoding ascii

if (Test-AwsResource @("lambda","get-function","--function-name",$FnName,"--region",$Region)) {
  Write-Host "Updating function $FnName"
  Invoke-Aws -Arguments @(
    "lambda","update-function-code","--function-name",$FnName,"--region",$Region,
    "--zip-file","fileb://function.zip"
  ) | Out-Null
  Invoke-Aws -Arguments @("lambda","wait","function-updated","--function-name",$FnName,"--region",$Region) | Out-Null
  Invoke-Aws -Arguments @(
    "lambda","update-function-configuration","--function-name",$FnName,"--region",$Region,
    "--timeout","300","--memory-size","512","--environment","file://$TmpDir/env.json"
  ) | Out-Null
} else {
  Write-Host "Creating function $FnName"
  Invoke-Aws -Arguments @(
    "lambda","create-function","--function-name",$FnName,"--region",$Region,
    "--runtime","nodejs22.x","--handler","index.handler","--role",$RoleArn,
    "--timeout","300","--memory-size","512","--environment","file://$TmpDir/env.json",
    "--zip-file","fileb://function.zip"
  ) | Out-Null
  Invoke-Aws -Arguments @("lambda","wait","function-active","--function-name",$FnName,"--region",$Region) | Out-Null
}

# Caps the blast radius if the URL is ever abused. 5 was too tight for
# normal use - opening a subject alone fires 3 parallel calls from
# SubjectWorkspace.reload(), plus Coach's own refreshSubjects and
# ScoreBoard's allScores alongside it, and React StrictMode doubles that
# in dev - so legitimate traffic was tripping AWS's own 429 throttle.
Invoke-Aws -Arguments @(
  "lambda","put-function-concurrency","--function-name",$FnName,"--region",$Region,
  "--reserved-concurrent-executions","20"
) | Out-Null

# ---------- public URL ----------

# The Function URL answers CORS preflight itself - the function is never
# invoked for OPTIONS. Applied on every run so existing deployments get fixed.
$corsPath = Join-Path $TmpDir "cors.json"
@'
{
  "AllowOrigins": ["*"],
  "AllowMethods": ["POST"],
  "AllowHeaders": ["content-type"],
  "MaxAge": 86400
}
'@ | Set-Content -Path $corsPath -Encoding ascii

if (-not (Test-AwsResource @("lambda","get-function-url-config","--function-name",$FnName,"--region",$Region))) {
  Invoke-Aws -Arguments @(
    "lambda","create-function-url-config","--function-name",$FnName,"--region",$Region,
    "--auth-type","NONE","--cors","file://$TmpDir/cors.json"
  ) | Out-Null
  Invoke-Aws -Arguments @(
    "lambda","add-permission","--function-name",$FnName,"--region",$Region,
    "--statement-id","AllowPublicFunctionUrl","--action","lambda:InvokeFunctionUrl",
    "--principal","*","--function-url-auth-type","NONE"
  ) | Out-Null
  Invoke-Aws -Arguments @(
    "lambda","add-permission","--function-name",$FnName,"--region",$Region,
    "--statement-id","AllowPublicInvokeFunction","--action","lambda:InvokeFunction",
    "--principal","*","--invoked-via-function-url"
  ) | Out-Null
} else {
  Invoke-Aws -Arguments @(
    "lambda","update-function-url-config","--function-name",$FnName,"--region",$Region,
    "--cors","file://$TmpDir/cors.json"
  ) | Out-Null
}

$urlResult = Invoke-Aws -Arguments @(
  "lambda","get-function-url-config","--function-name",$FnName,"--region",$Region,
  "--query","FunctionUrl","--output","text"
)

Remove-Item "function.zip" -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force $TmpDir -ErrorAction SilentlyContinue

Write-Host ""
Write-Host "Backend is live." -ForegroundColor Green
Write-Host ("  API URL: " + $urlResult.Output)
Write-Host ""
Write-Host "Next: put that URL in web\.env as VITE_API_URL, then run the site."
