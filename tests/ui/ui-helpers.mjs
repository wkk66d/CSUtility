/**
 * Shared helpers for the CSUtility browser acceptance suite (tests/ui/*.test.mjs).
 *
 * Uses playwright-core (installed under tests/node_modules, see tests/package.json)
 * driving the SYSTEM Chrome — no browser download. Run from the repo root:
 *
 *   npm --prefix tests install
 *   node --test tests/ui/*.test.mjs
 *
 * Screenshots are written to qa-artifacts/ (git-ignored).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { CHROME_PATH, QA_ARTIFACTS_DIR } from '../helpers.mjs';

export { chromium };

export const MISSING_IMAGE_SUFFIX = '/assets/images/fixtures/missing.png';

export const EXPECTED_IMAGE_SIZES = {
  'wide-1600x500.png': { width: 1600, height: 500 },
  'tall-500x1200.png': { width: 500, height: 1200 },
  'square-900x900.jpg': { width: 900, height: 900 },
  'transparent-900x600.png': { width: 900, height: 600 },
  'webp-900x600.webp': { width: 900, height: 600 },
  'gif-900x600.gif': { width: 900, height: 600 },
  'large-3000x2000.png': { width: 3000, height: 2000 },
  'card-a-orange-1200x800.png': { width: 1200, height: 800 },
  'card-b-blue-1200x800.png': { width: 1200, height: 800 },
  'card-c-sage-1200x800.png': { width: 1200, height: 800 },
  'card-d-sand-1200x800.png': { width: 1200, height: 800 },
};

export async function ensureArtifactsDir() {
  await fsp.mkdir(QA_ARTIFACTS_DIR, { recursive: true });
}

export async function launchBrowser() {
  if (!fs.existsSync(CHROME_PATH)) {
    throw new Error(
      `未找到系统 Chrome：${CHROME_PATH}。请安装 Chrome 或设置 CHROME_PATH 环境变量后重试（本套测试不下载浏览器）。`
    );
  }
  return chromium.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ['--no-proxy-server', '--force-color-profile=srgb', '--disable-features=Translate,BackForwardCache'],
  });
}

/**
 * Open a new page with an isolated context + error collectors.
 * @param {import('playwright-core').Browser} browser
 * @param {{ viewport: { width: number, height: number } }} options
 */
export async function openPage(browser, { viewport }) {
  await ensureArtifactsDir();
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 1,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
  });
  const page = await context.newPage();
  const errors = {
    console: [],
    page: [],
    bad: [],
    failed: [],
    dialogs: [],
  };
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      errors.console.push({ text: msg.text(), url: msg.location()?.url || '' });
    }
  });
  page.on('pageerror', (err) => {
    errors.page.push(String(err && err.stack ? err.stack : err));
  });
  page.on('response', (res) => {
    if (res.status() >= 400) errors.bad.push({ status: res.status(), url: res.url() });
  });
  page.on('requestfailed', (req) => {
    const failure = req.failure();
    const text = failure?.errorText || '';
    // Navigation / DOM replacement can abort in-flight image loads; only report real failures.
    if (text && !/ERR_ABORTED/i.test(text)) errors.failed.push({ url: req.url(), error: text });
  });
  page.on('dialog', async (dialog) => {
    errors.dialogs.push(dialog.message());
    await dialog.dismiss().catch(() => {});
  });
  return { context, page, errors };
}

/**
 * Assert the collected browser errors are clean. The ONLY allowed error is the
 * intentionally-missing fixture image (missing.png -> 404) when the scenario
 * actually renders it.
 */
export function assertCleanBrowserErrors(
  errors,
  { label = '', allowMissingImage = false, allowHttpErrors = [] } = {}
) {
  const isMissing = (url) => typeof url === 'string' && url.includes('missing.png');
  // Intentional error-path requests (e.g. a forced publish failure or a 409
  // duplicate) make Chrome log "Failed to load resource"; the admin handles
  // them in the UI, so they are allowed only when a test explicitly opts in.
  const isExpectedHttpError = (status, url) =>
    allowHttpErrors.some((entry) => entry.status === status && typeof url === 'string' && url.includes(entry.path));
  assert.deepEqual(errors.page, [], `${label}: uncaught page errors`);
  assert.deepEqual(errors.dialogs, [], `${label}: unexpected JavaScript dialogs (XSS/alert)`);
  assert.deepEqual(errors.failed, [], `${label}: failed network requests`);

  const badConsole = errors.console.filter(
    (entry) =>
      !(allowMissingImage && (isMissing(entry.url) || entry.text.includes('missing.png'))) &&
      !allowHttpErrors.some(
        (expected) => entry.url.includes(expected.path) && entry.text.includes(`status of ${expected.status}`)
      )
  );
  assert.deepEqual(badConsole, [], `${label}: unexpected console errors`);

  const badResponses = errors.bad.filter(
    (entry) =>
      !(allowMissingImage && entry.status === 404 && isMissing(entry.url)) &&
      !isExpectedHttpError(entry.status, entry.url)
  );
  assert.deepEqual(badResponses, [], `${label}: unexpected HTTP 4xx/5xx responses`);
}

/** Print collected browser errors (useful in failure diagnostics). */
export function formatErrors(errors) {
  return JSON.stringify(
    {
      console: errors.console,
      page: errors.page,
      bad: errors.bad,
      failed: errors.failed,
      dialogs: errors.dialogs,
    },
    null,
    2
  );
}

/** Take a screenshot into qa-artifacts/. Returns the absolute path. */
export async function shot(page, name, { fullPage = false } = {}) {
  await ensureArtifactsDir();
  const file = path.join(QA_ARTIFACTS_DIR, name.endsWith('.png') ? name : `${name}.png`);
  await page.screenshot({ path: file, fullPage, animations: 'disabled' });
  return file;
}

/* -------------------------------------------------------------------------- */
/* Layout / typography probes                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Collect visible text nodes whose computed font-size is below 16px.
 * Excludes hidden elements, sr-only/clipped elements, and non-rendered tags.
 */
export async function collectSmallText(page) {
  return page.evaluate(() => {
    const out = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const text = node.nodeValue;
      if (!text || !text.trim()) continue;
      const el = node.parentElement;
      if (!el) continue;
      const tag = el.tagName.toLowerCase();
      if (['script', 'style', 'title', 'option', 'template', 'noscript'].includes(tag)) continue;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (style.clip === 'rect(0px, 0px, 0px, 0px)' || style.clipPath === 'inset(50%)') continue;
      if (el.closest('.sr-only')) continue;
      const fs = Number.parseFloat(style.fontSize);
      if (Number.isFinite(fs) && fs < 15.99) {
        out.push({
          text: text.trim().slice(0, 34),
          tag,
          className: typeof el.className === 'string' ? el.className.slice(0, 40) : '',
          fontSize: fs,
        });
      }
    }
    return out;
  });
}

export async function assertNoSmallText(page, label) {
  const small = await collectSmallText(page);
  assert.deepEqual(small, [], `${label}: visible text must be >=16px; found ${JSON.stringify(small)}`);
}

export async function measureOverflow(page) {
  return page.evaluate(() => ({
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    scrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    bodyClientWidth: document.body.clientWidth,
  }));
}

export async function assertNoHorizontalOverflow(page, label) {
  const m = await measureOverflow(page);
  assert.ok(
    m.scrollWidth <= m.innerWidth + 1,
    `${label}: document scrollWidth ${m.scrollWidth} > viewport width ${m.innerWidth}`
  );
  assert.ok(
    m.bodyScrollWidth <= m.innerWidth + 1,
    `${label}: body scrollWidth ${m.bodyScrollWidth} > viewport width ${m.innerWidth}`
  );
  return m;
}

/** Assert no visible element in `selector` extends past the viewport horizontally. */
export async function assertElementsWithinViewport(page, selectors, label) {
  const offenders = await page.evaluate((sels) => {
    const out = [];
    const inner = window.innerWidth;
    for (const sel of sels) {
      for (const el of document.querySelectorAll(sel)) {
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        if (rect.left < -1 || rect.right > inner + 1) {
          out.push({ selector: sel, tag: el.tagName.toLowerCase(), left: Math.round(rect.left), right: Math.round(rect.right), inner });
        }
      }
    }
    return out;
  }, selectors);
  assert.deepEqual(offenders, [], `${label}: elements overflow the viewport: ${JSON.stringify(offenders)}`);
}

/* -------------------------------------------------------------------------- */
/* Static site helpers                                                        */
/* -------------------------------------------------------------------------- */

/** URL hash string (with leading '#') that selects a fixture item. */
export function siteHash(item) {
  const params = new URLSearchParams();
  params.set('map', item.map);
  params.set('side', item.side);
  params.set('utility', item.utility);
  params.set('throw', item.throwName);
  return `#${params.toString()}`;
}

export async function gotoSite(page, base, hash = '') {
  await page.goto(`${base}/${hash || ''}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(
    () => Boolean(document.querySelector('.detail') || document.querySelector('.state--empty') || document.querySelector('.state--error')),
    null,
    { timeout: 20000 }
  );
  await page.waitForFunction(
    () => {
      const img = document.querySelector('.detail .profile-image');
      return !img || img.complete;
    },
    null,
    { timeout: 30000 }
  );
}

export async function waitForSelection(page, item, { timeout = 20000 } = {}) {
  await page.waitForFunction(
    ({ map, side, utility, throwName }) => {
      const text = (sel) => document.querySelector(sel)?.textContent ?? null;
      return (
        text('.context-map') === map &&
        text('.context-side') === side &&
        text('.utility-title') === utility &&
        text('.throw-name') === throwName
      );
    },
    { map: item.map, side: item.side, utility: item.utility, throwName: item.throwName },
    { timeout }
  );
  await page.waitForFunction(
    () => {
      const fallback = document.querySelector('.detail .image-fallback');
      if (fallback && !fallback.hidden) return true;
      const img = document.querySelector('.detail .profile-image');
      if (!img) return true;
      return img.complete;
    },
    null,
    { timeout: 30000 }
  );
}

/** Navigate by hash (deep link) and wait for the requested profile. */
export async function selectItem(page, base, item) {
  const hash = siteHash(item);
  if (new URL(page.url()).hash === hash) {
    await waitForSelection(page, item);
    return;
  }
  await page.goto(`${base}/${hash}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await waitForSelection(page, item);
}

/* -------------------------------------------------------------------------- */
/* Folder-tree navigation helpers (docs/app.js tree)                          */
/* -------------------------------------------------------------------------- */

/** Build the full tree path for a fixture item: map folder → side → utility → file. */
export function itemTreePath(item) {
  return [
    { kind: 'map', label: item.map },
    { kind: 'side', label: item.side },
    { kind: 'utility', label: item.utility },
    { kind: 'file', label: item.throwName },
  ];
}

export function treePathKey(path) {
  return path.map((part) => `${part.kind}:${part.label}`).join(' > ');
}

export function treePathEquals(a, b) {
  return treePathKey(a) === treePathKey(b);
}

export function mapTreePath(map) {
  return [{ kind: 'map', label: map }];
}

export function sideTreePath(map, side) {
  return [
    { kind: 'map', label: map },
    { kind: 'side', label: side },
  ];
}

export function utilityTreePath(map, side, utility) {
  return [
    { kind: 'map', label: map },
    { kind: 'side', label: side },
    { kind: 'utility', label: utility },
  ];
}

/**
 * Snapshot the folder tree: rows (with full path, aria-expanded, aria-current,
 * data-active-ancestor, visibility, icons), active/expanded/ancestor paths +
 * scroll-container geometry for `.nav`, `.sidebar`, brand and admin footer.
 */
export async function getTreeState(page) {
  return page.evaluate(() => {
    const labelOf = (btn) => btn.querySelector('.tree-label')?.textContent ?? '';
    const kindOf = (btn) => btn.getAttribute('data-kind') || '';
    const pathOf = (btn) => {
      const parts = [{ kind: kindOf(btn), label: labelOf(btn) }];
      let group = btn.closest('.tree-group');
      while (group) {
        const ownerId = group.getAttribute('aria-labelledby');
        const owner = ownerId ? document.getElementById(ownerId) : null;
        if (!owner) break;
        parts.unshift({ kind: kindOf(owner), label: labelOf(owner) });
        group = owner.closest('.tree-group');
      }
      return parts;
    };
    const rectOf = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    };
    const rows = [];
    for (const btn of document.querySelectorAll('.tree-row')) {
      const group = btn.getAttribute('aria-controls') ? document.getElementById(btn.getAttribute('aria-controls')) : null;
      const iconOf = (selector) => {
        const el = btn.querySelector(selector);
        if (!el) return null;
        const cs = getComputedStyle(el);
        const use = el.querySelector('use');
        return {
          href: use?.getAttribute('href') ?? null,
          color: cs.color,
          width: Number.parseFloat(cs.width),
          height: Number.parseFloat(cs.height),
          display: cs.display,
        };
      };
      const labelEl = btn.querySelector('.tree-label');
      const parentGroup = btn.closest('.tree-group');
      rows.push({
        id: btn.id,
        kind: kindOf(btn),
        label: labelOf(btn),
        path: pathOf(btn),
        expanded: btn.hasAttribute('aria-expanded') ? btn.getAttribute('aria-expanded') === 'true' : null,
        current: btn.getAttribute('aria-current') === 'true',
        ancestor: btn.getAttribute('data-active-ancestor') === 'true',
        ancestorClass: btn.classList.contains('is-ancestor'),
        visible: btn.getClientRects().length > 0,
        disabled: Boolean(btn.disabled),
        chevron: Boolean(btn.querySelector('.tree-chevron')),
        mapIcon: Boolean(btn.querySelector('.tree-map-icon')),
        sideIcon: Boolean(btn.querySelector('.tree-side-icon')),
        folderIcon: Boolean(btn.querySelector('.tree-folder-icon')),
        fileIcon: Boolean(btn.querySelector('.tree-file-icon')),
        dataIcon: btn.getAttribute('data-icon'),
        icons: {
          chevron: iconOf('.tree-chevron'),
          map: iconOf('.tree-map-icon'),
          side: iconOf('.tree-side-icon'),
          folderClosed: iconOf('.tree-folder-icon--closed'),
          folderOpen: iconOf('.tree-folder-icon--open'),
          file: iconOf('.tree-file-icon'),
        },
        sideClass: btn.querySelector('.tree-side-icon')?.getAttribute('class') ?? null,
        labelColor: labelEl ? getComputedStyle(labelEl).color : null,
        rowColor: getComputedStyle(btn).color,
        guideColor: parentGroup ? getComputedStyle(parentGroup).borderLeftColor : null,
        guideActive: parentGroup ? parentGroup.classList.contains('is-active-branch') : false,
        hasAriaControls: btn.hasAttribute('aria-controls'),
        groupHidden: group ? group.hidden : null,
        rect: rectOf(btn),
        text: btn.innerText.replace(/\s+/g, ' ').trim(),
      });
    }
    const nav = document.querySelector('.nav');
    const sidebar = document.querySelector('.sidebar');
    const brand = document.querySelector('.brand');
    const admin = document.querySelector('.admin-link');
    const empty = document.querySelector('.tree-empty');
    return {
      rows,
      expanded: rows.filter((row) => row.expanded === true).map((row) => row.path),
      collapsed: rows.filter((row) => row.expanded === false).map((row) => row.path),
      current: rows.filter((row) => row.current).map((row) => row.path),
      currentRow: rows.find((row) => row.current) ?? null,
      ancestors: rows.filter((row) => row.ancestor).map((row) => row.path),
      visiblePaths: rows.filter((row) => row.visible).map((row) => row.path),
      visibleKinds: rows.filter((row) => row.visible).map((row) => row.kind),
      tree: {
        present: Boolean(document.querySelector('.tree')),
        rowCount: rows.length,
        empty: empty ? { present: true, text: empty.textContent, visible: empty.getClientRects().length > 0 } : { present: false },
      },
      nav: nav
        ? {
            rect: rectOf(nav),
            clientHeight: nav.clientHeight,
            scrollHeight: nav.scrollHeight,
            clientWidth: nav.clientWidth,
            scrollWidth: nav.scrollWidth,
            scrollTop: nav.scrollTop,
            overflowY: getComputedStyle(nav).overflowY,
            maxHeight: getComputedStyle(nav).maxHeight,
          }
        : null,
      sidebar: sidebar
        ? {
            rect: rectOf(sidebar),
            overflowY: getComputedStyle(sidebar).overflowY,
            scrollTop: sidebar.scrollTop,
            scrollHeight: sidebar.scrollHeight,
            clientHeight: sidebar.clientHeight,
          }
        : null,
      brand: rectOf(brand),
      adminLink: admin ? { ...rectOf(admin), href: admin.getAttribute('href') } : null,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollY: window.scrollY,
      docScrollWidth: document.documentElement.scrollWidth,
    };
  });
}

/** Find one tree row by its full path. */
export async function getTreeRow(page, path) {
  const tree = await getTreeState(page);
  const row = tree.rows.find((candidate) => treePathEquals(candidate.path, path));
  if (!row) throw new Error(`tree row not found: ${treePathKey(path)}`);
  return row;
}

/**
 * Click a tree row by full path. Hidden rows are rejected unless `force` is
 * explicitly set (callers should expand ancestors through the folder rows).
 */
export async function clickTreeRow(page, path, { force = false } = {}) {
  const row = await getTreeRow(page, path);
  if (!row.visible && !force) {
    throw new Error(`tree row is hidden (expand its ancestors first): ${treePathKey(path)}`);
  }
  await page.locator(`[id="${row.id}"]`).click({ force });
  return row;
}

/**
 * Expand the folder chain for an item (map → side → utility). Clicking a
 * collapsed folder auto-selects its first leaf, so the selection may change
 * while walking down; once the path is open the caller clicks the file row.
 */
export async function expandTreePath(page, { map, side, utility }) {
  for (const path of [mapTreePath(map), sideTreePath(map, side), utilityTreePath(map, side, utility)]) {
    const row = await getTreeRow(page, path);
    if (row.expanded) continue;
    if (!row.visible) throw new Error(`cannot expand hidden folder: ${treePathKey(path)}`);
    await page.locator(`[id="${row.id}"]`).click();
    await page.waitForFunction(
      (id) => document.getElementById(id)?.getAttribute('aria-expanded') === 'true',
      row.id,
      { timeout: 10000 }
    );
  }
}

/** Expand the item's folder chain and click its throw file; waits for the detail pane. */
export async function selectTreeLeaf(page, item) {
  await expandTreePath(page, item);
  const filePath = itemTreePath(item);
  const row = await getTreeRow(page, filePath);
  if (!row.current) {
    if (!row.visible) throw new Error(`file row is hidden: ${treePathKey(filePath)}`);
    await page.locator(`[id="${row.id}"]`).click();
  }
  await waitForSelection(page, item);
}

/** Snapshot the rendered static-site state. */
export async function getSiteState(page) {
  const core = await page.evaluate(() => {
    const text = (sel) => document.querySelector(sel)?.textContent ?? null;
    const rectOf = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height, top: r.top, right: r.right, bottom: r.bottom, left: r.left };
    };
    const img = document.querySelector('.detail .profile-image');
    const fallback = document.querySelector('.detail .image-fallback');
    const profileText = document.querySelector('.profile-text');
    const title = document.querySelector('.utility-title');
    const throwName = document.querySelector('.throw-name');
    const contextMap = document.querySelector('.context-map');
    const card = document.querySelector('.image-card');
    const imgStyle = img ? getComputedStyle(img) : null;
    return {
      url: location.href,
      hash: location.hash,
      docTitle: document.title,
      map: text('.context-map'),
      side: text('.context-side'),
      utility: text('.utility-title'),
      throwName: text('.throw-name'),
      profileText: text('.profile-text'),
      sections: [...document.querySelectorAll('.detail .section-name')].map((el) => el.textContent),
      sectionCount: document.querySelectorAll('.detail section').length,
      sectionLabels: [...document.querySelectorAll('.detail .section-label')].map((el) => el.textContent.replace(/\s+/g, ' ').trim()),
      sectionMeta: [...document.querySelectorAll('.detail .section-label')].map((el) => ({
        name: el.querySelector('.section-name')?.textContent ?? null,
        index: el.querySelector('.section-index')?.textContent ?? null,
        text: el.textContent.replace(/\s+/g, ' ').trim(),
        rect: rectOf(el),
      })),
      detailLayout: (() => {
        const grid = document.querySelector('.detail-grid');
        const textPanel = document.querySelector('.panel--text');
        const imagePanel = document.querySelector('.panel--image');
        const detail = document.querySelector('.detail');
        if (!grid || !textPanel || !imagePanel) return null;
        const gs = getComputedStyle(grid);
        const detailStyle = detail ? getComputedStyle(detail) : null;
        const profileTextStyle = profileText ? getComputedStyle(profileText) : null;
        return {
          gridDisplay: gs.display,
          flexDirection: gs.flexDirection,
          gridTemplateColumns: gs.gridTemplateColumns,
          gap: gs.rowGap,
          textPanel: rectOf(textPanel),
          imagePanel: rectOf(imagePanel),
          textSection: rectOf(document.getElementById('text-label')),
          imageSection: rectOf(document.getElementById('image-label')),
          imageButton: rectOf(document.querySelector('.image-button')),
          imageCard: rectOf(document.querySelector('.image-card')),
          fallback: rectOf(document.querySelector('.image-fallback')),
          profileText: rectOf(profileText),
          profileTextMaxWidth: profileTextStyle ? profileTextStyle.maxWidth : null,
          profileTextFontSize: profileTextStyle ? profileTextStyle.fontSize : null,
          detailMaxWidth: detailStyle ? detailStyle.maxWidth : null,
          detailRect: rectOf(detail),
          domOrder: [...document.querySelectorAll('.detail-grid > .panel')].map((el) => el.className.split(' ').find((name) => name.startsWith('panel--'))),
        };
      })(),
      image: img
        ? {
            src: img.getAttribute('src'),
            naturalWidth: img.naturalWidth,
            naturalHeight: img.naturalHeight,
            complete: img.complete,
            objectFit: imgStyle.objectFit,
            rect: rectOf(img),
            buttonHidden: document.querySelector('.image-button')?.hidden ?? null,
            buttonRect: rectOf(document.querySelector('.image-button')),
            cardRect: rectOf(card),
            fallbackHidden: fallback ? fallback.hidden : null,
          }
        : null,
      fallback: fallback
        ? {
            hidden: fallback.hidden,
            text: fallback.textContent.replace(/\s+/g, ' ').trim(),
            rect: rectOf(fallback),
            buttonHidden: document.querySelector('.image-button')?.hidden ?? null,
          }
        : null,
      injected: {
        scripts: document.querySelectorAll('.detail script').length,
        bold: document.querySelectorAll('.detail b').length,
        inlineImages: document.querySelectorAll('.detail img[src="x"]').length,
        navBold: document.querySelectorAll('.nav b, .sidebar b').length,
        totalScripts: document.querySelectorAll('script').length,
      },
      gallery: (() => {
        const gallery = document.querySelector('.image-gallery');
        if (!gallery) return null;
        const cards = [...gallery.querySelectorAll(':scope > .image-card')].map((card) => {
          const button = card.querySelector('.image-button');
          const fallback = card.querySelector('.image-fallback');
          const img = card.querySelector('.profile-image');
          const cs = img ? getComputedStyle(img) : null;
          return {
            index: Number(card.dataset.imageIndex),
            state: card.dataset.imageState ?? null,
            cardRect: rectOf(card),
            button: button
              ? {
                  present: true,
                  hidden: button.hidden,
                  visible: button.getClientRects().length > 0,
                  imageIndex: button.dataset.imageIndex ?? null,
                  ariaLabel: button.getAttribute('aria-label'),
                  rect: rectOf(button),
                }
              : null,
            image: img
              ? {
                  src: img.getAttribute('src'),
                  alt: img.alt,
                  complete: img.complete,
                  naturalWidth: img.naturalWidth,
                  naturalHeight: img.naturalHeight,
                  objectFit: cs.objectFit,
                  rect: rectOf(img),
                }
              : null,
            fallback: fallback
              ? { hidden: fallback.hidden, visible: fallback.getClientRects().length > 0, text: fallback.textContent.replace(/\s+/g, ' ').trim(), rect: rectOf(fallback) }
              : null,
          };
        });
        return {
          present: true,
          imageCount: Number(gallery.dataset.imageCount),
          validCount: Number(gallery.dataset.validCount),
          rowGap: getComputedStyle(gallery).rowGap,
          display: getComputedStyle(gallery).display,
          cards,
          rect: rectOf(gallery),
        };
      })(),
      textStyle: profileText
        ? {
            whiteSpace: getComputedStyle(profileText).whiteSpace,
            overflowWrap: getComputedStyle(profileText).overflowWrap,
            fontSize: getComputedStyle(profileText).fontSize,
            scrollWidth: profileText.scrollWidth,
            clientWidth: profileText.clientWidth,
            rect: rectOf(profileText),
          }
        : null,
      titleStyle: title
        ? {
            overflowWrap: getComputedStyle(title).overflowWrap,
            scrollWidth: title.scrollWidth,
            clientWidth: title.clientWidth,
            rect: rectOf(title),
          }
        : null,
      throwStyle: throwName
        ? {
            scrollWidth: throwName.scrollWidth,
            clientWidth: throwName.clientWidth,
            rect: rectOf(throwName),
          }
        : null,
      contextRect: rectOf(contextMap),
      detailRect: rectOf(document.querySelector('.detail')),
      bodyClass: document.body.className,
      legacyNavCount: document.querySelectorAll('.nav-label, .nav-map, .nav-side, .nav-utility, .nav-throw').length,
    };
  });
  const tree = await getTreeState(page);
  return { ...core, tree };
}

/* -------------------------------------------------------------------------- */
/* Admin helpers                                                              */
/* -------------------------------------------------------------------------- */

/** Wait until the admin pool list has loaded and reached the expected row count. */
export async function waitForAdminList(page, expectedCount, { timeout = 25000 } = {}) {
  await page.waitForFunction(
    (count) => {
      const loading = document.querySelector('#pool-loading');
      const empty = document.querySelector('#pool-empty');
      const rows = document.querySelectorAll('.pool-row').length;
      if (!loading || !empty) return false;
      if (!loading.hidden) return false;
      if (count === 0) return !empty.hidden && rows === 0;
      return rows === count && empty.hidden;
    },
    expectedCount,
    { timeout }
  );
  await page.waitForFunction(
    () => {
      const pill = document.querySelector('#sync-pill');
      return Boolean(pill) && !pill.classList.contains('is-loading');
    },
    null,
    { timeout: 20000 }
  );
}

/**
 * Scroll through the pool list so every lazy-loaded thumbnail is requested,
 * then wait for all of them to finish loading and return to the top.
 */
export async function loadAllThumbnails(page) {
  await page.evaluate(async () => {
    const scroller = document.querySelector('#pool-scroll');
    const rows = [...document.querySelectorAll('.pool-row')];
    for (const row of rows) {
      row.scrollIntoView({ block: 'center' });
      await new Promise((resolve) => setTimeout(resolve, 70));
    }
    if (scroller) scroller.scrollTop = 0;
    await new Promise((resolve) => setTimeout(resolve, 120));
  });
  await page.waitForFunction(
    () => [...document.querySelectorAll('.row-thumb img')].every((img) => img.complete),
    null,
    { timeout: 20000 }
  );
}

/** Ensure a single row's thumbnail has been requested (lazy) and decoded. */
export async function loadRowThumbnail(page, id) {
  await page.evaluate(async (rowId) => {
    const row = document.querySelector(`.pool-row[data-id="${rowId}"]`);
    if (row) row.scrollIntoView({ block: 'center' });
    await new Promise((resolve) => setTimeout(resolve, 150));
  }, id);
  await page.waitForFunction(
    (rowId) => {
      const row = document.querySelector(`.pool-row[data-id="${rowId}"]`);
      if (!row) return false;
      const img = row.querySelector('.row-thumb img');
      return !img || img.complete;
    },
    id,
    { timeout: 15000 }
  );
}

/** Snapshot the admin pool + header state. */
export async function getAdminState(page) {
  return page.evaluate(() => {
    const val = (sel) => document.querySelector(sel)?.value ?? null;
    const txt = (sel) => document.querySelector(sel)?.textContent ?? null;
    const hidden = (sel) => {
      const el = document.querySelector(sel);
      return el ? Boolean(el.hidden) : null;
    };
    const fieldError = (id) => {
      const el = document.getElementById(id);
      return el ? { hidden: el.hidden, text: el.textContent } : null;
    };
    const rectOf = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, x: r.x, y: r.y };
    };
    return {
      url: location.href,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      docScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      poolCount: txt('#pool-count'),
          rows: [...document.querySelectorAll('.pool-row')].map((row) => {
        const img = row.querySelector('.row-thumb img');
        const fallback = row.querySelector('.thumb-fallback');
        return {
          id: row.dataset.id,
          title: row.querySelector('.row-title')?.textContent ?? null,
          meta: row.querySelector('.row-meta')?.innerText.replace(/\s+/g, ' ').trim() ?? null,
          editing: row.classList.contains('is-editing'),
          thumbSrc: img ? img.getAttribute('src') : null,
          thumbLoaded: img ? { hidden: img.hidden, complete: img.complete, naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight } : null,
          fallbackVisible: fallback ? !fallback.hidden : false,
          imageCountText: row.querySelector('.row-image-count')?.textContent ?? null,
          rowOverflow: row.scrollWidth > row.clientWidth + 1,
          titleOverflow: (() => {
            const title = row.querySelector('.row-title');
            return title ? title.scrollWidth > title.clientWidth + 1 : false;
          })(),
          rect: rectOf(row),
        };
      }),
      groups: [...document.querySelectorAll('.map-group')].map((group) => ({
        map: group.querySelector('.map-name')?.textContent ?? null,
        rows: group.querySelectorAll('.pool-row').length,
        counts: group.querySelector('.map-counts')?.innerText.replace(/\s+/g, ' ').trim() ?? null,
      })),
      state: {
        loadingHidden: hidden('#pool-loading'),
        emptyHidden: hidden('#pool-empty'),
        emptyText: document.querySelector('#pool-empty')?.innerText.replace(/\s+/g, ' ').trim() ?? null,
        errorHidden: hidden('#pool-error'),
        groupsHidden: hidden('#pool-groups'),
      },
      sync: {
        pill: txt('#sync-pill-text'),
        pillClass: document.querySelector('#sync-pill')?.className ?? null,
        meta: document.querySelector('#sync-meta')?.innerText.replace(/\s+/g, ' ').trim() ?? null,
        liveLinkHidden: hidden('#live-site-link'),
        liveLinkHref: document.querySelector('#live-site-link')?.getAttribute('href') ?? null,
        refreshDisabled: document.querySelector('#refresh-status-btn')?.disabled ?? null,
      },
      publish: {
        disabled: document.querySelector('#publish-btn')?.disabled ?? null,
        label: txt('#publish-btn-label'),
      },
      editor: {
        title: txt('#editor-title'),
        eyebrow: txt('#editor-eyebrow'),
        profileHidden: hidden('#editor-profile'),
        id: txt('#editor-id'),
        times: txt('#editor-times'),
        cancelHidden: hidden('#cancel-edit-btn'),
        submitLabel: txt('#submit-btn-label'),
        map: val('#field-map'),
        utility: val('#field-utility'),
        throwName: val('#field-throwName'),
        text: val('#field-text'),
        side: document.querySelector('.seg-btn[aria-checked="true"]')?.dataset.side ?? null,
        textCounter: txt('#text-counter'),
        formBanner: { hidden: hidden('#form-banner'), text: txt('#form-banner-text') },
        errors: {
          map: fieldError('err-map'),
          side: fieldError('err-side'),
          utility: fieldError('err-utility'),
          throwName: fieldError('err-throwName'),
          imageDataUrls: fieldError('err-imageDataUrls'),
          text: fieldError('err-text'),
        },
        imageModeNote: txt('#image-mode-note'),
        imageManager: {
          present: Boolean(document.querySelector('#image-manager')),
          count: txt('#image-count'),
          countClass: document.querySelector('#image-count')?.className ?? null,
          addLabel: txt('#add-images-label'),
          addDisabled: document.querySelector('#add-images-btn')?.disabled ?? null,
          cardsHidden: hidden('#image-cards'),
          dropzoneHasImage: document.querySelector('#dropzone')?.classList.contains('has-image') ?? null,
          hint: txt('#hint-image'),
          cards: [...document.querySelectorAll('#image-cards > .image-card')].map((card) => {
            const img = card.querySelector('.image-card-img');
            const fallback = card.querySelector('.image-card-fallback');
            const remove = card.querySelector('.image-card-remove');
            return {
              kind: card.dataset.kind ?? null,
              index: Number(card.dataset.index),
              path: card.dataset.path ?? null,
              name: card.dataset.name ?? null,
              stateText: card.querySelector('.image-card-state')?.textContent ?? null,
              meta: card.querySelector('.image-card-meta')?.textContent ?? null,
              img: img
                ? {
                    hidden: img.hidden,
                    src: img.getAttribute('src'),
                    complete: img.complete,
                    naturalWidth: img.naturalWidth,
                    naturalHeight: img.naturalHeight,
                    alt: img.alt,
                    rect: rectOf(img),
                  }
                : null,
              fallback: fallback
                ? { hidden: fallback.hidden, visible: fallback.getClientRects().length > 0, title: fallback.querySelector('strong')?.textContent ?? null, text: fallback.querySelector('span')?.textContent ?? null, rect: rectOf(fallback) }
                : null,
              remove: remove
                ? { text: remove.textContent, ariaLabel: remove.getAttribute('aria-label'), index: remove.dataset.index ?? null, kind: remove.dataset.kind ?? null, rect: rectOf(remove) }
                : null,
              rect: rectOf(card),
            };
          }),
        },
      },
      toasts: [...document.querySelectorAll('.toast')].map((toast) => ({
        text: toast.querySelector('.toast-text')?.textContent ?? '',
        className: toast.className,
        rect: rectOf(toast),
      })),
      dialogs: {
        delete: {
          open: document.querySelector('#delete-dialog')?.open ?? false,
          title: txt('#delete-dialog-title'),
          targetTitle: txt('#delete-target-title'),
          targetMeta: txt('#delete-target-meta'),
          error: { hidden: hidden('#delete-error'), text: txt('#delete-error') },
          cardRect: rectOf(document.querySelector('#delete-dialog .modal-card')),
        },
        publish: {
          open: document.querySelector('#publish-dialog')?.open ?? false,
          title: txt('#publish-dialog-title'),
          message: txt('#publish-dialog-message'),
          commit: { hidden: hidden('#publish-commit'), text: txt('#publish-commit') },
          detailHidden: hidden('#publish-detail-block'),
          detail: txt('#publish-detail'),
          copyDisabled: document.querySelector('#copy-detail-btn')?.disabled ?? null,
          cardRect: rectOf(document.querySelector('#publish-dialog .modal-card')),
        },
      },
      focusedId: document.activeElement?.id ?? null,
      panelRects: {
        topbar: rectOf(document.querySelector('.topbar')),
        layout: rectOf(document.querySelector('.layout')),
        pool: rectOf(document.querySelector('.pool-panel')),
        editor: rectOf(document.querySelector('.editor-panel')),
        poolScroll: (() => {
          const el = document.querySelector('#pool-scroll');
          return el ? { clientWidth: el.clientWidth, scrollWidth: el.scrollWidth, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight } : null;
        })(),
      },
    };
  });
}

/** Wait for a toast whose text includes `substring`. */
export async function waitForToast(page, substring, { timeout = 20000 } = {}) {
  await page.waitForFunction(
    (part) => [...document.querySelectorAll('.toast-text')].some((el) => el.textContent.includes(part)),
    substring,
    { timeout }
  );
}

/** Wait until the sync pill shows the given text. */
export async function waitForPill(page, text, { timeout = 20000 } = {}) {
  await page.waitForFunction(
    (expected) => {
      const pill = document.querySelector('#sync-pill-text');
      return pill && pill.textContent === expected;
    },
    text,
    { timeout }
  );
}

/** Wait until the editor is in create or edit mode (optionally editing a specific id). */
export async function waitForEditor(page, { mode, id = null, timeout = 15000 } = {}) {
  await page.waitForFunction(
    ({ mode, id }) => {
      const title = document.querySelector('#editor-title')?.textContent ?? '';
      const currentId = document.querySelector('#editor-id')?.textContent ?? '';
      if (mode === 'edit') return title === '编辑道具' && currentId !== '' && (id === null || currentId === id);
      return title === '新增道具';
    },
    { mode, id },
    { timeout }
  );
}

/** Scroll the editor into view (mobile) so screenshots show the form. */
export async function scrollEditorIntoView(page) {
  await page.evaluate(() => {
    document.querySelector('#editor-panel')?.scrollIntoView({ block: 'start' });
  });
  await page.waitForTimeout(150);
}

/** Scroll the utility detail into view. */
export async function scrollDetailIntoView(page) {
  await page.evaluate(() => {
    document.querySelector('.detail')?.scrollIntoView({ block: 'start' });
  });
  await page.waitForTimeout(150);
}

/** Choose a file through the real file chooser triggered by clicking `triggerSelector`. */
export async function chooseFile(page, triggerSelector, filePath) {
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 15000 }),
    page.click(triggerSelector),
  ]);
  await chooser.setFiles(filePath);
}

/** Choose one or more files through the real file chooser (input[multiple]). */
export async function chooseFiles(page, triggerSelector, filePaths) {
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 15000 }),
    page.click(triggerSelector),
  ]);
  await chooser.setFiles(filePaths);
}

/**
 * Simulate a real drag&drop of files onto `selector` (drop handler path).
 * @param {{ name: string, mime: string, base64: string }[]} files
 */
export async function dropFiles(page, selector, files) {
  await page.evaluate(
    ({ selector, files }) => {
      const dt = new DataTransfer();
      for (const file of files) {
        const binary = atob(file.base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        dt.items.add(new File([bytes], file.name, { type: file.mime }));
      }
      const target = document.querySelector(selector);
      if (!target) throw new Error(`drop target not found: ${selector}`);
      for (const type of ['dragenter', 'dragover', 'drop']) {
        target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
      }
    },
    { selector, files }
  );
}

/** Admin: open the edit form for an item by its profile id. */
export async function editItem(page, id) {
  await page.locator(`.pool-row[data-id="${id}"] .row-btn-edit`).click();
  await waitForEditor(page, { mode: 'edit', id });
}

/** Admin: open the delete dialog for an item by its profile id. */
export async function openDeleteDialog(page, id) {
  await page.locator(`.pool-row[data-id="${id}"] .row-btn-delete`).click();
  await page.waitForFunction(() => document.querySelector('#delete-dialog')?.open === true, null, { timeout: 15000 });
}

/** Admin: fill the four keyword fields + text + side (image is selected separately). */
export async function fillEditor(page, { map, side = 'CT', utility, throwName, text }) {
  await page.fill('#field-map', map);
  await page.fill('#field-utility', utility);
  await page.fill('#field-throwName', throwName);
  await page.fill('#field-text', text);
  await page.click(side === 'T' ? '#side-t' : '#side-ct');
}
