#!/usr/bin/env bash
# Antigravity 家庭组额度监控 — macOS / Linux 一键更新脚本
# 用法:
#   ./scripts/update-unix.sh
#   ./scripts/update-unix.sh --check-only
#   ./scripts/update-unix.sh --zip-url "https://github.com/owner/repo/releases/latest"

set -euo pipefail

info() { printf '\033[36m[INFO]\033[0m %s\n' "$*"; }
ok()   { printf '\033[32m[ OK ]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[WARN]\033[0m %s\n' "$*"; }
err()  { printf '\033[31m[ERR ]\033[0m %s\n' "$*" >&2; }

TEMP_ROOT=""
COPY_IN_PROGRESS=0
AUTO_UPDATE_PROMPTED=0
cleanup() {
  local rc=$?
  if [[ "${COPY_IN_PROGRESS}" -eq 1 && "${rc}" -ne 0 ]]; then
    err "更新未完成，请重新运行。"
  fi
  if [[ -n "${TEMP_ROOT}" && -d "${TEMP_ROOT}" ]]; then
    rm -rf "${TEMP_ROOT}"
  fi
}

resolve_node() {
  local cand=""
  if command -v node >/dev/null 2>&1; then
    cand="$(command -v node)"
  else
    local p=""
    for p in /opt/homebrew/bin/node /usr/local/bin/node "${HOME}/.nvm/current/bin/node"; do
      if [[ -x "${p}" ]]; then
        cand="${p}"
        break
      fi
    done
  fi
  printf '%s' "${cand}"
}

read_local_version() {
  local node_bin="$1"
  local pkg_file="$2/package.json"
  if [[ -n "${node_bin}" && -f "${pkg_file}" ]]; then
    "${node_bin}" -e '
      const fs = require("node:fs");
      try {
        const p = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        process.stdout.write(String(p.version || "0.0.0").trim());
      } catch {
        process.stdout.write("0.0.0");
      }
    ' "${pkg_file}"
  else
    printf '0.0.0'
  fi
}

compare_semver() {
  local node_bin="$1"
  if [[ -z "${node_bin}" ]]; then
    printf 'unknown'
    return
  fi
  "${node_bin}" -e '
    const parse = (s) => {
      const m = /^v?(\d+)\.(\d+)\.(\d+)/i.exec(String(s || "").trim());
      return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
    };
    const a = parse(process.argv[1]);
    const b = parse(process.argv[2]);
    if (!a || !b) { process.stdout.write("unknown"); process.exit(0); }
    for (let i = 0; i < 3; i++) {
      if (a[i] < b[i]) { process.stdout.write("-1"); process.exit(0); }
      if (a[i] > b[i]) { process.stdout.write("1"); process.exit(0); }
    }
    process.stdout.write("0");
  ' "$2" "$3"
}

is_safe_https_url() {
  local u="$1"
  local node_bin="$2"
  [[ -n "${u}" ]] || return 1
  case "${u}" in
    https://*) ;;
    *) return 1 ;;
  esac
  # Reject whitespace or control characters
  if [[ "${u}" =~ [[:space:][:cntrl:]] ]]; then
    return 1
  fi
  # Extract authority (between https:// and first /, ?, or #) and reject userinfo (@)
  local rest="${u#https://}"
  local authority="${rest%%/*}"
  authority="${authority%%\?*}"
  authority="${authority%%#*}"
  [[ -n "${authority}" && "${authority}" != *"@"* ]] || return 1

  if [[ -n "${node_bin}" ]]; then
    "${node_bin}" -e '
      try {
        const parsed = new URL(process.argv[1]);
        if (parsed.protocol !== "https:" || !parsed.hostname || parsed.username || parsed.password) {
          process.exit(1);
        }
      } catch {
        process.exit(1);
      }
    ' "${u}" || return 1
  fi
  return 0
}

is_safe_endpoint_url() {
  local u="$1"
  local node_bin="$2"
  if is_safe_https_url "${u}" "${node_bin}"; then
    return 0
  fi
  [[ -n "${u}" ]] || return 1
  if [[ "${u}" =~ [[:space:][:cntrl:]] ]]; then
    return 1
  fi
  if [[ "${u}" =~ ^http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?(/.*)?$ ]]; then
    local rest="${u#http://}"
    local authority="${rest%%/*}"
    authority="${authority%%\?*}"
    authority="${authority%%#*}"
    [[ "${authority}" != *"@"* ]] && return 0
  fi
  return 1
}

normalize_sha256() {
  local raw="$1"
  local clean=""
  clean="$(printf '%s' "${raw}" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  if [[ -z "${clean}" ]]; then
    printf ''
    return 0
  fi
  clean="$(printf '%s' "${clean}" | tr '[:upper:]' '[:lower:]' | sed -e 's/^sha256://' -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  if [[ "${clean}" =~ ^[0-9a-f]{64}$ ]]; then
    printf '%s' "${clean}"
    return 0
  fi
  return 1
}

matches_allowed_repo() {
  local url="$1"
  local repo="$2"
  local url_lc=""
  local prefix_lc=""
  url_lc="$(printf '%s' "${url}" | tr '[:upper:]' '[:lower:]')"
  prefix_lc="https://github.com/$(printf '%s' "${repo}" | tr '[:upper:]' '[:lower:]')"
  if [[ "${url_lc}" == "${prefix_lc}" || "${url_lc}" == "${prefix_lc}/"* ]]; then
    return 0
  fi
  return 1
}

compute_sha256() {
  local file_path="$1"
  local node_bin="$2"
  if [[ -n "${node_bin}" ]]; then
    "${node_bin}" -e '
      const fs = require("node:fs");
      const crypto = require("node:crypto");
      const h = crypto.createHash("sha256");
      const fd = fs.openSync(process.argv[1], "r");
      try {
        const buf = Buffer.allocUnsafe(65536);
        let n = 0;
        while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
          h.update(buf.subarray(0, n));
        }
      } finally {
        fs.closeSync(fd);
      }
      process.stdout.write(h.digest("hex"));
    ' "${file_path}"
    return 0
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum < "${file_path}" | awk '{print $1}' | tr '[:upper:]' '[:lower:]'
    return 0
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 < "${file_path}" | awk '{print $1}' | tr '[:upper:]' '[:lower:]'
    return 0
  fi
  return 1
}

extract_github_repo_from_url() {
  local u="$1"
  local node_bin="$2"
  [[ -n "${u}" ]] || return 0
  if [[ -n "${node_bin}" ]]; then
    "${node_bin}" --no-warnings -e '
      const u = String(process.argv[1] || "").trim();
      const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/|$)/i.exec(u);
      if (m) {
        const repo = m[1].replace(/\.git$/i, "");
        const parts = repo.split("/");
        if (parts.length === 2 && parts[0] !== "." && parts[0] !== ".." && parts[1] !== "." && parts[1] !== ".." && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
          process.stdout.write(repo);
        }
      }
    ' "${u}" 2>/dev/null || true
    return 0
  fi
  local re='^https://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)(/|$)'
  if [[ "${u}" =~ ${re} ]]; then
    local repo="${BASH_REMATCH[1]}"
    repo="${repo%.git}"
    printf '%s' "${repo}"
  fi
}

write_auto_update_config_state() {
  local node_bin="$1"
  local cfg_path="$2"
  local enabled_str="$3"
  local repo_val="$4"
  AGY_PATCH_CONFIG_PATH="${cfg_path}" \
  AGY_PATCH_AUTO_UPDATE="${enabled_str}" \
  AGY_PATCH_AUTO_UPDATE_REPO="${repo_val}" \
  "${node_bin}" --no-warnings -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const cfgPath = process.env.AGY_PATCH_CONFIG_PATH;
    const enabled = process.env.AGY_PATCH_AUTO_UPDATE === "true";
    const repoVal = (process.env.AGY_PATCH_AUTO_UPDATE_REPO || "").trim();
    const raw = fs.readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, "");
    const cfg = JSON.parse(raw);
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
      throw new Error("config.json must be a JSON object");
    }
    cfg.autoUpdate = enabled;
    if (repoVal) {
      cfg.autoUpdateRepo = repoVal;
    }
    const dir = path.dirname(cfgPath);
    const base = path.basename(cfgPath);
    const tmpPath = path.join(dir, "." + base + ".tmp." + process.pid + "." + Date.now());
    const content = JSON.stringify(cfg, null, 2) + "\n";
    let mode;
    try { mode = fs.statSync(cfgPath).mode & 0o777; } catch {}
    try {
      fs.writeFileSync(tmpPath, content, mode ? { encoding: "utf8", mode } : "utf8");
      fs.renameSync(tmpPath, cfgPath);
    } catch (err) {
      try { fs.unlinkSync(tmpPath); } catch {}
      throw err;
    }
  '
}

prompt_auto_update_toggle() {
  local repo_root="$1"
  local cfg_path="$2"
  local node_bin="$3"
  local check_only="$4"
  local skip_sync="$5"
  local non_interactive="$6"
  shift 6

  if [[ "${AUTO_UPDATE_PROMPTED}" -eq 1 ]]; then
    return 0
  fi

  # Strict anti-hang gates: all 5 conditions must hold
  [[ "${check_only}" -eq 0 ]] || return 0
  [[ "${skip_sync}" -eq 0 && "${non_interactive}" -eq 0 ]] || return 0
  [[ -t 0 && -t 1 ]] || return 0
  [[ ! -e "${repo_root}/.git" ]] || return 0
  [[ -f "${cfg_path}" ]] || return 0

  AUTO_UPDATE_PROMPTED=1

  if [[ -z "${node_bin}" ]]; then
    warn "未检测到 Node.js，无法自动修改 config.json 的后台静默自动更新设置。"
    return 0
  fi

  local state_lines=""
  if ! state_lines="$("${node_bin}" --no-warnings -e '
    const fs = require("node:fs");
    const raw = fs.readFileSync(process.argv[1], "utf8").replace(/^\uFEFF/, "");
    const cfg = JSON.parse(raw);
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) process.exit(2);
    const hasKey = Object.prototype.hasOwnProperty.call(cfg, "autoUpdate") ? "1" : "0";
    const enabled = cfg.autoUpdate === true ? "1" : "0";
    const repo = typeof cfg.autoUpdateRepo === "string" ? cfg.autoUpdateRepo.trim() : "";
    process.stdout.write(hasKey + "\t" + enabled + "\t" + repo);
  ' "${cfg_path}" 2>/dev/null)"; then
    warn "无法解析配置文件 ${cfg_path}，已跳过后台静默自动更新开关提示。"
    return 0
  fi

  local has_key="0"
  local is_enabled="0"
  local existing_repo=""
  IFS=$'\t' read -r has_key is_enabled existing_repo <<< "${state_lines}" || true

  local detected_repo=""
  local cand_url=""
  for cand_url in "$@"; do
    if [[ -n "${cand_url}" ]]; then
      detected_repo="$(extract_github_repo_from_url "${cand_url}" "${node_bin}")"
      if [[ -n "${detected_repo}" ]]; then
        break
      fi
    fi
  done

  echo ""
  if [[ "${is_enabled}" != "1" ]]; then
    local display_repo="${existing_repo:-${detected_repo}}"
    echo "------------------------------------------------------------"
    echo "  后台静默自动更新：当前 [未开启]"
    echo "  开启后，新版本经云端 SHA-256 校验通过将在后台自动静默升级（零弹窗）"
    if [[ -n "${display_repo}" ]]; then
      echo "  自动绑定官方仓库：${display_repo}"
    fi
    echo "------------------------------------------------------------"
    printf '是否现在一键开启后台静默自动更新？[Y/n]（直接按回车 = 开启）: '
    local raw_ans=""
    IFS= read -r raw_ans || true
    local ans=""
    ans="$(printf '%s' "${raw_ans}" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' | tr '[:upper:]' '[:lower:]')"

    if [[ -z "${ans}" || "${ans}" == "y" || "${ans}" == "yes" ]]; then
      local repo_to_write=""
      if [[ -z "${existing_repo}" && -n "${detected_repo}" ]]; then
        repo_to_write="${detected_repo}"
      fi
      if write_auto_update_config_state "${node_bin}" "${cfg_path}" "true" "${repo_to_write}"; then
        if [[ -n "${repo_to_write}" ]]; then
          ok "已开启后台静默自动更新（已自动写入 config.json，绑定仓库：${repo_to_write}）！"
        elif [[ -n "${existing_repo}" ]]; then
          ok "已开启后台静默自动更新（已自动写入 config.json，绑定仓库：${existing_repo}）！"
        else
          ok "已开启后台静默自动更新（已自动写入 config.json）！"
        fi
      else
        warn "写入 ${cfg_path} 失败，请稍后检查文件权限或手动设置 autoUpdate。"
      fi
    elif [[ "${ans}" == "n" || "${ans}" == "no" ]]; then
      if [[ "${has_key}" != "1" ]]; then
        write_auto_update_config_state "${node_bin}" "${cfg_path}" "false" "" || true
      fi
      info "已保持关闭（后续随时可再次运行本脚本开启）。"
    else
      info "已保持关闭（后续随时可再次运行本脚本开启）。"
    fi
  else
    local bind_label="${existing_repo:-未限制仓库}"
    echo "------------------------------------------------------------"
    echo "  后台静默自动更新：当前 [已开启]（绑定：${bind_label}）"
    echo "------------------------------------------------------------"
    printf '直接按回车保持开启，或输入 N 回车关闭自动更新: '
    local raw_ans=""
    IFS= read -r raw_ans || true
    local ans=""
    ans="$(printf '%s' "${raw_ans}" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' | tr '[:upper:]' '[:lower:]')"

    if [[ "${ans}" == "n" || "${ans}" == "no" ]]; then
      if write_auto_update_config_state "${node_bin}" "${cfg_path}" "false" ""; then
        warn "已关闭后台静默自动更新（已更新 config.json）。"
      else
        warn "写入 ${cfg_path} 失败，请稍后检查文件权限或手动修改 autoUpdate。"
      fi
    else
      if [[ -z "${existing_repo}" && -n "${detected_repo}" ]]; then
        if write_auto_update_config_state "${node_bin}" "${cfg_path}" "true" "${detected_repo}"; then
          ok "保持后台静默自动更新开启状态（已自动补齐官方仓库绑定：${detected_repo}）。"
        else
          ok "保持后台静默自动更新开启状态。"
        fi
      else
        ok "保持后台静默自动更新开启状态。"
      fi
    fi
  fi
}

main() {
  local CONFIG_PATH=""
  local ENDPOINT=""
  local ZIP_URL=""
  local EXPECTED_SHA256=""
  local ALLOWED_REPO=""
  local FORCE=0
  local CHECK_ONLY=0
  local SKIP_SYNC=0
  local NON_INTERACTIVE=0

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --config)          [[ $# -ge 2 ]] || { err "参数 --config 缺少值"; return 1; }; CONFIG_PATH="$2"; shift 2 ;;
      --endpoint)        [[ $# -ge 2 ]] || { err "参数 --endpoint 缺少值"; return 1; }; ENDPOINT="$2"; shift 2 ;;
      --zip-url)         [[ $# -ge 2 ]] || { err "参数 --zip-url 缺少值"; return 1; }; ZIP_URL="$2"; shift 2 ;;
      --expected-sha256) [[ $# -ge 2 ]] || { err "参数 --expected-sha256 缺少值"; return 1; }; EXPECTED_SHA256="$2"; shift 2 ;;
      --allowed-repo)    [[ $# -ge 2 ]] || { err "参数 --allowed-repo 缺少值"; return 1; }; ALLOWED_REPO="$2"; shift 2 ;;
      --force)           FORCE=1; shift ;;
      --check-only)      CHECK_ONLY=1; shift ;;
      --skip-sync)       SKIP_SYNC=1; shift ;;
      --non-interactive) NON_INTERACTIVE=1; shift ;;
      -h|--help)
        cat <<'EOF'
用法: ./scripts/update-unix.sh [选项]
  自动检查云端最新采集器版本并原地升级（严格保留 collector/config.json 与 state.json）。

  --config <path>          指定 config.json 路径（默认 collector/config.json）
  --endpoint <url>         覆盖云端服务地址（默认从 config.json 读取）
  --zip-url <url>          手动指定 GitHub Releases 链接或 .zip 下载直链（仅支持 https://）
  --expected-sha256 <hex>  校验更新包 SHA-256（64 位十六进制，可选 sha256: 前缀）
  --allowed-repo <o/r>     限制更新链接必须属于指定的 GitHub 仓库（格式 owner/repo）
  --force                  即使当前已是最新版本或降级也强制更新
  --check-only             仅检查版本，不执行下载与覆盖
  --skip-sync              跳过更新后的自检与快速同步
  --non-interactive        禁用所有交互提示（适用于脚本或后台静默调用）
EOF
        return 0
        ;;
      *) err "未知参数: $1"; return 1 ;;
    esac
  done

  local NORMALIZED_EXPECTED_SHA256=""
  if [[ -n "${EXPECTED_SHA256}" ]]; then
    if ! NORMALIZED_EXPECTED_SHA256="$(normalize_sha256 "${EXPECTED_SHA256}")" || [[ -z "${NORMALIZED_EXPECTED_SHA256}" ]]; then
      err "参数 --expected-sha256 格式无效（必须为 64 位十六进制 SHA-256，可选 sha256: 前缀）: ${EXPECTED_SHA256}"
      return 1
    fi
  fi

  if [[ -n "${ALLOWED_REPO}" ]]; then
    ALLOWED_REPO="$(printf '%s' "${ALLOWED_REPO}" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
    if [[ ! "${ALLOWED_REPO}" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
      err "参数 --allowed-repo 格式无效（必须为 owner/repo）: ${ALLOWED_REPO}"
      return 1
    fi
  fi

  local SCRIPT_DIR
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  local REPO_ROOT
  REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
  local COLLECTOR_DIR="${REPO_ROOT}/collector"

  if [[ ! -f "${COLLECTOR_DIR}/bin/agy-family-collect.mjs" ]]; then
    err "未找到采集器目录: ${COLLECTOR_DIR}"
    return 1
  fi

  if [[ -z "${CONFIG_PATH}" ]]; then
    CONFIG_PATH="${COLLECTOR_DIR}/config.json"
  fi

  local NODE_BIN
  NODE_BIN="$(resolve_node)"

  echo ""
  echo "============================================================"
  echo "   Antigravity 家庭组额度监控 — 一键更新 (macOS / Linux)"
  echo "============================================================"
  echo ""

  local LOCAL_VER
  LOCAL_VER="$(read_local_version "${NODE_BIN}" "${COLLECTOR_DIR}")"
  info "本机当前版本: v${LOCAL_VER}"

  local CONFIG_PROXY=""
  if [[ -f "${CONFIG_PATH}" && -n "${NODE_BIN}" ]]; then
    if [[ -z "${ENDPOINT}" ]]; then
      ENDPOINT="$("${NODE_BIN}" -e '
        const fs = require("node:fs");
        try {
          const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
          process.stdout.write(String(c.endpoint || "").trim());
        } catch {}
      ' "${CONFIG_PATH}")"
    fi
    CONFIG_PROXY="$("${NODE_BIN}" -e '
      const fs = require("node:fs");
      try {
        const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        process.stdout.write(String(c.proxy || "").trim());
      } catch {}
    ' "${CONFIG_PATH}")"
  fi

  local CURL_PROXY_ARGS=()
  if [[ -n "${CONFIG_PROXY}" ]]; then
    CURL_PROXY_ARGS=(-x "${CONFIG_PROXY}")
    info "已从 config.json 加载代理配置。"
  fi

  local REMOTE_VER=""
  local SERVER_RELEASE_URL=""
  local SERVER_RELEASE_SHA256=""

  if [[ -n "${ENDPOINT}" && -n "${NODE_BIN}" ]] && command -v curl >/dev/null 2>&1; then
    if ! is_safe_endpoint_url "${ENDPOINT}" "${NODE_BIN}"; then
      warn "检测到非 HTTPS 服务端地址（${ENDPOINT}），出于安全考虑跳过自动信任云端下发的更新链接。"
    else
      local HEALTH_URL="${ENDPOINT%/}/api/v1/health"
      info "正在查询云端最新版本: ${HEALTH_URL}"
      local HEALTH_JSON=""
      HEALTH_JSON="$(curl -fsSL --max-time 15 ${CURL_PROXY_ARGS[@]+"${CURL_PROXY_ARGS[@]}"} -A "agy-family-updater/${LOCAL_VER}" -- "${HEALTH_URL}" 2>/dev/null || true)"
      if [[ -n "${HEALTH_JSON}" ]]; then
        REMOTE_VER="$(printf '%s' "${HEALTH_JSON}" | "${NODE_BIN}" -e '
          const data = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
          const v = String(data.latest_collector_version || data.version || "").trim().replace(/^v/i, "");
          process.stdout.write(v);
        ' 2>/dev/null || true)"
        SERVER_RELEASE_URL="$(printf '%s' "${HEALTH_JSON}" | "${NODE_BIN}" -e '
          const data = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
          process.stdout.write(String(data.release_download_url || "").trim());
        ' 2>/dev/null || true)"
        local RAW_SERVER_SHA256=""
        RAW_SERVER_SHA256="$(printf '%s' "${HEALTH_JSON}" | "${NODE_BIN}" -e '
          const data = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
          process.stdout.write(String(data.release_sha256 || "").trim());
        ' 2>/dev/null || true)"
        if [[ -n "${RAW_SERVER_SHA256}" ]]; then
          if SERVER_RELEASE_SHA256="$(normalize_sha256 "${RAW_SERVER_SHA256}")"; then
            :
          else
            SERVER_RELEASE_SHA256=""
            warn "云端返回的 release_sha256 格式无效，已忽略。"
          fi
        fi
        if [[ -n "${REMOTE_VER}" ]]; then
          info "云端最新版本: v${REMOTE_VER}"
        fi
      else
        warn "查询云端版本失败，将继续尝试本地更新逻辑。"
      fi
    fi
  fi

  if [[ -n "${REMOTE_VER}" ]]; then
    local CMP
    CMP="$(compare_semver "${NODE_BIN}" "${LOCAL_VER}" "${REMOTE_VER}")"
    if [[ ( "${CMP}" == "0" || "${CMP}" == "1" ) && "${FORCE}" -eq 0 ]]; then
      ok "当前已是最新版本（v${LOCAL_VER} >= v${REMOTE_VER}），无需更新！"
      prompt_auto_update_toggle "${REPO_ROOT}" "${CONFIG_PATH}" "${NODE_BIN}" "${CHECK_ONLY}" "${SKIP_SYNC}" "${NON_INTERACTIVE}" "${SERVER_RELEASE_URL}" "${ZIP_URL}"
      if [[ "${CHECK_ONLY}" -eq 0 && "${SKIP_SYNC}" -eq 0 && -n "${NODE_BIN}" && -f "${CONFIG_PATH}" ]]; then
        info "正在执行一次快速同步，确保看板状态最新..."
        "${NODE_BIN}" --no-warnings "${COLLECTOR_DIR}/bin/agy-family-collect.mjs" --config "${CONFIG_PATH}" --once --jitter 0 || true
      fi
      return 0
    fi
    if [[ "${CMP}" == "-1" ]]; then
      warn "发现新版本: v${LOCAL_VER} -> v${REMOTE_VER}"
    fi
  fi

  if [[ "${CHECK_ONLY}" -eq 1 ]]; then
    info "当前为仅检查模式（--check-only），未执行文件覆盖。"
    return 0
  fi

  trap cleanup EXIT

  local USED_CANDIDATE_URL=""
  local USED_DOWNLOAD_URL=""

  if [[ -d "${REPO_ROOT}/.git" && -z "${ZIP_URL}" ]] && command -v git >/dev/null 2>&1; then
    info "检测到 Git 仓库，正在使用 git pull --ff-only 拉取最新代码..."
    local DIRTY
    DIRTY="$(git -C "${REPO_ROOT}" status --porcelain --untracked-files=no)"
    if [[ -n "${DIRTY}" ]]; then
      warn "检测到已跟踪文件存在本地改动，已取消 git pull 以免覆盖你的修改："
      printf '%s\n' "${DIRTY}"
      err "请先提交或暂存本地改动后再更新，或使用 --zip-url 指定发布包更新。"
      return 1
    fi
    git -C "${REPO_ROOT}" fetch --tags
    git -C "${REPO_ROOT}" pull --ff-only
    ok "Git 代码更新完成！"
  else
    local USED_SERVER_RELEASE_URL=0
    local CANDIDATE_URL=""
    if [[ -n "${ZIP_URL}" ]]; then
      CANDIDATE_URL="${ZIP_URL}"
    elif [[ -n "${SERVER_RELEASE_URL}" ]]; then
      CANDIDATE_URL="${SERVER_RELEASE_URL}"
      USED_SERVER_RELEASE_URL=1
    fi
    if [[ -z "${CANDIDATE_URL}" && "${NON_INTERACTIVE}" -eq 0 && "${SKIP_SYNC}" -eq 0 && -t 0 && -t 1 ]]; then
      warn "管理员尚未在看板「家庭管理 -> 系统设置」中填写更新包 / Release 链接。"
      printf '请粘贴 GitHub Releases 页面链接或 .zip 下载地址（直接回车取消）：'
      local PASTED_URL=""
      read -r PASTED_URL || true
      CANDIDATE_URL="${PASTED_URL}"
    fi

    if [[ -z "${CANDIDATE_URL}" ]]; then
      err "未获取到更新包下载链接。请联系管理员在网页看板「家庭管理 -> 系统设置」填写更新链接，或使用 --zip-url 指定。"
      return 1
    fi

    if ! is_safe_https_url "${CANDIDATE_URL}" "${NODE_BIN}"; then
      err "更新链接必须为有效的 https:// 地址且不能包含用户名/密码（userinfo）: ${CANDIDATE_URL}"
      return 1
    fi

    if [[ -n "${ALLOWED_REPO}" ]]; then
      if ! matches_allowed_repo "${CANDIDATE_URL}" "${ALLOWED_REPO}"; then
        err "更新链接域名或仓库不在允许列表内（仅允许 https://github.com/${ALLOWED_REPO}/...）: ${CANDIDATE_URL}"
        return 1
      fi
    fi

    local EFFECTIVE_SHA256=""
    if [[ -n "${NORMALIZED_EXPECTED_SHA256}" ]]; then
      EFFECTIVE_SHA256="${NORMALIZED_EXPECTED_SHA256}"
    elif [[ "${USED_SERVER_RELEASE_URL}" -eq 1 && -n "${SERVER_RELEASE_SHA256}" ]]; then
      EFFECTIVE_SHA256="${SERVER_RELEASE_SHA256}"
    fi

    if ! command -v curl >/dev/null 2>&1; then
      err "缺少 curl 命令，无法下载更新包。"
      return 1
    fi

    local DOWNLOAD_URL="${CANDIDATE_URL}"
    if [[ "${CANDIDATE_URL}" != *.zip && "${CANDIDATE_URL}" != *.zip\?* ]]; then
      if [[ -n "${NODE_BIN}" ]]; then
        local GH_API_URL=""
        GH_API_URL="$("${NODE_BIN}" -e '
          const u = process.argv[1].trim();
          let m = /^https:\/\/github\.com\/([^/@]+)\/([^/@]+)\/releases\/tag\/([^/?#]+)/.exec(u);
          if (m) {
            process.stdout.write(`https://api.github.com/repos/${m[1]}/${m[2].replace(/\.git$/, "")}/releases/tags/${m[3]}`);
            process.exit(0);
          }
          m = /^https:\/\/github\.com\/([^/@]+)\/([^/@]+)(?:\/releases(?:\/latest)?)?\/?(?:\?.*)?$/.exec(u);
          if (m) {
            process.stdout.write(`https://api.github.com/repos/${m[1]}/${m[2].replace(/\.git$/, "")}/releases/latest`);
          }
        ' "${CANDIDATE_URL}")"
        if [[ -n "${GH_API_URL}" ]]; then
          if ! is_safe_https_url "${GH_API_URL}" "${NODE_BIN}"; then
            err "解析出的 GitHub API 地址无效（必须为无 userinfo 的 https://）: ${GH_API_URL}"
            return 1
          fi
          info "正在解析 GitHub Release 下载地址: ${GH_API_URL}"
          local REL_JSON=""
          REL_JSON="$(curl -fsSL --proto '=https' --proto-redir '=https' --max-time 20 ${CURL_PROXY_ARGS[@]+"${CURL_PROXY_ARGS[@]}"} -H 'Accept: application/vnd.github+json' -A "agy-family-updater/${LOCAL_VER}" -- "${GH_API_URL}")"
          DOWNLOAD_URL="$(printf '%s' "${REL_JSON}" | "${NODE_BIN}" -e '
            const rel = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
            const assets = Array.isArray(rel.assets) ? rel.assets : [];
            const preferred = assets.find((a) => /^agy-family-client-.*\.zip$/i.test(a.name || "") && a.browser_download_url);
            const anyZip = assets.find((a) => /\.zip$/i.test(a.name || "") && a.browser_download_url);
            process.stdout.write((preferred || anyZip)?.browser_download_url || rel.zipball_url || "");
          ')"
        fi
      fi
    fi

    if [[ -z "${DOWNLOAD_URL}" ]]; then
      err "无法解析有效的 ZIP 下载地址。"
      return 1
    fi

    if ! is_safe_https_url "${DOWNLOAD_URL}" "${NODE_BIN}"; then
      err "最终下载地址必须为有效的 https:// 地址且不能包含用户名/密码（userinfo）: ${DOWNLOAD_URL}"
      return 1
    fi
    USED_CANDIDATE_URL="${CANDIDATE_URL}"
    USED_DOWNLOAD_URL="${DOWNLOAD_URL}"

    TEMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/agy-update-XXXXXX")"
    local ZIP_FILE="${TEMP_ROOT}/release.zip"
    local EXTRACT_DIR="${TEMP_ROOT}/extracted"
    mkdir -p "${EXTRACT_DIR}"

    info "正在下载更新包: ${DOWNLOAD_URL}"
    curl -fsSL --proto '=https' --proto-redir '=https' --max-time 60 ${CURL_PROXY_ARGS[@]+"${CURL_PROXY_ARGS[@]}"} -A "agy-family-updater/${LOCAL_VER}" -o "${ZIP_FILE}" -- "${DOWNLOAD_URL}"

    if [[ ! -s "${ZIP_FILE}" ]]; then
      err "下载的更新包为空，不是有效的 ZIP 文件。"
      return 1
    fi
    local ZIP_MAGIC=""
    ZIP_MAGIC="$(LC_ALL=C head -c 2 "${ZIP_FILE}" 2>/dev/null || true)"
    if [[ "${ZIP_MAGIC}" != "PK" ]]; then
      err "下载的文件不是有效的 ZIP 压缩包（缺少 PK 文件头，可能被网络代理或登录页拦截）。"
      return 1
    fi

    local ACTUAL_SHA256=""
    if ! ACTUAL_SHA256="$(compute_sha256 "${ZIP_FILE}" "${NODE_BIN}")" || [[ ! "${ACTUAL_SHA256}" =~ ^[0-9a-f]{64}$ ]]; then
      if [[ -n "${EFFECTIVE_SHA256}" ]]; then
        err "无法计算更新包 SHA-256（缺少 node、sha256sum 或 shasum），已拒绝解压覆盖。"
        return 1
      fi
      warn "无法计算更新包 SHA-256（缺少 node、sha256sum 或 shasum）。"
    else
      info "更新包 SHA-256: ${ACTUAL_SHA256}"
      if [[ -n "${EFFECTIVE_SHA256}" ]]; then
        if [[ "${ACTUAL_SHA256}" != "${EFFECTIVE_SHA256}" ]]; then
          err "更新包 SHA-256 校验失败！期望: ${EFFECTIVE_SHA256}，实际: ${ACTUAL_SHA256}（已拒绝解压覆盖）"
          return 1
        fi
        ok "SHA-256 完整性校验通过！"
      fi
    fi

    info "正在解压并校验更新包完整性..."
    if command -v unzip >/dev/null 2>&1; then
      local unzip_rc=0
      unzip -q -o "${ZIP_FILE}" -d "${EXTRACT_DIR}" || unzip_rc=$?
      if [[ "${unzip_rc}" -gt 1 ]]; then
        err "解压更新包失败（unzip 退出码 ${unzip_rc}）。"
        return 1
      fi
    elif command -v python3 >/dev/null 2>&1; then
      python3 -m zipfile -e "${ZIP_FILE}" "${EXTRACT_DIR}"
    else
      err "未找到 unzip 或 python3，无法解压更新包。"
      return 1
    fi

    local PKG_ROOT=""
    if [[ -f "${EXTRACT_DIR}/collector/bin/agy-family-collect.mjs" ]]; then
      PKG_ROOT="${EXTRACT_DIR}"
    else
      local d=""
      for d in "${EXTRACT_DIR}"/*; do
        if [[ -d "${d}" && -f "${d}/collector/bin/agy-family-collect.mjs" ]]; then
          PKG_ROOT="${d}"
          break
        fi
      done
    fi

    if [[ -z "${PKG_ROOT}" ]]; then
      err "压缩包结构无效：未找到 collector/bin/agy-family-collect.mjs。"
      return 1
    fi

    local NEW_PKG_VER
    NEW_PKG_VER="$(read_local_version "${NODE_BIN}" "${PKG_ROOT}/collector")"
    if [[ "${FORCE}" -eq 0 ]]; then
      if [[ "${NEW_PKG_VER}" == "0.0.0" ]]; then
        err "更新包版本无效（v0.0.0），已中止更新。如确认需要强制覆盖请添加 --force。"
        return 1
      fi
      local PKG_CMP
      PKG_CMP="$(compare_semver "${NODE_BIN}" "${NEW_PKG_VER}" "${LOCAL_VER}")"
      if [[ "${PKG_CMP}" == "unknown" ]]; then
        err "无法比对更新包版本（v${NEW_PKG_VER} vs v${LOCAL_VER}），已中止更新。如确认需要强制覆盖请添加 --force。"
        return 1
      fi
      if [[ "${PKG_CMP}" == "-1" ]]; then
        err "检测到降级（本机 v${LOCAL_VER} -> 更新包 v${NEW_PKG_VER}），已拒绝覆盖。如确实需要降级请添加 --force。"
        return 1
      fi
    fi

    info "已校验更新包版本: v${NEW_PKG_VER}（严格保留本机 config.json 与 state.json）"

    COPY_IN_PROGRESS=1
    mkdir -p "${COLLECTOR_DIR}/bin" "${COLLECTOR_DIR}/lib/sinks" "${REPO_ROOT}/scripts"

    local old_nullglob=0
    if shopt -q nullglob; then
      old_nullglob=1
    fi
    shopt -s nullglob

    # Copy non-version files first; copy collector/package.json VERY LAST
    local rel_file=""
    for rel_file in "collector/config.example.json" "README.md"; do
      if [[ -f "${PKG_ROOT}/${rel_file}" ]]; then
        cp -f "${PKG_ROOT}/${rel_file}" "${REPO_ROOT}/${rel_file}"
      fi
    done

    local f=""
    for f in "${PKG_ROOT}/collector/bin/"*.mjs; do
      cp -f "${f}" "${COLLECTOR_DIR}/bin/"
    done
    for f in "${PKG_ROOT}/collector/lib/"*.mjs; do
      cp -f "${f}" "${COLLECTOR_DIR}/lib/"
    done
    if [[ -d "${PKG_ROOT}/collector/lib/sinks" ]]; then
      for f in "${PKG_ROOT}/collector/lib/sinks/"*.mjs; do
        cp -f "${f}" "${COLLECTOR_DIR}/lib/sinks/"
      done
    fi

    # Atomic replace (new inode via tmp + mv -f) so self-updating update-unix.sh never corrupts the open fd
    if [[ -d "${PKG_ROOT}/scripts" ]]; then
      local sf=""
      for sf in "${PKG_ROOT}/scripts/"*; do
        [[ -f "${sf}" ]] || continue
        local base=""
        base="$(basename "${sf}")"
        [[ "${base}" == "pack-client.ps1" ]] && continue
        local dst="${REPO_ROOT}/scripts/${base}"
        local tmp_dst="${dst}.tmp.$$"
        cp -f "${sf}" "${tmp_dst}"
        if [[ "${base}" == *.sh ]]; then
          chmod 755 "${tmp_dst}" 2>/dev/null || true
        fi
        mv -f "${tmp_dst}" "${dst}"
      done
    fi

    local bf=""
    for bf in "${PKG_ROOT}/Windows"*.bat; do
      [[ -f "${bf}" ]] || continue
      cp -f "${bf}" "${REPO_ROOT}/$(basename "${bf}")"
    done

    # Commit version marker LAST
    if [[ -f "${PKG_ROOT}/collector/package.json" ]]; then
      cp -f "${PKG_ROOT}/collector/package.json" "${REPO_ROOT}/collector/package.json"
    fi

    if [[ "${old_nullglob}" -eq 0 ]]; then
      shopt -u nullglob
    fi
    COPY_IN_PROGRESS=0

    ok "文件覆盖完成！你的 config.json 和 state.json 已完整保留。"
  fi

  local AFTER_VER
  AFTER_VER="$(read_local_version "${NODE_BIN}" "${COLLECTOR_DIR}")"
  ok "升级完成：v${LOCAL_VER} -> v${AFTER_VER}"

  prompt_auto_update_toggle "${REPO_ROOT}" "${CONFIG_PATH}" "${NODE_BIN}" "${CHECK_ONLY}" "${SKIP_SYNC}" "${NON_INTERACTIVE}" "${SERVER_RELEASE_URL}" "${USED_CANDIDATE_URL}" "${USED_DOWNLOAD_URL}"

  if [[ "${SKIP_SYNC}" -eq 0 && -n "${NODE_BIN}" ]]; then
    if [[ -f "${CONFIG_PATH}" ]]; then
      echo ""
      info "正在运行更新后自检..."
      "${NODE_BIN}" --no-warnings "${COLLECTOR_DIR}/bin/agy-family-doctor.mjs" --config "${CONFIG_PATH}" || warn "自检返回异常，请检查上方提示。"

      echo ""
      info "正在执行一次快速同步以向看板上报新版本号 (v${AFTER_VER})..."
      if "${NODE_BIN}" --no-warnings "${COLLECTOR_DIR}/bin/agy-family-collect.mjs" --config "${CONFIG_PATH}" --once --jitter 0; then
        ok "同步完成！刷新网页看板后即可看到设备版本已更新为 v${AFTER_VER}。"
      else
        warn "快速同步失败，后台定时任务将在下次触发时自动重试。"
      fi
    else
      warn "尚未配置 collector/config.json，跳过自动同步。"
    fi
  fi
}

main "$@"; exit $?
