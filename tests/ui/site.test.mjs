/**
 * Static-site browser acceptance tests (real Chrome via playwright-core).
 *
 * Covers the user's requirements (folder-tree navigation iteration):
 *  - left nav is a folder tree: map → side → utility are folders (chevrons +
 *    folder icons, aria-expanded), throws are files (aria-current);
 *  - initial load expands ONLY the active path; clicking a collapsed folder
 *    expands its intermediate folders and selects its first leaf; clicking an
 *    expanded folder collapses only (detail/hash unchanged, active-ancestor
 *    markers remain); re-expanding an active ancestor selects its first leaf;
 *  - only available side folders are rendered (no disabled CT/T buttons);
 *  - left nav narrower: clamp(260px, 18vw, 360px) → 260 at 1440/1280/1024,
 *    ~345.6 at 1920, full-width top panel at ≤900; `.nav` scrolls internally
 *    while brand + admin footer stay fixed/visible;
 *  - detail/lightbox/images/arbitrary text unchanged; two columns at 1440/1280;
 *    no horizontal overflow; all visible text >= 16px;
 *  - deep links/hashchange expand the selected path and keep other open branches;
 *    stale hashes fall back to the first profile;
 *  - empty library: tree shows only the `—` placeholder + 暂无道具, no broken layout;
 *  - arbitrary text/images: 1000+ chars, blank lines, tabs, HTML-like strings,
 *    emoji/CJK, long names, unbroken tokens/URLs, XSS literal; wide/tall/square/
 *    transparent/WebP/GIF/large images + missing fallback; lightbox; 6 viewports;
 *    GitHub Pages /CSUtility/ subpath hosting.
 *
 * Run from the repo root:
 *   npm --prefix tests install
 *   npm run test:ui            (or: node --test tests/ui/site.test.mjs)
 *
 * Screenshots: qa-artifacts/site-*.png
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import nodeHttp from 'node:http';
import fsp from 'node:fs/promises';
import path from 'node:path';

import {
  createTempWorkspace,
  startServer,
  readFixtureJson,
  CHROME_PATH,
} from '../helpers.mjs';
import {
  chromium,
  launchBrowser,
  openPage,
  assertCleanBrowserErrors,
  formatErrors,
  shot,
  assertNoSmallText,
  assertNoHorizontalOverflow,
  assertElementsWithinViewport,
  gotoSite,
  selectItem,
  waitForSelection,
  siteHash,
  getSiteState,
  getTreeState,
  getTreeRow,
  clickTreeRow,
  selectTreeLeaf,
  itemTreePath,
  mapTreePath,
  sideTreePath,
  utilityTreePath,
  treePathKey,
  treePathEquals,
  EXPECTED_IMAGE_SIZES,
  scrollDetailIntoView,
} from './ui-helpers.mjs';

const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
  { width: 768, height: 1024 },
  { width: 390, height: 844 },
  { width: 1920, height: 1080 },
];

let ws;
let server;
let browser;
let base;
let fixtureJson;
let items;
let itemById;
let uniqueMaps;

before(async () => {
  ws = await createTempWorkspace({ fixtures: true, name: 'ui-site' });
  server = await startServer({ docsDir: ws.docsDir, repoDir: ws.repoDir });
  base = server.baseUrl;
  fixtureJson = await readFixtureJson();
  items = fixtureJson.items;
  itemById = new Map(items.map((item) => [item.id, item]));
  uniqueMaps = [...new Set(items.map((item) => item.map))];
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await server?.stop();
  await ws?.cleanup();
});

/* -------------------------------------------------------------------------- */
/* Local helpers                                                              */
/* -------------------------------------------------------------------------- */

function sortedPathKeys(paths) {
  return paths.map(treePathKey).sort();
}

function assertExpanded(tree, expected, label) {
  assert.deepEqual(sortedPathKeys(tree.expanded), sortedPathKeys(expected), `${label}: expanded folders`);
}

function rowsOfKind(tree, kind) {
  return tree.rows.filter((row) => row.kind === kind);
}

async function visibleLabels(page, kind) {
  const tree = await getTreeState(page);
  return tree.rows.filter((row) => row.visible && row.kind === kind).map((row) => row.label);
}

async function waitExpanded(page, path, expanded) {
  const row = await getTreeRow(page, path);
  await page.waitForFunction(
    ({ id, expanded }) => document.getElementById(id)?.getAttribute('aria-expanded') === String(expanded),
    { id: row.id, expanded },
    { timeout: 10000 }
  );
  return row;
}

async function resetScroll(page) {
  await page.evaluate(() => {
    window.scrollTo(0, 0);
    for (const el of document.querySelectorAll('.content, .view, #pool-scroll')) {
      if (el.scrollTop) el.scrollTop = 0;
    }
  });
  await page.waitForTimeout(60);
}

function expectItem(state, item, label, { pathOpen = true } = {}) {
  const expectedPath = [...itemTreePath(item)];
  const expectedAncestors = expectedPath.slice(0, 3).map((_, index) => expectedPath.slice(0, index + 1));
  assert.equal(state.map, item.map, `${label}: context map`);
  assert.equal(state.side, item.side, `${label}: context side`);
  assert.equal(state.utility, item.utility, `${label}: H1 utility name`);
  assert.equal(state.throwName, item.throwName, `${label}: throw name`);
  assert.equal(state.profileText, item.text, `${label}: text supplement must render verbatim`);
  assert.deepEqual(state.sections, ['图片示意', '文字补充'], `${label}: exactly two sections`);
  assert.equal(state.sectionCount, 2, `${label}: exactly two <section> elements inside the profile`);
  assert.equal(state.tree.current.length, 1, `${label}: exactly one active tree file (aria-current)`);
  assert.deepEqual(state.tree.current[0], expectedPath, `${label}: active file path`);
  assert.deepEqual(state.tree.ancestors, expectedAncestors, `${label}: active-path folders carry data-active-ancestor`);
  const currentRow = state.tree.currentRow;
  assert.ok(currentRow, `${label}: current row present`);
  assert.equal(currentRow.fileIcon, true, `${label}: active leaf is a file row with a file icon`);
  if (pathOpen) {
    assert.equal(currentRow.visible, true, `${label}: active file must be visible (its path is expanded)`);
    for (const folderPath of expectedAncestors) {
      const folderRow = state.tree.rows.find((row) => treePathEquals(row.path, folderPath));
      assert.ok(folderRow, `${label}: folder row present ${treePathKey(folderPath)}`);
      assert.equal(folderRow.expanded, true, `${label}: active folder expanded ${treePathKey(folderPath)}`);
      assert.equal(folderRow.ancestor, true, `${label}: active folder marked as ancestor ${treePathKey(folderPath)}`);
      assert.equal(folderRow.ancestorClass, true, `${label}: active folder has .is-ancestor ${treePathKey(folderPath)}`);
      assert.equal(folderRow.chevron, true, `${label}: folder has a chevron ${treePathKey(folderPath)}`);
      assert.equal(folderRow.folderIcon, true, `${label}: folder has a folder icon ${treePathKey(folderPath)}`);
    }
  } else {
    assert.equal(currentRow.visible, false, `${label}: active file is hidden while an ancestor is collapsed`);
    for (const folderPath of expectedAncestors) {
      const folderRow = state.tree.rows.find((row) => treePathEquals(row.path, folderPath));
      assert.ok(folderRow, `${label}: folder row present ${treePathKey(folderPath)}`);
      assert.equal(folderRow.ancestor, true, `${label}: collapsed active folder keeps the ancestor marker ${treePathKey(folderPath)}`);
      assert.equal(folderRow.ancestorClass, true, `${label}: collapsed active folder keeps .is-ancestor ${treePathKey(folderPath)}`);
    }
  }
  assert.equal(state.injected.scripts, 0, `${label}: data must never inject <script>`);
  assert.equal(state.injected.bold, 0, `${label}: data must never inject <b>`);
  assert.equal(state.injected.inlineImages, 0, `${label}: data must never inject <img src=x>`);
  assert.equal(state.injected.navBold, 0, `${label}: tree labels must never inject HTML`);
  assert.equal(state.injected.totalScripts, 1, `${label}: only the app module script may exist`);
  // The old flat four-section nav DOM must be gone.
  assert.equal(
    state.legacyNavCount,
    0,
    `${label}: legacy .nav-label/.nav-map/.nav-side/.nav-utility/.nav-throw elements must not exist`
  );
}

/* ========================================================================== */
/* 1. Folder tree: structure, initial expansion, expand/collapse, single-side    */
/* ========================================================================== */

test('site: folder tree structure, initial active path only, expand→first leaf, collapse keeps detail+ancestor, only available sides, fallback', async () => {
  const { context, page, errors } = await openPage(browser, { viewport: { width: 1440, height: 900 } });
  const first = items[0];
  const infernoCt = itemById.get('inferno-ct-a-retake-ct');
  const infernoTFirst = itemById.get('inferno-t-b-banana-banana');
  const infernoTBig = itemById.get('inferno-t-b-banana-apartments');
  const dust2First = itemById.get('dust2-t-a-cross-long');
  const dust2Second = itemById.get('dust2-t-a-cross-short');
  const nukeMissing = itemById.get('nuke-ct-a-retake-missing-image');
  const nukeNormal = itemById.get('nuke-ct-b-retake-ct');
  const longMapItem = itemById.get('long-map-ct-long-names');
  const unicodeCt = itemById.get('unicode-ct-special-chars');
  const unicodeT = itemById.get('unicode-t-whitespace-tabs');

  try {
    await gotoSite(page, base);
    await waitForSelection(page, first);

    // --- old flat nav is gone; single tree under the brand ---
    let tree = await getTreeState(page);
    assert.equal(tree.tree.present, true, 'single .tree container exists');
    const legacy = await page.evaluate(() => ({
      count: document.querySelectorAll('.nav-label, .nav-map, .nav-side, .nav-utility, .nav-throw, .nav-list, .nav-section').length,
      treeCount: document.querySelectorAll('.tree').length,
      labelCount: document.querySelectorAll('.tree-label').length,
    }));
    assert.equal(legacy.count, 0, 'legacy flat-nav elements must be gone');
    assert.equal(legacy.treeCount, 1, 'exactly one tree');
    assert.equal(legacy.labelCount, tree.rows.length, 'every tree row has a .tree-label');

    // --- row kinds / icons / ARIA wiring ---
    assert.deepEqual(
      rowsOfKind(tree, 'map').map((row) => row.label),
      uniqueMaps,
      'map folders follow JSON first-appearance order'
    );
    assert.equal(rowsOfKind(tree, 'map').length, 7);
    for (const row of tree.rows) {
      assert.equal(row.disabled, false, `tree row must not be a disabled button: ${treePathKey(row.path)}`);
      assert.equal(row.text.length > 0, true, 'tree row has visible text');
      if (row.kind === 'file') {
        assert.equal(row.expanded, null, 'files have no aria-expanded');
        assert.equal(row.chevron, false, 'files have no chevron');
        assert.equal(row.folderIcon, false, 'files have no folder icon');
        assert.equal(row.fileIcon, true, 'files have a file icon');
        assert.equal(row.hasAriaControls, false, 'files do not control a group');
      } else {
        assert.equal(row.expanded === true || row.expanded === false, true, 'folders expose aria-expanded');
        assert.equal(row.chevron, true, 'folders have a chevron');
        assert.equal(row.folderIcon, true, 'folders have a folder icon');
        assert.equal(row.fileIcon, false, 'folders have no file icon');
        assert.equal(row.hasAriaControls, true, 'folders expose aria-controls');
        assert.equal(row.groupHidden, row.expanded === false, 'aria-expanded matches the hidden state of the group');
      }
    }

    // --- only available side folders are rendered (no disabled CT/T buttons) ---
    const sidesByMap = {};
    for (const row of rowsOfKind(tree, 'side')) {
      const mapName = row.path[0].label;
      if (!sidesByMap[mapName]) sidesByMap[mapName] = [];
      sidesByMap[mapName].push(row.label);
    }
    assert.deepEqual(sidesByMap, {
      Mirage: ['CT', 'T'],
      Inferno: ['CT', 'T'],
      Dust2: ['T'],
      Nuke: ['CT'],
      Ancient: ['CT', 'T'],
      [unicodeCt.map]: ['CT', 'T'],
      [longMapItem.map]: ['CT'],
    }, 'only available side folders are rendered; single-side maps have exactly one side folder');

    // --- initial load expands ONLY the active path ---
    assertExpanded(tree, [mapTreePath('Mirage'), sideTreePath('Mirage', 'CT'), utilityTreePath('Mirage', 'CT', 'A点回防烟')], 'initial');
    assert.equal(tree.ancestors.length, 3);
    assert.deepEqual(tree.current, [itemTreePath(first)], 'initial active file');
    assert.deepEqual(tree.currentRow.path, itemTreePath(first));
    assert.equal(tree.currentRow.visible, true, 'initial active file is visible');
    assert.equal(tree.rows.find((row) => row.kind === 'side' && row.label === 'T' && row.path[0].label === 'Mirage').visible, true, 'Mirage T folder visible under the open Mirage folder');
    assert.equal(tree.rows.find((row) => row.kind === 'map' && row.label === 'Inferno').expanded, false, 'other maps start collapsed');
    assert.equal(tree.rows.some((row) => row.kind === 'map' && row.label === 'Inferno' && row.visible), true, 'collapsed map rows are visible');
    assert.deepEqual(
      tree.visibleKinds.filter((kind) => kind === 'side'),
      ['side', 'side'],
      'only the active map sides are visible initially'
    );
    assert.deepEqual(
      tree.rows.filter((row) => row.visible && row.kind === 'file').map((row) => row.label),
      ['警家丢法'],
      'only the active file is visible initially'
    );
    const initialVisible = tree.rows.filter((row) => row.visible);
    assert.equal(initialVisible.length, 7 + 2 + 1 + 1, '7 maps + 2 sides + 1 utility + 1 file visible initially');

    // --- initial detail + hash ---
    let state = await getSiteState(page);
    expectItem(state, first, 'initial');
    assert.equal(state.hash, siteHash(first), 'initial selection written to the URL hash');
    assert.ok(state.docTitle.includes(first.utility) && state.docTitle.includes(first.throwName));
    assert.equal(state.image.naturalWidth, 1600);
    assert.equal(state.image.naturalHeight, 500);
    assert.equal(state.image.objectFit, 'contain');
    assert.equal(state.image.src, first.image);
    assert.equal(state.image.fallbackHidden, true);
    assert.equal(state.image.buttonHidden, false);
    assert.deepEqual(
      await page.evaluate(() => [...document.querySelectorAll('.detail p')].map((p) => p.className)),
      ['context-line', 'throw-line', 'profile-text'],
      'detail only contains context/throw/text paragraphs'
    );
    await shot(page, 'site-populated-1440.png');
    await assertNoSmallText(page, 'site initial 1440');
    await assertNoHorizontalOverflow(page, 'site initial 1440');

    // --- click collapsed map Inferno: expands intermediate folders + selects first leaf ---
    await clickTreeRow(page, mapTreePath('Inferno'));
    await waitForSelection(page, infernoCt);
    state = await getSiteState(page);
    expectItem(state, infernoCt, 'map expand → first leaf');
    assert.equal(state.hash, siteHash(infernoCt), 'map expand updates the hash to the first leaf');
    tree = await getTreeState(page);
    assertExpanded(tree, [
      mapTreePath('Mirage'),
      sideTreePath('Mirage', 'CT'),
      utilityTreePath('Mirage', 'CT', 'A点回防烟'),
      mapTreePath('Inferno'),
      sideTreePath('Inferno', 'CT'),
      utilityTreePath('Inferno', 'CT', 'A点回防烟'),
    ], 'opening Inferno keeps the Mirage branch open');
    assert.equal(tree.rows.find((row) => row.kind === 'side' && row.label === 'T' && row.path[0].label === 'Inferno').visible, true);
    assert.equal(state.image.naturalWidth, 900);
    assert.equal(state.image.src, 'assets/images/fixtures/webp-900x600.webp');

    // --- click collapsed side T under Inferno: expands + selects first leaf of that side ---
    await clickTreeRow(page, sideTreePath('Inferno', 'T'));
    await waitForSelection(page, infernoTFirst);
    state = await getSiteState(page);
    expectItem(state, infernoTFirst, 'side expand → first leaf');
    tree = await getTreeState(page);
    assertExpanded(tree, [
      mapTreePath('Mirage'),
      sideTreePath('Mirage', 'CT'),
      utilityTreePath('Mirage', 'CT', 'A点回防烟'),
      mapTreePath('Inferno'),
      sideTreePath('Inferno', 'CT'),
      utilityTreePath('Inferno', 'CT', 'A点回防烟'),
      sideTreePath('Inferno', 'T'),
      utilityTreePath('Inferno', 'T', 'B点香蕉烟'),
    ], 'side expand adds its path and keeps the other open branches');
    assert.equal(state.image.src, 'assets/images/fixtures/gif-900x600.gif');

    // --- click file (throw) inside the open utility ---
    await clickTreeRow(page, itemTreePath(infernoTBig));
    await waitForSelection(page, infernoTBig);
    state = await getSiteState(page);
    expectItem(state, infernoTBig, 'file click');
    assert.equal(state.hash, siteHash(infernoTBig));
    assert.equal(state.image.naturalWidth, 3000);
    assert.equal(state.image.naturalHeight, 2000);
    assert.equal(state.tree.currentRow.label, 'B二楼丢法');

    // --- clicking an expanded utility folder collapses only: detail/hash unchanged, ancestor marker stays ---
    const hashBeforeCollapse = state.hash;
    await clickTreeRow(page, utilityTreePath('Inferno', 'T', 'B点香蕉烟'));
    await waitExpanded(page, utilityTreePath('Inferno', 'T', 'B点香蕉烟'), false);
    state = await getSiteState(page);
    expectItem(state, infernoTBig, 'collapse expanded folder keeps the detail', { pathOpen: false });
    assert.equal(state.hash, hashBeforeCollapse, 'collapsing must not change the hash');
    tree = await getTreeState(page);
    const collapsedUtility = tree.rows.find((row) => treePathEquals(row.path, utilityTreePath('Inferno', 'T', 'B点香蕉烟')));
    assert.equal(collapsedUtility.expanded, false);
    assert.equal(collapsedUtility.ancestor, true, 'collapsed active ancestor keeps data-active-ancestor');
    assert.equal(collapsedUtility.ancestorClass, true, 'collapsed active ancestor keeps .is-ancestor');
    assert.equal(collapsedUtility.groupHidden, true, 'collapsed folder group is hidden');
    assert.equal(tree.currentRow.visible, false, 'active file becomes hidden while its utility folder is collapsed');
    assert.equal(tree.currentRow.current, true, 'active file keeps aria-current while hidden');
    assert.equal(tree.rows.find((row) => treePathEquals(row.path, sideTreePath('Inferno', 'T'))).ancestor, true);
    assert.equal(tree.rows.find((row) => treePathEquals(row.path, mapTreePath('Inferno'))).ancestor, true);
    await shot(page, 'site-tree-collapsed-ancestor-1440.png');

    // --- re-expanding the collapsed active utility selects its first leaf (changes selection from 2nd throw) ---
    await clickTreeRow(page, utilityTreePath('Inferno', 'T', 'B点香蕉烟'));
    await waitForSelection(page, infernoTFirst);
    state = await getSiteState(page);
    expectItem(state, infernoTFirst, 're-expand active ancestor → first leaf');
    assert.equal(state.hash, siteHash(infernoTFirst), 're-expanding auto-selects the first leaf and updates the hash');
    tree = await getTreeState(page);
    assert.equal(tree.currentRow.label, '香蕉道丢法');

    // --- collapse the ACTIVE MAP (Inferno): detail unchanged, marker persists, re-expand selects map's first leaf ---
    await clickTreeRow(page, mapTreePath('Inferno'));
    await waitExpanded(page, mapTreePath('Inferno'), false);
    state = await getSiteState(page);
    expectItem(state, infernoTFirst, 'collapse active map keeps the detail', { pathOpen: false });
    assert.equal(state.hash, siteHash(infernoTFirst), 'collapsing the active map must not change the hash');
    tree = await getTreeState(page);
    const collapsedMap = tree.rows.find((row) => treePathEquals(row.path, mapTreePath('Inferno')));
    assert.equal(collapsedMap.expanded, false);
    assert.equal(collapsedMap.ancestor, true, 'collapsed active map keeps the active-ancestor marker');
    assert.equal(collapsedMap.ancestorClass, true);
    assert.equal(tree.currentRow.visible, false, 'active file hidden while the active map is collapsed');
    assert.equal(await page.evaluate(() => document.querySelectorAll('.tree-row[data-active-ancestor="true"]').length), 3, 'three path folders stay marked while collapsed');
    await shot(page, 'site-tree-collapsed-map-1440.png');
    // re-expand the active map: its first leaf is Inferno CT, NOT the previous T leaf.
    await clickTreeRow(page, mapTreePath('Inferno'));
    await waitForSelection(page, infernoCt);
    state = await getSiteState(page);
    expectItem(state, infernoCt, 're-expand active map → first leaf');
    assert.equal(state.hash, siteHash(infernoCt));
    // The Mirage branch stayed open the whole time (multiple branches can stay open).
    tree = await getTreeState(page);
    assert.ok(tree.expanded.some((p) => treePathEquals(p, mapTreePath('Mirage'))), 'Mirage branch stays open');
    assert.ok(tree.expanded.some((p) => treePathEquals(p, sideTreePath('Inferno', 'T'))), 'previously opened Inferno T branch stays open');

    // --- single-side map Dust2 (only T folder) + long throw file ---
    await clickTreeRow(page, mapTreePath('Dust2'));
    await waitForSelection(page, dust2First);
    state = await getSiteState(page);
    expectItem(state, dust2First, 'Dust2 first leaf');
    tree = await getTreeState(page);
    assert.deepEqual(
      rowsOfKind(tree, 'side').filter((row) => row.path[0].label === 'Dust2').map((row) => row.label),
      ['T'],
      'Dust2 renders only the T side folder (no disabled CT button)'
    );
    assert.equal(tree.rows.some((row) => row.kind === 'side' && row.label === 'CT' && row.path[0].label === 'Dust2'), false);
    assert.equal(tree.rows.find((row) => treePathEquals(row.path, sideTreePath('Dust2', 'T'))).expanded, true);
    assert.equal(state.image.naturalWidth, 1200);
    await clickTreeRow(page, itemTreePath(dust2Second));
    await waitForSelection(page, dust2Second);
    state = await getSiteState(page);
    expectItem(state, dust2Second, 'Dust2 second throw');
    const dust2LongThrow = itemById.get('dust2-t-a-cross-very-long-throw-name');
    await clickTreeRow(page, itemTreePath(dust2LongThrow));
    await waitForSelection(page, dust2LongThrow);
    state = await getSiteState(page);
    expectItem(state, dust2LongThrow, 'Dust2 long throw');
    assert.ok(state.throwStyle.rect.right <= 1440 + 1, 'long throw name wraps inside the viewport');
    assert.ok(state.throwStyle.scrollWidth <= state.throwStyle.clientWidth + 1);
    await assertNoHorizontalOverflow(page, 'site long throw 1440');
    await shot(page, 'site-dust2-1440.png');

    // --- single-side map Nuke (only CT folder) + missing-image fallback ---
    await clickTreeRow(page, mapTreePath('Nuke'));
    await waitForSelection(page, nukeMissing);
    state = await getSiteState(page);
    expectItem(state, nukeMissing, 'Nuke first leaf (missing image)');
    tree = await getTreeState(page);
    assert.deepEqual(
      rowsOfKind(tree, 'side').filter((row) => row.path[0].label === 'Nuke').map((row) => row.label),
      ['CT'],
      'Nuke renders only the CT side folder'
    );
    assert.equal(tree.rows.some((row) => row.kind === 'side' && row.label === 'T' && row.path[0].label === 'Nuke'), false);
    assert.equal(state.fallback.hidden, false, 'missing image shows the fallback');
    assert.match(state.fallback.text, /图片暂缺/);
    assert.equal(state.fallback.buttonHidden, true, 'fallback item hides the lightbox button');
    assert.equal(state.image.naturalWidth, 0);
    await page.locator('.image-fallback').click();
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => document.querySelector('#lightbox').open), false, 'fallback must not open the lightbox');
    await shot(page, 'site-missing-image-1440.png');
    // Expand the second utility folder: selects its first leaf (normal image).
    await clickTreeRow(page, utilityTreePath('Nuke', 'CT', 'B点回防烟'));
    await waitForSelection(page, nukeNormal);
    state = await getSiteState(page);
    expectItem(state, nukeNormal, 'Nuke second utility first leaf');
    assert.equal(state.image.naturalWidth, 1200);
    assert.equal(state.fallback.hidden, true);
    // Collapse it again; fallback item remains selected (hidden) and comes back visible.
    await clickTreeRow(page, utilityTreePath('Nuke', 'CT', 'B点回防烟'));
    await waitExpanded(page, utilityTreePath('Nuke', 'CT', 'B点回防烟'), false);
    assert.equal((await getSiteState(page)).fallback.hidden, true, 'collapsing a folder keeps the normal-image detail');

    // --- long names in the narrower 260px sidebar: wrap, no clipping, no horizontal scroll ---
    await clickTreeRow(page, mapTreePath(longMapItem.map));
    await waitForSelection(page, longMapItem);
    state = await getSiteState(page);
    expectItem(state, longMapItem, 'long names');
    tree = await getTreeState(page);
    assert.equal(Math.round(tree.sidebar.rect.width), 260, '1440: sidebar is 260px');
    const longMapRow = tree.rows.find((row) => row.kind === 'map' && row.label === longMapItem.map);
    assert.equal(longMapRow.visible, true);
    assert.ok(longMapRow.rect.right <= tree.sidebar.rect.right + 1, 'long map label stays inside the 260px sidebar');
    assert.ok(longMapRow.rect.height > 44, 'long map label wraps across multiple lines');
    const longUtilityRow = tree.rows.find((row) => treePathEquals(row.path, utilityTreePath(longMapItem.map, 'CT', longMapItem.utility)));
    const longFileRow = tree.rows.find((row) => treePathEquals(row.path, itemTreePath(longMapItem)));
    for (const row of [longUtilityRow, longFileRow]) {
      assert.ok(row, 'long-name row exists');
      assert.ok(row.rect.left >= tree.sidebar.rect.left - 1 && row.rect.right <= tree.sidebar.rect.right + 1, `long row inside sidebar: ${row.label.slice(0, 20)}`);
      assert.ok(row.text.length > 0);
    }
    assert.ok(tree.nav.scrollWidth <= tree.nav.clientWidth + 1, 'tree must not scroll horizontally inside the 260px nav');
    assert.equal(tree.sidebar.overflowY, 'hidden', 'desktop sidebar itself does not scroll; .nav scrolls');
    assert.ok(tree.nav.scrollHeight > tree.nav.clientHeight, 'nav content overflows and scrolls internally');
    // brand + local admin footer stay fixed/visible without scrolling the sidebar.
    assert.ok(tree.brand.top >= 0 && tree.brand.bottom <= 900, 'brand stays visible');
    assert.ok(tree.adminLink, 'local preview exposes the admin link');
    assert.equal(tree.adminLink.href, '/admin');
    assert.ok(tree.adminLink.top >= 0 && tree.adminLink.bottom <= 900 + 1, 'admin footer is visible without scrolling');
    assert.equal(Math.round(tree.sidebar.scrollTop), 0, 'sidebar itself is not scrolled');
    // selecting a deep file auto-reveals it by scrolling ONLY .nav; page scroll stays 0.
    const navScrollBefore = tree.nav.scrollTop;
    const deepFile = itemById.get('dust2-t-b-ct-b-tunnels');
    await selectTreeLeaf(page, deepFile);
    state = await getSiteState(page);
    expectItem(state, deepFile, 'deep leaf auto-reveal');
    tree = await getTreeState(page);
    assert.ok(tree.nav.scrollTop !== navScrollBefore, 'selecting a deep leaf scrolls .nav to reveal it');
    const activeRow = tree.currentRow;
    assert.ok(activeRow.rect.top >= tree.nav.rect.top - 1 && activeRow.rect.bottom <= tree.nav.rect.bottom + 1, 'active file scrolled into the visible part of .nav');
    assert.equal(tree.scrollY, 0, 'auto-reveal must not scroll the page on desktop');
    assert.ok(tree.brand.top >= 0 && tree.adminLink.bottom <= 900 + 1, 'brand/admin footer still visible after auto-reveal');
    await shot(page, 'site-sidebar-bottom-1440.png');
    await assertNoHorizontalOverflow(page, 'site tree 1440');
    await assertNoSmallText(page, 'site tree 1440');

    // --- custom Unicode map: literal labels, both sides, no injected HTML ---
    await clickTreeRow(page, mapTreePath(unicodeCt.map));
    await waitForSelection(page, unicodeCt);
    state = await getSiteState(page);
    expectItem(state, unicodeCt, 'unicode map CT');
    tree = await getTreeState(page);
    assert.deepEqual(
      rowsOfKind(tree, 'side').filter((row) => row.path[0].label === unicodeCt.map).map((row) => row.label),
      ['CT', 'T'],
      'custom Unicode map has both side folders'
    );
    assert.equal(tree.rows.find((row) => row.kind === 'map' && row.label === unicodeCt.map).text, unicodeCt.map, 'map label text is literal (uppercase is CSS only)');
    assert.match(state.utility, /& < > " ' 道具名/);
    assert.match(state.throwName, /<b>标签<\/b>/);
    assert.equal(state.injected.bold, 0);
    assert.equal(await page.evaluate(() => document.querySelectorAll('.sidebar b').length), 0);
    await assertNoHorizontalOverflow(page, 'site unicode tree 1440');
    await assertNoSmallText(page, 'site unicode tree 1440');
    await shot(page, 'site-special-chars-1440.png');
    // click side T folder: first leaf of T = whitespace/tab profile.
    await clickTreeRow(page, sideTreePath(unicodeCt.map, 'T'));
    await waitForSelection(page, unicodeT);
    state = await getSiteState(page);
    expectItem(state, unicodeT, 'unicode map T first leaf');
    assert.equal(state.textStyle.whiteSpace, 'pre-wrap');
    assert.equal(state.image.src, 'assets/images/fixtures/card-b-blue-1200x800.png');

    assertCleanBrowserErrors(errors, { label: 'site tree test', allowMissingImage: true });
  } catch (err) {
    console.error('Browser errors at failure:\n', formatErrors(errors));
    throw err;
  } finally {
    await context.close();
  }
});

/* ========================================================================== */
/* 1b. Tree keyboard + focus/DOM identity + multi-branch                      */
/* ========================================================================== */

test('site: tree keyboard (Enter/Space/Tab), focus retention, DOM identity, multi-branch and collapse-only toggles', async () => {
  const { context, page, errors } = await openPage(browser, { viewport: { width: 1440, height: 900 } });
  const first = items[0];
  const infernoCt = itemById.get('inferno-ct-a-retake-ct');
  const infernoTFirst = itemById.get('inferno-t-b-banana-banana');
  const dust2First = itemById.get('dust2-t-a-cross-long');
  const dust2Second = itemById.get('dust2-t-a-cross-short');

  try {
    await gotoSite(page, base);
    await waitForSelection(page, first);

    // --- keyboard: focus a collapsed map folder and press Enter -> expands + selects first leaf ---
    const infernoMapId = (await getTreeRow(page, mapTreePath('Inferno'))).id;
    await page.evaluate((id) => {
      window.__qaRow = document.getElementById(id);
      window.__qaRow.dataset.qaIdentity = 'keep-me';
    }, infernoMapId);
    await page.locator(`[id="${infernoMapId}"]`).focus();
    await page.keyboard.press('Enter');
    await waitForSelection(page, infernoCt);
    let rowInfo = await page.evaluate((id) => {
      const row = document.getElementById(id);
      return {
        sameNode: row === window.__qaRow,
        connected: window.__qaRow.isConnected,
        identityMark: window.__qaRow.dataset.qaIdentity,
        focused: document.activeElement === window.__qaRow,
        expanded: row.getAttribute('aria-expanded'),
        ancestor: row.getAttribute('data-active-ancestor'),
      };
    }, infernoMapId);
    assert.deepEqual(rowInfo, { sameNode: true, connected: true, identityMark: 'keep-me', focused: true, expanded: 'true', ancestor: 'true' }, 'Enter expands in place, keeps DOM identity/focus and marks the active ancestor');
    let state = await getSiteState(page);
    expectItem(state, infernoCt, 'keyboard expand');
    assert.equal(state.hash, siteHash(infernoCt));

    // --- Enter on the expanded folder collapses only; detail/hash unchanged; focus retained ---
    await page.keyboard.press('Enter');
    await waitExpanded(page, mapTreePath('Inferno'), false);
    rowInfo = await page.evaluate((id) => {
      const row = document.getElementById(id);
      return { sameNode: row === window.__qaRow, focused: document.activeElement === window.__qaRow, expanded: row.getAttribute('aria-expanded'), ancestor: row.getAttribute('data-active-ancestor') };
    }, infernoMapId);
    assert.deepEqual(rowInfo, { sameNode: true, focused: true, expanded: 'false', ancestor: 'true' }, 'Enter collapses in place, keeps focus and the active-ancestor marker');
    state = await getSiteState(page);
    expectItem(state, infernoCt, 'keyboard collapse', { pathOpen: false });
    assert.equal(state.hash, siteHash(infernoCt), 'keyboard collapse must not change the hash');
    const treeAfterCollapse = await getTreeState(page);
    assert.equal(treeAfterCollapse.currentRow.visible, false, 'active file hidden while its map is collapsed');

    // --- Space on the collapsed active map re-expands and selects its first leaf; focus retained ---
    await page.keyboard.press('Space');
    await waitExpanded(page, mapTreePath('Inferno'), true);
    await waitForSelection(page, infernoCt);
    rowInfo = await page.evaluate((id) => ({
      focused: document.activeElement === window.__qaRow,
      sameNode: document.getElementById(id) === window.__qaRow,
      expanded: window.__qaRow.getAttribute('aria-expanded'),
    }), infernoMapId);
    assert.deepEqual(rowInfo, { focused: true, sameNode: true, expanded: 'true' }, 'Space re-expands and keeps focus/DOM identity');
    await assertNoHorizontalOverflow(page, 'site tree keyboard');

    // --- Tab walks visible rows in DOM order: map → side → utility → file ---
    await page.goto(`${base}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await waitForSelection(page, first);
    await page.locator(`[id="${infernoMapId}"]`).focus();
    // fresh page: Mirage is expanded, Inferno is collapsed. Focus Mirage map row and Tab through its open branch.
    const mirageMapRow = await getTreeRow(page, mapTreePath('Mirage'));
    const mirageCtRow = await getTreeRow(page, sideTreePath('Mirage', 'CT'));
    const mirageFirstUtility = itemById.get('mirage-ct-a-retake-ct').utility;
    const mirageUtilityRow = await getTreeRow(page, utilityTreePath('Mirage', 'CT', mirageFirstUtility));
    const mirageFileRow = await getTreeRow(page, itemTreePath(first));
    await page.locator(`[id="${mirageMapRow.id}"]`).focus();
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.id), mirageCtRow.id, 'Tab: map → expanded side folder');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.id), mirageUtilityRow.id, 'Tab: side → expanded utility folder');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.id), mirageFileRow.id, 'Tab: utility → throw file');

    // --- keyboard file selection + DOM identity: expand Dust2 with Enter, then Space on second file ---
    const dust2MapRow = await getTreeRow(page, mapTreePath('Dust2'));
    await page.locator(`[id="${dust2MapRow.id}"]`).focus();
    await page.keyboard.press('Enter');
    await waitForSelection(page, dust2First);
    state = await getSiteState(page);
    expectItem(state, dust2First, 'keyboard Dust2 expand');
    const secondFileRow = await getTreeRow(page, itemTreePath(dust2Second));
    await page.evaluate((id) => {
      window.__qaFile = document.getElementById(id);
      window.__qaFile.dataset.qaIdentity = 'file-keep';
    }, secondFileRow.id);
    await page.locator(`[id="${secondFileRow.id}"]`).focus();
    await page.keyboard.press('Space');
    await waitForSelection(page, dust2Second);
    state = await getSiteState(page);
    expectItem(state, dust2Second, 'keyboard file select');
    assert.equal(state.hash, siteHash(dust2Second));
    const fileInfo = await page.evaluate((id) => ({
      sameNode: document.getElementById(id) === window.__qaFile,
      identityMark: window.__qaFile.dataset.qaIdentity,
      focused: document.activeElement === window.__qaFile,
      current: window.__qaFile.getAttribute('aria-current'),
      previousCurrent: [...document.querySelectorAll('.tree-row--file[aria-current="true"]')].map((el) => el.textContent.replace(/\s+/g, ' ').trim()),
      fileRowCount: document.querySelectorAll('.tree-row--file').length,
    }), secondFileRow.id);
    assert.equal(fileInfo.sameNode, true, 'file row DOM node is not rebuilt on selection');
    assert.equal(fileInfo.identityMark, 'file-keep');
    assert.equal(fileInfo.focused, true, 'focus stays on the file row after Space');
    assert.equal(fileInfo.current, 'true');
    assert.equal(fileInfo.previousCurrent.length, 1, 'exactly one aria-current file');
    assert.equal(fileInfo.fileRowCount, 20, 'all 20 throw files exist in the DOM (tree is built once)');

    // --- clicking an expanded active utility collapses only; re-clicking re-selects its first leaf ---
    const dust2UtilityPath = utilityTreePath('Dust2', 'T', 'A点过点烟');
    await clickTreeRow(page, dust2UtilityPath);
    await waitExpanded(page, dust2UtilityPath, false);
    state = await getSiteState(page);
    expectItem(state, dust2Second, 'collapse utility keeps detail', { pathOpen: false });
    assert.equal(state.hash, siteHash(dust2Second));
    const focusedAfterClick = await page.evaluate(() => document.activeElement?.getAttribute('data-kind'));
    assert.equal(focusedAfterClick, 'utility', 'mouse click on a folder focuses that folder row');
    await clickTreeRow(page, dust2UtilityPath);
    await waitForSelection(page, dust2First);
    state = await getSiteState(page);
    expectItem(state, dust2First, 're-expand utility → first leaf');
    assert.equal(state.hash, siteHash(dust2First), 're-expanding an active ancestor selects its first leaf');
    // collapse + re-expand an expanded NON-active folder (Mirage) => collapse only, then first leaf of Mirage.
    await clickTreeRow(page, mapTreePath('Mirage'));
    await waitExpanded(page, mapTreePath('Mirage'), false);
    state = await getSiteState(page);
    expectItem(state, dust2First, 'collapse non-active folder keeps detail');
    const mirageCollapsed = await getTreeRow(page, mapTreePath('Mirage'));
    assert.equal(mirageCollapsed.ancestor, false, 'non-active collapsed folder has no ancestor marker');
    await clickTreeRow(page, mapTreePath('Mirage'));
    await waitForSelection(page, first);
    state = await getSiteState(page);
    expectItem(state, first, 'expand non-active folder selects its first leaf');
    assert.equal(state.hash, siteHash(first));
    await assertNoHorizontalOverflow(page, 'site tree keyboard end');
    await assertNoSmallText(page, 'site tree keyboard end');
    await shot(page, 'site-tree-keyboard-1440.png');

    assertCleanBrowserErrors(errors, { label: 'site tree keyboard' });
  } catch (err) {
    console.error('Browser errors at failure:\n', formatErrors(errors));
    throw err;
  } finally {
    await context.close();
  }
});

/* ========================================================================== */
/* 2. Responsive: 260px/18vw tree sidebar, two columns at 1440/1280, mobile nav cap, no overflow, >=16px text */
/* ========================================================================== */
test('site: responsive layout across 6 viewports — narrower 260px/18vw tree sidebar, two columns at 1440/1280, mobile cap, no overflow, >=16px text', async () => {
  const measured = {};
  for (const viewport of VIEWPORTS) {
    const tag = `${viewport.width}x${viewport.height}`;
    const { context, page, errors } = await openPage(browser, { viewport });
    try {
      await gotoSite(page, base);
      const first = items[0];
      await waitForSelection(page, first);
      await page.waitForTimeout(150);

      const layout = await page.evaluate(() => {
        const rect = (sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        };
        const grid = document.querySelector('.detail-grid');
        const cols = getComputedStyle(grid).gridTemplateColumns.split(' ').filter((part) => part && part !== 'none');
        return {
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          scrollWidth: document.documentElement.scrollWidth,
          sidebar: rect('.sidebar'),
          content: rect('.content'),
          detail: rect('.detail'),
          grid: rect('.detail-grid'),
          imagePanel: rect('.panel--image'),
          textPanel: rect('.panel--text'),
          imageCard: rect('.image-card'),
          nav: rect('.nav'),
          tree: rect('.tree'),
          brand: rect('.brand'),
          foot: rect('.sidebar-foot'),
          admin: rect('.admin-link'),
          cols,
          gridDisplay: getComputedStyle(grid).display,
          appDisplay: getComputedStyle(document.querySelector('.app')).display,
          sidebarOverflowY: getComputedStyle(document.querySelector('.sidebar')).overflowY,
          navOverflowY: getComputedStyle(document.querySelector('.nav')).overflowY,
          navMaxHeight: getComputedStyle(document.querySelector('.nav')).maxHeight,
          navClientHeight: document.querySelector('.nav').clientHeight,
          navScrollHeight: document.querySelector('.nav').scrollHeight,
          navScrollWidth: document.querySelector('.nav').scrollWidth,
          navClientWidth: document.querySelector('.nav').clientWidth,
          scrollY: window.scrollY,
        };
      });
      measured[tag] = layout;

      // --- no horizontal overflow / no small text / nothing sticks out at any viewport ---
      await assertNoHorizontalOverflow(page, `site ${tag}`);
      await assertNoSmallText(page, `site ${tag}`);
      await assertElementsWithinViewport(
        page,
        ['.brand', '.nav', '.tree', '.tree-row', '.tree-label', '.sidebar-foot', '.admin-link', '.detail', '.context-line', '.utility-title', '.throw-line', '.detail-grid', '.image-card', '.profile-text'],
        `site ${tag}`
      );
      assert.equal(layout.scrollY, 0, `${tag}: initial load must not scroll the page`);

      // --- folder tree is present at every viewport; initial expansion is only the active path ---
      const tree = await getTreeState(page);
      assert.equal(tree.tree.present, true, `${tag}: tree present`);
      assert.equal(tree.tree.rowCount, 7 + 11 + 16 + 20, `${tag}: 7 map folders + 11 side folders + 16 utility folders + 20 throw files`);
      assert.equal(tree.tree.empty.present, false, `${tag}: no empty placeholder with fixtures`);
      assertExpanded(tree, [mapTreePath('Mirage'), sideTreePath('Mirage', 'CT'), utilityTreePath('Mirage', 'CT', 'A点回防烟')], `${tag}: initial`);
      assert.deepEqual(tree.current, [itemTreePath(first)], `${tag}: active file`);
      assert.equal(tree.currentRow.visible, true, `${tag}: active file visible`);
      for (const row of tree.rows) {
        assert.ok(row.rect.left >= -1 && row.rect.right <= viewport.width + 1, `${tag}: tree row inside viewport (${row.kind} ${row.label.slice(0, 16)})`);
      }

      // --- sidebar / nav geometry ---
      assert.ok(layout.sidebar, `${tag}: sidebar`);
      assert.ok(layout.nav, `${tag}: nav scroll container`);
      assert.ok(layout.brand && layout.admin, `${tag}: brand + admin footer`);
      assert.ok(layout.brand.top >= 0 && layout.brand.bottom <= viewport.height + 1, `${tag}: brand visible in the viewport`);
      assert.ok(layout.admin.top >= 0 && layout.admin.bottom <= viewport.height + 1, `${tag}: local admin footer visible without scrolling`);
      assert.ok(layout.nav.right <= layout.sidebar.right + 1, `${tag}: nav inside the sidebar`);
      assert.equal(layout.navOverflowY, 'auto', `${tag}: .nav is the independent scroll container`);
      assert.ok(layout.navScrollWidth <= layout.navClientWidth + 1, `${tag}: tree does not scroll horizontally`);

      if (viewport.width >= 1280) {
        // Desktop shell: sidebar is a left column, content fills the rest.
        assert.ok(layout.content, `${tag}: content column`);
        assert.ok(Math.abs(layout.sidebar.left) <= 1, `${tag}: sidebar starts at x=0`);
        assert.ok(Math.abs(layout.content.left - layout.sidebar.right) <= 1, `${tag}: content starts where the sidebar ends`);
        assert.ok(Math.abs(layout.sidebar.width + layout.content.width - viewport.width) <= 1, `${tag}: sidebar + content fill the viewport`);
        assert.ok(layout.sidebar.height >= viewport.height - 1, `${tag}: sidebar full height`);
        assert.equal(layout.sidebarOverflowY, 'hidden', `${tag}: desktop sidebar itself does not scroll; .nav scrolls`);
        assert.ok(layout.nav.bottom <= layout.admin.top + 1, `${tag}: nav ends above the pinned admin footer`);
        assert.ok(layout.nav.top >= layout.brand.bottom - 1, `${tag}: nav starts below the brand`);
      }

      // --- new narrower sidebar widths: clamp(260px, 18vw, 360px) ---
      if (viewport.width === 1440 || viewport.width === 1280 || viewport.width === 1024) {
        assert.ok(Math.abs(layout.sidebar.width - 260) <= 1, `${tag}: sidebar should clamp to 260px (got ${layout.sidebar.width}px)`);
      }
      if (viewport.width === 1920) {
        assert.ok(Math.abs(layout.sidebar.width - 345.6) <= 1, `${tag}: sidebar should be 18vw ≈ 345.6px (got ${layout.sidebar.width}px)`);
        assert.ok(Math.abs(layout.sidebar.width / viewport.width - 0.18) <= 0.002, `${tag}: 1920 sidebar ratio ≈ 18%`);
      }

      // --- two columns at 1440 & 1280; single column at ≤1024 ---
      if (viewport.width === 1440 || viewport.width === 1280) {
        assert.equal(layout.cols.length, 2, `${tag}: two-column detail grid (${layout.cols.join(' | ')})`);
        assert.ok(layout.imagePanel && layout.textPanel, `${tag}: both panels exist`);
        assert.ok(layout.imagePanel.left < layout.textPanel.left, `${tag}: image section is the left column`);
        assert.ok(Math.abs(layout.imagePanel.top - layout.textPanel.top) <= 2, `${tag}: sections start on the same row`);
        assert.ok(layout.textPanel.right <= viewport.width + 1, `${tag}: text column inside viewport`);
        assert.ok(layout.imagePanel.width > 300, `${tag}: image column keeps useful width (${layout.imagePanel.width})`);
        assert.ok(layout.textPanel.width > 200, `${tag}: text column keeps useful width (${layout.textPanel.width})`);
      } else if (viewport.width <= 1024) {
        assert.equal(layout.cols.length, 1, `${tag}: single-column detail grid (${layout.cols.join(' | ')})`);
        assert.ok(layout.textPanel.top >= layout.imagePanel.bottom - 1, `${tag}: text section stacks below the image section`);
      }

      // --- 768 / 390: sidebar becomes a dark top panel; .nav is capped and scrolls internally ---
      if (viewport.width <= 768) {
        assert.equal(layout.appDisplay, 'block', `${tag}: mobile shell stacks modules`);
        assert.ok(Math.abs(layout.sidebar.left) <= 1 && Math.abs(layout.sidebar.width - viewport.width) <= 1, `${tag}: sidebar spans the mobile width`);
        assert.ok(layout.sidebar.top <= 1, `${tag}: sidebar sits at the top`);
        assert.ok(layout.content.top >= layout.sidebar.bottom - 1, `${tag}: detail content sits below the top nav panel`);
        assert.equal(layout.sidebarOverflowY, 'visible', `${tag}: mobile sidebar does not trap scrolling`);
        assert.ok(layout.navClientHeight <= 400 + 1, `${tag}: mobile .nav capped at min(48vh, 400px) (clientHeight ${layout.navClientHeight})`);
        assert.ok(layout.navMaxHeight.includes('400px') || layout.navMaxHeight.includes('min('), `${tag}: mobile .nav max-height rule (${layout.navMaxHeight})`);
        assert.ok(layout.navClientHeight <= viewport.height * 0.48 + 2, `${tag}: mobile .nav no taller than 48vh`);
        assert.ok(layout.navScrollHeight > layout.navClientHeight, `${tag}: mobile tree overflows and scrolls internally (${layout.navScrollHeight} > ${layout.navClientHeight})`);
        assert.ok(layout.foot.top >= layout.nav.bottom - 1, `${tag}: footer sits below the capped tree`);
      }

      // --- the selected image stays inside its card and the viewport ---
      assert.ok(Math.abs(layout.imageCard.width - layout.imagePanel.width) <= 2, `${tag}: image card fills the image column`);
      assert.ok(layout.imageCard.left >= 0 && layout.imageCard.right <= viewport.width + 1, `${tag}: image card inside viewport`);

      await resetScroll(page);
      await shot(page, `site-viewport-${tag}.png`);
      if (viewport.width === 390) {
        await shot(page, 'site-mobile-full-390.png', { fullPage: true });
      }

      assertCleanBrowserErrors(errors, { label: `site ${tag}` });
    } finally {
      await context.close();
    }
  }

  // Width summary: 260 at 1440/1280/1024, 18vw at 1920, full width at 768/390.
  assert.ok(Math.abs(measured['1440x900'].sidebar.width - 260) <= 1);
  assert.ok(Math.abs(measured['1280x800'].sidebar.width - 260) <= 1);
  assert.ok(Math.abs(measured['1024x768'].sidebar.width - 260) <= 1);
  assert.ok(Math.abs(measured['1920x1080'].sidebar.width - 345.6) <= 1);
  assert.equal(Math.round(measured['768x1024'].sidebar.width), 768);
  assert.equal(Math.round(measured['390x844'].sidebar.width), 390);
  assert.ok(measured['768x1024'].navClientHeight <= 400 + 1);
  assert.ok(measured['390x844'].navClientHeight <= 400 + 1);
});

/* ========================================================================== */
/* 3. Arbitrary text + images: every fixture profile rendered correctly         */
/* ========================================================================== */

test('site: all 20 fixture profiles render arbitrary text/images; 11 images correct; missing fallback; XSS literal', async () => {
  const { context, page, errors } = await openPage(browser, { viewport: { width: 1440, height: 900 } });
  const loadedImages = new Map();
  const missing = [];
  let fallbackCount = 0;

  const screenshotByItem = {
    'mirage-ct-a-retake-ct': 'site-img-wide-1440.png',
    'mirage-t-a-ct-a-ramp': 'site-img-square-1440.png',
    'mirage-t-a-ct-a-palace': 'site-img-tall-1440.png',
    'mirage-t-window-t-spawn': 'site-img-transparent-1440.png',
    'inferno-ct-a-retake-ct': 'site-img-webp-1440.png',
    'inferno-t-b-banana-banana': 'site-img-gif-1440.png',
    'inferno-t-b-banana-apartments': 'site-img-large-1440.png',
    'nuke-ct-a-retake-missing-image': 'site-img-missing-1440.png',
    'ancient-ct-a-retake-long-text': 'site-img-longtext-1440.png',
    'unicode-ct-special-chars': 'site-img-special-1440.png',
    'unicode-t-whitespace-tabs': 'site-img-whitespace-1440.png',
    'ancient-t-short-text': 'site-img-short-1440.png',
    'long-map-ct-long-names': 'site-img-longnames-1440.png',
  };

  try {
    await gotoSite(page, base);

    for (const item of items) {
      await selectItem(page, base, item);
      await resetScroll(page);
      const state = await getSiteState(page);
      expectItem(state, item, item.id);
      await assertNoHorizontalOverflow(page, `site item ${item.id}`);

      if (item.image.endsWith('missing.png')) {
        // --- missing image fallback ---
        missing.push(item.id);
        fallbackCount += 1;
        assert.equal(state.fallback.hidden, false, `${item.id}: fallback visible`);
        assert.match(state.fallback.text, /图片暂缺/);
        assert.equal(state.fallback.buttonHidden, true);
        assert.equal(state.image.naturalWidth, 0);
        assert.match(state.fallback.text, /图片暂缺/);
        // layout does not collapse: fallback keeps the image-card area
        assert.ok(state.fallback.rect.width > 300 && state.fallback.rect.height > 150, `${item.id}: fallback must keep its layout box`);
      } else {
        const basename = path.basename(item.image);
        const expected = EXPECTED_IMAGE_SIZES[basename];
        assert.ok(expected, `${item.id}: expected natural size known for ${basename}`);
        assert.equal(state.fallback.hidden, true, `${item.id}: fallback must be hidden when the image exists`);
        assert.equal(state.image.buttonHidden, false, `${item.id}: image button should be visible`);
        assert.equal(state.image.complete, true, `${item.id}: image should be fully loaded`);
        assert.equal(state.image.naturalWidth, expected.width, `${item.id}: naturalWidth for ${basename}`);
        assert.equal(state.image.naturalHeight, expected.height, `${item.id}: naturalHeight for ${basename}`);
        assert.equal(state.image.objectFit, 'contain', `${item.id}: images must be contain (no crop/stretch)`);
        assert.equal(state.image.src, item.image, `${item.id}: image src`);
        // the rendered image box stays inside the image card and viewport
        const imgRect = state.image.rect;
        const cardRect = state.image.cardRect;
        assert.ok(imgRect.left >= cardRect.left - 1 && imgRect.right <= cardRect.right + 1, `${item.id}: image stays inside the card horizontally`);
        assert.ok(imgRect.top >= cardRect.top - 1 && imgRect.bottom <= cardRect.bottom + 1, `${item.id}: image stays inside the card vertically`);
        assert.ok(cardRect.right <= 1440 + 1, `${item.id}: image card stays inside the viewport`);
        loadedImages.set(basename, { width: state.image.naturalWidth, height: state.image.naturalHeight });
      }

      // --- per-item text/name geometry ---
      if (item.id === 'ancient-ct-a-retake-long-text') {
        assert.ok(Array.from(item.text).length >= 1000, 'fixture long text is 1000+ characters');
        assert.equal(state.textStyle.whiteSpace, 'pre-wrap', 'blank lines/tabs must be preserved with pre-wrap');
        assert.ok(state.textStyle.scrollWidth <= state.textStyle.clientWidth + 1, 'long text/URL/token must wrap, not overflow horizontally');
        assert.ok(state.textStyle.rect.right <= 1440 + 1, 'long text block must stay inside the viewport');
        const inner = await page.locator('.profile-text').evaluate((el) => el.innerText);
        assert.ok(inner.includes('\n\n'), 'blank lines between paragraphs must be preserved in rendered text');
        assert.ok(inner.includes('END-OF-LONG-TEXT-FIXTURE'), 'the end of the long text must be rendered');
        assert.ok(inner.includes('https://example.com/csutility/fixtures/very/long/path') || inner.includes('https://example.com'), 'long URL must be rendered literally');
        assert.ok(inner.includes('<script>alert(\'xss\')</script>'), 'script markup must remain literal text');
        assert.ok(inner.includes('&amp;') || inner.includes('&amp;'), 'HTML entities must remain literal text');
        await shot(page, 'site-img-longtext-1440.png');
        // scroll to the end of the long text (the right pane scrolls independently on desktop)
        await page.locator('.profile-text').evaluate((el) => el.scrollIntoView({ block: 'end' }));
        await page.waitForTimeout(200);
        await shot(page, 'site-img-longtext-end-1440.png');
        await resetScroll(page);
      }
      if (item.id === 'unicode-ct-special-chars') {
        assert.match(state.utility, /& < > " ' 道具名/);
        assert.match(state.throwName, /<b>标签<\/b>/);
        assert.match(state.map, /極限測試場/);
        assert.equal(state.injected.bold, 0, 'literal <b> in data must not create elements');
        assert.equal(state.injected.scripts, 0);
        const navBold = await page.evaluate(() => document.querySelectorAll('.sidebar b').length);
        assert.equal(navBold, 0, 'literal <b> in nav labels must not create elements');
        assert.equal(state.injected.totalScripts, 1);
        await shot(page, 'site-img-special-1440.png');
      }
      if (item.id === 'unicode-t-whitespace-tabs') {
        assert.equal(state.textStyle.whiteSpace, 'pre-wrap');
        assert.ok(state.textStyle.scrollWidth <= state.textStyle.clientWidth + 1);
        const inner = await page.locator('.profile-text').evaluate((el) => el.innerText);
        assert.ok(inner.startsWith('  首行前有两个空格'), 'leading spaces must be preserved visually');
        await shot(page, 'site-img-whitespace-1440.png');
      }
      if (item.id === 'ancient-t-short-text') {
        assert.equal(state.profileText, item.text);
        assert.ok(state.textStyle.rect.height < 140, 'a one-line short text should not stretch the panel');
        const panelText = await page.locator('.panel--text').evaluate((el) => el.innerText.replace(/\s+/g, ' ').trim());
        assert.ok(panelText.includes(item.text), 'short text should be the only body text');
        assert.ok(!panelText.includes('暂无'), 'no placeholder text for a short profile');
        await shot(page, 'site-img-short-1440.png');
      }
      if (item.id === 'long-map-ct-long-names') {
        assert.ok(state.titleStyle.scrollWidth <= state.titleStyle.clientWidth + 1, '120-char title must wrap');
        assert.ok(state.titleStyle.rect.right <= 1440 + 1);
        assert.ok(state.titleStyle.rect.height > 80);
        assert.ok(state.throwStyle.scrollWidth <= state.throwStyle.clientWidth + 1, '110-char throw name must wrap');
        assert.ok(state.throwStyle.rect.right <= 1440 + 1);
        await assertElementsWithinViewport(page, ['.utility-title', '.throw-name', '.context-map'], 'site long names');
        await shot(page, 'site-img-longnames-1440.png');
      }
      if (item.id === 'mirage-t-window-t-spawn') {
        // Real alpha: the transparent PNG must keep transparent corners over the card background.
        const alpha = await page.evaluate(() => {
          const img = document.querySelector('.detail .profile-image');
          const canvas = document.createElement('canvas');
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0);
          const corners = [
            [1, 1],
            [img.naturalWidth - 2, 1],
            [1, img.naturalHeight - 2],
            [img.naturalWidth - 2, img.naturalHeight - 2],
          ];
          return corners.map(([x, y]) => ctx.getImageData(x, y, 1, 1).data[3]);
        });
        assert.ok(alpha.some((value) => value === 0), `transparent PNG should keep alpha=0 corners, got ${alpha.join(',')}`);
        await shot(page, 'site-img-transparent-1440.png');
      } else if (item.id === 'inferno-t-b-banana-banana') {
        // The fixture GIF is a 3-frame animation (400 ms/frame, infinite loop).
        // Canvas drawImage only captures the first frame in Chrome, so sample
        // the actually painted page: screenshots ~450ms apart must differ.
        const imageCard = page.locator('.detail .image-card');
        const frames = [];
        for (let i = 0; i < 3; i += 1) {
          frames.push(await imageCard.screenshot());
          await page.waitForTimeout(450);
        }
        const distinctFrames = new Set(frames.map((buffer) => buffer.toString('base64'))).size;
        assert.ok(
          distinctFrames > 1,
          `animated GIF should advance frames in the page (3 frames, 400ms/frame); distinct screenshots=${distinctFrames}`
        );
        await shot(page, 'site-img-gif-1440.png');
      } else if (screenshotByItem[item.id] && !['ancient-ct-a-retake-long-text', 'unicode-ct-special-chars', 'unicode-t-whitespace-tabs', 'ancient-t-short-text', 'long-map-ct-long-names'].includes(item.id)) {
        await shot(page, screenshotByItem[item.id]);
      }
    }

    // --- all 11 images loaded with the expected natural sizes; exactly 1 fallback ---
    assert.equal(fallbackCount, 1, 'exactly one fixture item exercises the missing-image fallback');
    assert.deepEqual(missing, ['nuke-ct-a-retake-missing-image']);
    assert.equal(loadedImages.size, 11, `all 11 fixture images should have been rendered and decoded, got ${[...loadedImages.keys()].join(', ')}`);
    for (const [basename, expected] of Object.entries(EXPECTED_IMAGE_SIZES)) {
      const actual = loadedImages.get(basename);
      assert.ok(actual, `image ${basename} should have loaded`);
      assert.deepEqual(actual, expected, `${basename}: natural size`);
    }

    // --- missing-image fallback holds after leaving and re-entering ---
    const missingItem = itemById.get('nuke-ct-a-retake-missing-image');
    await selectItem(page, base, itemById.get('nuke-ct-b-retake-ct'));
    await selectItem(page, base, missingItem);
    const again = await getSiteState(page);
    assert.equal(again.fallback.hidden, false);
    assert.match(again.fallback.text, /图片暂缺/);

    assertCleanBrowserErrors(errors, { label: 'site content test', allowMissingImage: true });
    // The only 404 may be the intentionally missing fixture image.
    const missing404s = errors.bad.filter((entry) => entry.url.includes('missing.png'));
    assert.ok(missing404s.length >= 1, 'the intentional missing.png 404 should be the only failed request');
  } catch (err) {
    console.error('Browser errors at failure:\n', formatErrors(errors));
    throw err;
  } finally {
    await context.close();
  }
});

/* ========================================================================== */
/* 4. Lightbox: open/close via Escape, close button and backdrop; focus returns; images fit viewport */
/* ========================================================================== */
async function openLightbox(page) {
  await page.locator('.image-button').click();
  await page.waitForFunction(() => document.querySelector('#lightbox')?.open === true, null, { timeout: 10000 });
  await page.waitForFunction(
    () => {
      const img = document.querySelector('#lightbox-image');
      return Boolean(img) && img.complete && img.naturalWidth > 0;
    },
    null,
    { timeout: 20000 }
  );
}

async function getLightboxState(page) {
  return page.evaluate(() => {
    const rectOf = (el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    };
    const dialog = document.querySelector('#lightbox');
    const img = document.querySelector('#lightbox-image');
    const figure = document.querySelector('#lightbox-figure');
    const close = document.querySelector('#lightbox-close');
    return {
      open: dialog.open,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      img: {
        src: img.getAttribute('src'),
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
        objectFit: getComputedStyle(img).objectFit,
        alt: img.alt,
        rect: rectOf(img),
      },
      figure: rectOf(figure),
      close: rectOf(close),
      dialog: rectOf(dialog),
      activeId: document.activeElement?.id ?? null,
      bodyClass: document.body.className,
      triggerClass: document.querySelector('.image-button')?.className ?? null,
    };
  });
}

async function assertLightboxFits(state, naturalWidth, naturalHeight, label) {
  const { img } = state;
  const ar = naturalWidth / naturalHeight;
  const renderedAr = img.rect.width / img.rect.height;
  assert.ok(
    Math.abs(renderedAr - ar) / ar < 0.03,
    `${label}: lightbox image must keep its aspect ratio (rendered ${renderedAr.toFixed(3)} vs natural ${ar.toFixed(3)})`
  );
  assert.equal(img.objectFit, 'contain');
  assert.ok(img.rect.left >= -1 && img.rect.top >= -1, `${label}: lightbox image must not start outside the viewport`);
  assert.ok(img.rect.right <= state.innerWidth + 1, `${label}: lightbox image must fit horizontally (${img.rect.right} <= ${state.innerWidth})`);
  assert.ok(img.rect.bottom <= state.innerHeight + 1, `${label}: lightbox image must fit vertically (${img.rect.bottom} <= ${state.innerHeight})`);
  assert.ok(state.figure.left >= -1 && state.figure.top >= -1 && state.figure.right <= state.innerWidth + 1 && state.figure.bottom <= state.innerHeight + 1, `${label}: lightbox figure must fit the viewport`);
  assert.ok(state.close.left >= 0 && state.close.right <= state.innerWidth + 1 && state.close.top >= 0 && state.close.bottom <= state.innerHeight + 1, `${label}: close button must be reachable`);
  assert.equal(state.activeId, 'lightbox-close', `${label}: close button should receive focus on open`);
  assert.ok(state.bodyClass.includes('is-locked'), `${label}: body should be scroll-locked while the lightbox is open`);
  assert.match(img.alt, /示意图$/);
}

async function assertLightboxClosedAndFocusReturned(page, label) {
  // The dialog's `close` event removes the scroll lock and restores focus;
  // wait for all three signals to settle together.
  await page.waitForFunction(
    () => {
      const dialog = document.querySelector('#lightbox');
      if (!dialog || dialog.open) return false;
      if (document.body.classList.contains('is-locked')) return false;
      const active = document.activeElement;
      return Boolean(active && active.classList && active.classList.contains('image-button'));
    },
    null,
    { timeout: 10000 }
  );
  const state = await page.evaluate(() => ({
    activeClass: document.activeElement?.className ?? null,
    bodyClass: document.body.className,
    open: document.querySelector('#lightbox').open,
  }));
  assert.equal(state.open, false, `${label}: lightbox closed`);
  assert.match(state.activeClass, /image-button/, `${label}: focus must return to the image button`);
  assert.ok(!state.bodyClass.includes('is-locked'), `${label}: body scroll lock must be released`);
}

test('site: lightbox open/close via Escape, close button and backdrop; focus returns; images fit viewport', async () => {
  const tall = itemById.get('mirage-t-a-ct-a-palace');
  const large = itemById.get('inferno-t-b-banana-apartments');
  const transparent = itemById.get('mirage-t-window-t-spawn');
  const gif = itemById.get('inferno-t-b-banana-banana');

  // --- desktop ---
  {
    const { context, page, errors } = await openPage(browser, { viewport: { width: 1440, height: 900 } });
    try {
      await gotoSite(page, base);

      // wide 1600x500 (initial Mirage CT first throw)
      await openLightbox(page);
      let lb = await getLightboxState(page);
      assert.equal(lb.open, true);
      assert.equal(lb.img.naturalWidth, 1600);
      assert.equal(lb.img.naturalHeight, 500);
      await assertLightboxFits(lb, 1600, 500, 'wide lightbox 1440');
      assert.ok(lb.img.rect.width > lb.img.rect.height * 2, 'wide image should render wide inside the lightbox');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'lightbox-close');
      await shot(page, 'site-lightbox-wide-1440.png');
      await page.keyboard.press('Escape');
      await assertLightboxClosedAndFocusReturned(page, 'wide lightbox Escape');

      // tall 500x1200 via the folder tree (Mirage → T → A点警家烟 → A宫殿丢法)
      await selectTreeLeaf(page, tall);
      await openLightbox(page);
      lb = await getLightboxState(page);
      assert.equal(lb.img.naturalWidth, 500);
      assert.equal(lb.img.naturalHeight, 1200);
      await assertLightboxFits(lb, 500, 1200, 'tall lightbox 1440');
      assert.ok(lb.img.rect.height > lb.img.rect.width * 1.5, 'tall image should render tall inside the lightbox');
      await shot(page, 'site-lightbox-tall-1440.png');
      await page.locator('#lightbox-close').click();
      await assertLightboxClosedAndFocusReturned(page, 'tall lightbox close button');

      // large 3000x2000 (Inferno T second throw)
      await selectTreeLeaf(page, large);
      await openLightbox(page);
      lb = await getLightboxState(page);
      assert.equal(lb.img.naturalWidth, 3000);
      assert.equal(lb.img.naturalHeight, 2000);
      await assertLightboxFits(lb, 3000, 2000, 'large lightbox 1440');
      await shot(page, 'site-lightbox-large-1440.png');
      await page.mouse.click(4, 4);
      await assertLightboxClosedAndFocusReturned(page, 'large lightbox backdrop');

      // transparent PNG + GIF also open and close cleanly
      await selectTreeLeaf(page, transparent);
      await openLightbox(page);
      lb = await getLightboxState(page);
      assert.equal(lb.img.naturalWidth, 900);
      await assertLightboxFits(lb, 900, 600, 'transparent lightbox 1440');
      await page.keyboard.press('Escape');
      await assertLightboxClosedAndFocusReturned(page, 'transparent lightbox Escape');

      await selectTreeLeaf(page, gif);
      await openLightbox(page);
      lb = await getLightboxState(page);
      assert.equal(lb.img.naturalWidth, 900);
      assert.equal(lb.img.naturalHeight, 600);
      assert.match(lb.img.src, /gif-900x600\.gif$/);
      await assertLightboxFits(lb, 900, 600, 'gif lightbox 1440');
      await page.keyboard.press('Escape');
      await assertLightboxClosedAndFocusReturned(page, 'gif lightbox Escape');

      assertCleanBrowserErrors(errors, { label: 'site lightbox 1440' });
    } finally {
      await context.close();
    }
  }

  // --- mobile 390x844 ---
  {
    const { context, page, errors } = await openPage(browser, { viewport: { width: 390, height: 844 } });
    try {
      await gotoSite(page, base);
      await selectTreeLeaf(page, tall);
      await scrollDetailIntoView(page);
      await openLightbox(page);
      let lb = await getLightboxState(page);
      assert.equal(lb.innerWidth, 390);
      assert.equal(lb.img.naturalWidth, 500);
      assert.equal(lb.img.naturalHeight, 1200);
      await assertLightboxFits(lb, 500, 1200, 'tall lightbox 390');
      assert.ok(lb.img.rect.height <= 844);
      await shot(page, 'site-lightbox-tall-390.png');
      await page.keyboard.press('Escape');
      await assertLightboxClosedAndFocusReturned(page, 'mobile tall lightbox Escape');

      await selectTreeLeaf(page, items[0]);
      await scrollDetailIntoView(page);
      await openLightbox(page);
      lb = await getLightboxState(page);
      await assertLightboxFits(lb, 1600, 500, 'wide lightbox 390');
      assert.ok(lb.img.rect.width <= 390 - 20, 'lightbox image should leave a margin on mobile');
      await shot(page, 'site-lightbox-wide-390.png');
      await page.mouse.click(3, 3);
      await assertLightboxClosedAndFocusReturned(page, 'mobile wide lightbox backdrop');

      await assertNoHorizontalOverflow(page, 'site lightbox 390');
      assertCleanBrowserErrors(errors, { label: 'site lightbox 390' });
    } finally {
      await context.close();
    }
  }
});

/* ========================================================================== */
/* 5. Deep links: restore only active path, reload, hashchange keeps open branches, stale-hash fallback */
/* ========================================================================== */
test('site: deep-link hash restore expands only the active path, reload, live hashchange keeps open branches, stale hash fallback', async () => {
  const { context, page, errors } = await openPage(browser, { viewport: { width: 1440, height: 900 } });
  const deepLinks = {};
  const first = items[0];
  const longText = itemById.get('ancient-ct-a-retake-long-text');
  const special = itemById.get('unicode-ct-special-chars');
  const longNames = itemById.get('long-map-ct-long-names');
  const infernoCt = itemById.get('inferno-ct-a-retake-ct');
  const infernoTFirst = itemById.get('inferno-t-b-banana-banana');
  const infernoTBig = itemById.get('inferno-t-b-banana-apartments');
  const dust2First = itemById.get('dust2-t-a-cross-long');
  const firstPath = [mapTreePath('Mirage'), sideTreePath('Mirage', 'CT'), utilityTreePath('Mirage', 'CT', 'A点回防烟')];

  const freshErrors = [];
  async function openFresh() {
    const fresh = await context.newPage();
    const errs = { page: [], dialogs: [], console: [] };
    fresh.on('pageerror', (err) => errs.page.push(String(err)));
    fresh.on('dialog', async (dialog) => {
      errs.dialogs.push(dialog.message());
      await dialog.dismiss().catch(() => {});
    });
    fresh.on('console', (msg) => {
      if (msg.type() === 'error') errs.console.push(msg.text());
    });
    return { fresh, errs };
  }

  try {
    await gotoSite(page, base);
    await waitForSelection(page, first);

    // --- build deep links by real tree clicks ---
    // #16: map Ancient → first leaf (Ancient CT long text)
    await clickTreeRow(page, mapTreePath('Ancient'));
    await waitForSelection(page, longText);
    let state = await getSiteState(page);
    expectItem(state, longText, 'drill to long text');
    deepLinks.longText = page.url();
    assert.ok(deepLinks.longText.includes('#map=Ancient'), 'hash contains the map');
    assert.ok(decodeURIComponent(deepLinks.longText).includes('A点回防烟（长文本测试）'), 'hash encodes the Chinese utility name');

    // #18: custom Unicode map → first leaf (special chars)
    await clickTreeRow(page, mapTreePath(special.map));
    await waitForSelection(page, special);
    state = await getSiteState(page);
    expectItem(state, special, 'drill to special chars');
    deepLinks.special = page.url();

    // #20: long map → first leaf (long names)
    await clickTreeRow(page, mapTreePath(longNames.map));
    await waitForSelection(page, longNames);
    state = await getSiteState(page);
    expectItem(state, longNames, 'drill to long names');
    deepLinks.longNames = page.url();

    // exact deep link to a non-first throw: Inferno → T → B点香蕉烟 → B二楼丢法
    await clickTreeRow(page, mapTreePath('Inferno'));
    await waitForSelection(page, infernoCt);
    await clickTreeRow(page, sideTreePath('Inferno', 'T'));
    await waitForSelection(page, infernoTFirst);
    await clickTreeRow(page, itemTreePath(infernoTBig));
    await waitForSelection(page, infernoTBig);
    state = await getSiteState(page);
    expectItem(state, infernoTBig, 'drill to second throw');
    deepLinks.infernoTBig = page.url();

    // --- fresh page per deep link: only the selected path is expanded; reload is stable ---
    for (const [key, item, expectedExpanded] of [
      ['longText', longText, [mapTreePath('Ancient'), sideTreePath('Ancient', 'CT'), utilityTreePath('Ancient', 'CT', longText.utility)]],
      ['special', special, [mapTreePath(special.map), sideTreePath(special.map, 'CT'), utilityTreePath(special.map, 'CT', special.utility)]],
      ['longNames', longNames, [mapTreePath(longNames.map), sideTreePath(longNames.map, 'CT'), utilityTreePath(longNames.map, 'CT', longNames.utility)]],
      ['infernoTBig', infernoTBig, [mapTreePath('Inferno'), sideTreePath('Inferno', 'T'), utilityTreePath('Inferno', 'T', 'B点香蕉烟')]],
    ]) {
      const { fresh, errs } = await openFresh();
      try {
        await fresh.goto(deepLinks[key], { waitUntil: 'domcontentloaded', timeout: 30000 });
        await waitForSelection(fresh, item);
        let freshState = await getSiteState(fresh);
        expectItem(freshState, item, `deep link ${key}`);
        assert.equal(freshState.hash, siteHash(item), `deep link ${key}: hash kept`);
        let freshTree = await getTreeState(fresh);
        assertExpanded(freshTree, expectedExpanded, `fresh deep link ${key} expands ONLY the active path`);
        assert.equal(freshTree.rows.filter((row) => row.expanded === true).length, 3, `deep link ${key}: exactly 3 folders open`);
        assert.equal(freshTree.rows.filter((row) => row.kind === 'map' && row.expanded === true).length, 1, `deep link ${key}: only one map open`);

        await fresh.reload({ waitUntil: 'domcontentloaded' });
        await waitForSelection(fresh, item);
        freshState = await getSiteState(fresh);
        expectItem(freshState, item, `deep link ${key} after reload`);
        freshTree = await getTreeState(fresh);
        assertExpanded(freshTree, expectedExpanded, `deep link ${key} after reload: only the active path stays open`);
        assert.deepEqual(errs.page, [], `deep link ${key}: no page errors`);
        assert.deepEqual(errs.dialogs, [], `deep link ${key}: no dialogs`);
        assert.deepEqual(errs.console, [], `deep link ${key}: no console errors`);
        if (key === 'special') {
          assert.equal(freshState.injected.bold, 0);
          assert.equal(freshState.injected.scripts, 0);
          assert.equal(await fresh.evaluate(() => document.querySelectorAll('.sidebar b, .detail b').length), 0);
        }
        if (key === 'longText') {
          await assertNoHorizontalOverflow(fresh, 'deep link long text');
          await assertNoSmallText(fresh, 'deep link long text');
        }
        if (key === 'longNames') {
          await assertNoSmallText(fresh, 'deep link long names');
        }
      } finally {
        await fresh.close();
      }
    }

    // --- hashchange on the open page: selected path expands, other open branches are KEPT ---
    await clickTreeRow(page, mapTreePath('Dust2'));
    await waitForSelection(page, dust2First);
    const beforeHashChange = await getTreeState(page);
    assert.ok(beforeHashChange.expanded.some((p) => treePathEquals(p, mapTreePath('Dust2'))));
    assert.ok(beforeHashChange.expanded.some((p) => treePathEquals(p, mapTreePath('Ancient'))), 'Ancient branch open before hashchange');
    assert.ok(beforeHashChange.expanded.some((p) => treePathEquals(p, mapTreePath(longNames.map))), 'long map branch open before hashchange');
    await page.evaluate((hash) => {
      location.hash = hash;
    }, siteHash(longText));
    await waitForSelection(page, longText);
    state = await getSiteState(page);
    expectItem(state, longText, 'hashchange');
    assert.equal(state.hash, siteHash(longText));
    const afterHashChange = await getTreeState(page);
    for (const kept of [mapTreePath('Dust2'), sideTreePath('Dust2', 'T'), mapTreePath('Ancient'), mapTreePath(longNames.map), mapTreePath(special.map), mapTreePath('Inferno')]) {
      assert.ok(
        afterHashChange.expanded.some((p) => treePathEquals(p, kept)),
        `hashchange keeps previously open branch: ${treePathKey(kept)}`
      );
    }
    assert.equal(afterHashChange.rows.filter((row) => row.kind === 'map' && row.expanded === true).length, 6, 'six map branches stay open after hashchange (Mirage, Ancient, custom, long map, Inferno, Dust2)');
    assert.deepEqual(afterHashChange.current, [itemTreePath(longText)], 'hashchange selects the requested file');
    assert.equal(afterHashChange.currentRow.visible, true, 'hashchange expands the selected path');
    await assertNoHorizontalOverflow(page, 'hashchange multi-branch');

    // --- stale / unknown hash on a FRESH page falls back to the first profile and normalises the hash ---
    {
      const { fresh, errs } = await openFresh();
      try {
        await fresh.goto(`${base}/#map=NoSuchMap&side=CT&utility=missing&throw=missing`, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await waitForSelection(fresh, first);
        let staleState = await getSiteState(fresh);
        expectItem(staleState, first, 'stale hash fallback');
        assert.equal(staleState.hash, siteHash(first), 'stale hash is normalised to the first profile');
        const staleTree = await getTreeState(fresh);
        assertExpanded(staleTree, firstPath, 'stale hash fallback expands only the first profile path');

        await fresh.goto(
          `${base}/#map=Dust2&side=T&utility=${encodeURIComponent('不存在的道具')}&throw=${encodeURIComponent('不存在的丢法')}`,
          { waitUntil: 'domcontentloaded', timeout: 30000 }
        );
        await waitForSelection(fresh, first);
        staleState = await getSiteState(fresh);
        expectItem(staleState, first, 'unknown utility fallback');
        assert.equal(staleState.hash, siteHash(first));
        assertExpanded(await getTreeState(fresh), firstPath, 'unknown utility fallback expands only the first profile path');
        assert.deepEqual(errs.page, []);
        assert.deepEqual(errs.dialogs, []);
      } finally {
        await fresh.close();
      }
    }

    assertCleanBrowserErrors(errors, { label: 'site deep links' });
  } catch (err) {
    console.error('Browser errors at failure:\n', formatErrors(errors));
    throw err;
  } finally {
    await context.close();
  }
});

/* ========================================================================== */
/* 6. Empty library: tree placeholder only + clean 暂无道具 state at 1440 and 390 */
/* ========================================================================== */
test('site: empty library shows only the tree placeholder and clean 暂无道具 state at 1440 and 390', async (t) => {
  const emptyWs = await createTempWorkspace({ fixtures: false, name: 'ui-site-empty' });
  const emptyServer = await startServer({ docsDir: emptyWs.docsDir, repoDir: emptyWs.repoDir });
  t.after(async () => {
    await emptyServer.stop();
    await emptyWs.cleanup();
  });
  const emptyBase = emptyServer.baseUrl;

  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const tag = `${viewport.width}x${viewport.height}`;
    const { context, page, errors } = await openPage(browser, { viewport });
    try {
      await page.goto(`${emptyBase}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForFunction(() => Boolean(document.querySelector('.state--empty')), null, { timeout: 20000 });
      await page.waitForTimeout(250);

      const state = await page.evaluate(() => {
        const rect = (sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        };
        const empty = document.querySelector('.state--empty');
        const treeEmpty = document.querySelector('.tree-empty');
        const nav = document.querySelector('.nav');
        return {
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          scrollWidth: document.documentElement.scrollWidth,
          emptyVisible: Boolean(empty && !empty.hidden && empty.getBoundingClientRect().height > 0),
          stateTitle: document.querySelector('.state--empty .state-title')?.textContent ?? null,
          detailCount: document.querySelectorAll('.detail').length,
          treeRowCount: document.querySelectorAll('.tree-row').length,
          treeEmpty: treeEmpty
            ? { text: treeEmpty.textContent, visible: treeEmpty.getClientRects().length > 0, rect: rect('.tree-empty') }
            : null,
          legacyNavCount: document.querySelectorAll('.nav-label, .nav-map, .nav-side, .nav-utility, .nav-throw, .nav-list, .nav-section').length,
          treePresent: Boolean(document.querySelector('.tree')),
          nav: nav ? { rect: rect('.nav'), clientHeight: nav.clientHeight, scrollHeight: nav.scrollHeight, overflowY: getComputedStyle(nav).overflowY, maxHeight: getComputedStyle(nav).maxHeight } : null,
          sidebar: rect('.sidebar'),
          content: rect('.content'),
          brand: rect('.brand'),
          admin: rect('.admin-link'),
          foot: rect('.sidebar-foot'),
          state: rect('.state--empty'),
          stateTitleRect: rect('.state--empty .state-title'),
          adminLinkVisible: (() => {
            const el = document.querySelector('.admin-link');
            if (!el) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          })(),
          hash: location.hash,
          docTitle: document.title,
          retryButtons: document.querySelectorAll('.retry-button').length,
        };
      });

      assert.equal(state.emptyVisible, true, `${tag}: empty state visible`);
      assert.equal(state.stateTitle, '暂无道具', `${tag}: empty state copy`);
      assert.equal(state.detailCount, 0, `${tag}: no profile rendered`);
      assert.equal(state.hash, '', `${tag}: empty library must not write a selection hash`);
      assert.equal(state.docTitle, 'CSUtility · CS2 道具库');
      assert.equal(state.retryButtons, 0, `${tag}: empty state is not an error`);
      assert.equal(state.legacyNavCount, 0, `${tag}: old flat nav DOM gone`);
      assert.equal(state.treePresent, true, `${tag}: tree container present`);
      assert.equal(state.treeRowCount, 0, `${tag}: empty tree has no rows (no map/side/utility/file folders)`);
      assert.ok(state.treeEmpty, `${tag}: tree placeholder present`);
      assert.equal(state.treeEmpty.text, '—', `${tag}: tree placeholder is a single dash`);
      assert.equal(state.treeEmpty.visible, true, `${tag}: tree placeholder visible`);
      assert.ok(state.treeEmpty.rect.width > 0 && state.treeEmpty.rect.height > 0, `${tag}: placeholder occupies layout`);
      assert.ok(state.treeEmpty.rect.left >= state.sidebar.left && state.treeEmpty.rect.right <= state.sidebar.right + 1, `${tag}: placeholder inside the sidebar`);

      assert.equal(state.adminLinkVisible, true, `${tag}: local preview keeps the admin link reachable`);
      assert.ok(state.brand.top >= 0 && state.brand.bottom <= viewport.height + 1, `${tag}: brand visible`);
      assert.ok(state.admin.top >= 0 && state.admin.bottom <= viewport.height + 1, `${tag}: admin footer visible without scrolling`);
      assert.ok(state.stateTitleRect.left >= 0 && state.stateTitleRect.right <= viewport.width + 1, `${tag}: empty state fits viewport`);
      assert.ok(state.content.top >= 0 && state.content.bottom > 100, `${tag}: main content area has height`);

      if (viewport.width === 1440) {
        assert.ok(Math.abs(state.sidebar.width - 260) <= 1, 'empty-state 1440: sidebar is 260px');
        assert.equal(state.nav.overflowY, 'auto', 'empty-state 1440: nav still the scroll container');
      } else {
        assert.ok(Math.abs(state.sidebar.width - 390) <= 1, 'empty-state 390: sidebar spans mobile width');
        assert.ok(state.content.top >= state.sidebar.bottom - 1, 'empty-state 390: content below top nav panel');
        assert.ok(state.nav.clientHeight <= 400 + 1, 'empty-state 390: nav cap respected');
        assert.ok(state.nav.clientHeight >= 30, 'empty-state 390: placeholder row keeps some height');
      }

      const tree = await getTreeState(page);
      assert.equal(tree.rows.length, 0, `${tag}: getTreeState sees zero rows`);
      assert.deepEqual(tree.current, []);
      assert.deepEqual(tree.expanded, []);
      assert.equal(tree.tree.empty.present, true);
      assert.equal(tree.tree.empty.text, '—');

      await assertNoHorizontalOverflow(page, `site empty ${tag}`);
      await assertNoSmallText(page, `site empty ${tag}`);
      await assertElementsWithinViewport(
        page,
        ['.brand', '.nav', '.tree', '.tree-empty', '.sidebar-foot', '.admin-link', '.state', '.state-title'],
        `site empty ${tag}`
      );
      await shot(page, `site-empty-${tag}.png`);
      if (viewport.width === 390) await shot(page, 'site-empty-390-full.png', { fullPage: true });

      assertCleanBrowserErrors(errors, { label: `site empty ${tag}` });
    } finally {
      await context.close();
    }
  }
});

/* ========================================================================== */
/* 7. Mobile 390px: tree drill-down, capped internal nav scroll + auto-reveal, long content, tall image, fallback */
/* ========================================================================== */
test('site: mobile 390px — tree drill-down, capped internal nav scroll + auto-reveal, long text/names, special chars, tall image, fallback', async () => {
  const { context, page, errors } = await openPage(browser, { viewport: { width: 390, height: 844 } });
  const first = items[0];
  const longNames = itemById.get('long-map-ct-long-names');
  const longText = itemById.get('ancient-ct-a-retake-long-text');
  const dust2First = itemById.get('dust2-t-a-cross-long');
  const longThrow = itemById.get('dust2-t-a-cross-very-long-throw-name');
  const special = itemById.get('unicode-ct-special-chars');
  const tall = itemById.get('mirage-t-a-ct-a-palace');
  const missing = itemById.get('nuke-ct-a-retake-missing-image');

  try {
    await gotoSite(page, base);
    await waitForSelection(page, first);

    // --- initial: only active path expanded; tree capped at min(48vh, 400px) and scrolls internally ---
    let tree = await getTreeState(page);
    assertExpanded(tree, [mapTreePath('Mirage'), sideTreePath('Mirage', 'CT'), utilityTreePath('Mirage', 'CT', 'A点回防烟')], 'mobile initial');
    assert.deepEqual(tree.current, [itemTreePath(first)]);
    assert.equal(tree.currentRow.visible, true);
    assert.ok(tree.nav.clientHeight <= 400 + 1, `mobile nav cap (clientHeight ${tree.nav.clientHeight})`);
    assert.equal(tree.nav.overflowY, 'auto', 'mobile .nav scrolls internally');
    assert.ok(tree.nav.scrollHeight > tree.nav.clientHeight, 'mobile tree content exceeds the capped nav and scrolls');
    assert.equal(tree.scrollY, 0);
    assert.ok(tree.brand.top >= 0 && tree.brand.bottom <= 844, 'mobile brand visible');
    assert.ok(tree.adminLink && tree.adminLink.top >= 0 && tree.adminLink.bottom <= 844, 'mobile local admin footer visible');
    assert.ok(tree.adminLink.top >= tree.nav.rect.bottom - 1, 'mobile admin footer sits below the capped nav');
    const kinds = new Set(tree.rows.map((row) => row.kind));
    assert.deepEqual([...kinds].sort(), ['file', 'map', 'side', 'utility'], 'all four tree levels exist on mobile');
    await shot(page, 'site-mobile-full-390.png', { fullPage: true });

    // --- click the last root map folder: auto-reveal scrolls ONLY .nav; window scroll stays 0 ---
    await clickTreeRow(page, mapTreePath(longNames.map));
    await waitForSelection(page, longNames);
    let state = await getSiteState(page);
    expectItem(state, longNames, 'mobile long map first leaf');
    tree = await getTreeState(page);
    assert.ok(tree.nav.scrollTop > 0, 'auto-reveal scrolls .nav to show the selected file');
    assert.ok(tree.currentRow.rect.top >= tree.nav.rect.top - 1 && tree.currentRow.rect.bottom <= tree.nav.rect.bottom + 1, 'active file revealed inside the capped nav');
    assert.equal(tree.scrollY, 0, 'auto-reveal must not scroll the page on mobile');
    assert.ok(tree.adminLink.top >= 0 && tree.adminLink.bottom <= 844, 'admin footer still visible after auto-reveal');
    // long names wrap inside the mobile tree / card without horizontal overflow
    for (const row of tree.rows.filter((candidate) => candidate.visible)) {
      assert.ok(row.rect.left >= -1 && row.rect.right <= 390 + 1, `mobile tree row inside viewport: ${row.kind} ${row.label.slice(0, 14)}`);
    }
    for (const row of tree.rows.filter((candidate) => treePathEquals(candidate.path, itemTreePath(longNames)) || candidate.kind === 'utility' || candidate.kind === 'map')) {
      if (!row.visible || row.rect.width === 0) continue;
      assert.ok(row.rect.left >= 0 && row.rect.right <= 390 + 1, 'long-name row stays inside the mobile viewport');
    }
    assert.ok(tree.nav.scrollWidth <= tree.nav.clientWidth + 1, 'mobile tree does not scroll horizontally');
    assert.ok(state.titleStyle.scrollWidth <= state.titleStyle.clientWidth + 1, 'mobile long H1 wraps');
    assert.ok(state.titleStyle.rect.right <= 390 + 1);
    assert.ok(state.throwStyle.scrollWidth <= state.throwStyle.clientWidth + 1, 'mobile long throw name wraps');
    await assertNoHorizontalOverflow(page, 'site mobile long names');
    await assertNoSmallText(page, 'site mobile long names');
    await resetScroll(page);
    await shot(page, 'site-mobile-longnames-390.png', { fullPage: true });

    // --- four-level drill-down on mobile via real tree clicks ---
    await clickTreeRow(page, mapTreePath('Dust2'));
    await waitForSelection(page, dust2First);
    state = await getSiteState(page);
    expectItem(state, dust2First, 'mobile Dust2 first leaf');
    tree = await getTreeState(page);
    assert.deepEqual(
      rowsOfKind(tree, 'side').filter((row) => row.path[0].label === 'Dust2').map((row) => row.label),
      ['T'],
      'mobile Dust2 renders only the T side folder'
    );
    await clickTreeRow(page, itemTreePath(longThrow));
    await waitForSelection(page, longThrow);
    state = await getSiteState(page);
    expectItem(state, longThrow, 'mobile long throw file');
    await assertNoHorizontalOverflow(page, 'site mobile long throw');
    await assertElementsWithinViewport(page, ['.utility-title', '.throw-name', '.context-map', '.profile-text', '.image-card'], 'site mobile long throw');
    await resetScroll(page);
    await shot(page, 'site-mobile-dust2-390.png', { fullPage: true });

    // --- long text profile (#16): hash nav expands its path; auto-reveal does not scroll the page ---
    await resetScroll(page);
    await selectItem(page, base, longText);
    state = await getSiteState(page);
    expectItem(state, longText, 'mobile long text');
    tree = await getTreeState(page);
    assert.equal(tree.scrollY, 0, 'hash change auto-reveal scrolls only .nav, not the page');
    assert.ok(tree.nav.scrollTop >= 0);
    assert.equal(state.textStyle.whiteSpace, 'pre-wrap');
    assert.ok(state.textStyle.scrollWidth <= state.textStyle.clientWidth + 1, 'mobile: long text/URL/token must not overflow horizontally');
    assert.ok(state.textStyle.rect.right <= 390 + 1, 'mobile: text block inside viewport');
    assert.ok(state.titleStyle.rect.right <= 390 + 1);
    await assertNoHorizontalOverflow(page, 'site mobile long text');
    await assertNoSmallText(page, 'site mobile long text');
    const inner = await page.locator('.profile-text').evaluate((el) => el.innerText);
    assert.ok(inner.includes('\n\n'), 'mobile: blank lines preserved');
    assert.ok(inner.includes('END-OF-LONG-TEXT-FIXTURE'), 'mobile: end marker rendered');
    assert.ok(inner.includes('<script>alert(\'xss\')</script>'), 'mobile: script literal');
    await page.evaluate(() => {
      document.querySelector('.profile-text').scrollIntoView({ block: 'start' });
    });
    await page.waitForTimeout(200);
    await shot(page, 'site-mobile-longtext-390.png');
    await page.evaluate(() => {
      document.querySelector('.profile-text').scrollIntoView({ block: 'end' });
    });
    await page.waitForTimeout(200);
    await shot(page, 'site-mobile-longtext-end-390.png');
    const endVisible = await page.evaluate(() => {
      const r = document.querySelector('.profile-text').getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, innerHeight: window.innerHeight };
    });
    assert.ok(endVisible.bottom > 0 && endVisible.top < endVisible.innerHeight, 'mobile: end of long text reachable by scrolling');

    // --- special characters stay literal on mobile ---
    await selectItem(page, base, special);
    state = await getSiteState(page);
    expectItem(state, special, 'mobile special chars');
    tree = await getTreeState(page);
    assert.equal(state.injected.bold, 0);
    assert.equal(state.injected.scripts, 0);
    assert.equal(await page.evaluate(() => document.querySelectorAll('.sidebar b, .detail b').length), 0);
    assert.equal(tree.rows.find((row) => row.kind === 'map' && row.label === special.map).text, special.map, 'unicode map label literal on mobile');
    await assertNoHorizontalOverflow(page, 'site mobile special');
    await resetScroll(page);
    await shot(page, 'site-mobile-special-390.png', { fullPage: true });

    // --- tall image: fully visible (contain, no crop) and inside the card ---
    await selectItem(page, base, tall);
    state = await getSiteState(page);
    expectItem(state, tall, 'mobile tall image');
    assert.equal(state.image.naturalWidth, 500);
    assert.equal(state.image.naturalHeight, 1200);
    assert.equal(state.image.objectFit, 'contain');
    assert.ok(state.image.rect.width <= 390 && state.image.rect.left >= 0 && state.image.rect.right <= 390 + 1, 'mobile: tall image inside viewport');
    assert.ok(Math.abs(state.image.cardRect.width - state.image.rect.width) <= 2, 'mobile: image fills the card width');
    await page.evaluate(() => document.querySelector('.image-card').scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(200);
    await shot(page, 'site-mobile-tall-390.png');

    // --- missing image fallback on mobile ---
    await selectItem(page, base, missing);
    state = await getSiteState(page);
    expectItem(state, missing, 'mobile missing image');
    assert.equal(state.fallback.hidden, false);
    assert.match(state.fallback.text, /图片暂缺/);
    assert.equal(state.fallback.buttonHidden, true);
    assert.equal(state.injected.scripts, 0);
    tree = await getTreeState(page);
    assert.deepEqual(
      rowsOfKind(tree, 'side').filter((row) => row.path[0].label === 'Nuke').map((row) => row.label),
      ['CT'],
      'mobile Nuke renders only the CT side folder'
    );
    await page.evaluate(() => document.querySelector('.image-card').scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(200);
    await shot(page, 'site-mobile-missing-390.png');

    assertCleanBrowserErrors(errors, { label: 'site mobile 390', allowMissingImage: true });
  } catch (err) {
    console.error('Browser errors at failure:\n', formatErrors(errors));
    throw err;
  } finally {
    await context.close();
  }
});

/* ========================================================================== */
/* 8. GitHub Pages subpath (/CSUtility/) + non-local host behaviour             */
/* ========================================================================== */

/** Minimal static file server that mimics GitHub Pages project-site hosting. */
function startPagesLikeServer(rootDir, prefix = '/CSUtility/') {
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.avif': 'image/avif',
    '.svg': 'image/svg+xml',
  };
  const root = path.resolve(rootDir);
  const server = nodeHttp.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      let pathname = decodeURIComponent(url.pathname);
      if (!pathname.startsWith(prefix)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return;
      }
      let rel = pathname.slice(prefix.length);
      if (rel === '' || rel.endsWith('/')) rel += 'index.html';
      const file = path.resolve(root, rel);
      if (file !== root && !file.startsWith(root + path.sep)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('forbidden');
        return;
      }
      const data = await fsp.readFile(file);
      res.writeHead(200, {
        'Content-Type': types[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      res.end(data);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

test('site: GitHub Pages subpath hosting (/CSUtility/) loads relative data/images and hides the local admin link', async (t) => {
  // Serve the temp docs copy at /CSUtility/ (as GitHub Pages project sites do)
  // and map the real Pages hostname to loopback so the app runs on a
  // non-localhost host, exactly like the deployed site.
  const ws = await createTempWorkspace({ fixtures: true, name: 'ui-site-subpath' });
  const { server: staticServer, port } = await startPagesLikeServer(ws.docsDir);
  const pagesBrowser = await chromium.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: [
      '--no-proxy-server',
      '--force-color-profile=srgb',
      '--host-resolver-rules=MAP wkk66d.github.io 127.0.0.1',
    ],
  });
  t.after(async () => {
    await pagesBrowser.close();
    await new Promise((resolve) => staticServer.close(resolve));
    await ws.cleanup();
  });

  const origin = `http://wkk66d.github.io:${port}`;
  const siteUrl = `${origin}/CSUtility/`;
  const siteBase = `${origin}/CSUtility`;
  const { context, page, errors } = await openPage(pagesBrowser, { viewport: { width: 1440, height: 900 } });
  const requests = [];
  page.on('request', (req) => requests.push(req.url()));

  try {
    await page.goto(siteUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForFunction(() => Boolean(document.querySelector('.detail')), null, { timeout: 20000 });
    await page.waitForFunction(
      () => {
        const img = document.querySelector('.detail .profile-image');
        return Boolean(img && img.complete && img.naturalWidth > 0);
      },
      null,
      { timeout: 20000 }
    );

    const first = items[0];
    await waitForSelection(page, first);
    let state = await getSiteState(page);
    expectItem(state, first, 'pages subpath');
    assert.equal(state.image.naturalWidth, 1600);
    assert.equal(state.image.naturalHeight, 500);
    assert.equal(state.image.src, 'assets/images/fixtures/wide-1600x500.png');

    // Every request must stay under /CSUtility/ (relative paths, no root-absolute leaks).
    const sameOriginRequests = requests.filter((url) => url.startsWith(origin));
    assert.ok(sameOriginRequests.length >= 4, `expected page/data/css/js/image requests, got ${sameOriginRequests.length}`);
    for (const url of sameOriginRequests) {
      assert.ok(url.startsWith(`${origin}/CSUtility/`), `request must stay under /CSUtility/: ${url}`);
    }
    assert.ok(sameOriginRequests.some((url) => url.endsWith('/CSUtility/data/utilities.json')), 'data must be fetched from /CSUtility/data/utilities.json');
    assert.ok(sameOriginRequests.some((url) => url.endsWith('/CSUtility/assets/images/fixtures/wide-1600x500.png')), 'images must be fetched from /CSUtility/assets/...');
    assert.ok(sameOriginRequests.some((url) => url.endsWith('/CSUtility/styles.css')), 'css from subpath');
    assert.ok(sameOriginRequests.some((url) => url.endsWith('/CSUtility/app.js')), 'app.js from subpath');

    // The local-only 道具池管理 entry must be hidden on a github.io host.
    const adminLink = await page.evaluate(() => {
      const foot = document.querySelector('#sidebar-foot');
      const link = document.querySelector('.admin-link');
      const rect = link ? link.getBoundingClientRect() : null;
      return {
        footHidden: foot ? foot.hidden : null,
        footDisplay: foot ? getComputedStyle(foot).display : null,
        linkVisible: Boolean(rect && rect.width > 0 && rect.height > 0),
      };
    });
    assert.equal(adminLink.footHidden, true, 'sidebar-foot (admin link) must be hidden on GitHub Pages');
    assert.equal(adminLink.footDisplay, 'none', 'hidden admin footer must not be rendered on GitHub Pages');
    assert.equal(adminLink.linkVisible, false, 'admin link must not be visible on GitHub Pages');
    await shot(page, 'site-pages-subpath-1440.png');

    // Deep links + reload work under the subpath (long text fixture).
    const longText = itemById.get('ancient-ct-a-retake-long-text');
    await page.goto(`${siteUrl}${siteHash(longText)}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await waitForSelection(page, longText);
    state = await getSiteState(page);
    expectItem(state, longText, 'pages subpath deep link');
    assert.ok(state.profileText.includes('END-OF-LONG-TEXT-FIXTURE'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForSelection(page, longText);
    state = await getSiteState(page);
    expectItem(state, longText, 'pages subpath reload');
    assert.ok(state.profileText.includes('END-OF-LONG-TEXT-FIXTURE'));

    // Missing-image fallback also works under the subpath (only allowed 404).
    const missing = itemById.get('nuke-ct-a-retake-missing-image');
    await selectItem(page, siteBase, missing);
    const missingState = await getSiteState(page);
    expectItem(missingState, missing, 'pages subpath missing image');
    assert.equal(missingState.fallback.hidden, false);
    assert.match(missingState.fallback.text, /图片暂缺/);
    await resetScroll(page);
    await shot(page, 'site-pages-subpath-missing-1440.png');

    for (const url of requests.filter((candidate) => candidate.startsWith(origin))) {
      assert.ok(url.startsWith(`${origin}/CSUtility/`), `request must stay under /CSUtility/: ${url}`);
    }
    await assertNoHorizontalOverflow(page, 'pages subpath');
    await assertNoSmallText(page, 'pages subpath');
    assertCleanBrowserErrors(errors, { label: 'pages subpath', allowMissingImage: true });
  } catch (err) {
    console.error('Browser errors at failure:\n', formatErrors(errors));
    throw err;
  } finally {
    await context.close();
  }
});
