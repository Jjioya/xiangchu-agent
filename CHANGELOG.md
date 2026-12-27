# Changelog

All notable changes to `xiangchu-agent` will be documented in this file.

## [v0.1.4] - 2026-12-27

### Fixed
- **Wake-loop `presence.json` reading & tool-loop detail preservation (`src/worker/wake-loop.mjs`)**:
  - Fixed `filePresence` always reading `null` when `PrivateWorkspace.readPresenceFile()` returns a bare presence object, while keeping compatibility with `{ ok, payload }` return shapes.
  - Tracked the last successful `update_presence_status` tool call (`toolPresenceUpdate = { activity, detail }`) within the wake tool loop, ordered `nextActivity` as `rawActivity || toolPresenceUpdate?.activity || state.activity`, and preserved `toolPresenceUpdate.detail` (in both `presence_state` and `presence.json`) when `!rawActivity` or the activity did not change.
- **STT acoustic event mapping & dead duration cleanup (`src/audio/stt-pipeline.mjs`)**:
  - Removed the always-empty `payloadDuration` lookup in `SenseVoiceSttPipeline.transcribe()` while preserving `payload.raw_text` -> `text` extraction compatibility and completing the `acousticFeatures: string[]` JSDoc return field.
  - Replaced unsupported `SIGH` event mapping with `SING: "哼唱/歌声"` in `RAW_EVENT_LABEL_MAP` and `KNOWN_EVENT_TAGS`.
- **Book chapter title deduplication (`src/core/book-library.mjs`, `src/worker/wake-loop.mjs`)**:
  - Added `dedupeBookChapterTitle()` handling Chinese curly quotes (`“”‘’`), outer book marks/quotes, trailing parenthesized author suffixes, and immediately-following book title prefixes.
  - Wired `dedupeBookChapterTitle()` into `BookLibrary.peekBookmarkExcerpt()` and `WakeLoop` `read_book_passage` header formatting to prevent duplicate book titles.

## [v0.1.3] - 2026-12-26

### Fixed
- **Timezone & DST correctness (`src/core/clock.mjs`, `src/core/config-loader.mjs`, `src/core/prompt-slot.mjs`, `src/core/chat-engine.mjs`)**:
  - Removed `Asia/Urumqi` from the fixed `UTC+8` fast path so it resolves strictly via IANA (`UTC+6`).
  - Rewrote `wallClockToUtcMs` and `computeNextWallClockInTimeZone` using offset sampling + 15-minute coarse scan + second-level binary search (`getWallClockCandidatesUtcMs`), eliminating DST spring-forward gap oscillation and fall-back overlap ambiguity.
  - Made `loadRuntimeConfig()` smoothly fall back `wakeLoop.timezone` to `"Asia/Shanghai"` when the raw value is an unset `"${VAR_NAME}"` placeholder, while still rejecting literal `""` or invalid IANA timezone names.
  - Migrated `formatMemoryOverviewHint()` numeric timestamps to `getDatePartsInTimeZone(..., timeZone)` (and passed `wakeLoop.timezone` from `ChatEngine`) so overview dates never drift on `TZ=UTC` hosts.
- **Wake-loop reliability & memory flashback pagination (`src/worker/wake-loop.mjs`)**:
  - Moved the `last_proactive_unread` gate after the `now < effectiveAutoDueAt` due-time check so polling before `next_wake_at` returns `SKIP_NOT_DUE` without premature writes.
  - Hardened `parseWakeJson()` to reverse-scan balanced `{...}` spans, reject JSON arrays, tolerate bare newlines inside string literals, and accept pure `[SILENT]`; added a single short format-correction retry when forced closure after tool rounds fails JSON parsing.
  - Replaced silent `catch` blocks in `_ensureLedgerFresh()` and `_loadLedgerFromDisk()` with sanitized `warn` logs, `.corrupt` backup of damaged ledger files, and preservation of the in-memory ledger instead of overwriting with `{}`.
  - Fixed inverted daily-cap check for `normal` self-scheduled wakes (`(!isImportantCustomWake || !importantBypassLimits) && ...`) so `normal` wakes respect `dailyCap` while `important` wakes still obey `importantBypassLimits`.
  - Anchored `SKIP_DAILY_CAP` `nextWakeAt` directly to `dailyResetAnchor` (next local midnight in `wakeLoop.timezone`).
  - Added second-page random-offset sampling in `_sampleAutoWakeLightCue()` when total memories exceed 100, merging and deduplicating into the sampling pool.
- **Feishu & recovery robustness (`src/channels/feishu.mjs`, `src/index.mjs`, `src/core/chat-engine.mjs`, `src/core/session-store.mjs`)**:
  - Wired `store` into `FeishuChannel`; on `AbortError` / timeout in `handleRawEvent()`, sends a natural fallback notice (in an isolated `try/catch`) and marks the event `dead`.
  - Preserved temp attachment files referenced by `processed_events.payload_json` in `handleRawEvent()` `finally` when the event is still `processing`.
  - Updated `ChatEngine.recoverPendingEvents()` to detect newer `user`/`assistant` activity after `received_at` in the same session and mark stale pending events `dead` instead of replaying them out of order.
  - Added `AND status != 'done'` guard to `SessionStore.markEventDead()`.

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
