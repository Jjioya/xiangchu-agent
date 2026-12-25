# Contributing to `xiangchu-agent`

欢迎参与 `xiangchu-agent` 的问题反馈与代码贡献！

## 仓库职责边界

提交 Issue 或 PR 前请先确认归属：
- **`xiangchu-agent`（本仓）**：宿主对话循环、WebChat / 飞书通道、Prompt 装配与滚动切窗、后台 Butler / 语音 / 书库 / 浏览器扩展、运维脚本与部署模板。
- **[`xiangchu-mem`](https://github.com/Jjioya/xiangchu-mem)**：长期记忆 SQLite 表结构、FTS 召回与衰减策略、证据与替代链规则、MCP 服务。

## 本地开发与验证

需要 **Node.js >= 24.0.0**。

```bash
npm install
npm run check   # 全量 .mjs 语法检查
npm test        # 运行全部单元测试
```

## 提交约定

1. **隔离临时文件**：新增或修改单元测试时，请使用 `os.tmpdir()` 创建独立临时目录并在测试结束清理，绝不写入仓库 `./data/`。
2. **禁止提交敏感数据**：严禁提交 `.env`、`config/runtime.json`、`config/persona-core.md`、`config/stickers/`、`*.sqlite*`、`*.token` 或真实个人账号/密钥/内网地址。
3. **保持运行态记忆只读**：主聊与后台运行态严禁直接绕过人工签批写入长期记忆库。
4. **许可证**：提交的贡献默认遵循本仓库的 `AGPL-3.0-only` 许可证。
