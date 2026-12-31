import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { HttpError } from './errors.mjs';

/**
 * Image handling for the utility pool (multi-image capable).
 *
 * Each utility profile owns an ordered `images: string[]`. Uploads arrive as
 * image data URL strings (POST: `imageDataUrls`, PUT: `imageDataUrls`; the
 * legacy single `imageDataUrl` is still accepted), are validated strictly
 * (declared MIME + magic bytes + per-image size), and are written under
 * <docs>/assets/images/uploads/<uuid>.<ext>.
 *
 * Limits (see also config.mjs):
 * - each decoded image: <= 12 MiB (MAX_IMAGE_BYTES)
 * - new images per request: <= 64 MiB decoded in total
 *   (MAX_NEW_IMAGES_TOTAL_BYTES); kept existing images do not count
 * - request body: <= 96 MiB (config.mjs MAX_BODY_BYTES)
 *
 * Cleanup only ever deletes files under uploads/ with an allowed image
 * extension that are no longer referenced by any item. Seed images under
 * docs/assets/images/ (e.g. curated SVGs) are never touched.
 */

export const UPLOAD_REL_PREFIX = 'assets/images/uploads/';

/** Per-image decoded size limit. */
export const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
/** Total decoded size of NEW images in one request (kept images excluded). */
export const MAX_NEW_IMAGES_TOTAL_BYTES = 64 * 1024 * 1024;

/** MIME -> on-disk extension. JPEG always becomes `.jpg`. */
export const IMAGE_MIME = {
  'image/png': { ext: 'png', label: 'PNG' },
  'image/jpeg': { ext: 'jpg', label: 'JPEG' },
  'image/webp': { ext: 'webp', label: 'WebP' },
  'image/gif': { ext: 'gif', label: 'GIF' },
  'image/avif': { ext: 'avif', label: 'AVIF' },
};

const ALLOWED_TYPE_LIST = 'PNG / JPEG / WebP / GIF / AVIF';
const DATA_URL_RE = /^data:image\/(png|jpeg|webp|gif|avif);base64,([A-Za-z0-9+/]+={0,2})$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const UPLOAD_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const CLEANABLE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif']);

function imageFieldError(message, { status = 400 } = {}) {
  return new HttpError(status, message, { fields: { imageDataUrls: message } });
}

/** Detect the actual image kind from magic bytes (never from the file name). */
export function detectImageKind(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 3) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'png';
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';

  // GIF: GIF87a / GIF89a
  if (buffer.length >= 6) {
    const sig = buffer.subarray(0, 6).toString('latin1');
    if (sig === 'GIF87a' || sig === 'GIF89a') return 'gif';
  }

  // WebP: RIFF....WEBP
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('latin1') === 'RIFF' &&
    buffer.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'webp';
  }

  // AVIF: ISO-BMFF `ftyp` box with an avif/avis brand (major or compatible).
  if (buffer.length >= 12 && buffer.subarray(4, 8).toString('latin1') === 'ftyp') {
    const major = buffer.subarray(8, 12).toString('latin1');
    if (major === 'avif' || major === 'avis') return 'avif';
    const declaredSize = buffer.readUInt32BE(0);
    const boxEnd = Math.min(buffer.length, declaredSize >= 16 ? declaredSize : Math.min(buffer.length, 128));
    for (let offset = 16; offset + 4 <= boxEnd; offset += 4) {
      const brand = buffer.subarray(offset, offset + 4).toString('latin1');
      if (brand === 'avif' || brand === 'avis') return 'avif';
    }
  }

  return null;
}

/**
 * Decode and validate an image data URL.
 * @returns {{ buffer: Buffer, mime: string, ext: string, kind: string, bytes: number }}
 * @throws {HttpError} 400 invalid data / magic mismatch, 413 too large
 */
export function validateImageDataUrl(input, { maxBytes = MAX_IMAGE_BYTES } = {}) {
  if (input === undefined || input === null || (typeof input === 'string' && input.trim() === '')) {
    throw imageFieldError('请上传图片示意（必填）');
  }
  if (typeof input !== 'string') {
    throw imageFieldError('图片数据格式无效，需要 data:image/...;base64 形式的图片');
  }
  const value = input.trim();

  if (/^data:image\/svg\+xml/i.test(value) || /^data:image\/svg/i.test(value)) {
    throw imageFieldError('不支持 SVG 图片，请上传 PNG / JPEG / WebP / GIF / AVIF 图片');
  }
  if (!/^data:image\//i.test(value)) {
    throw imageFieldError('图片数据格式无效，需要 data:image/...;base64 形式的图片');
  }

  const match = DATA_URL_RE.exec(value);
  if (!match) {
    const allowedPrefix = /^data:image\/(png|jpeg|webp|gif|avif);base64,(.*)$/i.exec(value);
    if (allowedPrefix) {
      const payload = allowedPrefix[2].trim();
      if (payload === '') throw imageFieldError('图片内容为空，请重新选择图片');
      throw imageFieldError('图片 base64 数据无效，请重新选择图片');
    }
    const declared = /^data:image\/([a-z0-9.+-]+)/i.exec(value)?.[1]?.toLowerCase() ?? '未知格式';
    if (declared === 'svg+xml' || declared === 'svg') {
      throw imageFieldError('不支持 SVG 图片，请上传 PNG / JPEG / WebP / GIF / AVIF 图片');
    }
    throw imageFieldError(`仅支持 ${ALLOWED_TYPE_LIST} 图片，当前为 ${declared || '未知格式'}；图片需为 base64 编码的 data URL`);
  }

  const declaredMime = `image/${match[1].toLowerCase()}`;
  const base64 = match[2];
  if (base64.length % 4 === 1 || !BASE64_RE.test(base64)) {
    throw imageFieldError('图片 base64 数据无效，请重新选择图片');
  }

  let buffer;
  try {
    buffer = Buffer.from(base64, 'base64');
  } catch {
    throw imageFieldError('图片 base64 数据无效，请重新选择图片');
  }
  if (buffer.length === 0) throw imageFieldError('图片内容为空，请重新选择图片');
  if (buffer.length > maxBytes) {
    const mb = (maxBytes / 1024 / 1024).toFixed(0);
    throw imageFieldError(`图片过大：解码后为 ${formatBytes(buffer.length)}，最大允许 ${mb} MB，请压缩后重试`, { status: 413 });
  }

  const actualKind = detectImageKind(buffer);
  const declaredKind = match[1].toLowerCase();
  if (!actualKind) {
    throw imageFieldError('无法识别图片内容：仅支持真实的 PNG / JPEG / WebP / GIF / AVIF 图片（不支持 SVG、HTML 或伪造扩展名）');
  }
  if (actualKind !== declaredKind) {
    const declaredLabel = IMAGE_MIME[declaredMime]?.label ?? declaredKind;
    const actualLabel = IMAGE_MIME[`image/${actualKind}`]?.label ?? actualKind;
    throw imageFieldError(`图片内容与声明的格式不一致（声明为 ${declaredLabel}，实际为 ${actualLabel}），请重新选择图片`);
  }

  return {
    buffer,
    mime: declaredMime,
    ext: IMAGE_MIME[declaredMime].ext,
    kind: actualKind,
    bytes: buffer.length,
  };
}

/** Persist a validated image buffer under <uploadsDir>/<uuid>.<ext>. */
export async function writeUpload(uploadsDir, validatedImage) {
  await fs.mkdir(uploadsDir, { recursive: true });
  const name = `${crypto.randomUUID()}.${validatedImage.ext}`;
  const absPath = path.join(uploadsDir, name);
  const tmpPath = path.join(uploadsDir, `.${name}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    await fs.writeFile(tmpPath, validatedImage.buffer, { flag: 'wx' });
    await fs.rename(tmpPath, absPath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw new HttpError(500, `保存图片文件失败：${err.message}`, { detail: `目标目录：${uploadsDir}` });
  }
  return { name, absPath, relPath: `${UPLOAD_REL_PREFIX}${name}`, bytes: validatedImage.bytes, mime: validatedImage.mime };
}

export async function removeFileQuietly(absPath) {
  try {
    await fs.rm(absPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

export function normalizeImageRef(value) {
  return typeof value === 'string' ? value.trim().replace(/\\/g, '/') : '';
}

/**
 * Map an `image` value to an absolute path *only* when it is a safe upload
 * reference (`assets/images/uploads/<basename>` with an allowed image
 * extension). Seed images and anything else return null and are never deleted.
 */
export function uploadPathFromImage(imagePath, uploadsDir) {
  const normalized = normalizeImageRef(imagePath);
  if (!normalized.startsWith(UPLOAD_REL_PREFIX)) return null;
  const name = normalized.slice(UPLOAD_REL_PREFIX.length);
  if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) return null;
  if (!UPLOAD_NAME_RE.test(name)) return null;
  const ext = path.extname(name).slice(1).toLowerCase();
  if (!CLEANABLE_EXTENSIONS.has(ext)) return null;
  const resolvedUploads = path.resolve(uploadsDir);
  const absPath = path.resolve(resolvedUploads, name);
  if (path.dirname(absPath) !== resolvedUploads) return null;
  return absPath;
}

/**
 * Delete an uploaded image if (and only if) it lives under uploads/, is no
 * longer referenced by any remaining item, and is an allowed upload file.
 * @returns {Promise<boolean>} true when a file was actually removed
 */
export async function cleanupUnreferencedImage(imagePath, remainingItems, uploadsDir) {
  const absPath = uploadPathFromImage(imagePath, uploadsDir);
  if (!absPath) return false;
  const targetRef = normalizeImageRef(imagePath);
  // Canonical items carry `images: string[]`; legacy items may still carry
  // `image: string` (e.g. directly written fixture data in tests).
  const stillReferenced = remainingItems.some((item) => {
    if (item && Array.isArray(item.images)) {
      return item.images.some((candidate) => normalizeImageRef(candidate) === targetRef);
    }
    return normalizeImageRef(item && item.image) === targetRef;
  });
  if (stillReferenced) return false;
  try {
    await fs.unlink(absPath);
    return true;
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      console.warn(`[CSUtility] 清理图片失败（已忽略）：${absPath} — ${err.message}`);
    }
    return false;
  }
}

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 2)} MB`;
}
