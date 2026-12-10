#!/bin/bash
cd "$(dirname "$0")" || exit 1
VD_PLIST="$HOME/Library/LaunchAgents/com.vizzie.deskmate.doubao.plist"
VD_ENTRY=$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:1' "$VD_PLIST" 2>/dev/null)
if [[ -n "$VD_ENTRY" && "$VD_ENTRY" == */versions/*/bridge/doubao-server.js && -z "${VIZZIE_INSTALL_ROOT:-}" ]]; then
  export VIZZIE_INSTALL_ROOT="${VD_ENTRY%/versions/*}"
fi
VD_NODE=$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:0' "$VD_PLIST" 2>/dev/null)
if [[ ! -x "$VD_NODE" ]]; then VD_NODE=$(command -v node); fi
if [[ ! -x "$VD_NODE" ]]; then
  echo '未找到现有连接器的运行环境，请回到插件的连接设置，点「助手未能完成？」并复制修复指令，发给豆包工作 Agent。'
  exit 1
fi
exec "$VD_NODE" scripts/migration/migrate.mjs
