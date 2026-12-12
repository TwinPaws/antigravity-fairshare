#!/usr/bin/env bash
# Antigravity 家庭组额度监控 — macOS LaunchAgent 卸载脚本

set -euo pipefail

LABEL="io.agy-family.quota-monitor"
PLIST_PATH="${HOME}/Library/LaunchAgents/${LABEL}.plist"
LOG_DIR="${HOME}/Library/Logs/agy-family-quota"
REMOVE_CONFIG=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --remove-config) REMOVE_CONFIG=1; shift ;;
    *) shift ;;
  esac
done

UID_NUM="$(id -u)"
if [[ -f "${PLIST_PATH}" ]]; then
  launchctl bootout "gui/${UID_NUM}" "${PLIST_PATH}" >/dev/null 2>&1 || launchctl unload "${PLIST_PATH}" >/dev/null 2>&1 || true
  rm -f "${PLIST_PATH}"
  echo "[ OK ] 已停止并移除 LaunchAgent: ${PLIST_PATH}"
else
  echo "[INFO] 未找到 LaunchAgent: ${PLIST_PATH}"
fi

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

echo "[ OK ] macOS 卸载完成。"
