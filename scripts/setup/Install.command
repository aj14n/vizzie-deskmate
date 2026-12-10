#!/bin/bash
cd "$(dirname "$0")" || exit 1
export PATH="$PATH:/usr/local/bin:/opt/homebrew/bin"
for node_bin in "$(command -v node)" /usr/local/bin/node /opt/homebrew/bin/node; do
  if [[ -x "$node_bin" ]] && "$node_bin" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 && process.arch === "arm64" ? 0 : 1)'; then
    exec "$node_bin" scripts/setup/first-install.mjs
  fi
done
if /usr/bin/osascript -e 'display dialog "安装连接器需要适用于 Apple 芯片的 Node.js 20 或更新版本。安装官网的 LTS 版本后，再次打开 Install.command。" with title "设计同桌连接器" buttons {"取消", "打开 Node.js 官网"} default button 2 cancel button 1'; then
  /usr/bin/open 'https://nodejs.org/en/download'
fi
exit 1
