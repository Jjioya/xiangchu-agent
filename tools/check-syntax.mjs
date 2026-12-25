// @ts-check

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

/**
 * 递归收集所有 .mjs 文件
 * @param {string} dir
 * @returns {string[]}
 */
function collectMjsFiles(dir) {
  /** @type {string[]} */
  const files = [];
  if (!fs.existsSync(dir)) return files;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === "data" ||
      entry.name === "dist" ||
      entry.name.startsWith(".")
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectMjsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".mjs")) {
      files.push(full);
    }
  }
  return files;
}

const targets = collectMjsFiles(PROJECT_ROOT);
let failed = 0;

for (const file of targets) {
  const res = spawnSync(process.execPath, ["--check", file], {
    encoding: "utf8",
  });
  if (res.status !== 0) {
    failed += 1;
    console.error(`[FAIL] ${path.relative(PROJECT_ROOT, file)}\n${res.stderr}`);
  }
}

if (failed > 0) {
  console.error(`Syntax check failed on ${failed}/${targets.length} file(s).`);
  process.exit(1);
}

console.log(`Syntax check passed on all ${targets.length} .mjs files.`);
