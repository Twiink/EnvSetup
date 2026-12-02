#!/usr/bin/env bash
# 仅在 GitHub 的一次性 Ubuntu runner 上创建可重复的包安装基线。
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_OS:-}" == Linux ]]
case "${ENVSETUP_CI_TOOL:-all}" in
  # Ubuntu can retain a newer git-man from the runner image after removing git.
  git) packages=(git git-man) ;;
  mysql) packages=(mysql-server mysql-server-8.0 mysql-client mysql-client-8.0 mysql-server-core-8.0 mysql-client-core-8.0) ;;
  redis) packages=(redis-server redis-tools) ;;
  maven) packages=(maven) ;;
  all) packages=(git git-man mysql-server mysql-server-8.0 mysql-client mysql-client-8.0 mysql-server-core-8.0 mysql-client-core-8.0 redis-server redis-tools maven) ;;
  *) exit 0 ;;
esac
sudo systemctl stop mysql redis-server 2>/dev/null || true
sudo apt-get remove --yes "${packages[@]}"
