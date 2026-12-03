#!/bin/bash
# 把 wechat-digest 部署到固定目录并注册 21:00 的 launchd 任务。
# 用法： ./install.sh            （从本目录执行）
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
TARGET="${WX_DIGEST_INSTALL_DIR:-$HOME/.dsh/state/wechat-digest/app}"
LOG_DIR="$HOME/.dsh/state/wechat-digest/logs"
PLIST_SRC="$HERE/launchd/com.dsh.wechat-digest.plist"
PLIST_DST="$HOME/Library/LaunchAgents/com.dsh.wechat-digest.plist"
LABEL="com.dsh.wechat-digest"

mkdir -p "$TARGET" "$LOG_DIR" "$HOME/Library/LaunchAgents"
rsync -a --delete --exclude 'node_modules' --exclude '.git' "$HERE/" "$TARGET/"
chmod +x "$TARGET/run.sh"

sed -e "s#__INSTALL_DIR__#$TARGET#g" -e "s#__LOG_DIR__#$LOG_DIR#g" "$PLIST_SRC" > "$PLIST_DST"
plutil -lint "$PLIST_DST" >/dev/null

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST_DST"
launchctl enable "gui/$(id -u)/$LABEL" 2>/dev/null || true

echo "已部署到：$TARGET"
echo "定时任务：${LABEL}（每天 21:00，${PLIST_DST}）"
launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null | sed -n '1,12p' || true
