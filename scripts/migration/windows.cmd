@echo off
chcp 65001 >nul
pushd "%~dp0" || exit /b 1
powershell.exe -NoProfile -STA -Command ^
  "$ErrorActionPreference='Stop'; try {" ^
  "$base=$env:VIZZIE_INSTALL_ROOT; if(!$base){$base=Join-Path $env:LOCALAPPDATA 'Vizzie Deskmate'};" ^
  "if(!(Test-Path -LiteralPath (Join-Path $base 'installation.json'))){" ^
  "$task=Get-ScheduledTask -TaskName 'VizzieDeskmateDoubao' -ErrorAction SilentlyContinue;" ^
  "$dataDir=[string]$task.Actions.WorkingDirectory; if(!$dataDir){$file=[regex]::Match([string]$task.Actions.Arguments,'(?i)-File\s+(.+)$').Groups[1].Value.Trim([char]34); if($file -and [IO.Path]::IsPathRooted($file)){$dataDir=Split-Path -Parent $file}};" ^
  "if($dataDir -and [IO.Path]::IsPathRooted($dataDir)){$registration=Join-Path $dataDir 'service-installation.json';" ^
  "if(Test-Path -LiteralPath $registration){$entry=(Get-Content -Encoding UTF8 -Raw -LiteralPath $registration | ConvertFrom-Json).entry;" ^
  "if($entry -match '(?i)^(.+)\\versions\\[^\\]+\\bridge\\doubao-server\.js$'){$base=$Matches[1]}}}};" ^
  "if(!(Test-Path -LiteralPath (Join-Path $base 'installation.json'))){Add-Type -AssemblyName System.Windows.Forms;" ^
  "$picker=New-Object System.Windows.Forms.FolderBrowserDialog; $picker.Description='如果知道连接器安装在哪个文件夹，可以在这里选择。不确定请取消，回插件复制修复指令。'; $picker.ShowNewFolderButton=$false;" ^
  "if($picker.ShowDialog() -ne 'OK'){exit 1}; $base=$picker.SelectedPath};" ^
  "$env:VIZZIE_INSTALL_ROOT=$base; $installed=Get-Content -LiteralPath (Join-Path $base 'installation.json') -Encoding UTF8 -Raw | ConvertFrom-Json;" ^
  "$node='node.exe'; $cfg=Join-Path $installed.data 'service-installation.json'; if(Test-Path -LiteralPath $cfg){$saved=(Get-Content -LiteralPath $cfg -Encoding UTF8 -Raw | ConvertFrom-Json).node; if($saved -and (Test-Path -LiteralPath $saved)){$node=$saved}};" ^
  "& $node 'scripts/migration/migrate.mjs'; exit $LASTEXITCODE } catch { exit 1 }"
set "VD_MIGRATION_RESULT=%ERRORLEVEL%"
if not "%VD_MIGRATION_RESULT%"=="0" (
  echo 请回到设计同桌插件的连接设置，点「助手未能完成？」。可复制修复指令发给豆包工作 Agent。
  pause
)
popd
exit /b %VD_MIGRATION_RESULT%
