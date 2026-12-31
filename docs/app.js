/* CSUtility frontend — zero-dependency static app.
   Data is always rendered with textContent; nothing from data becomes HTML.
   Navigation is a folder tree: map → side → utility (folders) → throw (file). */

const DATA_URL = './data/utilities.json';
const DEFAULT_TITLE = 'CSUtility · CS2 道具库';
const SIDE_ORDER = ['CT', 'T'];
const SVG_NS = 'http://www.w3.org/2000/svg';
const LIGHTBOX_PAD = 26; // lightbox plate padding (12px x2) + border (1px x2)

const els = {
  navTree: document.getElementById('nav-tree'),
  sidebarFoot: document.getElementById('sidebar-foot'),
  view: document.getElementById('view'),
  detailTemplate: document.getElementById('detail-template'),
  lightbox: document.getElementById('lightbox'),
  lightboxClose: document.getElementById('lightbox-close'),
  lightboxFigure: document.getElementById('lightbox-figure'),
  lightboxImage: document.getElementById('lightbox-image'),
  lightboxControls: document.getElementById('lightbox-controls'),
  lightboxPrev: document.getElementById('lightbox-prev'),
  lightboxNext: document.getElementById('lightbox-next'),
  lightboxCounter: document.getElementById('lightbox-counter'),
};

const state = {
  maps: [],
  map: null,
  side: null,
  utility: null,
  profile: null,
  loadToken: 0,
};

// Persistent tree state: the DOM is built once per data load and then only
// synced in place, so toggles never rebuild rows or steal focus.
const tree = {
  root: null,
  open: new Set(), // ids of expanded folders
  folders: new Map(), // id -> { id, kind, map, side, utility, button, group, list }
  files: new Map(), // id -> { id, map, side, utility, profile, button }
  ids: { map: new WeakMap(), side: new WeakMap(), utility: new WeakMap(), profile: new WeakMap() },
};

let lightboxTrigger = null;
let lightboxItems = []; // valid loaded gallery entries at open time
let lightboxIndex = 0;
let lightboxProfile = null;

const isLocalHost = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(location.hostname);

/* ---------- Small DOM helpers ---------- */

function createEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function createIcon(name, className) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', `icon ${className}`);
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#icon-${name}`);
  svg.append(use);
  return svg;
}

function createStateRule() {
  const rule = createEl('span', 'state-rule');
  rule.setAttribute('aria-hidden', 'true');
  return rule;
}

/* ---------- Data shaping (order-preserving, tolerant) ---------- */

function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const text = (value) => (typeof value === 'string' ? value.trim() : '');
  const map = text(raw.map);
  const side = text(raw.side).toUpperCase();
  const utility = text(raw.utility);
  const throwName = text(raw.throwName);
  if (!map || !utility || !throwName || !SIDE_ORDER.includes(side)) return null;

  // Canonical `images: string[]`; legacy rows carry a single `image` string.
  // Non-string / empty entries are dropped and order is preserved.
  let imageList = [];
  if (Array.isArray(raw.images)) {
    imageList = raw.images.filter((value) => typeof value === 'string' && value.trim() !== '').map((value) => value.trim());
  } else if (typeof raw.images === 'string' && raw.images.trim() !== '') {
    imageList = [raw.images.trim()];
  } else if (typeof raw.image === 'string' && raw.image.trim() !== '') {
    imageList = [raw.image.trim()];
  }

  return {
    map,
    side,
    utility,
    throwName,
    images: imageList,
    text: typeof raw.text === 'string' ? raw.text : '',
  };
}

// Groups items into map → side (fixed CT, T) → utility → throw.
// Maps, utilities and throws keep the order in which they first appear.
function buildHierarchy(rawItems) {
  const mapIndex = new Map();
  for (const raw of rawItems) {
    const item = normalizeItem(raw);
    if (!item) continue;

    let map = mapIndex.get(item.map);
    if (!map) {
      map = { name: item.map, sideIndex: new Map() };
      mapIndex.set(item.map, map);
    }

    let side = map.sideIndex.get(item.side);
    if (!side) {
      side = { name: item.side, utilityIndex: new Map() };
      map.sideIndex.set(item.side, side);
    }

    let utility = side.utilityIndex.get(item.utility);
    if (!utility) {
      utility = { name: item.utility, throws: [] };
      side.utilityIndex.set(item.utility, utility);
    }

    utility.throws.push(item);
  }

  return [...mapIndex.values()].map((map) => ({
    name: map.name,
    sides: SIDE_ORDER.filter((name) => map.sideIndex.has(name)).map((name) => ({
      name,
      utilities: [...map.sideIndex.get(name).utilityIndex.values()],
    })),
  }));
}

/* ---------- Hash ↔ selection ---------- */

function readHashParams() {
  const raw = location.hash.startsWith('#') ? location.hash.slice(1) : location.hash;
  const params = new URLSearchParams(raw);
  return {
    map: (params.get('map') ?? '').trim(),
    side: (params.get('side') ?? '').trim().toUpperCase(),
    utility: (params.get('utility') ?? '').trim(),
    throwName: (params.get('throw') ?? '').trim(),
  };
}

function selectionHash(selection) {
  const params = new URLSearchParams();
  params.set('map', selection.map.name);
  params.set('side', selection.side.name);
  params.set('utility', selection.utility.name);
  params.set('throw', selection.profile.throwName);
  return `#${params.toString()}`;
}

function writeSelectionHash(selection) {
  const hash = selectionHash(selection);
  if (location.hash !== hash) {
    history.replaceState(null, '', hash);
  }
}

// Restores a hash only when it identifies a real profile; any partial, stale
// or unknown hash falls back to the first profile (and the caller normalizes
// the hash to that selection).
function resolveSelection(names) {
  if (state.maps.length === 0) return null;
  for (const map of state.maps) {
    if (map.name !== names.map) continue;
    for (const side of map.sides) {
      if (side.name !== names.side) continue;
      for (const utility of side.utilities) {
        if (utility.name !== names.utility) continue;
        const profile = utility.throws.find((candidate) => candidate.throwName === names.throwName);
        if (profile) return { map, side, utility, profile };
      }
    }
  }
  const map = state.maps[0];
  const side = map.sides[0];
  const utility = side.utilities[0];
  return { map, side, utility, profile: utility.throws[0] };
}

/* ---------- Tree model ---------- */

function resetTreeData() {
  tree.root = null;
  tree.open = new Set();
  tree.folders = new Map();
  tree.files = new Map();
  tree.ids = { map: new WeakMap(), side: new WeakMap(), utility: new WeakMap(), profile: new WeakMap() };
}

function createTreeEmpty() {
  const mark = createEl('span', 'tree-empty', '—');
  mark.setAttribute('aria-hidden', 'true');
  return mark;
}

function clearTree() {
  resetTreeData();
  els.navTree.replaceChildren(createTreeEmpty());
}

// Ids of the three ancestor folders of a selection.
function selectionIds(selection) {
  return [
    tree.ids.map.get(selection.map),
    tree.ids.side.get(selection.side),
    tree.ids.utility.get(selection.utility),
  ].filter(Boolean);
}

// First leaf below a folder: map → first available side → first utility → first throw.
function firstLeafOfFolder(folder) {
  if (folder.kind === 'map') {
    const side = folder.map.sides[0];
    const utility = side.utilities[0];
    return { map: folder.map, side, utility, profile: utility.throws[0] };
  }
  if (folder.kind === 'side') {
    const utility = folder.side.utilities[0];
    return { map: folder.map, side: folder.side, utility, profile: utility.throws[0] };
  }
  return {
    map: folder.map,
    side: folder.side,
    utility: folder.utility,
    profile: folder.utility.throws[0],
  };
}

function createLabel(text, kind) {
  return createEl('span', `tree-label tree-label--${kind}`, text);
}

function createGroup(folder) {
  const group = createEl('div', 'tree-group');
  group.id = `tree-group-${folder.id}`;
  group.setAttribute('role', 'group');
  group.setAttribute('aria-labelledby', `tree-btn-${folder.id}`);
  group.hidden = true;

  const list = createEl('ul', 'tree-branch');
  group.append(list);
  folder.group = group;
  folder.list = list;
  return group;
}

function createFolderRow(folder, label) {
  const button = document.createElement('button');
  button.type = 'button';
  button.id = `tree-btn-${folder.id}`;
  button.className = `tree-row tree-row--folder tree-folder tree-row--${folder.kind}`;
  button.setAttribute('data-kind', folder.kind);
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-controls', `tree-group-${folder.id}`);
  button.append(createIcon('chevron', 'tree-chevron'));

  if (folder.kind === 'map') {
    // Map folders use a folded-map glyph instead of the generic folder.
    button.append(createIcon('map', 'tree-map-icon'));
    button.setAttribute('data-icon', 'map');
  } else if (folder.kind === 'side') {
    // CT = shield (blue), T = crosshair (amber); semantic colors live in CSS.
    const isCT = folder.side.name === 'CT';
    button.append(
      createIcon(
        isCT ? 'shield' : 'crosshair',
        `tree-side-icon tree-side-icon--${isCT ? 'ct' : 't'}`
      )
    );
    button.setAttribute('data-icon', isCT ? 'shield' : 'crosshair');
  } else {
    // Utility folders keep the generic closed/open folder icons.
    button.append(
      createIcon('folder-closed', 'tree-folder-icon tree-folder-icon--closed'),
      createIcon('folder-open', 'tree-folder-icon tree-folder-icon--open')
    );
    button.setAttribute('data-icon', 'folder');
  }

  button.append(createLabel(label, folder.kind));
  button.addEventListener('click', () => handleFolderClick(folder));
  return button;
}

function createFileRow(file, label) {
  const button = document.createElement('button');
  button.type = 'button';
  button.id = `tree-btn-${file.id}`;
  button.className = 'tree-row tree-row--file tree-file';
  button.setAttribute('data-kind', 'file');
  button.setAttribute('data-icon', 'file');

  const spacer = createEl('span', 'tree-chevron-space');
  spacer.setAttribute('aria-hidden', 'true');
  button.append(spacer, createIcon('file', 'tree-file-icon'), createLabel(label, 'file'));
  button.addEventListener('click', () => handleFileClick(file));
  return button;
}

// Builds the full tree once. `selection` (optional) becomes the only open path.
function buildTree(selection) {
  resetTreeData();
  if (state.maps.length === 0) {
    els.navTree.replaceChildren(createTreeEmpty());
    return;
  }

  const rootList = createEl('ul', 'tree-branch tree-branch--root');
  let mapIndex = 0;

  for (const map of state.maps) {
    const mapId = `m${mapIndex}`;
    const mapFolder = { id: mapId, kind: 'map', map, side: null, utility: null };
    tree.ids.map.set(map, mapId);
    mapFolder.button = createFolderRow(mapFolder, map.name);
    tree.folders.set(mapId, mapFolder);
    const mapItem = createEl('li', 'tree-node');
    mapItem.append(mapFolder.button, createGroup(mapFolder));

    let sideIndex = 0;
    for (const side of map.sides) {
      const sideId = `${mapId}s${sideIndex}`;
      const sideFolder = { id: sideId, kind: 'side', map, side, utility: null };
      tree.ids.side.set(side, sideId);
      sideFolder.button = createFolderRow(sideFolder, side.name);
      tree.folders.set(sideId, sideFolder);
      const sideItem = createEl('li', 'tree-node');
      sideItem.append(sideFolder.button, createGroup(sideFolder));

      let utilityIndex = 0;
      for (const utility of side.utilities) {
        const utilityId = `${sideId}u${utilityIndex}`;
        const utilityFolder = { id: utilityId, kind: 'utility', map, side, utility };
        tree.ids.utility.set(utility, utilityId);
        utilityFolder.button = createFolderRow(utilityFolder, utility.name);
        tree.folders.set(utilityId, utilityFolder);
        const utilityItem = createEl('li', 'tree-node');
        utilityItem.append(utilityFolder.button, createGroup(utilityFolder));

        let throwIndex = 0;
        for (const profile of utility.throws) {
          const fileId = `${utilityId}f${throwIndex}`;
          const file = { id: fileId, kind: 'file', map, side, utility, profile };
          tree.ids.profile.set(profile, fileId);
          file.button = createFileRow(file, profile.throwName);
          tree.files.set(fileId, file);
          const fileItem = createEl('li', 'tree-node');
          fileItem.append(file.button);
          utilityFolder.list.append(fileItem);
          throwIndex++;
        }

        sideFolder.list.append(utilityItem);
        utilityIndex++;
      }

      mapFolder.list.append(sideItem);
      sideIndex++;
    }

    rootList.append(mapItem);
    mapIndex++;
  }

  tree.root = rootList;
  els.navTree.replaceChildren(rootList);

  if (selection) {
    tree.open = new Set(selectionIds(selection));
  }
}

// In-place sync: expansion, hidden groups, active ancestors and the active file.
function syncTree() {
  if (!tree.root) return;

  const activeMapId = state.map ? tree.ids.map.get(state.map) : null;
  const activeSideId = state.side ? tree.ids.side.get(state.side) : null;
  const activeUtilityId = state.utility ? tree.ids.utility.get(state.utility) : null;
  const activeFileId = state.profile ? tree.ids.profile.get(state.profile) : null;

  for (const folder of tree.folders.values()) {
    const open = tree.open.has(folder.id);
    folder.button.setAttribute('aria-expanded', open ? 'true' : 'false');
    folder.group.hidden = !open;

    const ancestor =
      (folder.kind === 'map' && folder.id === activeMapId) ||
      (folder.kind === 'side' && folder.id === activeSideId) ||
      (folder.kind === 'utility' && folder.id === activeUtilityId);

    folder.button.classList.toggle('is-ancestor', ancestor);
    if (ancestor) {
      folder.button.setAttribute('data-active-ancestor', 'true');
    } else {
      folder.button.removeAttribute('data-active-ancestor');
    }
    folder.group.classList.toggle('is-active-branch', ancestor);
  }

  for (const file of tree.files.values()) {
    const active = file.id === activeFileId;
    if (active) {
      file.button.setAttribute('aria-current', 'true');
    } else {
      file.button.removeAttribute('aria-current');
    }
    file.button.classList.toggle('is-active', active);
  }
}

/* ---------- Selection actions ---------- */

// Keeps the active file visible inside whichever ancestor actually scrolls
// (the sidebar on desktop, the capped tree on mobile) without scrolling the
// page or disturbing focus.
function revealActiveFile() {
  if (!tree.root || !state.profile) return;
  const id = tree.ids.profile.get(state.profile);
  const file = id ? tree.files.get(id) : null;
  if (!file || !file.button.isConnected) return;

  let scroller = file.button.parentElement;
  while (scroller && scroller !== document.body) {
    const style = getComputedStyle(scroller);
    if (/(auto|scroll)/.test(style.overflowY) && scroller.scrollHeight > scroller.clientHeight + 1) {
      break;
    }
    scroller = scroller.parentElement;
  }
  if (!scroller || scroller === document.body) return;

  const view = scroller.getBoundingClientRect();
  const row = file.button.getBoundingClientRect();
  const pad = 10;
  if (row.top < view.top + pad) {
    scroller.scrollTop -= view.top + pad - row.top;
  } else if (row.bottom > view.bottom - pad) {
    scroller.scrollTop += row.bottom - (view.bottom - pad);
  }
}

function applySelection(selection, { updateHash = true, rebuildTree = false } = {}) {
  state.map = selection.map;
  state.side = selection.side;
  state.utility = selection.utility;
  state.profile = selection.profile;

  if (rebuildTree) {
    // Fresh data: only the active path is expanded.
    buildTree(selection);
  } else {
    // Keep every other open branch; just make sure the selected path is visible.
    for (const id of selectionIds(selection)) tree.open.add(id);
  }
  syncTree();
  renderDetail(selection.profile);
  revealActiveFile();

  if (updateHash) writeSelectionHash(selection);
}

// Expanded folder → collapse only (selection, hash and detail are untouched).
// Collapsed folder → expand it and select its first leaf, opening the path.
function handleFolderClick(folder) {
  if (tree.open.has(folder.id)) {
    tree.open.delete(folder.id);
    syncTree();
    return;
  }
  applySelection(firstLeafOfFolder(folder), { updateHash: true });
}

function handleFileClick(file) {
  if (state.profile === file.profile) {
    syncTree();
    return;
  }
  applySelection(
    { map: file.map, side: file.side, utility: file.utility, profile: file.profile },
    { updateHash: true }
  );
}

/* ---------- Detail rendering ---------- */

// Builds one fallback card (used for zero images and when every image fails).
function createFallbackCard(index) {
  const figure = createEl('figure', 'image-card');
  figure.dataset.imageIndex = String(index);
  figure.dataset.imageState = 'empty';

  const fallback = createEl('div', 'image-fallback');
  const mark = createEl('span', 'image-fallback-mark');
  mark.setAttribute('aria-hidden', 'true');
  fallback.append(mark, createEl('span', undefined, '图片暂缺'));
  figure.append(fallback);
  return figure;
}

// When every image in a multi-image gallery failed, keep exactly one fallback card.
function collapseFailedGallery(galleryState) {
  const keep = galleryState.cards[0];
  for (const card of galleryState.cards) {
    if (card !== keep) card.figure.remove();
  }
  galleryState.cards = keep ? [keep] : [];
  galleryState.gallery.dataset.imageCount = String(galleryState.cards.length);
  galleryState.gallery.dataset.validCount = '0';
}

// Section 02: stacked 16:9 cards, one per image. Each card resolves independently:
// loaded → clickable image; failed → 图片暂缺 fallback; all failed → one fallback card.
function setupGallery(article, profile) {
  const gallery = article.querySelector('.image-gallery');
  const description = `${profile.utility} · ${profile.throwName}`;
  const sources = profile.images;
  const galleryState = {
    profile,
    description,
    gallery,
    cards: [],
    pending: 0,
    valid: 0,
    total: sources.length,
  };

  const updateCounts = () => {
    gallery.dataset.imageCount = String(gallery.children.length);
    gallery.dataset.validCount = String(galleryState.valid);
  };

  if (sources.length === 0) {
    gallery.append(createFallbackCard(0));
    updateCounts();
    return;
  }

  galleryState.pending = sources.length;
  const multi = sources.length > 1;

  sources.forEach((src, index) => {
    const figure = createEl('figure', 'image-card');
    figure.dataset.imageIndex = String(index);
    figure.dataset.imageState = 'pending';

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'image-button';
    button.dataset.imageIndex = String(index);
    button.setAttribute(
      'aria-label',
      multi
        ? `查看大图（第 ${index + 1} 张，共 ${sources.length} 张）：${description}`
        : `查看大图：${description}`
    );

    const fallback = createEl('div', 'image-fallback');
    fallback.hidden = true;
    const mark = createEl('span', 'image-fallback-mark');
    mark.setAttribute('aria-hidden', 'true');
    fallback.append(mark, createEl('span', undefined, '图片暂缺'));
    figure.append(button, fallback);

    const card = { index, src, loaded: false, failed: false, figure, button, fallback, image: null };

    const image = document.createElement('img');
    image.className = 'profile-image';
    image.alt = multi
      ? `${description} 示意图（第 ${index + 1} 张，共 ${sources.length} 张）`
      : `${description} 示意图`;
    image.decoding = 'async';
    image.draggable = false;
    card.image = image;
    button.append(image);

    const markFailed = () => {
      if (card.loaded || card.failed) return;
      card.failed = true;
      galleryState.pending -= 1;
      figure.dataset.imageState = 'failed';
      button.hidden = true;
      fallback.hidden = false;
      updateCounts();
      if (galleryState.pending === 0 && galleryState.valid === 0) {
        collapseFailedGallery(galleryState);
      }
    };

    image.addEventListener('load', () => {
      if (card.loaded || card.failed) return;
      if (image.naturalWidth <= 0 || image.naturalHeight <= 0) {
        markFailed();
        return;
      }
      card.loaded = true;
      galleryState.pending -= 1;
      galleryState.valid += 1;
      figure.dataset.imageState = 'loaded';
      updateCounts();
    });
    image.addEventListener('error', markFailed);
    button.addEventListener('click', () => openGalleryLightbox(galleryState, card));

    galleryState.cards.push(card);
    gallery.append(figure);
    image.src = src;
  });

  updateCounts();
}

// Only loaded cards join the lightbox gallery; the clicked card decides the start index.
function openGalleryLightbox(galleryState, card) {
  if (els.lightbox.open || !card.loaded || card.failed) return;
  const valid = galleryState.cards.filter(
    (candidate) =>
      candidate.loaded &&
      !candidate.failed &&
      candidate.image &&
      candidate.image.complete &&
      candidate.image.naturalWidth > 0 &&
      candidate.image.naturalHeight > 0
  );
  const index = valid.indexOf(card);
  if (index < 0 || valid.length === 0) return;
  openLightbox(galleryState.profile, valid.map((candidate) => candidate.src), index, card.button);
}

function renderDetail(profile) {
  const fragment = els.detailTemplate.content.cloneNode(true);
  const article = fragment.querySelector('.detail');
  article.dataset.side = profile.side;

  article.querySelector('.context-map').textContent = profile.map;
  article.querySelector('.context-side').textContent = profile.side;
  article.querySelector('.utility-title').textContent = profile.utility;
  article.querySelector('.throw-name').textContent = profile.throwName;
  article.querySelector('.profile-text').textContent = profile.text;

  setupGallery(article, profile);
  els.view.replaceChildren(fragment);
  document.title = `${profile.utility} · ${profile.throwName} | CSUtility`;
}

/* ---------- Loading / empty / error views ---------- */

function resetSelectionState() {
  state.map = null;
  state.side = null;
  state.utility = null;
  state.profile = null;
}

function showLoading() {
  const view = createEl('div', 'state state--loading');
  view.setAttribute('role', 'status');
  view.append(createStateRule(), createEl('p', 'state-title', '加载中…'));
  els.view.replaceChildren(view);
  document.title = DEFAULT_TITLE;
}

function showEmpty() {
  const view = createEl('div', 'state state--empty');
  view.setAttribute('role', 'status');
  view.append(createStateRule(), createEl('p', 'state-title', '暂无道具'));
  els.view.replaceChildren(view);
  document.title = DEFAULT_TITLE;
}

function showError() {
  const view = createEl('div', 'state state--error');
  view.setAttribute('role', 'alert');

  const retry = createEl('button', 'retry-button', '重试');
  retry.type = 'button';
  retry.addEventListener('click', () => loadData());

  view.append(createStateRule(), createEl('p', 'state-title', '道具数据加载失败'), retry);
  els.view.replaceChildren(view);
  document.title = DEFAULT_TITLE;
}

/* ---------- Data loading ---------- */

async function loadData() {
  const token = ++state.loadToken;

  state.maps = [];
  resetSelectionState();
  clearTree();
  showLoading();

  try {
    const response = await fetch(DATA_URL, { cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    if (token !== state.loadToken) return;

    const items = payload && Array.isArray(payload.items) ? payload.items : [];
    const maps = buildHierarchy(items);

    if (maps.length === 0) {
      state.maps = [];
      resetSelectionState();
      clearTree();
      showEmpty();
      return;
    }

    state.maps = maps;
    const selection = resolveSelection(readHashParams());
    applySelection(selection, { rebuildTree: true, updateHash: true });
  } catch {
    if (token !== state.loadToken) return;
    state.maps = [];
    resetSelectionState();
    clearTree();
    showError();
  }
}

function handleHashChange() {
  if (state.maps.length === 0) return;
  const selection = resolveSelection(readHashParams());
  if (!selection) return;
  if (els.lightbox.open) els.lightbox.close();
  // Adds the selected path to the open set; other open branches stay open.
  applySelection(selection, { updateHash: true });
}

/* ---------- Lightbox (single image or multi-image gallery) ---------- */

function sizeLightboxImage() {
  const image = els.lightboxImage;
  const fitWidth = Math.max(160, Math.min(1120, window.innerWidth * 0.88) - LIGHTBOX_PAD);
  // Leave room at the bottom for the gallery controls (prev / counter / next).
  const fitHeight = Math.max(
    120,
    Math.min(window.innerHeight - 170, window.innerHeight * 0.78, 720) - LIGHTBOX_PAD
  );

  let width = fitWidth;
  let height = fitHeight;

  const naturalWidth = image.naturalWidth;
  const naturalHeight = image.naturalHeight;
  if (naturalWidth > 0 && naturalHeight > 0) {
    const scale = Math.min(fitWidth / naturalWidth, fitHeight / naturalHeight);
    width = naturalWidth * scale;
    height = naturalHeight * scale;
  }

  els.lightboxFigure.style.width = `${Math.round(width + LIGHTBOX_PAD)}px`;
  els.lightboxFigure.style.height = `${Math.round(height + LIGHTBOX_PAD)}px`;
}

function closeLightbox() {
  if (els.lightbox.open) els.lightbox.close();
}

// Renders the lightbox image at `index` (wrapped) and updates labels/counter/controls.
function showLightboxImage(index) {
  const total = lightboxItems.length;
  if (total === 0 || !lightboxProfile) return;

  lightboxIndex = ((index % total) + total) % total;
  const description = `${lightboxProfile.utility} · ${lightboxProfile.throwName}`;
  const current = lightboxIndex + 1;
  const multi = total > 1;

  els.lightbox.setAttribute(
    'aria-label',
    multi ? `图片预览（${current} / ${total}）：${description}` : `图片预览：${description}`
  );
  els.lightbox.dataset.index = String(current);
  els.lightbox.dataset.total = String(total);
  els.lightboxImage.alt = multi
    ? `${description} 示意图（第 ${current} 张，共 ${total} 张）`
    : `${description} 示意图`;
  els.lightboxImage.src = lightboxItems[lightboxIndex];
  els.lightboxFigure.style.width = '';
  els.lightboxFigure.style.height = '';

  if (multi) {
    els.lightboxControls.hidden = false;
    els.lightboxCounter.textContent = `${current} / ${total}`;
    els.lightboxCounter.dataset.current = String(current);
    els.lightboxCounter.dataset.total = String(total);
  } else {
    els.lightboxControls.hidden = true;
  }

  sizeLightboxImage();
}

function stepLightbox(delta) {
  if (!els.lightbox.open || lightboxItems.length < 2) return;
  showLightboxImage(lightboxIndex + delta);
}

function openLightbox(profile, items, index, trigger) {
  if (els.lightbox.open || !items || items.length === 0) return;

  lightboxProfile = profile;
  lightboxItems = items;
  lightboxIndex = Math.min(Math.max(index, 0), items.length - 1);
  lightboxTrigger = trigger;

  document.body.classList.add('is-locked');
  els.lightbox.showModal();
  showLightboxImage(lightboxIndex);
  els.lightboxClose.focus({ preventScroll: true });
}

function initLightbox() {
  els.lightboxClose.addEventListener('click', closeLightbox);
  els.lightboxPrev.addEventListener('click', () => stepLightbox(-1));
  els.lightboxNext.addEventListener('click', () => stepLightbox(1));

  // The dialog covers the viewport; any click that lands on the dialog itself
  // (not on the close button, image plate or gallery controls) is a backdrop click.
  els.lightbox.addEventListener('click', (event) => {
    if (event.target === els.lightbox) closeLightbox();
  });

  els.lightbox.addEventListener('close', () => {
    document.body.classList.remove('is-locked');
    lightboxItems = [];
    lightboxProfile = null;
    lightboxIndex = 0;
    els.lightboxControls.hidden = true;
    const trigger = lightboxTrigger;
    lightboxTrigger = null;
    if (trigger && trigger.isConnected) trigger.focus({ preventScroll: true });
  });

  els.lightboxImage.addEventListener('load', () => {
    if (els.lightbox.open) sizeLightboxImage();
  });

  els.lightboxImage.addEventListener('error', () => {
    if (els.lightbox.open) closeLightbox();
  });

  // Arrow keys navigate the gallery (wrapping); single-image lightbox ignores them.
  document.addEventListener('keydown', (event) => {
    if (!els.lightbox.open || lightboxItems.length < 2) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      stepLightbox(-1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      stepLightbox(1);
    }
  });

  window.addEventListener('resize', () => {
    if (els.lightbox.open) sizeLightboxImage();
  });
}

/* ---------- Boot ---------- */

function init() {
  if (isLocalHost) els.sidebarFoot.hidden = false;

  initLightbox();
  window.addEventListener('hashchange', handleHashChange);
  loadData();
}

init();
