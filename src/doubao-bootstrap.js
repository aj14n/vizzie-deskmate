// These are the exact signed-off script bytes hashed by the panel and uploaded
// with its immutable connector tag. They never resolve through GitHub Latest.
import { releasesPage, stableFeed } from '../bridge/doubao-version.js';

// The installer needs only this standalone module before it verifies the candidate.
export const setupDependency = 'node_modules/jszip/dist/jszip.js';

const mac = String.raw`#!/bin/bash
set -euo pipefail
umask 077
fail() { echo "$1" >&2; exit 1; }
unknown='无法确认这台 Mac 的芯片架构，请在本机终端重试。'
probe() {
  if ! result=$(LC_ALL=C "$@" 2>&1); then
    case "$result" in
      *'Operation not permitted'*|*'Permission denied'*) fail '当前环境无权读取系统架构，请在本机终端重试。' ;;
      *) fail "$unknown" ;;
    esac
  fi
}
probe uname -s
[[ $result == Darwin ]] || fail '需要 Apple 芯片 Mac。'
probe uname -m
case "$result" in
  arm64) ;;
  x86_64)
    # Rosetta reports x86_64 even on Apple silicon.
    probe sysctl -n hw.optional.arm64
    case "$result" in
      1) ;;
      0) fail '需要 Apple 芯片 Mac。' ;;
      *) fail "$unknown" ;;
    esac ;;
  *) fail "$unknown" ;;
esac
[[ $1 =~ ^[a-f0-9]{64}$ && $2 =~ ^[0-9]{13}$ && $3 =~ ^(setup|repair|authorize)$ ]] || fail '请重新复制完整准备指令。'
unset NODE_OPTIONS NODE_PATH
args=(--agent --setup-challenge "$1" --expires-at "$2" --mode "$3")
base="$HOME/Library/Application Support/Vizzie Deskmate"
work=$(mktemp -d "${'$'}{TMPDIR:-/tmp}/vd-setup.XXXXXXXXXX")
trap 'rm -rf "$work"' EXIT
cd "$work"
hash() { /usr/bin/openssl dgst -sha256 < "$1" | awk '{print $NF}'; }
valid() { [[ -f "$1" && ! -L "$1" && $2 =~ ^[a-f0-9]{64}$ && $(hash "$1") == "$2" ]]; }
field() { /usr/bin/plutil -extract "$1" raw -expect "$2" -o - "$record"; }
mkdir -p "$base/launchers"
cp "$0" "$work/launcher"
mv -f "$work/launcher" "$base/launchers/$(hash "$0").sh"
record="$base/installation.json"
if [[ -f "$record" ]] && [[ $(field managed bool 2>/dev/null || true) == true ]]; then
  node=$(field node string 2>/dev/null || true)
  app=$(field release string 2>/dev/null || true)
  if [[ $node == "$base"/runtimes/* && $app == "$base"/versions/* ]] &&
      valid "$node" "$(field nodeSha256 string)" && valid "$app/scripts/setup/first-install.mjs" "$(field setupSha256 string)"; then
    status=0
    "$node" "$app/scripts/setup/first-install.mjs" "${'$'}{args[@]}" --local || status=$?
    [[ $status == 42 ]] || exit "$status"
  fi
fi
[[ $3 != authorize ]] || fail '本机连接器暂时不可用，请回到设计同桌重试。'
record="$work/stable.json"
status=$(curl -qfs --proto '=https' --connect-timeout 15 --max-time 30 --max-filesize 8192 -w '%{http_code}' -o "$record" '${stableFeed}?check='$(date +%s)) || fail '无法读取正式版本，请检查网络后重试。'
[[ $status == 200 && $(field schema integer) == 1 ]] || fail '无法读取正式版本。'
v=$(field version string)
min=$(field minSupportedVersion string)
part='(0|[1-9][0-9]{0,8})'
version() { [[ $1 =~ ^$part[.]$part[.]$part$ ]]; }
version "$v" && version "$min" || fail '版本信息无效。'
awk -v v="$v" -v min="$min" 'BEGIN {
  split(v,a,"[.]"); split(min,b,"[.]")
  for(i=1;i<=3;i++) if(a[i]+0 != b[i]+0) exit (a[i]+0 < b[i]+0)
}' || fail '当前版本已撤回。'
url='${releasesPage}/download/v'"$v"
download() {
  local name size digest
  name=$(field "$1.name" string)
  size=$(field "$1.size" integer)
  digest=$(field "$1.sha256" string)
  [[ $name == "$2" && $size =~ ^[1-9][0-9]{0,7}$ && $size -le $4 && $digest =~ ^[a-f0-9]{64}$ ]] || fail '制品清单无效。'
  curl -qfsL --proto '=https' --proto-redir '=https' --max-redirs 4 --connect-timeout 15 --max-time 300 --max-filesize "$size" -o "$3" "$url/$name" || fail '无法下载准备文件，请检查网络后重试。'
  [[ $(stat -f %z "$3") == "$size" ]] && valid "$3" "$digest" || fail '下载校验失败。'
}
entry=platforms.darwin-arm64
nv=$(field "$entry.version" string)
digest=$(field "$entry.sha256" string)
exe=$(field "$entry.executableSha256" string)
version "$nv" && [[ $digest =~ ^[a-f0-9]{64}$ ]] || fail '运行环境信息无效。'
node="$base/runtimes/darwin-arm64-$digest/node"
download connector "vizzie-deskmate-doubao-$v.zip" connector.zip 33554432
if ! valid "$node" "$exe"; then
  download "$entry" "vizzie-node-$nv-darwin-arm64.zip" runtime.zip 67108864
  /usr/bin/tar -xf runtime.zip node
  node="$work/node"
  valid "$node" "$exe" || fail '运行环境校验失败。'
  chmod 700 "$node"
  args+=(--node-archive "$work/runtime.zip")
fi
mkdir app
/usr/bin/tar -xf connector.zip -C app
/usr/bin/tar -xf app/production.zip -C app ${setupDependency}
"$node" "$work/app/scripts/setup/first-install.mjs" "${'$'}{args[@]}" --manifest "$record" --archive "$work/connector.zip"
`;

// Windows PowerShell 5.1 reads non-ASCII scripts as UTF-8 only with a BOM.
const windows =
  '\uFEFF' +
  String.raw`param([string]$Challenge,[string]$ExpiresAt,[string]$Mode)
$ErrorActionPreference = 'Stop'
if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64' -or $env:PROCESSOR_ARCHITEW6432) { throw '需要 Windows x64。' }
if ($Challenge -cnotmatch '^[a-f0-9]{64}\z' -or $ExpiresAt -cnotmatch '^\d{13}\z' -or $Mode -cnotmatch '^(setup|authorize|repair)\z') { throw '请重新复制完整准备指令。' }
$env:NODE_OPTIONS = $null
$env:NODE_PATH = $null
$base = Join-Path $env:LOCALAPPDATA 'Vizzie Deskmate'
$cache = Join-Path $base 'launchers'
$null = New-Item -ItemType Directory -Path $cache -Force
$cacheFile = Join-Path $cache ((Get-FileHash -LiteralPath $PSCommandPath -Algorithm SHA256).Hash.ToLowerInvariant()+'.ps1')
Copy-Item -LiteralPath $PSCommandPath -Destination $cacheFile -Force
function Valid([string]$Path,[string]$Hash) {
  return ($Hash -cmatch '^[a-f0-9]{64}\z' -and (Test-Path -LiteralPath $Path -PathType Leaf) -and
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -eq $Hash)
}
$common = @('--agent','--setup-challenge',$Challenge,'--expires-at',$ExpiresAt,'--mode',$Mode)
$record = Join-Path $base 'installation.json'
if (Test-Path -LiteralPath $record -PathType Leaf) {
  try { $installed = Get-Content -LiteralPath $record -Raw -Encoding UTF8 | ConvertFrom-Json }
  catch { throw '无法读取本机安装记录，已保留原有数据。' }
  if ($installed.managed -eq $true -and $installed.release -is [string] -and $installed.node -is [string] -and $installed.release.StartsWith((Join-Path $base 'versions\')) -and $installed.node.StartsWith((Join-Path $base 'runtimes\'))) {
    $local = Join-Path $installed.release 'scripts\setup\first-install.mjs'
    if ((Valid $installed.node $installed.nodeSha256) -and (Valid $local $installed.setupSha256)) {
      & $installed.node $local @common --local
      if ($LASTEXITCODE -ne 42) { exit $LASTEXITCODE }
    }
  }
}
if ($Mode -eq 'authorize') { throw '本机连接器暂时不可用，请回到设计同桌重试。' }
$work = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ('vd-setup.'+[guid]::NewGuid().ToString('N')))
Push-Location -LiteralPath $work.FullName
try {
  $feed = '${stableFeed}?check=' + [DateTime]::UtcNow.Ticks
  $status = curl.exe -qfs --proto '=https' --connect-timeout 15 --max-time 30 --max-filesize 8192 -w '%{http_code}' -o stable.json $feed
  if ($LASTEXITCODE -or $status -ne '200') { throw '无法读取正式版本，请检查网络后重试。' }
  $stable = Get-Content -LiteralPath stable.json -Raw -Encoding UTF8 | ConvertFrom-Json
  $v = $stable.version
  $entry = $stable.platforms.'win32-x64'
  $pattern = '^(0|[1-9][0-9]{0,8})(\.(0|[1-9][0-9]{0,8})){2}\z'
  if ($stable.schema -ne 1 -or $v -cnotmatch $pattern -or $stable.minSupportedVersion -cnotmatch $pattern -or
      [version]$v -lt [version]$stable.minSupportedVersion -or $entry.version -cnotmatch $pattern -or
      $entry.sha256 -cnotmatch '^[a-f0-9]{64}\z') { throw '版本信息无效。' }
  function Download($Asset,[string]$Name,[string]$Destination,[int]$Limit) {
    if ($Asset.name -cne $Name -or ($Asset.size -isnot [int] -and $Asset.size -isnot [long]) -or
        $Asset.size -lt 1 -or $Asset.size -gt $Limit -or $Asset.sha256 -cnotmatch '^[a-f0-9]{64}\z') { throw '制品清单无效。' }
    curl.exe -qfsL --proto '=https' --proto-redir '=https' --max-redirs 4 --connect-timeout 15 --max-time 300 --max-filesize $Asset.size -o $Destination "${releasesPage}/download/v$v/$Name"
    if ($LASTEXITCODE) { throw '无法下载准备文件，请检查网络后重试。' }
    if ((Get-Item -LiteralPath $Destination).Length -ne $Asset.size -or !(Valid $Destination $Asset.sha256)) { throw '下载校验失败。' }
  }
  Download $stable.connector "vizzie-deskmate-doubao-$v.zip" connector.zip 33554432
  $node = Join-Path $base "runtimes\win32-x64-$($entry.sha256)\node.exe"
  if (!(Valid $node $entry.executableSha256)) {
    Download $entry "vizzie-node-$($entry.version)-win32-x64.zip" runtime.zip 67108864
    tar.exe -xf runtime.zip node.exe
    $node = Join-Path $work.FullName 'node.exe'
    if ($LASTEXITCODE -or !(Valid $node $entry.executableSha256)) { throw '运行环境校验失败。' }
    $common += @('--node-archive',(Join-Path $work.FullName 'runtime.zip'))
  }
  $null = New-Item -ItemType Directory -Path app
  tar.exe -xf connector.zip -C app
  if ($LASTEXITCODE) { throw '无法解压连接器。' }
  tar.exe -xf app/production.zip -C app ${setupDependency}
  if ($LASTEXITCODE) { throw '无法解压依赖。' }
  & $node .\app\scripts\setup\first-install.mjs @common --manifest (Join-Path $work.FullName 'stable.json') --archive (Join-Path $work.FullName 'connector.zip')
  exit $LASTEXITCODE
} finally {
  Pop-Location
  Remove-Item -LiteralPath $work.FullName -Recurse -Force -ErrorAction SilentlyContinue
}
`;

export const bootstrapFiles = { 'vizzie-setup.sh': mac, 'vizzie-setup.ps1': windows };
