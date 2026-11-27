#!/usr/bin/env bash
#
# 开发辅助：从项目根目录启动 Codex CLI，并跳过审批与沙箱。
# 会授予代理完整的本机文件/命令访问权限，只能在受信任环境中使用；
# 参数原样透传，便于附加模型或会话选项。
set -euo pipefail

# 固定工作目录，避免项目配置和相对路径随调用位置变化。
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

cd "$script_dir"
exec codex --dangerously-bypass-approvals-and-sandbox "$@"
