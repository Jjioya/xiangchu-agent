// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  interpolateEnvVars,
  hasUnresolvedEnvPlaceholder,
  loadRuntimeConfig,
  loadDotEnv,
  createRuntimeConfigManager,
} from "../src/core/config-loader.mjs";

test("interpolateEnvVars recursively resolves nested objects, arrays, and inline templates", () => {
  const raw = {
    models: {
      chat: {
        baseUrl: "${CHAT_API_BASE}/v1",
        apiKey: "${CHAT_API_KEY}",
        model: "${CHAT_MODEL}",
        tags: ["primary", "${ENV_TAG}"],
      },
    },
    num: 70000,
    flag: true,
    nil: null,
  };

  const env = {
    CHAT_API_BASE: "https://llm.example.local",
    CHAT_API_KEY: "sk-secret-123",
    CHAT_MODEL: "gpt-chat",
    ENV_TAG: "local-dev",
  };

  const { value, missingVars } = interpolateEnvVars(raw, env, { strict: true });

  assert.equal(missingVars.length, 0);
  assert.equal(value.models.chat.baseUrl, "https://llm.example.local/v1");
  assert.equal(value.models.chat.apiKey, "sk-secret-123");
  assert.equal(value.models.chat.model, "gpt-chat");
  assert.deepEqual(value.models.chat.tags, ["primary", "local-dev"]);
  assert.equal(value.num, 70000);
  assert.equal(value.flag, true);
  assert.equal(value.nil, null);
  assert.equal(hasUnresolvedEnvPlaceholder(value.models.chat.baseUrl), false);
});

test("interpolateEnvVars throws in strict mode and falls back to empty string (never literal ${VAR}) in non-strict mode", () => {
  const raw = {
    models: {
      chat: {
        baseUrl: "${MISSING_BASE}",
        apiKey: "${MISSING_KEY}",
      },
    },
  };

  assert.throws(
    () => interpolateEnvVars(raw, {}, { strict: true }),
    /MISSING_BASE/
  );

  const nonStrict = interpolateEnvVars(raw, {}, { strict: false });
  assert.equal(nonStrict.value.models.chat.baseUrl, "");
  assert.equal(nonStrict.value.models.chat.apiKey, "");
  assert.equal(nonStrict.missingVars.length, 2);
  assert.equal(hasUnresolvedEnvPlaceholder(nonStrict.value.models.chat.baseUrl), false);
});

test("loadRuntimeConfig and createRuntimeConfigManager reload updated JSON with ${VAR} interpolation", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-cfg-"));
  const runtimeFile = path.join(tmpDir, "runtime.json");

  fs.writeFileSync(
    runtimeFile,
    JSON.stringify({
      models: {
        chat: {
          provider: "openai-compatible",
          baseUrl: "${TEST_BASE}",
          apiKey: "${TEST_KEY}",
          model: "${TEST_MODEL}",
        },
      },
      rollover: {
        softPromptTokens: 70000,
        idleMinutesAfterSoft: 20,
        hardTurnCap: 100,
        longGapHours: 6,
        tailTurnsKeep: 8,
      },
      depthInjection: {
        positionFromEnd: 2,
        role: "system",
        maxMemories: 2,
        maxOpenLoops: 3,
        openLoopTtlDays: 14,
        maxVerbalHabits: 2,
        verbalHabitTtlDays: 14,
      },
      audio: {
        inboundSttEnabled: false,
        unsupportedFallbackText: "暂不支持语音",
        outboundTtsEnabled: false,
      },
    }),
    "utf8"
  );

  const env = {
    TEST_BASE: "https://api.test",
    TEST_KEY: "k1",
    TEST_MODEL: "m1",
  };

  const loaded = loadRuntimeConfig(runtimeFile, { env, strict: true });
  assert.equal(loaded.config.models.chat.baseUrl, "https://api.test");

  const manager = createRuntimeConfigManager(runtimeFile, { env, strict: true });
  assert.equal(manager.get().rollover.hardTurnCap, 100);

  // Simulate hot-reload edit
  const updated = JSON.parse(fs.readFileSync(runtimeFile, "utf8"));
  updated.rollover.hardTurnCap = 120;
  fs.writeFileSync(runtimeFile, JSON.stringify(updated), "utf8");
  manager.reload();
  assert.equal(manager.get().rollover.hardTurnCap, 120);

  manager.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("loadDotEnv parses key=value without overwriting existing env vars", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-env-"));
  const envFile = path.join(tmpDir, ".env");
  fs.writeFileSync(
    envFile,
    '# comment\nFOO=bar\nQUOTED="hello world"\nEXISTING=from_file\n',
    "utf8"
  );

  /** @type {NodeJS.ProcessEnv} */
  const target = { EXISTING: "already_set" };
  loadDotEnv(envFile, target);

  assert.equal(target.FOO, "bar");
  assert.equal(target.QUOTED, "hello world");
  assert.equal(target.EXISTING, "already_set");
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("interpolateEnvVars supports ${VAR:-default} fallback and overrides for FISH_* in runtime.json", () => {
  const runtimePath = path.resolve("config", "runtime.json.example");

  // Unset or empty FISH_* env vars fall back to locked defaults without missingVars
  const fallbackLoaded = loadRuntimeConfig(runtimePath, {
    env: {
      CHAT_API_BASE: "https://chat.local",
      CHAT_API_KEY: "k",
      CHAT_MODEL: "m",
      WORKER_API_BASE: "",
      WORKER_API_KEY: "",
      WORKER_MODEL: "",
      FISH_API_KEY: "",
      FISH_MODEL: "",
      FISH_REFERENCE_ID: "",
      FISH_SPEED: "",
    },
    strict: true,
  });

  assert.equal(fallbackLoaded.missingVars.length, 0);
  assert.equal(fallbackLoaded.config.audio.fishTts?.model, "s3-pro-free");
  assert.equal(
    fallbackLoaded.config.audio.fishTts?.referenceId,
    ""
  );
  assert.equal(fallbackLoaded.config.audio.fishTts?.speed, "0.95");
  assert.equal(fallbackLoaded.config.audio.fishTts?.format, "opus");

  // Custom FISH_* env vars override defaults cleanly
  const overrideLoaded = loadRuntimeConfig(runtimePath, {
    env: {
      CHAT_API_BASE: "https://chat.local",
      CHAT_API_KEY: "k",
      CHAT_MODEL: "m",
      WORKER_API_BASE: "",
      WORKER_API_KEY: "",
      WORKER_MODEL: "",
      FISH_API_KEY: "fish-key",
      FISH_MODEL: "s3-custom",
      FISH_REFERENCE_ID: "custom_ref_999",
      FISH_SPEED: "1.1",
    },
    strict: true,
  });

  assert.equal(overrideLoaded.config.audio.fishTts?.model, "s3-custom");
  assert.equal(overrideLoaded.config.audio.fishTts?.referenceId, "custom_ref_999");
  assert.equal(overrideLoaded.config.audio.fishTts?.speed, "1.1");
});
