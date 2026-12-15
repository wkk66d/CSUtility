import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { HttpError } from './errors.mjs';
import {
  cleanupUnreferencedImage,
  normalizeImageRef,
  removeFileQuietly,
  validateImageDataUrl,
  writeUpload,
} from './images.mjs';

/**
 * Utility pool data store.
 *
 * Source of truth: <docs>/data/utilities.json
 * Shape: { version: 1, updatedAt: ISO, items: [{ id, map, side, utility,
 * throwName, image, text, createdAt, updatedAt }] }
 *
 * - All mutations run through a serialized async mutex (see `withLock`), so
 *   concurrent HTTP requests cannot interleave read-modify-write cycles.
 * - The JSON file is written atomically (temp file in the same directory +
 *   rename) and only after a new upload has been written, so a failed save
 *   never leaves an orphan image behind.
 * - The array is kept stable-sorted by map order then side (CT before T);
 *   relative order within the same map + side is preserved.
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
  imageDataUrl: '图片示意',
};

const KEYWORD_FIELDS = ['map', 'utility', 'throwName', 'text'];
const UPDATABLE_FIELDS = ['map', 'side', 'utility', 'throwName', 'text', 'imageDataUrl'];
const IMAGE_FIELD = 'imageDataUrl';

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

function buildValidationError(errors, imageStatus) {
  const keys = Object.keys(errors);
  const labels = keys.map(labelFor);
  let message;
  if (keys.length === 1) {
    message = errors[keys[0]];
  } else if (imageStatus === 413 && errors[IMAGE_FIELD]) {
    const others = keys.filter((key) => key !== IMAGE_FIELD).map(labelFor);
    message = `${errors[IMAGE_FIELD]}；另有字段需修正：${others.join('、')}`;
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

function malformedData(message, dataFile) {
  return new HttpError(500, message, { detail: dataFile });
}

function normalizeLoadedData(parsed, dataFile) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw malformedData('道具池数据文件格式异常：顶层应为 JSON 对象', dataFile);
  }
  if (!Array.isArray(parsed.items)) {
    throw malformedData('道具池数据文件格式异常：items 应为数组', dataFile);
  }

  const fallbackTime = typeof parsed.updatedAt === 'string' && parsed.updatedAt ? parsed.updatedAt : new Date().toISOString();
  const requiredKeys = ['id', 'map', 'side', 'utility', 'throwName', 'image', 'text'];

  const items = parsed.items.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw malformedData(`道具池数据文件格式异常：第 ${index + 1} 条记录不是对象`, dataFile);
    }
    const missing = requiredKeys.filter((key) => typeof raw[key] !== 'string');
    if (missing.length > 0) {
      throw malformedData(`道具池数据文件格式异常：第 ${index + 1} 条记录缺少文本字段 ${missing.join('、')}`, dataFile);
    }
    return {
      id: raw.id,
      map: raw.map,
      side: raw.side,
      utility: raw.utility,
      throwName: raw.throwName,
      image: raw.image,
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

export function createStore(config) {
  const { dataFile, uploadsDir, maxImageBytes } = config;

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
      if (err && err.code === 'ENOENT') {
        return { version: 1, updatedAt: new Date().toISOString(), items: [] };
      }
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

  async function getData() {
    return readData();
  }

  async function createItem(body) {
    return runExclusive(async () => {
      const data = await readData();
      const { values, errors } = validateMergedFields(body, null);
      let imageStatus = 0;

      const hasImage = hasOwn(body, IMAGE_FIELD) && body[IMAGE_FIELD] !== undefined && body[IMAGE_FIELD] !== null && body[IMAGE_FIELD] !== '';
      if (!hasImage) {
        errors[IMAGE_FIELD] = '请上传图片示意（必填）';
      }

      let validatedImage = null;
      if (hasImage) {
        try {
          validatedImage = validateImageDataUrl(body[IMAGE_FIELD], { maxBytes: maxImageBytes });
        } catch (err) {
          if (!(err instanceof HttpError)) throw err;
          errors[IMAGE_FIELD] = err.message;
          imageStatus = Math.max(imageStatus, err.status || 400);
        }
      }

      if (Object.keys(errors).length > 0) throw buildValidationError(errors, imageStatus);

      const candidate = { map: values.map, side: values.side, utility: values.utility, throwName: values.throwName };
      const key = duplicateKeyOf(candidate);
      if (data.items.some((item) => duplicateKeyOf(item) === key)) throw duplicateError(candidate);

      const now = new Date().toISOString();
      const savedImage = await writeUpload(uploadsDir, validatedImage);
      const item = {
        id: crypto.randomUUID(),
        map: values.map,
        side: values.side,
        utility: values.utility,
        throwName: values.throwName,
        image: savedImage.relPath,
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
        // Never leave a freshly uploaded image behind if the JSON write failed.
        await removeFileQuietly(savedImage.absPath);
        throw err;
      }
      return item;
    });
  }

  async function updateItem(id, body) {
    const provided = UPDATABLE_FIELDS.filter((field) => hasOwn(body, field));
    if (provided.length === 0) {
      throw new HttpError(400, '没有可更新的字段，请至少提供一项修改（map / side / utility / throwName / text / imageDataUrl）');
    }

    return runExclusive(async () => {
      const data = await readData();
      const index = data.items.findIndex((item) => item.id === id);
      if (index === -1) {
        throw new HttpError(404, `未找到该道具 Profile（id：${id}），可能已被删除`);
      }
      const existing = data.items[index];

      const { values, errors } = validateMergedFields(body, existing);
      let imageStatus = 0;
      let validatedImage = null;
      let replaceImage = false;

      if (hasOwn(body, IMAGE_FIELD)) {
        replaceImage = true;
        try {
          validatedImage = validateImageDataUrl(body[IMAGE_FIELD], { maxBytes: maxImageBytes });
        } catch (err) {
          if (!(err instanceof HttpError)) throw err;
          errors[IMAGE_FIELD] = err.message;
          imageStatus = Math.max(imageStatus, err.status || 400);
        }
      }

      if (Object.keys(errors).length > 0) throw buildValidationError(errors, imageStatus);

      const candidate = { map: values.map, side: values.side, utility: values.utility, throwName: values.throwName };
      const key = duplicateKeyOf(candidate);
      const duplicate = data.items.find((item, itemIndex) => itemIndex !== index && duplicateKeyOf(item) === key);
      if (duplicate) throw duplicateError(candidate);

      const now = new Date().toISOString();
      let savedImage = null;
      if (replaceImage) savedImage = await writeUpload(uploadsDir, validatedImage);

      const updated = {
        id: existing.id,
        map: values.map,
        side: values.side,
        utility: values.utility,
        throwName: values.throwName,
        image: savedImage ? savedImage.relPath : existing.image,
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
        if (savedImage) await removeFileQuietly(savedImage.absPath);
        throw err;
      }

      if (savedImage && normalizeImageRef(existing.image) !== normalizeImageRef(savedImage.relPath)) {
        await cleanupUnreferencedImage(existing.image, sortedItems, uploadsDir);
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
      const imageDeleted = await cleanupUnreferencedImage(removed.image, data.items, uploadsDir);
      return { deletedId: removed.id, imageDeleted };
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
