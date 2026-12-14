// Published verbatim with the connector. The panel hashes these same bytes,
// so even an older panel can safely use its own launcher with the latest ZIP.
import { VERSION } from '../bridge/doubao-version.js';
import { releasesPage, setupFeed } from './doubao-updates.js';

const mac = String.raw`#!/bin/bash
set -euo pipefail
fail() { echo "$1" >&2; exit 1; }
[[ $(uname -s) == Darwin && $(sysctl -n hw.optional.arm64) == 1 ]] || fail '需要 Apple 芯片 Mac。'
[[ $1 =~ ^[a-f0-9]{64}$ ]] || fail '请重新复制完整安装指令。'
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
download() { curl -qfsSL --proto '=https' --proto-redir '=https' --connect-timeout 15 "$@"; }
echo '正在下载设计同桌安装包…' >&2
download -D headers -o manifest.json --max-filesize 8192 '${setupFeed}'
field() { /usr/bin/plutil -extract "$1" raw -expect "$2" -o - manifest.json; }
v=$(field version string)
part='(0|[1-9][0-9]{0,8})'
[[ $v =~ ^$part[.]$part[.]$part$ ]] || fail '版本信息无效。'
awk -v v="$v" -v min='${VERSION}' 'BEGIN {
  split(v,a,"[.]"); split(min,b,"[.]")
  for(i=1;i<=3;i++) if(a[i]+0 != b[i]+0) exit (a[i]+0 < b[i]+0)
}' || fail '安装包版本过低。'
redirect=$(awk 'tolower($1)=="location:" {sub(/\r$/,"",$2);print $2;exit}' headers)
url='${releasesPage}/download/v'"$v"
[[ $redirect == "$url/vizzie-setup.json" ]] || fail '发布标签校验失败。'
entry=platforms.darwin-arm64
name=vizzie-deskmate-first-use-$v-darwin-arm64.zip
size=$(field "$entry.size" integer)
hash=$(field "$entry.sha256" string)
[[ $(field "$entry.name" string) == "$name" && $size =~ ^[1-9][0-9]{0,8}$ && $hash =~ ^[a-f0-9]{64}$ ]] || fail '安装清单无效。'
download --max-filesize "$size" -o package.zip "$url/$name"
echo '正在校验并安装设计同桌…' >&2
[[ $(stat -f %z package.zip) == "$size" ]] || fail '安装包大小不符。'
echo "$hash  package.zip" | /usr/bin/shasum -a 256 -c --status || fail '安装包校验失败。'
mkdir app
/usr/bin/tar -xf package.zip -C app
cd app
/bin/bash ./Install.command --agent --setup-challenge "$1" --panel-config
`;

// UTF-8 BOM for Windows PowerShell 5.1.
const windows = '\uFEFF' + String.raw`param([string]$Challenge)
$ErrorActionPreference = 'Stop'
if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64' -or $env:PROCESSOR_ARCHITEW6432) { throw '需要 Windows x64。' }
if ($Challenge -cnotmatch '^[a-f0-9]{64}$') { throw '请重新复制完整安装指令。' }
$work = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid()))
Push-Location -LiteralPath $work.FullName
try {
  Write-Host '正在下载设计同桌安装包…'
  curl.exe -qfsSL --proto '=https' --proto-redir '=https' --connect-timeout 15 -D headers -o manifest.json --max-filesize 8192 '${setupFeed}'
  if ($LASTEXITCODE) { throw '无法下载清单。' }
  $manifest = Get-Content manifest.json -Raw | ConvertFrom-Json
  $v = $manifest.version
  if ($v -isnot [string] -or $v -cnotmatch '^(0|[1-9][0-9]{0,8})(\.(0|[1-9][0-9]{0,8})){2}\z' -or [version]$v -lt [version]'${VERSION}') { throw '版本信息无效。' }
  $url = "${releasesPage}/download/v$v"
  $redirect = Get-Content headers | Where-Object { $_ -match '^location:' } | Select-Object -First 1
  if (!$redirect -or ($redirect -replace '^location:\s*','') -cne "$url/vizzie-setup.json") { throw '发布标签校验失败。' }
  $entry = $manifest.platforms.'win32-x64'
  $name = "vizzie-deskmate-first-use-$v-win32-x64.zip"
  if ($entry.name -isnot [string] -or $entry.name -cne $name -or
      ($entry.size -isnot [int] -and $entry.size -isnot [long]) -or $entry.size -lt 1 -or $entry.size -gt 999999999 -or
      $entry.sha256 -isnot [string] -or $entry.sha256 -cnotmatch '^[a-f0-9]{64}\z') { throw '安装清单无效。' }
  curl.exe -qfsSL --proto '=https' --proto-redir '=https' --connect-timeout 15 --max-filesize $entry.size -o package.zip "$url/$name"
  if ($LASTEXITCODE) { throw '无法下载安装包。' }
  Write-Host '正在校验并安装设计同桌…'
  if ((Get-Item package.zip).Length -ne $entry.size -or (Get-FileHash package.zip -Algorithm SHA256).Hash -ne $entry.sha256) { throw '安装包校验失败。' }
  $null = New-Item -ItemType Directory -Path app
  tar.exe -xf package.zip -C app
  if ($LASTEXITCODE) { throw '无法解压安装包。' }
  & .\app\Install.cmd --agent --setup-challenge $Challenge --panel-config
  exit $LASTEXITCODE
} finally {
  Pop-Location
  Remove-Item -LiteralPath $work.FullName -Recurse -Force -ErrorAction SilentlyContinue
}
`;

export const bootstrapFiles = { 'vizzie-setup.sh': mac, 'vizzie-setup.ps1': windows };
