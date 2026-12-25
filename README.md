# xiangchu-agent

轻量、可自托管的长期日常陪伴 Agent 宿主（Node.js 24 原生 `node:sqlite`，零数据库编译依赖，内嵌 [`xiangchu-mem@0.4.0`](https://github.com/Jjioya/xiangchu-mem) 长期记忆内核，提供 WebChat 与可选飞书通道）。

---

## 三步跑起来

要求：**Node.js >= 24.0.0**。

```bash
# 1. 安装依赖
npm install

# 2. 直接启动（无需预先创建 .env 或 runtime.json）
npm start

# 3. 浏览器打开本机 WebChat
# http://127.0.0.1:18090
```

首次启动会自动生成：
- `./data/agent.sqlite`（会话与短期状态库）
- `./data/memory.sqlite`（内嵌 `xiangchu-mem@0.4.0` 长期记忆库）
- `./data/webchat.token`（64 位随机主令牌，权限 `0600`；控制台仅打印文件路径，不输出明文）

在浏览器打开 `http://127.0.0.1:18090`，粘贴 `./data/webchat.token` 中的令牌即可登录。

---

## 零配置空跑与可选配置

- **没填 API Key 时的表现**：不崩溃、不对外发请求、不报 HTTP 500。WebChat 页面、健康探针 `/healthz`、内嵌记忆库均可正常访问；发送第一条消息时，系统会返回一条温和中文提示，引导配置对话模型。
- **接入模型**：复制 `.env.example` 为 `.env`，填入 `CHAT_API_BASE`、`CHAT_API_KEY`、`CHAT_MODEL`（任意 OpenAI 兼容接口；本机回环地址如 Ollama / vLLM 的 `127.0.0.1` / `localhost` 允许留空 `CHAT_API_KEY`），重启即可。
- **按需启用扩展**：复制 `config/runtime.json.example` 为 `config/runtime.json`（缺失时自动回退读取模板），按需开启飞书长连接/Webhook、Fish Audio TTS、SenseVoice STT、按需生图、只读 CDP 浏览器、共享歌单或后台自唤醒；默认模板均已关闭外部扩展以保证零依赖安静启动。
- **自定义人设**：复制 `config/persona-core.sample.md` 为 `config/persona-core.md` 修改即可（`few-shots.example.json` / `lorebook.example.json` 同理，复制去掉 `.example` 后生效）。

---

## 默认安全边界

- **默认仅监听本机回环**：WebChat 默认绑定 `127.0.0.1:18090`，飞书 Webhook 默认 `127.0.0.1:18092`，浏览器 Docker 模板 `BROWSER_WEB_BIND` 默认 `127.0.0.1`（CDP `9222` 始终锁定 `127.0.0.1`）。如需跨设备访问，请通过内网反代/VPN 或显式指定内网 IP。
- **强制 Token 鉴权**：除极简存活探针 `GET /healthz`（仅返回 `{"ok":true}`）与静态壳页面 `GET /` 外，所有 `/api/*` 接口均强制同源校验 + 常量时间 Token/Cookie 鉴权。多设备可使用 `node tools/webchat-devices.mjs` 签发可独立吊销的设备令牌。

---

## 内嵌 `xiangchu-mem@0.4.0` 边界说明

- 默认以 `XIANGCHU_MEM_BACKEND=embedded` 直接读写本地 `./data/memory.sqlite`（跨平台零外部 daemon），也保留 `XIANGCHU_MEM_BACKEND=socket` 兼容外部 Unix Socket daemon 或 `disabled` 关闭。
- **当前运行态边界**：宿主运行时对 `xiangchu-mem` **严格只读**（仅执行状态探测、关键词召回、目录清单与按 ID 查档），**不会在主聊自动触发写入，也不会自动调用 `ackContext` 曝光记账**。
- 后台提取出的候选记忆暂存在 `agent.sqlite` 的 `memory_candidates` 表，需人工运行离线签批工具显式指定 `--evidence-kind` 后落库：
  ```bash
  node tools/approve-memories.mjs --list
  node tools/approve-memories.mjs --approve <id> --evidence-kind heard
  ```

---

## 当前还不做什么

当前不提供多租户 SaaS 托管、无需人工审阅的自动长期记忆直写，以及第三方聊天平台的内置一键无损迁移器。

---

## 从其他项目迁移数据

- 当前不内置第三方框架的一键无损迁移器（酒馆角色卡、ChatGPT 导出等在后续路线图，欢迎开 Issue 投票）；
- 所有配置、人设与归档均为纯文本 Markdown / JSON 与单文件 SQLite，内置 `tools/import-legacy-archive.mjs` 支持 JSONL 对话脱敏归档（支持 `--dry-run` 预演）；
- 迁移前请务必先备份原始数据；手工转换或导入时出现的格式/字段偏差需自行核对与恢复，项目依 `AGPL-3.0` 协议「按原样（AS IS）」提供。

---

## 仓库与 Issue 分工

| 仓库 | 负责范围 |
| :--- | :--- |
| [`xiangchu-agent`](https://github.com/Jjioya/xiangchu-agent/issues)（本仓） | 宿主运行循环、WebChat / 飞书通道、滚动切窗与 Depth-2 注入、语音/生图/浏览器/书库扩展、部署与升级工具 |
| [`xiangchu-mem`](https://github.com/Jjioya/xiangchu-mem/issues) | 长期记忆 SQLite 内核、FTS 检索与衰减算法、证据类型与替代链规则、`xiangchu-mem-mcp` 协议服务 |

---

## 常用命令与运维

```bash
npm run check                  # 全量语法检查
npm test                       # 运行全部单元测试
npm run doctor                 # 环境与依赖体检（内嵌记忆/配置/监听安全）
npm run approve-memories       # 离线审阅并签批候选长期记忆
```

Linux systemd 双槽位部署与原子热升级见 [deploy/DEPLOY.md](deploy/DEPLOY.md)。

## 许可证

本项目以 [GNU Affero General Public License v3.0 (AGPL-3.0-only)](LICENSE) 开源发布。
