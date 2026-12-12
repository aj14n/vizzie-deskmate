#!/bin/bash
cd "$(dirname "$0")" || exit 1
set -o pipefail
export PATH="$PATH:/usr/local/bin:/opt/homebrew/bin"
if [[ -f prepared/runtime.json ]]; then
  node_bin=prepared/node/bin/node
  read -r vd_expected < prepared/node.sha256
  vd_actual=$(/usr/bin/shasum -a 256 "$node_bin" | /usr/bin/cut -d ' ' -f 1)
  if [[ ! "$vd_expected" =~ ^[a-f0-9]{64}$ || "$vd_actual" != "$vd_expected" ]]; then
    echo '首次安装准备包的 Node.js 校验失败，请重新获取 Apple 芯片安装包。' >&2
    exit 1
  fi
  /bin/chmod u+x "$node_bin" || exit 1
  exec "$node_bin" scripts/setup/prepared-runtime.mjs "$@"
fi
for node_bin in "$(command -v node)" /usr/local/bin/node /opt/homebrew/bin/node; do
  if [[ -x "$node_bin" ]] && "$node_bin" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 && process.arch === "arm64" ? 0 : 1)'; then
    exec "$node_bin" scripts/setup/first-install.mjs "$@"
  fi
done
if [[ "$1" == --agent ]]; then
  echo '请先准备 Apple 芯片版 Node.js 20 或更新版本，或使用含运行环境的准备包。' >&2
  exit 1
fi
if /usr/bin/osascript -e 'display dialog "安装连接器需要适用于 Apple 芯片的 Node.js 20 或更新版本。安装官网的 LTS 版本后，再次打开 Install.command。" with title "设计同桌连接器" buttons {"取消", "打开 Node.js 官网"} default button 2 cancel button 1'; then
  /usr/bin/open 'https://nodejs.org/en/download'
fi
exit 1
