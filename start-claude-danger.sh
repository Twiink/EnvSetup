#!/usr/bin/env bash
#
# 开发辅助：从项目根目录启动 Claude Code，并跳过权限确认。
# 仅在隔离的开发容器/受信任仓库中使用；该参数允许代理直接执行命令，
# 不适合作为日常打开不可信项目的默认入口。
set -euo pipefail

# 无论从哪个目录调用，都把工作目录固定在项目根；参数原样透传给 Claude。
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

cd "$script_dir"
exec claude --dangerously-skip-permissions "$@"
