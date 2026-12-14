#!/usr/bin/env bash
# Antigravity 家庭组额度监控 — Linux (systemd --user + crontab 自动回退) 一键安装脚本
# 用法:
#   ./scripts/install-linux.sh                      # 自动检测 config.json，不存在则启动交互式向导
#   ./scripts/install-linux.sh --endpoint "https://quota.your-domain.com" --token "YOUR_TOKEN" --accounts "you@gmail.com" --device-label "Ubuntu-Workstation"

set -euo pipefail

UNIT_NAME="agy-family-quota"
CRON_MARKER="# agy-family-quota-monitor"
INTERVAL_MIN=10
JITTER_SEC=30
BACKFILL_DAYS=30
SKIP_BACKFILL=0
SKIP_DOCTOR=0
FORCE_CRON=0
ENDPOINT=""
TOKEN=""
ACCOUNTS=""
DEVICE_LABEL=""
TRACKING_START_AT="2026-12-10T00:00:00+08:00"
CONFIG_PATH=""
AUTO_UPDATE=0
AUTO_UPDATE_REPO=""

info() { printf '\033[36m[INFO]\033[0m %s\n' "$*"; }
ok()   { printf '\033[32m[ OK ]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[WARN]\033[0m %s\n' "$*"; }
err()  { printf '\033[31m[ERR ]\033[0m %s\n' "$*" >&2; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --config)            CONFIG_PATH="$2"; shift 2 ;;
    --endpoint)          ENDPOINT="$2"; shift 2 ;;
    --token)             TOKEN="$2"; shift 2 ;;
    --accounts)          ACCOUNTS="$2"; shift 2 ;;
    --device-label)      DEVICE_LABEL="$2"; shift 2 ;;
    --tracking-start-at) TRACKING_START_AT="$2"; shift 2 ;;
    --interval-min)      INTERVAL_MIN="$2"; shift 2 ;;
    --jitter)            JITTER_SEC="$2"; shift 2 ;;
    --backfill)          BACKFILL_DAYS="$2"; shift 2 ;;
    --auto-update)       AUTO_UPDATE=1; shift ;;
    --auto-update-repo)  AUTO_UPDATE_REPO="$2"; shift 2 ;;
    --force-cron)        FORCE_CRON=1; shift ;;
    --skip-backfill)     SKIP_BACKFILL=1; shift ;;
    --skip-doctor)       SKIP_DOCTOR=1; shift ;;
    -h|--help)
      cat <<'EOF'
用法: ./scripts/install-linux.sh [选项]
  若 collector/config.json 不存在且未传入 --token，会自动启动交互式配置向导。

  --config <path>            指定 config.json 路径（默认 collector/config.json）
  --token <token>            成员采集令牌（若 config.json 不存在则自动生成）
  --accounts <emails>        家庭邮箱白名单，逗号分隔
  --device-label <label>     设备名称（默认本机主机名）
  --endpoint <url>           服务端地址（例如 https://quota.example.com）
  --tracking-start-at <iso>  统计起算时间（默认 2026-12-10T00:00:00+08:00）
  --interval-min <min>       定时采集间隔分钟数（默认 10）
  --jitter <sec>             随机抖动秒数（默认 30）
  --backfill <days>          首次历史回填天数（默认 30）
  --auto-update              非交互模式下默认开启后台静默自动更新
  --auto-update-repo <o/r>   指定后台自动更新绑定的 GitHub 仓库（owner/repo）
  --force-cron               强制使用 crontab 而不是 systemd --user
  --skip-backfill            跳过首次回填
  --skip-doctor              跳过环境自检
EOF
      exit 0
      ;;
    *) err "未知参数: $1"; exit 1 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
COLLECTOR_DIR="${REPO_ROOT}/collector"
COLLECT_SCRIPT="${COLLECTOR_DIR}/bin/agy-family-collect.mjs"
DOCTOR_SCRIPT="${COLLECTOR_DIR}/bin/agy-family-doctor.mjs"

if [[ ! -f "${COLLECT_SCRIPT}" ]]; then
  err "未找到采集器入口: ${COLLECT_SCRIPT}"
  exit 1
fi

if [[ -z "${CONFIG_PATH}" ]]; then
  CONFIG_PATH="${COLLECTOR_DIR}/config.json"
fi

# 1. Verify Node >= 22.5
if ! command -v node >/dev/null 2>&1; then
  err "未找到 Node.js！"
  echo "请先安装 Node.js >= 22.5 LTS：官网 https://nodejs.org/ （或通过 nvm / NodeSource 安装）。" >&2
  exit 1
fi
NODE_BIN="$(command -v node)"
NODE_VER="$("${NODE_BIN}" -v)"
if ! "${NODE_BIN}" -e 'const [maj, min] = process.versions.node.split(".").map(Number); process.exit(maj > 22 || (maj === 22 && min >= 5) ? 0 : 1);'; then
  err "当前 Node.js 版本为 ${NODE_VER} (${NODE_BIN})，需要 >= v22.5.0。"
  echo "请前往 https://nodejs.org/ 升级至 Node.js >= 22.5 LTS 后重试。" >&2
  exit 1
fi
ok "检测到 Node.js ${NODE_VER} (${NODE_BIN})"

default_linux_hostname() {
  local name=""
  name="$(hostname -s 2>/dev/null || hostname 2>/dev/null || printf 'Linux-Host')"
  printf '%s' "${name}"
}

probe_health_release_repo() {
  local ep="$1"
  [[ -n "${ep}" ]] || return 0
  command -v curl >/dev/null 2>&1 || return 0
  local health_json=""
  health_json="$(curl -fsSL --max-time 5 -A "agy-family-installer/1.4.1" -- "${ep%/}/api/v1/health" 2>/dev/null || true)"
  [[ -n "${health_json}" ]] || return 0
  printf '%s' "${health_json}" | "${NODE_BIN}" --no-warnings -e '
    const fs = require("node:fs");
    try {
      const data = JSON.parse(fs.readFileSync(0, "utf8"));
      const u = String(data.release_download_url || "").trim();
      const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/|$)/i.exec(u);
      if (m) {
        const repo = m[1].replace(/\.git$/i, "");
        const parts = repo.split("/");
        if (parts.length === 2 && parts[0] !== "." && parts[0] !== ".." && parts[1] !== "." && parts[1] !== ".." && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
          process.stdout.write(repo);
        }
      }
    } catch {}
  ' 2>/dev/null || true
}

write_config_json() {
  local out_path="$1"
  local endpoint_val="$2"
  local token_val="$3"
  local accounts_val="$4"
  local label_val="$5"
  local start_val="$6"
  local auto_update_val="${7:-0}"
  local auto_update_repo_val="${8:-}"

  mkdir -p "$(dirname "${out_path}")"
  AGY_GEN_ENDPOINT="${endpoint_val%/}" \
  AGY_GEN_TOKEN="${token_val}" \
  AGY_GEN_ACCOUNTS="${accounts_val}" \
  AGY_GEN_LABEL="${label_val}" \
  AGY_GEN_START="${start_val}" \
  AGY_GEN_AUTO_UPDATE="${auto_update_val}" \
  AGY_GEN_AUTO_UPDATE_REPO="${auto_update_repo_val}" \
  AGY_GEN_PATH="${out_path}" \
  "${NODE_BIN}" --no-warnings -e '
    const fs = require("node:fs");
    const seen = new Set();
    const accts = process.env.AGY_GEN_ACCOUNTS
      .split(/[,;\s]+/)
      .map(s => s.trim().toLowerCase())
      .filter(s => s && !seen.has(s) && seen.add(s));
    const repoVal = (process.env.AGY_GEN_AUTO_UPDATE_REPO || "").trim();
    const cfg = {
      endpoint: process.env.AGY_GEN_ENDPOINT,
      token: process.env.AGY_GEN_TOKEN.trim(),
      allowedAccounts: accts,
      deviceLabel: process.env.AGY_GEN_LABEL.trim(),
      timezone: "Asia/Shanghai",
      trackingStartAt: process.env.AGY_GEN_START,
      syncDays: 7,
      source: "auto",
      copyDb: false,
      ephemeral: false,
      proxy: null,
      autoUpdate: process.env.AGY_GEN_AUTO_UPDATE === "1",
      autoUpdateRepo: repoVal ? repoVal : null
    };
    fs.writeFileSync(process.env.AGY_GEN_PATH, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  '
  chmod 600 "${out_path}" 2>/dev/null || true
  ok "已生成配置文件: ${out_path} (权限 600)"
}

discover_local_accounts() {
  if [[ ! -f "${DOCTOR_SCRIPT}" ]]; then
    return 0
  fi
  local raw_json=""
  raw_json="$("${NODE_BIN}" --no-warnings "${DOCTOR_SCRIPT}" --show-accounts --offline --json 2>/dev/null || true)"
  if [[ -z "${raw_json}" ]]; then
    return 0
  fi
  printf '%s' "${raw_json}" | "${NODE_BIN}" --no-warnings -e '
    const fs = require("node:fs");
    try {
      const raw = fs.readFileSync(0, "utf8");
      const start = raw.indexOf("{");
      if (start < 0) process.exit(0);
      const report = JSON.parse(raw.slice(start));
      const check = (report.checks || []).find(c => c.id === "accounts_match");
      const det = check && check.details ? check.details : {};
      const all = []
        .concat(det.matched || [])
        .concat(det.ignoredLocalAccounts || [])
        .map(s => String(s || "").trim().toLowerCase())
        .filter(s => s.includes("@"));
      const uniq = Array.from(new Set(all)).sort();
      for (const a of uniq) console.log(a);
    } catch {
      process.exit(0);
    }
  '
}

is_valid_endpoint() {
  local ep="$1"
  [[ -n "${ep}" ]] || return 1
  if [[ "${ep}" =~ [[:space:][:cntrl:]] ]]; then
    return 1
  fi
  local lower_ep
  lower_ep="$(printf '%s' "${ep}" | tr '[:upper:]' '[:lower:]')"
  if [[ "${lower_ep}" == *"example.com"* ]]; then
    return 1
  fi
  if [[ "${ep}" =~ ^https://[^/@[:space:]]+(/.*)?$ ]]; then
    return 0
  fi
  if [[ "${ep}" =~ ^http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?(/.*)?$ ]]; then
    return 0
  fi
  return 1
}

run_interactive_wizard() {
  echo ""
  echo "============================================================"
  echo "  未检测到 collector/config.json，启动交互式配置向导（约 30 秒）"
  echo "============================================================"

  # Step 1: Server Endpoint
  if ! is_valid_endpoint "${ENDPOINT}"; then
    ENDPOINT=""
    echo ""
    info "步骤 1/5：输入管理员提供的家庭看板服务地址（仅允许 https:// 或本机 loopback）"
    while ! is_valid_endpoint "${ENDPOINT}"; do
      local raw_ep=""
      printf '请输入看板地址: '
      IFS= read -r raw_ep
      raw_ep="$(printf '%s' "${raw_ep}" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^["'"'"']//' -e 's/["'"'"']$//')"
      if [[ -z "${raw_ep}" ]]; then
        warn "服务地址不能为空，请粘贴管理员发给你的看板地址。"
        continue
      fi
      if [[ ! "${raw_ep}" =~ ^[a-zA-Z][a-zA-Z0-9+.-]*:// ]]; then
        raw_ep="https://${raw_ep}"
      fi
      if ! is_valid_endpoint "${raw_ep}"; then
        warn "请输入有效的 HTTPS 地址（如 https://quota.your-domain.com；非本机地址禁止明文 http:// 且不能使用 example.com）。"
        continue
      fi
      ENDPOINT="${raw_ep%/}"
    done
    ok "已设置服务端地址: ${ENDPOINT}"
  fi

  # Step 2: Discover local accounts
  if [[ -z "${ACCOUNTS}" ]]; then
    echo ""
    info "步骤 2/5：正在自动扫描本机 usage-monitor 中的 Google 账号..."
    local detected=()
    local line=""
    while IFS= read -r line; do
      if [[ -n "${line}" ]]; then
        detected+=("${line}")
      fi
    done < <(discover_local_accounts)

    if [[ "${#detected[@]}" -gt 0 ]]; then
      ok "发现 ${#detected[@]} 个本机账号（仅用于白名单过滤，原始邮箱绝不上传）："
      local i=0
      for ((i = 0; i < ${#detected[@]}; i++)); do
        printf '  [%d] %s\n' "$((i + 1))" "${detected[$i]}"
      done
      echo ""
      while [[ -z "${ACCOUNTS}" ]]; do
        local choice=""
        printf '请输入家庭组账号序号（直接回车默认选 [1]，多个用逗号分隔如 1,2，或直接输入邮箱）: '
        IFS= read -r choice
        choice="$(printf '%s' "${choice}" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
        if [[ -z "${choice}" ]]; then
          ACCOUNTS="${detected[0]}"
          break
        fi
        local picked=""
        local bad=0
        local normalized_choice="${choice//,/ }"
        normalized_choice="${normalized_choice//;/ }"
        local token_item=""
        for token_item in ${normalized_choice}; do
          if [[ "${token_item}" =~ ^[0-9]+$ ]]; then
            local idx="${token_item}"
            if [[ "${idx}" -ge 1 && "${idx}" -le "${#detected[@]}" ]]; then
              picked="${picked:+${picked},}${detected[$((idx - 1))]}"
            else
              warn "序号 '${token_item}' 超出范围（可选 1-${#detected[@]}），请重新输入。"
              bad=1
              break
            fi
          elif [[ "${token_item}" == *"@"* ]]; then
            local lower_email
            lower_email="$(printf '%s' "${token_item}" | tr '[:upper:]' '[:lower:]')"
            picked="${picked:+${picked},}${lower_email}"
          else
            warn "无法识别 '${token_item}'，请输入列表序号或完整 Gmail 邮箱。"
            bad=1
            break
          fi
        done
        if [[ "${bad}" -eq 0 && -n "${picked}" ]]; then
          ACCOUNTS="${picked}"
        fi
      done
    else
      warn "暂未在本机 usage-monitor 账本中扫描到历史账号（可能尚未产生对话记录）。"
      while [[ -z "${ACCOUNTS}" ]]; do
        local raw_email=""
        printf '请输入你的家庭组 Gmail 邮箱（多个用逗号分隔，例如 name@gmail.com）: '
        IFS= read -r raw_email
        raw_email="$(printf '%s' "${raw_email}" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
        if [[ "${raw_email}" == *"@"* ]]; then
          ACCOUNTS="$(printf '%s' "${raw_email}" | tr '[:upper:]' '[:lower:]')"
        else
          warn "请输入有效的 Gmail 邮箱地址（需包含 @）。"
        fi
      done
    fi
    ok "已选定家庭组白名单账号: ${ACCOUNTS}"
  fi

  # Step 2: Member Token
  if [[ -z "${TOKEN}" ]]; then
    echo ""
    info "步骤 3/5：粘贴管理员发给你的个人采集 Token"
    while [[ -z "${TOKEN}" ]]; do
      local raw_tok=""
      printf '请粘贴个人 Token: '
      IFS= read -r raw_tok
      raw_tok="$(printf '%s' "${raw_tok}" | sed -e 's/^[[:space:]"'"'"']*//' -e 's/[[:space:]"'"'"']*$//')"
      if [[ -z "${raw_tok}" ]]; then
        warn "Token 不能为空，请重新粘贴。"
      elif [[ "${raw_tok}" == REPLACE_WITH* ]]; then
        warn "检测到示例占位符，请粘贴管理员下发的真实个人 Token。"
      else
        TOKEN="${raw_tok}"
      fi
    done
    ok "已接收个人 Token（仅保存在本机 collector/config.json）"
  fi

  # Step 3: Device Label
  if [[ -z "${DEVICE_LABEL}" ]]; then
    local default_host
    default_host="$(default_linux_hostname)"
    echo ""
    info "步骤 4/5：设置本机设备名称（看板展示用）"
    echo "  （多设备提示：如同时在多台电脑使用，可输入如 '公司电脑' 或 '家里工作站' 方便区分）"
    local raw_label=""
    printf '请输入设备名称（直接回车默认: %s）: ' "${default_host}"
    IFS= read -r raw_label
    raw_label="$(printf '%s' "${raw_label}" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
    DEVICE_LABEL="${raw_label:-${default_host}}"
    ok "设备名称: ${DEVICE_LABEL}"
  fi

  # Step 5: Silent Auto-Update setting
  local detected_repo="${AUTO_UPDATE_REPO}"
  if [[ -z "${detected_repo}" ]]; then
    detected_repo="$(probe_health_release_repo "${ENDPOINT}")"
  fi
  if [[ "${AUTO_UPDATE}" -eq 1 ]]; then
    AUTO_UPDATE_REPO="${detected_repo}"
  else
    echo ""
    info "步骤 5/5：后台静默自动更新设置（推荐开启）"
    echo "  开启后，新版本经云端 SHA-256 校验通过将在后台自动静默升级（零弹窗）"
    if [[ -n "${detected_repo}" ]]; then
      echo "  自动绑定官方仓库：${detected_repo}"
    fi
    local raw_au=""
    printf '是否开启后台静默自动更新？[Y/n]（直接按回车 = 开启）: '
    IFS= read -r raw_au || true
    local au_ans=""
    au_ans="$(printf '%s' "${raw_au}" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' | tr '[:upper:]' '[:lower:]')"
    if [[ -z "${au_ans}" || "${au_ans}" == "y" || "${au_ans}" == "yes" ]]; then
      AUTO_UPDATE=1
      AUTO_UPDATE_REPO="${detected_repo}"
      if [[ -n "${AUTO_UPDATE_REPO}" ]]; then
        ok "已开启后台静默自动更新（绑定官方仓库: ${AUTO_UPDATE_REPO}）"
      else
        ok "已开启后台静默自动更新"
      fi
    else
      AUTO_UPDATE=0
      AUTO_UPDATE_REPO=""
      info "已关闭后台静默自动更新（后续随时可运行 ./scripts/update-unix.sh 开启）"
    fi
  fi
}

# 2. Ensure config.json exists
if [[ ! -f "${CONFIG_PATH}" ]]; then
  if [[ -n "${TOKEN}" && -n "${ACCOUNTS}" ]] && is_valid_endpoint "${ENDPOINT}"; then
    if [[ -z "${DEVICE_LABEL}" ]]; then
      DEVICE_LABEL="$(default_linux_hostname)"
    fi
    if [[ "${AUTO_UPDATE}" -eq 1 ]]; then
      if [[ -z "${AUTO_UPDATE_REPO}" ]]; then
        AUTO_UPDATE_REPO="$(probe_health_release_repo "${ENDPOINT}")"
      fi
    else
      AUTO_UPDATE_REPO=""
    fi
    write_config_json "${CONFIG_PATH}" "${ENDPOINT}" "${TOKEN}" "${ACCOUNTS}" "${DEVICE_LABEL}" "${TRACKING_START_AT}" "${AUTO_UPDATE}" "${AUTO_UPDATE_REPO}"
  elif [[ -t 0 ]]; then
    run_interactive_wizard
    write_config_json "${CONFIG_PATH}" "${ENDPOINT}" "${TOKEN}" "${ACCOUNTS}" "${DEVICE_LABEL}" "${TRACKING_START_AT}" "${AUTO_UPDATE}" "${AUTO_UPDATE_REPO}"
  else
    if ! is_valid_endpoint "${ENDPOINT}"; then
      err "--endpoint is required in non-interactive mode (must be a valid https:// URL or http://localhost/127.0.0.1/[::1], and not example.com)."
    else
      err "未找到配置文件: ${CONFIG_PATH}（当前为非交互终端）"
      echo "请将管理员下发的 config.json 复制到 ${CONFIG_PATH}，或传入 --endpoint、--token 与 --accounts 参数自动生成。" >&2
    fi
    exit 1
  fi
else
  ok "已检测到现有配置文件: ${CONFIG_PATH}"
fi

# 3. Prefer systemd --user, automatically fall back to crontab
USE_SYSTEMD=0
if [[ "${FORCE_CRON}" -eq 0 ]] && command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  USE_SYSTEMD=1
fi

if [[ "${USE_SYSTEMD}" -eq 1 ]]; then
  SYSTEMD_DIR="${HOME}/.config/systemd/user"
  mkdir -p "${SYSTEMD_DIR}"

  cat > "${SYSTEMD_DIR}/${UNIT_NAME}.service" <<EOF
[Unit]
Description=Antigravity Family Quota Monitor Collector
After=network-online.target

[Service]
Type=oneshot
WorkingDirectory=${COLLECTOR_DIR}
ExecStart="${NODE_BIN}" --no-warnings "${COLLECT_SCRIPT}" --once --config "${CONFIG_PATH}" --jitter ${JITTER_SEC}
EOF

  cat > "${SYSTEMD_DIR}/${UNIT_NAME}.timer" <<EOF
[Unit]
Description=Run Antigravity Family Quota Monitor every ${INTERVAL_MIN} minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=${INTERVAL_MIN}min
RandomizedDelaySec=${JITTER_SEC}s
Persistent=true

[Install]
WantedBy=timers.target
EOF

  systemctl --user daemon-reload
  systemctl --user enable --now "${UNIT_NAME}.timer"
  ok "已配置并启用 systemd --user 定时器: ${UNIT_NAME}.timer（每 ${INTERVAL_MIN} 分钟）"
  info "查看日志: journalctl --user -u ${UNIT_NAME}.service -n 20"
else
  warn "未检测到可用的 systemd --user 会话，自动回退到 crontab 模式。"
  if ! command -v crontab >/dev/null 2>&1; then
    err "系统既无可用的 systemd --user，也未安装 crontab。若是 Google Colab 环境，请改用 ./scripts/colab-setup.sh。"
    exit 1
  fi
  LOG_DIR="${HOME}/.local/state/agy-family-quota"
  mkdir -p "${LOG_DIR}"
  CRON_CMD="*/${INTERVAL_MIN} * * * * \"${NODE_BIN}\" --no-warnings \"${COLLECT_SCRIPT}\" --once --config \"${CONFIG_PATH}\" --jitter ${JITTER_SEC} >> \"${LOG_DIR}/collector.log\" 2>&1 ${CRON_MARKER}"
  EXISTING_CRON="$(crontab -l 2>/dev/null || true)"
  FILTERED_CRON="$(printf '%s\n' "${EXISTING_CRON}" | grep -vF "${CRON_MARKER}" || true)"
  {
    [[ -n "${FILTERED_CRON}" ]] && printf '%s\n' "${FILTERED_CRON}"
    printf '%s\n' "${CRON_CMD}"
  } | crontab -
  ok "已写入 crontab 定时任务（每 ${INTERVAL_MIN} 分钟），日志: ${LOG_DIR}/collector.log"
fi

# 4. Run doctor self-check
if [[ "${SKIP_DOCTOR}" -eq 0 && -f "${DOCTOR_SCRIPT}" ]]; then
  info "正在运行环境自检 (agy-family-doctor.mjs)..."
  "${NODE_BIN}" --no-warnings "${DOCTOR_SCRIPT}" --config "${CONFIG_PATH}" || warn "环境自检存在告警，请查看上方提示。"
fi

# 5. Initial backfill
if [[ "${SKIP_BACKFILL}" -eq 0 ]]; then
  if ! grep -q "REPLACE_WITH" "${CONFIG_PATH}" 2>/dev/null; then
    info "正在执行首次历史回填 (--backfill ${BACKFILL_DAYS}, --jitter 0)..."
    if "${NODE_BIN}" --no-warnings "${COLLECT_SCRIPT}" --once --config "${CONFIG_PATH}" --backfill "${BACKFILL_DAYS}" --jitter 0; then
      ok "首次回填与实时上报完成！"
    else
      warn "首次回填失败，请检查网络或配置后手动重试。"
    fi
  else
    warn "检测到 config.json 中包含占位令牌，已跳过首次回填。"
  fi
fi

DISPLAY_ENDPOINT="$("${NODE_BIN}" -e '
  const fs = require("node:fs");
  try {
    const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    process.stdout.write(String(c.endpoint || "").trim().replace(/\/+$/, ""));
  } catch {}
' "${CONFIG_PATH}" 2>/dev/null || true)"
if [[ -z "${DISPLAY_ENDPOINT}" ]]; then
  DISPLAY_ENDPOINT="${ENDPOINT%/}"
fi

echo ""
ok "Linux 安装完成！看板地址: ${DISPLAY_ENDPOINT}"
