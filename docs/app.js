/* CSUtility frontend — zero-dependency static app.
   Data is always rendered with textContent; nothing from data becomes HTML. */

const DATA_URL = './data/utilities.json';
const DEFAULT_TITLE = 'CSUtility · CS2 道具库';
const SIDE_ORDER = ['CT', 'T'];
const EMPTY_MARK = '—';
const LIGHTBOX_PAD = 26; // figure padding (12px x2) + border (1px x2)

const els = {
  navMaps: document.getElementById('nav-maps'),
  navSides: document.getElementById('nav-sides'),
  navUtilities: document.getElementById('nav-utilities'),
  navThrows: document.getElementById('nav-throws'),
  sidebarFoot: document.getElementById('sidebar-foot'),
  view: document.getElementById('view'),
  detailTemplate: document.getElementById('detail-template'),
  lightbox: document.getElementById('lightbox'),
  lightboxClose: document.getElementById('lightbox-close'),
  lightboxFigure: document.getElementById('lightbox-figure'),
  lightboxImage: document.getElementById('lightbox-image'),
};

const state = {
  maps: [],
  map: null,
  side: null,
  utility: null,
  profile: null,
  loadToken: 0,
};

const navRefs = {
  maps: [],
  sides: [],
  utilities: [],
  throws: [],
};

const navKeys = {
  sides: undefined,
  utilities: undefined,
  throws: undefined,
};

let lightboxTrigger = null;

const isLocalHost = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(location.hostname);

/* ---------- Small DOM helpers ---------- */

function createEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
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
  return {
    map,
    side,
    utility,
    throwName,
    image: typeof raw.image === 'string' ? raw.image.trim() : '',
    text: typeof raw.text === 'string' ? raw.text : '',
  };
}

// Groups items into maps → sides (fixed CT, T) → utilities → throws.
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

/* ---------- Selection actions (cascade: map → side → utility → throw) ---------- */

function applySelection(selection, { rebuild = false, updateHash = true } = {}) {
  state.map = selection.map;
  state.side = selection.side;
  state.utility = selection.utility;
  state.profile = selection.profile;

  if (rebuild) {
    rebuildAllNav();
  } else {
    renderNav();
  }
  renderDetail(selection.profile);

  if (updateHash) writeSelectionHash(selection);
}

function chooseMap(map) {
  const side = map.sides[0];
  const utility = side.utilities[0];
  applySelection({ map, side, utility, profile: utility.throws[0] });
}

function chooseSide(side) {
  const map = state.map;
  if (!map) return;
  const utility = side.utilities[0];
  applySelection({ map, side, utility, profile: utility.throws[0] });
}

function chooseUtility(utility) {
  const map = state.map;
  const side = state.side;
  if (!map || !side) return;
  applySelection({ map, side, utility, profile: utility.throws[0] });
}

function chooseThrow(profile) {
  const map = state.map;
  const side = state.side;
  const utility = state.utility;
  if (!map || !side || !utility) return;
  applySelection({ map, side, utility, profile });
}

/* ---------- Sidebar navigation ---------- */

function createNavButton(label, className, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.setAttribute('aria-pressed', 'false');
  button.append(createEl('span', 'nav-item-text', label));
  button.addEventListener('click', onClick);
  return button;
}

function createNavEmpty() {
  const mark = createEl('span', 'nav-empty', EMPTY_MARK);
  mark.setAttribute('aria-hidden', 'true');
  return mark;
}

// Replaces a list's buttons while keeping keyboard focus inside it when the
// rebuild was caused by a hash change rather than a click in another list.
function commitList(host, entries, { empty = false } = {}) {
  const hadFocus = host.contains(document.activeElement);
  const nodes = entries.map((entry) => entry.button);
  if (empty && nodes.length === 0) nodes.push(createNavEmpty());
  host.replaceChildren(...nodes);

  if (!hadFocus) return;
  const active = entries.find(
    ({ button }) => button.getAttribute('aria-pressed') === 'true' && !button.disabled
  );
  if (active) active.button.focus({ preventScroll: true });
}

function buildMapButtons() {
  const entries = state.maps.map((map) => {
    const button = createNavButton(map.name, 'nav-item nav-map', () => chooseMap(map));
    button.setAttribute('aria-pressed', state.map === map ? 'true' : 'false');
    return { item: map, button };
  });
  navRefs.maps = entries;
  commitList(els.navMaps, entries, { empty: true });
}

function syncMapButtons() {
  for (const { item, button } of navRefs.maps) {
    button.setAttribute('aria-pressed', state.map === item ? 'true' : 'false');
  }
}

function buildSideButtons() {
  const map = state.map;
  const entries = SIDE_ORDER.map((sideName) => {
    const side = map ? map.sides.find((candidate) => candidate.name === sideName) ?? null : null;
    const button = createNavButton(
      sideName,
      `nav-item nav-side nav-side--${sideName.toLowerCase()}`,
      () => {
        if (side) chooseSide(side);
      }
    );
    button.disabled = !side;
    button.setAttribute('aria-pressed', side && state.side === side ? 'true' : 'false');
    return { item: side, button };
  });
  navRefs.sides = entries;
  commitList(els.navSides, entries);
}

function syncSideButtons() {
  for (const { item, button } of navRefs.sides) {
    const active = Boolean(item) && item === state.side && !button.disabled;
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
}

function buildUtilityButtons() {
  const utilities = state.side ? state.side.utilities : [];
  const entries = utilities.map((utility) => {
    const button = createNavButton(utility.name, 'nav-item nav-utility', () => chooseUtility(utility));
    button.setAttribute('aria-pressed', state.utility === utility ? 'true' : 'false');
    return { item: utility, button };
  });
  navRefs.utilities = entries;
  commitList(els.navUtilities, entries, { empty: true });
}

function syncUtilityButtons() {
  for (const { item, button } of navRefs.utilities) {
    button.setAttribute('aria-pressed', state.utility === item ? 'true' : 'false');
  }
}

function buildThrowButtons() {
  const throws = state.utility ? state.utility.throws : [];
  const entries = throws.map((profile) => {
    const button = createNavButton(profile.throwName, 'nav-item nav-throw', () =>
      chooseThrow(profile)
    );
    button.setAttribute('aria-pressed', state.profile === profile ? 'true' : 'false');
    return { item: profile, button };
  });
  navRefs.throws = entries;
  commitList(els.navThrows, entries, { empty: true });
}

function syncThrowButtons() {
  for (const { item, button } of navRefs.throws) {
    button.setAttribute('aria-pressed', state.profile === item ? 'true' : 'false');
  }
}

function renderSideNav() {
  const key = state.map ? state.map.name : null;
  if (navKeys.sides !== key) {
    navKeys.sides = key;
    buildSideButtons();
  } else {
    syncSideButtons();
  }
}

function renderUtilityNav() {
  const key = `${state.map?.name ?? ''}\u0000${state.side?.name ?? ''}`;
  if (navKeys.utilities !== key) {
    navKeys.utilities = key;
    buildUtilityButtons();
  } else {
    syncUtilityButtons();
  }
}

function renderThrowNav() {
  const key = `${state.map?.name ?? ''}\u0000${state.side?.name ?? ''}\u0000${state.utility?.name ?? ''}`;
  if (navKeys.throws !== key) {
    navKeys.throws = key;
    buildThrowButtons();
  } else {
    syncThrowButtons();
  }
}

function rebuildAllNav() {
  navKeys.sides = undefined;
  navKeys.utilities = undefined;
  navKeys.throws = undefined;
  buildMapButtons();
  buildSideButtons();
  buildUtilityButtons();
  buildThrowButtons();
}

function renderNav() {
  syncMapButtons();
  renderSideNav();
  renderUtilityNav();
  renderThrowNav();
}

/* ---------- Detail rendering ---------- */

function setupImage(article, profile) {
  const button = article.querySelector('.image-button');
  const fallback = article.querySelector('.image-fallback');
  const description = `${profile.utility} · ${profile.throwName}`;

  if (!profile.image) {
    button.hidden = true;
    fallback.hidden = false;
    return;
  }

  button.setAttribute('aria-label', `查看大图：${description}`);

  const image = document.createElement('img');
  image.className = 'profile-image';
  image.alt = `${description} 示意图`;
  image.decoding = 'async';
  image.draggable = false;
  image.addEventListener(
    'error',
    () => {
      button.hidden = true;
      fallback.hidden = false;
    },
    { once: true }
  );

  button.append(image);
  button.addEventListener('click', () => openLightbox(profile, button));
  image.src = profile.image;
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

  setupImage(article, profile);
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
  rebuildAllNav();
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
      rebuildAllNav();
      showEmpty();
      return;
    }

    state.maps = maps;
    const selection = resolveSelection(readHashParams());
    applySelection(selection, { rebuild: true, updateHash: true });
  } catch {
    if (token !== state.loadToken) return;
    state.maps = [];
    resetSelectionState();
    rebuildAllNav();
    showError();
  }
}

function handleHashChange() {
  if (state.maps.length === 0) return;
  const selection = resolveSelection(readHashParams());
  if (!selection) return;
  if (els.lightbox.open) els.lightbox.close();
  applySelection(selection, { updateHash: true });
}

/* ---------- Lightbox ---------- */

function sizeLightboxImage() {
  const image = els.lightboxImage;
  const fitWidth = Math.max(160, Math.min(1120, window.innerWidth * 0.88) - LIGHTBOX_PAD);
  const fitHeight = Math.max(
    120,
    Math.min(window.innerHeight - 150, window.innerHeight * 0.78, 720) - LIGHTBOX_PAD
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

function openLightbox(profile, trigger) {
  if (els.lightbox.open) return;

  lightboxTrigger = trigger;
  const description = `${profile.utility} · ${profile.throwName}`;

  els.lightbox.setAttribute('aria-label', `图片预览：${description}`);
  els.lightboxImage.alt = `${description} 示意图`;
  els.lightboxFigure.style.width = '';
  els.lightboxFigure.style.height = '';
  els.lightboxImage.src = profile.image;

  document.body.classList.add('is-locked');
  els.lightbox.showModal();
  sizeLightboxImage();
  els.lightboxClose.focus({ preventScroll: true });
}

function closeLightbox() {
  if (els.lightbox.open) els.lightbox.close();
}

function initLightbox() {
  els.lightboxClose.addEventListener('click', closeLightbox);

  // The dialog covers the viewport; any click that lands on the dialog itself
  // (not on the close button or the image plate) is a backdrop click.
  els.lightbox.addEventListener('click', (event) => {
    if (event.target === els.lightbox) closeLightbox();
  });

  els.lightbox.addEventListener('close', () => {
    document.body.classList.remove('is-locked');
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
