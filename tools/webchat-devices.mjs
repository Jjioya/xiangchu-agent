#!/usr/bin/env node
// @ts-check
/**
 * xiangchu-agent WebChat 独立设备长期令牌管理 CLI
 *
 * 用法：
 *   node tools/webchat-devices.mjs --issue "iPhone-WebChat"
 *   node tools/webchat-devices.mjs --list
 *   node tools/webchat-devices.mjs --revoke <id或设备名>
 *
 * 可选参数：
 *   --file <path>   指定设备令牌存储路径（默认 data/webchat-devices.json）
 *   --json          输出结构化 JSON（便于脚本处理）
 *   -h, --help      显示帮助
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadDotEnv } from "../src/core/config-loader.mjs";
import {
  issueDeviceToken,
  listDeviceTokens,
  revokeDeviceToken,
} from "../src/channels/webchat-devices.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROJECT_ROOT = path.resolve(__dirname, "..");

/**
 * 解析命令行参数
 * @param {string[]} argv
 */
export function parseDeviceCliArgs(argv) {
  /** @type {{ action: 'issue'|'list'|'revoke'|'help', target: string, file?: string, json: boolean }} */
  const parsed = { action: "help", target: "", json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--issue" && argv[i + 1]) {
      parsed.action = "issue";
      parsed.target = argv[++i];
    } else if (arg === "--list") {
      parsed.action = "list";
    } else if (arg === "--revoke" && argv[i + 1]) {
      parsed.action = "revoke";
      parsed.target = argv[++i];
    } else if (arg === "--file" && argv[i + 1]) {
      parsed.file = argv[++i];
    } else if (arg === "--json") {
      parsed.json = true;
    } else if (arg === "--help" || arg === "-h") {
      parsed.action = "help";
    }
  }
  return parsed;
}

/**
 * 格式化时间戳为本地可读字符串
 * @param {number | null} ts
 * @returns {string}
 */
function formatTime(ts) {
  if (!ts || !Number.isFinite(ts)) return "-";
  return new Date(ts).toISOString().replace("T", " ").slice(0, 19) + "Z";
}

/**
 * 判断是否为主模块执行（兼容 current/ 软链）
 * @returns {boolean}
 */
function isExecutedAsMain() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isExecutedAsMain()) {
  loadDotEnv(path.join(DEFAULT_PROJECT_ROOT, ".env"));
  const args = parseDeviceCliArgs(process.argv.slice(2));
  const defaultFile = process.env.WEBCHAT_DEVICES_FILE || "./data/webchat-devices.json";
  const storeFile = path.resolve(DEFAULT_PROJECT_ROOT, args.file || defaultFile);

  if (args.action === "help") {
    console.log(`Usage: node tools/webchat-devices.mjs <command> [options]

Commands:
  --issue <device-name>     Issue a new long-lived device token (plaintext printed once)
  --list                    List all issued device tokens (masked, no plaintext/hash)
  --revoke <id-or-name>     Revoke a device token immediately (takes effect without restart)

Options:
  --file <path>             Path to webchat-devices.json (default: ${defaultFile})
  --json                    Output machine-readable JSON
  -h, --help                Show this help
`);
    process.exit(0);
  }

  try {
    if (args.action === "issue") {
      const result = issueDeviceToken(storeFile, args.target);
      if (args.json) {
        console.log(JSON.stringify({ ok: true, file: storeFile, ...result }, null, 2));
      } else {
        console.log(`[webchat-devices] Issued new device token:`);
        console.log(`  ID     : ${result.device.id}`);
        console.log(`  Name   : ${result.device.name}`);
        console.log(`  Store  : ${storeFile} (mode 0600, SHA-256 hash only)`);
        console.log(`  Token  : ${result.token}`);
        console.log("");
        console.log("IMPORTANT: Save this token now. It is NOT stored in plaintext and will not be shown again.");
      }
    } else if (args.action === "list") {
      const devices = listDeviceTokens(storeFile);
      if (args.json) {
        console.log(JSON.stringify({ ok: true, file: storeFile, count: devices.length, devices }, null, 2));
      } else if (devices.length === 0) {
        console.log(`[webchat-devices] No device tokens found (${storeFile}).`);
      } else {
        console.log(`[webchat-devices] Devices (${devices.length}) in ${storeFile}:`);
        for (const d of devices) {
          console.log(
            `  - ${d.id} | ${d.name} | ${d.status.toUpperCase()} | issued=${formatTime(d.issuedAt)} | lastUsed=${formatTime(d.lastUsedAt)}`
          );
        }
      }
    } else if (args.action === "revoke") {
      const res = revokeDeviceToken(storeFile, args.target);
      if (args.json) {
        console.log(JSON.stringify({ ...res, file: storeFile }, null, 2));
      } else if (!res.ok) {
        console.error(`[webchat-devices] No active device matched "${args.target}".`);
        process.exitCode = 1;
      } else {
        console.log(`[webchat-devices] Revoked ${res.revokedCount} device(s) immediately (no restart needed):`);
        for (const d of res.revokedDevices) {
          console.log(`  - ${d.id} (${d.name})`);
        }
      }
    }
  } catch (err) {
    console.error(
      `[webchat-devices] Error: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exitCode = 1;
  }
}
