# xiangchu-agent Linux 部署、原子热升级与独立远程浏览器运维手册

> 适用环境：Linux（Debian / Ubuntu / Rocky 等支持 systemd 与 Node.js >= 24 的主机）
> 核心原则：**代码与数据物理隔离、纯本机 CLI 原地原子热升级（绝不暴露 HTTP 升级接口）、失败秒级自动回滚、浏览器容器与主进程完全解耦。**

---

## 一、标准双槽位目录架构（`/opt/xiangchu-agent`）

```text
/opt/xiangchu-agent/
├── shared/                     # 永久保留：所有配置、密钥、数据库、语音、电子书与私有工作区
│   ├── .env                    # 密钥环境变量（chmod 600）
│   ├── config/                 # runtime.json / agent.config.mjs / host-manual.md / stickers/ 等
│   ├── data/                   # agent.sqlite、memory.sqlite（内嵌 xiangchu-mem）、webchat.token（0600）、audio/、books/ 等
│   └── workspace/              # 私有三件套（日记、本子、剪贴本、presence.json 等）
├── releases/                   # 历史代码版本槽位（默认自动保留最近 3 个）
│   ├── 0.1.0/                  # 内部 config / data / .env 均软链指向 ../../shared/*
│   └── 0.1.1/
├── current -> releases/0.1.1   # 原子软链接，systemd WorkingDirectory 始终指向此处
└── logs/
    ├── upgrade.log             # 升级与回滚黑匣子日志（含完整异常与回滚堆栈）
    └── upgrade-state.json      # 最近一次升级/回滚结构化摘要（供 GET /api/health 只读展示）
```

---

## 二、首次上线部署步骤

### 1. 环境准备（Node.js >= 24 + 专用运行用户 `xiangchu`）
```bash
node -v   # 确认 >= v24.0.0（原生支持 node:sqlite，零第三方数据库编译依赖）

# 创建低权限专用运行用户与双槽位目录
sudo useradd --system --create-home --shell /usr/sbin/nologin xiangchu || true
sudo mkdir -p /opt/xiangchu-agent/{shared/config,shared/data,shared/workspace,releases,logs}
sudo chown -R xiangchu:xiangchu /opt/xiangchu-agent
```

### 2. 放置配置与密钥（物理隔离在 `shared/`）
```bash
# 将发布包中的 config/ 与 .env.example 复制到 shared/
sudo cp -a /path/to/xiangchu-agent/config/* /opt/xiangchu-agent/shared/config/
sudo cp /path/to/xiangchu-agent/.env.example /opt/xiangchu-agent/shared/.env

# 首次部署可从模板生成真实 runtime.json（缺失时宿主也会自动回退读取 runtime.json.example）
sudo cp /opt/xiangchu-agent/shared/config/runtime.json.example /opt/xiangchu-agent/shared/config/runtime.json

# 按需复制自定义人设与少样本/世界书（可选）
sudo cp /opt/xiangchu-agent/shared/config/persona-core.sample.md /opt/xiangchu-agent/shared/config/persona-core.md

# 编辑密钥与运行期参数（试跑期建议保持 sharedWorkspaceReadOnly: true 与 wakeLoop.enabled: false）
sudo nano /opt/xiangchu-agent/shared/.env
sudo nano /opt/xiangchu-agent/shared/config/runtime.json

# 收紧权限（严禁其他用户读取密钥）
sudo chown -R xiangchu:xiangchu /opt/xiangchu-agent/shared
sudo chmod 600 /opt/xiangchu-agent/shared/.env
```

### 3. 安装首个版本槽位并安装 systemd 服务
```bash
# 方式 A：使用自带升级器完成首次落槽（跳过 systemctl 重启，先建槽位与 current 软链）
# 注意：首次安装尚无 previousRelease，若第 4 关健康探测失败并出现 rollback_failed 属预期现象（因为尚未安装/启动 systemd 服务）
sudo -u xiangchu node /path/to/xiangchu-agent/tools/upgrade.mjs \
  --base-dir /opt/xiangchu-agent \
  --package /tmp/xiangchu-agent-v0.1.0.tar.gz \
  --restart-cmd "true" \
  --health-timeout-ms 500 || true

# 安装 systemd 单元（如宿主机 node 不在默认 PATH，可修改单元内 ExecStart 路径）
sudo cp /opt/xiangchu-agent/current/deploy/xiangchu-agent.service /etc/systemd/system/xiangchu-agent.service
sudo systemctl daemon-reload
sudo systemctl enable --now xiangchu-agent

# 上机前/启动后体检与存活探针（/healthz 零泄露极简探针；/api/health 需携带 Bearer Token）
sudo -u xiangchu node /opt/xiangchu-agent/current/tools/doctor.mjs --project-root /opt/xiangchu-agent/current
sudo systemctl status xiangchu-agent
curl -s http://127.0.0.1:18090/healthz
TOKEN=$(cat /opt/xiangchu-agent/shared/data/webchat.token)
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:18090/api/health | jq .
```

### 4. 正式启用飞书与自唤醒前的切换清单（Pre-Feishu Cutover Checklist）
> 试跑期建议保持 `FEISHU_ENABLED=false`、`privateWorkspace.sharedWorkspaceReadOnly=true`、`wakeLoop.enabled=false`，先在 WebChat 验证通过。

正式启用飞书接管前，请依次确认以下检查，避免多实例同时连接同一飞书应用或重复发消息：
1. **确认无同应用残留进程**：确认没有其他旧宿主进程或定时看门狗脚本仍在消费同一飞书机器人事件；
2. **如需导入历史「没说完的话」JSON**（幂等去重）：
   ```bash
   sudo -u xiangchu node /opt/xiangchu-agent/current/tools/import-lingering-notes.mjs \
     --file /opt/xiangchu-agent/shared/workspace/lingering-notes.json \
     --db /opt/xiangchu-agent/shared/data/agent.sqlite \
     --dry-run
   # 核对无误后去掉 --dry-run 正式导入
   ```
3. **放开正式运行开关并重启**：在 `/opt/xiangchu-agent/shared/.env` 设置 `FEISHU_ENABLED=true`，在 `/opt/xiangchu-agent/shared/config/runtime.json` 按需调整 `privateWorkspace.sharedWorkspaceReadOnly: false` 与 `wakeLoop.enabled: true`，最后执行 `sudo systemctl restart xiangchu-agent`。

---

## 三、原地原子热升级（四关防死流水线）

> **安全红线**：升级与回滚只能由运维人员登录宿主机后通过本机 CLI 执行，主服务绝不暴露任何 HTTP 升级或回滚接口。

### 1. 准备新版本发布包
统一使用仓库自带的**严格白名单打包器**（自动串联语法检查与全量单测，严禁手写 `tar` 打包以免漏出 `.env`、真实 `runtime.json`、`persona-core.md`、`stickers/` 或 `agent.sqlite`）：
```bash
# 在本地构建机或代码根目录执行，产物输出至 dist/xiangchu-agent-v<version>.tar.gz 及 .sha256
node tools/pack-release.mjs
```

### 2. 执行原地原子热升级
```bash
sudo node /opt/xiangchu-agent/current/tools/upgrade.mjs \
  --base-dir /opt/xiangchu-agent \
  --package /tmp/xiangchu-agent-v0.1.1.tar.gz \
  --restart-cmd "systemctl restart xiangchu-agent" \
  --health-url "http://127.0.0.1:18090/api/health" \
  --health-timeout-ms 10000
# 统一属主，避免 root 执行升级后在 releases/ 或 shared/ 留下 root 属主文件
sudo chown -R xiangchu:xiangchu /opt/xiangchu-agent/releases /opt/xiangchu-agent/shared /opt/xiangchu-agent/logs
```

升级器会自动执行**四关防死检查**：
1. **第 1 关（入场体检）**：解压至 `releases/<version>` 并挂载 `shared/` 软链接，不触碰线上运行进程；运行新版本的 `tools/check-syntax.mjs`、核心模块加载冒烟、`runtime.json` 结构校验与 `PRAGMA user_version` 门禁预检。任何失败立即清理临时槽位并写 `logs/upgrade.log` 退出。
2. **第 2 关（等回合收尾 + WAL 一致性快照）**：轮询 `/api/health` 等待 `activeTurns === 0`，随后严格使用 SQLite **`VACUUM INTO`**（严禁 `cp` 直接拷贝 WAL 文件）生成一致快照 `shared/data/agent.sqlite.bak-<version>-<ts>` 并执行 `PRAGMA quick_check` 校验。
3. **第 3 关（原子切链与重启）**：记录 `previousRelease`，通过 POSIX `rename(2)` 原子替换 `current` 软链接，执行 `systemctl restart xiangchu-agent`（进程收到 `SIGTERM` 也会执行 `ChatEngine.waitForIdle()` 等待收尾；若突发断电，重启后会自动捞回 `processed_events` 中仍为 `processing` 的未完成事件）。
4. **第 4 关（验活与保底秒级自动回滚）**：10 秒窗口轮询 `GET /api/health`（验证 HTTP 200、`ok=true`、`sqlite.ok=true` 且版本号已切换）。一旦超时或崩溃，**自动将 `current` 切回 `previousRelease` 并重启旧版**，将主错误堆栈与回滚过程任何异常堆栈完整写入 `logs/upgrade.log`。（注：首次安装无 `previousRelease` 时若第 4 关失败出现 `rollback_failed` 属预期。）

---

## 四、手动回滚与数据库版本门禁说明

### 1. 一键手动回退至上一版本
```bash
sudo node /opt/xiangchu-agent/current/tools/upgrade.mjs \
  --base-dir /opt/xiangchu-agent \
  --rollback \
  --restart-cmd "systemctl restart xiangchu-agent"
```
如需指定回退到某个历史槽位（`ls /opt/xiangchu-agent/releases` 查看）：
```bash
sudo node /opt/xiangchu-agent/current/tools/upgrade.mjs \
  --base-dir /opt/xiangchu-agent \
  --rollback \
  --target 0.1.0 \
  --restart-cmd "systemctl restart xiangchu-agent"
```

### 2. Schema 版本强门禁（`PRAGMA user_version`）与快照恢复
- `SessionStore` 在启动时优先读取 `PRAGMA user_version`。若数据库版本高于代码支持的 `SCHEMA_VERSION`（例如跨 Schema 大版本升级后回退到旧代码），**主程序会立即抛出 `SchemaVersionError` 并拒绝启动**，防止旧代码半读半写损坏数据库。
- 如确需跨 Schema 降级，请先停服并用第 2 关自动生成的 `VACUUM INTO` 快照恢复：
  ```bash
  sudo systemctl stop xiangchu-agent
  sudo rm -f /opt/xiangchu-agent/shared/data/agent.sqlite-wal /opt/xiangchu-agent/shared/data/agent.sqlite-shm
  sudo cp /opt/xiangchu-agent/shared/data/agent.sqlite.bak-<version>-<ts> /opt/xiangchu-agent/shared/data/agent.sqlite
  sudo chown xiangchu:xiangchu /opt/xiangchu-agent/shared/data/agent.sqlite
  sudo chmod 600 /opt/xiangchu-agent/shared/data/agent.sqlite
  sudo node /opt/xiangchu-agent/current/tools/upgrade.mjs --base-dir /opt/xiangchu-agent --rollback
  ```

---

## 五、日常运维检查与热重载排障

- **存活与健康探针**：
  ```bash
  # 极简未鉴权存活探针（仅返回 {"ok":true}，零内部信息泄露）
  curl -s http://127.0.0.1:18090/healthz

  # 完整运行态健康详情（强制 Bearer Token 鉴权，脱敏不暴露堆栈原文）
  TOKEN=$(cat /opt/xiangchu-agent/shared/data/webchat.token)
  curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:18090/api/health | jq .
  ```
  返回字段包含：`version`、`schemaVersion`、`sqlite.ok` / `sqlite.journalMode`、`activeTurns`、`config.ok` / `config.lastReloadError`、`upgrade`（最近一次升级/回滚状态摘要）。
- **`runtime.json` 热重载防呆**：修改 `/opt/xiangchu-agent/shared/config/runtime.json` 后会自动触发热重载前结构和类型校验；若 JSON 损坏或字段类型错误，**原配置继续保持生效**，错误原因会记录在日志与 `/api/health` 的 `config.lastReloadError` 中。
- **查看服务日志与升级黑匣子**：
  ```bash
  journalctl -u xiangchu-agent -f -n 100
  tail -n 100 /opt/xiangchu-agent/logs/upgrade.log
  ```

---

## 六、独立网页远程可视化浏览器（Chromium + noVNC）

`deploy/docker-compose.browser.yml` 在同机以独立容器运行持久化 Chromium 网页桌面，与 `xiangchu-agent` 进程完全解耦：即使 `xiangchu-agent` 升级、重启或回滚，浏览器登录态与页面均不中断。

### 1. 启动远程浏览器容器
```bash
mkdir -p ./data/browser-profile

# 默认绑定 127.0.0.1（推荐配合 SSH 隧道或内网反代）；如需局域网直连可显式设置 BROWSER_WEB_BIND=<宿主机内网IP>
BROWSER_WEB_BIND=127.0.0.1 \
BROWSER_WEB_PORT=6080 \
BROWSER_WEB_USER=xiangchu \
BROWSER_WEB_PASSWORD='请替换为高强度访问密码' \
BROWSER_PROFILE_DIR=./data/browser-profile \
docker compose -f /opt/xiangchu-agent/current/deploy/docker-compose.browser.yml up -d
```

### 2. 远程手动登录社区账号
1. 通过本机浏览器或 SSH 端口转发打开 `http://127.0.0.1:6080`；
2. 输入 `BROWSER_WEB_USER` 与 `BROWSER_WEB_PASSWORD` 进入持久化 Chromium 网页桌面；
3. 手动扫码/登录常用社区或资料网站；所有 Cookie 与登录态自动保存在 `BROWSER_PROFILE_DIR`。

### 3. 本机验证 CDP 端口并接入 `butler`
- CDP 端口严格仅绑定至宿主机 **`127.0.0.1:9222`**，外部网络不可直接访问：
  ```bash
  curl -s http://127.0.0.1:9222/json/version | jq .
  ```
- 在 `/opt/xiangchu-agent/shared/config/runtime.json` 中将 `browser.enabled` 设为 `true`，或在 `butler.mcpServers` 中按白名单挂载连接到 `http://127.0.0.1:9222` 的浏览器 MCP 服务，即可复用已登录的浏览器会话执行只读检索，同时保持主聊上下文零工具污染。
