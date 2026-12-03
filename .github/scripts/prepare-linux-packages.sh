#!/usr/bin/env bash
# 仅在 GitHub 的一次性 Ubuntu runner 上创建可重复的包安装基线。
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_OS:-}" == Linux && "${RUNNER_ENVIRONMENT:-}" == github-hosted ]]
tool=${ENVSETUP_CI_TOOL:-all}
case "$tool" in
  # Ubuntu can retain a newer git-man from the runner image after removing git.
  git) packages=(git git-man) ;;
  mysql) packages=(mysql-server mysql-server-8.0 mysql-client mysql-client-8.0 mysql-server-core-8.0 mysql-client-core-8.0) ;;
  redis) packages=(redis-server redis-tools) ;;
  maven) packages=(maven) ;;
  all) packages=(git git-man mysql-server mysql-server-8.0 mysql-client mysql-client-8.0 mysql-server-core-8.0 mysql-client-core-8.0 redis-server redis-tools maven) ;;
  *) exit 0 ;;
esac
sudo systemctl stop mysql redis-server 2>/dev/null || true
if [[ "$tool" == mysql || "$tool" == all ]]; then
  # The runner's full MySQL server leaves a profile that confines the core binary
  # to system directories. Remove that package and its loaded profile before testing core alone.
  mysql_profile=/etc/apparmor.d/usr.sbin.mysqld
  if [[ -f "$mysql_profile" ]] && sudo grep -q '^/usr/sbin/mysqld ' /sys/kernel/security/apparmor/profiles 2>/dev/null; then
    sudo apparmor_parser --remove "$mysql_profile"
  fi
  sudo env DEBIAN_FRONTEND=noninteractive apt-get purge --yes mysql-server-8.0
fi
sudo apt-get remove --yes "${packages[@]}"
