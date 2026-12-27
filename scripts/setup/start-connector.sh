#!/bin/bash
# The installer can offer one live trial. A stale file alone is never executable.
set -eu
cd "$(dirname "$0")"
unset VIZZIE_TRIAL
record=installation.json
field() { /usr/bin/plutil -extract "$1" raw -expect "$2" -o - "$record"; }
if [[ -f trial.json ]]; then
  record=trial.json
  key=$(field key string 2>/dev/null || true)
  proof=$(field proof string 2>/dev/null || true)
  port=$(field lockPort integer 2>/dev/null || true)
  if [[ $key =~ ^[a-f0-9-]{36}$ && $proof =~ ^[a-f0-9-]{36}$ && $port =~ ^[0-9]{4,5}$ ]] &&
     [[ $(/usr/bin/curl -qfs --noproxy '*' --max-time 2 "http://127.0.0.1:$port/trial/$key" || true) == "$proof" ]]; then
    export VIZZIE_TRIAL="$key"
  else
    record=installation.json
  fi
fi
node=$(field node string)
release=$(field release string)
export VIZZIE_DOUBAO_DATA="$(field data string)"
export VIZZIE_DOUBAO_PORT="$(field port integer)"
export VIZZIE_DOUBAO_BIN="$(field binary string)"
export PATH="$(dirname "$node"):$(dirname "$VIZZIE_DOUBAO_BIN"):$PATH"
unset NODE_OPTIONS NODE_PATH VIZZIE_SKILL_PACKAGE
cd "$VIZZIE_DOUBAO_DATA"
exec "$node" "$release/bridge/doubao-server.js"
