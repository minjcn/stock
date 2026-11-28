#!/bin/bash
# launchd 入口：固定 PATH，跑一次抓取+总结+发送。
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
NODE_BIN="${WX_DIGEST_NODE:-$HOME/.dsh/services/superagent/node-v24.15.0-darwin-arm64/bin/node}"
if [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node || true)"
fi
if [ -z "$NODE_BIN" ]; then
  echo "$(date -u +%FT%TZ) node not found" >&2
  exit 127
fi

export PATH="$(dirname "$NODE_BIN"):/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
export HOME="${HOME:-/Users/$(id -un)}"
LOG_DIR="$HOME/.dsh/state/wechat-digest/logs"
mkdir -p "$LOG_DIR"

"$NODE_BIN" "$HERE/digest.mjs" "$@" >>"$LOG_DIR/launchd.out.log" 2>&1
exit $?
