# Changelog

All notable changes to `xiangchu-agent` will be documented in this file.

## [v0.1.1] - 2026-12-25

### Fixed
- Regenerated `package-lock.json` so all `resolved` URLs point to the official npm registry (`https://registry.npmjs.org/`) instead of `registry.npmmirror.com`.

## [v0.1.0] - 2026-12-25

首个公开版本，整理自内部 v0.3.13，内置 `xiangchu-mem@0.4.0`（完成脱敏整理、零配置冷启动与内嵌本地记忆集成）。

### Added
- Embedded [`xiangchu-mem@0.4.0`](https://github.com/Jjioya/xiangchu-mem) local SQLite memory backend (`XIANGCHU_MEM_BACKEND=embedded`, default `./data/memory.sqlite`) with zero external daemon required; optional external Unix Socket mode (`socket`) and `disabled` mode retained.
- Zero-config quiet cold start: missing `config/runtime.json`, `config/few-shots.json`, `config/lorebook.json`, and `config/host-manual.md` fall back gracefully to `*.example*` or safe built-in defaults; unconfigured LLM profiles return a friendly Chinese setup notice instead of HTTP 500 or stuck `processing` events.
- `tools/approve-memories.mjs` embedded SQLite direct approval path enforcing `xiangchu-mem@0.4.0` `evidence` (`heard` / `inferred` / `derived`), while keeping `--socket` and `--export-json` modes.
- `tools/doctor.mjs` checks for embedded `xiangchu-mem` SQLite vs optional external socket.
- GitHub Actions CI workflow (`ubuntu-latest` + Node.js 24) covering syntax checks, full unit test suite, and empty-directory cold-start smoke test.

### Security & Hardening
- Unified `sanitizeLogText()` / `sanitizeErrorForHttp()` across global exception handlers, LLM router HTTP errors, WebChat top-level 500 & non-streaming `/api/chat`, Feishu API errors, and SenseVoice STT warnings.
- Tightened `deploy/docker-compose.browser.yml` default `BROWSER_WEB_BIND` to `127.0.0.1`.
- Tightened `tools/pack-release.mjs` whitelist and `.gitignore` to strictly exclude private runtime configs, persona files, stickers, tokens, databases, and internal docs.
