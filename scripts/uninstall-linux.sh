#!/usr/bin/env bash
# Antigravity 家庭组额度监控 — Linux (systemd --user + crontab) 卸载脚本

set -euo pipefail

UNIT_NAME="agy-family-quota"
CRON_MARKER="# agy-family-quota-monitor"
SYSTEMD_DIR="${HOME}/.config/systemd/user"
LOG_DIR="${HOME}/.local/state/agy-family-quota"
REMOVE_CONFIG=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --remove-config) REMOVE_CONFIG=1; shift ;;
    *) shift ;;
  esac
done

# 1. Remove systemd --user timer & service if present
if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  systemctl --user disable --now "${UNIT_NAME}.timer" >/dev/null 2>&1 || true
  systemctl --user stop "${UNIT_NAME}.service" >/dev/null 2>&1 || true
fi

if [[ -f "${SYSTEMD_DIR}/${UNIT_NAME}.timer" || -f "${SYSTEMD_DIR}/${UNIT_NAME}.service" ]]; then
  rm -f "${SYSTEMD_DIR}/${UNIT_NAME}.timer" "${SYSTEMD_DIR}/${UNIT_NAME}.service"
  if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    systemctl --user daemon-reload >/dev/null 2>&1 || true
  fi
  echo "[ OK ] 已移除 systemd --user 单元: ${UNIT_NAME}.{service,timer}"
fi

# 2. Remove crontab entry if present
if command -v crontab >/dev/null 2>&1; then
  EXISTING_CRON="$(crontab -l 2>/dev/null || true)"
  if printf '%s\n' "${EXISTING_CRON}" | grep -qF "${CRON_MARKER}"; then
    FILTERED_CRON="$(printf '%s\n' "${EXISTING_CRON}" | grep -vF "${CRON_MARKER}" || true)"
    if [[ -n "${FILTERED_CRON}" ]]; then
      printf '%s\n' "${FILTERED_CRON}" | crontab -
    else
      crontab -r >/dev/null 2>&1 || true
    fi
    echo "[ OK ] 已移除 crontab 定时任务"
  fi
fi

# 3. Clean state/logs
if [[ -d "${LOG_DIR}" ]]; then
  rm -rf "${LOG_DIR}"
  echo "[ OK ] 已清理日志目录: ${LOG_DIR}"
fi

if [[ "${REMOVE_CONFIG}" -eq 1 ]]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  CFG_PATH="$(cd "${SCRIPT_DIR}/.." && pwd)/collector/config.json"
  if [[ -f "${CFG_PATH}" ]]; then
    rm -f "${CFG_PATH}"
    echo "[ OK ] 已删除配置文件: ${CFG_PATH}"
  fi
else
  echo "[INFO] 已保留 collector/config.json（如需一并删除，请加参数 --remove-config）。"
fi

echo "[ OK ] Linux 卸载完成。"
