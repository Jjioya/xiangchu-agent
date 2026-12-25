// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { runLegacyArchiveImport, parseArgs } from "../tools/import-legacy-archive.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("v0.2.24: real DSH user/message + assistant/message, session.id & dir fallback, non-dialogue skip", () => {
  const tmpDir = makeTempDir("xc-v0224-dsh-");
  try {
    const inputDir = path.join(tmpDir, "dsh-root");
    const sessDir1 = path.join(inputDir, "session-1111aaaa");
    const sessDir2 = path.join(inputDir, "session-2222bbbb");
    const targetDir = path.join(tmpDir, "archives");
    fs.mkdirSync(sessDir1, { recursive: true });
    fs.mkdirSync(sessDir2, { recursive: true });

    // 文件 1：首行含 type === "session" 的 id，且乱序 seq 测试保序
    const file1Lines = [
      JSON.stringify({ type: "session", id: "dsh-real-001", time: 1760000000000 }),
      JSON.stringify({ type: "turn/start", seq: 1, time: 1760000001000, data: {} }),
      JSON.stringify({
        type: "assistant/message",
        seq: 4,
        time: 1760000005000,
        surfaceOp: "append",
        data: {
          message: {
            id: "asst-msg-2",
            role: "assistant",
            content: [
              { type: "reasoning", text: "隐藏思考链 reasoning 必须严格丢弃" },
              {
                type: "tool-call",
                id: "call_1",
                name: "bash",
                arguments: "{\"cmd\":\"cat /etc/shadow\"}",
              },
              { type: "thinking", text: "旧思考链" },
              { type: "tool_use", name: "bash", input: {} },
              { type: "text", text: "<think>再剥一层</think>这是助手的数组正文回复。" },
            ],
          },
        },
      }),
      JSON.stringify({
        type: "user/message",
        seq: 2,
        time: 1760000002000,
        data: {
          id: "user-msg-1",
          role: "user",
          content: [
            { type: "text", text: "用户数组正文：今天天气不错" },
            { type: "image", data: "base64..." },
          ],
        },
      }),
      JSON.stringify({ type: "tool/call", seq: 3, time: 1760000003000, data: { name: "ls" } }),
      JSON.stringify({ type: "tool/result", seq: 3, time: 1760000004000, data: { ok: true } }),
      JSON.stringify({ type: "step/start", seq: 5, time: 1760000006000, data: {} }),
      JSON.stringify({ type: "job/finished", seq: 6, time: 1760000007000, data: {} }),
      JSON.stringify({ type: "permission/granted", seq: 7, time: 1760000008000, data: {} }),
      JSON.stringify({ type: "workspace/changes", seq: 8, time: 1760000009000, data: {} }),
    ];
    fs.writeFileSync(path.join(sessDir1, "session.v4.jsonl"), file1Lines.join("\n") + "\n", "utf8");

    // 文件 2：无首行 session 事件，回退到父目录名 session-2222bbbb，字符串 content
    const file2Lines = [
      JSON.stringify({
        type: "user/message",
        seq: 1,
        time: 1760001000000,
        data: { id: "u2", role: "user", content: "目录回退测试用户消息" },
      }),
      JSON.stringify({
        type: "assistant/message",
        seq: 2,
        time: 1760001005000,
        data: {
          message: { id: "a2", role: "assistant", content: "目录回退测试助手消息" },
        },
      }),
    ];
    fs.writeFileSync(path.join(sessDir2, "session.v4.jsonl"), file2Lines.join("\n") + "\n", "utf8");

    const res = runLegacyArchiveImport({
      input: inputDir,
      target: targetDir,
      apply: true,
    });

    assert.equal(res.importedRecords, 4);
    assert.equal(res.skippedEmptyOrNonDialogue, 8);
    assert.equal(res.volumesTouched.length, 1);

    const volPath = path.join(targetDir, res.volumesTouched[0]);
    const content = fs.readFileSync(volPath, "utf8");
    assert.match(content, /session: dsh-real-001/);
    assert.match(content, /session: session-2222bbbb/);
    assert.doesNotMatch(content, /session: session\.v4/);
    assert.doesNotMatch(content, /隐藏思考链/);
    assert.doesNotMatch(content, /\/etc\/shadow/);
    assert.doesNotMatch(content, /call_1/);
    assert.doesNotMatch(content, /再剥一层/);
    assert.match(content, /用户数组正文：今天天气不错/);
    assert.match(content, /这是助手的数组正文回复。/);

    // 确认 seq 排序：用户消息 (seq 2) 排在助手消息 (seq 4) 之前
    const idxUser = content.indexOf("用户数组正文：今天天气不错");
    const idxAsst = content.indexOf("这是助手的数组正文回复。");
    assert.ok(idxUser > 0 && idxAsst > idxUser, "messages should be ordered by seq ascending");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.2.24: real Honcho auto-detect without filename, peer_name mapping, deleted_at, seq_in_session, excludeWorkspaces", () => {
  const tmpDir = makeTempDir("xc-v0224-honcho-");
  try {
    const inputDir = path.join(tmpDir, "in");
    const targetDir = path.join(tmpDir, "archives");
    fs.mkdirSync(inputDir, { recursive: true });

    // 文件名不含 honcho，但记录含 peer_name / workspace_name / session_name
    const rows = [
      {
        public_id: "pub-2",
        workspace_name: "prod-ws",
        session_name: "qqbot:10001",
        peer_name: "assistant-peer",
        seq_in_session: 2,
        created_at: "2025-11-10T09:00:00Z",
        deleted_at: null,
        content: "第二条（按 seq_in_session 排在后）",
      },
      {
        public_id: "pub-1",
        workspace_name: "prod-ws",
        session_name: "qqbot:10001",
        peer_name: "alice",
        seq_in_session: 1,
        created_at: "2025-11-10T09:05:00Z", // 故意晚于 pub-2，验证 seq_in_session 优先
        deleted_at: "",
        content: "第一条（按 seq_in_session 排在前）",
      },
      {
        public_id: "pub-3",
        workspace_name: "prod-ws",
        session_name: "qqbot:10001",
        peer_name: "guest-alice",
        seq_in_session: 3,
        created_at: "2025-11-10T09:10:00Z",
        deleted_at: null,
        content: "未知 peer 原样保留为说话人标签",
      },
      {
        public_id: "pub-del",
        workspace_name: "prod-ws",
        session_name: "qqbot:10001",
        peer_name: "alice",
        seq_in_session: 4,
        created_at: "2025-11-10T09:15:00Z",
        deleted_at: "2025-11-11T00:00:00Z",
        content: "软删消息绝不能导入",
      },
      {
        public_id: "pub-ws-skip",
        workspace_name: "hermes-memtest",
        session_name: "qqbot:test",
        peer_name: "alice",
        seq_in_session: 1,
        created_at: "2025-11-10T09:20:00Z",
        deleted_at: null,
        content: "测试工作区应被跳过",
      },
    ];
    fs.writeFileSync(
      path.join(inputDir, "export-202511.jsonl"),
      rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8"
    );

    const res = runLegacyArchiveImport({
      input: inputDir,
      target: targetDir,
      apply: true,
      peerRoleMap: { alice: "user", "assistant-peer": "assistant" },
      excludeWorkspaces: ["hermes-memtest"],
    });

    assert.equal(res.importedRecords, 3);
    assert.equal(res.deletedSkipped, 1);
    assert.equal(res.excludedWorkspacesCount, 1);
    assert.deepEqual(res.volumesTouched, ["legacy-honcho/2025-11.md"]);

    const md = fs.readFileSync(path.join(targetDir, "legacy-honcho", "2025-11.md"), "utf8");
    assert.match(md, /session: qqbot:10001/);
    assert.match(md, /- \*\*user\*\* .*第一条/);
    assert.match(md, /- \*\*assistant\*\* .*第二条/);
    assert.match(md, /- \*\*guest-alice\*\* .*未知 peer 原样保留/);
    assert.doesNotMatch(md, /软删消息绝不能导入/);
    assert.doesNotMatch(md, /测试工作区应被跳过/);

    const i1 = md.indexOf("第一条（按 seq_in_session 排在前）");
    const i2 = md.indexOf("第二条（按 seq_in_session 排在后）");
    const i3 = md.indexOf("未知 peer 原样保留为说话人标签");
    assert.ok(i1 > 0 && i2 > i1 && i3 > i2, "Honcho messages must follow seq_in_session order");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.2.24: --summary + --sample-per-session redaction/truncation & two-batch whitelist incremental apply", () => {
  const tmpDir = makeTempDir("xc-v0224-batch-");
  try {
    const inputDir = path.join(tmpDir, "in");
    const targetDir = path.join(tmpDir, "archives");
    fs.mkdirSync(inputDir, { recursive: true });

    const longSensitive =
      `这是一段非常非常长的测试对话内容用来验证截断到六十个字符以内并且包含手机号 ${["138", "1234", "5678"].join("")} 和邮箱 foo@bar.com 必须先脱敏再截断！`;
    const rows = [
      {
        public_id: "q1",
        workspace_name: "prod",
        session_name: "qqbot:group-1",
        peer_name: "alice",
        seq_in_session: 1,
        created_at: "2025-11-01T10:00:00Z",
        content: longSensitive,
      },
      {
        public_id: "f1",
        workspace_name: "prod",
        session_name: "feishu:chat_888",
        peer_name: "alice",
        seq_in_session: 1,
        created_at: "2025-11-02T10:00:00Z",
        content: "飞书会话第一条",
      },
      {
        public_id: "l1",
        workspace_name: "prod",
        session_name: "local-dm:dev",
        peer_name: "alice",
        seq_in_session: 1,
        created_at: "2025-11-03T10:00:00Z",
        content: "本地私聊应被跳过",
      },
      {
        public_id: "z1",
        workspace_name: "prod",
        session_name: "20261115-dsh",
        peer_name: "alice",
        seq_in_session: 1,
        created_at: "2025-11-04T10:00:00Z",
        content: "通配符匹配 202611*-dsh 会话",
      },
      {
        public_id: "z2",
        workspace_name: "prod",
        session_name: "assistant-daily",
        peer_name: "alice",
        seq_in_session: 1,
        created_at: "2025-11-05T10:00:00Z",
        content: "通配符匹配 assistant-* 会话",
      },
    ];
    fs.writeFileSync(
      path.join(inputDir, "messages.jsonl"),
      rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8"
    );

    // 0. 通配符白名单验证（202611*-dsh,assistant-*）
    const globRes = runLegacyArchiveImport({
      input: inputDir,
      summary: true,
      includeSessionPatterns: ["202611*-dsh", "assistant-*"],
    });
    assert.equal(globRes.importedRecords, 2);
    assert.deepEqual(
      globRes.summary?.sessions.map((s) => s.sessionId).sort(),
      ["20261115-dsh", "assistant-daily"]
    );

    // 1. --summary + --sample-per-session 2 + --exclude-session-patterns local-dm
    const sumRes = runLegacyArchiveImport({
      input: inputDir,
      summary: true,
      samplePerSession: 2,
      peerRoleMap: { alice: "user" },
      excludeSessionPatterns: ["local-dm", "202611*-dsh", "assistant-*"],
    });
    assert.ok(sumRes.summary);
    assert.equal(sumRes.summary.sessions.length, 2);
    assert.equal(sumRes.summary.prefixGroups.length, 2);
    const qqSess = sumRes.summary.sessions.find((s) => s.sessionId === "qqbot:group-1");
    assert.ok(qqSess);
    assert.equal(qqSess.samples.length, 1);
    const sampleBody = qqSess.samples[0].replace(/^user:\s*/, "");
    assert.ok(sampleBody.length <= 60, `sample must be <= 60 chars, got ${sampleBody.length}`);
    assert.doesNotMatch(qqSess.samples[0], new RegExp(["138", "1234", "5678"].join("")));
    assert.doesNotMatch(qqSess.samples[0], /foo@bar\.com/);

    // 2. 第一批：只导 qqbot
    const batch1 = runLegacyArchiveImport({
      input: inputDir,
      target: targetDir,
      apply: true,
      includeSessionPatterns: ["qqbot"],
    });
    assert.equal(batch1.importedRecords, 1);

    // 3. 第二批：追加导 feishu（同一 2025-11.md 分卷，不报校验冲突）
    const batch2 = runLegacyArchiveImport({
      input: inputDir,
      target: targetDir,
      apply: true,
      includeSessions: ["feishu:chat_888"],
    });
    assert.equal(batch2.importedRecords, 1);

    const mergedMd = fs.readFileSync(path.join(targetDir, "legacy-honcho", "2025-11.md"), "utf8");
    assert.match(mergedMd, /session: qqbot:group-1/);
    assert.match(mergedMd, /session: feishu:chat_888/);
    assert.doesNotMatch(mergedMd, /local-dm:dev/);

    // 4. 幂等重跑不报错且跳过已提交
    const rerun = runLegacyArchiveImport({
      input: inputDir,
      target: targetDir,
      apply: true,
      excludeSessionPatterns: ["local-dm", "202611*-dsh", "assistant-*"],
    });
    assert.equal(rerun.importedRecords, 0);
    assert.equal(rerun.skippedCommittedOrDuplicate, 2);

    // 5. CLI parseArgs 验证新参数
    const cliArgs = parseArgs([
      "--input",
      inputDir,
      "--summary",
      "--sample-per-session",
      "2",
      "--peer-role-map",
      "alice=user,bot=assistant",
      "--exclude-workspaces",
      "hermes-memtest",
      "--include-sessions",
      "qqbot:group-1",
      "--include-session-patterns",
      "feishu",
      "--exclude-session-patterns",
      "local-dm",
    ]);
    assert.equal(cliArgs.summary, true);
    assert.equal(cliArgs.samplePerSession, 2);
    assert.deepEqual(cliArgs.excludeWorkspaces, ["hermes-memtest"]);
    assert.deepEqual(cliArgs.includeSessions, ["qqbot:group-1"]);
    assert.deepEqual(cliArgs.includeSessionPatterns, ["feishu"]);
    assert.deepEqual(cliArgs.excludeSessionPatterns, ["local-dm"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
