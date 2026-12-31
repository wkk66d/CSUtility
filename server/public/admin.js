/* ==========================================================================
   CSUtility · 道具池管理 (local admin) — vanilla ESM, no dependencies.
   All server data is rendered with textContent / DOM APIs (never innerHTML).
   ========================================================================== */

const API = '/api';
const MAX_IMAGES = 12;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_NEW_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_TEXT_CHARS = 20000;
const LIMITS = { map: 80, utility: 120, throwName: 120, text: 20000 };
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/;
const FIELD_LABELS = {
  map: '地图',
  side: '阵营',
  utility: '道具名',
  throwName: '丢法名',
  imageDataUrls: '图片示意',
  text: '文字补充',
};
const SIDE_LABEL = { CT: 'CT', T: 'T' };
const EXT_TO_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
};
const MIME_TO_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
};

const $ = (id) => document.getElementById(id);

const el = {
  publishBtn: $('publish-btn'),
  publishLabel: $('publish-btn-label'),
  liveSiteLink: $('live-site-link'),
  syncPill: $('sync-pill'),
  syncPillText: $('sync-pill-text'),
  syncMeta: $('sync-meta'),
  refreshStatusBtn: $('refresh-status-btn'),

  newItemBtn: $('new-item-btn'),
  emptyNewBtn: $('empty-new-btn'),
  poolCount: $('pool-count'),
  poolScroll: $('pool-scroll'),
  poolLoading: $('pool-loading'),
  poolEmpty: $('pool-empty'),
  poolError: $('pool-error'),
  poolErrorText: $('pool-error-text'),
  poolRetryBtn: $('pool-retry-btn'),
  poolGroups: $('pool-groups'),

  editorPanel: $('editor-panel'),
  editorEyebrow: $('editor-eyebrow'),
  editorTitle: $('editor-title'),
  editorSub: $('editor-sub'),
  editorProfile: $('editor-profile'),
  editorId: $('editor-id'),
  editorTimes: $('editor-times'),
  formBanner: $('form-banner'),
  formBannerText: $('form-banner-text'),
  form: $('editor-form'),
  mapInput: $('field-map'),
  utilityInput: $('field-utility'),
  throwInput: $('field-throwName'),
  textInput: $('field-text'),
  textCounter: $('text-counter'),
  sideGroup: $('side-group'),
  sideButtons: Array.from(document.querySelectorAll('.seg-btn')),
  imageInput: $('image-input'),
  dropzone: $('dropzone'),
  imageReq: $('image-req'),
  imageModeNote: $('image-mode-note'),
  hintImage: $('hint-image'),
  imageCount: $('image-count'),
  addImagesBtn: $('add-images-btn'),
  addImagesLabel: $('add-images-label'),
  imageCards: $('image-cards'),
  cancelEditBtn: $('cancel-edit-btn'),
  submitBtn: $('submit-btn'),
  submitLabel: $('submit-btn-label'),

  deleteDialog: $('delete-dialog'),
  deleteTargetTitle: $('delete-target-title'),
  deleteTargetMeta: $('delete-target-meta'),
  deleteError: $('delete-error'),
  deleteCancelBtn: $('delete-cancel-btn'),
  deleteConfirmBtn: $('delete-confirm-btn'),
  deleteConfirmLabel: $('delete-confirm-label'),

  publishDialog: $('publish-dialog'),
  publishDialogTitle: $('publish-dialog-title'),
  publishDialogMessage: $('publish-dialog-message'),
  publishCommit: $('publish-commit'),
  publishDetailBlock: $('publish-detail-block'),
  publishDetail: $('publish-detail'),
  copyDetailBtn: $('copy-detail-btn'),
  publishDialogClose: $('publish-dialog-close'),

  toastRegion: $('toast-region'),
};

const FIELD_UI = {
  map: { control: () => el.mapInput, error: $('err-map') },
  side: { control: () => el.sideGroup, error: $('err-side') },
  utility: { control: () => el.utilityInput, error: $('err-utility') },
  throwName: { control: () => el.throwInput, error: $('err-throwName') },
  imageDataUrls: { control: () => el.imageInput, error: $('err-imageDataUrls') },
  text: { control: () => el.textInput, error: $('err-text') },
};
const FIELD_FOCUS_ORDER = ['map', 'side', 'utility', 'throwName', 'imageDataUrls', 'text'];

const state = {
  items: [],
  listStatus: 'loading', // loading | ready | error
  listError: '',
  editingId: null,
  editingItem: null,
  existingImages: [], // ordered relative paths kept from the item being edited
  pendingImages: [], // ordered new images: { dataUrl, name, size, mime, ext }
  saving: false,
  publishing: false,
  deleting: false,
  deleteTarget: null,
  status: null,
  statusError: '',
  statusLoading: true,
  lastPublishError: null,
};

/* --------------------------------------------------------------------------
   Small helpers
   -------------------------------------------------------------------------- */

class RequestError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RequestError';
  }
}

function truncate(text, max) {
  const value = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 2)} MB`;
}

function formatDateTime(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date);
  } catch {
    return date.toLocaleString();
  }
}

function assetUrl(imagePath) {
  if (typeof imagePath !== 'string' || imagePath.trim() === '') return '';
  const cleaned = imagePath.trim().replace(/^\/+/, '');
  return `/${cleaned
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')}`;
}

/** Canonical images array of an item (defensive fallback for legacy payloads). */
function itemImages(item) {
  if (item && Array.isArray(item.images)) return item.images.filter((path) => typeof path === 'string');
  if (item && typeof item.image === 'string') return [item.image];
  return [];
}

function prefersReducedMotion() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function isNarrowLayout() {
  return window.matchMedia('(max-width: 1080px)').matches;
}

/* --------------------------------------------------------------------------
   HTTP wrapper: never assumes JSON; surfaces readable messages and details.
   -------------------------------------------------------------------------- */

async function request(path, { method = 'GET', body, timeoutMs } = {}) {
  const controller = new AbortController();
  const limit = timeoutMs ?? (method === 'GET' || method === 'HEAD' ? 15000 : 30000);
  const timer = setTimeout(() => controller.abort(), limit);
  let response;
  try {
    const init = { method, cache: 'no-store', signal: controller.signal, headers: {} };
    if (method !== 'GET' && method !== 'HEAD') init.headers['Content-Type'] = 'application/json';
    if (body !== undefined) init.body = JSON.stringify(body);
    response = await fetch(path, init);
  } catch (err) {
    if (err && err.name === 'AbortError') throw new RequestError('请求超时，请检查本地服务是否正常后重试。');
    throw new RequestError('无法连接本地服务，请确认服务仍在运行后重试。');
  } finally {
    clearTimeout(timer);
  }

  let raw = '';
  try {
    raw = await response.text();
  } catch {
    throw new RequestError('读取服务器响应失败，请重试。');
  }

  let data = null;
  let parsed = false;
  if (raw.trim() !== '') {
    try {
      data = JSON.parse(raw);
      parsed = true;
    } catch {
      parsed = false;
    }
  }
  if (!parsed) {
    const snippet = raw.trim().slice(0, 4000);
    return {
      ok: false,
      status: response.status,
      data: {
        error: response.ok
          ? `服务器返回了无法解析的响应（HTTP ${response.status}）`
          : `服务器返回了非 JSON 错误响应（HTTP ${response.status}）`,
        detail: snippet,
      },
      raw,
    };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {
      ok: false,
      status: response.status,
      data: { error: '服务器返回的数据格式异常', detail: raw.trim().slice(0, 4000) },
      raw,
    };
  }
  return { ok: response.ok, status: response.status, data, raw };
}

function normalizeError(res) {
  const data = res && res.data && typeof res.data === 'object' && !Array.isArray(res.data) ? res.data : {};
  let error = typeof data.error === 'string' && data.error.trim() ? data.error.trim() : '';
  if (!error) error = `请求失败（HTTP ${res && res.status ? res.status : '未知'}）`;
  const detail = typeof data.detail === 'string' ? data.detail.trim() : '';
  const fields = data.fields && typeof data.fields === 'object' && !Array.isArray(data.fields) ? data.fields : null;
  const commit =
    data.commit && typeof data.commit === 'object' && typeof data.commit.shortHash === 'string' ? data.commit : null;
  return { status: res && res.status ? res.status : 0, error, detail, fields, commit };
}

/* --------------------------------------------------------------------------
   Toasts
   -------------------------------------------------------------------------- */

function showToast(message, kind = 'success') {
  if (!el.toastRegion) return;
  const safeKind = kind === 'error' ? 'error' : kind === 'clean' ? 'clean' : 'success';
  const toast = document.createElement('div');
  toast.className = `toast toast-${safeKind}`;
  if (safeKind === 'error') toast.setAttribute('role', 'alert');

  const icon = document.createElement('span');
  icon.className = 'toast-icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = safeKind === 'error' ? '!' : safeKind === 'clean' ? 'i' : '✓';

  const text = document.createElement('span');
  text.className = 'toast-text';
  text.textContent = String(message ?? '');

  toast.append(icon, text);
  el.toastRegion.appendChild(toast);
  while (el.toastRegion.children.length > 4) el.toastRegion.firstElementChild.remove();

  const duration = safeKind === 'error' ? 7000 : 4500;
  setTimeout(() => {
    toast.classList.add('is-leaving');
    setTimeout(() => toast.remove(), 260);
  }, duration);
}

/* --------------------------------------------------------------------------
   Status bar
   -------------------------------------------------------------------------- */

function addSyncMeta(text, className) {
  const span = document.createElement('span');
  span.className = className ? `sync-item ${className}` : 'sync-item';
  span.textContent = text;
  el.syncMeta.appendChild(span);
  return span;
}

function addSyncSep() {
  const sep = document.createElement('span');
  sep.className = 'sync-sep';
  sep.setAttribute('aria-hidden', 'true');
  sep.textContent = '·';
  el.syncMeta.appendChild(sep);
}

function renderStatus() {
  const { status, statusError, statusLoading } = state;

  el.refreshStatusBtn.disabled = statusLoading;
  el.refreshStatusBtn.classList.toggle('is-spinning', statusLoading);
  el.refreshStatusBtn.setAttribute('aria-busy', statusLoading ? 'true' : 'false');

  const pagesUrl = status && typeof status.pagesUrl === 'string' ? status.pagesUrl : '';
  if (/^https?:\/\//i.test(pagesUrl)) {
    el.liveSiteLink.href = pagesUrl;
    el.liveSiteLink.hidden = false;
  } else {
    el.liveSiteLink.hidden = true;
  }

  const setPill = (text, variant) => {
    el.syncPill.className = `sync-pill is-${variant}`;
    el.syncPillText.textContent = text;
  };

  if (statusLoading && !status) {
    setPill('读取同步状态…', 'loading');
    el.syncMeta.replaceChildren();
    return;
  }

  if (!status || statusError) {
    setPill('状态未知', 'warning');
    el.syncMeta.replaceChildren();
    addSyncMeta(statusError || '无法读取 Git 状态', 'is-warn');
    return;
  }

  const dirty = Number.isFinite(Number(status.dirty)) ? Number(status.dirty) : 0;
  const ahead = Number.isFinite(Number(status.ahead)) ? Number(status.ahead) : 0;
  if (dirty > 0) setPill(`待发布 ${dirty} 项`, 'pending');
  else if (ahead > 0) setPill(`待推送 ${ahead} 个提交`, 'pending');
  else setPill('已同步', 'synced');

  el.syncMeta.replaceChildren();
  const branch = typeof status.branch === 'string' && status.branch ? status.branch : '';
  const branchWarn = !branch || branch !== 'main';
  addSyncMeta(branch ? `分支 ${branch}` : '分支未知', branchWarn ? 'is-warn' : '');
  if (branchWarn) {
    addSyncSep();
    addSyncMeta(branch ? '发布要求 main 分支' : '游离 HEAD，发布要求 main 分支', 'is-warn');
  }

  if (status.lastCommit && typeof status.lastCommit === 'object') {
    addSyncSep();
    const shortHash = typeof status.lastCommit.shortHash === 'string' ? status.lastCommit.shortHash : '';
    const subject = typeof status.lastCommit.subject === 'string' ? status.lastCommit.subject : '';
    const commitEl = addSyncMeta(`最近提交 ${shortHash}${subject ? ` · ${subject}` : ''}`, 'is-commit');
    const titleParts = [
      status.lastCommit.hash,
      subject,
      formatDateTime(status.lastCommit.date),
    ].filter(Boolean);
    if (titleParts.length) commitEl.title = titleParts.join('\n');
  } else {
    addSyncSep();
    addSyncMeta('暂无提交记录', '');
  }

  if (!status.remote) {
    addSyncSep();
    addSyncMeta('未配置 origin 远程', 'is-warn');
  }
}

async function loadStatus() {
  state.statusLoading = true;
  renderStatus();
  try {
    const res = await request(`${API}/status`, { method: 'GET', timeoutMs: 15000 });
    if (!res.ok) {
      throw new RequestError(normalizeError(res).error);
    }
    const data = res.data;
    state.status = data;
    state.statusError = typeof data.error === 'string' && data.error.trim() ? data.error.trim() : '';
  } catch (err) {
    state.status = null;
    state.statusError = err && err.message ? err.message : '无法读取 Git 状态';
  } finally {
    state.statusLoading = false;
    renderStatus();
  }
}

/* --------------------------------------------------------------------------
   Publish button + dialog
   -------------------------------------------------------------------------- */

function renderPublishButton() {
  const busy = state.publishing;
  const blocked = state.publishing || state.saving;
  el.publishBtn.disabled = blocked;
  el.publishBtn.classList.toggle('is-loading', busy);
  el.publishBtn.setAttribute('aria-busy', busy ? 'true' : 'false');
  el.publishBtn.setAttribute('aria-label', busy ? '正在发布到 GitHub' : '一键 Push 到 GitHub');
  el.publishLabel.textContent = busy ? '发布中…' : '一键 Push 到 GitHub';
}

function showPublishErrorDialog(failure) {
  state.lastPublishError = failure;
  const commit = failure.commit;
  el.publishDialogTitle.textContent = commit ? '推送到 GitHub 失败（本地已提交）' : '发布失败';
  el.publishDialogMessage.textContent = failure.error || '发布失败，请稍后重试。';

  if (commit && commit.shortHash) {
    el.publishCommit.hidden = false;
    el.publishCommit.textContent = `本地提交 ${commit.shortHash}${
      commit.subject ? ` · ${commit.subject}` : ''
    }。再次点击「一键 Push 到 GitHub」即可重试推送。`;
  } else {
    el.publishCommit.hidden = true;
    el.publishCommit.textContent = '';
  }

  const detail = typeof failure.detail === 'string' ? failure.detail.trim() : '';
  if (detail) {
    el.publishDetailBlock.hidden = false;
    el.publishDetail.textContent = detail;
  } else {
    el.publishDetailBlock.hidden = true;
    el.publishDetail.textContent = '';
  }
  el.copyDetailBtn.textContent = '复制详情';
  el.copyDetailBtn.disabled = !detail && !failure.error;

  if (!el.publishDialog.open) el.publishDialog.showModal();
}

async function handlePublish() {
  if (state.publishing || state.saving) return;
  state.publishing = true;
  renderPublishButton();
  let failure = null;

  try {
    const res = await request(`${API}/publish`, { method: 'POST', body: {}, timeoutMs: 150000 });
    if (res.ok && res.data && res.data.status === 'pushed') {
      const commit = res.data.commit && typeof res.data.commit === 'object' ? res.data.commit : null;
      const suffix = commit && commit.shortHash ? `（${commit.shortHash}）` : '';
      showToast(`已推送到 GitHub${suffix}，GitHub Pages 将自动更新`, 'success');
    } else if (res.ok && res.data && res.data.status === 'clean') {
      const message = typeof res.data.message === 'string' && res.data.message ? res.data.message : '没有待发布的修改';
      showToast(message, 'clean');
    } else {
      failure = normalizeError(res);
    }
  } catch (err) {
    failure = {
      status: 0,
      error: err && err.message ? err.message : '无法连接本地服务，请确认服务仍在运行后重试。',
      detail: '',
      fields: null,
      commit: null,
    };
  } finally {
    state.publishing = false;
    renderPublishButton();
  }

  if (failure) {
    showPublishErrorDialog(failure);
    showToast('发布失败，请查看错误详情', 'error');
  }

  await Promise.allSettled([loadUtilities({ silent: true }), loadStatus()]);
}

async function copyPublishDetail() {
  const failure = state.lastPublishError;
  if (!failure) return;
  const text = [failure.error, typeof failure.detail === 'string' ? failure.detail.trim() : '']
    .filter(Boolean)
    .join('\n\n');
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    el.copyDetailBtn.textContent = '已复制';
    setTimeout(() => {
      el.copyDetailBtn.textContent = '复制详情';
    }, 1800);
  } catch {
    showToast('复制失败，请手动选择错误详情文本后复制。', 'error');
  }
}

/* --------------------------------------------------------------------------
   Pool list rendering
   -------------------------------------------------------------------------- */

function makeSvgIcon(paths, viewBox = '0 0 24 24') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', viewBox);
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  return svg;
}

const THUMB_FALLBACK_ICON = ['M4 5h16v14H4z', 'm4 16 4.5-4.5 3.5 3.5 2.5-2.5L20 18', 'M8.5 9.5h.01'];

function buildRow(item, isEditing) {
  const li = document.createElement('li');
  li.className = isEditing ? 'pool-row is-editing' : 'pool-row';
  li.dataset.id = item.id;
  if (isEditing) li.setAttribute('aria-current', 'true');

  const thumb = document.createElement('div');
  thumb.className = 'row-thumb';
  const fallback = document.createElement('span');
  fallback.className = 'thumb-fallback';
  fallback.hidden = true;
  fallback.appendChild(makeSvgIcon(THUMB_FALLBACK_ICON));
  const img = document.createElement('img');
  img.alt = '';
  img.loading = 'lazy';
  img.decoding = 'async';
  img.addEventListener('error', () => {
    img.hidden = true;
    fallback.hidden = false;
  });
  img.addEventListener('load', () => {
    img.hidden = false;
    fallback.hidden = true;
  });
  const rowImages = itemImages(item);
  const firstImage = rowImages.find((path) => typeof path === 'string' && path.trim() !== '');
  if (firstImage) {
    img.src = assetUrl(firstImage);
  } else {
    img.hidden = true;
    fallback.hidden = false;
  }
  thumb.append(img, fallback);

  const main = document.createElement('div');
  main.className = 'row-main';

  const top = document.createElement('div');
  top.className = 'row-top';
  const title = document.createElement('h4');
  title.className = 'row-title';
  title.textContent = item.utility || '（未命名道具）';
  top.appendChild(title);
  if (isEditing) {
    const badge = document.createElement('span');
    badge.className = 'editing-badge';
    badge.textContent = '编辑中';
    top.appendChild(badge);
  }
  main.appendChild(top);

  const meta = document.createElement('p');
  meta.className = 'row-meta';
  const sideText = SIDE_LABEL[item.side] || (item.side ? String(item.side) : '—');
  const sideChip = document.createElement('span');
  sideChip.className = `side-chip ${
    item.side === 'CT' ? 'side-ct' : item.side === 'T' ? 'side-t' : 'side-other'
  }`;
  sideChip.textContent = sideText;
  const mapSpan = document.createElement('span');
  mapSpan.className = 'row-map';
  mapSpan.textContent = item.map || '未命名地图';
  const dot = document.createElement('span');
  dot.className = 'row-dot';
  dot.setAttribute('aria-hidden', 'true');
  dot.textContent = '·';
  const throwSpan = document.createElement('span');
  throwSpan.className = 'row-throw';
  throwSpan.textContent = item.throwName || '—';
  meta.append(sideChip, mapSpan, dot, throwSpan);
  if (rowImages.length > 1) {
    const countDot = document.createElement('span');
    countDot.className = 'row-dot';
    countDot.setAttribute('aria-hidden', 'true');
    countDot.textContent = '·';
    const countSpan = document.createElement('span');
    countSpan.className = 'row-image-count';
    countSpan.textContent = `${rowImages.length} 张图`;
    meta.append(countDot, countSpan);
  }
  main.appendChild(meta);

  const actions = document.createElement('div');
  actions.className = 'row-actions';
  const context = `${item.map || '未命名地图'} ${sideText} ${item.utility || '未命名道具'} / ${item.throwName || '—'}`;
  const editBtn = document.createElement('button');
  editBtn.type = 'button';
  editBtn.className = 'row-btn row-btn-edit';
  editBtn.dataset.action = 'edit';
  editBtn.textContent = '编辑';
  editBtn.setAttribute('aria-label', `编辑 ${context}`);
  const deleteBtn = document.createElement('button');
  deleteBtn.type = 'button';
  deleteBtn.className = 'row-btn row-btn-delete';
  deleteBtn.dataset.action = 'delete';
  deleteBtn.textContent = '删除';
  deleteBtn.setAttribute('aria-label', `删除 ${context}`);
  actions.append(editBtn, deleteBtn);

  li.append(thumb, main, actions);
  return li;
}

function buildMapGroup(map, groupItems, editingId) {
  const group = document.createElement('section');
  group.className = 'map-group';
  group.setAttribute('aria-label', `地图 ${map || '未命名地图'}`);

  const heading = document.createElement('div');
  heading.className = 'map-heading';
  const name = document.createElement('h3');
  name.className = 'map-name';
  name.textContent = map || '未命名地图';
  heading.appendChild(name);

  const counts = document.createElement('span');
  counts.className = 'map-counts';
  const ct = groupItems.filter((item) => item.side === 'CT').length;
  const t = groupItems.filter((item) => item.side === 'T').length;
  if (ct > 0) {
    const span = document.createElement('span');
    span.className = 'map-side map-side-ct';
    span.textContent = `CT ${ct}`;
    counts.appendChild(span);
  }
  if (t > 0) {
    const span = document.createElement('span');
    span.className = 'map-side map-side-t';
    span.textContent = `T ${t}`;
    counts.appendChild(span);
  }
  if (ct === 0 && t === 0) {
    const span = document.createElement('span');
    span.textContent = `${groupItems.length} 个`;
    counts.appendChild(span);
  }
  heading.appendChild(counts);
  group.appendChild(heading);

  const list = document.createElement('ul');
  list.className = 'row-list';
  for (const item of groupItems) list.appendChild(buildRow(item, item.id === editingId));
  group.appendChild(list);
  return group;
}

function renderList() {
  const { listStatus, items, editingId } = state;
  const isLoading = listStatus === 'loading';
  const isReady = listStatus === 'ready';
  const isError = listStatus === 'error';

  el.poolLoading.hidden = !isLoading;
  el.poolEmpty.hidden = !(isReady && items.length === 0);
  el.poolError.hidden = !isError;
  el.poolGroups.hidden = !(isReady && items.length > 0);
  el.poolScroll.setAttribute('aria-busy', isLoading ? 'true' : 'false');
  el.poolCount.textContent = isReady ? `共 ${items.length} 个 Profile` : isError ? '加载失败' : '加载中…';

  if (isError) {
    el.poolErrorText.textContent = state.listError || '无法加载道具池，请确认本地服务仍在运行。';
    return;
  }
  if (!isReady || items.length === 0) {
    if (isReady) el.poolGroups.replaceChildren();
    return;
  }

  const scrollTop = el.poolScroll.scrollTop;
  const fragment = document.createDocumentFragment();
  const groups = new Map();
  for (const item of items) {
    const map = typeof item.map === 'string' ? item.map : '';
    if (!groups.has(map)) groups.set(map, []);
    groups.get(map).push(item);
  }
  for (const [map, groupItems] of groups) {
    fragment.appendChild(buildMapGroup(map, groupItems, editingId));
  }
  el.poolGroups.replaceChildren(fragment);
  el.poolScroll.scrollTop = scrollTop;
}

async function loadUtilities({ silent = false } = {}) {
  if (!silent) {
    state.listStatus = 'loading';
    renderList();
  }
  try {
    const res = await request(`${API}/utilities`, { method: 'GET', timeoutMs: 15000 });
    if (!res.ok) {
      const err = normalizeError(res);
      throw new RequestError(err.error + (err.detail ? `（${truncate(err.detail, 180)}）` : ''));
    }
    const items = res.data && Array.isArray(res.data.items) ? res.data.items : null;
    if (!items) throw new RequestError('接口返回的数据格式异常：缺少 items 数组。');
    state.items = items;
    state.listStatus = 'ready';
    state.listError = '';
    renderList();
  } catch (err) {
    state.listStatus = 'error';
    state.listError = err && err.message ? err.message : '加载道具池失败';
    renderList();
  }
}

function scrollEditingRowIntoView() {
  if (!state.editingId || isNarrowLayout()) return;
  const rows = Array.from(el.poolGroups.querySelectorAll('.pool-row'));
  const row = rows.find((candidate) => candidate.dataset.id === state.editingId);
  if (row) row.scrollIntoView({ block: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
}

/* --------------------------------------------------------------------------
   Form errors / editor state
   -------------------------------------------------------------------------- */

function setFieldError(field, message) {
  const ui = FIELD_UI[field];
  if (!ui) return;
  const text = typeof message === 'string' ? message.trim() : '';
  ui.error.textContent = text;
  ui.error.hidden = !text;
  const control = ui.control();
  const container = control.closest('.field');
  if (container) container.classList.toggle('has-error', Boolean(text));
  if (text) control.setAttribute('aria-invalid', 'true');
  else control.removeAttribute('aria-invalid');
}

function clearBanner() {
  el.formBanner.hidden = true;
  el.formBannerText.textContent = '';
}

function clearErrors() {
  for (const field of Object.keys(FIELD_UI)) setFieldError(field, '');
  clearBanner();
}

function showFormErrors({ error, fields = null, detail = '' }, { focus = true } = {}) {
  let firstControl = null;
  const fieldEntries = fields && typeof fields === 'object' && !Array.isArray(fields) ? Object.entries(fields) : [];
  const fieldMap = new Map();
  const unknownMessages = [];

  for (const [field, rawMessage] of fieldEntries) {
    const message = typeof rawMessage === 'string' ? rawMessage.trim() : '';
    if (!message) continue;
    // Both image error keys share the multi-image manager + #err-imageDataUrls.
    const mappedField = field === 'keepImages' || field === 'imageDataUrl' ? 'imageDataUrls' : field;
    if (FIELD_UI[mappedField]) {
      const existing = fieldMap.get(mappedField);
      fieldMap.set(mappedField, existing ? `${existing}；${message}` : message);
    } else {
      unknownMessages.push(message);
    }
  }

  for (const field of FIELD_FOCUS_ORDER) {
    if (!fieldMap.has(field)) continue;
    setFieldError(field, fieldMap.get(field));
    if (!firstControl) firstControl = FIELD_UI[field].control();
  }

  let bannerText = typeof error === 'string' && error.trim() ? error.trim() : '';
  if (!bannerText) {
    bannerText = fieldMap.size > 0 ? '请检查标红的字段后再保存。' : '操作失败，请稍后重试。';
  }
  if (unknownMessages.length > 0) bannerText += `（${unknownMessages.join('；')}）`;
  if (fieldMap.size === 0 && detail) bannerText += `：${truncate(detail, 300)}`;

  el.formBannerText.textContent = bannerText;
  el.formBanner.hidden = false;

  if (focus) {
    if (firstControl) firstControl.focus();
    else el.formBanner.focus();
  }
}

function updateTextCounter() {
  const count = Array.from(el.textInput.value).length;
  el.textCounter.textContent = `${count} / ${MAX_TEXT_CHARS}`;
  el.textCounter.classList.toggle('is-over', count > MAX_TEXT_CHARS);
}

function setSide(side) {
  const value = side === 'T' ? 'T' : 'CT';
  for (const btn of el.sideButtons) {
    const active = btn.dataset.side === value;
    btn.setAttribute('aria-checked', active ? 'true' : 'false');
    btn.tabIndex = active ? 0 : -1;
  }
}

function getSide() {
  const active = el.sideButtons.find((btn) => btn.getAttribute('aria-checked') === 'true');
  return active ? active.dataset.side : '';
}

function renderEditorMode() {
  const isEdit = Boolean(state.editingId);
  el.editorEyebrow.textContent = isEdit ? '编辑 Profile' : '新增 Profile';
  el.editorTitle.textContent = isEdit ? '编辑道具' : '新增道具';
  el.editorSub.textContent = isEdit
    ? '修改关键词、文字或图片后保存；新增/移除图片在保存后生效，未改动图片时会保留当前图片。保存时所有字段都会重新校验。'
    : '填写地图、阵营、道具名与丢法名，上传 1–12 张图片示意并补充文字，保存后自动生成一条道具 Profile。';
  el.submitLabel.textContent = state.saving ? '保存中…' : isEdit ? '保存修改' : '保存并生成 Profile';
  el.cancelEditBtn.hidden = !isEdit;
  el.editorProfile.hidden = !isEdit;
  el.editorPanel.setAttribute('aria-busy', state.saving ? 'true' : 'false');

  if (isEdit && state.editingItem) {
    el.editorId.textContent = state.editingItem.id;
    const created = formatDateTime(state.editingItem.createdAt);
    const updated = formatDateTime(state.editingItem.updatedAt);
    const parts = [];
    if (created) parts.push(`创建 ${created}`);
    if (updated) parts.push(`更新 ${updated}`);
    el.editorTimes.textContent = parts.join(' · ') || '—';
  } else {
    el.editorId.textContent = '';
    el.editorTimes.textContent = '';
  }
}

function focusEditor() {
  if (isNarrowLayout()) {
    el.editorTitle.scrollIntoView({ block: 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    el.mapInput.focus({ preventScroll: true });
  } else {
    el.mapInput.focus();
  }
}

function resetImageInput() {
  el.imageInput.value = '';
}

function imageModeCopy() {
  const isEdit = Boolean(state.editingId);
  return {
    note: isEdit
      ? `至少保留或添加 1 张，最多 ${MAX_IMAGES} 张 · 单张 ≤ 12 MB · 单次新增合计 ≤ 64 MB`
      : `至少 1 张，最多 ${MAX_IMAGES} 张 · 单张 ≤ 12 MB · 单次新增合计 ≤ 64 MB`,
    hint: isEdit
      ? '支持 PNG / JPEG / WebP / GIF / AVIF，任意尺寸与比例；新图片会追加在当前图片之后，移除当前图片在保存后生效。'
      : '支持 PNG / JPEG / WebP / GIF / AVIF，任意尺寸与比例；可一次选择或拖入多张图片。',
  };
}

function setCardImage(img, fallback, fallbackTitle, fallbackText, src, kind) {
  img.hidden = false;
  fallback.hidden = true;
  img.onload = () => {
    img.hidden = false;
    fallback.hidden = true;
  };
  img.onerror = () => {
    img.hidden = true;
    fallback.hidden = false;
    fallbackTitle.textContent = kind === 'existing' ? '图片无法加载' : '预览加载失败';
    fallbackText.textContent = kind === 'existing' ? '文件可能不存在或无法读取' : '请重新选择图片';
  };
  img.removeAttribute('src');
  img.src = src;
}

/**
 * Build one ordered image card. `entry` is either
 *   { kind: 'existing', index, path } or { kind: 'pending', index, pending }.
 * Cards expose data-kind / data-index on `.image-card` and `.image-card-remove`.
 */
function buildImageCard(entry) {
  const isExisting = entry.kind === 'existing';
  const li = document.createElement('li');
  li.className = 'image-card';
  li.dataset.kind = entry.kind;
  li.dataset.index = String(entry.index);
  if (isExisting) li.dataset.path = entry.path;
  else li.dataset.name = entry.pending.name;

  const media = document.createElement('div');
  media.className = 'image-card-media';
  const img = document.createElement('img');
  img.className = 'image-card-img';
  img.alt = '';
  img.decoding = 'async';
  const fallback = document.createElement('div');
  fallback.className = 'image-card-fallback';
  fallback.hidden = true;
  fallback.appendChild(makeSvgIcon(THUMB_FALLBACK_ICON));
  const fallbackTitle = document.createElement('strong');
  const fallbackText = document.createElement('span');
  fallback.append(fallbackTitle, fallbackText);
  media.append(img, fallback);

  const body = document.createElement('div');
  body.className = 'image-card-body';
  const stateEl = document.createElement('span');
  stateEl.className = isExisting ? 'image-card-state' : 'image-card-state is-pending';
  stateEl.textContent = isExisting ? '当前图片' : '新图片（待保存）';
  const metaEl = document.createElement('span');
  metaEl.className = 'image-card-meta';
  const order = `第 ${entry.index + 1} 张`;

  if (isExisting) {
    img.alt = `当前图片 ${entry.index + 1}：${entry.path}`;
    metaEl.textContent = `${order} · ${entry.path}`;
    setCardImage(img, fallback, fallbackTitle, fallbackText, assetUrl(entry.path), 'existing');
  } else {
    const pending = entry.pending;
    img.alt = `新图片 ${entry.index + 1}：${pending.name}`;
    metaEl.textContent = `${order} · ${pending.name} · ${formatBytes(pending.size)} · 保存时上传`;
    setCardImage(img, fallback, fallbackTitle, fallbackText, pending.dataUrl, 'pending');
  }

  const actions = document.createElement('div');
  actions.className = 'image-card-actions';
  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'image-card-remove';
  removeBtn.dataset.action = 'remove-image';
  removeBtn.dataset.kind = entry.kind;
  removeBtn.dataset.index = String(entry.index);
  if (isExisting) removeBtn.dataset.path = entry.path;
  removeBtn.textContent = '移除';
  removeBtn.setAttribute(
    'aria-label',
    `移除第 ${entry.index + 1} 张${isExisting ? '当前图片' : '新图片（待保存）'}：${
      isExisting ? entry.path : entry.pending.name
    }`,
  );
  actions.appendChild(removeBtn);

  body.append(stateEl, metaEl, actions);
  li.append(media, body);
  return li;
}

/**
 * Render the multi-image manager: count, add button, ordered cards
 * (existing kept images first, then pending new images), hints and empty state.
 * Removing a card only mutates state; nothing is sent to the API until save.
 */
function renderImageManager() {
  const existing = state.existingImages;
  const pending = state.pendingImages;
  const total = existing.length + pending.length;
  const { note, hint } = imageModeCopy();

  el.imageReq.hidden = false;
  el.imageModeNote.textContent = note;
  el.hintImage.textContent = hint;

  el.imageCount.textContent = `${total} / ${MAX_IMAGES} 张`;
  el.imageCount.classList.toggle('is-full', total >= MAX_IMAGES);
  el.imageCount.classList.toggle('is-zero', total === 0);
  el.dropzone.classList.toggle('has-image', total > 0);

  const addLabel = total === 0 ? '添加图片' : '继续添加';
  el.addImagesLabel.textContent = addLabel;
  el.addImagesBtn.setAttribute('aria-label', addLabel);
  el.addImagesBtn.disabled = state.saving || total >= MAX_IMAGES;

  el.imageCards.hidden = total === 0;
  const fragment = document.createDocumentFragment();
  existing.forEach((path, index) => fragment.appendChild(buildImageCard({ kind: 'existing', index, path })));
  pending.forEach((entry, index) =>
    fragment.appendChild(buildImageCard({ kind: 'pending', index, pending: entry })),
  );
  el.imageCards.replaceChildren(fragment);
}

function populateForm(item) {
  el.mapInput.value = typeof item.map === 'string' ? item.map : '';
  el.utilityInput.value = typeof item.utility === 'string' ? item.utility : '';
  el.throwInput.value = typeof item.throwName === 'string' ? item.throwName : '';
  el.textInput.value = typeof item.text === 'string' ? item.text : '';
  setSide(item.side === 'T' ? 'T' : 'CT');
  updateTextCounter();
}

function resetToCreate({ focus = true } = {}) {
  state.editingId = null;
  state.editingItem = null;
  state.existingImages = [];
  state.pendingImages = [];
  resetImageInput();
  clearErrors();
  el.form.reset();
  el.mapInput.value = '';
  el.utilityInput.value = '';
  el.throwInput.value = '';
  el.textInput.value = '';
  setSide('CT');
  updateTextCounter();
  renderEditorMode();
  renderImageManager();
  renderList();
  if (focus) focusEditor();
}

function loadItemIntoEditor(item) {
  if (state.saving || state.deleting) return;
  state.editingId = item.id;
  state.editingItem = item;
  state.existingImages = itemImages(item);
  state.pendingImages = [];
  resetImageInput();
  clearErrors();
  populateForm(item);
  renderEditorMode();
  renderImageManager();
  renderList();
  focusEditor();
  scrollEditingRowIntoView();
}

function handleNewItem() {
  if (state.saving || state.deleting) return;
  if (state.editingId) {
    resetToCreate();
    return;
  }
  focusEditor();
}

/* --------------------------------------------------------------------------
   Image selection
   -------------------------------------------------------------------------- */

function validateImageFile(file) {
  if (!file) return { ok: false, error: '请选择图片文件。' };
  const name = typeof file.name === 'string' ? file.name : '';
  const dot = name.lastIndexOf('.');
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
  let mime = typeof file.type === 'string' ? file.type.trim().toLowerCase() : '';
  if (mime === 'image/jpg') mime = 'image/jpeg';
  if (!mime) mime = EXT_TO_MIME[ext] || '';

  if (mime === 'image/svg+xml' || ext === 'svg') {
    return { ok: false, error: '不支持 SVG 图片，请选择 PNG / JPEG / WebP / GIF / AVIF 图片。' };
  }
  if (!MIME_TO_EXT[mime]) {
    return { ok: false, error: '仅支持 PNG、JPEG、WebP、GIF、AVIF 格式的图片。' };
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return { ok: false, error: '图片文件为空或无法读取，请重新选择。' };
  }
  if (file.size > MAX_IMAGE_BYTES) {
    return {
      ok: false,
      error: `图片不能超过 12 MB（当前 ${formatBytes(file.size)}），请压缩后重试。`,
    };
  }
  return { ok: true, mime, ext: MIME_TO_EXT[mime] };
}

function readFileAsDataUrl(file, mime) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new RequestError('读取图片失败，请重新选择。'));
    reader.onload = () => {
      const raw = typeof reader.result === 'string' ? reader.result : '';
      const comma = raw.indexOf(',');
      if (!raw.startsWith('data:') || comma === -1) {
        reject(new RequestError('读取图片失败，请重新选择。'));
        return;
      }
      // `mime` is already a full MIME type (image/png, image/jpeg, ...).
      resolve(`data:${mime};base64,${raw.slice(comma + 1)}`);
    };
    reader.readAsDataURL(file);
  });
}

/**
 * Validate + read a batch of selected/dropped files and append the accepted
 * ones as pending images. Per-file limits (type, 12 MiB), the 12-image total
 * and the 64 MiB pending-total budget are enforced here with readable inline
 * errors; accepted files are still added when other files in the batch fail.
 */
async function handleImageFiles(fileList) {
  if (state.saving) return;
  const files = Array.from(fileList || []);
  if (files.length === 0) return;
  clearBanner();
  setFieldError('imageDataUrls', '');

  const errors = [];
  let added = 0;
  let pendingBytes = state.pendingImages.reduce((sum, entry) => sum + entry.size, 0);
  const multi = files.length > 1;

  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    const prefix = multi ? `第 ${i + 1} 个文件（${file && file.name ? file.name : '未命名'}）：` : '';
    const check = validateImageFile(file);
    if (!check.ok) {
      errors.push(`${prefix}${check.error}`);
      continue;
    }
    const currentTotal = state.existingImages.length + state.pendingImages.length;
    if (currentTotal >= MAX_IMAGES) {
      errors.push(
        multi
          ? `最多 ${MAX_IMAGES} 张图片，已忽略剩余 ${files.length - i} 个文件`
          : `最多 ${MAX_IMAGES} 张图片，请先移除部分图片后再添加`,
      );
      break;
    }
    if (pendingBytes + file.size > MAX_NEW_TOTAL_BYTES) {
      errors.push(
        `${prefix}新增图片合计不能超过 64 MB（已选 ${formatBytes(pendingBytes)}，本张 ${formatBytes(file.size)}）`,
      );
      continue;
    }
    try {
      const dataUrl = await readFileAsDataUrl(file, check.mime);
      state.pendingImages.push({
        dataUrl,
        name: file.name || `image.${check.ext}`,
        size: file.size,
        mime: check.mime,
        ext: check.ext,
      });
      pendingBytes += file.size;
      added += 1;
    } catch (err) {
      errors.push(`${prefix}${err && err.message ? err.message : '读取图片失败，请重新选择。'}`);
    }
  }

  if (added > 0) {
    setFieldError('imageDataUrls', '');
    clearBanner();
    renderImageManager();
  }
  if (errors.length > 0) {
    setFieldError('imageDataUrls', errors.join('；'));
  }
}

/* --------------------------------------------------------------------------
   Save
   -------------------------------------------------------------------------- */

function collectFormValues() {
  return {
    map: el.mapInput.value.trim(),
    side: getSide(),
    utility: el.utilityInput.value.trim(),
    throwName: el.throwInput.value.trim(),
    text: el.textInput.value.trim(),
  };
}

function checkLength(field, value, errors) {
  const label = FIELD_LABELS[field];
  if (!value) {
    errors[field] = `请填写${label}`;
    return;
  }
  if (CONTROL_CHARS_RE.test(value)) {
    errors[field] = `${label}包含不可用的控制字符，请移除后重试`;
    return;
  }
  const length = Array.from(value).length;
  if (length > LIMITS[field]) {
    errors[field] = `${label}不能超过 ${LIMITS[field]} 个字符（当前 ${length} 个）`;
  }
}

function validateClient(values) {
  const errors = {};
  checkLength('map', values.map, errors);
  if (values.side !== 'CT' && values.side !== 'T') errors.side = '请选择阵营（CT 或 T）';
  checkLength('utility', values.utility, errors);
  checkLength('throwName', values.throwName, errors);
  checkLength('text', values.text, errors);

  const total = state.existingImages.length + state.pendingImages.length;
  if (total < 1) {
    errors.imageDataUrls = '请至少保留或添加 1 张图片作为示意图';
  } else if (total > MAX_IMAGES) {
    errors.imageDataUrls = `图片总数不能超过 ${MAX_IMAGES} 张（当前 ${total} 张），请移除部分图片后再保存`;
  } else {
    const oversized = state.pendingImages.find((entry) => entry.size > MAX_IMAGE_BYTES);
    if (oversized) {
      errors.imageDataUrls = `图片不能超过 12 MB（${oversized.name}：${formatBytes(oversized.size)}），请压缩后重试`;
    } else {
      const pendingBytes = state.pendingImages.reduce((sum, entry) => sum + entry.size, 0);
      if (pendingBytes > MAX_NEW_TOTAL_BYTES) {
        errors.imageDataUrls = `新增图片合计不能超过 64 MB（当前 ${formatBytes(pendingBytes)}），请移除部分新图片后再保存`;
      }
    }
  }
  return errors;
}

function setSaving(saving) {
  state.saving = saving;
  el.form.classList.toggle('is-saving', saving);
  el.form.setAttribute('aria-busy', saving ? 'true' : 'false');
  for (const control of el.form.querySelectorAll('input, textarea, button')) {
    control.disabled = saving;
  }
  el.newItemBtn.disabled = saving;
  el.emptyNewBtn.disabled = saving;
  el.submitBtn.classList.toggle('is-loading', saving);
  renderEditorMode();
  renderImageManager();
  renderPublishButton();
}

async function handleSubmit(event) {
  event.preventDefault();
  if (state.saving || state.deleting) return;

  clearErrors();
  const isEdit = Boolean(state.editingId);
  const values = collectFormValues();
  const errors = validateClient(values);
  if (Object.keys(errors).length > 0) {
    showFormErrors({ error: '请检查标红的字段后再保存。', fields: errors }, { focus: true });
    return;
  }

  const payload = {
    map: values.map,
    side: values.side,
    utility: values.utility,
    throwName: values.throwName,
    text: values.text,
  };
  const newImageDataUrls = state.pendingImages.map((entry) => entry.dataUrl);
  if (isEdit) {
    // Existing kept images (in their current order) + appended new images.
    payload.keepImages = [...state.existingImages];
    payload.imageDataUrls = newImageDataUrls;
  } else {
    payload.imageDataUrls = newImageDataUrls;
  }

  setSaving(true);
  let item = null;
  let failure = null;

  try {
    const res = isEdit
      ? await request(`${API}/utilities/${encodeURIComponent(state.editingId)}`, {
          method: 'PUT',
          body: payload,
          timeoutMs: 60000,
        })
      : await request(`${API}/utilities`, { method: 'POST', body: payload, timeoutMs: 60000 });

    if (!res.ok) {
      failure = normalizeError(res);
      failure.notFound = res.status === 404 && isEdit;
    } else {
      const returned = res.data && res.data.item;
      if (!returned || typeof returned !== 'object' || typeof returned.id !== 'string') {
        failure = {
          status: res.status,
          error: '服务器返回的数据格式异常，请刷新页面后重试。',
          detail: '',
          fields: null,
          commit: null,
        };
      } else {
        item = returned;
      }
    }
  } catch (err) {
    failure = {
      status: 0,
      error: err && err.message ? err.message : '保存失败，请检查本地服务是否仍在运行后重试。',
      detail: '',
      fields: null,
      commit: null,
    };
  } finally {
    setSaving(false);
  }

  if (failure) {
    // Keep every typed value and the selected images untouched.
    showFormErrors({ error: failure.error, fields: failure.fields, detail: failure.detail }, { focus: true });
    if (failure.notFound) {
      await Promise.allSettled([loadUtilities({ silent: true }), loadStatus()]);
      el.formBanner.focus();
    }
    return;
  }

  // Success: the form now edits the persisted profile.
  state.editingId = item.id;
  state.editingItem = item;
  state.existingImages = itemImages(item);
  state.pendingImages = [];
  resetImageInput();
  clearErrors();
  populateForm(item);
  renderEditorMode();
  renderImageManager();
  renderList();
  showToast(isEdit ? '修改已保存' : '道具 Profile 已生成', 'success');
  await Promise.allSettled([loadUtilities({ silent: true }), loadStatus()]);
  scrollEditingRowIntoView();
  el.submitBtn.focus({ preventScroll: true });
}

/* --------------------------------------------------------------------------
   Delete
   -------------------------------------------------------------------------- */

function setDeleteLoading(loading) {
  state.deleting = loading;
  el.deleteConfirmBtn.classList.toggle('is-loading', loading);
  el.deleteConfirmBtn.disabled = loading;
  el.deleteCancelBtn.disabled = loading;
  el.deleteConfirmLabel.textContent = loading ? '删除中…' : '确认删除';
  el.deleteDialog.setAttribute('aria-busy', loading ? 'true' : 'false');
}

function openDeleteDialog(item) {
  state.deleteTarget = item;
  el.deleteTargetTitle.textContent = item.utility || '（未命名道具）';
  el.deleteTargetMeta.textContent = `${item.map || '未命名地图'} · ${item.side || '—'} · 丢法：${
    item.throwName || '—'
  }`;
  el.deleteError.hidden = true;
  el.deleteError.textContent = '';
  setDeleteLoading(false);
  if (!el.deleteDialog.open) el.deleteDialog.showModal();
}

async function confirmDelete() {
  if (state.deleting) return;
  const target = state.deleteTarget;
  if (!target) return;

  el.deleteError.hidden = true;
  el.deleteError.textContent = '';
  setDeleteLoading(true);
  let failure = null;
  let ok = false;

  try {
    const res = await request(`${API}/utilities/${encodeURIComponent(target.id)}`, {
      method: 'DELETE',
      timeoutMs: 30000,
    });
    if (res.ok) ok = true;
    else failure = normalizeError(res);
  } catch (err) {
    failure = {
      status: 0,
      error: err && err.message ? err.message : '无法连接本地服务，请确认服务仍在运行后重试。',
      detail: '',
      fields: null,
      commit: null,
    };
  } finally {
    setDeleteLoading(false);
  }

  if (failure) {
    if (failure.status === 404) {
      if (el.deleteDialog.open) el.deleteDialog.close();
      showToast('该道具已被删除（可能在其他窗口操作），列表已刷新。', 'error');
      await Promise.allSettled([loadUtilities({ silent: true }), loadStatus()]);
      el.newItemBtn.focus();
      return;
    }
    el.deleteError.textContent = failure.error || '删除失败，请稍后重试。';
    el.deleteError.hidden = false;
    return;
  }

  if (!ok) return;
  const wasEditing = state.editingId === target.id;
  if (el.deleteDialog.open) el.deleteDialog.close();
  state.deleteTarget = null;
  if (wasEditing) resetToCreate({ focus: false });
  showToast(`已删除「${target.utility || '未命名道具'} / ${target.throwName || '—'}」`, 'success');
  await Promise.allSettled([loadUtilities({ silent: true }), loadStatus()]);
  el.newItemBtn.focus();
}

/* --------------------------------------------------------------------------
   Event wiring
   -------------------------------------------------------------------------- */

function bindEvents() {
  el.publishBtn.addEventListener('click', () => {
    void handlePublish();
  });
  el.refreshStatusBtn.addEventListener('click', () => {
    if (state.statusLoading) return;
    void loadStatus();
  });

  el.newItemBtn.addEventListener('click', handleNewItem);
  el.emptyNewBtn.addEventListener('click', handleNewItem);
  el.cancelEditBtn.addEventListener('click', () => {
    if (state.saving || state.deleting) return;
    resetToCreate();
  });

  el.form.addEventListener('submit', (event) => {
    void handleSubmit(event);
  });

  el.poolRetryBtn.addEventListener('click', () => {
    void loadUtilities();
  });

  el.poolGroups.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest('button[data-action]') : null;
    if (!target) return;
    const row = target.closest('.pool-row');
    if (!row) return;
    const item = state.items.find((candidate) => candidate.id === row.dataset.id);
    if (!item) return;
    if (state.saving || state.deleting) return;
    if (target.dataset.action === 'edit') {
      if (row.classList.contains('is-editing')) {
        focusEditor();
        return;
      }
      loadItemIntoEditor(item);
    } else if (target.dataset.action === 'delete') {
      openDeleteDialog(item);
    }
  });

  // Side selector: click + arrow keys (roving tabindex, radiogroup semantics).
  for (const btn of el.sideButtons) {
    btn.addEventListener('click', () => {
      if (state.saving) return;
      setSide(btn.dataset.side);
      setFieldError('side', '');
      clearBanner();
    });
    btn.addEventListener('keydown', (event) => {
      if (event.key === ' ' || event.key === 'Enter') return;
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
      event.preventDefault();
      if (state.saving) return;
      const next = btn.dataset.side === 'CT' ? 'T' : 'CT';
      setSide(next);
      setFieldError('side', '');
      clearBanner();
      const target = el.sideButtons.find((candidate) => candidate.dataset.side === next);
      if (target) target.focus();
    });
  }

  // Text inputs clear their own error and the banner while typing.
  el.mapInput.addEventListener('input', () => {
    setFieldError('map', '');
    clearBanner();
  });
  el.utilityInput.addEventListener('input', () => {
    setFieldError('utility', '');
    clearBanner();
  });
  el.throwInput.addEventListener('input', () => {
    setFieldError('throwName', '');
    clearBanner();
  });
  el.textInput.addEventListener('input', () => {
    setFieldError('text', '');
    clearBanner();
    updateTextCounter();
  });

  // Multi-image input: multi-select, add button, per-card remove, drag & drop.
  el.imageInput.addEventListener('change', () => {
    const files = el.imageInput.files ? Array.from(el.imageInput.files) : [];
    resetImageInput();
    if (files.length === 0 || state.saving) return;
    void handleImageFiles(files);
  });

  el.addImagesBtn.addEventListener('click', () => {
    if (state.saving) return;
    const total = state.existingImages.length + state.pendingImages.length;
    if (total >= MAX_IMAGES) {
      setFieldError('imageDataUrls', `最多 ${MAX_IMAGES} 张图片，请先移除部分图片后再添加`);
      return;
    }
    el.imageInput.click();
  });

  el.imageCards.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest('.image-card-remove') : null;
    if (!target || state.saving) return;
    const kind = target.dataset.kind;
    const index = Number.parseInt(target.dataset.index || '', 10);
    if (!Number.isInteger(index) || index < 0) return;
    if (kind === 'existing') {
      if (index >= state.existingImages.length) return;
      state.existingImages.splice(index, 1);
    } else if (kind === 'pending') {
      if (index >= state.pendingImages.length) return;
      state.pendingImages.splice(index, 1);
    } else {
      return;
    }
    // Removal only updates form state; nothing is sent to the API until save.
    setFieldError('imageDataUrls', '');
    clearBanner();
    renderImageManager();
  });

  for (const type of ['dragenter', 'dragover']) {
    el.dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      el.dropzone.classList.add('is-dragover');
    });
  }
  for (const type of ['dragleave', 'dragend']) {
    el.dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      event.stopPropagation();
      el.dropzone.classList.remove('is-dragover');
    });
  }
  el.dropzone.addEventListener('drop', (event) => {
    event.preventDefault();
    event.stopPropagation();
    el.dropzone.classList.remove('is-dragover');
    if (state.saving) return;
    const files = event.dataTransfer ? Array.from(event.dataTransfer.files || []) : [];
    if (files.length > 0) void handleImageFiles(files);
  });

  // Dropping a file outside the dropzone must never navigate away from the page.
  window.addEventListener('dragover', (event) => {
    if (event.dataTransfer && Array.from(event.dataTransfer.types || []).includes('Files')) event.preventDefault();
  });
  window.addEventListener('drop', (event) => {
    if (event.dataTransfer && Array.from(event.dataTransfer.types || []).includes('Files')) event.preventDefault();
  });

  // Delete dialog.
  el.deleteCancelBtn.addEventListener('click', () => {
    if (state.deleting) return;
    if (el.deleteDialog.open) el.deleteDialog.close();
  });
  el.deleteConfirmBtn.addEventListener('click', () => {
    void confirmDelete();
  });
  el.deleteDialog.addEventListener('cancel', (event) => {
    if (state.deleting) {
      event.preventDefault();
      return;
    }
    el.deleteError.hidden = true;
    el.deleteError.textContent = '';
  });
  el.deleteDialog.addEventListener('close', () => {
    if (state.deleting) setDeleteLoading(false);
    state.deleteTarget = null;
    el.deleteError.hidden = true;
    el.deleteError.textContent = '';
  });

  // Publish error dialog.
  el.publishDialogClose.addEventListener('click', () => {
    if (el.publishDialog.open) el.publishDialog.close();
  });
  el.copyDetailBtn.addEventListener('click', () => {
    void copyPublishDetail();
  });
  el.publishDialog.addEventListener('close', () => {
    el.copyDetailBtn.textContent = '复制详情';
    state.lastPublishError = null;
  });

  // Backdrop click closes dialogs (except while a delete is in flight).
  for (const dialog of [el.deleteDialog, el.publishDialog]) {
    dialog.addEventListener('click', (event) => {
      if (event.target !== dialog) return;
      if (dialog === el.deleteDialog && state.deleting) return;
      dialog.close();
    });
  }
}

async function init() {
  bindEvents();
  renderEditorMode();
  renderImageManager();
  updateTextCounter();
  renderPublishButton();
  renderList();
  renderStatus();
  await Promise.allSettled([loadUtilities(), loadStatus()]);
}

init();
