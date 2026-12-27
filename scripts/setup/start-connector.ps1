$ErrorActionPreference = 'Stop'
$record = $null
$env:VIZZIE_TRIAL = $null
$trialPath = Join-Path $PSScriptRoot 'trial.json'
if (Test-Path -LiteralPath $trialPath -PathType Leaf) {
  try { $trial = Get-Content -LiteralPath $trialPath -Raw -Encoding UTF8 | ConvertFrom-Json }
  catch { $trial = $null }
  if ($trial.key -cmatch '^[a-f0-9-]{36}\z' -and $trial.proof -cmatch '^[a-f0-9-]{36}\z' -and $trial.lockPort -match '^[0-9]{4,5}\z') {
    $proof = curl.exe -qfsS --noproxy '*' --max-time 2 "http://127.0.0.1:$($trial.lockPort)/trial/$($trial.key)"
    if (!$LASTEXITCODE -and $proof -ceq $trial.proof) {
      $record = $trial
      $env:VIZZIE_TRIAL = $trial.key
    }
  }
}
if (!$record) {
  $record = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'installation.json') -Raw -Encoding UTF8 | ConvertFrom-Json
}
$env:VIZZIE_DOUBAO_DATA = $record.data
$env:VIZZIE_DOUBAO_PORT = $record.port
$env:VIZZIE_DOUBAO_BIN = $record.binary
$env:PATH = "$(Split-Path -Parent $record.node);$(Split-Path -Parent $record.binary);$env:PATH"
$env:NODE_OPTIONS = $null
$env:NODE_PATH = $null
$env:VIZZIE_SKILL_PACKAGE = $null
Set-Location -LiteralPath $record.data
& $record.node (Join-Path $record.release 'bridge\doubao-server.js')
exit $LASTEXITCODE
