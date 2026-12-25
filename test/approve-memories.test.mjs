// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

import { SessionStore } from "../src/core/session-store.mjs";
import {
  formatCandidateForDisplay,
  runApproveCli,
} from "../tools/approve-memories.mjs";

test("tools/approve-memories.mjs lists required fields clearly, rejects locally, and approves via admin token to xiangchu-mem", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-approve-"));
  const dbPath = path.join(tmpDir, "agent.sqlite");
  const adminTokenFile = path.join(tmpDir, "admin.token");
  fs.writeFileSync(adminTokenFile, "admin-secret-token-xyz\n", "utf8");

  const store = new SessionStore(dbPath);
  const c1 = store.addMemoryCandidate({
    id: "cand_001",
    kind: "preference",
    dedupKey: "coffee_no_sugar",
    summary: "平时喝冰美式从不加糖",
    sourceQuote: "我喝美式从来不加糖，加了太腻。",
    reason: "长期稳定的饮品偏好",
    createdAt: 1_700_000_000_000,
  });
  const c2 = store.addMemoryCandidate({
    id: "cand_002",
    kind: "fact",
    dedupKey: "random_weather",
    summary: "今天午后下了一阵小雨",
    sourceQuote: "刚刚外面下了一阵小雨。",
    reason: "普通天气流水账",
    createdAt: 1_700_000_060_000,
  });
  store.close();

  // Check formatter includes all 4 mandatory fields: source_quote, created_at, reason, summary
  const rendered = formatCandidateForDisplay(c1.candidate, 0);
  assert.match(rendered, /摘要 \(summary\)/);
  assert.match(rendered, /平时喝冰美式从不加糖/);
  assert.match(rendered, /对话原话 \(source_quote\)/);
  assert.match(rendered, /我喝美式从来不加糖，加了太腻。/);
  assert.match(rendered, /为什么值得记 \(reason\)/);
  assert.match(rendered, /长期稳定的饮品偏好/);
  assert.match(rendered, /记录时间 \(created_at\)/);
  assert.match(rendered, /2023-11-14/);

  /** @type {Array<{ auth: string | undefined, body: any }>} */
  const adminWrites = [];
  const mockMemServer = http.createServer((req, res) => {
    /** @type {Buffer[]} */
    const chunks = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      adminWrites.push({
        auth: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, id: "mem_written_1" }));
    });
  });

  await new Promise((resolve) =>
    mockMemServer.listen(0, "127.0.0.1", () => resolve(undefined))
  );
  const addr = /** @type {import('node:net').AddressInfo} */ (mockMemServer.address());
  const endpointUrl = `http://127.0.0.1:${addr.port}/memories`;

  try {
    // 1. --list displays all required fields
    /** @type {string[]} */
    const listOut = [];
    const listCode = await runApproveCli(["--db", dbPath, "--list"], {
      writeOut: (line) => listOut.push(line),
      writeErr: (line) => listOut.push(`ERR:${line}`),
    });
    assert.equal(listCode, 0);
    const joinedList = listOut.join("\n");
    assert.match(joinedList, /cand_001/);
    assert.match(joinedList, /我喝美式从来不加糖，加了太腻。/);
    assert.match(joinedList, /长期稳定的饮品偏好/);
    assert.match(joinedList, /cand_002/);

    // 2. --reject marks cand_002 as rejected without calling xiangchu-mem
    const rejectCode = await runApproveCli(
      ["--db", dbPath, "--reject", c2.candidate.id],
      { writeOut: () => {}, writeErr: () => {} }
    );
    assert.equal(rejectCode, 0);
    assert.equal(adminWrites.length, 0);

    // 3. --approve uses admin token to write cand_001 to xiangchu-mem and marks approved
    const approveCode = await runApproveCli(
      [
        "--db",
        dbPath,
        "--approve",
        c1.candidate.id,
        "--admin-token-file",
        adminTokenFile,
        "--endpoint",
        endpointUrl,
        "--evidence-kind",
        "heard",
      ],
      { writeOut: () => {}, writeErr: () => {} }
    );
    assert.equal(approveCode, 0);
    assert.equal(adminWrites.length, 1);
    assert.equal(adminWrites[0].auth, "Bearer admin-secret-token-xyz");
    assert.equal(adminWrites[0].body.owner, "owner-1");
    assert.equal(adminWrites[0].body.namespace, "personal");
    assert.equal(adminWrites[0].body.persona, "xiangchu-mem");
    assert.equal(adminWrites[0].body.summary, "平时喝冰美式从不加糖");
    assert.equal(adminWrites[0].body.source_quote, "我喝美式从来不加糖，加了太腻。");

    // Verify final DB states
    const verifyStore = new SessionStore(dbPath);
    const final1 = verifyStore.getMemoryCandidate("cand_001");
    const final2 = verifyStore.getMemoryCandidate("cand_002");
    assert.equal(final1?.status, "approved");
    assert.ok(typeof final1?.reviewed_at === "number" && final1.reviewed_at > 0);
    assert.equal(final2?.status, "rejected");
    assert.ok(typeof final2?.reviewed_at === "number" && final2.reviewed_at > 0);
    verifyStore.close();
  } finally {
    await new Promise((resolve) => mockMemServer.close(() => resolve(undefined)));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
