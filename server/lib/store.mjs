import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { HttpError } from './errors.mjs';
import {
  cleanupUnreferencedImage,
  formatBytes,
  removeFileQuietly,
  validateImageDataUrl,
  writeUpload,
} from './images.mjs';

/**
 * Utility pool data store (multi-image, iteration 4).
 *
 * Source of truth: <docs>/data/utilities.json
 * Canonical item shape:
 *   { id, map, side, utility, throwName, images: string[], text,
 *     createdAt, updatedAt }
 *
 * Legacy items that still carry `image: "..."` (single path, e.g. the static
 * fixture files) are normalized to `images: [image]` on read. GET and every
 * write return canonical items with `images` and no `image`.
 *
 * Image semantics:
 * - POST: `imageDataUrls: string[]` (1..12), legacy `imageDataUrl` accepted as
 *   a single new image only when `imageDataUrls` is absent.
 * - PUT: `keepImages?: string[]` (unique subset of current `images`, reorder
 *   allowed; omitted = keep all) + `imageDataUrls?: string[]` (appended in
 *   order; legacy `imageDataUrl` appended as one new image when
 *   `imageDataUrls` is absent). Result = kept (or current) + new, 1..12.
 * - New uploads are written before the JSON; on any failure they are removed
 *   and the data file is left untouched. After a successful write, old uploads
 *   that are no longer referenced by any item are deleted (uploads/ only; seed
 *   assets and shared references are protected).
 * - DELETE removes all uploads of the item that are no longer referenced and
 *   reports them in `imagesRemoved`.
 *
 * - All mutations run through a serialized async mutex (`runExclusive`), so
 *   concurrent HTTP requests cannot interleave read-modify-write cycles.
 * - The JSON file is written atomically (temp file in the same directory +
 *   rename). The array stays stable-sorted by map order then side (CT before
 *   T); relative order within map + side is preserved.
 */

/** Canonical map ordering. Unknown maps sort after these, localeCompare('en'). */
export const MAP_ORDER = ['Mirage', 'Inferno', 'Dust2', 'Nuke', 'Ancient', 'Anubis', 'Vertigo', 'Overpass', 'Train'];

/** Field limits (counted in Unicode code points after trimming). */
export const FIELD_LIMITS = {
  map: 80,
  utility: 120,
  throwName: 120,
  text: 20000,
};

const FIELD_LABELS = {
  map: '地图',
  utility: '道具名',
  throwName: '丢法名',
  text: '文字补充',
  side: '阵营',
  imageDataUrls: '图片示意',
  keepImages: '保留图片',
};

const KEYWORD_FIELDS = ['map', 'utility', 'throwName', 'text'];
/** Accepted PUT body keys; everything else is ignored (ids/timestamps immutable). */
const UPDATABLE_FIELDS = ['map', 'side', 'utility', 'throwName', 'text', 'keepImages', 'imageDataUrls', 'imageDataUrl'];
const IMAGE_FIELD = 'imageDataUrls';
const IMAGE_ERROR_KEYS = ['imageDataUrls', 'keepImages'];

/** C0 controls except TAB/LF/CR, plus DEL and C1 controls. */
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/;

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function labelFor(field) {
  return FIELD_LABELS[field] ?? field;
}

function normalizeKeyPart(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/** Case-insensitive duplicate key: map + side + utility + throwName. */
export function duplicateKeyOf(item) {
  return [item.map, item.side, item.utility, item.throwName].map((value) => normalizeKeyPart(value)).join('\u0000');
}

function mapRank(map) {
  const index = MAP_ORDER.indexOf(map);
  return index === -1 ? MAP_ORDER.length : index;
}

/**
 * Comparator used with the stable Array#sort: map order, then side (CT first).
 * For unknown maps, compare map names with localeCompare('en'). Relative order
 * of items sharing the same map + side is preserved by sort stability.
 */
export function compareItems(a, b) {
  const rankA = mapRank(a.map);
  const rankB = mapRank(b.map);
  if (rankA !== rankB) return rankA - rankB;
  if (rankA === MAP_ORDER.length) {
    const byMap = String(a.map).localeCompare(String(b.map), 'en');
    if (byMap !== 0) return byMap;
  }
  const sideA = a.side === 'CT' ? 0 : 1;
  const sideB = b.side === 'CT' ? 0 : 1;
  return sideA - sideB;
}

/** Stable-sort a copy of items. */
export function sortItems(items) {
  return [...items].sort(compareItems);
}

/* --------------------------------------------------------------------------
   Keyword / text validation
   -------------------------------------------------------------------------- */

function cleanKeyword(field, raw, errors) {
  const label = labelFor(field);
  if (raw === undefined || raw === null) {
    errors[field] = `请填写${label}`;
    return null;
  }
  if (typeof raw !== 'string') {
    errors[field] = `${label}格式不正确，应为文本`;
    return null;
  }
  const value = raw.trim();
  if (!value) {
    errors[field] = `请填写${label}`;
    return null;
  }
  if (CONTROL_CHARS_RE.test(value)) {
    errors[field] = `${label}包含不可用的控制字符，请移除后重试`;
    return null;
  }
  const length = Array.from(value).length;
  const max = FIELD_LIMITS[field];
  if (length > max) {
    errors[field] = `${label}不能超过 ${max} 个字符（当前 ${length} 个）`;
    return null;
  }
  return value;
}

function cleanSide(raw, errors) {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    errors.side = '请选择阵营（CT 或 T）';
    return null;
  }
  if (typeof raw !== 'string') {
    errors.side = '阵营格式不正确，应为 "CT" 或 "T"';
    return null;
  }
  const value = raw.trim();
  if (value !== 'CT' && value !== 'T') {
    errors.side = '阵营只能是 CT 或 T';
    return null;
  }
  return value;
}

/**
 * Validate merged field values. `input` is the request body; `current` is the
 * existing item for updates (null on create). For updates, omitted fields fall
 * back to `current`, so the merged result is what gets validated.
 */
function validateMergedFields(body, current) {
  const errors = {};
  const values = {};

  for (const field of KEYWORD_FIELDS) {
    const raw = hasOwn(body, field) ? body[field] : current ? current[field] : undefined;
    const cleaned = cleanKeyword(field, raw, errors);
    if (cleaned !== null) values[field] = cleaned;
  }

  const sideRaw = hasOwn(body, 'side') ? body.side : current ? current.side : undefined;
  const side = cleanSide(sideRaw, errors);
  if (side !== null) values.side = side;

  return { values, errors };
}

function addFieldError(errors, field, message) {
  errors[field] = errors[field] ? `${errors[field]}；${message}` : message;
}

function buildValidationError(errors, imageStatus = 0) {
  const keys = Object.keys(errors);
  const labels = keys.map(labelFor);
  const allImageKeys = keys.length > 0 && keys.every((key) => IMAGE_ERROR_KEYS.includes(key));
  let message;
  if (keys.length === 1) {
    message = errors[keys[0]];
  } else if (allImageKeys) {
    message = IMAGE_ERROR_KEYS.map((key) => errors[key]).filter(Boolean).join('；');
  } else if (imageStatus === 413) {
    const imageKey = IMAGE_ERROR_KEYS.find((key) => errors[key]);
    const others = keys.filter((key) => !IMAGE_ERROR_KEYS.includes(key)).map(labelFor);
    if (imageKey && others.length > 0) message = `${errors[imageKey]}；另有字段需修正：${others.join('、')}`;
    else if (imageKey) message = errors[imageKey];
    else message = `请检查以下字段：${labels.join('、')}`;
  } else {
    message = `请检查以下字段：${labels.join('、')}`;
  }
  return new HttpError(imageStatus === 413 ? 413 : 400, message, { fields: errors });
}

function duplicateError(values) {
  return new HttpError(
    409,
    `已存在相同的道具 Profile：${values.map} / ${values.side} / ${values.utility} / ${values.throwName}，请修改地图、阵营、道具名或丢法名后重试`,
    {
      fields: {
        utility: '相同地图与阵营下已存在相同的「道具名 + 丢法名」组合',
        throwName: '相同地图与阵营下已存在相同的「道具名 + 丢法名」组合',
      },
    },
  );
}

/* --------------------------------------------------------------------------
   Multi-image request parsing / validation
   -------------------------------------------------------------------------- */

/**
 * Extract the raw "new image" data URLs from a body.
 * `imageDataUrls` (canonical array) wins when the property is present; the
 * legacy `imageDataUrl` is only used as a single new image when
 * `imageDataUrls` is absent. A legacy `null`/`undefined` means "no new image".
 *
 * @returns {{ present: boolean, raw: unknown[], shapeError: string | null }}
 */
function readNewImageInput(body) {
  if (hasOwn(body, 'imageDataUrls')) {
    const value = body.imageDataUrls;
    if (!Array.isArray(value)) {
      return {
        present: true,
        raw: [],
        shapeError: 'imageDataUrls 应为图片 data URL 数组（每项为 data:image/...;base64,...）',
      };
    }
    return { present: true, raw: value, shapeError: null };
  }
  if (hasOwn(body, 'imageDataUrl')) {
    const legacy = body.imageDataUrl;
    return { present: true, raw: legacy === undefined || legacy === null ? [] : [legacy], shapeError: null };
  }
  return { present: false, raw: [], shapeError: null };
}

/**
 * Validate a `keepImages` value against the current ordered image list.
 * Must be an array of unique strings, each present in `currentImages`.
 * Reordering is allowed; the returned value keeps the client's order.
 *
 * @returns {{ value: string[] | null, error: string | null }}
 */
function validateKeepImages(value, currentImages) {
  if (!Array.isArray(value)) {
    return { value: null, error: '保留图片列表（keepImages）应为图片路径数组' };
  }
  const currentSet = new Set(currentImages);
  const seen = new Set();
  for (let i = 0; i < value.length; i += 1) {
    const entry = value[i];
    if (typeof entry !== 'string') {
      return { value: null, error: `保留图片列表（keepImages）第 ${i + 1} 项不是字符串` };
    }
    if (seen.has(entry)) {
      return { value: null, error: `保留图片列表（keepImages）中存在重复的图片路径：${entry}` };
    }
    seen.add(entry);
    if (!currentSet.has(entry)) {
      return { value: null, error: `保留图片列表（keepImages）包含不存在的图片路径：${entry}` };
    }
  }
  return { value: [...value], error: null };
}

/**
 * Decode/validate every NEW image data URL. Collects readable Chinese errors
 * (indexed when there are several images), enforces the per-image limit and
 * the 64 MiB total-new budget. No files are written here.
 */
function decodeNewImages(rawList, { maxImageBytes, maxNewImageTotalBytes }) {
  const decoded = [];
  const messages = [];
  let status = 400;
  let totalBytes = 0;
  const multi = rawList.length > 1;

  for (let i = 0; i < rawList.length; i += 1) {
    const prefix = multi ? `第 ${i + 1} 张新图片：` : '';
    try {
      const image = validateImageDataUrl(rawList[i], { maxBytes: maxImageBytes });
      decoded.push(image);
      totalBytes += image.bytes;
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      messages.push(`${prefix}${err.message}`);
      if (err.status === 413) status = 413;
    }
  }

  if (totalBytes > maxNewImageTotalBytes) {
    status = 413;
    const maxMb = Math.round(maxNewImageTotalBytes / 1024 / 1024);
    messages.push(`新增图片总大小不能超过 ${maxMb} MB（当前 ${formatBytes(totalBytes)}）`);
  }

  return { decoded, messages, status, totalBytes };
}

function imageErrors(messages, status) {
  const message = messages.join('；');
  return new HttpError(status, message, { fields: { [IMAGE_FIELD]: message } });
}

/* --------------------------------------------------------------------------
   Data file read/write
   -------------------------------------------------------------------------- */

function malformedData(message, dataFile) {
  return new HttpError(500, message, { detail: dataFile });
}

const REQUIRED_TEXT_KEYS = ['id', 'map', 'side', 'utility', 'throwName', 'text'];

function normalizeLoadedImages(raw, index, dataFile) {
  // Canonical multi-image field.
  if (hasOwn(raw, 'images')) {
    if (!Array.isArray(raw.images)) {
      throw malformedData(`道具池数据文件格式异常：第 ${index + 1} 条记录的 images 应为字符串数组`, dataFile);
    }
    const images = [];
    for (let i = 0; i < raw.images.length; i += 1) {
      if (typeof raw.images[i] !== 'string') {
        throw malformedData(`道具池数据文件格式异常：第 ${index + 1} 条记录的 images 第 ${i + 1} 项不是字符串`, dataFile);
      }
      images.push(raw.images[i]);
    }
    return images;
  }
  // Legacy single-image field.
  if (typeof raw.image === 'string') return [raw.image];
  throw malformedData(`道具池数据文件格式异常：第 ${index + 1} 条记录缺少图片字段 images（或旧版 image）`, dataFile);
}

function normalizeLoadedData(parsed, dataFile) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw malformedData('道具池数据文件格式异常：顶层应为 JSON 对象', dataFile);
  }
  if (!Array.isArray(parsed.items)) {
    throw malformedData('道具池数据文件格式异常：items 应为数组', dataFile);
  }

  const fallbackTime = typeof parsed.updatedAt === 'string' && parsed.updatedAt ? parsed.updatedAt : new Date().toISOString();

  const items = parsed.items.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw malformedData(`道具池数据文件格式异常：第 ${index + 1} 条记录不是对象`, dataFile);
    }
    const missing = REQUIRED_TEXT_KEYS.filter((key) => typeof raw[key] !== 'string');
    if (missing.length > 0) {
      throw malformedData(`道具池数据文件格式异常：第 ${index + 1} 条记录缺少文本字段 ${missing.join('、')}`, dataFile);
    }
    const images = normalizeLoadedImages(raw, index, dataFile);
    return {
      id: raw.id,
      map: raw.map,
      side: raw.side,
      utility: raw.utility,
      throwName: raw.throwName,
      images,
      text: raw.text,
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : fallbackTime,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : fallbackTime,
    };
  });

  const seenIds = new Set();
  for (const item of items) {
    if (seenIds.has(item.id)) {
      throw malformedData(`道具池数据文件格式异常：存在重复的 id「${item.id}」`, dataFile);
    }
    seenIds.add(item.id);
  }

  return {
    version: Number.isFinite(parsed.version) ? parsed.version : 1,
    updatedAt: fallbackTime,
    items,
  };
}

function emptyData() {
  return { version: 1, updatedAt: new Date().toISOString(), items: [] };
}

/* --------------------------------------------------------------------------
   Store
   -------------------------------------------------------------------------- */

export function createStore(config) {
  const { dataFile, uploadsDir, maxImages, maxImageBytes, maxNewImagesTotalBytes } = config;

  let queue = Promise.resolve();

  /**
   * Run `task` exclusively. Mutations and publish's stage+commit section share
   * this lock so they never interleave; reads (GET) rely on atomic renames.
   */
  function runExclusive(task) {
    const result = queue.then(() => task());
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async function readData() {
    let raw;
    try {
      raw = await fs.readFile(dataFile, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return emptyData();
      throw new HttpError(500, `无法读取道具池数据文件：${err.message}`, { detail: dataFile });
    }
    let parsed;
    try {
      parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch (err) {
      throw malformedData(`道具池数据文件不是有效的 JSON：${err.message}`, dataFile);
    }
    return normalizeLoadedData(parsed, dataFile);
  }

  async function writeData(data) {
    const dir = path.dirname(dataFile);
    const base = path.basename(dataFile);
    const tmpPath = path.join(dir, `.${base}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    const json = `${JSON.stringify(data, null, 2)}\n`;
    try {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(tmpPath, json, 'utf8');
      await fs.rename(tmpPath, dataFile);
    } catch (err) {
      await removeFileQuietly(tmpPath);
      throw new HttpError(500, `写入道具池数据文件失败：${err.message}`, { detail: dataFile });
    }
  }

  /** Write all new uploads; if any write fails, remove the ones already written. */
  async function writeUploadsSafe(decodedImages) {
    const saved = [];
    try {
      for (const image of decodedImages) {
        saved.push(await writeUpload(uploadsDir, image));
      }
      return saved;
    } catch (err) {
      await Promise.all(saved.map((entry) => removeFileQuietly(entry.absPath)));
      throw err;
    }
  }

  /** Remove newly written uploads (used when the JSON write fails afterwards). */
  async function removeSavedUploads(saved) {
    await Promise.all(saved.map((entry) => removeFileQuietly(entry.absPath)));
  }

  /**
   * After a successful update: delete old uploads that are no longer part of
   * the resulting images AND are not referenced by any other item. Seed assets
   * and non-upload paths are ignored by cleanupUnreferencedImage.
   */
  async function cleanupRemovedImages(oldImages, newImages, resultingItems) {
    const kept = new Set(newImages);
    const attempted = new Set();
    for (const oldPath of oldImages) {
      if (kept.has(oldPath)) continue;
      if (attempted.has(oldPath)) continue;
      attempted.add(oldPath);
      await cleanupUnreferencedImage(oldPath, resultingItems, uploadsDir);
    }
  }

  async function getData() {
    return readData();
  }

  async function createItem(body) {
    return runExclusive(async () => {
      const data = await readData();
      const { values, errors } = validateMergedFields(body, null);
      const imageInput = readNewImageInput(body);

      if (imageInput.shapeError) {
        addFieldError(errors, IMAGE_FIELD, imageInput.shapeError);
      } else {
        const count = imageInput.raw.length;
        if (!imageInput.present || count === 0) {
          addFieldError(errors, IMAGE_FIELD, '至少需要 1 张图片示意（imageDataUrls）');
        } else if (count > maxImages) {
          addFieldError(errors, IMAGE_FIELD, `图片数量不能超过 ${maxImages} 张（当前 ${count} 张）`);
        }
      }
      if (Object.keys(errors).length > 0) throw buildValidationError(errors, 0);

      const rawImageDataUrls = imageInput.raw;
      const candidate = { map: values.map, side: values.side, utility: values.utility, throwName: values.throwName };
      const key = duplicateKeyOf(candidate);
      if (data.items.some((item) => duplicateKeyOf(item) === key)) throw duplicateError(candidate);

      const { decoded, messages, status } = decodeNewImages(rawImageDataUrls, {
        maxImageBytes,
        maxNewImageTotalBytes: maxNewImagesTotalBytes,
      });
      if (messages.length > 0) throw imageErrors(messages, status);

      const now = new Date().toISOString();
      const saved = await writeUploadsSafe(decoded);
      const item = {
        id: crypto.randomUUID(),
        map: values.map,
        side: values.side,
        utility: values.utility,
        throwName: values.throwName,
        images: saved.map((entry) => entry.relPath),
        text: values.text,
        createdAt: now,
        updatedAt: now,
      };

      const nextItems = sortItems([...data.items, item]);
      const nextData = {
        version: Number.isFinite(data.version) ? data.version : 1,
        updatedAt: now,
        items: nextItems,
      };

      try {
        await writeData(nextData);
      } catch (err) {
        await removeSavedUploads(saved);
        throw err;
      }
      return item;
    });
  }

  async function updateItem(id, body) {
    const provided = UPDATABLE_FIELDS.filter((field) => hasOwn(body, field));
    if (provided.length === 0) {
      throw new HttpError(
        400,
        '没有可更新的字段，请至少提供一项修改（map / side / utility / throwName / text / keepImages / imageDataUrls）',
      );
    }

    return runExclusive(async () => {
      const data = await readData();
      const index = data.items.findIndex((item) => item.id === id);
      if (index === -1) {
        throw new HttpError(404, `未找到该道具 Profile（id：${id}），可能已被删除`);
      }
      const existing = data.items[index];

      const { values, errors } = validateMergedFields(body, existing);

      const keepProvided = hasOwn(body, 'keepImages');
      const newInput = readNewImageInput(body);
      const imagesTouched = keepProvided || newInput.present;

      let keepList = [...existing.images];
      if (keepProvided) {
        const keep = validateKeepImages(body.keepImages, existing.images);
        if (keep.error) addFieldError(errors, 'keepImages', keep.error);
        else keepList = keep.value;
      }
      if (newInput.shapeError) addFieldError(errors, IMAGE_FIELD, newInput.shapeError);

      // Count checks: result = kept (or current) + new must be 1..12.
      if (imagesTouched && !errors.keepImages && !newInput.shapeError) {
        const newCount = newInput.raw.length;
        const totalCount = keepList.length + newCount;
        if (totalCount < 1) {
          addFieldError(errors, IMAGE_FIELD, '至少需要保留或添加 1 张图片示意');
          if (keepProvided) addFieldError(errors, 'keepImages', '不能移除全部当前图片（除非同时添加新图片）');
        } else if (totalCount > maxImages) {
          addFieldError(
            errors,
            IMAGE_FIELD,
            `图片总数不能超过 ${maxImages} 张（保留 ${keepList.length} 张 + 新增 ${newCount} 张）`,
          );
          if (keepProvided && keepList.length > maxImages) {
            addFieldError(errors, 'keepImages', `最多保留 ${maxImages} 张图片（当前 ${keepList.length} 张）`);
          }
        }
      }
      if (Object.keys(errors).length > 0) throw buildValidationError(errors, 0);

      const candidate = { map: values.map, side: values.side, utility: values.utility, throwName: values.throwName };
      const key = duplicateKeyOf(candidate);
      const duplicate = data.items.find((item, itemIndex) => itemIndex !== index && duplicateKeyOf(item) === key);
      if (duplicate) throw duplicateError(candidate);

      let images = [...existing.images];
      let saved = [];
      if (imagesTouched) {
        let decoded = [];
        if (newInput.raw.length > 0) {
          const decodedResult = decodeNewImages(newInput.raw, {
            maxImageBytes,
            maxNewImageTotalBytes: maxNewImagesTotalBytes,
          });
          if (decodedResult.messages.length > 0) throw imageErrors(decodedResult.messages, decodedResult.status);
          decoded = decodedResult.decoded;
        }
        saved = await writeUploadsSafe(decoded);
        images = [...keepList, ...saved.map((entry) => entry.relPath)];
      }

      const now = new Date().toISOString();
      const updated = {
        id: existing.id,
        map: values.map,
        side: values.side,
        utility: values.utility,
        throwName: values.throwName,
        images,
        text: values.text,
        createdAt: existing.createdAt || now,
        updatedAt: now,
      };

      const nextItems = [...data.items];
      nextItems[index] = updated;
      const sortedItems = sortItems(nextItems);
      const nextData = {
        version: Number.isFinite(data.version) ? data.version : 1,
        updatedAt: now,
        items: sortedItems,
      };

      try {
        await writeData(nextData);
      } catch (err) {
        await removeSavedUploads(saved);
        throw err;
      }

      if (imagesTouched) {
        // Delete old uploads that are no longer referenced by this or any other item.
        await cleanupRemovedImages(existing.images, images, sortedItems);
      }
      return updated;
    });
  }

  async function deleteItem(id) {
    return runExclusive(async () => {
      const data = await readData();
      const index = data.items.findIndex((item) => item.id === id);
      if (index === -1) {
        throw new HttpError(404, `未找到该道具 Profile（id：${id}），可能已被删除`);
      }
      const [removed] = data.items.splice(index, 1);
      const now = new Date().toISOString();
      const nextData = {
        version: Number.isFinite(data.version) ? data.version : 1,
        updatedAt: now,
        items: data.items,
      };
      await writeData(nextData);

      const imagesRemoved = [];
      const attempted = new Set();
      for (const imagePath of removed.images) {
        if (attempted.has(imagePath)) continue;
        attempted.add(imagePath);
        const fileRemoved = await cleanupUnreferencedImage(imagePath, data.items, uploadsDir);
        if (fileRemoved) imagesRemoved.push(imagePath);
      }
      return { deletedId: removed.id, imagesRemoved };
    });
  }

  return {
    getData,
    createItem,
    updateItem,
    deleteItem,
    runExclusive,
  };
}
