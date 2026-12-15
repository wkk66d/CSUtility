/**
 * Admin UI browser acceptance tests (real Chrome via playwright-core) for the
 * local 道具池管理 backend: list/group/thumbnails, create with arbitrary long
 * text + images, edit, replace image, delete with confirm, status sync,
 * one-click publish (success/clean/failure/retry), empty pool and mobile.
 *
 * Run from the repo root:
 *   npm --prefix tests install
 *   node --test tests/ui/admin.test.mjs
 *
 * Screenshots: qa-artifacts/admin-*.png and qa-artifacts/site-admin-*.png
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fsp from 'node:fs/promises';

import {
  REPO_ROOT,
  TEST_PAGES_URL,
  FIXTURE_IMAGES,
  INVALID_FILES,
  createTempWorkspace,
  startServer,
  readFixtureJson,
  readDataFile,
  listUploads,
  http,
  git,
  gitOut,
  exists,
} from '../helpers.mjs';
import {
  launchBrowser,
  openPage,
  assertCleanBrowserErrors,
  formatErrors,
  shot,
  assertNoSmallText,
  assertNoHorizontalOverflow,
  assertElementsWithinViewport,
  gotoSite,
  waitForSelection,
  getSiteState,
  getAdminState,
  waitForAdminList,
  loadAllThumbnails,
  loadRowThumbnail,
  waitForToast,
  waitForPill,
  waitForEditor,
  scrollEditorIntoView,
  chooseFile,
  fillEditor,
  openDeleteDialog,
} from './ui-helpers.mjs';

/* -------------------------------------------------------------------------- */
/* Test data                                                                  */
/* -------------------------------------------------------------------------- */

const NEW_MAP = '測試地圖 QA Long Map Name 用来验证超长地图名称换行 🎯';
const NEW_UTILITY = 'A点回防烟（超长中文道具名称：用于验收后台创建与站点换行）A Site Retake Smoke With An Extremely Long English Utility Name 🎯';
const NEW_THROW = '含 <b>标签</b> & 特殊字符 "引号" \'单引号\' 与 emoji 🔥🧪 的超长丢法名 Very Long Throw Name';
const EDITED_UTILITY = '编辑后的道具名 Edited Utility';
const EDITED_THROW = '编辑后的丢法 Edited Throw 🎯';
const EDITED_TEXT = '编辑后的文字。\n\n第二段：<script>alert("edit")</script> & <b>bold</b> 🎯\n\n结尾 EDIT-END。';
const FAIL_TEXT = '编辑后触发发布失败的文字。\n\n第二段：<script>alert("fail")</script> & <b>bold</b> 🎯';
const MOBILE_MAP = 'Mobile 测试地图 用来验证手机端创建';
const MOBILE_UTILITY = '移动端超长中文道具名 Mobile Long Utility Name 用来验收换行 🎯';
const MOBILE_THROW = '移动端丢法 Mobile 部分 & < > " \' 🎯';
const MOBILE_TEXT = [
  '移动端第一段：通过手机视口创建的超长文本。中文、English words、日本語、emoji 🔥🧪 与特殊字符 & < > " \'。',
  '',
  '第二段：<script>alert("mobile-xss")</script> 与 <b>标签</b> 必须原样显示。',
  '',
  '结尾标记 END-OF-MOBILE-TEXT。',
].join('\n');
const EMPTY_UTILITY = '空池第一条';
const EMPTY_THROW = '空池丢法';
const EMPTY_TEXT = '空池首条文字。\n\n第二段：<script>alert("empty")</script> & <b>标签</b> 🎯';

function buildLongAdminText() {
  const english =
    'The quick brown fox jumps over the lazy dog, and this deliberately long English sentence keeps going so that paragraph wrapping, line height and text selection can be verified in the admin-created profile without overflow. ';
  return [
    '第一段：通过管理后台真实表单创建的超长文本测试。包含中文、English words、日本語のテキスト、emoji 🔥🧪 与特殊字符 & < > " \'。',
    '',
    '第二段：HTML 注入尝试必须原样显示：<script>alert("admin-xss")</script>、<b>加粗</b>、<img src=x onerror=alert(1)> 与 &amp;。',
    '',
    `第三段：${english.repeat(6).trim()}`,
    '',
    '第四段：长 URL https://example.test/csutility/admin/very/long/path/with/many/segments/?alpha=1234567890&beta=abcdefghijklmnopqrstuvwxyz&gamma=admin-fixture-token-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
    `长连续 token：${'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'.repeat(3)}`,
    '',
    '第五段：日本語のテスト：任意の文字が正しく表示されること、改行・空白・タブ\tが崩れないことを確認します。',
    '',
    '结尾标记 END-OF-ADMIN-TEXT。',
  ].join('\n');
}

/* -------------------------------------------------------------------------- */
/* Shared browser + git helpers                                               */
/* -------------------------------------------------------------------------- */

let browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

const localHead = (repoDir) => gitOut(['rev-parse', 'HEAD'], repoDir);
const localTree = (repoDir) => gitOut(['rev-parse', 'HEAD^{tree}'], repoDir);
const remoteMain = (remoteDir) => gitOut(['--git-dir', remoteDir, 'rev-parse', 'refs/heads/main'], REPO_ROOT);
const remoteTree = (remoteDir) => gitOut(['--git-dir', remoteDir, 'rev-parse', 'refs/heads/main^{tree}'], REPO_ROOT);
const remoteData = async (remoteDir) =>
  JSON.parse(gitOut(['--git-dir', remoteDir, 'show', 'main:docs/data/utilities.json'], REPO_ROOT));

function pillFor(status) {
  if (status.dirty > 0) return `待发布 ${status.dirty} 项`;
  if (status.ahead > 0) return `待推送 ${status.ahead} 个提交`;
  return '已同步';
}

async function apiStatus(base) {
  const res = await http(base, '/api/status');
  assert.equal(res.status, 200);
  return res.json;
}

async function apiUtilities(base) {
  const res = await http(base, '/api/utilities');
  assert.equal(res.status, 200);
  return res.json.items;
}

async function waitRows(page, count) {
  await page.waitForFunction((n) => document.querySelectorAll('.pool-row').length === n, count, { timeout: 20000 });
  await page.waitForFunction(
    (n) => document.querySelector('#pool-count')?.textContent === `共 ${n} 个 Profile`,
    count,
    { timeout: 10000 }
  );
}

async function scrollEditorTop(page) {
  await page.evaluate(() => {
    const panel = document.querySelector('#editor-panel');
    if (panel) panel.scrollTop = 0;
    window.scrollTo(0, 0);
  });
  await page.waitForTimeout(120);
}

async function scrollToInEditor(page, selector) {
  await page.evaluate((sel) => {
    const target = document.querySelector(sel);
    if (target) target.scrollIntoView({ block: 'center' });
  }, selector);
  await page.waitForTimeout(180);
}

async function waitPreview(page, { stateText, nameIncludes = null, naturalWidth = null } = {}) {
  await page.waitForFunction(
    ({ stateText, nameIncludes, naturalWidth }) => {
      const preview = document.querySelector('#image-preview');
      const img = document.querySelector('#preview-img');
      if (!preview || preview.hidden || !img) return false;
      if (stateText && document.querySelector('#preview-state')?.textContent !== stateText) return false;
      if (nameIncludes && !(document.querySelector('#preview-name')?.textContent || '').includes(nameIncludes)) return false;
      if (!img.complete) return false;
      if (naturalWidth !== null && img.naturalWidth !== naturalWidth) return false;
      return true;
    },
    { stateText, nameIncludes, naturalWidth },
    { timeout: 20000 }
  );
}

async function fillAndSubmitEdit(page, { map, side, utility, throwName, text }) {
  if (map !== undefined) await page.fill('#field-map', map);
  if (utility !== undefined) await page.fill('#field-utility', utility);
  if (throwName !== undefined) await page.fill('#field-throwName', throwName);
  if (text !== undefined) await page.fill('#field-text', text);
  if (side !== undefined) await page.click(side === 'T' ? '#side-t' : '#side-ct');
  await page.click('#submit-btn');
}

/* ========================================================================== */
/* A. Read-only admin: list, grouping, thumbnails, status header, layout        */
/* ========================================================================== */

test('admin 1440: list loads 20 fixtures with grouping, thumbnails, status header and readable layout', async (t) => {
  const ws = await createTempWorkspace({ fixtures: true, name: 'ui-admin-list' });
  const server = await startServer({ docsDir: ws.docsDir, repoDir: ws.repoDir });
  t.after(async () => {
    await server.stop();
    await ws.cleanup();
  });
  const base = server.baseUrl;
  const fixtureJson = await readFixtureJson();
  const items = fixtureJson.items;
  const initialStatus = await apiStatus(base);

  const { context, page, errors } = await openPage(browser, { viewport: { width: 1440, height: 900 } });
  try {
    await page.goto(`${base}/admin`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await waitForAdminList(page, 20);
    await loadAllThumbnails(page);
    await page.evaluate(() => window.scrollTo(0, 0));

    const state = await getAdminState(page);

    // --- pool count, grouping, row content ---
    assert.equal(state.poolCount, '共 20 个 Profile');
    assert.equal(state.rows.length, 20);
    assert.equal(state.groups.length, 7, '7 map groups');
    const expectedOrder = [...new Set(items.map((item) => item.map))];
    assert.deepEqual(state.groups.map((group) => group.map), expectedOrder, 'groups follow the JSON map order (read-only)');
    for (const group of state.groups) {
      const groupItems = items.filter((item) => item.map === group.map);
      const ct = groupItems.filter((item) => item.side === 'CT').length;
      const tt = groupItems.filter((item) => item.side === 'T').length;
      assert.equal(group.rows, groupItems.length, `group ${group.map}: row count`);
      const expectedCounts = [ct > 0 ? `CT ${ct}` : null, tt > 0 ? `T ${tt}` : null].filter(Boolean).join(' ');
      assert.equal(group.counts, expectedCounts, `group ${group.map}: CT/T counts`);
    }
    assert.equal(state.rows.some((row) => row.rowOverflow), false, 'no pool row may overflow horizontally');
    assert.equal(state.rows.some((row) => row.titleOverflow), false, 'no row title may be clipped horizontally');
    const longRow = state.rows.find((row) => row.id === 'long-map-ct-long-names');
    assert.ok(longRow, 'long-name fixture row should exist');
    assert.equal(longRow.title, items.find((item) => item.id === 'long-map-ct-long-names').utility);
    assert.ok(longRow.meta.includes('长名字地图'), 'long map name should appear in row meta (wrapped, not clipped)');
    assert.ok(longRow.rect.right <= 1440 + 1, 'long row stays inside the viewport');
    const missingRow = state.rows.find((row) => row.id === 'nuke-ct-a-retake-missing-image');
    assert.ok(missingRow, 'missing-image fixture row should exist');
    assert.equal(missingRow.fallbackVisible, true, 'missing fixture image should fall back to an icon');
    assert.equal(missingRow.thumbLoaded.hidden, true, 'broken thumbnail image should be hidden');

    // --- thumbnails: 19 loaded, 1 fallback, correct natural sizes ---
    const loadedThumbs = state.rows.filter((row) => row.thumbLoaded && !row.thumbLoaded.hidden && row.thumbLoaded.naturalWidth > 0);
    assert.equal(loadedThumbs.length, 19, '19 fixture thumbnails should load; 1 missing image falls back');
    for (const row of loadedThumbs) {
      assert.match(row.thumbSrc, /^\/assets\/images\/fixtures\//, `row ${row.id}: thumbnail should come from fixtures`);
    }
    const sizeCases = [
      ['mirage-ct-a-retake-ct', 1600, 500],
      ['mirage-t-a-ct-a-palace', 500, 1200],
      ['mirage-t-a-ct-a-ramp', 900, 900],
      ['inferno-t-b-banana-apartments', 3000, 2000],
      ['ancient-t-short-text', 1200, 800],
    ];
    for (const [id, width, height] of sizeCases) {
      const row = state.rows.find((candidate) => candidate.id === id);
      assert.ok(row.thumbLoaded && row.thumbLoaded.naturalWidth === width && row.thumbLoaded.naturalHeight === height, `${id}: thumbnail natural size ${width}x${height}`);
    }

    // --- status header ---
    assert.equal(state.sync.pill, '已同步');
    assert.match(state.sync.pillClass, /is-synced/);
    assert.ok(state.sync.meta.includes('分支 main'), `sync meta should show the branch: ${state.sync.meta}`);
    assert.ok(state.sync.meta.includes('最近提交'), 'sync meta should show the last commit');
    assert.ok(state.sync.meta.includes(initialStatus.lastCommit.shortHash), 'sync meta should show the last commit hash');
    assert.ok(state.sync.meta.includes('chore: initial test repo'), 'sync meta should show the last commit subject');
    assert.equal(state.sync.liveLinkHidden, false, '线上站点 link should be visible for an https Pages URL');
    assert.equal(state.sync.liveLinkHref, TEST_PAGES_URL);
    assert.equal(state.sync.refreshDisabled, false);
    assert.equal(state.publish.disabled, false);
    assert.equal(state.publish.label, '一键 Push 到 GitHub');
    assert.deepEqual(state.toasts, [], 'no toast on initial load');

    // --- editor defaults (create mode) ---
    assert.equal(state.editor.title, '新增道具');
    assert.equal(state.editor.eyebrow, '新增 Profile');
    assert.equal(state.editor.cancelHidden, true);
    assert.equal(state.editor.profileHidden, true);
    assert.equal(state.editor.submitLabel, '保存并生成 Profile');
    assert.equal(state.editor.side, 'CT');
    assert.equal(state.editor.map, '');
    assert.equal(state.editor.utility, '');
    assert.equal(state.editor.throwName, '');
    assert.equal(state.editor.text, '');
    assert.equal(state.editor.textCounter, '0 / 20000');
    assert.equal(state.editor.preview.hidden, true);

    // --- layout geometry ---
    assert.ok(state.panelRects.pool.right <= state.panelRects.editor.left + 1, 'pool panel and editor panel should sit side by side');
    assert.ok(state.panelRects.pool.left >= 0 && state.panelRects.editor.right <= 1440 + 1, 'both panels inside the viewport');
    assert.ok(state.panelRects.poolScroll.scrollHeight > state.panelRects.poolScroll.clientHeight, 'pool list should scroll independently');
    assert.equal(state.panelRects.poolScroll.scrollWidth, state.panelRects.poolScroll.clientWidth, 'pool list should not scroll horizontally');
    assert.equal(state.docScrollWidth, 1440, 'admin page should not scroll horizontally at 1440');

    await assertNoHorizontalOverflow(page, 'admin list 1440');
    await assertNoSmallText(page, 'admin list 1440');
    await assertElementsWithinViewport(page, ['.topbar', '.brand', '.topbar-actions', '.syncbar', '.pool-panel', '.pool-head', '.editor-panel', '.editor-head'], 'admin list 1440');
    await shot(page, 'admin-populated-1440.png');

    assertCleanBrowserErrors(errors, { label: 'admin list 1440', allowMissingImage: true });
  } catch (err) {
    console.error('Browser errors at failure:\n', formatErrors(errors));
    throw err;
  } finally {
    await context.close();
  }
});

/* ========================================================================== */
/* B. Full 1440 lifecycle: create -> edit -> replace image -> delete -> publish */
/* ========================================================================== */

test('admin 1440: create arbitrary content + AVIF, edit, replace image, delete, publish, clean publish, publish failure + retry', async (t) => {
  const ws = await createTempWorkspace({ fixtures: true, name: 'ui-admin-lifecycle' });
  const server = await startServer({ docsDir: ws.docsDir, repoDir: ws.repoDir });
  t.after(async () => {
    await server.stop();
    await ws.cleanup();
  });
  const base = server.baseUrl;
  const initialHead = localHead(ws.repoDir);
  const initialRemote = remoteMain(ws.remoteDir);
  const longText = buildLongAdminText();
  assert.ok(Array.from(longText).length >= 1000, 'admin long text should be 1000+ characters');
  assert.ok(Array.from(NEW_UTILITY).length <= 120 && Array.from(NEW_THROW).length <= 120 && Array.from(NEW_MAP).length <= 80);

  const { context, page, errors } = await openPage(browser, { viewport: { width: 1440, height: 900 } });
  try {
    await page.goto(`${base}/admin`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await waitForAdminList(page, 20);

    /* ---------------------------- CREATE ---------------------------- */
    await page.click('#new-item-btn');
    await page.waitForFunction(() => document.activeElement?.id === 'field-map', null, { timeout: 10000 });
    await fillEditor(page, { map: NEW_MAP, side: 'T', utility: NEW_UTILITY, throwName: NEW_THROW, text: longText });
    let state = await getAdminState(page);
    assert.equal(state.editor.textCounter, `${Array.from(longText).length} / 20000`, 'text counter should count Unicode code points');

    // image upload through the real dropzone/file chooser (AVIF)
    await chooseFile(page, '#dropzone', FIXTURE_IMAGES.avif);
    await waitPreview(page, { stateText: '新图片（待保存）', nameIncludes: 'avif-sample.avif', naturalWidth: 640 });
    state = await getAdminState(page);
    assert.equal(state.editor.preview.img.naturalWidth, 640);
    assert.equal(state.editor.preview.img.naturalHeight, 400);
    assert.equal(state.editor.preview.fallbackHidden, true);
    assert.match(state.editor.preview.name, /avif-sample\.avif/);
    await scrollEditorTop(page);
    await shot(page, 'admin-create-filled-1440.png');
    await scrollToInEditor(page, '#image-preview');
    await shot(page, 'admin-create-preview-1440.png');

    await page.click('#submit-btn');
    await waitForToast(page, '道具 Profile 已生成');
    await waitForEditor(page, { mode: 'edit' });
    await waitRows(page, 21);
    await waitPreview(page, { stateText: '当前图片' });
    await page.waitForFunction(
      () => {
        const name = document.querySelector('#preview-name')?.textContent || '';
        return /^assets\/images\/uploads\/[0-9a-f-]{36}\.avif$/.test(name);
      },
      null,
      { timeout: 15000 }
    );
    await page.waitForFunction(() => /待发布/.test(document.querySelector('#sync-pill-text')?.textContent || ''), null, { timeout: 15000 });

    state = await getAdminState(page);
    const createdId = state.editor.id;
    assert.match(createdId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, 'profile id shown in the editor');
    assert.equal(state.editor.title, '编辑道具');
    assert.equal(state.editor.cancelHidden, false);
    assert.equal(state.editor.profileHidden, false);
    assert.equal(state.editor.submitLabel, '保存修改');
    assert.equal(state.editor.map, NEW_MAP);
    assert.equal(state.editor.utility, NEW_UTILITY);
    assert.equal(state.editor.throwName, NEW_THROW);
    assert.equal(state.editor.text, longText, 'form should still contain the exact long text after save');
    assert.equal(state.editor.side, 'T');
    assert.ok(state.editor.times.includes('创建'), 'edit mode should show timestamps');
    assert.match(state.editor.preview.name, /^assets\/images\/uploads\/[0-9a-f-]{36}\.avif$/);
    assert.equal(state.editor.preview.img.naturalWidth, 640);
    assert.equal(state.editor.preview.img.naturalHeight, 400);
    assert.equal(state.poolCount, '共 21 个 Profile');
    assert.equal(state.rows.length, 21);
    assert.equal(state.rows.find((row) => row.id === createdId)?.editing, true, 'new row should be marked as editing');
    const createdRow = state.rows.find((row) => row.id === createdId);
    assert.equal(createdRow.title, NEW_UTILITY);
    assert.ok(createdRow.meta.includes(NEW_MAP), 'row meta includes the custom map name');
    assert.ok(createdRow.meta.includes('T'), 'row meta includes the T side');
    assert.ok(createdRow.meta.includes(NEW_THROW), 'row meta includes the throw name');
    assert.equal(createdRow.rowOverflow, false, 'long created row must not overflow');
    assert.ok(state.toasts.some((toast) => toast.text.includes('道具 Profile 已生成')), 'create toast');
    assert.equal(state.editor.formBanner.hidden, true, 'no banner after a successful save');

    const statusAfterCreate = await apiStatus(base);
    assert.equal(state.sync.pill, pillFor(statusAfterCreate), 'status pill should match the API dirty count');
    assert.ok(statusAfterCreate.dirty >= 2, 'data file + upload should be dirty');
    assert.equal(state.sync.meta.includes(initialHead.slice(0, 7)), true, 'create must not commit; last commit is still the initial one');

    // thumbnail for the new row (lazy)
    await loadRowThumbnail(page, createdId);
    const rowAfterThumb = (await getAdminState(page)).rows.find((row) => row.id === createdId);
    assert.match(rowAfterThumb.thumbSrc, /^\/assets\/images\/uploads\/[0-9a-f-]{36}\.avif$/);
    assert.equal(rowAfterThumb.thumbLoaded.naturalWidth, 640);
    assert.equal(rowAfterThumb.thumbLoaded.naturalHeight, 400);
    assert.equal(rowAfterThumb.fallbackVisible, false);
    await assertNoHorizontalOverflow(page, 'admin after create');
    await assertNoSmallText(page, 'admin after create');

    // API + disk verification
    let items = await apiUtilities(base);
    assert.equal(items.length, 21);
    const createdItem = items.find((item) => item.id === createdId);
    assert.ok(createdItem, 'created item should be returned by the API');
    assert.equal(createdItem.map, NEW_MAP);
    assert.equal(createdItem.side, 'T');
    assert.equal(createdItem.utility, NEW_UTILITY);
    assert.equal(createdItem.throwName, NEW_THROW);
    assert.equal(createdItem.text, longText, 'long text must be persisted verbatim');
    assert.match(createdItem.image, /^assets\/images\/uploads\/[0-9a-f-]{36}\.avif$/);
    assert.equal(createdItem.createdAt, createdItem.updatedAt);
    let uploads = await listUploads(ws.docsDir);
    assert.deepEqual(uploads, [path.basename(createdItem.image)], 'only the AVIF upload exists');
    assert.ok((await fsp.readFile(path.join(ws.docsDir, createdItem.image))).equals(await fsp.readFile(FIXTURE_IMAGES.avif)), 'uploaded AVIF bytes must match the source file');

    // static site renders the admin-created profile with the AVIF image + literal HTML-ish text
    {
      const site = await openPage(browser, { viewport: { width: 1440, height: 900 } });
      try {
        await gotoSite(site.page, base);
        const navMapTexts = await site.page.locator('.tree-row[data-kind="map"] .tree-label').allTextContents();
        assert.ok(navMapTexts.includes(NEW_MAP), 'custom map created in the admin must appear in the site folder tree');
        await site.page.goto(`${base}/#${new URLSearchParams({ map: NEW_MAP, side: 'T', utility: NEW_UTILITY, throw: NEW_THROW }).toString()}`, { waitUntil: 'domcontentloaded' });
        await waitForSelection(site.page, createdItem);
        const siteState = await getSiteState(site.page);
        assert.equal(siteState.map, NEW_MAP);
        assert.equal(siteState.side, 'T');
        assert.equal(siteState.utility, NEW_UTILITY);
        assert.equal(siteState.throwName, NEW_THROW);
        assert.equal(siteState.profileText, longText, 'site must show the exact long admin text');
        assert.equal(siteState.image.naturalWidth, 640, 'site must decode the uploaded AVIF (640x400)');
        assert.equal(siteState.image.naturalHeight, 400);
        assert.equal(siteState.image.objectFit, 'contain');
        assert.equal(siteState.fallback.hidden, true);
        assert.equal(siteState.injected.scripts, 0);
        assert.equal(siteState.injected.bold, 0);
        assert.equal(siteState.injected.totalScripts, 1);
        assert.equal(siteState.sections.length, 2);
        await assertNoHorizontalOverflow(site.page, 'site admin-created 1440');
        await shot(site.page, 'site-admin-created-1440.png');
        assertCleanBrowserErrors(site.errors, { label: 'site admin-created 1440' });
      } finally {
        await site.context.close();
      }
    }

    /* ------------------------ EDIT KEYWORDS + TEXT ------------------------ */
    // Edit all four keywords (map + side + utility + throw name) and the text.
    await fillAndSubmitEdit(page, { map: 'Inferno', side: 'CT', utility: EDITED_UTILITY, throwName: EDITED_THROW, text: EDITED_TEXT });
    await waitForToast(page, '修改已保存');
    await page.waitForFunction(
      ({ id, title }) => document.querySelector(`.pool-row[data-id="${id}"] .row-title`)?.textContent === title,
      { id: createdId, title: EDITED_UTILITY },
      { timeout: 20000 }
    );
    await page.waitForFunction(
      () => document.querySelector('#editor-id')?.textContent !== '' && document.querySelector('#editor-title')?.textContent === '编辑道具',
      null,
      { timeout: 10000 }
    );
    state = await getAdminState(page);
    assert.equal(state.editor.id, createdId, 'editing must keep the same Profile ID');
    assert.equal(state.editor.map, 'Inferno');
    assert.equal(state.editor.utility, EDITED_UTILITY);
    assert.equal(state.editor.throwName, EDITED_THROW);
    assert.equal(state.editor.text, EDITED_TEXT);
    assert.equal(state.editor.side, 'CT', 'side should be editable too (T -> CT)');
    assert.equal(state.poolCount, '共 21 个 Profile');
    assert.equal(state.rows.filter((row) => row.editing).length, 1, 'exactly one row is marked editing');
    const editedRow = state.rows.find((row) => row.id === createdId);
    assert.equal(editedRow.title, EDITED_UTILITY);
    assert.ok(editedRow.meta.includes('Inferno'));
    assert.ok(editedRow.meta.includes('CT'), 'edited row should show the CT side');
    assert.ok(editedRow.meta.includes(EDITED_THROW));
    const infernoGroup = state.groups.find((group) => group.map === 'Inferno');
    assert.equal(infernoGroup.rows, 4, 'the edited profile should move under Inferno (3 fixtures + 1)');
    assert.equal(infernoGroup.counts, 'CT 2 T 2', 'Inferno now has 2 CT + 2 T rows');
    assert.equal(state.groups.find((group) => group.map === NEW_MAP), undefined, 'the old custom map group should disappear');
    assert.equal(state.editor.preview.name, createdItem.image, 'keyword/text edit must keep the same image');
    assert.equal(state.editor.preview.img.naturalWidth, 640);

    items = await apiUtilities(base);
    const editedItem = items.find((item) => item.id === createdId);
    assert.equal(editedItem.map, 'Inferno');
    assert.equal(editedItem.side, 'CT', 'side edit must be persisted');
    assert.equal(editedItem.utility, EDITED_UTILITY);
    assert.equal(editedItem.throwName, EDITED_THROW);
    assert.equal(editedItem.text, EDITED_TEXT);
    assert.equal(editedItem.image, createdItem.image, 'image must be unchanged after a keyword/text edit');
    assert.equal(editedItem.createdAt, createdItem.createdAt, 'createdAt must be preserved across edits');
    assert.ok(Date.parse(editedItem.updatedAt) > Date.parse(createdItem.updatedAt), 'updatedAt must advance');
    assert.deepEqual(await listUploads(ws.docsDir), [path.basename(createdItem.image)], 'editing keywords/text must not create/delete uploads');

    // site shows the edited content
    {
      const site = await openPage(browser, { viewport: { width: 1440, height: 900 } });
      try {
        await gotoSite(site.page, base);
        await site.page.goto(`${base}/#${new URLSearchParams({ map: 'Inferno', side: 'CT', utility: EDITED_UTILITY, throw: EDITED_THROW }).toString()}`, { waitUntil: 'domcontentloaded' });
        await waitForSelection(site.page, editedItem);
        const siteState = await getSiteState(site.page);
        assert.equal(siteState.map, 'Inferno');
        assert.equal(siteState.side, 'CT');
        assert.equal(siteState.utility, EDITED_UTILITY);
        assert.equal(siteState.throwName, EDITED_THROW);
        assert.equal(siteState.profileText, EDITED_TEXT);
        assert.equal(siteState.injected.scripts, 0);
        assert.equal(siteState.image.naturalWidth, 640);
        await shot(site.page, 'site-admin-edited-1440.png');
        assertCleanBrowserErrors(site.errors, { label: 'site admin-edited 1440' });
      } finally {
        await site.context.close();
      }
    }

    /* --------------------------- REPLACE IMAGE --------------------------- */
    await chooseFile(page, '#replace-image-btn', FIXTURE_IMAGES.webp);
    await waitPreview(page, { stateText: '新图片（待保存）', nameIncludes: 'webp-900x600.webp', naturalWidth: 900 });
    await scrollToInEditor(page, '#image-preview');
    await shot(page, 'admin-replace-preview-1440.png');
    await page.click('#submit-btn');
    await waitForToast(page, '修改已保存');
    await page.waitForFunction(
      () => {
        const preview = document.querySelector('#image-preview');
        const name = document.querySelector('#preview-name')?.textContent || '';
        const img = document.querySelector('#preview-img');
        return Boolean(preview && !preview.hidden && document.querySelector('#preview-state')?.textContent === '当前图片' && /\.webp$/.test(name) && img && img.complete && img.naturalWidth === 900);
      },
      null,
      { timeout: 20000 }
    );
    await page.waitForFunction(
      ({ id }) => {
        const img = document.querySelector(`.pool-row[data-id="${id}"] .row-thumb img`);
        return Boolean(img && !img.hidden && img.complete && img.naturalWidth === 900);
      },
      { id: createdId },
      { timeout: 20000 }
    );

    state = await getAdminState(page);
    assert.equal(state.editor.id, createdId);
    assert.equal(state.editor.utility, EDITED_UTILITY);
    assert.equal(state.editor.text, EDITED_TEXT);
    assert.equal(state.editor.preview.img.naturalWidth, 900);
    assert.equal(state.editor.preview.img.naturalHeight, 600);
    assert.match(state.editor.preview.name, /^assets\/images\/uploads\/[0-9a-f-]{36}\.webp$/);
    const replacedRow = state.rows.find((row) => row.id === createdId);
    assert.match(replacedRow.thumbSrc, /^\/assets\/images\/uploads\/[0-9a-f-]{36}\.webp$/);
    assert.equal(replacedRow.thumbLoaded.naturalWidth, 900);

    items = await apiUtilities(base);
    const replacedItem = items.find((item) => item.id === createdId);
    assert.match(replacedItem.image, /^assets\/images\/uploads\/[0-9a-f-]{36}\.webp$/);
    assert.notEqual(replacedItem.image, createdItem.image, 'image path must change after replacement');
    assert.equal(replacedItem.createdAt, createdItem.createdAt, 'createdAt must be preserved across image replacement');
    assert.equal(replacedItem.map, 'Inferno');
    assert.equal(replacedItem.side, 'CT');
    assert.equal(replacedItem.utility, EDITED_UTILITY);
    assert.equal(replacedItem.throwName, EDITED_THROW);
    assert.equal(replacedItem.text, EDITED_TEXT);
    uploads = await listUploads(ws.docsDir);
    assert.deepEqual(uploads, [path.basename(replacedItem.image)], 'old upload must be deleted after replacement; only the new WebP remains');
    assert.equal(await exists(path.join(ws.docsDir, createdItem.image)), false, 'old AVIF upload file should be gone');
    assert.ok((await fsp.readFile(path.join(ws.docsDir, replacedItem.image))).equals(await fsp.readFile(FIXTURE_IMAGES.webp)), 'new upload bytes must match the WebP source');
    assert.equal((await http(base, `/${createdItem.image}`)).status, 404, 'old upload URL should 404');
    const newImageRes = await http(base, `/${replacedItem.image}`);
    assert.equal(newImageRes.status, 200);
    assert.equal(newImageRes.headers.get('content-type'), 'image/webp');

    {
      const site = await openPage(browser, { viewport: { width: 1440, height: 900 } });
      try {
        await gotoSite(site.page, base);
        await site.page.goto(`${base}/#${new URLSearchParams({ map: 'Inferno', side: 'CT', utility: EDITED_UTILITY, throw: EDITED_THROW }).toString()}`, { waitUntil: 'domcontentloaded' });
        await waitForSelection(site.page, replacedItem);
        const siteState = await getSiteState(site.page);
        assert.equal(siteState.image.naturalWidth, 900, 'site must show the replacement WebP');
        assert.equal(siteState.image.naturalHeight, 600);
        assert.equal(siteState.image.src, replacedItem.image);
        assert.equal(siteState.injected.scripts, 0);
        await shot(site.page, 'site-admin-replaced-1440.png');
        assertCleanBrowserErrors(site.errors, { label: 'site admin-replaced 1440' });
      } finally {
        await site.context.close();
      }
    }

    /* ------------------------------ DELETE ------------------------------ */
    await openDeleteDialog(page, createdId);
    state = await getAdminState(page);
    assert.equal(state.dialogs.delete.open, true);
    assert.equal(state.dialogs.delete.title, '删除这个道具 Profile？');
    assert.equal(state.dialogs.delete.targetTitle, EDITED_UTILITY);
    assert.ok(state.dialogs.delete.targetMeta.includes('Inferno · CT'), 'delete dialog shows the map and side');
    assert.ok(state.dialogs.delete.targetMeta.includes(EDITED_THROW), 'delete dialog shows the throw name');
    assert.ok(state.dialogs.delete.cardRect.left >= 0 && state.dialogs.delete.cardRect.right <= 1440 + 1, 'delete dialog fits the viewport');
    await shot(page, 'admin-delete-dialog-1440.png');

    // Cancel: nothing is deleted.
    await page.click('#delete-cancel-btn');
    await page.waitForFunction(() => document.querySelector('#delete-dialog')?.open === false, null, { timeout: 10000 });
    await waitRows(page, 21);
    assert.ok((await apiUtilities(base)).some((item) => item.id === createdId), 'cancel must keep the item');
    assert.ok(await exists(path.join(ws.docsDir, replacedItem.image)), 'cancel must keep the upload');

    // Confirm: item + upload removed, editor resets to create mode.
    await openDeleteDialog(page, createdId);
    await page.click('#delete-confirm-btn');
    await waitForToast(page, '已删除');
    await waitRows(page, 20);
    await waitForEditor(page, { mode: 'create' });
    await page.waitForFunction(() => document.querySelector('#image-preview')?.hidden === true, null, { timeout: 15000 });
    state = await getAdminState(page);
    assert.equal(state.rows.some((row) => row.id === createdId), false, 'deleted row must be gone');
    assert.equal(state.poolCount, '共 20 个 Profile');
    assert.equal(state.editor.title, '新增道具');
    assert.equal(state.editor.map, '');
    assert.equal(state.editor.utility, '');
    assert.equal(state.editor.text, '');
    assert.equal(state.editor.cancelHidden, true);
    assert.ok(state.toasts.some((toast) => toast.text.includes(`已删除「${EDITED_UTILITY} / ${EDITED_THROW}」`)), 'delete toast should name the removed profile');
    items = await apiUtilities(base);
    assert.equal(items.length, 20);
    assert.equal(items.some((item) => item.id === createdId), false);
    assert.deepEqual(await listUploads(ws.docsDir), [], 'deleting the only upload-referencing item must clean uploads/');
    assert.equal(await exists(path.join(ws.docsDir, replacedItem.image)), false);
    assert.equal((await http(base, `/${replacedItem.image}`)).status, 404);
    const statusAfterDelete = await apiStatus(base);
    assert.equal(statusAfterDelete.dirty, 1, 'only the data file should be dirty after deleting the created item');
    await waitForPill(page, `待发布 1 项`);

    /* ----------------------------- PUBLISH ----------------------------- */
    const statusBeforePublish = await apiStatus(base);
    assert.equal(pillFor(statusBeforePublish), '待发布 1 项');
    await page.click('#publish-btn');
    await waitForToast(page, '已推送到 GitHub');
    await waitForPill(page, '已同步');
    await page.waitForFunction(() => document.querySelector('#publish-btn')?.disabled === false, null, { timeout: 15000 });
    await waitForEditor(page, { mode: 'create' });

    const headAfterPublish = localHead(ws.repoDir);
    const pubStatus = await apiStatus(base);
    assert.notEqual(headAfterPublish, initialHead, 'publish should create a new commit');
    assert.equal(gitOut(['log', '-1', '--format=%s'], ws.repoDir), 'chore: 更新 CS2 道具池');
    assert.equal(remoteMain(ws.remoteDir), headAfterPublish, 'bare remote main should point at the new commit');
    assert.equal(remoteTree(ws.remoteDir), localTree(ws.repoDir), 'remote tree must match local HEAD tree');
    assert.equal(gitOut(['status', '--porcelain'], ws.repoDir).trim(), '', 'working tree should be clean after publish');
    assert.equal(pubStatus.dirty, 0);
    assert.equal(pubStatus.ahead, 0);
    assert.equal(pubStatus.branch, 'main');
    assert.equal(pubStatus.lastCommit.hash, headAfterPublish);
    assert.equal(pubStatus.pagesUrl, TEST_PAGES_URL);
    const remoteAfterPublish = await remoteData(ws.remoteDir);
    assert.equal(remoteAfterPublish.items.length, 20, 'remote data should hold the 20 remaining fixtures');
    assert.equal(remoteAfterPublish.items.some((item) => item.id === createdId), false, 'deleted item must not be in the remote commit');
    assert.deepEqual(remoteAfterPublish.items.map((item) => item.id).sort(), items.map((item) => item.id).sort());
    const remoteTreeFiles = gitOut(['--git-dir', ws.remoteDir, 'ls-tree', '-r', '--name-only', 'main'], REPO_ROOT).split(/\r?\n/);
    assert.equal(remoteTreeFiles.some((file) => file.startsWith('docs/assets/images/uploads/')), false, 'no upload should remain in the remote tree');

    state = await getAdminState(page);
    assert.equal(state.sync.pill, '已同步');
    assert.ok(state.sync.meta.includes('分支 main'));
    assert.ok(state.sync.meta.includes(`最近提交 ${headAfterPublish.slice(0, 7)}`), `sync meta should show the new commit: ${state.sync.meta}`);
    assert.ok(state.toasts.some((toast) => toast.text.includes(`已推送到 GitHub（${headAfterPublish.slice(0, 7)}）`)), 'publish toast should include the commit short hash');
    await shot(page, 'admin-published-1440.png');

    // Clean publish (nothing to do).
    const commitCountBeforeClean = gitOut(['rev-list', '--count', 'HEAD'], ws.repoDir);
    await page.click('#publish-btn');
    await waitForToast(page, '没有待发布的修改');
    await waitForPill(page, '已同步');
    await page.waitForFunction(() => document.querySelector('#publish-btn')?.disabled === false, null, { timeout: 15000 });
    assert.equal(gitOut(['rev-list', '--count', 'HEAD'], ws.repoDir), commitCountBeforeClean, 'clean publish must not create a commit');
    assert.equal(localHead(ws.repoDir), headAfterPublish);
    assert.equal(remoteMain(ws.remoteDir), headAfterPublish);
    state = await getAdminState(page);
    assert.ok(state.toasts.some((toast) => toast.text.includes('没有待发布的修改') && toast.className.includes('toast-clean')), 'clean publish toast');
    await shot(page, 'admin-clean-publish-1440.png');

    /* --------------------- PUBLISH FAILURE + RETRY --------------------- */
    const brokenRemote = path.join(ws.root, 'does-not-exist', 'missing.git');
    git(['remote', 'set-url', 'origin', brokenRemote], ws.repoDir);

    // Edit an existing fixture item so there is something to publish.
    const failTarget = items.find((item) => item.id === 'ancient-t-short-text');
    await page.locator('.pool-row[data-id="ancient-t-short-text"] .row-btn-edit').click();
    await waitForEditor(page, { mode: 'edit', id: failTarget.id });
    await fillAndSubmitEdit(page, { text: FAIL_TEXT });
    await waitForToast(page, '修改已保存');
    await page.waitForFunction(
      (text) => {
        return (
          document.querySelector('#editor-id')?.textContent === 'ancient-t-short-text' &&
          document.querySelector('#field-text')?.value === text &&
          document.querySelector('#submit-btn')?.disabled === false
        );
      },
      FAIL_TEXT,
      { timeout: 20000 }
    );
    await waitForPill(page, '待发布 1 项');
    const headBeforeFail = localHead(ws.repoDir);

    await page.click('#publish-btn');
    await page.waitForFunction(() => document.querySelector('#publish-dialog')?.open === true, null, { timeout: 30000 });
    await waitForToast(page, '发布失败，请查看错误详情');
    await page.waitForFunction(
      () => {
        const pill = document.querySelector('#sync-pill-text');
        return pill && pill.textContent === '待推送 1 个提交';
      },
      null,
      { timeout: 20000 }
    );

    state = await getAdminState(page);
    assert.equal(state.dialogs.publish.open, true);
    assert.equal(state.dialogs.publish.title, '推送到 GitHub 失败（本地已提交）');
    assert.match(state.dialogs.publish.message, /修改已在本地提交/);
    assert.match(state.dialogs.publish.message, /推送到 GitHub 失败/);
    assert.equal(state.dialogs.publish.commit.hidden, false, 'failure dialog should mention the retained local commit');
    assert.ok(state.dialogs.publish.commit.text.includes('本地提交'), 'failure dialog should explain the local commit is retained');
    assert.ok(state.dialogs.publish.commit.text.includes('再次点击「一键 Push 到 GitHub」'), 'failure dialog should explain how to retry');
    assert.equal(state.dialogs.publish.detailHidden, false, 'failure dialog should show the git error detail');
    assert.match(state.dialogs.publish.detail, /fatal:|does not appear to be a git repository|Could not read from remote repository/i);
    assert.equal(state.dialogs.publish.copyDisabled, false, 'copy detail button should be enabled');
    assert.ok(state.dialogs.publish.cardRect.left >= 0 && state.dialogs.publish.cardRect.right <= 1440 + 1, 'failure dialog fits the viewport');
    assert.ok(state.toasts.some((toast) => toast.text.includes('发布失败，请查看错误详情') && toast.className.includes('toast-error')), 'error toast');
    assert.equal(state.sync.pill, '待推送 1 个提交');
    assert.ok(state.sync.meta.includes(`最近提交 ${localHead(ws.repoDir).slice(0, 7)}`), 'sync meta should show the newly created local commit');
    await shot(page, 'admin-publish-error-1440.png');

    // Local commit retained; remote unchanged; retry pushes the retained commit.
    const headAfterFail = localHead(ws.repoDir);
    assert.notEqual(headAfterFail, headBeforeFail, 'failed push must still create the local commit');
    assert.equal(gitOut(['log', '-1', '--format=%s'], ws.repoDir), 'chore: 更新 CS2 道具池');
    assert.equal(gitOut(['rev-parse', 'HEAD^'], ws.repoDir), headBeforeFail);
    assert.equal(remoteMain(ws.remoteDir), headAfterPublish, 'failed push must not change the remote');
    const failStatus = await apiStatus(base);
    assert.equal(failStatus.dirty, 0);
    assert.equal(failStatus.ahead, 1);
    assert.equal(failStatus.lastCommit.hash, headAfterFail);
    assert.equal(failStatus.lastCommit.subject, 'chore: 更新 CS2 道具池');

    await page.click('#publish-dialog-close');
    await page.waitForFunction(() => document.querySelector('#publish-dialog')?.open === false, null, { timeout: 10000 });

    git(['remote', 'set-url', 'origin', ws.remoteDir], ws.repoDir);
    await page.click('#publish-btn');
    await waitForToast(page, '已推送到 GitHub');
    await waitForPill(page, '已同步');
    await page.waitForFunction(() => document.querySelector('#publish-btn')?.disabled === false, null, { timeout: 15000 });
    const headAfterRetry = localHead(ws.repoDir);
    assert.equal(headAfterRetry, headAfterFail, 'retry must push the retained commit without creating another commit');
    assert.equal(remoteMain(ws.remoteDir), headAfterFail);
    assert.equal(remoteTree(ws.remoteDir), localTree(ws.repoDir));
    const remoteAfterRetry = await remoteData(ws.remoteDir);
    assert.equal(remoteAfterRetry.items.length, 20);
    assert.equal(remoteAfterRetry.items.find((item) => item.id === 'ancient-t-short-text').text, FAIL_TEXT, 'remote content should include the edit that triggered the failure');
    const retryStatus = await apiStatus(base);
    assert.equal(retryStatus.dirty, 0);
    assert.equal(retryStatus.ahead, 0);
    assert.equal(retryStatus.lastCommit.hash, headAfterFail);
    await shot(page, 'admin-retry-published-1440.png');

    // The published failure-path edit is also visible on the static site and stays literal.
    {
      const site = await openPage(browser, { viewport: { width: 1440, height: 900 } });
      try {
        await gotoSite(site.page, base);
        await site.page.goto(`${base}/#${new URLSearchParams({ map: 'Ancient', side: 'T', utility: failTarget.utility, throw: failTarget.throwName }).toString()}`, { waitUntil: 'domcontentloaded' });
        await waitForSelection(site.page, { ...failTarget, text: FAIL_TEXT });
        const siteState = await getSiteState(site.page);
        assert.equal(siteState.profileText, FAIL_TEXT);
        assert.equal(siteState.injected.scripts, 0);
        assert.equal(siteState.injected.bold, 0);
        await shot(site.page, 'site-admin-published-edit-1440.png');
        assertCleanBrowserErrors(site.errors, { label: 'site admin-published-edit 1440' });
      } finally {
        await site.context.close();
      }
    }

    await assertNoHorizontalOverflow(page, 'admin end of lifecycle');
    await assertNoSmallText(page, 'admin end of lifecycle');
    // Only the intentional missing fixture image (404 missing.png) and the
    // deliberately broken publish (502 /api/publish) may produce error responses.
    assertCleanBrowserErrors(errors, {
      label: 'admin lifecycle 1440',
      allowMissingImage: true,
      allowHttpErrors: [{ status: 502, path: '/api/publish' }],
    });
    assert.ok(
      errors.bad.some((entry) => entry.status === 502 && entry.url.includes('/api/publish')),
      'the forced publish failure should have produced exactly one 502 response'
    );
    const unexpectedBad = errors.bad.filter(
      (entry) =>
        !(entry.status === 404 && entry.url.includes('missing.png')) &&
        !(entry.status === 502 && entry.url.includes('/api/publish'))
    );
    assert.deepEqual(unexpectedBad, [], `unexpected 4xx/5xx responses: ${JSON.stringify(unexpectedBad)}`);
  } catch (err) {
    console.error('Browser errors at failure:\n', formatErrors(errors));
    throw err;
  } finally {
    await context.close();
  }
});

/* ========================================================================== */
/* C. Mobile 390 admin: list, create, edit, replace image, delete, publish      */
/* ========================================================================== */

test('admin 390x844: mobile list/create/edit/replace/delete/publish with no overflow and in-viewport dialogs', async (t) => {
  const ws = await createTempWorkspace({ fixtures: true, name: 'ui-admin-mobile' });
  const server = await startServer({ docsDir: ws.docsDir, repoDir: ws.repoDir });
  t.after(async () => {
    await server.stop();
    await ws.cleanup();
  });
  const base = server.baseUrl;
  const initialHead = localHead(ws.repoDir);

  const { context, page, errors } = await openPage(browser, { viewport: { width: 390, height: 844 } });
  try {
    await page.goto(`${base}/admin`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await waitForAdminList(page, 20);
    await loadAllThumbnails(page);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(150);

    let state = await getAdminState(page);
    assert.equal(state.viewport.width, 390);
    assert.equal(state.poolCount, '共 20 个 Profile');
    assert.equal(state.rows.length, 20);
    assert.equal(state.groups.length, 7);
    const loadedThumbs = state.rows.filter((row) => row.thumbLoaded && !row.thumbLoaded.hidden && row.thumbLoaded.naturalWidth > 0);
    assert.equal(loadedThumbs.length, 19, 'mobile: 19 thumbnails load, 1 missing falls back');
    assert.equal(state.rows.find((row) => row.id === 'nuke-ct-a-retake-missing-image').fallbackVisible, true);
    assert.equal(state.sync.pill, '已同步');
    assert.equal(state.publish.disabled, false);
    assert.equal(state.publish.label, '一键 Push 到 GitHub');
    assert.equal(state.docScrollWidth, 390, 'admin mobile page must not overflow horizontally');
    assert.equal(state.rows.some((row) => row.rowOverflow), false, 'mobile: no row may overflow horizontally');
    await assertNoHorizontalOverflow(page, 'admin mobile list');
    await assertNoSmallText(page, 'admin mobile list');
    await assertElementsWithinViewport(page, ['.topbar', '.topbar-row', '.topbar-actions', '.syncbar', '.pool-panel', '.pool-head', '.editor-panel'], 'admin mobile list');
    await shot(page, 'admin-mobile-populated-390.png');
    await shot(page, 'admin-mobile-populated-390-full.png', { fullPage: true });

    /* ------------------------- CREATE ON MOBILE ------------------------- */
    await page.click('#new-item-btn');
    await page.waitForFunction(() => document.activeElement?.id === 'field-map', null, { timeout: 10000 });
    await fillEditor(page, { map: MOBILE_MAP, side: 'T', utility: MOBILE_UTILITY, throwName: MOBILE_THROW, text: MOBILE_TEXT });
    await chooseFile(page, '#dropzone', FIXTURE_IMAGES.cardB);
    await waitPreview(page, { stateText: '新图片（待保存）', nameIncludes: 'card-b-blue', naturalWidth: 1200 });
    await scrollToInEditor(page, '#image-preview');
    state = await getAdminState(page);
    assert.equal(state.editor.preview.img.naturalWidth, 1200);
    assert.equal(state.editor.preview.img.naturalHeight, 800);
    assert.ok(state.editor.preview.img.rect.left >= 0 && state.editor.preview.img.rect.right <= 390 + 1, 'mobile preview image must fit the viewport');
    await shot(page, 'admin-mobile-create-preview-390.png');

    await page.click('#submit-btn');
    await waitForToast(page, '道具 Profile 已生成');
    await waitForEditor(page, { mode: 'edit' });
    await waitRows(page, 21);
    state = await getAdminState(page);
    const createdId = state.editor.id;
    assert.match(createdId, /^[0-9a-f-]{36}$/);
    assert.equal(state.editor.map, MOBILE_MAP);
    assert.equal(state.editor.utility, MOBILE_UTILITY);
    assert.equal(state.editor.throwName, MOBILE_THROW);
    assert.equal(state.editor.text, MOBILE_TEXT);
    assert.equal(state.editor.side, 'T');
    assert.match(state.editor.preview.name, /^assets\/images\/uploads\/[0-9a-f-]{36}\.png$/);
    assert.equal(state.poolCount, '共 21 个 Profile');
    await loadRowThumbnail(page, createdId);
    await page.locator(`.pool-row[data-id="${createdId}"]`).scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);
    state = await getAdminState(page);
    const mRow = state.rows.find((row) => row.id === createdId);
    assert.equal(mRow.editing, true);
    assert.equal(mRow.title, MOBILE_UTILITY);
    assert.equal(mRow.rowOverflow, false, 'mobile: long created row must wrap without overflow');
    assert.match(mRow.thumbSrc, /^\/assets\/images\/uploads\/[0-9a-f-]{36}\.png$/);
    assert.equal(mRow.thumbLoaded.naturalWidth, 1200);
    await assertNoHorizontalOverflow(page, 'admin mobile after create');
    await shot(page, 'admin-mobile-created-row-390.png');
    await shot(page, 'admin-mobile-created-390.png', { fullPage: true });

    let items = await apiUtilities(base);
    const mobileItem = items.find((item) => item.id === createdId);
    assert.ok(mobileItem);
    assert.equal(mobileItem.map, MOBILE_MAP);
    assert.equal(mobileItem.utility, MOBILE_UTILITY);
    assert.equal(mobileItem.text, MOBILE_TEXT);
    assert.match(mobileItem.image, /^assets\/images\/uploads\/[0-9a-f-]{36}\.png$/);
    assert.equal((await listUploads(ws.docsDir)).length, 1);

    /* ------------------- EDIT TEXT + REPLACE IMAGE (mobile) ------------------- */
    const mobileEditedText = '移动端编辑后的文字。\n\n第二段：<script>alert("mobile-edit")</script> & <b>bold</b> 🎯';
    await fillAndSubmitEdit(page, { text: mobileEditedText });
    await waitForToast(page, '修改已保存');
    await page.waitForFunction(
      ({ id, text }) => {
        const ta = document.querySelector('#field-text');
        return document.querySelector('#editor-id')?.textContent === id && ta?.value === text && !document.querySelector('#submit-btn')?.disabled;
      },
      { id: createdId, text: mobileEditedText },
      { timeout: 20000 }
    );
    items = await apiUtilities(base);
    assert.equal(items.find((item) => item.id === createdId).text, mobileEditedText);
    assert.equal(items.find((item) => item.id === createdId).image, mobileItem.image, 'text edit keeps the image');

    await chooseFile(page, '#replace-image-btn', FIXTURE_IMAGES.cardC);
    await waitPreview(page, { stateText: '新图片（待保存）', nameIncludes: 'card-c-sage', naturalWidth: 1200 });
    await page.click('#submit-btn');
    await waitForToast(page, '修改已保存');
    await page.waitForFunction(
      () => {
        const name = document.querySelector('#preview-name')?.textContent || '';
        const img = document.querySelector('#preview-img');
        return document.querySelector('#preview-state')?.textContent === '当前图片' && /\.png$/.test(name) && img?.complete && img.naturalWidth === 1200;
      },
      null,
      { timeout: 20000 }
    );
    items = await apiUtilities(base);
    const mobileReplaced = items.find((item) => item.id === createdId);
    assert.notEqual(mobileReplaced.image, mobileItem.image, 'mobile replace should change the image');
    assert.equal(mobileReplaced.text, mobileEditedText);
    let uploads = await listUploads(ws.docsDir);
    assert.deepEqual(uploads, [path.basename(mobileReplaced.image)], 'old mobile upload must be cleaned up');
    assert.equal(await exists(path.join(ws.docsDir, mobileItem.image)), false);
    await assertNoHorizontalOverflow(page, 'admin mobile after replace');

    /* ------------------------- DELETE ON MOBILE ------------------------- */
    await openDeleteDialog(page, createdId);
    state = await getAdminState(page);
    assert.equal(state.dialogs.delete.open, true);
    const dlg = state.dialogs.delete.cardRect;
    assert.ok(dlg.left >= 0 && dlg.right <= 390 + 1, `mobile delete dialog must fit horizontally (${dlg.left}..${dlg.right})`);
    assert.ok(dlg.top >= 0 && dlg.bottom <= 844 + 1, `mobile delete dialog must fit vertically (${dlg.top}..${dlg.bottom})`);
    assert.equal(state.dialogs.delete.targetTitle, MOBILE_UTILITY);
    await shot(page, 'admin-mobile-delete-dialog-390.png');
    await page.click('#delete-cancel-btn');
    await page.waitForFunction(() => document.querySelector('#delete-dialog')?.open === false, null, { timeout: 10000 });
    await page.waitForFunction((id) => Boolean(document.querySelector(`.pool-row[data-id="${id}"]`)), createdId, { timeout: 10000 });
    await openDeleteDialog(page, createdId);
    await page.click('#delete-confirm-btn');
    await waitForToast(page, '已删除');
    await waitRows(page, 20);
    await waitForEditor(page, { mode: 'create' });
    items = await apiUtilities(base);
    assert.equal(items.length, 20);
    assert.equal(items.some((item) => item.id === createdId), false);
    uploads = await listUploads(ws.docsDir);
    assert.deepEqual(uploads, []);
    await waitForPill(page, '待发布 1 项');

    /* ------------------------- PUBLISH ON MOBILE ------------------------- */
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(150);
    await page.click('#publish-btn');
    await waitForToast(page, '已推送到 GitHub');
    await waitForPill(page, '已同步');
    await page.waitForFunction(() => document.querySelector('#publish-btn')?.disabled === false, null, { timeout: 15000 });
    const headAfterPublish = localHead(ws.repoDir);
    assert.notEqual(headAfterPublish, initialHead);
    assert.equal(remoteMain(ws.remoteDir), headAfterPublish);
    assert.equal(remoteTree(ws.remoteDir), localTree(ws.repoDir));
    const remoteAfter = await remoteData(ws.remoteDir);
    assert.equal(remoteAfter.items.length, 20);
    assert.equal(remoteAfter.items.some((item) => item.id === createdId), false);
    const status = await apiStatus(base);
    assert.equal(status.dirty, 0);
    assert.equal(status.ahead, 0);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(150);
    await shot(page, 'admin-mobile-published-390.png');
    state = await getAdminState(page);
    assert.equal(state.sync.pill, '已同步');
    assert.ok(state.sync.meta.includes(`最近提交 ${headAfterPublish.slice(0, 7)}`));
    await assertNoHorizontalOverflow(page, 'admin mobile end');
    await assertNoSmallText(page, 'admin mobile end');
    await assertElementsWithinViewport(page, ['.topbar', '.topbar-row', '.topbar-actions', '.syncbar', '.pool-panel', '.editor-panel', '.brand'], 'admin mobile end');

    assertCleanBrowserErrors(errors, { label: 'admin mobile 390', allowMissingImage: true });
    const unexpectedBad = errors.bad.filter((entry) => !(entry.status === 404 && entry.url.includes('missing.png')));
    assert.deepEqual(unexpectedBad, [], `unexpected 4xx/5xx responses: ${JSON.stringify(unexpectedBad)}`);
  } catch (err) {
    console.error('Browser errors at failure:\n', formatErrors(errors));
    throw err;
  } finally {
    await context.close();
  }
});

/* ========================================================================== */
/* D. Empty pool admin: empty state, validation, invalid uploads, first item,  */
/*    duplicate error                                                          */
/* ========================================================================== */

test('admin empty pool: clean empty state, client validation, rejected uploads, first item from empty, duplicate 409 error', async (t) => {
  const ws = await createTempWorkspace({ fixtures: false, name: 'ui-admin-empty' });
  const server = await startServer({ docsDir: ws.docsDir, repoDir: ws.repoDir });
  t.after(async () => {
    await server.stop();
    await ws.cleanup();
  });
  const base = server.baseUrl;

  // --- 390 empty state screenshot (same empty workspace, read-only) ---
  {
    const mobile = await openPage(browser, { viewport: { width: 390, height: 844 } });
    try {
      await mobile.page.goto(`${base}/admin`, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await waitForAdminList(mobile.page, 0);
      const emptyState = await getAdminState(mobile.page);
      assert.equal(emptyState.state.emptyHidden, false);
      assert.match(emptyState.state.emptyText, /道具池还是空的/);
      assert.match(emptyState.state.emptyText, /新增第一个道具/);
      assert.equal(emptyState.poolCount, '共 0 个 Profile');
      assert.equal(emptyState.rows.length, 0);
      await assertNoHorizontalOverflow(mobile.page, 'admin empty 390');
      await assertNoSmallText(mobile.page, 'admin empty 390');
      await shot(mobile.page, 'admin-empty-390.png');
      assertCleanBrowserErrors(mobile.errors, { label: 'admin empty 390' });
    } finally {
      await mobile.context.close();
    }
  }

  const { context, page, errors } = await openPage(browser, { viewport: { width: 1440, height: 900 } });
  try {
    await page.goto(`${base}/admin`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await waitForAdminList(page, 0);

    let state = await getAdminState(page);
    assert.equal(state.poolCount, '共 0 个 Profile');
    assert.equal(state.rows.length, 0);
    assert.equal(state.state.emptyHidden, false, 'empty state must be visible');
    assert.match(state.state.emptyText, /道具池还是空的/);
    assert.match(state.state.emptyText, /新增第一个道具/);
    assert.equal(state.state.groupsHidden, true, 'no groups container in the empty state');
    assert.equal(state.state.errorHidden, true, 'empty pool is not an error');
    assert.equal(state.sync.pill, '已同步');
    assert.equal(state.publish.disabled, false);
    assert.equal(state.editor.title, '新增道具');
    assert.equal(state.editor.cancelHidden, true);
    assert.equal(state.editor.map, '');
    assert.equal(state.editor.preview.hidden, true);
    await assertNoHorizontalOverflow(page, 'admin empty 1440');
    await assertNoSmallText(page, 'admin empty 1440');
    await assertElementsWithinViewport(page, ['.topbar', '.pool-panel', '.editor-panel', '.pool-empty', '#empty-new-btn'], 'admin empty 1440');
    await shot(page, 'admin-empty-1440.png');

    /* ------------------------ CLIENT VALIDATION ------------------------ */
    await page.click('#empty-new-btn');
    await page.waitForFunction(() => document.activeElement?.id === 'field-map', null, { timeout: 10000 });
    await page.click('#submit-btn');
    await page.waitForFunction(() => document.querySelector('#form-banner')?.hidden === false, null, { timeout: 10000 });
    state = await getAdminState(page);
    assert.equal(state.editor.formBanner.text, '请检查标红的字段后再保存。');
    assert.equal(state.editor.errors.map.hidden, false);
    assert.equal(state.editor.errors.map.text, '请填写地图');
    assert.equal(state.editor.errors.utility.hidden, false);
    assert.equal(state.editor.errors.utility.text, '请填写道具名');
    assert.equal(state.editor.errors.throwName.hidden, false);
    assert.equal(state.editor.errors.throwName.text, '请填写丢法名');
    assert.equal(state.editor.errors.text.hidden, false);
    assert.equal(state.editor.errors.text.text, '请填写文字补充');
    assert.equal(state.editor.errors.imageDataUrl.hidden, false);
    assert.equal(state.editor.errors.imageDataUrl.text, '请选择一张图片作为示意图');
    assert.equal(state.editor.errors.side.hidden, true, 'side defaults to CT and should not be marked invalid');
    assert.equal(state.focusedId, 'field-map', 'focus should move to the first invalid field');
    assert.equal(state.rows.length, 0);
    assert.equal((await apiUtilities(base)).length, 0);
    await shot(page, 'admin-empty-validation-1440.png');

    /* ---------------------- REJECTED IMAGE UPLOADS ---------------------- */
    // 1) SVG is rejected client-side before it can be uploaded.
    await chooseFile(page, '#dropzone', INVALID_FILES.svg);
    await page.waitForFunction(
      () => {
        const el = document.querySelector('#err-imageDataUrl');
        return el && !el.hidden && el.textContent.includes('不支持 SVG 图片');
      },
      null,
      { timeout: 10000 }
    );
    state = await getAdminState(page);
    assert.equal(state.editor.errors.imageDataUrl.text, '不支持 SVG 图片，请选择 PNG / JPEG / WebP / GIF / AVIF 图片。');
    assert.equal(state.editor.preview.hidden, true, 'SVG must not produce a preview');
    assert.equal(await exists(ws.uploadsDir), false, 'client rejection must not upload anything');
    assert.equal(state.editor.formBanner.hidden, true, 'choosing a new file clears the banner');

    // 2) 0-byte file is rejected client-side.
    await chooseFile(page, '#dropzone', INVALID_FILES.emptyPng);
    await page.waitForFunction(
      () => {
        const el = document.querySelector('#err-imageDataUrl');
        return el && !el.hidden && el.textContent.includes('图片文件为空或无法读取');
      },
      null,
      { timeout: 10000 }
    );
    state = await getAdminState(page);
    assert.equal(state.editor.preview.hidden, true, 'empty file must not produce a preview');

    // 3) fake-text.png passes the client check (png, 171 B) but is rejected by the server on submit.
    await chooseFile(page, '#dropzone', INVALID_FILES.fakeTextPng);
    await waitPreview(page, { stateText: '新图片（待保存）', nameIncludes: 'fake-text.png' });
    await page.waitForFunction(() => document.querySelector('#preview-fallback')?.hidden === false, null, { timeout: 10000 });
    state = await getAdminState(page);
    assert.equal(state.editor.preview.fallbackHidden, false, 'the fake image should show the preview fallback');
    assert.equal(state.editor.preview.fallbackTitle, '图片预览加载失败');
    await shot(page, 'admin-empty-fake-preview-1440.png');

    await fillEditor(page, { map: 'Mirage', side: 'CT', utility: EMPTY_UTILITY, throwName: EMPTY_THROW, text: EMPTY_TEXT });
    await page.click('#submit-btn');
    await page.waitForFunction(
      () => {
        const banner = document.querySelector('#form-banner');
        return banner && !banner.hidden && banner.textContent.includes('无法识别图片内容');
      },
      null,
      { timeout: 20000 }
    );
    state = await getAdminState(page);
    assert.match(state.editor.formBanner.text, /无法识别图片内容/);
    assert.equal(state.editor.errors.imageDataUrl.hidden, false);
    assert.match(state.editor.errors.imageDataUrl.text, /无法识别图片内容/);
    assert.equal(state.rows.length, 0, 'server-rejected upload must not create a row');
    assert.equal((await apiUtilities(base)).length, 0, 'server-rejected upload must not create an item');
    assert.deepEqual(await listUploads(ws.docsDir), [], 'server-rejected upload must not write an upload file');
    // typed values are preserved after an error
    assert.equal(state.editor.map, 'Mirage');
    assert.equal(state.editor.utility, EMPTY_UTILITY);
    assert.equal(state.editor.throwName, EMPTY_THROW);
    assert.equal(state.editor.text, EMPTY_TEXT);
    assert.equal(state.editor.preview.state, '新图片（待保存）', 'pending image should be kept after a failed submit');
    await shot(page, 'admin-empty-invalid-upload-1440.png');

    /* ---------------------- FIRST ITEM FROM EMPTY POOL ---------------------- */
    await page.click('#remove-image-btn');
    await page.waitForFunction(() => document.querySelector('#image-preview')?.hidden === true, null, { timeout: 10000 });
    await chooseFile(page, '#dropzone', FIXTURE_IMAGES.cardA);
    await waitPreview(page, { stateText: '新图片（待保存）', nameIncludes: 'card-a-orange', naturalWidth: 1200 });
    await page.click('#submit-btn');
    await waitForToast(page, '道具 Profile 已生成');
    await waitForEditor(page, { mode: 'edit' });
    await waitRows(page, 1);
    await waitPreview(page, { stateText: '当前图片' });
    await page.waitForFunction(() => /待发布/.test(document.querySelector('#sync-pill-text')?.textContent || ''), null, { timeout: 15000 });

    state = await getAdminState(page);
    const firstId = state.editor.id;
    assert.match(firstId, /^[0-9a-f-]{36}$/);
    assert.equal(state.editor.title, '编辑道具');
    assert.equal(state.editor.map, 'Mirage');
    assert.equal(state.editor.side, 'CT');
    assert.equal(state.editor.utility, EMPTY_UTILITY);
    assert.equal(state.editor.throwName, EMPTY_THROW);
    assert.equal(state.editor.text, EMPTY_TEXT);
    assert.equal(state.poolCount, '共 1 个 Profile');
    assert.equal(state.state.emptyHidden, true, 'empty state hides once the first item exists');
    assert.equal(state.state.groupsHidden, false);
    assert.equal(state.groups.length, 1);
    assert.equal(state.groups[0].map, 'Mirage');
    assert.equal(state.groups[0].rows, 1);
    assert.equal(state.groups[0].counts, 'CT 1');
    assert.equal(state.rows[0].id, firstId);
    assert.equal(state.rows[0].editing, true);
    assert.equal(state.rows[0].title, EMPTY_UTILITY);
    assert.match(state.editor.preview.name, /^assets\/images\/uploads\/[0-9a-f-]{36}\.png$/);

    let items = await apiUtilities(base);
    assert.equal(items.length, 1);
    const firstItem = items[0];
    assert.equal(firstItem.id, firstId);
    assert.equal(firstItem.map, 'Mirage');
    assert.equal(firstItem.side, 'CT');
    assert.equal(firstItem.utility, EMPTY_UTILITY);
    assert.equal(firstItem.throwName, EMPTY_THROW);
    assert.equal(firstItem.text, EMPTY_TEXT);
    assert.match(firstItem.image, /^assets\/images\/uploads\/[0-9a-f-]{36}\.png$/);
    assert.equal(firstItem.createdAt, firstItem.updatedAt);
    let uploads = await listUploads(ws.docsDir);
    assert.deepEqual(uploads, [path.basename(firstItem.image)]);
    assert.ok((await fsp.readFile(path.join(ws.docsDir, firstItem.image))).equals(await fsp.readFile(FIXTURE_IMAGES.cardA)));
    const statusAfterFirst = await apiStatus(base);
    assert.equal(state.sync.pill, pillFor(statusAfterFirst));
    assert.ok(statusAfterFirst.dirty >= 2);
    await shot(page, 'admin-empty-created-1440.png');

    /* -------------------- DUPLICATE 409 ERROR HANDLING -------------------- */
    await page.click('#new-item-btn');
    await waitForEditor(page, { mode: 'create' });
    await fillEditor(page, { map: 'Mirage', side: 'CT', utility: EMPTY_UTILITY, throwName: EMPTY_THROW, text: '重复条目：应当被拒绝。' });
    await chooseFile(page, '#dropzone', FIXTURE_IMAGES.cardA);
    await waitPreview(page, { stateText: '新图片（待保存）', nameIncludes: 'card-a-orange', naturalWidth: 1200 });
    await page.click('#submit-btn');
    await page.waitForFunction(
      () => {
        const banner = document.querySelector('#form-banner');
        return banner && !banner.hidden && banner.textContent.includes('已存在相同的道具 Profile');
      },
      null,
      { timeout: 20000 }
    );
    state = await getAdminState(page);
    assert.match(state.editor.formBanner.text, /已存在相同的道具 Profile/);
    assert.match(state.editor.formBanner.text, /Mirage \/ CT \/ 空池第一条 \/ 空池丢法/);
    assert.equal(state.editor.errors.utility.hidden, false);
    assert.equal(state.editor.errors.throwName.hidden, false);
    assert.equal(state.editor.errors.utility.text, '相同地图与阵营下已存在相同的「道具名 + 丢法名」组合');
    assert.equal(state.editor.errors.throwName.text, '相同地图与阵营下已存在相同的「道具名 + 丢法名」组合');
    assert.equal(state.rows.length, 1, 'duplicate must not add a row');
    assert.equal((await apiUtilities(base)).length, 1, 'duplicate must not add an item');
    assert.deepEqual(await listUploads(ws.docsDir), [path.basename(firstItem.image)], 'rejected duplicate must not leave an upload behind');
    assert.equal(state.editor.text, '重复条目：应当被拒绝。', 'typed values are preserved after a duplicate error');
    assert.equal(state.editor.preview.state, '新图片（待保存）', 'pending image is preserved after a duplicate error');
    await assertNoHorizontalOverflow(page, 'admin empty duplicate');
    await shot(page, 'admin-empty-duplicate-1440.png');

    /* --------------------------- NO-ORPHAN CHECK --------------------------- */
    assert.equal(await exists(path.join(ws.docsDir, firstItem.image)), true);
    await assertNoHorizontalOverflow(page, 'admin empty end');
    await assertNoSmallText(page, 'admin empty end');
    // The rejected fake upload (400) and the duplicate create (409) are
    // intentional error paths handled by the UI; no other error responses.
    assertCleanBrowserErrors(errors, {
      label: 'admin empty 1440',
      allowHttpErrors: [
        { status: 400, path: '/api/utilities' },
        { status: 409, path: '/api/utilities' },
      ],
    });
    assert.ok(errors.bad.some((entry) => entry.status === 400 && entry.url.includes('/api/utilities')), 'fake PNG should be rejected with 400');
    assert.ok(errors.bad.some((entry) => entry.status === 409 && entry.url.includes('/api/utilities')), 'duplicate should be rejected with 409');
    const unexpectedEmptyBad = errors.bad.filter(
      (entry) =>
        !(entry.status === 400 && entry.url.includes('/api/utilities')) &&
        !(entry.status === 409 && entry.url.includes('/api/utilities'))
    );
    assert.deepEqual(unexpectedEmptyBad, [], `unexpected error responses: ${JSON.stringify(unexpectedEmptyBad)}`);
  } catch (err) {
    console.error('Browser errors at failure:\n', formatErrors(errors));
    throw err;
  } finally {
    await context.close();
  }
});
