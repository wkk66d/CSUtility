/**
 * Static-site browser acceptance tests (real Chrome via playwright-core).
 *
 * Covers the user's requirements:
 *  - four-level left nav (地图 / 阵营 / 道具名 / 丢法) with cascade selection
 *  - right pane shows the selected profile with exactly 图片示意 + 文字补充
 *  - 20% sidebar at 1440/1920, two columns at 1440/1280, no overflow, no text <16px
 *  - arbitrary text: 1000+ chars, blank lines, tabs, HTML-like strings, emoji/CJK,
 *    long names, unbroken tokens/URLs, very short text, XSS stays literal
 *  - arbitrary images: wide/tall/square/transparent/WebP/GIF/large + missing fallback
 *  - lightbox open/close, Escape/backdrop/close-button, focus return, aspect fit
 *  - deep links (hash) restore and reload; stale hashes fall back cleanly
 *  - empty library: four nav labels + 暂无道具 state, no broken layout
 *  - 6 viewports: 1440x900, 1280x800, 1024x768, 768x1024, 390x844, 1920x1080
 *
 * Run from the repo root:
 *   npm --prefix tests install
 *   node --test tests/ui/site.test.mjs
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
  FIXTURE_IMAGES,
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

async function clickNav(page, selector, label) {
  const buttons = page.locator(selector);
  const count = await buttons.count();
  for (let i = 0; i < count; i += 1) {
    if ((await buttons.nth(i).textContent()) === label) {
      await buttons.nth(i).click();
      return;
    }
  }
  throw new Error(`nav button not found: ${selector} :: ${label}`);
}

async function navTexts(page, selector) {
  return page.locator(selector).allTextContents();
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

function expectItem(state, item, label) {
  assert.equal(state.map, item.map, `${label}: context map`);
  assert.equal(state.side, item.side, `${label}: context side`);
  assert.equal(state.utility, item.utility, `${label}: H1 utility name`);
  assert.equal(state.throwName, item.throwName, `${label}: throw name`);
  assert.equal(state.profileText, item.text, `${label}: text supplement must render verbatim`);
  assert.deepEqual(state.sections, ['图片示意', '文字补充'], `${label}: exactly two sections`);
  assert.equal(state.sectionCount, 2, `${label}: exactly two <section> elements inside the profile`);
  assert.deepEqual(
    state.navPressed,
    { map: [item.map], side: [item.side], utility: [item.utility], throw: [item.throwName] },
    `${label}: nav pressed states must mirror the selection`
  );
  assert.equal(state.injected.scripts, 0, `${label}: data must never inject <script>`);
  assert.equal(state.injected.bold, 0, `${label}: data must never inject <b>`);
  assert.equal(state.injected.inlineImages, 0, `${label}: data must never inject <img src=x>`);
  assert.equal(state.injected.navBold, 0, `${label}: nav labels must never inject HTML`);
  assert.equal(state.injected.totalScripts, 1, `${label}: only the app module script may exist`);
}

async function sidebarState(page) {
  return page.evaluate(() => {
    const sidebar = document.querySelector('.sidebar');
    const adminLink = document.querySelector('.admin-link');
    const r = adminLink ? adminLink.getBoundingClientRect() : null;
    return {
      clientHeight: sidebar.clientHeight,
      scrollHeight: sidebar.scrollHeight,
      overflowY: getComputedStyle(sidebar).overflowY,
      scrollTop: sidebar.scrollTop,
      adminLink: r
        ? { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height, href: adminLink.getAttribute('href'), text: adminLink.textContent.trim() }
        : null,
      innerHeight: window.innerHeight,
    };
  });
}

async function setSidebarScroll(page, top) {
  await page.evaluate((value) => {
    const sidebar = document.querySelector('.sidebar');
    if (sidebar) sidebar.scrollTop = value === 'bottom' ? sidebar.scrollHeight : value;
  }, top);
  await page.waitForTimeout(80);
}

/* ========================================================================== */
/* 1. Four-level nav, cascade selection, single-side maps, sections, fallback  */
/* ========================================================================== */

test('site: four-level nav cascade, single-side maps, exactly two sections, missing-image fallback', async () => {
  const { context, page, errors } = await openPage(browser, { viewport: { width: 1440, height: 900 } });
  try {
    await gotoSite(page, base);

    // --- four clearly labelled nav levels ---
    const labels = await page.locator('.nav-label').allInnerTexts();
    assert.equal(labels.length, 4, 'sidebar must expose exactly four levels');
    const labelText = labels.map((text) => text.replace(/\s+/g, ' ').trim());
    assert.ok(labelText[0].includes('地图'), `level 1 label: ${labelText[0]}`);
    assert.ok(labelText[1].includes('阵营'), `level 2 label: ${labelText[1]}`);
    assert.ok(labelText[2].includes('道具名'), `level 3 label: ${labelText[2]}`);
    assert.ok(labelText[3].includes('丢法'), `level 4 label: ${labelText[3]}`);
    for (const locator of ['#nav-map-label', '#nav-side-label', '#nav-utility-label', '#nav-throw-label']) {
      assert.equal(await page.locator(locator).isVisible(), true, `${locator} should be visible`);
    }

    // --- initial state: first fixture profile, maps in JSON order ---
    const first = items[0];
    await waitForSelection(page, first);
    assert.deepEqual(await navTexts(page, '.nav-map'), uniqueMaps, 'map buttons must follow JSON first-appearance order');
    assert.deepEqual(await navTexts(page, '.nav-side'), ['CT', 'T']);
    assert.deepEqual(await navTexts(page, '.nav-utility'), ['A点回防烟']);
    assert.deepEqual(await navTexts(page, '.nav-throw'), ['警家丢法']);

    let state = await getSiteState(page);
    expectItem(state, first, 'initial');
    assert.equal(state.hash, siteHash(first), 'initial selection must be written to the URL hash');
    assert.ok(state.docTitle.includes(first.utility) && state.docTitle.includes(first.throwName), 'document.title should reflect the profile');
    assert.equal(state.image.naturalWidth, 1600);
    assert.equal(state.image.naturalHeight, 500);
    assert.equal(state.image.objectFit, 'contain');
    assert.equal(state.image.src, first.image);
    assert.equal(state.image.fallbackHidden, true);
    assert.equal(state.image.buttonHidden, false);
    assert.deepEqual(
      await page.evaluate(() => [...document.querySelectorAll('.detail p')].map((p) => p.className)),
      ['context-line', 'throw-line', 'profile-text'],
      'detail should only contain context/throw/text paragraphs (no invented prose)'
    );
    await shot(page, 'site-populated-1440.png');
    await assertNoSmallText(page, 'site initial 1440');
    await assertNoHorizontalOverflow(page, 'site initial 1440');

    // --- click map -> cascade to first side/utility/throw (Inferno CT) ---
    await clickNav(page, '.nav-map', 'Inferno');
    const infernoCt = itemById.get('inferno-ct-a-retake-ct');
    await waitForSelection(page, infernoCt);
    state = await getSiteState(page);
    expectItem(state, infernoCt, 'Inferno CT');
    assert.deepEqual(await navTexts(page, '.nav-utility'), ['A点回防烟']);
    assert.deepEqual(await navTexts(page, '.nav-throw'), ['警家丢法']);
    assert.equal(state.hash, siteHash(infernoCt));
    assert.equal(state.image.naturalWidth, 900);
    assert.equal(state.image.naturalHeight, 600);
    assert.equal(state.image.src, 'assets/images/fixtures/webp-900x600.webp');

    // --- click side T -> cascade to first utility/throw ---
    await clickNav(page, '.nav-side', 'T');
    const infernoTFirst = itemById.get('inferno-t-b-banana-banana');
    await waitForSelection(page, infernoTFirst);
    state = await getSiteState(page);
    expectItem(state, infernoTFirst, 'Inferno T first');
    assert.deepEqual(await navTexts(page, '.nav-utility'), ['B点香蕉烟']);
    assert.deepEqual(await navTexts(page, '.nav-throw'), ['香蕉道丢法', 'B二楼丢法']);
    assert.equal(state.image.src, 'assets/images/fixtures/gif-900x600.gif');
    assert.equal(state.image.naturalWidth, 900);

    // --- click throw -> profile switch within the same utility ---
    await clickNav(page, '.nav-throw', 'B二楼丢法');
    const infernoTBig = itemById.get('inferno-t-b-banana-apartments');
    await waitForSelection(page, infernoTBig);
    state = await getSiteState(page);
    expectItem(state, infernoTBig, 'Inferno T second throw');
    assert.equal(state.image.naturalWidth, 3000);
    assert.equal(state.image.naturalHeight, 2000);
    assert.equal(state.hash, siteHash(infernoTBig));
    await assertNoHorizontalOverflow(page, 'site large image 1440');

    // --- re-clicking the utility resets the throw to the first one ---
    await clickNav(page, '.nav-utility', 'B点香蕉烟');
    await waitForSelection(page, infernoTFirst);
    state = await getSiteState(page);
    expectItem(state, infernoTFirst, 'utility re-click resets throw');
    assert.deepEqual(await navTexts(page, '.nav-throw'), ['香蕉道丢法', 'B二楼丢法']);

    // --- single-side map Dust2 (only T): CT disabled, T auto-selected ---
    await clickNav(page, '.nav-map', 'Dust2');
    const dust2First = itemById.get('dust2-t-a-cross-long');
    await waitForSelection(page, dust2First);
    state = await getSiteState(page);
    expectItem(state, dust2First, 'Dust2 first');
    assert.deepEqual(await navTexts(page, '.nav-utility'), ['A点过点烟', '中路Xbox烟', 'B点过点烟', 'B点警家烟']);
    assert.deepEqual(await navTexts(page, '.nav-throw'), [items[7].throwName, items[8].throwName, items[9].throwName]);
    const sides = await page.evaluate(() => ({
      ct: { disabled: document.querySelector('.nav-side--ct').disabled, pressed: document.querySelector('.nav-side--ct').getAttribute('aria-pressed') },
      t: { disabled: document.querySelector('.nav-side--t').disabled, pressed: document.querySelector('.nav-side--t').getAttribute('aria-pressed') },
    }));
    assert.equal(sides.ct.disabled, true, 'Dust2 has no CT utilities: CT must be disabled');
    assert.equal(sides.t.disabled, false);
    assert.equal(sides.t.pressed, 'true');
    assert.equal(sides.ct.pressed, 'false');
    // Clicking the disabled CT side must not change anything.
    await page.evaluate(() => document.querySelector('.nav-side--ct').click());
    await page.waitForTimeout(120);
    state = await getSiteState(page);
    expectItem(state, dust2First, 'disabled CT click is a no-op');
    // Sidebar with many maps/utilities/throws must scroll independently and keep the admin link reachable.
    let side = await sidebarState(page);
    assert.equal(side.overflowY, 'auto', 'desktop sidebar should scroll independently');
    assert.ok(side.scrollHeight > side.clientHeight, `sidebar should overflow with many items (${side.scrollHeight} > ${side.clientHeight})`);
    await setSidebarScroll(page, 'bottom');
    side = await sidebarState(page);
    assert.ok(side.adminLink, 'local preview should expose the 道具池管理 link');
    assert.equal(side.adminLink.href, '/admin');
    assert.ok(side.adminLink.top >= 0 && side.adminLink.bottom <= side.innerHeight + 1, 'admin link must be reachable inside the viewport after scrolling');
    await shot(page, 'site-sidebar-bottom-1440.png');
    await setSidebarScroll(page, 0);

    // --- long throw name (45 chars) and Dust2 T long names ---
    const dust2LongThrow = itemById.get('dust2-t-a-cross-very-long-throw-name');
    await clickNav(page, '.nav-throw', dust2LongThrow.throwName);
    await waitForSelection(page, dust2LongThrow);
    state = await getSiteState(page);
    expectItem(state, dust2LongThrow, 'Dust2 long throw');
    assert.equal(state.image.naturalWidth, 1200);
    assert.equal(state.image.naturalHeight, 800);
    assert.ok(state.throwStyle.rect.right <= 1440 + 1, 'long throw name must wrap inside the viewport');
    assert.ok(state.throwStyle.scrollWidth <= state.throwStyle.clientWidth + 1, 'long throw name must not overflow horizontally');
    await assertNoHorizontalOverflow(page, 'site long throw 1440');
    await shot(page, 'site-dust2-1440.png');

    // --- single-side map Nuke (only CT) + missing-image fallback ---
    await clickNav(page, '.nav-map', 'Nuke');
    const nukeMissing = itemById.get('nuke-ct-a-retake-missing-image');
    await waitForSelection(page, nukeMissing);
    state = await getSiteState(page);
    expectItem(state, nukeMissing, 'Nuke missing image');
    assert.deepEqual(await navTexts(page, '.nav-utility'), ['A点回防烟', 'B点回防烟']);
    assert.equal(state.fallback.hidden, false, 'missing image must show the fallback');
    assert.match(state.fallback.text, /图片暂缺/);
    assert.equal(state.fallback.buttonHidden, true, 'fallback item must not expose the lightbox button');
    assert.ok(state.fallback.rect.width > 100 && state.fallback.rect.height > 60, 'fallback should occupy the image area');
    assert.ok(state.image.naturalWidth === 0, 'the missing image must not decode');
    const nukeSides = await page.evaluate(() => ({
      ctDisabled: document.querySelector('.nav-side--ct').disabled,
      tDisabled: document.querySelector('.nav-side--t').disabled,
      tPressed: document.querySelector('.nav-side--t').getAttribute('aria-pressed'),
    }));
    assert.equal(nukeSides.ctDisabled, false);
    assert.equal(nukeSides.tDisabled, true, 'Nuke has no T utilities: T must be disabled');
    assert.equal(nukeSides.tPressed, 'false');
    // Fallback must not open the lightbox.
    await page.locator('.image-fallback').click();
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => document.querySelector('#lightbox').open), false, 'fallback must not open the lightbox');
    assert.equal(state.injected.scripts, 0);
    await shot(page, 'site-missing-image-1440.png');
    // Switching to the sibling item and back keeps working (fallback is stable).
    const nukeNormal = itemById.get('nuke-ct-b-retake-ct');
    await clickNav(page, '.nav-utility', 'B点回防烟');
    await waitForSelection(page, nukeNormal);
    state = await getSiteState(page);
    expectItem(state, nukeNormal, 'Nuke normal image');
    assert.equal(state.image.naturalWidth, 1200);
    assert.equal(state.image.naturalHeight, 800);
    assert.equal(state.fallback.hidden, true);
    await clickNav(page, '.nav-utility', 'A点回防烟');
    await waitForSelection(page, nukeMissing);
    state = await getSiteState(page);
    assert.equal(state.fallback.hidden, false, 'fallback should reappear when navigating back');

    // --- single-side map with long names (only CT, 1 utility, 1 throw) ---
    const longMapItem = itemById.get('long-map-ct-long-names');
    await clickNav(page, '.nav-map', longMapItem.map);
    await waitForSelection(page, longMapItem);
    state = await getSiteState(page);
    expectItem(state, longMapItem, 'long map');
    assert.deepEqual(await navTexts(page, '.nav-utility'), [longMapItem.utility]);
    assert.deepEqual(await navTexts(page, '.nav-throw'), [longMapItem.throwName]);
    const longSides = await page.evaluate(() => ({
      ct: document.querySelector('.nav-side--ct').disabled,
      t: document.querySelector('.nav-side--t').disabled,
    }));
    assert.equal(longSides.ct, false);
    assert.equal(longSides.t, true, 'long-name map has no T utilities: T must be disabled');
    assert.ok(state.titleStyle.rect.right <= 1440 + 1, 'long H1 must stay inside the viewport');
    assert.ok(state.titleStyle.scrollWidth <= state.titleStyle.clientWidth + 1, 'long H1 must wrap without horizontal clipping');
    assert.ok(state.titleStyle.rect.height > 80, '120-char title should wrap across multiple lines');
    assert.ok(state.throwStyle.rect.right <= 1440 + 1);
    await assertNoHorizontalOverflow(page, 'site long map 1440');
    await assertNoSmallText(page, 'site long map 1440');
    await assertElementsWithinViewport(page, ['.utility-title', '.throw-name', '.context-map', '.profile-text', '.image-card'], 'site long map 1440');
    await shot(page, 'site-long-names-1440.png');

    // --- custom Unicode map + literal HTML-ish names, both sides available ---
    const unicodeCt = itemById.get('unicode-ct-special-chars');
    await clickNav(page, '.nav-map', unicodeCt.map);
    await waitForSelection(page, unicodeCt);
    state = await getSiteState(page);
    expectItem(state, unicodeCt, 'unicode map CT');
    assert.deepEqual(await navTexts(page, '.nav-side'), ['CT', 'T']);
    const unicodeSides = await page.evaluate(() => ({
      ct: document.querySelector('.nav-side--ct').disabled,
      t: document.querySelector('.nav-side--t').disabled,
    }));
    assert.equal(unicodeSides.ct, false);
    assert.equal(unicodeSides.t, false);
    assert.deepEqual(await navTexts(page, '.nav-utility'), [unicodeCt.utility]);
    assert.deepEqual(await navTexts(page, '.nav-throw'), [unicodeCt.throwName]);
    assert.match(state.throwName, /<b>标签<\/b>/);
    assert.match(state.utility, /& < > " ' 道具名/);
    assert.match(state.profileText, /<script>alert\('name-xss'\)<\/script>/);
    assert.ok((await page.locator('.nav-map').allTextContents()).includes(unicodeCt.map));
    await assertNoHorizontalOverflow(page, 'site unicode map 1440');
    await assertNoSmallText(page, 'site unicode map 1440');
    await shot(page, 'site-special-chars-1440.png');

    // --- click side T on the custom Unicode map => whitespace/tab profile ---
    await clickNav(page, '.nav-side', 'T');
    const unicodeT = itemById.get('unicode-t-whitespace-tabs');
    await waitForSelection(page, unicodeT);
    state = await getSiteState(page);
    expectItem(state, unicodeT, 'unicode map T');
    assert.equal(state.textStyle.whiteSpace, 'pre-wrap');
    assert.equal(state.image.src, 'assets/images/fixtures/card-b-blue-1200x800.png');
    await assertNoHorizontalOverflow(page, 'site whitespace 1440');

    // --- click through to the first profile again: final state + errors ---
    await clickNav(page, '.nav-map', 'Mirage');
    await waitForSelection(page, first);

    assertCleanBrowserErrors(errors, { label: 'site nav test', allowMissingImage: true });
  } finally {
    await context.close();
  }
});

/* ========================================================================== */
/* 2. Responsive: 20% sidebar, two columns, no overflow, no small text          */
/* ========================================================================== */

test('site: responsive layout across 6 viewports (20% sidebar, two columns, no overflow, >=16px text)', async () => {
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
        const navLabelRects = [...document.querySelectorAll('.nav-label')].map((el) => {
          const r = el.getBoundingClientRect();
          return { text: el.innerText.replace(/\s+/g, ' ').trim(), left: r.left, right: r.right, top: r.top, bottom: r.bottom, visible: r.width > 0 && r.height > 0 };
        });
        const sideButtons = [...document.querySelectorAll('.nav-side')].map((el) => {
          const r = el.getBoundingClientRect();
          return { text: el.textContent, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
        });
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
          cols,
          gridDisplay: getComputedStyle(grid).display,
          appDisplay: getComputedStyle(document.querySelector('.app')).display,
          navLabelRects,
          sideButtons,
          sidebarOverflowY: getComputedStyle(document.querySelector('.sidebar')).overflowY,
        };
      });
      measured[tag] = layout;

      // --- no horizontal overflow / no small text at any viewport ---
      await assertNoHorizontalOverflow(page, `site ${tag}`);
      await assertNoSmallText(page, `site ${tag}`);
      await assertElementsWithinViewport(
        page,
        ['.brand', '.nav', '.nav-label', '.detail', '.context-line', '.utility-title', '.throw-line', '.detail-grid', '.image-card', '.profile-text', '.admin-link'],
        `site ${tag}`
      );

      // --- four nav labels visible at every viewport ---
      assert.equal(layout.navLabelRects.length, 4, `${tag}: four nav labels`);
      for (const label of layout.navLabelRects) {
        assert.equal(label.visible, true, `${tag}: nav label "${label.text}" must be visible`);
        assert.ok(label.right <= viewport.width + 1, `${tag}: nav label "${label.text}" must stay inside the viewport`);
      }

      // --- sidebar geometry ---
      assert.ok(layout.sidebar, `${tag}: sidebar`);
      if (viewport.width >= 1280) {
        // Desktop shell: sidebar is a left column, content fills the rest.
        assert.ok(layout.content, `${tag}: content column`);
        assert.ok(Math.abs(layout.sidebar.left) <= 1, `${tag}: sidebar starts at x=0`);
        assert.ok(Math.abs(layout.content.left - layout.sidebar.right) <= 1, `${tag}: content must start where the sidebar ends`);
        assert.ok(Math.abs(layout.sidebar.width + layout.content.width - viewport.width) <= 1, `${tag}: sidebar + content should fill the viewport`);
        assert.ok(layout.sidebar.height >= viewport.height - 1, `${tag}: sidebar should be full height`);
      }
      if (viewport.width === 1440 || viewport.width === 1920) {
        const expected = viewport.width * 0.2;
        assert.ok(Math.abs(layout.sidebar.width - expected) <= 1, `${tag}: sidebar should be exactly 20% (${layout.sidebar.width}px vs ${expected}px)`);
        assert.ok(Math.abs(layout.sidebar.width / viewport.width - 0.2) <= 0.002, `${tag}: sidebar ratio should be 20%`);
      }

      // --- two columns at 1440 & 1280; single column below ---
      if (viewport.width === 1440 || viewport.width === 1280) {
        assert.equal(layout.cols.length, 2, `${tag}: two-column detail grid (${layout.cols.join(' | ')})`);
        assert.ok(layout.imagePanel && layout.textPanel, `${tag}: both panels exist`);
        assert.ok(layout.imagePanel.left < layout.textPanel.left, `${tag}: image section is the left column`);
        assert.ok(Math.abs(layout.imagePanel.top - layout.textPanel.top) <= 2, `${tag}: sections should start on the same row`);
        assert.ok(layout.textPanel.right <= viewport.width + 1, `${tag}: text column inside viewport`);
        assert.ok(layout.imagePanel.width > 300, `${tag}: image column should have useful width`);
        assert.ok(layout.textPanel.width > 200, `${tag}: text column should have useful width`);
      } else if (viewport.width <= 1024) {
        assert.equal(layout.cols.length, 1, `${tag}: single-column detail grid (${layout.cols.join(' | ')})`);
        assert.ok(layout.textPanel.top >= layout.imagePanel.bottom - 1, `${tag}: text section should stack below the image section`);
      }

      // --- 768 / 390: sidebar becomes a compact top panel ---
      if (viewport.width <= 768) {
        assert.equal(layout.appDisplay, 'block', `${tag}: mobile shell stacks modules`);
        assert.ok(Math.abs(layout.sidebar.left) <= 1 && Math.abs(layout.sidebar.width - viewport.width) <= 1, `${tag}: sidebar should span the mobile width`);
        assert.ok(layout.sidebar.top <= 1, `${tag}: sidebar sits at the top`);
        assert.ok(layout.content.top >= layout.sidebar.bottom - 1, `${tag}: detail content sits below the top nav panel`);
        assert.equal(layout.sidebarOverflowY, 'visible', `${tag}: mobile nav panel should not trap scrolling`);
      }

      // --- the selected image stays inside its card and the viewport ---
      assert.ok(Math.abs(layout.imageCard.width - layout.imagePanel.width) <= 2, `${tag}: image card should fill the image column`);
      assert.ok(layout.imageCard.left >= 0 && layout.imageCard.right <= viewport.width + 1, `${tag}: image card inside viewport`);

      // --- screenshots ---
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

  // Summarise the measured ratios (also asserted above where the requirement applies).
  assert.ok(Math.abs(measured['1440x900'].sidebar.width - 288) <= 1);
  assert.ok(Math.abs(measured['1920x1080'].sidebar.width - 384) <= 1);
  // Narrow desktop keeps the 280px minimum (clamp) for nav readability.
  assert.equal(Math.round(measured['1280x800'].sidebar.width), 280);
  assert.equal(Math.round(measured['1024x768'].sidebar.width), 280);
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
/* 4. Lightbox: open/close, focus return, backdrop, Escape, aspect fit          */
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
  // The dialog's `close` event removes the scroll lock; focus is restored by
  // the app's close handler (or the browser's dialog focus restoration), so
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
  // --- desktop ---
  {
    const { context, page, errors } = await openPage(browser, { viewport: { width: 1440, height: 900 } });
    try {
      await gotoSite(page, base);

      // wide 1600x500
      await openLightbox(page);
      let lb = await getLightboxState(page);
      assert.equal(lb.open, true);
      assert.equal(lb.img.naturalWidth, 1600);
      assert.equal(lb.img.naturalHeight, 500);
      await assertLightboxFits(lb, 1600, 500, 'wide lightbox 1440');
      assert.ok(lb.img.rect.width > lb.img.rect.height * 2, 'wide image should render wide inside the lightbox');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'lightbox-close');
      await shot(page, 'site-lightbox-wide-1440.png');
      // Escape closes + focus returns
      await page.keyboard.press('Escape');
      await assertLightboxClosedAndFocusReturned(page, 'wide lightbox Escape');

      // tall 500x1200 via nav (Mirage T -> A点警家烟 -> A宫殿丢法)
      await clickNav(page, '.nav-side', 'T');
      await clickNav(page, '.nav-utility', 'A点警家烟');
      await clickNav(page, '.nav-throw', 'A宫殿丢法');
      const tall = itemById.get('mirage-t-a-ct-a-palace');
      await waitForSelection(page, tall);
      await openLightbox(page);
      lb = await getLightboxState(page);
      assert.equal(lb.img.naturalWidth, 500);
      assert.equal(lb.img.naturalHeight, 1200);
      await assertLightboxFits(lb, 500, 1200, 'tall lightbox 1440');
      assert.ok(lb.img.rect.height > lb.img.rect.width * 1.5, 'tall image should render tall inside the lightbox');
      await shot(page, 'site-lightbox-tall-1440.png');
      // close button closes + focus returns
      await page.locator('#lightbox-close').click();
      await assertLightboxClosedAndFocusReturned(page, 'tall lightbox close button');

      // large 3000x2000 (Inferno T second throw)
      await clickNav(page, '.nav-map', 'Inferno');
      await clickNav(page, '.nav-side', 'T');
      await clickNav(page, '.nav-throw', 'B二楼丢法');
      const large = itemById.get('inferno-t-b-banana-apartments');
      await waitForSelection(page, large);
      await openLightbox(page);
      lb = await getLightboxState(page);
      assert.equal(lb.img.naturalWidth, 3000);
      assert.equal(lb.img.naturalHeight, 2000);
      await assertLightboxFits(lb, 3000, 2000, 'large lightbox 1440');
      await shot(page, 'site-lightbox-large-1440.png');
      // backdrop click closes + focus returns
      await page.mouse.click(4, 4);
      await assertLightboxClosedAndFocusReturned(page, 'large lightbox backdrop');

      // transparent PNG + GIF also open and close cleanly
      const transparent = itemById.get('mirage-t-window-t-spawn');
      await clickNav(page, '.nav-map', 'Mirage');
      await clickNav(page, '.nav-side', 'T');
      await clickNav(page, '.nav-utility', '中路窗口烟');
      await waitForSelection(page, transparent);
      await openLightbox(page);
      lb = await getLightboxState(page);
      assert.equal(lb.img.naturalWidth, 900);
      await assertLightboxFits(lb, 900, 600, 'transparent lightbox 1440');
      await page.keyboard.press('Escape');
      await assertLightboxClosedAndFocusReturned(page, 'transparent lightbox Escape');

      const gif = itemById.get('inferno-t-b-banana-banana');
      await selectItem(page, base, gif);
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
      const tall = itemById.get('mirage-t-a-ct-a-palace');
      await selectItem(page, base, tall);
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

      // wide image on mobile: fits the narrow viewport
      const wide = itemById.get('mirage-ct-a-retake-ct');
      await selectItem(page, base, wide);
      await scrollDetailIntoView(page);
      await openLightbox(page);
      lb = await getLightboxState(page);
      await assertLightboxFits(lb, 1600, 500, 'wide lightbox 390');
      assert.ok(lb.img.rect.width <= 390 - 20, 'lightbox image should leave a margin on mobile');
      await shot(page, 'site-lightbox-wide-390.png');
      // backdrop click closes on mobile too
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
/* 5. Deep links, reload, hash navigation, stale hash fallback                  */
/* ========================================================================== */

test('site: deep-link hash restore, reload, live hashchange and stale-hash fallback', async () => {
  const { context, page, errors } = await openPage(browser, { viewport: { width: 1440, height: 900 } });
  const deepLinks = {};

  try {
    await gotoSite(page, base);
    const first = items[0];
    await waitForSelection(page, first);

    // --- build deep links by drilling down with real clicks ---
    // #16: Ancient / CT / 长文本
    const longText = itemById.get('ancient-ct-a-retake-long-text');
    await clickNav(page, '.nav-map', 'Ancient');
    await clickNav(page, '.nav-side', 'CT');
    await clickNav(page, '.nav-utility', longText.utility);
    await clickNav(page, '.nav-throw', longText.throwName);
    await waitForSelection(page, longText);
    let state = await getSiteState(page);
    expectItem(state, longText, 'drill to long text');
    deepLinks.longText = page.url();
    assert.ok(deepLinks.longText.includes('#map=Ancient'), 'hash should contain the map');
    assert.ok(decodeURIComponent(deepLinks.longText).includes('A点回防烟（长文本测试）'), 'hash should encode the Chinese utility name');

    // #18: custom Unicode map / special chars
    const special = itemById.get('unicode-ct-special-chars');
    await clickNav(page, '.nav-map', special.map);
    await clickNav(page, '.nav-side', 'CT');
    await clickNav(page, '.nav-utility', special.utility);
    await clickNav(page, '.nav-throw', special.throwName);
    await waitForSelection(page, special);
    state = await getSiteState(page);
    expectItem(state, special, 'drill to special chars');
    deepLinks.special = page.url();

    // #20: long map/utility/throw names
    const longNames = itemById.get('long-map-ct-long-names');
    await clickNav(page, '.nav-map', longNames.map);
    await waitForSelection(page, longNames);
    state = await getSiteState(page);
    expectItem(state, longNames, 'drill to long names');
    deepLinks.longNames = page.url();

    // --- open each deep link in a brand-new page (tab) + reload ---
    for (const [key, item] of [
      ['longText', longText],
      ['special', special],
      ['longNames', longNames],
    ]) {
      const fresh = await context.newPage();
      try {
        const freshErrors = [];
        fresh.on('pageerror', (err) => freshErrors.push(String(err)));
        fresh.on('dialog', async (dialog) => {
          freshErrors.push(`dialog:${dialog.message()}`);
          await dialog.dismiss().catch(() => {});
        });
        await fresh.goto(deepLinks[key], { waitUntil: 'domcontentloaded', timeout: 30000 });
        await waitForSelection(fresh, item);
        let freshState = await getSiteState(fresh);
        expectItem(freshState, item, `deep link ${key}`);
        assert.equal(freshState.hash, siteHash(item), `deep link ${key}: hash should be kept`);
        await fresh.reload({ waitUntil: 'domcontentloaded' });
        await waitForSelection(fresh, item);
        freshState = await getSiteState(fresh);
        expectItem(freshState, item, `deep link ${key} after reload`);
        assert.deepEqual(freshErrors, [], `deep link ${key}: no page errors / dialogs`);
        if (key === 'special') {
          assert.equal(freshState.injected.bold, 0);
          assert.equal(freshState.injected.scripts, 0);
          assert.equal(await fresh.evaluate(() => document.querySelectorAll('.sidebar b, .detail b').length), 0);
        }
        if (key === 'longText') {
          await assertNoHorizontalOverflow(fresh, 'deep link long text');
        }
      } finally {
        await fresh.close();
      }
    }

    // --- hashchange on the already-open page updates the selection ---
    await page.evaluate((hash) => {
      location.hash = hash;
    }, siteHash(longText));
    await waitForSelection(page, longText);
    state = await getSiteState(page);
    expectItem(state, longText, 'hashchange navigation');
    assert.equal(state.hash, siteHash(longText));

    // --- stale / unknown hash falls back to the first profile and normalises the hash ---
    await page.goto(`${base}/#map=NoSuchMap&side=CT&utility=missing&throw=missing`, { waitUntil: 'domcontentloaded' });
    await waitForSelection(page, first);
    state = await getSiteState(page);
    expectItem(state, first, 'stale hash fallback');
    assert.equal(state.hash, siteHash(first), 'stale hash should be normalised to the first profile');

    // Unknown utility on an existing map+side also falls back cleanly (first profile).
    await page.goto(`${base}/#map=Dust2&side=T&utility=不存在的道具&throw=不存在的丢法`, { waitUntil: 'domcontentloaded' });
    await waitForSelection(page, first);
    state = await getSiteState(page);
    expectItem(state, first, 'unknown utility fallback');
    assert.equal(state.hash, siteHash(first));

    assertCleanBrowserErrors(errors, { label: 'site deep links' });
  } catch (err) {
    console.error('Browser errors at failure:\n', formatErrors(errors));
    throw err;
  } finally {
    await context.close();
  }
});

/* ========================================================================== */
/* 6. Empty library (real-data shape: items: [])                              */
/* ========================================================================== */

test('site: empty library shows four nav labels and clean 暂无道具 state at 1440 and 390', async (t) => {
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
        return {
          innerWidth: window.innerWidth,
          scrollWidth: document.documentElement.scrollWidth,
          emptyVisible: (() => {
            const el = document.querySelector('.state--empty');
            return Boolean(el && !el.hidden && el.getBoundingClientRect().height > 0);
          })(),
          stateTitle: document.querySelector('.state--empty .state-title')?.textContent ?? null,
          detailCount: document.querySelectorAll('.detail').length,
          navLabels: [...document.querySelectorAll('.nav-label')].map((el) => el.innerText.replace(/\s+/g, ' ').trim()),
          navLabelRects: [...document.querySelectorAll('.nav-label')].map((el) => {
            const r = el.getBoundingClientRect();
            return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
          }),
          mapButtons: document.querySelectorAll('.nav-map').length,
          sideButtons: [...document.querySelectorAll('.nav-side')].map((el) => ({ text: el.textContent, disabled: el.disabled })),
          utilityButtons: document.querySelectorAll('.nav-utility').length,
          throwButtons: document.querySelectorAll('.nav-throw').length,
          navEmptyCount: document.querySelectorAll('.nav-empty').length,
          sidebar: rect('.sidebar'),
          content: rect('.content'),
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

      assert.equal(state.emptyVisible, true, `${tag}: empty state should be visible`);
      assert.equal(state.stateTitle, '暂无道具', `${tag}: empty state copy`);
      assert.equal(state.detailCount, 0, `${tag}: no profile should be rendered`);
      assert.equal(state.hash, '', `${tag}: empty library should not write a selection hash`);
      assert.equal(state.docTitle, 'CSUtility · CS2 道具库');
      assert.equal(state.retryButtons, 0, `${tag}: empty state should not show an error retry button`);
      assert.equal(state.navLabels.length, 4, `${tag}: four nav labels must remain visible`);
      for (const [index, name] of ['地图', '阵营', '道具名', '丢法'].entries()) {
        assert.ok(state.navLabels[index].includes(name), `${tag}: nav label ${name} present (got ${state.navLabels[index]})`);
      }
      for (const label of state.navLabelRects) {
        assert.ok(label.width > 0 && label.height > 0, `${tag}: nav labels must be visible`);
        assert.ok(label.right <= viewport.width + 1, `${tag}: nav labels must not overflow`);
      }
      assert.equal(state.mapButtons, 0, `${tag}: no map buttons in an empty pool`);
      assert.deepEqual(
        state.sideButtons.map((btn) => ({ text: btn.text, disabled: btn.disabled })),
        [{ text: 'CT', disabled: true }, { text: 'T', disabled: true }],
        `${tag}: both sides disabled when the pool is empty`
      );
      assert.equal(state.utilityButtons, 0);
      assert.equal(state.throwButtons, 0);
      assert.ok(state.navEmptyCount >= 3, `${tag}: empty levels show a quiet placeholder`);
      assert.equal(state.adminLinkVisible, true, `${tag}: local preview keeps the admin link reachable`);
      assert.ok(state.stateTitleRect.left >= 0 && state.stateTitleRect.right <= viewport.width + 1, `${tag}: empty state fits viewport`);
      assert.ok(state.content.top >= 0 && state.content.bottom > 100, `${tag}: main content area has height`);

      if (viewport.width === 1440) {
        assert.ok(Math.abs(state.sidebar.width - 288) <= 1, 'empty-state 1440: sidebar still 20%');
      } else {
        assert.ok(Math.abs(state.sidebar.width - 390) <= 1, 'empty-state 390: sidebar spans mobile width');
        assert.ok(state.content.top >= state.sidebar.bottom - 1, 'empty-state 390: content below top nav panel');
      }

      await assertNoHorizontalOverflow(page, `site empty ${tag}`);
      await assertNoSmallText(page, `site empty ${tag}`);
      await assertElementsWithinViewport(page, ['.brand', '.nav', '.nav-label', '.state', '.state-title', '.admin-link'], `site empty ${tag}`);
      await shot(page, `site-empty-${tag}.png`);
      if (viewport.width === 390) await shot(page, 'site-empty-390-full.png', { fullPage: true });

      assertCleanBrowserErrors(errors, { label: `site empty ${tag}` });
    } finally {
      await context.close();
    }
  }
});

/* ========================================================================== */
/* 7. Mobile 390: usable nav, long text/names/tall image/missing, no overflow   */
/* ========================================================================== */

test('site: mobile 390px — nav drill-down, long text, long names, tall image, special chars, fallback', async () => {
  const { context, page, errors } = await openPage(browser, { viewport: { width: 390, height: 844 } });
  try {
    await gotoSite(page, base);
    const first = items[0];
    await waitForSelection(page, first);

    // --- drill down four levels on mobile (tapping real buttons) ---
    await clickNav(page, '.nav-map', 'Dust2');
    const dust2First = itemById.get('dust2-t-a-cross-long');
    await waitForSelection(page, dust2First);
    let state = await getSiteState(page);
    expectItem(state, dust2First, 'mobile Dust2');
    await clickNav(page, '.nav-utility', 'A点过点烟');
    const longThrow = itemById.get('dust2-t-a-cross-very-long-throw-name');
    await clickNav(page, '.nav-throw', longThrow.throwName);
    await waitForSelection(page, longThrow);
    state = await getSiteState(page);
    expectItem(state, longThrow, 'mobile long throw');
    await assertNoHorizontalOverflow(page, 'site mobile long throw');
    await assertElementsWithinViewport(page, ['.utility-title', '.throw-name', '.context-map', '.profile-text', '.image-card'], 'site mobile long throw');
    await assertNoSmallText(page, 'site mobile long throw');
    await resetScroll(page);
    await shot(page, 'site-mobile-dust2-390.png', { fullPage: true });

    // --- long text profile (#16) ---
    const longText = itemById.get('ancient-ct-a-retake-long-text');
    await selectItem(page, base, longText);
    state = await getSiteState(page);
    expectItem(state, longText, 'mobile long text');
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
      const el = document.querySelector('.profile-text');
      el.scrollIntoView({ block: 'start' });
    });
    await page.waitForTimeout(200);
    await shot(page, 'site-mobile-longtext-390.png');
    await page.evaluate(() => {
      const el = document.querySelector('.profile-text');
      el.scrollIntoView({ block: 'end' });
    });
    await page.waitForTimeout(200);
    await shot(page, 'site-mobile-longtext-end-390.png');
    const endVisible = await page.evaluate(() => {
      const el = document.querySelector('.profile-text');
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, innerHeight: window.innerHeight };
    });
    assert.ok(endVisible.bottom > 0 && endVisible.top < endVisible.innerHeight, 'mobile: end of long text is reachable by scrolling');

    // --- long map/utility/throw names (#20) ---
    const longNames = itemById.get('long-map-ct-long-names');
    await selectItem(page, base, longNames);
    state = await getSiteState(page);
    expectItem(state, longNames, 'mobile long names');
    assert.ok(state.titleStyle.scrollWidth <= state.titleStyle.clientWidth + 1, 'mobile: long H1 wraps without clipping');
    assert.ok(state.titleStyle.rect.right <= 390 + 1, 'mobile: long H1 inside viewport');
    assert.ok(state.throwStyle.scrollWidth <= state.throwStyle.clientWidth + 1, 'mobile: long throw name wraps');
    assert.ok(state.throwStyle.rect.right <= 390 + 1, 'mobile: long throw name inside viewport');
    const navOverflow = await page.evaluate(() =>
      [...document.querySelectorAll('.nav-map, .nav-utility, .nav-throw')]
        .filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1 || el.scrollWidth > el.clientWidth + 1)
        .map((el) => el.textContent.slice(0, 30))
    );
    assert.deepEqual(navOverflow, [], 'mobile: long nav buttons must wrap inside the viewport');
    await assertNoHorizontalOverflow(page, 'site mobile long names');
    await assertNoSmallText(page, 'site mobile long names');
    await assertElementsWithinViewport(page, ['.brand', '.nav', '.utility-title', '.throw-name', '.context-map', '.image-card'], 'site mobile long names');
    await resetScroll(page);
    await shot(page, 'site-mobile-longnames-390.png', { fullPage: true });

    // --- special characters stay literal on mobile ---
    const special = itemById.get('unicode-ct-special-chars');
    await selectItem(page, base, special);
    state = await getSiteState(page);
    expectItem(state, special, 'mobile special chars');
    assert.equal(state.injected.bold, 0);
    assert.equal(state.injected.scripts, 0);
    assert.equal(await page.evaluate(() => document.querySelectorAll('.sidebar b, .detail b').length), 0);
    await assertNoHorizontalOverflow(page, 'site mobile special');
    await resetScroll(page);
    await shot(page, 'site-mobile-special-390.png', { fullPage: true });

    // --- tall image: fully visible (contain, no crop) and inside the card ---
    const tall = itemById.get('mirage-t-a-ct-a-palace');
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
    const missing = itemById.get('nuke-ct-a-retake-missing-image');
    await selectItem(page, base, missing);
    state = await getSiteState(page);
    expectItem(state, missing, 'mobile missing image');
    assert.equal(state.fallback.hidden, false);
    assert.match(state.fallback.text, /图片暂缺/);
    assert.equal(state.fallback.buttonHidden, true);
    assert.equal(state.injected.scripts, 0);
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
