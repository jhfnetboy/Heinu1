#!/bin/bash
# Wrapper script for launchd — ensures proper PATH and Node.js environment

# Homebrew (Apple Silicon / Intel)
export PATH="/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

# Coding CLIs (~/.local/bin/codex and optional claude)
export PATH="$HOME/.local/bin:$PATH"

# nvm (if installed)
export NVM_DIR="$HOME/.nvm"
# shellcheck disable=SC1091
[ -s "$NVM_DIR/nvm.sh" ] && source "$NVM_DIR/nvm.sh"

# Volta (if installed)
export VOLTA_HOME="$HOME/.volta"
[ -d "$VOLTA_HOME/bin" ] && export PATH="$VOLTA_HOME/bin:$PATH"

# 机器本地覆盖（不进仓库）：系统服务的 plist 在 /Library/LaunchDaemons，改它要 sudo；
# 后端/模型等要切换时写进 ~/.heinu1-bot/agent.env（KEY=VALUE），重启机器人即生效。
if [ -f "$HOME/.heinu1-bot/agent.env" ]; then set -a; . "$HOME/.heinu1-bot/agent.env"; set +a; fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# Proxy for external API access — uncomment if behind a firewall/VPN
# export HTTP_PROXY="http://127.0.0.1:7890"
# export HTTPS_PROXY="http://127.0.0.1:7890"
# export ALL_PROXY="socks5://127.0.0.1:7890"

exec node "$SCRIPT_DIR/node_modules/.bin/tsx" "$SCRIPT_DIR/src/main.ts" "$@"
