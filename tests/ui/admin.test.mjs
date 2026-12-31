/**
 * Admin UI browser acceptance tests (real Chrome via playwright-core) — multi-image iteration.
 *
 * Covers: pool list/group/thumbnails (first image + "N 张图"), multi-image
 * uploader (multi-select, add button, remove existing/pending, previews,
 * count "N / 12 张", fallbacks), create -> edit reset (existing vs pending),
 * keepImages + imageDataUrls save, per-file / total validation, at least 1,
 * delete (uploads removed), publish/clean/failure/retry, mobile, empty pool,
 * drag & drop, duplicate 409, console/error hygiene, no small text/overflow.
 *
 * Run: npm run test:ui  (or node --test tests/ui/admin.test.mjs)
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
  selectItem,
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
  chooseFiles,
  dropFiles,
  fillEditor,
  openDeleteDialog,
} from './ui-helpers.mjs';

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
const remoteData = async (remoteDir) => JSON.parse(gitOut(['--git-dir', remoteDir, 'show', 'main:docs/data/utilities.json'], REPO_ROOT));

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
  await page.waitForFunction((n) => document.querySelector('#pool-count')?.textContent === `共 ${n} 个 Profile`, count, { timeout: 10000 });
}

/** Wait until #image-cards has `count` cards (optionally matching kinds/states) and their images settled. */
async function waitCards(page, count, { kinds = null, stateTexts = null, loaded = true } = {}) {
  await page.waitForFunction(
    ({ count, kinds, stateTexts, loaded }) => {
      const cards = [...document.querySelectorAll('#image-cards > .image-card')];
      if (cards.length !== count) return false;
      if (kinds && JSON.stringify(cards.map((card) => card.dataset.kind)) !== JSON.stringify(kinds)) return false;
      if (stateTexts && JSON.stringify(cards.map((card) => card.querySelector('.image-card-state')?.textContent)) !== JSON.stringify(stateTexts)) return false;
      return cards.every((card) => {
        const img = card.querySelector('.image-card-img');
        if (!img) return true;
        if (!loaded) return true;
        return img.complete;
      });
    },
    { count, kinds, stateTexts, loaded },
    { timeout: 20000 }
  );
}

async function scrollTo(page, selector) {
  await page.evaluate((sel) => {
    const target = document.querySelector(sel);
    if (target) target.scrollIntoView({ block: 'center' });
  }, selector);
  await page.waitForTimeout(180);
}

async function scrollEditorTop(page) {
  await page.evaluate(() => {
    const panel = document.querySelector('#editor-panel');
    if (panel) panel.scrollTop = 0;
    window.scrollTo(0, 0);
  });
  await page.waitForTimeout(120);
}

async function fillAndSubmitEdit(page, { map, side, utility, throwName, text }) {
  if (map !== undefined) await page.fill('#field-map', map);
  if (utility !== undefined) await page.fill('#field-utility', utility);
  if (throwName !== undefined) await page.fill('#field-throwName', throwName);
  if (text !== undefined) await page.fill('#field-text', text);
  if (side !== undefined) await page.click(side === 'T' ? '#side-t' : '#side-ct');
  await page.click('#submit-btn');
}

const NEW_MAP = '測試地圖 QA Multi Image 用来验证多图与长名称换行 🎯';
const NEW_UTILITY = '多图道具（超长中文名称：用于验收多图上传与站点画廊）Multi Image Utility With A Long English Name 🎯';
const NEW_THROW = '多图丢法 <b>标签</b> & "引号" 🎯';
const NEW_TEXT = [
  '第一段：通过管理后台真实表单创建的多图 Profile 长文本。包含中文、English words、日本語、emoji 🔥🧪 与特殊字符 & < > " \'。',
  '',
  '第二段：HTML 注入尝试必须原样显示：<script>alert("admin-xss")</script>、<b>加粗</b>、<img src=x onerror=alert(1)> 与 &amp;。',
  '',
  '第三段：长 URL https://example.test/csutility/admin/very/long/path/with/many/segments/?alpha=1234567890&beta=abcdefghijklmnopqrstuvwxyz&gamma=admin-fixture-token-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
  `长连续 token：${'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'.repeat(2)}`,
  '',
  '结尾标记 END-OF-ADMIN-TEXT。',
].join('\n');
const EDITED_UTILITY = '编辑后的多图道具 Edited Multi';
const EDITED_THROW = '编辑后的多图丢法 🎯';
const EDITED_TEXT = '编辑后的文字。\n\n第二段：<script>alert("edit")</script> & <b>bold</b> 🎯';
const FAIL_TEXT = '编辑后触发发布失败的文字。\n\n第二段：<script>alert("fail")</script> & <b>bold</b> 🎯';
const MOBILE_MAP = 'Mobile 多图地图';
const MOBILE_UTILITY = '移动端多图道具 Mobile Multi';
const MOBILE_THROW = '移动端多图丢法 🎯';
const MOBILE_TEXT = '移动端第一段：多图上传与删除。\n\n结尾 END-OF-MOBILE-TEXT。';

/* ========================================================================== */
/* A. Read-only 1440: list, grouping, thumbnails, status, empty image manager   */
/* ========================================================================== */

test('admin 1440: list loads 20 fixtures, grouping/thumbnails/status, new multi-image manager defaults', async (t) => {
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

    assert.equal(state.poolCount, '共 20 个 Profile');
    assert.equal(state.rows.length, 20);
    assert.equal(state.groups.length, 7);
    const expectedOrder = [...new Set(items.map((item) => item.map))];
    assert.deepEqual(state.groups.map((group) => group.map), expectedOrder);
    for (const group of state.groups) {
      const groupItems = items.filter((item) => item.map === group.map);
      const ct = groupItems.filter((item) => item.side === 'CT').length;
      const tt = groupItems.filter((item) => item.side === 'T').length;
      assert.equal(group.rows, groupItems.length);
      assert.equal(group.counts, [ct > 0 ? `CT ${ct}` : null, tt > 0 ? `T ${tt}` : null].filter(Boolean).join(' '));
    }
    // legacy fixtures are single-image: 19 thumbs load, 1 fallback, no "N 张图" badge
    const loadedThumbs = state.rows.filter((row) => row.thumbLoaded && !row.thumbLoaded.hidden && row.thumbLoaded.naturalWidth > 0);
    assert.equal(loadedThumbs.length, 19, '19 fixture thumbnails load; 1 missing falls back');
    assert.equal(state.rows.find((row) => row.id === 'nuke-ct-a-retake-missing-image').fallbackVisible, true);
    assert.equal(state.rows.some((row) => row.imageCountText !== null), false, 'single-image legacy rows show no multi-image badge');
    assert.equal(state.rows.some((row) => row.rowOverflow || row.titleOverflow), false);

    // status header
    assert.equal(state.sync.pill, '已同步');
    assert.ok(state.sync.meta.includes('分支 main'));
    assert.ok(state.sync.meta.includes(`最近提交 ${initialStatus.lastCommit.shortHash}`));
    assert.equal(state.sync.liveLinkHref, TEST_PAGES_URL);
    assert.equal(state.publish.disabled, false);
    assert.equal(state.publish.label, '一键 Push 到 GitHub');

    // new multi-image manager defaults
    assert.equal(state.editor.title, '新增道具');
    assert.equal(state.editor.cancelHidden, true);
    assert.equal(state.editor.errors.imageDataUrls.hidden, true);
    const mgr = state.editor.imageManager;
    assert.equal(mgr.present, true);
    assert.equal(mgr.count, '0 / 12 张');
    assert.match(mgr.countClass, /is-zero/);
    assert.equal(mgr.addLabel, '添加图片');
    assert.equal(mgr.addDisabled, false);
    assert.equal(mgr.cardsHidden, true, 'empty card list hidden when no images');
    assert.equal(mgr.cards.length, 0);
    assert.equal(mgr.dropzoneHasImage, false);
    assert.match(mgr.note ?? state.editor.imageModeNote, /至少 1 张，最多 12 张/);
    assert.match(state.editor.imageModeNote, /单张 ≤ 12 MB/);
    assert.match(state.editor.imageModeNote, /单次新增合计 ≤ 64 MB/);

    assert.ok(state.panelRects.pool.right <= state.panelRects.editor.left + 1);
    assert.equal(state.docScrollWidth, 1440);
    await assertNoHorizontalOverflow(page, 'admin list 1440');
    await assertNoSmallText(page, 'admin list 1440');
    await assertElementsWithinViewport(page, ['.topbar', '.brand', '.topbar-actions', '.syncbar', '.pool-panel', '.pool-head', '.editor-panel', '.editor-head', '#image-manager'], 'admin list 1440');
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
/* B. 1440 lifecycle: multi-select create -> edit -> replace -> delete -> publish */
/* ========================================================================== */

test('admin 1440: multi-image create (multi-select/add/remove), edit keeps images, replace via remove+add, delete cleans all uploads, publish/clean/failure/retry', async (t) => {
  const ws = await createTempWorkspace({ fixtures: true, name: 'ui-admin-lifecycle' });
  const server = await startServer({ docsDir: ws.docsDir, repoDir: ws.repoDir });
  t.after(async () => {
    await server.stop();
    await ws.cleanup();
  });
  const base = server.baseUrl;
  const initialHead = localHead(ws.repoDir);
  assert.ok(Array.from(NEW_UTILITY).length <= 120 && Array.from(NEW_THROW).length <= 120 && Array.from(NEW_MAP).length <= 80);

  const { context, page, errors } = await openPage(browser, { viewport: { width: 1440, height: 900 } });
  try {
    await page.goto(`${base}/admin`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await waitForAdminList(page, 20);

    /* ------------------------- CREATE (3 selected, 1 removed) ------------------------- */
    await page.click('#new-item-btn');
    await page.waitForFunction(() => document.activeElement?.id === 'field-map', null, { timeout: 10000 });
    await fillEditor(page, { map: NEW_MAP, side: 'T', utility: NEW_UTILITY, throwName: NEW_THROW, text: NEW_TEXT });

    // multi-select through the real dropzone file chooser (AVIF + PNG)
    await chooseFiles(page, '#dropzone', [FIXTURE_IMAGES.avif, FIXTURE_IMAGES.cardA]);
    await waitCards(page, 2, { kinds: ['pending', 'pending'], stateTexts: ['新图片（待保存）', '新图片（待保存）'] });
    let state = await getAdminState(page);
    assert.equal(state.editor.imageManager.count, '2 / 12 张');
    assert.equal(state.editor.imageManager.addLabel, '继续添加');
    assert.equal(state.editor.imageManager.cardsHidden, false);
    assert.equal(state.editor.imageManager.dropzoneHasImage, true);
    let cards = state.editor.imageManager.cards;
    assert.equal(cards[0].kind, 'pending');
    assert.equal(cards[0].index, 0);
    assert.equal(cards[0].name, 'avif-sample.avif');
    assert.match(cards[0].meta, /第 1 张 · avif-sample\.avif/);
    assert.equal(cards[0].img.naturalWidth, 640);
    assert.equal(cards[0].img.naturalHeight, 400);
    assert.equal(cards[0].img.hidden, false);
    assert.equal(cards[0].fallback.hidden, true);
    assert.match(cards[0].remove.ariaLabel, /移除第 1 张新图片（待保存）：avif-sample\.avif/);
    assert.equal(cards[1].name, 'card-a-orange-1200x800.png');
    assert.equal(cards[1].img.naturalWidth, 1200);
    assert.equal(cards[1].img.naturalHeight, 800);
    assert.equal(cards[1].remove.ariaLabel.includes('移除第 2 张新图片（待保存）'), true);

    // add a third image through the add button (single file)
    await chooseFile(page, '#add-images-btn', FIXTURE_IMAGES.cardB);
    await waitCards(page, 3, { kinds: ['pending', 'pending', 'pending'] });
    state = await getAdminState(page);
    cards = state.editor.imageManager.cards;
    assert.equal(state.editor.imageManager.count, '3 / 12 张');
    assert.equal(cards[2].name, 'card-b-blue-1200x800.png');
    assert.equal(cards[2].img.naturalWidth, 1200);
    assert.match(cards[2].meta, /第 3 张/);

    // remove the middle pending card (index 1)
    await page.locator('#image-cards .image-card[data-kind="pending"][data-index="1"] .image-card-remove').click();
    await waitCards(page, 2, { kinds: ['pending', 'pending'] });
    state = await getAdminState(page);
    cards = state.editor.imageManager.cards;
    assert.equal(state.editor.imageManager.count, '2 / 12 张');
    assert.equal(cards[0].name, 'avif-sample.avif', 'card 0 unchanged after removing middle card');
    assert.equal(cards[1].name, 'card-b-blue-1200x800.png', 'card 2 shifts to index 1');
    assert.match(cards[1].meta, /第 2 张 · card-b-blue/);
    assert.equal(await exists(ws.uploadsDir), false, 'removing pending cards writes nothing to disk (before save)');

    await scrollTo(page, '#image-manager');
    await shot(page, 'admin-create-images-1440.png');

    // save (POST: imageDataUrls [avif, png])
    await page.click('#submit-btn');
    await waitForToast(page, '道具 Profile 已生成');
    await waitForEditor(page, { mode: 'edit' });
    await waitRows(page, 21);
    await waitCards(page, 2, { kinds: ['existing', 'existing'], stateTexts: ['当前图片', '当前图片'] });
    await page.waitForFunction(() => /待发布/.test(document.querySelector('#sync-pill-text')?.textContent || ''), null, { timeout: 15000 });
    state = await getAdminState(page);
    const createdId = state.editor.id;
    assert.match(createdId, /^[0-9a-f-]{36}$/);
    cards = state.editor.imageManager.cards;
    assert.equal(state.editor.imageManager.count, '2 / 12 张');
    assert.equal(state.editor.imageManager.addLabel, '继续添加');
    assert.match(cards[0].path, /^assets\/images\/uploads\/[0-9a-f-]{36}\.avif$/);
    assert.match(cards[1].path, /^assets\/images\/uploads\/[0-9a-f-]{36}\.png$/);
    assert.equal(cards[0].img.naturalWidth, 640);
    assert.equal(cards[1].img.naturalWidth, 1200);
    assert.equal(cards[0].fallback.hidden, true);
    assert.equal(state.editor.text, NEW_TEXT);
    assert.equal(state.editor.side, 'T');
    assert.equal(state.poolCount, '共 21 个 Profile');
    const createdRow = state.rows.find((row) => row.id === createdId);
    assert.equal(createdRow.editing, true);
    assert.equal(createdRow.title, NEW_UTILITY);
    assert.equal(createdRow.imageCountText, '2 张图', 'row meta shows the multi-image badge');
    assert.ok(createdRow.meta.includes('2 张图'));
    assert.equal(state.toasts.some((toast) => toast.text.includes('道具 Profile 已生成')), true);

    const statusAfterCreate = await apiStatus(base);
    assert.equal(state.sync.pill, pillFor(statusAfterCreate));
    assert.ok(statusAfterCreate.dirty >= 2);
    assert.equal(state.sync.meta.includes(initialHead.slice(0, 7)), true, 'create does not commit');

    await loadRowThumbnail(page, createdId);
    const rowThumb = (await getAdminState(page)).rows.find((row) => row.id === createdId);
    assert.match(rowThumb.thumbSrc, /^\/assets\/images\/uploads\/[0-9a-f-]{36}\.avif$/, 'list thumbnail uses the FIRST image');
    assert.equal(rowThumb.thumbLoaded.naturalWidth, 640);

    let items = await apiUtilities(base);
    assert.equal(items.length, 21);
    const createdItem = items.find((item) => item.id === createdId);
    assert.equal(createdItem.images.length, 2);
    assert.match(createdItem.images[0], /\.avif$/);
    assert.match(createdItem.images[1], /\.png$/);
    assert.equal('image' in createdItem, false, 'API item canonical (images only)');
    assert.deepEqual(createdItem.images, [cards[0].path, cards[1].path]);
    assert.equal(createdItem.text, NEW_TEXT);
    assert.equal(createdItem.createdAt, createdItem.updatedAt);
    let uploads = await listUploads(ws.docsDir);
    assert.deepEqual(uploads, [path.basename(createdItem.images[0]), path.basename(createdItem.images[1])].sort());
    assert.ok((await fsp.readFile(path.join(ws.docsDir, createdItem.images[0]))).equals(await fsp.readFile(FIXTURE_IMAGES.avif)));
    assert.ok((await fsp.readFile(path.join(ws.docsDir, createdItem.images[1]))).equals(await fsp.readFile(FIXTURE_IMAGES.cardB)));

    // static site: 2-card gallery with the admin-created item
    {
      const site = await openPage(browser, { viewport: { width: 1440, height: 900 } });
      try {
        await gotoSite(site.page, base);
        const navMapTexts = await site.page.locator('.tree-row[data-kind="map"] .tree-label').allTextContents();
        assert.ok(navMapTexts.includes(NEW_MAP), 'custom map appears in the site tree');
        await selectItem(site.page, base, createdItem);
        const siteState = await getSiteState(site.page);
        assert.equal(siteState.profileText, NEW_TEXT);
        assert.equal(siteState.gallery.imageCount, 2);
        assert.equal(siteState.gallery.validCount, 2);
        assert.equal(siteState.gallery.cards.length, 2);
        assert.equal(siteState.gallery.cards[0].image.naturalWidth, 640);
        assert.equal(siteState.gallery.cards[1].image.naturalWidth, 1200);
        assert.ok(siteState.gallery.cards[1].cardRect.top >= siteState.gallery.cards[0].cardRect.bottom + 21, 'two cards stacked with 22px gap');
        assert.equal(siteState.gallery.cards[0].button.ariaLabel, `查看大图（第 1 张，共 2 张）：${NEW_UTILITY} · ${NEW_THROW}`);
        assert.equal(siteState.injected.scripts, 0);
        await assertNoHorizontalOverflow(site.page, 'site admin-created');
        await site.page.evaluate(() => document.querySelector('.image-gallery')?.scrollIntoView({ block: 'start' }));
        await site.page.waitForTimeout(160);
        await shot(site.page, 'site-admin-created-1440.png');
        assertCleanBrowserErrors(site.errors, { label: 'site admin-created' });
      } finally {
        await site.context.close();
      }
    }

    /* ------------------------- EDIT keywords + text (images kept) ------------------------- */
    await scrollEditorTop(page);
    await fillAndSubmitEdit(page, { map: 'Inferno', side: 'CT', utility: EDITED_UTILITY, throwName: EDITED_THROW, text: EDITED_TEXT });
    await waitForToast(page, '修改已保存');
    await page.waitForFunction(({ id, title }) => document.querySelector(`.pool-row[data-id="${id}"] .row-title`)?.textContent === title, { id: createdId, title: EDITED_UTILITY }, { timeout: 20000 });
    await page.waitForFunction(() => document.querySelector('#editor-id')?.textContent !== '' && document.querySelector('#editor-title')?.textContent === '编辑道具', null, { timeout: 10000 });
    await waitCards(page, 2, { kinds: ['existing', 'existing'] });
    state = await getAdminState(page);
    assert.equal(state.editor.id, createdId);
    assert.equal(state.editor.map, 'Inferno');
    assert.equal(state.editor.side, 'CT');
    assert.equal(state.editor.utility, EDITED_UTILITY);
    assert.equal(state.editor.throwName, EDITED_THROW);
    assert.equal(state.editor.text, EDITED_TEXT);
    assert.equal(state.editor.imageManager.count, '2 / 12 张');
    assert.deepEqual(state.editor.imageManager.cards.map((card) => card.path), createdItem.images, 'keyword/text edit keeps existing images in order');
    assert.equal(state.editor.imageManager.cards[0].img.naturalWidth, 640);
    assert.equal(state.rows.find((row) => row.id === createdId).imageCountText, '2 张图');
    assert.equal(state.groups.find((group) => group.map === 'Inferno').rows, 4);
    assert.equal(state.editor.formBanner.hidden, true);

    items = await apiUtilities(base);
    const editedItem = items.find((item) => item.id === createdId);
    assert.equal(editedItem.map, 'Inferno');
    assert.equal(editedItem.utility, EDITED_UTILITY);
    assert.equal(editedItem.throwName, EDITED_THROW);
    assert.equal(editedItem.text, EDITED_TEXT);
    assert.deepEqual(editedItem.images, createdItem.images, 'images unchanged after keyword/text edit');
    assert.equal(editedItem.createdAt, createdItem.createdAt);
    assert.ok(Date.parse(editedItem.updatedAt) > Date.parse(createdItem.updatedAt));
    assert.deepEqual(await listUploads(ws.docsDir), [path.basename(createdItem.images[0]), path.basename(createdItem.images[1])].sort(), 'no upload added/removed on keyword/text edit');

    {
      const site = await openPage(browser, { viewport: { width: 1440, height: 900 } });
      try {
        await gotoSite(site.page, base);
        await selectItem(site.page, base, editedItem);
        const siteState = await getSiteState(site.page);
        assert.equal(siteState.utility, EDITED_UTILITY);
        assert.equal(siteState.profileText, EDITED_TEXT);
        assert.equal(siteState.gallery.validCount, 2);
        assert.equal(siteState.injected.scripts, 0);
        await shot(site.page, 'site-admin-edited-1440.png');
        assertCleanBrowserErrors(site.errors, { label: 'site admin-edited' });
      } finally {
        await site.context.close();
      }
    }

    /* ------------------------- REPLACE: remove one existing + add new WebP ------------------------- */
    await page.locator('#image-cards .image-card[data-kind="existing"][data-index="0"] .image-card-remove').click();
    await waitCards(page, 1, { kinds: ['existing'] });
    state = await getAdminState(page);
    assert.equal(state.editor.imageManager.count, '1 / 12 张');
    assert.deepEqual(state.editor.imageManager.cards.map((card) => card.path), [createdItem.images[1]], 'only the second existing image remains');
    await chooseFile(page, '#add-images-btn', FIXTURE_IMAGES.webp);
    await waitCards(page, 2, { kinds: ['existing', 'pending'], stateTexts: ['当前图片', '新图片（待保存）'] });
    state = await getAdminState(page);
    cards = state.editor.imageManager.cards;
    assert.equal(state.editor.imageManager.count, '2 / 12 张');
    assert.equal(cards[0].path, createdItem.images[1]);
    assert.equal(cards[1].name, 'webp-900x600.webp');
    assert.equal(cards[1].img.naturalWidth, 900);
    assert.equal(cards[1].img.naturalHeight, 600);
    await scrollTo(page, '#image-manager');
    await shot(page, 'admin-replace-images-1440.png');

    await page.click('#submit-btn');
    await waitForToast(page, '修改已保存');
    await waitCards(page, 2, { kinds: ['existing', 'existing'], stateTexts: ['当前图片', '当前图片'] });
    state = await getAdminState(page);
    cards = state.editor.imageManager.cards;
    assert.match(cards[0].path, /^assets\/images\/uploads\/[0-9a-f-]{36}\.png$/);
    assert.equal(cards[0].path, createdItem.images[1], 'kept image stays first');
    assert.match(cards[1].path, /^assets\/images\/uploads\/[0-9a-f-]{36}\.webp$/);
    assert.equal(cards[1].img.naturalWidth, 900);
    assert.equal(state.editor.imageManager.count, '2 / 12 张');

    items = await apiUtilities(base);
    const replacedItem = items.find((item) => item.id === createdId);
    assert.equal(replacedItem.images.length, 2);
    assert.equal(replacedItem.images[0], createdItem.images[1], 'kept PNG stays first');
    assert.match(replacedItem.images[1], /\.webp$/);
    assert.equal(replacedItem.createdAt, createdItem.createdAt);
    assert.equal(replacedItem.map, 'Inferno');
    assert.equal(replacedItem.text, EDITED_TEXT);
    uploads = await listUploads(ws.docsDir);
    assert.deepEqual(uploads, [path.basename(replacedItem.images[0]), path.basename(replacedItem.images[1])].sort());
    assert.equal(await exists(path.join(ws.docsDir, createdItem.images[0])), false, 'removed AVIF upload is cleaned up');
    assert.ok(await exists(path.join(ws.docsDir, createdItem.images[1])), 'kept PNG upload still exists');
    assert.ok((await fsp.readFile(path.join(ws.docsDir, replacedItem.images[1]))).equals(await fsp.readFile(FIXTURE_IMAGES.webp)));
    assert.equal((await http(base, `/${createdItem.images[0]}`)).status, 404);
    assert.equal((await http(base, `/${replacedItem.images[1]}`)).status, 200);
    await loadRowThumbnail(page, createdId);
    const rowAfterReplace = (await getAdminState(page)).rows.find((row) => row.id === createdId);
    assert.match(rowAfterReplace.thumbSrc, new RegExp(`^/assets/images/uploads/[0-9a-f-]{36}\\.png$`), 'row thumbnail remains the first image (PNG)');

    {
      const site = await openPage(browser, { viewport: { width: 1440, height: 900 } });
      try {
        await gotoSite(site.page, base);
        await selectItem(site.page, base, replacedItem);
        const siteState = await getSiteState(site.page);
        assert.equal(siteState.gallery.imageCount, 2);
        assert.equal(siteState.gallery.cards[0].image.naturalWidth, 1200);
        assert.equal(siteState.gallery.cards[1].image.naturalWidth, 900);
        assert.equal(siteState.gallery.cards[1].image.src, replacedItem.images[1]);
        await site.page.evaluate(() => document.querySelector('.image-gallery')?.scrollIntoView({ block: 'start' }));
        await site.page.waitForTimeout(160);
        await shot(site.page, 'site-admin-images-1440.png');
        assertCleanBrowserErrors(site.errors, { label: 'site admin-images' });
      } finally {
        await site.context.close();
      }
    }

    /* ------------------------------ DELETE ------------------------------ */
    await openDeleteDialog(page, createdId);
    state = await getAdminState(page);
    assert.equal(state.dialogs.delete.open, true);
    assert.equal(state.dialogs.delete.targetTitle, EDITED_UTILITY);
    assert.ok(state.dialogs.delete.targetMeta.includes('Inferno · CT'));
    assert.ok(state.dialogs.delete.cardRect.right <= 1440 + 1);
    await shot(page, 'admin-delete-dialog-1440.png');
    await page.click('#delete-cancel-btn');
    await page.waitForFunction(() => document.querySelector('#delete-dialog')?.open === false, null, { timeout: 10000 });
    await waitRows(page, 21);
    assert.ok((await apiUtilities(base)).some((item) => item.id === createdId), 'cancel keeps the item');
    assert.equal((await listUploads(ws.docsDir)).length, 2, 'cancel keeps the uploads');

    await openDeleteDialog(page, createdId);
    await page.click('#delete-confirm-btn');
    await waitForToast(page, '已删除');
    await waitRows(page, 20);
    await waitForEditor(page, { mode: 'create' });
    await page.waitForFunction(() => document.querySelector('#image-cards')?.hidden === true, null, { timeout: 15000 });
    state = await getAdminState(page);
    assert.equal(state.rows.some((row) => row.id === createdId), false);
    assert.equal(state.poolCount, '共 20 个 Profile');
    assert.equal(state.editor.imageManager.count, '0 / 12 张');
    assert.equal(state.editor.imageManager.addLabel, '添加图片');
    assert.equal(state.editor.imageManager.cards.length, 0);
    assert.equal(state.editor.cancelHidden, true);
    assert.equal(state.toasts.some((toast) => toast.text.includes(`已删除「${EDITED_UTILITY} / ${EDITED_THROW}」`)), true);
    items = await apiUtilities(base);
    assert.equal(items.length, 20);
    assert.equal(items.some((item) => item.id === createdId), false);
    assert.deepEqual(await listUploads(ws.docsDir), [], 'deleting the item removes ALL its uploads');
    assert.equal((await http(base, `/${replacedItem.images[0]}`)).status, 404);
    assert.equal((await http(base, `/${replacedItem.images[1]}`)).status, 404);
    assert.equal((await apiStatus(base)).dirty, 1);
    await waitForPill(page, '待发布 1 项');

    /* ----------------------------- PUBLISH ----------------------------- */
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.click('#publish-btn');
    await waitForToast(page, '已推送到 GitHub');
    await waitForPill(page, '已同步');
    await page.waitForFunction(() => document.querySelector('#publish-btn')?.disabled === false, null, { timeout: 15000 });
    const headAfterPublish = localHead(ws.repoDir);
    const pubStatus = await apiStatus(base);
    assert.notEqual(headAfterPublish, initialHead);
    assert.equal(gitOut(['log', '-1', '--format=%s'], ws.repoDir), 'chore: 更新 CS2 道具池');
    assert.equal(remoteMain(ws.remoteDir), headAfterPublish);
    assert.equal(remoteTree(ws.remoteDir), localTree(ws.repoDir));
    assert.equal(gitOut(['status', '--porcelain'], ws.repoDir).trim(), '');
    assert.equal(pubStatus.dirty, 0);
    assert.equal(pubStatus.ahead, 0);
    assert.equal(pubStatus.lastCommit.hash, headAfterPublish);
    const remoteAfterPublish = await remoteData(ws.remoteDir);
    assert.equal(remoteAfterPublish.items.length, 20);
    assert.equal(remoteAfterPublish.items.some((item) => item.id === createdId), false);
    const remoteTreeFiles = gitOut(['--git-dir', ws.remoteDir, 'ls-tree', '-r', '--name-only', 'main'], REPO_ROOT).split(/\r?\n/);
    assert.equal(remoteTreeFiles.some((file) => file.startsWith('docs/assets/images/uploads/')), false, 'no uploads in remote tree');
    state = await getAdminState(page);
    assert.equal(state.sync.pill, '已同步');
    assert.ok(state.sync.meta.includes(`最近提交 ${headAfterPublish.slice(0, 7)}`));
    assert.equal(state.toasts.some((toast) => toast.text.includes(`已推送到 GitHub（${headAfterPublish.slice(0, 7)}）`)), true);
    await shot(page, 'admin-published-1440.png');

    // clean publish
    const commitCount = gitOut(['rev-list', '--count', 'HEAD'], ws.repoDir);
    await page.click('#publish-btn');
    await waitForToast(page, '没有待发布的修改');
    await waitForPill(page, '已同步');
    await page.waitForFunction(() => document.querySelector('#publish-btn')?.disabled === false, null, { timeout: 15000 });
    assert.equal(gitOut(['rev-list', '--count', 'HEAD'], ws.repoDir), commitCount);
    state = await getAdminState(page);
    assert.equal(state.toasts.some((toast) => toast.text.includes('没有待发布的修改') && toast.className.includes('toast-clean')), true);
    await shot(page, 'admin-clean-publish-1440.png');

    /* --------------------- PUBLISH FAILURE + RETRY --------------------- */
    const brokenRemote = path.join(ws.root, 'does-not-exist', 'missing.git');
    git(['remote', 'set-url', 'origin', brokenRemote], ws.repoDir);
    const failTarget = items.find((item) => item.id === 'ancient-t-short-text');
    await page.locator('.pool-row[data-id="ancient-t-short-text"] .row-btn-edit').click();
    await waitForEditor(page, { mode: 'edit', id: failTarget.id });
    await waitCards(page, 1, { kinds: ['existing'], stateTexts: ['当前图片'] });
    state = await getAdminState(page);
    assert.deepEqual(state.editor.imageManager.cards.map((card) => card.path), ['assets/images/fixtures/card-d-sand-1200x800.png'], 'legacy fixture image shown as one existing card');
    assert.equal(state.editor.imageManager.count, '1 / 12 张');
    await fillAndSubmitEdit(page, { text: FAIL_TEXT });
    await waitForToast(page, '修改已保存');
    await page.waitForFunction((text) => document.querySelector('#editor-id')?.textContent === 'ancient-t-short-text' && document.querySelector('#field-text')?.value === text && document.querySelector('#submit-btn')?.disabled === false, FAIL_TEXT, { timeout: 20000 });
    await waitForPill(page, '待发布 1 项');
    const headBeforeFail = localHead(ws.repoDir);
    await page.click('#publish-btn');
    await page.waitForFunction(() => document.querySelector('#publish-dialog')?.open === true, null, { timeout: 30000 });
    await waitForToast(page, '发布失败，请查看错误详情');
    await page.waitForFunction(() => document.querySelector('#sync-pill-text')?.textContent === '待推送 1 个提交', null, { timeout: 20000 });
    state = await getAdminState(page);
    assert.equal(state.dialogs.publish.title, '推送到 GitHub 失败（本地已提交）');
    assert.match(state.dialogs.publish.message, /修改已在本地提交/);
    assert.match(state.dialogs.publish.detail, /fatal:|does not appear to be a git repository|Could not read/i);
    assert.equal(state.dialogs.publish.commit.hidden, false);
    assert.equal(state.dialogs.publish.copyDisabled, false);
    assert.ok(state.dialogs.publish.cardRect.right <= 1440 + 1);
    await shot(page, 'admin-publish-error-1440.png');
    const headAfterFail = localHead(ws.repoDir);
    assert.notEqual(headAfterFail, headBeforeFail);
    assert.equal(remoteMain(ws.remoteDir), headAfterPublish);
    const failStatus = await apiStatus(base);
    assert.equal(failStatus.dirty, 0);
    assert.equal(failStatus.ahead, 1);
    await page.click('#publish-dialog-close');
    await page.waitForFunction(() => document.querySelector('#publish-dialog')?.open === false, null, { timeout: 10000 });

    git(['remote', 'set-url', 'origin', ws.remoteDir], ws.repoDir);
    await page.click('#publish-btn');
    await waitForToast(page, '已推送到 GitHub');
    await waitForPill(page, '已同步');
    await page.waitForFunction(() => document.querySelector('#publish-btn')?.disabled === false, null, { timeout: 15000 });
    assert.equal(localHead(ws.repoDir), headAfterFail, 'retry pushes the retained commit');
    assert.equal(remoteMain(ws.remoteDir), headAfterFail);
    assert.equal(remoteTree(ws.remoteDir), localTree(ws.repoDir));
    const remoteAfterRetry = await remoteData(ws.remoteDir);
    assert.equal(remoteAfterRetry.items.length, 20);
    const remoteFailItem = remoteAfterRetry.items.find((item) => item.id === 'ancient-t-short-text');
    assert.equal(remoteFailItem.text, FAIL_TEXT);
    assert.deepEqual(remoteFailItem.images, ['assets/images/fixtures/card-d-sand-1200x800.png'], 'legacy fixture image kept as canonical images[]');
    await shot(page, 'admin-retry-published-1440.png');

    await assertNoHorizontalOverflow(page, 'admin lifecycle end');
    await assertNoSmallText(page, 'admin lifecycle end');
    assertCleanBrowserErrors(errors, { label: 'admin lifecycle 1440', allowMissingImage: true, allowHttpErrors: [{ status: 502, path: '/api/publish' }] });
    const unexpectedBad = errors.bad.filter((entry) => !(entry.status === 404 && entry.url.includes('missing.png')) && !(entry.status === 502 && entry.url.includes('/api/publish')));
    assert.deepEqual(unexpectedBad, [], `unexpected error responses: ${JSON.stringify(unexpectedBad)}`);
  } catch (err) {
    console.error('Browser errors at failure:\n', formatErrors(errors));
    throw err;
  } finally {
    await context.close();
  }
});

/* ========================================================================== */
/* C. Mobile 390: multi-image create/edit/replace/delete/publish                */
/* ========================================================================== */

test('admin 390x844: mobile multi-image create (2 selected, 1 removed), edit, replace via remove+add, delete dialog, publish; no overflow', async (t) => {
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
    let state = await getAdminState(page);
    assert.equal(state.poolCount, '共 20 个 Profile');
    assert.equal(state.rows.length, 20);
    const loadedThumbs = state.rows.filter((row) => row.thumbLoaded && !row.thumbLoaded.hidden && row.thumbLoaded.naturalWidth > 0);
    assert.equal(loadedThumbs.length, 19);
    assert.equal(state.docScrollWidth, 390);
    await assertNoHorizontalOverflow(page, 'admin mobile list');
    await assertNoSmallText(page, 'admin mobile list');
    await shot(page, 'admin-mobile-populated-390.png');

    // create on mobile: multi-select 2 files via dropzone, remove one, save
    await page.click('#new-item-btn');
    await page.waitForFunction(() => document.activeElement?.id === 'field-map', null, { timeout: 10000 });
    await fillEditor(page, { map: MOBILE_MAP, side: 'T', utility: MOBILE_UTILITY, throwName: MOBILE_THROW, text: MOBILE_TEXT });
    await chooseFiles(page, '#dropzone', [FIXTURE_IMAGES.cardB, FIXTURE_IMAGES.avif]);
    await waitCards(page, 2, { kinds: ['pending', 'pending'] });
    state = await getAdminState(page);
    assert.equal(state.editor.imageManager.count, '2 / 12 张');
    assert.equal(state.editor.imageManager.cards[0].img.naturalWidth, 1200);
    assert.equal(state.editor.imageManager.cards[1].img.naturalWidth, 640);
    for (const card of state.editor.imageManager.cards) {
      assert.ok(card.rect.left >= 0 && card.rect.right <= 390 + 1, 'mobile image card fits the viewport');
    }
    await scrollTo(page, '#image-manager');
    await shot(page, 'admin-mobile-create-images-390.png');
    // remove the AVIF (second pending)
    await page.locator('#image-cards .image-card[data-kind="pending"][data-index="1"] .image-card-remove').click();
    await waitCards(page, 1, { kinds: ['pending'] });
    state = await getAdminState(page);
    assert.equal(state.editor.imageManager.count, '1 / 12 张');
    assert.equal(state.editor.imageManager.cards[0].name, 'card-b-blue-1200x800.png');

    await page.click('#submit-btn');
    await waitForToast(page, '道具 Profile 已生成');
    await waitForEditor(page, { mode: 'edit' });
    await waitRows(page, 21);
    await waitCards(page, 1, { kinds: ['existing'], stateTexts: ['当前图片'] });
    state = await getAdminState(page);
    const createdId = state.editor.id;
    assert.equal(state.editor.imageManager.count, '1 / 12 张');
    assert.match(state.editor.imageManager.cards[0].path, /^assets\/images\/uploads\/[0-9a-f-]{36}\.png$/);
    assert.equal(state.editor.imageManager.cards[0].img.naturalWidth, 1200);
    assert.equal(state.editor.imageManager.count, '1 / 12 张');
    await loadRowThumbnail(page, createdId);
    state = await getAdminState(page);
    assert.equal(state.rows.find((row) => row.id === createdId).imageCountText, null, 'single-image item has no multi-image badge');
    await page.locator(`.pool-row[data-id="${createdId}"]`).scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);
    await shot(page, 'admin-mobile-created-row-390.png');
    await assertNoHorizontalOverflow(page, 'admin mobile after create');

    let items = await apiUtilities(base);
    let mobileItem = items.find((item) => item.id === createdId);
    assert.equal(mobileItem.images.length, 1);
    assert.equal((await listUploads(ws.docsDir)).length, 1);

    // edit text + side (keeps the image)
    const mobileEditedText = '移动端编辑后的文字。\n\n第二段：<script>alert("mobile-edit")</script> 🎯';
    await fillAndSubmitEdit(page, { side: 'CT', text: mobileEditedText });
    await waitForToast(page, '修改已保存');
    await page.waitForFunction(({ id, text }) => document.querySelector('#editor-id')?.textContent === id && document.querySelector('#field-text')?.value === text && document.querySelector('#submit-btn')?.disabled === false, { id: createdId, text: mobileEditedText }, { timeout: 20000 });
    await waitCards(page, 1, { kinds: ['existing'], stateTexts: ['当前图片'] });
    items = await apiUtilities(base);
    mobileItem = items.find((item) => item.id === createdId);
    assert.equal(mobileItem.text, mobileEditedText);
    assert.equal(mobileItem.side, 'CT');
    assert.equal(mobileItem.images.length, 1);

    // replace on mobile: remove existing + add WebP
    await page.locator('#image-cards .image-card[data-kind="existing"][data-index="0"] .image-card-remove').click();
    await waitCards(page, 0);
    state = await getAdminState(page);
    assert.equal(state.editor.imageManager.count, '0 / 12 张');
    assert.equal(state.editor.imageManager.addLabel, '添加图片');
    await chooseFile(page, '#add-images-btn', FIXTURE_IMAGES.webp);
    await waitCards(page, 1, { kinds: ['pending'], stateTexts: ['新图片（待保存）'] });
    await page.click('#submit-btn');
    await waitForToast(page, '修改已保存');
    await waitCards(page, 1, { kinds: ['existing'], stateTexts: ['当前图片'] });
    state = await getAdminState(page);
    assert.match(state.editor.imageManager.cards[0].path, /^assets\/images\/uploads\/[0-9a-f-]{36}\.webp$/);
    assert.equal(state.editor.imageManager.cards[0].img.naturalWidth, 900);
    items = await apiUtilities(base);
    const mobileReplaced = items.find((item) => item.id === createdId);
    assert.equal(mobileReplaced.images.length, 1);
    assert.match(mobileReplaced.images[0], /\.webp$/);
    assert.notEqual(mobileReplaced.images[0], mobileItem.images[0], 'old upload replaced');
    assert.deepEqual(await listUploads(ws.docsDir), [path.basename(mobileReplaced.images[0])], 'old mobile upload cleaned up');
    assert.equal(await exists(path.join(ws.docsDir, mobileItem.images[0])), false);
    await assertNoHorizontalOverflow(page, 'admin mobile after replace');

    // delete dialog fits viewport; cancel then confirm
    await openDeleteDialog(page, createdId);
    state = await getAdminState(page);
    const dlg = state.dialogs.delete.cardRect;
    assert.ok(dlg.left >= 0 && dlg.right <= 390 + 1, `mobile delete dialog fits horizontally (${dlg.left}..${dlg.right})`);
    assert.ok(dlg.top >= 0 && dlg.bottom <= 844 + 1, `mobile delete dialog fits vertically (${dlg.top}..${dlg.bottom})`);
    await shot(page, 'admin-mobile-delete-dialog-390.png');
    await page.click('#delete-cancel-btn');
    await page.waitForFunction(() => document.querySelector('#delete-dialog')?.open === false, null, { timeout: 10000 });
    await openDeleteDialog(page, createdId);
    await page.click('#delete-confirm-btn');
    await waitForToast(page, '已删除');
    await waitRows(page, 20);
    await waitForEditor(page, { mode: 'create' });
    await waitCards(page, 0);
    items = await apiUtilities(base);
    assert.equal(items.length, 20);
    assert.equal(items.some((item) => item.id === createdId), false);
    assert.deepEqual(await listUploads(ws.docsDir), []);
    await waitForPill(page, '待发布 1 项');

    // publish on mobile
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
    await assertNoHorizontalOverflow(page, 'admin mobile end');
    await assertNoSmallText(page, 'admin mobile end');
    await assertElementsWithinViewport(page, ['.topbar', '.topbar-row', '.topbar-actions', '.syncbar', '.pool-panel', '.editor-panel', '.brand'], 'admin mobile end');
    assertCleanBrowserErrors(errors, { label: 'admin mobile 390', allowMissingImage: true });
    const unexpectedBad = errors.bad.filter((entry) => !(entry.status === 404 && entry.url.includes('missing.png')));
    assert.deepEqual(unexpectedBad, [], `unexpected error responses: ${JSON.stringify(unexpectedBad)}`);
  } catch (err) {
    console.error('Browser errors at failure:\n', formatErrors(errors));
    throw err;
  } finally {
    await context.close();
  }
});

/* ========================================================================== */
/* D. Empty pool: validation, invalid uploads, drag&drop multi-add, first item, */
/*    duplicate 409                                                             */
/* ========================================================================== */

test('admin empty pool: empty state, empty-image validation, client/server upload rejection, drag&drop 2 files, first multi-image item, duplicate 409', async (t) => {
  const ws = await createTempWorkspace({ fixtures: false, name: 'ui-admin-empty' });
  const server = await startServer({ docsDir: ws.docsDir, repoDir: ws.repoDir });
  t.after(async () => {
    await server.stop();
    await ws.cleanup();
  });
  const base = server.baseUrl;

  // mobile empty state screenshot
  {
    const mobile = await openPage(browser, { viewport: { width: 390, height: 844 } });
    try {
      await mobile.page.goto(`${base}/admin`, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await waitForAdminList(mobile.page, 0);
      const emptyState = await getAdminState(mobile.page);
      assert.equal(emptyState.state.emptyHidden, false);
      assert.match(emptyState.state.emptyText, /道具池还是空的/);
      assert.equal(emptyState.poolCount, '共 0 个 Profile');
      assert.equal(emptyState.editor.imageManager.count, '0 / 12 张');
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
    assert.equal(state.state.emptyHidden, false);
    assert.match(state.state.emptyText, /道具池还是空的/);
    assert.equal(state.editor.imageManager.count, '0 / 12 张');
    assert.equal(state.editor.imageManager.cardsHidden, true);
    await assertNoHorizontalOverflow(page, 'admin empty 1440');
    await assertNoSmallText(page, 'admin empty 1440');
    await shot(page, 'admin-empty-1440.png');

    // --- empty form validation: image error text is the new multi-image message ---
    await page.click('#empty-new-btn');
    await page.waitForFunction(() => document.activeElement?.id === 'field-map', null, { timeout: 10000 });
    await page.click('#submit-btn');
    await page.waitForFunction(() => document.querySelector('#form-banner')?.hidden === false, null, { timeout: 10000 });
    state = await getAdminState(page);
    assert.equal(state.editor.formBanner.text, '请检查标红的字段后再保存。');
    assert.equal(state.editor.errors.map.text, '请填写地图');
    assert.equal(state.editor.errors.imageDataUrls.hidden, false);
    assert.equal(state.editor.errors.imageDataUrls.text, '请至少保留或添加 1 张图片作为示意图');
    assert.equal(state.focusedId, 'field-map');
    assert.equal(state.rows.length, 0);
    await shot(page, 'admin-empty-validation-1440.png');

    // --- client-side rejection: SVG and 0-byte file (no cards) ---
    await chooseFile(page, '#dropzone', INVALID_FILES.svg);
    await page.waitForFunction(() => {
      const el = document.querySelector('#err-imageDataUrls');
      return el && !el.hidden && el.textContent.includes('不支持 SVG 图片');
    }, null, { timeout: 10000 });
    state = await getAdminState(page);
    assert.equal(state.editor.errors.imageDataUrls.hidden, false);
    assert.match(state.editor.errors.imageDataUrls.text, /不支持 SVG 图片/);
    assert.equal(state.editor.imageManager.count, '0 / 12 张');
    assert.equal(await exists(ws.uploadsDir), false);

    await chooseFile(page, '#dropzone', INVALID_FILES.emptyPng);
    await page.waitForFunction(() => {
      const el = document.querySelector('#err-imageDataUrls');
      return el && !el.hidden && el.textContent.includes('图片文件为空或无法读取');
    }, null, { timeout: 10000 });
    state = await getAdminState(page);
    assert.equal(state.editor.imageManager.count, '0 / 12 张');

    // --- fake PNG: pending card with preview fallback; server rejects on save, nothing written ---
    await chooseFile(page, '#dropzone', INVALID_FILES.fakeTextPng);
    await waitCards(page, 1, { kinds: ['pending'], stateTexts: ['新图片（待保存）'] });
    await page.waitForFunction(() => {
      const card = document.querySelector('#image-cards .image-card[data-kind="pending"]');
      const fallback = card?.querySelector('.image-card-fallback');
      return fallback && !fallback.hidden;
    }, null, { timeout: 10000 });
    state = await getAdminState(page);
    assert.equal(state.editor.imageManager.cards[0].fallback.hidden, false);
    assert.equal(state.editor.imageManager.cards[0].fallback.title, '预览加载失败');
    assert.equal(state.editor.imageManager.cards[0].name, 'fake-text.png');
    await scrollTo(page, '#image-manager');
    await shot(page, 'admin-empty-fake-card-1440.png');

    await fillEditor(page, { map: 'Mirage', side: 'CT', utility: '空池第一条', throwName: '空池丢法', text: '空池首条文字。\n\n第二段：<script>alert("empty")</script> 🎯' });
    await page.click('#submit-btn');
    await page.waitForFunction(() => {
      const banner = document.querySelector('#form-banner');
      return banner && !banner.hidden && banner.textContent.includes('无法识别图片内容');
    }, null, { timeout: 20000 });
    state = await getAdminState(page);
    assert.match(state.editor.formBanner.text, /无法识别图片内容/);
    assert.match(state.editor.errors.imageDataUrls.text, /无法识别图片内容/);
    assert.equal(state.rows.length, 0, 'server-rejected upload creates no row');
    assert.equal((await apiUtilities(base)).length, 0);
    assert.deepEqual(await listUploads(ws.docsDir), []);
    assert.equal(state.editor.map, 'Mirage');
    assert.equal(state.editor.imageManager.count, '1 / 12 张', 'pending card is kept after a failed save');
    await shot(page, 'admin-empty-invalid-upload-1440.png');

    // remove the fake pending card (back to zero), then drag&drop two real images
    await page.locator('#image-cards .image-card[data-kind="pending"][data-index="0"] .image-card-remove').click();
    await waitCards(page, 0);
    state = await getAdminState(page);
    assert.equal(state.editor.imageManager.count, '0 / 12 张');
    const avifBytes = await fsp.readFile(FIXTURE_IMAGES.avif);
    const pngBytes = await fsp.readFile(FIXTURE_IMAGES.cardA);
    await dropFiles(page, '#dropzone', [
      { name: 'avif-sample.avif', mime: 'image/avif', base64: avifBytes.toString('base64') },
      { name: 'card-a-orange-1200x800.png', mime: 'image/png', base64: pngBytes.toString('base64') },
    ]);
    await waitCards(page, 2, { kinds: ['pending', 'pending'], stateTexts: ['新图片（待保存）', '新图片（待保存）'] });
    state = await getAdminState(page);
    assert.equal(state.editor.imageManager.count, '2 / 12 张');
    assert.equal(state.editor.imageManager.cards[0].name, 'avif-sample.avif');
    assert.equal(state.editor.imageManager.cards[1].name, 'card-a-orange-1200x800.png');
    assert.equal(state.editor.imageManager.cards[0].img.naturalWidth, 640);
    assert.equal(state.editor.imageManager.cards[1].img.naturalWidth, 1200);
    await scrollTo(page, '#image-manager');
    await shot(page, 'admin-empty-dragdrop-cards-1440.png');

    // save -> first multi-image item from the empty pool
    await page.click('#submit-btn');
    await waitForToast(page, '道具 Profile 已生成');
    await waitForEditor(page, { mode: 'edit' });
    await waitRows(page, 1);
    await waitCards(page, 2, { kinds: ['existing', 'existing'], stateTexts: ['当前图片', '当前图片'] });
    await page.waitForFunction(() => /待发布/.test(document.querySelector('#sync-pill-text')?.textContent || ''), null, { timeout: 15000 });
    state = await getAdminState(page);
    const firstId = state.editor.id;
    assert.equal(state.editor.imageManager.count, '2 / 12 张');
    assert.equal(state.poolCount, '共 1 个 Profile');
    assert.equal(state.state.emptyHidden, true);
    assert.equal(state.groups.length, 1);
    assert.equal(state.groups[0].map, 'Mirage');
    assert.equal(state.rows[0].imageCountText, '2 张图');
    const items = await apiUtilities(base);
    assert.equal(items.length, 1);
    const firstItem = items[0];
    assert.equal(firstItem.images.length, 2);
    assert.match(firstItem.images[0], /\.avif$/);
    assert.match(firstItem.images[1], /\.png$/);
    assert.equal(firstItem.side, 'CT');
    assert.equal(firstItem.utility, '空池第一条');
    assert.equal(firstItem.images[0], state.editor.imageManager.cards[0].path);
    assert.equal(firstItem.images[1], state.editor.imageManager.cards[1].path);
    const uploads = await listUploads(ws.docsDir);
    assert.equal(uploads.length, 2);
    assert.ok((await fsp.readFile(path.join(ws.docsDir, firstItem.images[0]))).equals(avifBytes));
    assert.ok((await fsp.readFile(path.join(ws.docsDir, firstItem.images[1]))).equals(pngBytes));
    const statusAfterFirst = await apiStatus(base);
    assert.equal(state.sync.pill, pillFor(statusAfterFirst));
    await shot(page, 'admin-empty-created-1440.png');

    // --- duplicate 409: new item with same tuple + a pending image -> rejected, no upload written ---
    await page.click('#new-item-btn');
    await waitForEditor(page, { mode: 'create' });
    await waitCards(page, 0);
    await fillEditor(page, { map: 'Mirage', side: 'CT', utility: '空池第一条', throwName: '空池丢法', text: '重复条目：应当被拒绝。' });
    await chooseFile(page, '#dropzone', FIXTURE_IMAGES.cardA);
    await waitCards(page, 1, { kinds: ['pending'] });
    await page.click('#submit-btn');
    await page.waitForFunction(() => {
      const banner = document.querySelector('#form-banner');
      return banner && !banner.hidden && banner.textContent.includes('已存在相同的道具 Profile');
    }, null, { timeout: 20000 });
    state = await getAdminState(page);
    assert.match(state.editor.formBanner.text, /已存在相同的道具 Profile/);
    assert.match(state.editor.formBanner.text, /Mirage \/ CT \/ 空池第一条 \/ 空池丢法/);
    assert.equal(state.editor.errors.utility.hidden, false);
    assert.equal(state.editor.errors.throwName.hidden, false);
    assert.equal(state.rows.length, 1, 'duplicate does not add a row');
    assert.equal((await apiUtilities(base)).length, 1);
    assert.equal((await listUploads(ws.docsDir)).length, 2, 'rejected duplicate writes no upload');
    assert.equal(state.editor.imageManager.count, '1 / 12 张', 'pending image preserved after 409');
    assert.equal(state.editor.text, '重复条目：应当被拒绝。');
    await shot(page, 'admin-empty-duplicate-1440.png');

    await assertNoHorizontalOverflow(page, 'admin empty end');
    await assertNoSmallText(page, 'admin empty end');
    assertCleanBrowserErrors(errors, { label: 'admin empty 1440', allowHttpErrors: [{ status: 400, path: '/api/utilities' }, { status: 409, path: '/api/utilities' }] });
    const unexpectedBad = errors.bad.filter((entry) => !(entry.status === 400 && entry.url.includes('/api/utilities')) && !(entry.status === 409 && entry.url.includes('/api/utilities')));
    assert.deepEqual(unexpectedBad, [], `unexpected error responses: ${JSON.stringify(unexpectedBad)}`);
  } catch (err) {
    console.error('Browser errors at failure:\n', formatErrors(errors));
    throw err;
  } finally {
    await context.close();
  }
});
