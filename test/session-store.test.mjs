// @ts-check

import test from "node:test";
import assert from "node:assert/strict";

import { SessionStore, normalizeDedupKey } from "../src/core/session-store.mjs";

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

test("processed_events state machine handles claim, concurrent dedup, crash recovery (>60s), done ignore, and 24h cleanup", () => {
  const store = new SessionStore(":memory:");
  const t0 = 1_700_000_000_000;

  // 1. Initial claim -> processing (attempts = 1)
  const first = store.claimEvent("ev_1", "feishu", t0);
  assert.deepEqual(first, { action: "claimed", recovered: false, attempts: 1 });
  assert.equal(store.getProcessedEvent("ev_1")?.status, "processing");

  // 2. Concurrent redelivery within 60s -> ignored
  const dupConcurrent = store.claimEvent("ev_1", "feishu", t0 + 15_000);
  assert.deepEqual(dupConcurrent, { action: "ignore_processing", recovered: false, attempts: 1 });

  // 3. Simulated process crash (never marked done), retry after 61s -> recovered (attempts = 2)
  const recovered = store.claimEvent("ev_1", "feishu", t0 + 61_000);
  assert.deepEqual(recovered, { action: "claimed", recovered: true, attempts: 2 });

  // 4. Mark done -> subsequent deliveries permanently ignored
  store.markEventDone("ev_1", t0 + 62_000);
  assert.equal(store.getProcessedEvent("ev_1")?.status, "done");
  assert.deepEqual(store.claimEvent("ev_1", "feishu", t0 + 120_000), {
    action: "ignore_done",
    recovered: false,
    attempts: 2,
  });

  // 5. Cleanup after 24h TTL deletes done record
  assert.equal(store.cleanupDoneEvents(t0 + 62_000 + 23 * HOUR, 24), 0);
  assert.equal(store.cleanupDoneEvents(t0 + 62_000 + 24 * HOUR, 24), 1);
  assert.equal(store.getProcessedEvent("ev_1"), null);

  store.close();
});

test("open_loops and verbal_habits enforce 14-day TTL auto-expiration and explicit close", () => {
  const store = new SessionStore(":memory:");
  const t0 = 1_700_000_000_000;

  const loop1 = store.addOpenLoop("床垫到货要验", t0, 14);
  const loop2 = store.addOpenLoop("等你的 sudo 命令", t0, 14);
  const loopDup = store.addOpenLoop("  床垫到货要验 ", t0 + 1000, 14);
  assert.equal(loop1.inserted, true);
  assert.equal(loop2.inserted, true);
  assert.equal(loopDup.inserted, false);

  const habit1 = store.addVerbalHabit("最近别总说「受着就好」", t0, 14);
  assert.equal(habit1.inserted, true);

  // Explicit close
  assert.equal(store.closeOpenLoop(loop1.record.id, "verified"), true);
  assert.equal(store.listActiveOpenLoops(t0 + 1 * DAY, 5).length, 1);

  // 13 days later -> still active
  assert.equal(store.listActiveOpenLoops(t0 + 13 * DAY, 5).length, 1);
  assert.equal(store.listActiveVerbalHabits(t0 + 13 * DAY, 5).length, 1);

  // 14 days later -> expired/purged
  assert.equal(store.listActiveOpenLoops(t0 + 14 * DAY, 5).length, 0);
  assert.equal(store.listActiveVerbalHabits(t0 + 14 * DAY, 5).length, 0);

  store.close();
});

test("memory_candidates enforces dedup_key uniqueness, required field integrity, and review transitions", () => {
  const store = new SessionStore(":memory:");
  const t0 = 1_700_500_000_000;

  // Missing required fields must throw
  assert.throws(() =>
    store.addMemoryCandidate({
      kind: "",
      summary: "爱喝无糖美式",
      sourceQuote: "我喝美式从来不加糖",
      reason: "长期饮食偏好",
    })
  );
  assert.throws(() =>
    store.addMemoryCandidate({
      kind: "preference",
      summary: "爱喝无糖美式",
      sourceQuote: "   ",
      reason: "长期饮食偏好",
    })
  );
  assert.throws(() =>
    store.addMemoryCandidate({
      kind: "preference",
      summary: "爱喝无糖美式",
      sourceQuote: "我喝美式从来不加糖",
      reason: "",
    })
  );

  // First insert succeeds with complete fields
  const first = store.addMemoryCandidate({
    kind: "preference",
    dedupKey: "Coffee - No Sugar!",
    summary: "平时喝冰美式从不加糖",
    sourceQuote: "我喝美式从来不加糖，加了反而腻。",
    reason: "明确的长期饮品偏好，后续日常推荐可记住",
    createdAt: t0,
  });
  assert.equal(first.inserted, true);
  assert.equal(first.candidate.status, "pending");
  assert.equal(first.candidate.reviewed_at, null);
  assert.equal(first.candidate.dedup_key, normalizeDedupKey("preference", "coffee no sugar"));
  assert.equal(first.candidate.source_quote, "我喝美式从来不加糖，加了反而腻。");
  assert.equal(first.candidate.reason, "明确的长期饮品偏好，后续日常推荐可记住");
  assert.equal(first.candidate.created_at, t0);

  // Repeated sweep with differently cased/punctuated dedup_key MUST NOT duplicate
  const dup = store.addMemoryCandidate({
    kind: "PREFERENCE",
    dedupKey: "  coffee   no sugar ",
    summary: "喝美式不加糖（重复巡检）",
    sourceQuote: "我喝美式从来不加糖",
    reason: "重复巡检",
    createdAt: t0 + 5000,
  });
  assert.equal(dup.inserted, false);
  assert.equal(dup.candidate.id, first.candidate.id);
  assert.equal(store.listMemoryCandidates({ status: "all" }).length, 1);

  // Review transition: pending -> approved sets reviewed_at, second review returns false
  assert.equal(store.reviewMemoryCandidate(first.candidate.id, "approved", t0 + 99_000), true);
  const reviewed = store.getMemoryCandidate(first.candidate.id);
  assert.equal(reviewed?.status, "approved");
  assert.equal(reviewed?.reviewed_at, t0 + 99_000);
  assert.equal(store.reviewMemoryCandidate(first.candidate.id, "rejected", t0 + 100_000), false);

  store.close();
});
