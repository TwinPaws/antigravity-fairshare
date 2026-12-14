# Antigravity 家庭组额度监控 — 部署与成员接入指南

> **线上看板地址**：由家庭组管理员部署并提供（示例：`https://<你的自定义域名>`）  
> **默认起算时间**：可在管理员看板「⚙️ 家庭管理 → 周期与起算」自由设定（北京时间 UTC+8）  
> **运行要求**：Node.js `>= 22.5.0`（使用内置 `node:sqlite`，采集器零 npm 依赖）

---

## 一、家庭成员 60 秒接入指南（Windows / macOS / Linux / Colab）

### 方式 1：Windows 双击一键安装（推荐，零命令行）

1. 确保本机已安装 **Node.js >= 22.5 LTS**（[https://nodejs.org/](https://nodejs.org/)）。
2. 前往 GitHub Releases 下载成员成品包 `agy-family-client-vX.Y.Z.zip`（或下载仓库 ZIP）并解压到固定目录（安装后请不要删除该目录）。
3. 直接双击根目录的 **`Windows一键安装.bat`**。
4. 若 `collector\config.json` 尚不存在，脚本会自动进入 **5 步交互式向导**：
   - **步骤 1**：粘贴管理员发给你的 **家庭看板网址**（`https://...`）。
   - **步骤 2**：自动调用 `agy-family-doctor.mjs --show-accounts --offline --json` 扫描本机 `usage-monitor` 中的 Google 账号，显示编号列表（如 `[1] your-family@gmail.com`），直接回车或输入序号即可（若本机尚未产生账本，可直接手输邮箱）。
   - **步骤 3**：粘贴管理员私发给你的个人 `Token`。
   - **步骤 4**：确认设备名称（默认为当前电脑主机名；如同时在公司电脑、家里笔记本两台设备使用，请起不同的名字以便看板区分，后端会自动叠加两台设备的用量）。
   - **步骤 5**：后台静默自动更新开关（直接回车默认开启，并自动从服务端 `/api/v1/health` 绑定 GitHub 仓库来源；也可输入 `N` 关闭）。
5. 向导会自动生成 `collector\config.json`，注册无黑框闪烁的静默计划任务（每 **10 分钟**运行一次，支持电池运行与唤醒补跑），运行环境自检，并立即按配置的起算日期回填历史数据。

**Windows 常用双击入口**：
- **`Windows一键安装.bat`**：首次安装或更新定时任务
- **`Windows一键更新.bat`**：自动检查云端最新版并原地升级采集器（自动兼容 Git 克隆与 ZIP 解压版，严格保留 `collector\config.json` 与 `state.json`，升级后自动自检并同步新版本号到看板），并可按提示敲回车一键开启或关闭后台静默自动更新（无需手改 `config.json`）
- **`Windows一键自检.bat`**：只读检查 Node、计划任务状态、账本白名单、网络连通性与隐私安全校验（不修改任何系统设置）
- **`Windows一键卸载.bat`**：停止并移除计划任务与 VBScript 启动器（默认保留 `collector\config.json`，绝不触碰 `usage-monitor` 数据）

> **高级 / 命令行方式（同样 100% 兼容）**：
> ```powershell
> # 方式 A：已将管理员下发的 config.json 放入 collector\config.json
> powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-windows.ps1
>
> # 方式 B：直接通过参数非交互生成 config.json 并安装（-Endpoint 仅允许 https:// 或本机 loopback）
> powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-windows.ps1 `
>   -Endpoint "https://quota.your-domain.com" `
>   -Token "你的采集令牌" `
>   -Accounts "your-family-email@gmail.com" `
>   -DeviceLabel "Office-Win"
>
> # 卸载（如需同时删除 collector\config.json 可加 -RemoveConfig）
> powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\uninstall-windows.ps1
> ```

---

### 方式 2：macOS（`launchd` LaunchAgent）

在仓库根目录终端运行：

```bash
chmod +x scripts/*.sh

# 交互式一键向导（若 collector/config.json 已存在则直接使用）
./scripts/install-macos.sh

# 或直接通过参数非交互生成配置并安装（--endpoint 仅允许 https:// 或本机 loopback）
./scripts/install-macos.sh \
  --endpoint "https://quota.your-domain.com" \
  --token "你的采集令牌" \
  --accounts "your-family-email@gmail.com" \
  --device-label "MacBook-Pro"
```

- 自动解析 `node` 绝对路径并写入 `~/Library/LaunchAgents/io.agy-family.quota-monitor.plist`（每 600 秒静默执行）
- `collector/config.json` 自动以 `0600` 权限保存
- 日志位置：`~/Library/Logs/agy-family-quota/`
- 一键更新：`./scripts/update-unix.sh`（原地更新且保留 `collector/config.json` 与 `state.json`，并可按提示敲回车一键开启或关闭后台静默自动更新）
- 卸载：`./scripts/uninstall-macos.sh`（加 `--remove-config` 可同时删除 `collector/config.json`）

---

### 方式 3：Linux（`systemd --user` + `crontab` 自动回退）

在仓库根目录终端运行：

```bash
chmod +x scripts/*.sh

# 交互式一键向导（若 collector/config.json 已存在则直接使用）
./scripts/install-linux.sh

# 或直接通过参数非交互生成配置并安装（--endpoint 仅允许 https:// 或本机 loopback）
./scripts/install-linux.sh \
  --endpoint "https://quota.your-domain.com" \
  --token "你的采集令牌" \
  --accounts "your-family-email@gmail.com" \
  --device-label "Ubuntu-Dev"
```

- 优先安装 `~/.config/systemd/user/agy-family-quota.{service,timer}`（每 10 分钟 + 30s 随机抖动）
- 若环境无可用的 `systemd --user`（如 WSL / 无桌面容器），自动回退到当前用户 `crontab`
- 一键更新：`./scripts/update-unix.sh`（原地更新且保留 `collector/config.json` 与 `state.json`，并可按提示敲回车一键开启或关闭后台静默自动更新）
- 卸载：`./scripts/uninstall-linux.sh`（加 `--remove-config` 可同时删除 `collector/config.json`）

---

### 方式 4：Google Colab（Ubuntu 22.04 / 24.04 双模式）

> **安全提醒**：请务必在 Colab 左侧边栏的 **🔑 密钥（Secrets）** 中添加 `AGY_FAMILY_TOKEN` 与 `AGY_FAMILY_ACCOUNTS`，**切勿**把令牌明文写进 Notebook 单元格或保存到 Google Drive！

#### 模式 A：Google Drive 持久化模式（推荐）

挂载 Drive 后，脚本会自动把 `~/.gemini` 软链接到 `/content/drive/MyDrive/agy-colab/.gemini`，并在 Drive 缓存便携版 Node 22 LTS（下次重启 Colab 秒级启动），读取 SQLite 时自动复制到 `/tmp` 避免 FUSE 锁冲突：

```python
import os
from google.colab import drive, userdata

# 1. 挂载 Google Drive
drive.mount('/content/drive')

# 2. 从 Colab Secrets 安全注入环境变量（不落盘；将地址替换为管理员提供的实际网址）
os.environ['AGY_FAMILY_ENDPOINT'] = 'https://<你的自定义域名>'
os.environ['AGY_FAMILY_TOKEN'] = userdata.get('AGY_FAMILY_TOKEN')
os.environ['AGY_FAMILY_ACCOUNTS'] = userdata.get('AGY_FAMILY_ACCOUNTS')
os.environ['AGY_FAMILY_DEVICE_LABEL'] = 'Colab (Drive)'

# 3. 一键初始化 Node 22、~/.gemini 软链接并启动后台每 10 分钟守护同步
!bash /content/agy-family-quota/scripts/colab-setup.sh --daemon --interval 600
```

#### 模式 B：无 Drive 临时容器模式（`--ephemeral`）

不想挂载 Drive 时使用。每次容器重启会自动生成唯一 `device_id`（`colab-YYYYMMDD-xxxxxx`），后端非破坏性合并历史小时桶，绝不覆盖旧容器数据，且看板会自动折叠显示为单条「Colab 临时容器」记录：

```python
import os
from google.colab import userdata

os.environ['AGY_FAMILY_ENDPOINT'] = 'https://<你的自定义域名>'
os.environ['AGY_FAMILY_TOKEN'] = userdata.get('AGY_FAMILY_TOKEN')
os.environ['AGY_FAMILY_ACCOUNTS'] = userdata.get('AGY_FAMILY_ACCOUNTS')

!bash /content/agy-family-quota/scripts/colab-setup.sh --ephemeral --daemon --interval 600
```

#### Colab 结束会话前手动立即刷新（强烈推荐）

在关闭或断开 Colab Runtime 前执行一次立即上报，确保最后几分钟的用量不丢失：

```bash
!bash /content/agy-family-quota/scripts/colab-setup.sh --once
```

常用 Colab 辅助命令：
- 自检：`!bash /content/agy-family-quota/scripts/colab-setup.sh --doctor`
- 查看后台日志：`!tail -n 30 /tmp/agy-family-collector.log`
- 停止后台守护：`!bash /content/agy-family-quota/scripts/colab-setup.sh --stop`

---

## 二、隐私与安全验证

采集器严格只读本地 `trajectory_store.sqlite`、`account_quota_history.json`、`cli-status-snapshot.json` 和定价表，仅上传按小时分桶的纯数值统计、模型 ID、模型扣额倍率、已校准池容量估算与官方配额池剩余百分比；**绝不上传提示词、代码、文件路径、会话 ID 或原始 Gmail 邮箱**。

任何成员都可以随时离线核对即将上传的精确 JSON 内容（完全不发网络请求）：

```bash
# 查看环境自检与本机账号匹配状态
node collector/bin/agy-family-doctor.mjs --show-accounts

# 离线演练并逐字打印即将上传的完整 JSON 报文
node collector/bin/agy-family-collect.mjs --once --dry-run --json
```

---

## 三、管理员 5 分钟部署指南（Cloudflare Workers + D1）

以下操作仅需家庭组管理员在本地执行一次，即可上线后端 API 与单页家庭看板。

### 1. 安装依赖并登录 Cloudflare

```bash
cd backends/cloudflare-worker
npm install
npx wrangler login
```

### 2. 复制模板、创建 D1 数据库并初始化表结构

```bash
cp wrangler.example.toml wrangler.toml
npx wrangler d1 create agy-family-quota-db
```

将终端返回的 `database_id`（UUID）填入本地 [`backends/cloudflare-worker/wrangler.toml`](../backends/cloudflare-worker/wrangler.toml)（该文件已在 `.gitignore` 中忽略，请勿提交到公开仓库），并按需更新 `routes` 中的自定义域名，然后执行远程建表与 20x 初始周期种子写入：

```bash
npm run db:migrate:remote
```

> 提示：本地联调可执行 `npm run db:migrate:local && npm run dev`（监听 `http://127.0.0.1:8787`）。

### 3. 设置家庭看板口令与会话签名密钥

先生成高强度随机口令，再写入 Cloudflare Secrets（推荐同时设置独立的 `SESSION_SIGNING_SECRET` 用于 Cookie HMAC 签名；线上所有成员端点均应使用 `https://`，非本机明文 `http://` 会被安装器拒绝并触发采集器告警）：

```bash
node scripts/manage-members.mjs viewer-token
npx wrangler secret put FAMILY_VIEWER_TOKEN
npx wrangler secret put FAMILY_ADMIN_TOKEN
# 推荐：设置独立的 Cookie 签名密钥（防止与口令耦合）
npx wrangler secret put SESSION_SIGNING_SECRET
```

### 4. 初始化 3 位家庭成员与独立采集令牌

每位成员使用独立的采集 `Bearer Token`（服务端仅存 SHA-256 哈希，且严格按令牌反查 `member_id`）。为 3 位成员分别执行：

```bash
node scripts/manage-members.mjs create --id member1 --name "成员一" --color "#2563eb" --email "member1@gmail.com" --apply --remote
node scripts/manage-members.mjs create --id member2 --name "成员二" --color "#7c3aed" --email "member2@gmail.com" --apply --remote
node scripts/manage-members.mjs create --id member3 --name "成员三" --color "#0d9488" --email "member3@gmail.com" --apply --remote
```

每次执行都会直接写入远程 D1，并打印出可直接发给对应成员的 Token 与 `config.json` 模板（令牌仅显示一次，请妥善私信发给对应成员）。

常用维护命令：

```bash
# 查看已注册成员
node scripts/manage-members.mjs list --remote

# 令牌泄露时立即轮换（旧令牌即时失效）
node scripts/manage-members.mjs rotate --id member2 --apply --remote

# 临时停用某成员上报
node scripts/manage-members.mjs deactivate --id member2 --apply --remote
```

### 5. 部署上线

```bash
npm run deploy
```

验证健康接口返回 `"ok": true`：

```bash
curl https://<你的自定义域名>/api/v1/health
```

**分发给家庭成员的清单**：
1. GitHub Releases 成员包链接（成员下载解压后双击 `Windows一键安装.bat` 或运行对应平台安装脚本即可）。
2. 该成员专属的个人采集 `Token`（也可直接附带在「⚙️ 家庭管理」生成好的 `config.json`）。
3. 管理员自己的看板访问地址 `https://<你的自定义域名>` 与只读家庭看板口令（`FAMILY_VIEWER_TOKEN`，切勿将管理员口令 `FAMILY_ADMIN_TOKEN` 发给普通成员）。

### 6. 发布采集器更新包与配置 SHA-256 校验

管理员发布新版采集器时，在仓库根目录运行打包脚本生成成员端 ZIP 与 `.sha256` 校验文件：

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\scripts\pack-client.ps1 -Version v1.4.1
```

脚本会在输出目录同时生成 `agy-family-client-v1.4.1.zip` 与 `agy-family-client-v1.4.1.zip.sha256`，并在终端打印 `[ OK ] SHA-256: <64位十六进制>`。完成 GitHub Release 上传后，用管理员口令登录看板，打开 **「⚙️ 家庭管理 → 系统设置」**：

1. **最新采集器版本号**：填写新版本号（如 `1.4.1`）。
2. **更新包 / Release 下载链接**：填写 GitHub Release 页面链接或 `.zip` 直链（仅支持 `https://`）。
3. **更新包 SHA-256 校验值**：粘贴打包脚本输出的 64 位十六进制 SHA-256（支持直接粘贴带 `sha256:` 前缀的字符串；留空则不强制校验，但客户端后台静默自动更新必须填写该项才会生效）。

保存后，成员运行 `Windows一键更新.bat` 或 `./scripts/update-unix.sh` 时会自动读取服务端 `release_sha256`，在解压覆盖前校验压缩包完整性；若校验不匹配立即中止且不会改动现有文件。

---

## 四、常用运维与排查

### 1. 手动回填指定日期起的历史数据

正常定时任务每次同步最近 7 天滚动窗口（幂等覆盖，不会重复计算）。如需手动从家庭组激活日期起全量回填（将 `YYYY-MM-DD` 替换为你的起算日期）：

```bash
node collector/bin/agy-family-collect.mjs --once --since YYYY-MM-DD --jitter 0
```

若只想本地演练查看待上报摘要（不发网络请求）：

```bash
node collector/bin/agy-family-collect.mjs --once --dry-run --since YYYY-MM-DD
```

### 2. 多设备使用同一家庭成员账号

如果你同时在公司电脑、家里台式机、笔记本或 Colab 使用 Antigravity，可以复用同一个个人 `Token` 和 `allowedAccounts`，只需在安装向导中把每台设备的名称填成易于区分的名字（如 `公司电脑`、`家里笔记本`）。每台设备会自动生成独立的 `device_id`，后端按 `(bucket_start_ms, member_id, device_id)` 自动叠加汇总，绝不会互相覆盖。

### 3. 遇到代理网络或连接超时

采集器默认按以下顺序自动发现代理：`config.json` 中的 `proxy` → 环境变量 `HTTPS_PROXY` → Windows 系统代理（注册表 WinINET）/ macOS 系统代理（`scutil --proxy`）。如需显式指定本地代理，可在 `collector/config.json` 中设置：

```json
"proxy": "http://127.0.0.1:7890"
```

### 4. 遇到 Google 提前发福利重置周额度

- 后端已内置自动检测状态机，检测到周剩余百分比异常回满时会自动切分新周期，并在看板额度卡片上标出 **🎉 福利提前重置**。
- 如果希望立刻手动切分新周期，或需要撤销一次误判重置，直接点击看板右上角的 **「手动新开周期」** 按钮即可实时生效，无需任何成员重新同步。

### 5. 更新包校验与后台静默自动更新

- **手动更新指定校验值或锁定仓库**：
  ```powershell
  # Windows
  pwsh -NoProfile -ExecutionPolicy Bypass -File .\scripts\update-windows.ps1 `
    -AllowedRepo "owner/repo" `
    -ExpectedSha256 "<64位十六进制SHA-256>"
  ```
  ```bash
  # macOS / Linux
  ./scripts/update-unix.sh \
    --allowed-repo "owner/repo" \
    --expected-sha256 "<64位十六进制SHA-256>"
  ```
- **开启或关闭后台静默自动更新（无需手改 `config.json`）**：
  - **首次安装**：三平台安装向导第 5 步直接回车即可默认开启，并自动绑定 GitHub 仓库来源；管理员在网页后台生成的成员 `config.json` 同样默认包含 `"autoUpdate": true` 并自动从服务端 `release_download_url` 绑定 `autoUpdateRepo`。
  - **已安装成员一键切换**：直接双击运行 `Windows一键更新.bat`（macOS / Linux 运行 `./scripts/update-unix.sh`），按提示敲回车即可一键开启或关闭后台静默自动更新（已开启时直接回车默认保持开启，防止误触关闭），并自动从 `/api/v1/health` 绑定仓库来源。
  - 对应 `collector/config.json` 字段参考（如需手动调整）：
    ```json
    "autoUpdate": true,
    "autoUpdateRepo": "owner/repo"
    ```
  - 仅在管理员已在看板「系统设置」同时配置有效 `https://` `release_download_url` 与合法 64 位 `release_sha256` 时才会触发。
  - 自动跳过包含 `.git` 的开发克隆目录，避免覆盖本地代码；如单次升级失败会记录到 `collector/state.json` 并冷却 6 小时，且不影响正常的用量同步。
  - 临时禁用可通过命令行传入 `--no-auto-update` 或设置环境变量 `AGY_FAMILY_AUTO_UPDATE=0`。
