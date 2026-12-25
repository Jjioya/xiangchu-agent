// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SessionStore } from "../src/core/session-store.mjs";
import {
  EmbeddedMemoryClient,
  DisabledMemoryClient,
  ReadOnlyMemoryClient,
  createMemoryClient,
} from "../src/core/memory-client.mjs";
import {
  approveCandidateById,
  writeApprovedMemoryToEmbeddedMem,
} from "../tools/approve-memories.mjs";

const SILENT_LOGGER = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

test("1. createMemoryClient dispatches embedded, quiet empty-socket, and disabled backends cleanly", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-mem-factory-"));
  const memDb = path.join(tmpDir, "memory.sqlite");
  try {
    const emb = createMemoryClient(
      {
        mode: "read_only",
        backend: "embedded",
        dbPath: memDb,
        socketPath: "",
        tokenFile: "",
        owner: "owner-1",
        namespace: "personal",
        persona: "xiangchu-mem",
      },
      { logger: SILENT_LOGGER }
    );
    assert.ok(emb instanceof EmbeddedMemoryClient);
    const st = await emb.status();
    assert.equal(st.ok, true);
    assert.equal(st.configured, true);
    assert.equal(st.status.total, 0);
    emb.close();

    // Socket mode without socketPath stays quietly configured=false
    const sock = createMemoryClient(
      {
        mode: "read_only",
        backend: "socket",
        socketPath: "",
        tokenFile: "",
        owner: "owner-1",
        namespace: "personal",
        persona: "xiangchu-mem",
      },
      { logger: SILENT_LOGGER }
    );
    assert.ok(sock instanceof ReadOnlyMemoryClient);
    const sockSt = await sock.status();
    assert.equal(sockSt.ok, true);
    assert.equal(sockSt.configured, false);
    sock.close();

    // Disabled mode stays quietly configured=false
    const dis = createMemoryClient(
      {
        mode: "read_only",
        backend: "disabled",
        socketPath: "",
        tokenFile: "",
        owner: "owner-1",
        namespace: "personal",
        persona: "xiangchu-mem",
      },
      { logger: SILENT_LOGGER }
    );
    assert.ok(dis instanceof DisabledMemoryClient);
    const disSt = await dis.status();
    assert.equal(disSt.ok, true);
    assert.equal(disSt.configured, false);
    dis.close();
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup delay on Windows
    }
  }
});

test("2. Embedded xiangchu-mem@0.4.0 end-to-end: evidence enforcement, recall, list, getById, privacy & superseded boundaries", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-mem-e2e-"));
  const agentDb = path.join(tmpDir, "agent.sqlite");
  const memDb = path.join(tmpDir, "memory.sqlite");
  const store = new SessionStore(agentDb);

  const client = createMemoryClient(
    {
      mode: "read_only",
      backend: "embedded",
      dbPath: memDb,
      socketPath: "",
      tokenFile: "",
      owner: "owner-1",
      namespace: "personal",
      persona: "xiangchu-mem",
      limit: 5,
      minRecallScore: 0.2,
    },
    { logger: SILENT_LOGGER }
  );

  try {
    const addAndGetId = (input) => {
      const res = /** @type {any} */ (store.addMemoryCandidate(input));
      return (
        res?.candidate?.id ||
        res?.record?.id ||
        res?.id ||
        store.listMemoryCandidates({ status: "pending", limit: 200 }).find((c) => c.dedup_key === input.dedupKey)?.id
      );
    };

    // a. Missing evidence must be rejected by both approveCandidateById and xiangchu-mem itself
    const c1Id = addAndGetId({
      kind: "preference",
      summary: "平时喜欢手冲耶加雪菲咖啡，偏爱浅烘豆子",
      sourceQuote: "我平时最喜欢喝浅烘的手冲耶加雪菲",
      reason: "长期饮品偏好",
      dedupKey: "pref:yirgacheffe",
    });

    const refused = await approveCandidateById(store, c1Id, { memoryDbPath: memDb });
    assert.equal(refused.ok, false);
    assert.match(refused.message, /evidence-kind/i);

    assert.throws(
      () =>
        writeApprovedMemoryToEmbeddedMem(
          /** @type {any} */ (store.getMemoryCandidate(c1Id)),
          { memoryDbPath: memDb }
        ),
      /EVIDENCE_KIND_REQUIRED/
    );

    // b. Approve with evidence='heard'
    const ok1 = await approveCandidateById(store, c1Id, {
      memoryDbPath: memDb,
      evidenceKind: "heard",
      timePrecision: "day",
    });
    assert.equal(ok1.ok, true, ok1.message);
    const mem1Id = ok1.embeddedResult?.id;
    assert.ok(Number.isInteger(mem1Id));

    // c. Approve with evidence='derived' and 'inferred'
    const c2Id = addAndGetId({
      kind: "event",
      summary: "上个月去杭州西湖边骑行了一圈",
      sourceQuote: "上个月在杭州西湖边骑了一整圈单车",
      reason: "近期出行经历",
      dedupKey: "evt:hangzhou-bike",
    });
    const ok2 = await approveCandidateById(store, c2Id, {
      memoryDbPath: memDb,
      evidenceKind: "derived",
      timePrecision: "month",
    });
    assert.equal(ok2.ok, true, ok2.message);

    const c3Id = addAndGetId({
      kind: "preference",
      summary: "推测周末更偏好安静待在家里看书",
      sourceQuote: "这几个周末都窝在家里翻书没出门",
      reason: "作息偏好推测",
      dedupKey: "pref:quiet-weekend",
    });
    const ok3 = await approveCandidateById(store, c3Id, {
      memoryDbPath: memDb,
      evidenceKind: "inferred",
      timePrecision: "unknown",
    });
    assert.equal(ok3.ok, true, ok3.message);

    // d. Private memory must NEVER appear in status count, recall, list, or getById
    const cPrivId = addAndGetId({
      kind: "event",
      summary: "私密日记条目：极密口令测试标记PRIVATE_ONLY_TOKEN",
      sourceQuote: "私密内容",
      reason: "隐私过滤验证",
      dedupKey: "evt:private-secret",
    });
    const okPriv = await approveCandidateById(store, cPrivId, {
      memoryDbPath: memDb,
      evidenceKind: "heard",
      privacy: "private",
    });
    assert.equal(okPriv.ok, true, okPriv.message);
    const privMemId = okPriv.embeddedResult?.id;

    // e. Superseded memory: save a replacement that supersedes mem1Id
    const c1NewId = addAndGetId({
      kind: "preference",
      summary: "最近改喝深烘美式咖啡，不再只喝浅烘手冲耶加雪菲",
      sourceQuote: "最近改喝深烘美式咖啡了",
      reason: "口味更新替代旧偏好",
      dedupKey: "pref:dark-roast-update",
    });
    const okSupersede = await approveCandidateById(store, c1NewId, {
      memoryDbPath: memDb,
      evidenceKind: "heard",
      timePrecision: "day",
      supersedesId: /** @type {number} */ (mem1Id),
    });
    assert.equal(okSupersede.ok, true, okSupersede.message);
    const newMem1Id = okSupersede.embeddedResult?.id;

    // Verify status count: 3 active non-private non-superseded (c2, c3, c1New)
    const statusRes = await client.status();
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.status.total, 3);

    // Verify recallWithStatus: finds replacement & c2, excludes private and superseded old row
    const recallCoffee = await client.recallWithStatus("美式咖啡");
    assert.equal(recallCoffee.ok, true);
    assert.ok(recallCoffee.items.some((t) => t.includes("深烘美式咖啡")));
    assert.ok(recallCoffee.records?.every((r) => r.id !== mem1Id));
    assert.equal(recallCoffee.records?.[0]?.evidenceKind, "heard");

    const recallPrivate = await client.recallWithStatus("PRIVATE_ONLY_TOKEN");
    assert.equal(recallPrivate.ok, true);
    assert.equal(recallPrivate.items.length, 0);

    const recallAuto = await client.recallAutoWithStatus("之前在杭州西湖骑行真不错");
    assert.equal(recallAuto.ok, true);
    assert.ok(recallAuto.items.some((t) => t.includes("杭州西湖")));

    // Verify listMemories: exactly 3 active items, excludes private & superseded
    const listRes = await client.listMemories({ limit: 20 });
    assert.equal(listRes.ok, true);
    assert.equal(listRes.total, 3);
    assert.equal(listRes.items.length, 3);
    const listedIds = listRes.items.map((it) => Number(it.id));
    assert.equal(listedIds.includes(Number(privMemId)), false);
    assert.equal(listedIds.includes(Number(mem1Id)), false);
    assert.equal(listedIds.includes(Number(newMem1Id)), true);

    // Verify getMemoryById: private hidden, active visible, superseded carries isSuperseded + supersededBy
    const getPriv = await client.getMemoryById(/** @type {number} */ (privMemId));
    assert.equal(getPriv.ok, true);
    assert.equal(getPriv.found, false);

    const getNew = await client.getMemoryById(/** @type {number} */ (newMem1Id));
    assert.equal(getNew.ok, true);
    assert.equal(getNew.found, true);
    assert.equal(getNew.record?.evidenceKind, "heard");
    assert.equal(getNew.record?.timePrecision, "day");
    assert.equal(getNew.record?.canExpressExactDate, true);

    const getOld = await client.getMemoryById(/** @type {number} */ (mem1Id));
    assert.equal(getOld.ok, true);
    assert.equal(getOld.found, true);
    assert.equal(getOld.record?.isSuperseded, true);
    assert.equal(getOld.record?.supersededBy, newMem1Id);
  } finally {
    client.close();
    store.close();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup delay on Windows
    }
  }
});
