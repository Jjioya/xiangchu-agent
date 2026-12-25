// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import { formatDepth2Content } from "../src/core/prompt-slot.mjs";
import { WebChatChannel } from "../src/channels/webchat.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;
const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

test("verbal-habits: idempotent migration from SCHEMA_VERSION 7 to 8 preserves existing rows", () => {
  assert.equal(SCHEMA_VERSION, 8);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-vh-mig-"));
  const dbPath = path.join(tmpDir, "agent.sqlite");
  const now = Date.now();
  try {
    // 构造真实 v7 旧库（verbal_habits 仅有 id / content / created_at / expires_at）
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      CREATE TABLE verbal_habits (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      INSERT INTO verbal_habits (id, content, created_at, expires_at)
      VALUES ('habit_legacy_1', '最近别总说「受着就好」', ${now - 1000}, ${now + 7 * DAY_MS});
      PRAGMA user_version = 7;
    `);
    rawDb.close();

    // 首次启动：幂等迁移至 v8，保留旧行并赋予默认字段
    const store1 = new SessionStore(dbPath);
    assert.equal(store1.getSchemaVersion(), 8);
    const items1 = store1.listActiveVerbalHabits(now, 10);
    assert.equal(items1.length, 1);
    assert.equal(items1[0].id, "habit_legacy_1");
    assert.equal(items1[0].content, "最近别总说「受着就好」");
    assert.equal(items1[0].kind, "agreement");
    assert.equal(items1[0].source, "extractor");
    assert.equal(items1[0].replacement, "");
    store1.close();

    // 二次启动：重复打开不报错，旧行完整
    const store2 = new SessionStore(dbPath);
    assert.equal(store2.getSchemaVersion(), 8);
    const items2 = store2.listActiveVerbalHabits(now, 10);
    assert.equal(items2.length, 1);
    assert.equal(items2[0].id, "habit_legacy_1");
    store2.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("verbal-habits: manual add/delete, TTL auto-fade, maxVerbalHabits=2 cap, and positive replacement formatting", () => {
  const store = new SessionStore(":memory:");
  const now = new Date(2026, 11, 18, 10, 0, 0).getTime();
  try {
    const a = store.addVerbalHabit("按下不表", now, 7, {
      kind: "cooldown",
      source: "manual",
      replacement: "算了先不说",
    });
    const b = store.addVerbalHabit("这口气顺", now + 1000, 14, {
      kind: "cooldown",
      source: "manual",
      replacement: "真麻利",
    });
    const c = store.addVerbalHabit("接住", now + 2000, 10, {
      kind: "cooldown",
      source: "manual",
      replacement: "听见了",
    });

    assert.equal(a.inserted, true);
    assert.equal(b.inserted, true);
    assert.equal(c.inserted, true);

    // 注入上限严格受 maxVerbalHabits = 2 约束
    const activeTop2 = store.listActiveVerbalHabits(now + 3000, 2);
    assert.equal(activeTop2.length, 2);

    const depth2 = formatDepth2Content(
      { verbalHabits: [a.record, b.record, c.record] },
      {
        positionFromEnd: 2,
        role: "system",
        maxMemories: 2,
        maxOpenLoops: 3,
        openLoopTtlDays: 14,
        maxVerbalHabits: 2,
        verbalHabitTtlDays: 14,
      }
    );
    assert.equal(depth2.counts.verbalHabits, 2);
    assert.match(String(depth2.content), /最近少用「按下不表」，可换用「算了先不说」/);
    assert.match(String(depth2.content), /最近少用「这口气顺」，可换用「真麻利」/);
    assert.equal(String(depth2.content).includes("接住"), false);

    // 8 天后：7 天 TTL 的「按下不表」自动淡出，14 天和 10 天的保留
    const after8d = store.listActiveVerbalHabits(now + 8 * DAY_MS, 10);
    assert.equal(after8d.length, 2);
    assert.equal(after8d.some((x) => x.content === "按下不表"), false);

    // 手动删除生效
    assert.equal(store.deleteVerbalHabit(b.record.id), true);
    assert.equal(store.deleteVerbalHabit(b.record.id), false);
    const afterDel = store.listActiveVerbalHabits(now + 8 * DAY_MS, 10);
    assert.equal(afterDel.length, 1);
    assert.equal(afterDel[0].id, c.record.id);
  } finally {
    store.close();
  }
});

test("verbal-habits: no automatic frequency detector or verbal-cooldown.json exists in src/", () => {
  const extractorSrc = fs.readFileSync(
    path.join(PROJECT_ROOT, "src/worker/extractor.mjs"),
    "utf8"
  );
  assert.equal(extractorSrc.includes('kind: "cooldown"'), false);
  assert.equal(extractorSrc.includes("verbal-cooldown.json"), false);
  assert.equal(/ngram|n-gram|drift.*detector/i.test(extractorSrc), false);
});

test("verbal-habits: WebChat /api/verbal-habits supports manual CRUD with Bearer auth", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-vh-webchat-"));
  const store = new SessionStore(":memory:");
  const channel = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile: path.join(tmpDir, "webchat.token"),
    userId: "user_vh",
    store,
    projectRoot: PROJECT_ROOT,
  });
  await channel.start(async () => {});
  try {
    const base = channel.getBaseUrl();
    const token = channel.token;

    // 未鉴权拒绝
    const unauth = await fetch(`${base}/api/verbal-habits`);
    assert.equal(unauth.status, 401);

    // POST 添加手动口癖退热项
    const createRes = await fetch(`${base}/api/verbal-habits`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        content: "稳了",
        replacement: "行",
        ttlDays: 10,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.ok, true);
    assert.equal(created.item.kind, "cooldown");
    assert.equal(created.item.source, "manual");
    assert.equal(created.item.replacement, "行");

    // GET 列表可见
    const listRes = await fetch(`${base}/api/verbal-habits`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    assert.equal(listData.maxVerbalHabits, 2);
    assert.equal(listData.items.length, 1);
    assert.equal(listData.items[0].content, "稳了");

    // DELETE 移除
    const delRes = await fetch(
      `${base}/api/verbal-habits/${encodeURIComponent(created.item.id)}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      }
    );
    assert.equal(delRes.status, 200);
    const listAfter = await (
      await fetch(`${base}/api/verbal-habits`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json();
    assert.equal(listAfter.items.length, 0);
  } finally {
    await channel.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
