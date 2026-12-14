# Antigravity FairShare

面向 Google AI Ultra 20x 家庭组的周期配额占比与双池额度监控看板。按成员份额（如 `5x / 5x / 10x`）划定各自配额，让当前周期内每位组员的共享池消耗占比、个人配额进度与预警/超额状态一目了然，并按重置周期将 `Gemini` 与 `Claude & GPT` 两个共享池分开核算。

本项目不另行估算用量，而是直接只读复用 [`yuhuan-dev/antigravity-usage-monitor`](https://github.com/yuhuan-dev/antigravity-usage-monitor) 的本地 SQLite 账本与官方池校准数据，在此之上完成多人汇总与周期切分。本地采集器为纯 Node.js（0 第三方依赖，仅上传脱敏汇总数值）；后端自托管于 Cloudflare Workers + D1，免费计划即可运行。

---

## ✨ 成品看板与核心功能一览

- **双池独立实时监控**：分别展示共享的 **`Gemini`** 与 **`Claude & GPT`** 池 5 小时 / 周剩余百分比、倒计时与自动周期切换（支持自动检测 Google 福利提前重置 + 管理员手动切分/撤销周期）。
- **按池独立配额占比（绝不混池）**：通过**逆时针交互式甜甜圈图** + **零遮挡明细卡** + **归一化红线子弹图**（`80%` 黄色预警、`100%` 红色超额条纹），按成员份额（如 `5x / 10x / 5x`）精确核对每个人的预算进度。
- **两级权限 & 网页管理后台**：成员只读口令（`viewer`）与管理员口令（`admin`）严格隔离；管理员在网页内点击 **`⚙️ 家庭管理`** 即可一键调配额份额、增删成员、轮换 Token、锁定满池容量及发布采集器更新。
- **多端设备健康 & 一键原地更新**：支持 Windows / macOS / Linux / Google Colab 多设备自动叠加汇总；设备落后版本时自动亮起 **`⬆️ 有新版`** 徽标，成员双击脚本即可保留配置原地升级。

### 主看板全景预览（脱敏示例数据）

![Antigravity 家庭额度看板主界面](docs/assets/dashboard-preview.png)

### 管理员网页端「⚙️ 家庭管理」面板

![家庭管理面板 — 配额份额分配与实时预算预览](docs/assets/admin-modal-preview.png)

---

## 🚀 家庭成员 60 秒上手（下载成品包 → 双击安装）

> **前置准备**：
> 1. 本机已安装 **Node.js >= 22.5 LTS**（[点击前往官网下载](https://nodejs.org/)，安装时一路点“下一步”即可）
> 2. 已安装 Antigravity 与 `usage-monitor` 插件
> 3. 已从管理员处拿到：**家庭看板网址**、**个人专属采集 Token**、**家庭看板口令（只读）**

### Windows 成员（推荐：零命令行，双击完成）

1. **下载成员包**：前往本仓库右侧 **`Releases`** 页面下载最新版 `agy-family-client-vX.Y.Z.zip`（或点击页面右上角 **`Code` → `Download ZIP`**），解压到任意**固定目录**（例如 `D:\Tools\agy-family-quota`，安装后请保留此目录不要删除）。
2. **双击安装**：直接双击根目录的 **`Windows一键安装.bat`**。
3. **按向导 5 步回车（约 30 秒）**：
   - **第 1 步**：粘贴管理员发给你的 **家庭看板网址**（`https://...`）；
   - **第 2 步**：向导会自动扫描本机 `usage-monitor` 账本中的 Google 账号列表，输入家庭组账号序号（或直接回车选 `[1]`）；
   - **第 3 步**：粘贴管理员私发给你的 **个人专属 Token**；
   - **第 4 步**：确认设备名称（默认电脑主机名；如果你同时在公司/家里两台电脑用，用同一把个人 Token，只需把设备名分别填成如 `公司电脑`、`家里笔记本`，后台会自动叠加统计）；
   - **第 5 步**：后台静默自动更新开关（直接回车默认开启，并自动从服务端绑定官方 GitHub 仓库来源；也可输入 `N` 关闭）。
4. **自动完成**：脚本会自动注册**每 10 分钟静默后台任务（零黑框弹窗、支持笔记本电池运行与休眠唤醒补跑）**，执行环境自检，并立即回填本周期历史数据。
5. **查看看板**：在浏览器打开**管理员发给你的家庭看板网址**，输入家庭看板口令即可实时查看！

> **日常维护**：
> - 看到看板提示「⬆️ 有新版」时原地升级（保留配置不重填）：双击根目录 **`Windows一键更新.bat`**（服务端配置 `release_sha256` 后，更新脚本会在解压前强制校验压缩包 SHA-256）
> - 后台静默自动更新一键开关：安装向导第 5 步回车默认开启（管理后台生成的 `config.json` 亦默认开启并自动绑定仓库）；已安装成员无需手改 `config.json`，双击运行 **`Windows一键更新.bat`**（macOS / Linux 运行 `./scripts/update-unix.sh`）按提示敲回车即可一键开启或关闭，并自动从 `/api/v1/health` 绑定 GitHub 仓库来源。管理员在后台填写 `release_download_url` 与 `release_sha256` 后，定时任务会在同步成功后自动校验 SHA-256 并静默升级（自动跳过 Git 克隆目录，失败后冷却 6 小时）
> - 随时排查状态 / 验证隐私数据：双击根目录 **`Windows一键自检.bat`**
> - 随时停止并移除定时任务：双击根目录 **`Windows一键卸载.bat`**
> - *（如果管理员已经发给你现成的 `config.json`，直接放进 `collector\config.json` 再双击安装，会自动跳过向导直接完成。）*

### macOS 成员（`launchd` 后台静默同步）

```bash
# 在解压后的目录打开终端运行：
chmod +x scripts/*.sh
./scripts/install-macos.sh
```

脚本同样会自动启动 5 步交互式配置向导（看板网址 → 扫描本机账号 → 粘贴 Token → 确认设备名 → 后台自动更新开关），注册 `launchd` 每 10 分钟静默任务并完成首次回填。一键更新与开关自动更新运行 `./scripts/update-unix.sh`，卸载运行 `./scripts/uninstall-macos.sh`。

### Linux 成员（`systemd --user` / `crontab` 自动适配）

```bash
chmod +x scripts/*.sh
./scripts/install-linux.sh
```

优先注册 `systemd --user` 定时器，无 systemd 环境（如 WSL / 容器）自动回退到用户 `crontab`。一键更新运行 `./scripts/update-unix.sh`，卸载运行 `./scripts/uninstall-linux.sh`。

---

## 🔒 安全与隐私透明说明

本仓库完全开源，采集器 (`collector/`) 仅使用 Node.js 标准库（`node:sqlite`、`node:fs`、`node:crypto`、`node:http`），**没有任何第三方 npm 依赖，无任何混淆或闭源二进制**，所有成员均可直接阅读源码并随时验证。

### 1. 本机仅以「只读」方式访问的精确文件

采集器绝不修改 Antigravity 宿主、`usage-monitor` 插件或任何项目文件，仅只读解析以下本地账本文件：

| 本地文件 | 访问模式 | 用途说明 |
| :--- | :--- | :--- |
| `~/.gemini/antigravity/sidecar_data/usage-monitor/panel/data/trajectory_store.sqlite` | **只读 (`readOnly: true`)** | 按 `allowedAccounts` 白名单过滤家庭账号的调用步数，按 UTC+8 小时聚合 Token 与调用次数；**个人非家庭账号记录直接忽略丢弃** |
| `~/.gemini/antigravity/sidecar_data/usage-monitor/panel/data/account_quota_history.json` | **只读** | 提取家庭账号的 Gemini 与 Claude/GPT 池 5 小时 / 周剩余百分比、重置时间及近 24h 拐点 |
| `~/.gemini/antigravity/sidecar_data/usage-monitor/panel/data/cli-status-snapshot.json` | **只读** | 提取已校准的满池容量估算（仅取 `1×` 基准模型）及各模型系列的扣额倍率（仅提取数值与标准模型系列键） |
| `pricing-catalog.json` / `remote_pricing_cache.json` | **只读** | 在本地按公开 API 单价换算参考 USD 费用与缓存节省金额 |

### 2. 上传到云端的精确 JSON 字段清单

每次同步仅向 `POST /api/v1/ingest` 发送纯数值统计与配额百分比：

- **`device`**：本机随机生成的 `device_id`（如 `win-a1b2c3d4`）、你自定义的 `device_label`、系统类型（`win32` / `darwin` / `linux`）、采集器版本与同步状态。
- **`sync_window`**：本次上报的起止时间窗口（`Asia/Shanghai` UTC+8）。
- **`hourly[]`**：按小时分桶的纯数字汇总及分模型统计：
  - `bucket_hour` / `bucket_start_ms` / `report_date`
  - `model_id` / `model_short` / `pool_key`（`gemini` 或 `claude_gpt`）
  - `calls`、`sessions`（仅数量）、`input_tokens`、`cache_read_tokens`、`output_tokens`、`thinking_tokens`、`total_tokens`、`cost_usd`、`saved_cost_usd`
- **`quota_snapshot`**：`gemini` / `claude_gpt` 配额池的 `remaining_5h_pct`、`reset_5h_ms`、`remaining_weekly_pct`、`reset_weekly_ms` 以及近 24h 趋势点 `[timestamp_ms, rem_5h_pct, rem_weekly_pct]`。

### 3. 硬性隐私红线（绝不上传）

采集器在发包前内置强校验门禁 `assertNoPiiLeak`（详见 [`collector/lib/aggregator.mjs`](collector/lib/aggregator.mjs)），一旦检测到任何违规字段或模式会**直接阻断网络请求**：

- ❌ **绝不上传**任何提示词（Prompt）、模型回复内容或代码片段
- ❌ **绝不上传**任何本地文件路径、项目工作区路径或操作系统用户名
- ❌ **绝不上传**任何对话会话 ID（`cascade_id`）
- ❌ **绝不上传**原始 Gmail 邮箱地址（云端通过你的个人 Bearer Token SHA-256 哈希识别成员，且校验门禁会主动拦截任何 `@` 邮箱字符串）

### 4. 任何成员 3 秒自助验证

- **方式 A（Windows 一键验证）**：双击根目录 **`Windows一键自检.bat`**，查看只读自检与 `Dry-run payload ready & PII-clean` 结果。
- **方式 B（离线逐字审查完整 JSON）**：在仓库根目录运行以下命令，**完全不联网**，直接在终端查看即将上传的完整 JSON 报文：

```bash
node collector/bin/agy-family-collect.mjs --once --dry-run --json
```

---

## ☁️ Google Colab 成员接入（双模式）

请先在 Colab 左侧 **🔑 密钥（Secrets）** 中配置 `AGY_FAMILY_TOKEN` 与 `AGY_FAMILY_ACCOUNTS`（切勿把 Token 明文写进 Notebook 或 Google Drive）：

```python
import os
from google.colab import drive, userdata

# 模式 A（推荐）：挂载 Drive 持久化 ~/.gemini 并缓存便携版 Node 22
drive.mount('/content/drive')

# 替换为管理员提供的实际家庭看板地址
os.environ['AGY_FAMILY_ENDPOINT'] = 'https://<你的自定义域名>'
os.environ['AGY_FAMILY_TOKEN'] = userdata.get('AGY_FAMILY_TOKEN')
os.environ['AGY_FAMILY_ACCOUNTS'] = userdata.get('AGY_FAMILY_ACCOUNTS')
os.environ['AGY_FAMILY_DEVICE_LABEL'] = 'Colab (Drive)'

# 自动安装便携版 Node 22 并启动每 10 分钟后台守护同步
!bash /content/agy-family-quota/scripts/colab-setup.sh --daemon --interval 600
```

- **不想挂载 Drive？** 直接省略 `drive.mount` 并加上 `--ephemeral` 参数，每次容器启动自动分配独立 `device_id`（`colab-YYYYMMDD-xxxxxx`），后端非破坏性累加且看板自动折叠展示。
- **断开 Colab 前手动刷一次**：`!bash /content/agy-family-quota/scripts/colab-setup.sh --once`

---

## 🛠️ 管理员 5 分钟自建部署（Cloudflare Workers + D1）

如需为自己的家庭组部署一套独立实例（Cloudflare 免费计划 `$0` 即可支撑全家全天候使用；完整说明见 [`docs/member-setup.md`](docs/member-setup.md)）：

```bash
cd backends/cloudflare-worker
npm install
npx wrangler login

# 1. 复制配置模板并创建 D1 数据库
cp wrangler.example.toml wrangler.toml
npx wrangler d1 create agy-family-quota-db
# 将返回的 database_id 填入 wrangler.toml，并将 routes 中的域名改为您自己的自定义域名

# 2. 初始化远程 D1 表结构与初始周期种子
npm run db:migrate:remote

# 3. 写入只读成员口令、管理员口令与 Cookie 签名密钥（均存储在 Cloudflare Secrets）
node scripts/manage-members.mjs viewer-token
npx wrangler secret put FAMILY_VIEWER_TOKEN   # 发给全体组员（只读看数据）
npx wrangler secret put FAMILY_ADMIN_TOKEN    # 仅管理员保留（解锁「⚙️ 家庭管理」）
npx wrangler secret put SESSION_SIGNING_SECRET # 推荐：独立的高强度随机签名密钥

# 4. 一键部署 Worker 与静态家庭看板
npm run deploy
```

部署完成后：
1. 打开 `https://<你的自定义域名>`，用 **管理员口令** 登录，点击右上角 **`⚙️ 家庭管理`**：
   - 在 **「成员与 Token」** 直接新建成员并复制每人专属 Token（或命令行用 `manage-members.mjs create`）；
   - 在 **「配额份额」** 为成员分配 `5x / 10x / 20x` 权重；
   - 在 **「满池容量」** 推荐手动锁死 Ultra 20x 基准（`Gemini: 600 / 2400`，`Claude & GPT: 24 / 48`），避免多人并发时单机自动校准偏低；
   - 在 **「周期与起算」** 设置统计起算时间，并在 **「系统设置」** 填入 GitHub Releases 链接与打包产物输出的 `SHA-256` 校验值，成员即可通过 `Windows一键更新.bat` / `scripts/update-unix.sh` 或可选 `autoUpdate` 安全升级。
2. 如需给成员打包不含后端源码的纯净客户端 ZIP（同时自动生成 `.zip.sha256` 校验文件），在仓库根目录运行：
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\pack-client.ps1 -Version v1.4.1
   ```

---

## 🏗️ 系统架构与仓库结构

```text
成员设备 (Windows / macOS / Linux / Google Colab)
  └── usage-monitor sidecar_data (严格只读)
        ├── trajectory_store.sqlite      --> 按家庭邮箱白名单聚合 UTC+8 小时级用量与模型明细
        ├── pricing-catalog.json         --> 本地估算公开 API 费用 (USD) 与缓存节省
        ├── account_quota_history.json   --> Gemini & Claude/GPT 5h / 周剩余 % 与拐点
        └── cli-status-snapshot.json     --> 1x 基准满池容量校准与模型扣额倍率
              │
              ▼ HTTPS POST /api/v1/ingest (每成员独立 Bearer Token + PII 门禁)
Cloudflare Worker + D1 (https://<你的自定义域名>)
  ├── Bearer Token 哈希反查 member_id（成员隔离）
  ├── 按 (bucket_start_ms, member_id, device_id) 幂等写入多设备叠加数据
  ├── 自动状态机检测周重置 / Google 福利提前重置，支持看板手动切分周期
  └── 静态单页家庭看板（viewer / admin 两级口令 + HttpOnly 签名 Cookie）
```

```text
.
├── Windows一键安装.bat                    # Windows 成员双击安装入口（纯 ASCII 转发）
├── Windows一键更新.bat                    # Windows 成员双击原地升级入口（纯 ASCII 转发）
├── Windows一键自检.bat                    # Windows 成员双击只读自检与隐私校验入口
├── Windows一键卸载.bat                    # Windows 成员双击卸载计划任务入口
├── README.md                              # 项目说明、界面预览与快速上手
├── docs/
│   ├── assets/                            # README 界面预览截图（脱敏模拟数据渲染）
│   ├── member-setup.md                    # 完整成员接入、多设备、Colab 与管理员运维手册
│   └── protocol-v1.md                     # v1 数据提取、HTTP API 与周期重置协议规范
├── collector/                             # 本地采集器（纯 Node >= 22.5 ESM，0 npm 依赖）
│   ├── bin/
│   │   ├── agy-family-collect.mjs         # 单次 / 守护 / 回填 / --dry-run 入口
│   │   └── agy-family-doctor.mjs          # 环境自检、本机账号发现与 PII 校验
│   ├── lib/                               # SQLite 只读适配器、定价、PII 门禁、代理客户端
│   ├── config.example.json                # 成员配置模板
│   └── test/                              # node:test 单元测试套件
├── backends/
│   └── cloudflare-worker/                 # Cloudflare Worker + D1 后端与响应式看板
│       ├── schema.sql                     # D1 表结构与初始周期种子
│       ├── migrations/                    # 线上 D1 增量迁移脚本
│       ├── wrangler.example.toml          # Cloudflare Worker / D1 部署配置模板
│       ├── src/                           # Ingest / Auth / Dashboard / Admin / Cycles API
│       ├── public/                        # 家庭看板静态单页应用（零 CDN）
│       └── scripts/manage-members.mjs     # 成员创建、令牌轮换与停用脚本
└── scripts/                               # 跨平台安装 / 更新 / 打包 / 自检 / 卸载 / Colab 脚本
    ├── install-windows.ps1                # Windows 5 步交互式向导 + 无黑框计划任务安装
    ├── update-windows.ps1                 # Windows 一键原地升级（保留 config.json / state.json）
    ├── doctor-windows.ps1                 # Windows 只读自检脚本
    ├── uninstall-windows.ps1              # Windows 计划任务卸载脚本
    ├── pack-client.ps1                    # 管理员打包纯成员端 Release ZIP 脚本
    ├── install-macos.sh                   # macOS 交互式向导 + LaunchAgent 安装
    ├── uninstall-macos.sh                 # macOS 卸载脚本
    ├── install-linux.sh                   # Linux 交互式向导 + systemd/cron 安装
    ├── uninstall-linux.sh                 # Linux 卸载脚本
    ├── update-unix.sh                     # macOS / Linux 一键原地升级脚本
    └── colab-setup.sh                     # Google Colab Drive / Ephemeral 双模式脚本
```
