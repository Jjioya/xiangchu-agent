// @ts-check

import fs from "node:fs";

/** 单张图片最大字节数（默认 5MB） */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** 允许的安全图片 MIME 集合 */
export const ALLOWED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

/**
 * 通过文件头魔数（Magic Bytes）识别真实图片格式，杜绝伪造扩展名或 MIME
 * 仅允许 PNG / JPEG / WEBP / GIF
 *
 * @param {Buffer | Uint8Array} buf
 * @returns {'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | null}
 */
export function detectImageMimeFromMagicBytes(buf) {
  if (!buf || buf.length < 3) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }

  // GIF: GIF87a / GIF89a
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return "image/gif";
  }

  // WEBP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return "image/webp";
  }

  return null;
}

/**
 * 将安全图片 MIME 映射为标准扩展名
 * @param {'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'} mime
 * @returns {'.png' | '.jpg' | '.webp' | '.gif'}
 */
export function mimeToImageExtension(mime) {
  switch (mime) {
    case "image/png":
      return ".png";
    case "image/jpeg":
      return ".jpg";
    case "image/webp":
      return ".webp";
    case "image/gif":
      return ".gif";
  }
}

/**
 * 校验图片二进制缓冲区的大小与真实魔数格式
 *
 * @param {Buffer} buf
 * @param {number} [maxBytes]
 * @returns {{
 *   ok: true,
 *   mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif',
 *   ext: '.png' | '.jpg' | '.webp' | '.gif',
 *   size: number
 * } | {
 *   ok: false,
 *   statusCode: 400 | 413,
 *   error: string
 * }}
 */
export function validateImageBuffer(buf, maxBytes = MAX_IMAGE_BYTES) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return {
      ok: false,
      statusCode: 400,
      error: "图片内容为空",
    };
  }

  if (buf.length > maxBytes) {
    const limitMb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
    return {
      ok: false,
      statusCode: 413,
      error: `图片大小超过上限（最大允许 ${limitMb}MB）`,
    };
  }

  const mimeType = detectImageMimeFromMagicBytes(buf);
  if (!mimeType || !ALLOWED_IMAGE_MIMES.has(mimeType)) {
    return {
      ok: false,
      statusCode: 400,
      error: "不支持的图片格式或文件魔数校验失败（仅支持 PNG / JPEG / WEBP / GIF）",
    };
  }

  return {
    ok: true,
    mimeType,
    ext: mimeToImageExtension(mimeType),
    size: buf.length,
  };
}

/**
 * 读取本地图片文件并编码为 base64 data URL（带魔数与大小校验）
 *
 * @param {string} filePath
 * @param {number} [maxBytes]
 * @returns {{ mimeType: string, dataUrl: string, size: number } | null}
 */
export function readImageFileAsDataUrl(filePath, maxBytes = MAX_IMAGE_BYTES) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) {
    return null;
  }
  const buf = fs.readFileSync(filePath);
  const check = validateImageBuffer(buf, maxBytes);
  if (!check.ok) return null;

  return {
    mimeType: check.mimeType,
    dataUrl: `data:${check.mimeType};base64,${buf.toString("base64")}`,
    size: check.size,
  };
}
