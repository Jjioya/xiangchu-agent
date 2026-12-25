// @ts-check

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const DEVICE_TOKEN_PREFIX = "xc_dev_";

/**
 * @typedef {{
 *   id: string,
 *   name: string,
 *   tokenHash: string,
 *   issuedAt: number,
 *   lastUsedAt: number | null,
 *   revoked: boolean,
 *   revokedAt: number | null
 * }} StoredDeviceRecord
 *
 * @typedef {{
 *   id: string,
 *   name: string,
 *   issuedAt: number,
 *   lastUsedAt: number | null,
 *   revoked: boolean,
 *   revokedAt: number | null,
 *   status: 'active' | 'revoked'
 * }} PublicDeviceRecord
 *
 * @typedef {{
 *   version: number,
 *   devices: StoredDeviceRecord[]
 * }} DeviceStoreFile
 */

/**
 * 计算令牌的 SHA-256 十六进制摘要（绝不明文落盘）
 * @param {string} rawToken
 * @returns {string}
 */
export function hashDeviceToken(rawToken) {
  return crypto.createHash("sha256").update(String(rawToken || ""), "utf8").digest("hex");
}

/**
 * 常量时间比较两个字符串
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function timingSafeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * 脱敏设备记录（剥离 tokenHash）
 * @param {StoredDeviceRecord} rec
 * @returns {PublicDeviceRecord}
 */
export function toPublicDeviceRecord(rec) {
  return {
    id: rec.id,
    name: rec.name,
    issuedAt: rec.issuedAt,
    lastUsedAt: rec.lastUsedAt ?? null,
    revoked: Boolean(rec.revoked),
    revokedAt: rec.revokedAt ?? null,
    status: rec.revoked ? "revoked" : "active",
  };
}

/**
 * 读取设备令牌存储文件（不存在则返回空结构）
 * @param {string} filePath
 * @returns {DeviceStoreFile}
 */
export function loadDeviceTokenStore(filePath) {
  const absPath = path.resolve(filePath);
  if (!fs.existsSync(absPath)) {
    return { version: 1, devices: [] };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(absPath, "utf8"));
    const list = Array.isArray(raw?.devices) ? raw.devices : [];
    /** @type {StoredDeviceRecord[]} */
    const devices = list
      .filter((d) => d && typeof d === "object" && typeof d.id === "string" && typeof d.tokenHash === "string")
      .map((d) => ({
        id: String(d.id),
        name: String(d.name || "unnamed"),
        tokenHash: String(d.tokenHash),
        issuedAt: Number(d.issuedAt || 0),
        lastUsedAt: d.lastUsedAt ? Number(d.lastUsedAt) : null,
        revoked: Boolean(d.revoked),
        revokedAt: d.revokedAt ? Number(d.revokedAt) : null,
      }));
    return { version: 1, devices };
  } catch {
    return { version: 1, devices: [] };
  }
}

/**
 * 原子写入设备令牌存储文件，并强制 0600 权限
 * @param {string} filePath
 * @param {DeviceStoreFile} data
 */
export function saveDeviceTokenStore(filePath, data) {
  const absPath = path.resolve(filePath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const payload = JSON.stringify(
    {
      version: 1,
      devices: Array.isArray(data.devices) ? data.devices : [],
    },
    null,
    2
  ) + "\n";

  const tmpPath = `${absPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {
    // Windows NTFS 非 POSIX 权限忽略
  }
  fs.renameSync(tmpPath, absPath);
  try {
    fs.chmodSync(absPath, 0o600);
  } catch {
    // ignore
  }
}

/**
 * 签发新的独立设备长期令牌（仅返回一次明文，落盘只存 SHA-256 哈希）
 * @param {string} filePath
 * @param {string} rawDeviceName
 * @param {{ now?: number }} [opts]
 * @returns {{ token: string, device: PublicDeviceRecord }}
 */
export function issueDeviceToken(filePath, rawDeviceName, opts = {}) {
  const name = String(rawDeviceName || "").replace(/[\r\n\0]/g, "").trim();
  if (!name) {
    throw new Error("Device name must be a non-empty string");
  }
  if (name.length > 64) {
    throw new Error("Device name must be 64 characters or fewer");
  }

  const now = typeof opts.now === "number" && Number.isFinite(opts.now) ? opts.now : Date.now();
  const id = `dev_${crypto.randomBytes(6).toString("hex")}`;
  const token = `${DEVICE_TOKEN_PREFIX}${crypto.randomBytes(32).toString("hex")}`;
  const tokenHash = hashDeviceToken(token);

  const store = loadDeviceTokenStore(filePath);
  /** @type {StoredDeviceRecord} */
  const record = {
    id,
    name,
    tokenHash,
    issuedAt: now,
    lastUsedAt: null,
    revoked: false,
    revokedAt: null,
  };
  store.devices.push(record);
  saveDeviceTokenStore(filePath, store);

  return {
    token,
    device: toPublicDeviceRecord(record),
  };
}

/**
 * 列举所有设备令牌（脱敏，绝不包含明文或哈希）
 * @param {string} filePath
 * @returns {PublicDeviceRecord[]}
 */
export function listDeviceTokens(filePath) {
  const store = loadDeviceTokenStore(filePath);
  return store.devices.map(toPublicDeviceRecord);
}

/**
 * 按设备 ID 或设备名立即吊销令牌（无需重启服务）
 * @param {string} filePath
 * @param {string} idOrName
 * @param {{ now?: number }} [opts]
 * @returns {{ ok: boolean, revokedCount: number, revokedDevices: PublicDeviceRecord[] }}
 */
export function revokeDeviceToken(filePath, idOrName, opts = {}) {
  const target = String(idOrName || "").trim();
  if (!target) {
    return { ok: false, revokedCount: 0, revokedDevices: [] };
  }
  const now = typeof opts.now === "number" && Number.isFinite(opts.now) ? opts.now : Date.now();
  const store = loadDeviceTokenStore(filePath);

  /** @type {PublicDeviceRecord[]} */
  const revokedDevices = [];
  for (const dev of store.devices) {
    if (!dev.revoked && (dev.id === target || dev.name === target)) {
      dev.revoked = true;
      dev.revokedAt = now;
      revokedDevices.push(toPublicDeviceRecord(dev));
    }
  }

  if (revokedDevices.length > 0) {
    saveDeviceTokenStore(filePath, store);
  }

  return {
    ok: revokedDevices.length > 0,
    revokedCount: revokedDevices.length,
    revokedDevices,
  };
}

/**
 * 校验客户端提供的令牌是否匹配任意未吊销设备令牌（每次实时读盘，保证吊销立即生效）
 * @param {string} filePath
 * @param {string} rawToken
 * @param {{ now?: number, touchLastUsed?: boolean, touchThrottleMs?: number }} [opts]
 * @returns {{ valid: boolean, device: PublicDeviceRecord | null }}
 */
export function verifyDeviceToken(filePath, rawToken, opts = {}) {
  const candidate = String(rawToken || "").trim();
  if (!candidate || candidate.length < 16) {
    return { valid: false, device: null };
  }
  const absPath = path.resolve(filePath);
  if (!fs.existsSync(absPath)) {
    return { valid: false, device: null };
  }

  const store = loadDeviceTokenStore(absPath);
  if (store.devices.length === 0) {
    return { valid: false, device: null };
  }

  const candidateHash = hashDeviceToken(candidate);
  /** @type {StoredDeviceRecord | null} */
  let matched = null;

  for (const dev of store.devices) {
    if (dev.revoked) continue;
    if (timingSafeEqualStr(candidateHash, dev.tokenHash)) {
      matched = dev;
    }
  }

  if (!matched) {
    return { valid: false, device: null };
  }

  const now = typeof opts.now === "number" && Number.isFinite(opts.now) ? opts.now : Date.now();
  const throttleMs = opts.touchThrottleMs ?? 60_000;
  if (
    opts.touchLastUsed !== false &&
    (!matched.lastUsedAt || now - matched.lastUsedAt >= throttleMs)
  ) {
    matched.lastUsedAt = now;
    try {
      saveDeviceTokenStore(absPath, store);
    } catch {
      // 仅更新 lastUsedAt 失败不应阻断已通过鉴权的请求
    }
  }

  return {
    valid: true,
    device: toPublicDeviceRecord(matched),
  };
}
