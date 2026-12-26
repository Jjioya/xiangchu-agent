# Changelog

All notable changes to `xiangchu-agent` will be documented in this file.

## [v0.1.2] - 2026-12-26

### Fixed
- **Wake-loop daily cap gating order (`src/worker/wake-loop.mjs`)**: Moved the `auto` branch `SKIP_DAILY_CAP` check after the due-time gate (`now < effectiveAutoDueAt`), so polling before `next_wake_at` returns `SKIP_NOT_DUE` without prematurely writing ledger entries or spamming logs, while leaving `self` / `important` custom wakes unaffected.
- **Stable daily-cap `scheduledAt` anchor & in-place folding (`src/worker/wake-loop.mjs`)**: Anchored `SKIP_DAILY_CAP` event `scheduledAt` to the next local midnight (`00:00:00` in `wakeLoop.timezone`) instead of a sliding `now + maxIntervalMinutes`, and enabled in-place `repeatCount` folding within the same day window while keeping `outcome: "silent"` compatibility.
- **Monotonic `unread_skip` scheduling (`src/worker/wake-loop.mjs`)**: `SKIP_UNREAD_LOCK` now computes `nextWakeAt` via `Math.max(state.next_wake_at || 0, ledger.autoNextWakeAt || 0, now + clampWakeMinutes(60, minMin, maxMin) * 60_000)` so an unread skip never shortens a later existing schedule.
- **Explicit timezone handling across clock, prompt, wake-loop, book library & config (`src/core/config-loader.mjs`, `config/runtime.json.example`, `src/core/clock.mjs`, `src/core/prompt-slot.mjs`, `src/core/chat-engine.mjs`, `src/core/book-library.mjs`, `src/worker/wake-loop.mjs`)**:
  - Added IANA timezone validation and default `"Asia/Shanghai"` for `wakeLoop.timezone` in `validateRuntimeConfig()` / `createDefaultRuntimeConfig()` and documented it in `config/runtime.json.example`.
  - Passed `wakeTimeZone` consistently through `my_wake_schedule` `history`, `finalizeLedger -> evaluateWakeWatchdog`, `isBeijingBedtimeWindow`, and wake prompt clock/bedtime labels (avoiding hardcoded mismatched timezone wording when a non-Beijing `wakeLoop.timezone` is configured).
  - Migrated `formatClockHHMM*`, `formatLocalDateTimeSec`, `formatShortDateClock`, `isCrossDay`, `formatDepth2ClockLine`, `formatWakeContextClockHint`, `computeOpenLoopSemanticExpiresAt`, `formatCurrentDateTimeAnchor`, and `BookLibrary.readNextPassage` late-night voice hint from process-local `Date` methods to `getDatePartsInTimeZone(..., timeZone)` (default `Asia/Shanghai`), eliminating 8-hour drift on `TZ=UTC` hosts.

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
