# Security Policy

## Supported Versions

安全修复仅针对最新发布的 `0.4.x` 主线版本提供。

## Reporting a Vulnerability

如发现安全漏洞（如鉴权绕过、路径穿越、SSRF、日志/HTTP 密钥泄露等），**请勿直接在公开 Issue 中披露利用细节**。

请通过 GitHub Security Advisories（仓库页面 `Security` → `Advisories` → `Report a vulnerability`）私下提交，包含：
- 受影响的模块、文件与版本号；
- 最小复现步骤或 PoC；
- 预期影响范围与修复建议（可选）。

## 安全部署边界提醒

- **默认监听回环**：WebChat 默认绑定 `127.0.0.1:18090`，CDP 调试端口锁定 `127.0.0.1:9222`。若需公网/局域网访问，请置于可信反代（启用 HTTPS）或私有 VPN 之后，避免直接绑定 `0.0.0.0`。
- **凭据文件权限**：`.env`、`./data/webchat.token`、`./data/webchat-devices.json` 在 Linux 上应保持 `0600` 权限，且绝不纳入版本控制。
- **受控文件与网络访问**：`privateWorkspace` 私有三件套（日记/本子/剪贴本）默认开启 `sharedWorkspaceReadOnly: true`，且禁止外发外部通道；CDP 浏览器与生图默认拦截回环与内网/云元数据（`169.254.0.0/16`）地址。
