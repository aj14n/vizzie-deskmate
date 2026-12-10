@echo off
chcp 65001 >nul
pushd "%~dp0" || exit /b 1
set "VD_NODE=node.exe"
set "VD_NODE_CHECK=process.exit(Number(process.versions.node.split('.')[0]) >= 20 && process.arch === 'x64' ? 0 : 1)"
node.exe -e "%VD_NODE_CHECK%" >nul 2>nul && goto setup
for %%N in ("%ProgramFiles%\nodejs\node.exe" "%LOCALAPPDATA%\Programs\nodejs\node.exe") do (
  if exist "%%~N" (
    "%%~N" -e "%VD_NODE_CHECK%" >nul 2>nul && (
      set "VD_NODE=%%~N"
      goto setup
    )
  )
)
goto needsnode

:setup
"%VD_NODE%" scripts/setup/first-install.mjs
set "VD_SETUP_RESULT=%ERRORLEVEL%"
if not "%VD_SETUP_RESULT%"=="0" pause
popd
exit /b %VD_SETUP_RESULT%

:needsnode
echo 安装连接器需要 Windows x64 的 Node.js 20 或更新版本。安装官网的 LTS 版本后，再次打开 Install.cmd。
powershell.exe -NoProfile -STA -Command "Add-Type -AssemblyName System.Windows.Forms; if ([Windows.Forms.MessageBox]::Show('安装官网的 Windows x64 Node.js LTS 版本后，再次打开 Install.cmd。现在打开 Node.js 官网吗？', '设计同桌连接器', 'YesNo') -eq 'Yes') { Start-Process 'https://nodejs.org/en/download' }"
popd
exit /b 1
