#!/usr/bin/env bash
# ============================================================================
# Antigravity 家庭组额度监控 — Google Colab (Ubuntu 22.04/24.04 x86_64) 一键初始化脚本
#
# 支持双模式:
#   1. Drive 持久化模式（默认：检测到 /content/drive/MyDrive 已挂载）
#      - 将 ~/.gemini 软链接到 /content/drive/MyDrive/agy-colab/.gemini
#      - 在 Drive 缓存便携版 Node 22 LTS (linux-x64)，后续重启秒级恢复
#      - 自动开启 --copy-db（先复制到 /tmp 再只读打开，避免 Drive FUSE SQLite 锁报错）
#   2. Ephemeral 临时容器模式（传入 --ephemeral 或未挂载 Google Drive）
#      - 每次容器启动自动生成唯一 device_id (colab-YYYYMMDD-xxxxxx)，绝不覆盖旧容器历史
#
# 安全原则:
#   - 所有令牌与白名单均从 Colab Secrets 注入的 AGY_FAMILY_* 环境变量读取
#   - 绝不将 AGY_FAMILY_TOKEN 写入 Google Drive 或 Notebook 文件
#
# 用法示例:
#   bash scripts/colab-setup.sh --daemon
#   bash scripts/colab-setup.sh --ephemeral --daemon --interval 600
#   bash scripts/colab-setup.sh --once
#   bash scripts/colab-setup.sh --doctor
#   bash scripts/colab-setup.sh --stop
# ============================================================================

set -euo pipefail

NODE_VERSION="${AGY_NODE_VERSION:-v22.14.0}"
DRIVE_ROOT="/content/drive/MyDrive"
DRIVE_BASE="${AGY_COLAB_DRIVE_DIR:-${DRIVE_ROOT}/agy-colab}"
LOCAL_NODE_DIR="/opt/agy-node"
PID_FILE="/tmp/agy-family-collector.pid"
LOG_FILE="/tmp/agy-family-collector.log"

MODE="auto"       # auto | drive | ephemeral
ACTION="daemon"   # daemon | once | doctor | stop | setup-only
INTERVAL_SEC="${AGY_FAMILY_INTERVAL_SEC:-600}"
JITTER_SEC="${AGY_FAMILY_JITTER_SEC:-15}"
SOURCE_MODE="${AGY_FAMILY_SOURCE:-auto}"
BACKFILL_ARG=""
COLLECTOR_DIR_ARG=""

info() { printf '\033[36m[INFO]\033[0m %s\n' "$*"; }
ok()   { printf '\033[32m[ OK ]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[WARN]\033[0m %s\n' "$*"; }
err()  { printf '\033[31m[ERR ]\033[0m %s\n' "$*" >&2; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --drive)           MODE="drive"; shift ;;
    --ephemeral)       MODE="ephemeral"; shift ;;
    --daemon)          ACTION="daemon"; shift ;;
    --once)            ACTION="once"; shift ;;
    --doctor)          ACTION="doctor"; shift ;;
    --stop)            ACTION="stop"; shift ;;
    --setup-only)      ACTION="setup-only"; shift ;;
    --interval)        INTERVAL_SEC="$2"; shift 2 ;;
    --jitter)          JITTER_SEC="$2"; shift 2 ;;
    --source)          SOURCE_MODE="$2"; shift 2 ;;
    --backfill)        BACKFILL_ARG="$2"; shift 2 ;;
    --collector-dir)   COLLECTOR_DIR_ARG="$2"; shift 2 ;;
    --node-version)    NODE_VERSION="$2"; shift 2 ;;
    -h|--help)
      cat <<'EOF'
用法: bash scripts/colab-setup.sh [模式] [动作] [选项]

模式:
  --drive              强制使用 Google Drive 持久化模式（需先挂载 /content/drive/MyDrive）
  --ephemeral          使用临时容器模式（每容器唯一 device_id，不依赖 Drive）
                       默认 auto：若检测到 Google Drive 已挂载则启用 Drive 模式，否则自动降级为 ephemeral

动作:
  --daemon             后台 nohup 启动守护进程（默认，间隔 600s）
  --once               立即执行一次采集上报（适合会话结束前手动 flush）
  --doctor             运行环境自检 (agy-family-doctor.mjs)
  --stop               优雅停止后台采集进程（发送 SIGTERM 触发退出前最后一次上报）
  --setup-only         仅准备 Node 22 与 ~/.gemini 环境，不启动采集器

选项:
  --interval <sec>     守护模式上报间隔秒数（默认 600）
  --jitter <sec>       随机抖动秒数（默认 15）
  --source <mode>      数据源: auto | sqlite | cli-fallback（默认 auto）
  --backfill <days>    配合 --once 回填最近 N 天（或 all）
  --collector-dir <d>  手动指定 collector 目录
  --node-version <v>   便携版 Node 版本（默认 v22.14.0）

必需环境变量（推荐在 Colab Secrets 中配置，切勿写入硬盘/Notebook）:
  AGY_FAMILY_TOKEN      成员专属采集 Bearer Token
  AGY_FAMILY_ACCOUNTS   家庭组 Google 邮箱白名单（逗号分隔）
可选环境变量:
  AGY_FAMILY_ENDPOINT   默认 https://quota.example.com
  AGY_FAMILY_DEVICE_LABEL  设备展示名
EOF
      exit 0
      ;;
    *) err "未知参数: $1"; exit 1 ;;
  esac
done

# Handle --stop early
if [[ "${ACTION}" == "stop" ]]; then
  if [[ -f "${PID_FILE}" ]]; then
    OLD_PID="$(cat "${PID_FILE}" 2>/dev/null || true)"
    if [[ -n "${OLD_PID}" ]] && kill -0 "${OLD_PID}" 2>/dev/null; then
      info "正在向后台采集进程 (PID ${OLD_PID}) 发送 SIGTERM 以便完成退出前刷新…"
      kill -TERM "${OLD_PID}" 2>/dev/null || true
      for _ in 1 2 3 4 5; do
        kill -0 "${OLD_PID}" 2>/dev/null || break
        sleep 1
      done
      ok "后台采集进程已停止。"
    else
      info "PID 文件存在但进程未运行。"
    fi
    rm -f "${PID_FILE}"
  else
    info "未发现正在运行的后台采集进程 (${PID_FILE})。"
  fi
  exit 0
fi

# 1. Locate collector directory
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
COLLECTOR_DIR="${COLLECTOR_DIR_ARG:-${REPO_ROOT}/collector}"
COLLECT_SCRIPT="${COLLECTOR_DIR}/bin/agy-family-collect.mjs"
DOCTOR_SCRIPT="${COLLECTOR_DIR}/bin/agy-family-doctor.mjs"

if [[ ! -f "${COLLECT_SCRIPT}" ]]; then
  err "未找到采集器入口: ${COLLECT_SCRIPT}"
  err "请确认仓库已完整克隆，或通过 --collector-dir 指定 collector 目录。"
  exit 1
fi

# 2. Resolve Drive vs Ephemeral mode
DRIVE_MOUNTED=0
if [[ -d "${DRIVE_ROOT}" ]]; then
  DRIVE_MOUNTED=1
fi

if [[ "${MODE}" == "auto" ]]; then
  if [[ "${DRIVE_MOUNTED}" -eq 1 ]]; then
    MODE="drive"
    info "检测到 Google Drive 已挂载 (${DRIVE_ROOT})，启用 Drive 持久化模式。"
  else
    MODE="ephemeral"
    info "未检测到 Google Drive 挂载，自动启用 Ephemeral 临时容器模式。"
  fi
elif [[ "${MODE}" == "drive" && "${DRIVE_MOUNTED}" -eq 0 ]]; then
  err "已指定 --drive，但未检测到 ${DRIVE_ROOT}。请先在 Colab 中运行 drive.mount('/content/drive')，或改用 --ephemeral。"
  exit 1
fi

# 3. Setup ~/.gemini persistence (Drive mode only)
if [[ "${MODE}" == "drive" ]]; then
  DRIVE_GEMINI_DIR="${DRIVE_BASE}/.gemini"
  mkdir -p "${DRIVE_GEMINI_DIR}"

  if [[ -L "${HOME}/.gemini" ]]; then
    CUR_TARGET="$(readlink -f "${HOME}/.gemini" 2>/dev/null || true)"
    WANT_TARGET="$(readlink -f "${DRIVE_GEMINI_DIR}" 2>/dev/null || printf '%s' "${DRIVE_GEMINI_DIR}")"
    if [[ "${CUR_TARGET}" != "${WANT_TARGET}" ]]; then
      ln -sfn "${DRIVE_GEMINI_DIR}" "${HOME}/.gemini"
      ok "已更新软链接: ~/.gemini -> ${DRIVE_GEMINI_DIR}"
    else
      ok "~/.gemini 已指向 Drive 持久化目录: ${DRIVE_GEMINI_DIR}"
    fi
  elif [[ -d "${HOME}/.gemini" ]]; then
    info "发现已有本地 ~/.gemini 目录，正在无损合并至 ${DRIVE_GEMINI_DIR} 后建立软链接…"
    cp -an "${HOME}/.gemini/." "${DRIVE_GEMINI_DIR}/" 2>/dev/null || true
    mv "${HOME}/.gemini" "${HOME}/.gemini.bak.$(date +%s)"
    ln -s "${DRIVE_GEMINI_DIR}" "${HOME}/.gemini"
    ok "已完成 ~/.gemini -> ${DRIVE_GEMINI_DIR} 迁移与软链接。"
  else
    ln -s "${DRIVE_GEMINI_DIR}" "${HOME}/.gemini"
    ok "已创建软链接: ~/.gemini -> ${DRIVE_GEMINI_DIR}"
  fi

  export ANTIGRAVITY_GEMINI_DIR="${DRIVE_GEMINI_DIR}"
  export AGY_FAMILY_COPY_DB="1"
  export AGY_FAMILY_DEVICE_MODE="persistent"
  export AGY_FAMILY_DEVICE_ID="${AGY_FAMILY_DEVICE_ID:-colab-drive}"
  export AGY_FAMILY_DEVICE_LABEL="${AGY_FAMILY_DEVICE_LABEL:-Colab (Drive)}"
else
  export AGY_FAMILY_DEVICE_MODE="ephemeral"
  export AGY_FAMILY_DEVICE_LABEL="${AGY_FAMILY_DEVICE_LABEL:-Colab (Ubuntu)}"
  ok "Ephemeral 模式已就绪（将在 /tmp/agy-family-device-id 生成本次容器唯一 device_id）。"
fi

# 4. Ensure Node.js >= 22.5 (with Drive tarball cache for instant subsequent startups)
node_meets_min() {
  local bin="$1"
  [[ -x "${bin}" ]] || return 1
  "${bin}" -e 'const [maj, min] = process.versions.node.split(".").map(Number); process.exit(maj > 22 || (maj === 22 && min >= 5) ? 0 : 1);' >/dev/null 2>&1
}

ensure_node() {
  if command -v node >/dev/null 2>&1 && node_meets_min "$(command -v node)"; then
    NODE_BIN="$(command -v node)"
    ok "系统已有符合要求的 Node.js $("${NODE_BIN}" -v) (${NODE_BIN})"
    return 0
  fi

  if node_meets_min "${LOCAL_NODE_DIR}/bin/node"; then
    export PATH="${LOCAL_NODE_DIR}/bin:${PATH}"
    NODE_BIN="${LOCAL_NODE_DIR}/bin/node"
    ok "已复用本地便携版 Node.js $("${NODE_BIN}" -v) (${NODE_BIN})"
    return 0
  fi

  local arch
  arch="$(uname -m)"
  if [[ "${arch}" != "x86_64" && "${arch}" != "amd64" ]]; then
    err "当前架构 ${arch} 暂不支持自动下载 linux-x64 便携包，请手动安装 Node.js >= 22.5。"
    exit 1
  fi

  local tarball_name="node-${NODE_VERSION}-linux-x64.tar.xz"
  local download_url="https://nodejs.org/dist/${NODE_VERSION}/${tarball_name}"
  local tarball_path="/tmp/${tarball_name}"

  if [[ "${DRIVE_MOUNTED}" -eq 1 ]]; then
    local cache_dir="${DRIVE_BASE}/cache"
    mkdir -p "${cache_dir}"
    tarball_path="${cache_dir}/${tarball_name}"
    if [[ -f "${tarball_path}" && -s "${tarball_path}" ]]; then
      info "命中 Google Drive 便携版 Node 缓存: ${tarball_path}"
    else
      info "正在下载 Node ${NODE_VERSION} linux-x64 并缓存至 Google Drive…"
      curl -fsSL "${download_url}" -o "${tarball_path}.part"
      mv "${tarball_path}.part" "${tarball_path}"
      ok "已缓存至 ${tarball_path}（下次重启 Colab 可秒级恢复）"
    fi
  else
    info "正在下载便携版 Node ${NODE_VERSION} linux-x64…"
    curl -fsSL "${download_url}" -o "${tarball_path}"
  fi

  rm -rf "${LOCAL_NODE_DIR}"
  mkdir -p "${LOCAL_NODE_DIR}"
  tar -xJf "${tarball_path}" -C "${LOCAL_NODE_DIR}" --strip-components=1

  if [[ "${DRIVE_MOUNTED}" -eq 0 ]]; then
    rm -f "${tarball_path}"
  fi

  export PATH="${LOCAL_NODE_DIR}/bin:${PATH}"
  # Symlink into /usr/local/bin if writable so subsequent notebook cells also find node 22
  if [[ -w /usr/local/bin ]]; then
    ln -sf "${LOCAL_NODE_DIR}/bin/node" /usr/local/bin/node
    ln -sf "${LOCAL_NODE_DIR}/bin/npm" /usr/local/bin/npm
    ln -sf "${LOCAL_NODE_DIR}/bin/npx" /usr/local/bin/npx
  fi

  NODE_BIN="${LOCAL_NODE_DIR}/bin/node"
  if ! node_meets_min "${NODE_BIN}"; then
    err "便携版 Node 校验失败: ${NODE_BIN}"
    exit 1
  fi
  ok "便携版 Node.js $("${NODE_BIN}" -v) 已就绪 (${NODE_BIN})"
}

ensure_node

if [[ "${ACTION}" == "setup-only" ]]; then
  ok "环境初始化完成（--setup-only）。"
  exit 0
fi

# 5. Validate environment secrets (read strictly from env, never written to disk)
export AGY_FAMILY_ENDPOINT="${AGY_FAMILY_ENDPOINT:-https://quota.example.com}"
export AGY_FAMILY_SOURCE="${SOURCE_MODE}"

if [[ "${ACTION}" != "doctor" ]]; then
  if [[ -z "${AGY_FAMILY_TOKEN:-}" ]]; then
    err "缺少环境变量 AGY_FAMILY_TOKEN！请从 Colab Secrets 读取后 export，切勿硬编码到 Notebook 或 Drive。"
    exit 1
  fi
  if [[ -z "${AGY_FAMILY_ACCOUNTS:-}" ]]; then
    warn "未设置 AGY_FAMILY_ACCOUNTS。若本地存在 SQLite 账本，未配置白名单将跳过所有账号步骤；请在 Colab Secrets 中设置您的家庭 Gmail。"
  fi
fi

# 6. Build common collector CLI args
COLLECT_ARGS=(
  "${COLLECT_SCRIPT}"
  "--source" "${SOURCE_MODE}"
)
if [[ "${MODE}" == "ephemeral" ]]; then
  COLLECT_ARGS+=("--ephemeral")
else
  COLLECT_ARGS+=("--copy-db")
fi

case "${ACTION}" in
  doctor)
    info "运行 Colab 环境自检…"
    "${NODE_BIN}" "${DOCTOR_SCRIPT}"
    ;;

  once)
    COLLECT_ARGS+=("--once" "--jitter" "0")
    if [[ -n "${BACKFILL_ARG}" ]]; then
      COLLECT_ARGS+=("--backfill" "${BACKFILL_ARG}")
    fi
    info "执行单次采集上报 (mode=${MODE}, source=${SOURCE_MODE})…"
    "${NODE_BIN}" "${COLLECT_ARGS[@]}"
    ok "单次上报完成！"
    ;;

  daemon)
    # Stop existing daemon cleanly if already running
    if [[ -f "${PID_FILE}" ]]; then
      OLD_PID="$(cat "${PID_FILE}" 2>/dev/null || true)"
      if [[ -n "${OLD_PID}" ]] && kill -0 "${OLD_PID}" 2>/dev/null; then
        info "停止旧后台进程 (PID ${OLD_PID})…"
        kill -TERM "${OLD_PID}" 2>/dev/null || true
        sleep 1
      fi
      rm -f "${PID_FILE}"
    fi

    COLLECT_ARGS+=("--daemon" "--interval" "${INTERVAL_SEC}" "--jitter" "${JITTER_SEC}")
    info "以 nohup 后台守护模式启动采集器（每 ${INTERVAL_SEC}s，日志 ${LOG_FILE}）…"
    nohup "${NODE_BIN}" "${COLLECT_ARGS[@]}" >> "${LOG_FILE}" 2>&1 < /dev/null &
    NEW_PID=$!
    echo "${NEW_PID}" > "${PID_FILE}"
    sleep 1
    if kill -0 "${NEW_PID}" 2>/dev/null; then
      ok "后台采集守护已启动 (PID ${NEW_PID}, mode=${MODE}, source=${SOURCE_MODE})"
      info "查看实时日志: tail -n 30 ${LOG_FILE}"
      info "关闭 Colab 前手动刷新: bash scripts/colab-setup.sh --once"
    else
      err "守护进程启动后立即退出，请检查日志: ${LOG_FILE}"
      tail -n 30 "${LOG_FILE}" >&2 || true
      exit 1
    fi
    ;;
esac
