/**
 * CSUtility API / integration tests (zero dependencies; `npm test`).
 *
 * Multi-image iteration (iteration 4) contract under test:
 *  - canonical item has `images: string[]` (no legacy `image`); GET and all
 *    writes are canonical; legacy `image` rows are normalised to `[image]` on
 *    read; both present -> `images` wins; writes rewrite legacy rows canonical.
 *  - POST: `imageDataUrls: string[]` (1..12); legacy `imageDataUrl` accepted
 *    only when `imageDataUrls` is absent; errors under `fields.imageDataUrls`.
 *  - PUT: partial keywords/text + `keepImages?: string[]` (unique subset of
 *    current, reorder allowed; omitted = keep all) + `imageDataUrls` appended;
 *    legacy `imageDataUrl` appended when `imageDataUrls` absent; result 1..12;
 *    errors under `fields.imageDataUrls` / `fields.keepImages`.
 *  - Limits: 12 images/item, 12 MiB/image, 64 MiB total NEW images/request,
 *    96 MiB body.
 *  - DELETE -> `{ deletedId, imagesRemoved: string[] }` (actually unlinked
 *    uploads in item order; seed/shared references never reported/removed).
 *  - Publish / status / security / sorting unchanged.
 *
 * Every test runs the REAL server (server/server.mjs) against a throw-away copy
 * of docs/ and a throw-away git repo with a bare remote under os.tmpdir().
 * The real repository, real docs/ and real git history are never written to.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

import {
  REPO_ROOT,
  REAL_DOCS_DIR,
  REAL_DATA_FILE,
  REAL_UPLOADS_DIR,
  FIXTURE_IMAGES,
  INVALID_FILES,
  TEST_PAGES_URL,
  createTempWorkspace,
  startServer,
  http,
  sameOrigin,
  readDataFile,
  writeDataFile,
  listUploads,
  bufferToDataUrl,
  fixtureImageDataUrl,
  readFixtureJson,
  mimeForPath,
  git,
  gitOut,
  exists,
  sleep,
} from './helpers.mjs';

/* -------------------------------------------------------------------------- */
/* Module-level baseline: real repository state before any test runs           */
/* -------------------------------------------------------------------------- */

const REAL_BASELINE = {
  dataRaw: await fsp.readFile(REAL_DATA_FILE),
  remote: git(['remote', 'get-url', 'origin'], REPO_ROOT, { allowFailure: true }).stdout.trim(),
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ITEM_KEYS = ['createdAt', 'id', 'images', 'map', 'side', 'text', 'throwName', 'updatedAt', 'utility'];
const UPLOAD_RE = /^assets\/images\/uploads\/[0-9a-f-]{36}\.(png|jpg|webp|gif|avif)$/;
const MAX_IMAGES = 12;

function assertIso(value, label) {
  assert.equal(typeof value, 'string', `${label} should be a string`);
  assert.match(value, ISO_RE, `${label} should be an ISO-8601 UTC timestamp (${value})`);
  assert.ok(!Number.isNaN(Date.parse(value)), `${label} should parse as a date (${value})`);
}

function assertItemShape(item) {
  assert.ok(item && typeof item === 'object' && !Array.isArray(item), 'item should be an object');
  assert.deepEqual(Object.keys(item).sort(), ITEM_KEYS, 'canonical item exposes exactly the documented fields (images, no legacy image)');
  assert.equal('image' in item, false, 'canonical item must not carry legacy image');
  // API-created ids are UUIDs (asserted in create tests); legacy fixture ids are slugs.
  assert.match(item.id, /^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'item.id should be a non-empty slug/UUID');
  assert.ok(Array.isArray(item.images), 'item.images should be an array');
  assert.ok(item.images.length >= 1 && item.images.length <= MAX_IMAGES, 'images length within 1..12');
  for (const image of item.images) {
    assert.match(image, /^assets\/images\/(uploads\/[0-9a-f-]{36}|fixtures\/[A-Za-z0-9._-]+)\.(png|jpg|webp|gif|avif)$/, `image path shape (${image})`);
  }
  assert.ok(['CT', 'T'].includes(item.side), `item.side should be CT or T (got ${item.side})`);
  assertIso(item.createdAt, 'item.createdAt');
  assertIso(item.updatedAt, 'item.updatedAt');
}

function porcelain(repoDir) {
  return gitOut(['status', '--porcelain'], repoDir)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

const porcelainCount = (repoDir) => porcelain(repoDir).length;
const localHead = (repoDir) => gitOut(['rev-parse', 'HEAD'], repoDir);
const localTree = (repoDir) => gitOut(['rev-parse', 'HEAD^{tree}'], repoDir);
const remoteMain = (remoteDir) => gitOut(['--git-dir', remoteDir, 'rev-parse', 'refs/heads/main'], REPO_ROOT);
const remoteTree = (remoteDir) => gitOut(['--git-dir', remoteDir, 'rev-parse', 'refs/heads/main^{tree}'], REPO_ROOT);

async function gitBlobAtRef(remoteDir, ref, relPath) {
  return gitOut(['--git-dir', remoteDir, 'show', `${ref}:${relPath}`], REPO_ROOT);
}

function gitShowBuffer(remoteDir, ref, relPath) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['--git-dir', remoteDir, 'show', `${ref}:${relPath}`], {
      cwd: REPO_ROOT,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks = [];
    let stderr = '';
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(`git show ${ref}:${relPath} failed (code ${code}): ${stderr}`));
    });
  });
}

async function boot(t, { fixtures = false, name = 'api', pagesUrl = TEST_PAGES_URL } = {}) {
  const ws = await createTempWorkspace({ fixtures, name });
  const server = await startServer({ docsDir: ws.docsDir, repoDir: ws.repoDir, pagesUrl });
  t.after(async () => {
    await server.stop();
    await ws.cleanup();
  });
  return { ws, server, base: server.baseUrl, origin: sameOrigin(server.baseUrl), pagesUrl };
}

/** Default valid create payload: canonical multi-image field (one PNG). */
async function validPayload(overrides = {}) {
  return {
    map: 'Overpass',
    side: 'CT',
    utility: '测试道具',
    throwName: '测试丢法',
    text: '站位：测试。\n\n瞄准：测试。',
    imageDataUrls: [await fixtureImageDataUrl('cardA')],
    ...overrides,
  };
}

async function postItem(base, overrides = {}, headers = {}) {
  return http(base, '/api/utilities', {
    method: 'POST',
    body: await validPayload(overrides),
    headers,
  });
}

async function putItem(base, id, overrides = {}, headers = {}) {
  return http(base, `/api/utilities/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: overrides,
    headers,
  });
}

async function deleteItem(base, id, headers = {}) {
  return http(base, `/api/utilities/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    contentType: 'application/json',
    headers,
  });
}

async function publish(base, headers = {}) {
  return http(base, '/api/publish', { method: 'POST', body: {}, headers });
}

async function getData(base) {
  const res = await http(base, '/api/utilities');
  assert.equal(res.status, 200);
  return res.json;
}

async function createOk(base, overrides = {}) {
  const res = await postItem(base, overrides);
  assert.equal(res.status, 201, `create should succeed, got ${res.status}: ${res.text}`);
  assertItemShape(res.json.item);
  assert.match(res.json.item.id, UUID_RE, 'API-created item id is a UUID');
  for (const image of res.json.item.images) assert.match(image, UPLOAD_RE, `API-created image must be an upload (${image})`);
  return res.json.item;
}

/* ========================================================================== */
/* 1. Empty workspace: health, empty library, status, static serving, guards    */
/* ========================================================================== */

test('empty workspace: health, empty library, git status, static serving, API/Origin/traversal guards', async (t) => {
  const { ws, base } = await boot(t, { fixtures: false, name: 'empty-read' });
  const origin = sameOrigin(base);

  // health
  const health = await http(base, '/api/health');
  assert.equal(health.status, 200);
  assert.deepEqual(health.json, { ok: true });
  assert.equal(health.headers.get('cache-control'), 'no-store');
  const healthHead = await http(base, '/api/health', { method: 'HEAD' });
  assert.equal(healthHead.status, 200);
  assert.equal(healthHead.buf.length, 0);

  // empty library
  const data = await getData(base);
  assert.equal(data.version, 1);
  assert.deepEqual(data.items, []);
  assertIso(data.updatedAt, 'library.updatedAt');
  assert.deepEqual(data, await readDataFile(ws.docsDir));
  assert.deepEqual(await listUploads(ws.docsDir), []);

  // clean git status
  const status = await http(base, '/api/status');
  assert.equal(status.status, 200);
  assert.equal(status.json.ok, true);
  assert.equal(status.json.branch, 'main');
  assert.equal(status.json.dirty, 0);
  assert.equal(status.json.ahead, 0);
  assert.equal(path.resolve(status.json.remote), path.resolve(ws.remoteDir));
  assert.equal(status.json.pagesUrl, TEST_PAGES_URL);
  assert.equal(status.json.error, undefined);
  assert.equal(status.json.lastCommit.subject, 'chore: initial test repo');
  assert.match(status.json.lastCommit.hash, /^[0-9a-f]{40}$/);
  assertIso(status.json.lastCommit.date, 'status.lastCommit.date');

  // static site + admin
  const index = await http(base, '/');
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-type'), /^text\/html; charset=utf-8$/);
  assert.match(index.text, /CSUtility/);
  assert.match(index.text, /id="nav-tree"/);
  assert.match(index.text, /id="image-gallery"/);
  assert.match(index.text, /id="lightbox-controls"/);
  // The site template is single-column: 文字补充 (01) before 图片示意 (02).
  assert.ok(index.text.indexOf('id="text-label"') < index.text.indexOf('id="image-label"'), 'template: text section before image section');
  assert.equal((await http(base, '/styles.css')).status, 200);
  assert.equal((await http(base, '/app.js')).status, 200);
  const dataJson = await http(base, '/data/utilities.json');
  assert.equal(dataJson.status, 200);
  assert.equal(dataJson.headers.get('cache-control'), 'no-store');
  assert.deepEqual(dataJson.json.items, []);
  const etag = dataJson.headers.get('etag');
  assert.ok(etag);
  assert.equal((await http(base, '/data/utilities.json', { headers: { 'If-None-Match': etag } })).status, 304);

  const admin = await http(base, '/admin');
  assert.equal(admin.status, 200);
  const csp = admin.headers.get('content-security-policy');
  assert.ok(csp && csp.includes("default-src 'self'") && csp.includes("img-src 'self' data:"));
  assert.match(admin.text, /id="image-cards"/);
  assert.match(admin.text, /id="image-count"/);
  assert.match(admin.text, /id="add-images-btn"/);
  assert.match(admin.text, /multiple/);
  assert.equal((await http(base, '/admin/admin.js')).status, 200);
  assert.equal((await http(base, '/admin/admin.css')).status, 200);
  assert.equal((await http(base, '/admin/favicon.svg')).status, 200);
  assert.equal((await http(base, '/admin/nope.js')).status, 404);
  assert.equal((await http(base, '/definitely-not-a-page')).status, 404);
  assert.equal((await http(base, '/assets/images/uploads/x.png')).status, 404);
  assert.equal((await http(base, '/favicon.ico')).status, 204);
  assert.equal((await http(base, '/', { method: 'POST', body: {} })).status, 405);

  // unknown API routes / methods
  for (const [method, route, expected, allow] of [
    ['GET', '/api/nope', 404, null],
    ['GET', '/api', 404, null],
    ['GET', '/api/utilities/one/two', 404, null],
    ['POST', '/api/utilities/one/two', 404, null],
    ['POST', '/api/status', 405, 'GET, HEAD'],
    ['GET', '/api/publish', 405, 'POST'],
    ['PUT', '/api/utilities', 405, 'GET, HEAD, POST'],
    ['DELETE', '/api/utilities', 405, 'GET, HEAD, POST'],
    ['POST', '/api/health', 405, 'GET, HEAD'],
    ['DELETE', '/api/health', 405, 'GET, HEAD'],
    ['POST', '/api/utilities/some-id', 405, 'PUT, DELETE'],
    ['GET', '/api/utilities/some-id', 405, 'PUT, DELETE'],
  ]) {
    const res = await http(base, route, method === 'POST' || method === 'PUT' ? { method, body: {}, contentType: 'application/json' } : { method });
    assert.equal(res.status, expected, `${method} ${route}`);
    if (expected === 404) assert.equal(res.json?.error, '接口不存在');
    else {
      assert.equal(res.headers.get('allow'), allow, `${method} ${route} Allow`);
      assert.equal(res.json?.error, '不支持的请求方法');
    }
  }

  // Content-Type guard on every mutating endpoint
  const valid = await validPayload();
  for (const [route, method, body] of [
    ['/api/utilities', 'POST', valid],
    ['/api/utilities/whatever', 'PUT', valid],
    ['/api/utilities/whatever', 'DELETE', undefined],
    ['/api/publish', 'POST', {}],
  ]) {
    const res = await http(base, route, { method, body, contentType: 'text/plain', headers: { Origin: origin } });
    assert.equal(res.status, 415, `${method} ${route}`);
    assert.equal(res.json?.error, '请求必须使用 Content-Type: application/json');
  }
  const noCt = await http(base, '/api/utilities', { method: 'POST', rawBody: Buffer.from(JSON.stringify(valid)) });
  assert.equal(noCt.status, 415);
  assert.equal((await http(base, '/api/utilities', { method: 'POST', body: valid, contentType: 'application/jsonx' })).status, 415);

  // malformed / empty bodies
  for (const [rawBody, expectedError] of [
    ['', '请求体不能为空，需要 JSON 对象'],
    ['{', '请求体不是有效的 JSON'],
    ['[]', '请求体必须是 JSON 对象'],
    ['null', '请求体必须是 JSON 对象'],
    ['"str"', '请求体必须是 JSON 对象'],
  ]) {
    const res = await http(base, '/api/utilities', { method: 'POST', rawBody, contentType: 'application/json' });
    assert.equal(res.status, 400, `body ${JSON.stringify(rawBody)}`);
    assert.equal(res.json?.error, expectedError);
  }
  assert.equal((await http(base, '/api/publish', { method: 'POST', rawBody: '{', contentType: 'application/json', headers: { Origin: origin } })).status, 400);

  // Origin guard
  for (const badOrigin of ['http://evil.example', 'https://evil.example', 'http://127.0.0.1:1', 'http://localhost:1', 'null', 'file://', 'not an origin']) {
    const res = await http(base, '/api/utilities', { method: 'POST', body: valid, headers: { Origin: badOrigin } });
    assert.equal(res.status, 403, `Origin ${badOrigin}`);
    assert.equal(res.json?.error, '拒绝跨站请求：Origin 与当前站点不匹配');
  }
  // same-origin + charset + BOM accepted
  const bom = await http(base, '/api/utilities', {
    method: 'POST',
    rawBody: `\uFEFF${JSON.stringify({ ...valid, map: 'BOM Map', utility: 'BOM 测试', throwName: 'BOM 丢法' })}`,
    contentType: 'application/json; charset=utf-8',
    headers: { Origin: origin },
  });
  assert.equal(bom.status, 201, bom.text);
  // cross-origin PUT / DELETE / publish change nothing
  const before = await getData(base);
  const beforeHead = localHead(ws.repoDir);
  assert.equal((await putItem(base, bom.json.item.id, { text: 'hacked' }, { Origin: 'http://evil.example' })).status, 403);
  assert.equal((await deleteItem(base, bom.json.item.id, { Origin: 'http://evil.example' })).status, 403);
  assert.equal((await publish(base, { Origin: 'http://evil.example' })).status, 403);
  assert.deepEqual(await getData(base), before);
  assert.equal(localHead(ws.repoDir), beforeHead);

  // path traversal / file isolation
  for (const route of [
    '/..%2fpackage.json', '/..%2f..%2fpackage.json', '/assets/..%2f..%2fpackage.json', '/data/..%2f..%2f..%2fpackage.json',
    '/admin/..%2f..%2fserver%2fserver.mjs', '/..%5c..%5cpackage.json', '/assets%5c..%5c..%5cpackage.json',
    '/data/..%5c..%5c..%5c..%5cpackage.json', '/%2e%2e/%2e%2e/package.json', '/server/server.mjs', '/tests/fixtures/README.md', '/.git/config',
  ]) {
    const res = await http(base, route);
    assert.ok([403, 404].includes(res.status), `${route} must not be served (got ${res.status})`);
    assert.ok(!res.text.includes('"name": "csutility"'), `${route} leaked package.json`);
    assert.ok(!res.text.includes('loadConfig'), `${route} leaked server source`);
    assert.ok(!res.text.includes('[core]'));
  }
  assert.equal((await http(base, '/api/utilities/..%2f..%2fetc')).status, 404);
  for (const route of ['/data/%00', '/..%00', '/api/utilities/%00']) {
    assert.ok([400, 404].includes((await http(base, route)).status), `${route} rejected`);
  }

  // cleanup the BOM item
  const delBom = await deleteItem(base, bom.json.item.id);
  assert.equal(delBom.status, 200);
  assert.deepEqual(delBom.json, { deletedId: bom.json.item.id, imagesRemoved: [bom.json.item.images[0]] });
  assert.deepEqual((await getData(base)).items, []);
});

/* ========================================================================== */
/* 2. Create: multi-image canonical contract, formats, legacy compat, ordering  */
/* ========================================================================== */

test('create: canonical images[] for PNG/JPEG/WebP/GIF/AVIF, order, files, serving; legacy imageDataUrl + both-present precedence', async (t) => {
  const { ws, base } = await boot(t, { fixtures: false, name: 'create' });
  const fixtureJson = await readFixtureJson();
  const longText = fixtureJson.items.find((item) => item.id === 'ancient-ct-a-retake-long-text').text;
  const startedAt = Date.now();

  // 5-image profile: png, jpg, webp, gif, avif (order preserved)
  const five = await createOk(base, {
    map: 'Mirage',
    side: 'T',
    utility: '多图测试 Multi Image 🎯',
    throwName: '五张图丢法',
    text: longText,
    imageDataUrls: [
      await fixtureImageDataUrl('cardA'),
      await fixtureImageDataUrl('square'),
      await fixtureImageDataUrl('webp'),
      await fixtureImageDataUrl('gif'),
      await fixtureImageDataUrl('avif'),
    ],
  });
  assert.equal(five.images.length, 5, 'all five images persisted');
  assert.deepEqual(five.images.map((p) => path.extname(p)), ['.png', '.jpg', '.webp', '.gif', '.avif'], 'extensions follow input order');
  assert.equal(five.text, longText);
  assert.equal(five.createdAt, five.updatedAt);
  assert.equal(new Set(five.images).size, 5, 'each image gets its own upload file');

  const uploadsAfterFive = await listUploads(ws.docsDir);
  assert.equal(uploadsAfterFive.length, 5);
  const sourceByExt = { '.png': FIXTURE_IMAGES.cardA, '.jpg': FIXTURE_IMAGES.square, '.webp': FIXTURE_IMAGES.webp, '.gif': FIXTURE_IMAGES.gif, '.avif': FIXTURE_IMAGES.avif };
  const mimeByExt = { '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif' };
  for (const imagePath of five.images) {
    const ext = path.extname(imagePath);
    const written = await fsp.readFile(path.join(ws.docsDir, imagePath));
    assert.ok(written.equals(await fsp.readFile(sourceByExt[ext])), `${imagePath}: bytes match source`);
    const served = await http(base, `/${imagePath}`);
    assert.equal(served.status, 200);
    assert.equal(served.headers.get('content-type'), mimeByExt[ext]);
    assert.equal(served.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.ok(served.buf.equals(written));
  }

  // legacy imageDataUrl (single) still accepted when imageDataUrls is absent
  const legacySingle = await http(base, '/api/utilities', {
    method: 'POST',
    body: {
      map: 'Anubis', side: 'CT', utility: '旧字段单图', throwName: '旧字段丢法', text: 'legacy single', imageDataUrl: await fixtureImageDataUrl('wide'),
    },
  });
  assert.equal(legacySingle.status, 201, legacySingle.text);
  assertItemShape(legacySingle.json.item);
  assert.equal(legacySingle.json.item.images.length, 1);
  assert.equal(legacySingle.json.item.images[0].endsWith('.png'), true);

  // both present -> imageDataUrls wins (legacy ignored)
  const both = await http(base, '/api/utilities', {
    method: 'POST',
    body: {
      map: 'Anubis', side: 'CT', utility: '两者同时出现', throwName: 'canonical wins', text: 'both fields',
      imageDataUrls: [await fixtureImageDataUrl('gif'), await fixtureImageDataUrl('webp')],
      imageDataUrl: await fixtureImageDataUrl('cardA'),
    },
  });
  assert.equal(both.status, 201, both.text);
  assert.deepEqual(both.json.item.images.map((p) => path.extname(p)), ['.gif', '.webp'], 'imageDataUrls wins; legacy imageDataUrl ignored');

  // imageDataUrls present but empty -> legacy is NOT used -> 400
  const emptyCanonical = await http(base, '/api/utilities', {
    method: 'POST',
    body: {
      map: 'Anubis', side: 'CT', utility: '空数组优先', throwName: 'empty canonical', text: 'x',
      imageDataUrls: [], imageDataUrl: await fixtureImageDataUrl('cardA'),
    },
  });
  assert.equal(emptyCanonical.status, 400);
  assert.equal(emptyCanonical.json.fields.imageDataUrls, '至少需要 1 张图片示意（imageDataUrls）');
  // legacy null/undefined -> treated as "no new image" -> count error; legacy '' -> invalid empty data URL
  for (const legacy of [null, undefined]) {
    const body = { map: 'Anubis', side: 'CT', utility: `legacy-${String(legacy)}`, throwName: 'legacy empty', text: 'x' };
    if (legacy !== undefined) body.imageDataUrl = legacy;
    const res = await http(base, '/api/utilities', { method: 'POST', body });
    assert.equal(res.status, 400);
    assert.equal(res.json.fields.imageDataUrls, '至少需要 1 张图片示意（imageDataUrls）');
  }
  const legacyEmpty = await http(base, '/api/utilities', {
    method: 'POST',
    body: { map: 'Anubis', side: 'CT', utility: 'legacy-empty-string', throwName: 'legacy empty', text: 'x', imageDataUrl: '' },
  });
  assert.equal(legacyEmpty.status, 400);
  assert.match(legacyEmpty.json.fields.imageDataUrls, /请上传图片示意（必填）/);

  // sort order + GET consistency + persisted data canonical
  const sorted = await createOk(base, { map: 'Inferno', side: 'T', utility: '排序第二', throwName: '排序丢法', text: 's', imageDataUrls: [await fixtureImageDataUrl('cardA')] });
  const data = await getData(base);
  assert.equal(data.items.length, 4, '5-image + legacy single + both + sorted = 4 items');
  // internal order: Mirage T (five), Inferno T (sorted), Anubis CT (legacySingle, both) — stable within same map+side
  const order = data.items.map((item) => item.utility);
  assert.deepEqual(order, ['多图测试 Multi Image 🎯', '排序第二', '旧字段单图', '两者同时出现']);
  for (const item of data.items) assertItemShape(item);
  assert.equal('image' in data.items[0], false);
  const raw = await fsp.readFile(ws.dataFile, 'utf8');
  const parsed = JSON.parse(raw);
  assert.ok(parsed.items.every((item) => Array.isArray(item.images) && !('image' in item)), 'data file stores canonical images only');
  assert.deepEqual(parsed, data);
  const dataDirEntries = await fsp.readdir(path.dirname(ws.dataFile));
  assert.deepEqual(dataDirEntries, ['utilities.json'], 'no temp files left next to utilities.json');
  const createdWindow = Date.now();
  for (const item of data.items) {
    assert.ok(Date.parse(item.createdAt) >= startedAt - 1000 && Date.parse(item.createdAt) <= createdWindow + 1000);
  }
  assert.equal((await listUploads(ws.docsDir)).length, 5 + 1 + 2 + 1, 'uploads: 5 + 1 + 2 + 1');
});

/* ========================================================================== */
/* 3. Create validation: fields, counts, limits, duplicates, image errors       */
/* ========================================================================== */

test('create validation: missing fields, 1..12 count, shape, duplicate 409, bad images, 12MiB/image, 64MiB total, 96MiB body, no partial writes', async (t) => {
  const { ws, base } = await boot(t, { fixtures: false, name: 'validate' });
  const png = await fixtureImageDataUrl('cardA');
  const baseFields = {
    map: 'Validation Map', side: 'CT', utility: 'Valid Utility', throwName: 'Valid Throw', text: 'Valid text',
    imageDataUrls: [png],
  };
  const bodyWith = (overrides = {}) => {
    const body = { ...baseFields, ...overrides };
    for (const key of Object.keys(body)) if (body[key] === undefined) delete body[key];
    return body;
  };
  const post = (body) => http(base, '/api/utilities', { method: 'POST', body });
  const expectNothing = async () => {
    assert.deepEqual((await getData(base)).items, [], 'no item created');
    assert.deepEqual(await listUploads(ws.docsDir), [], 'no upload written');
  };

  // missing fields
  const missing = await post({});
  assert.equal(missing.status, 400);
  assert.equal(missing.json.error, '请检查以下字段：地图、道具名、丢法名、文字补充、阵营、图片示意');
  assert.deepEqual(Object.keys(missing.json.fields).sort(), ['imageDataUrls', 'map', 'side', 'text', 'throwName', 'utility']);
  assert.equal(missing.json.fields.imageDataUrls, '至少需要 1 张图片示意（imageDataUrls）');
  await expectNothing();

  // blank / types / control chars / lengths still work alongside multi-image
  const blank = await post(bodyWith({ map: '  ', utility: '\t\n', throwName: '', text: ' ', side: ' ' }));
  assert.equal(blank.status, 400);
  assert.deepEqual(Object.keys(blank.json.fields).sort(), ['map', 'side', 'text', 'throwName', 'utility']);
  assert.ok(!('imageDataUrls' in blank.json.fields));
  assert.equal((await post(bodyWith({ map: 'm'.repeat(81) }))).status, 400);
  assert.equal((await post(bodyWith({ utility: 'u'.repeat(121) }))).status, 400);
  assert.equal((await post(bodyWith({ throwName: 't'.repeat(121) }))).status, 400);
  assert.equal((await post(bodyWith({ text: 'x'.repeat(20001) }))).status, 400);
  assert.match((await post(bodyWith({ text: 'ok\u0000' }))).json.fields.text, /控制字符/);
  assert.equal((await post(bodyWith({ side: 'ct' }))).json.fields.side, '阵营只能是 CT 或 T');
  assert.equal((await post(bodyWith({ map: 123 }))).json.fields.map, '地图格式不正确，应为文本');
  await expectNothing();

  // imageDataUrls shape + count
  for (const bad of ['not-array', {}, 123, null]) {
    // null is treated as "not provided"? hasOwn + null -> not array -> shape error
    const res = await post(bodyWith({ imageDataUrls: bad }));
    assert.equal(res.status, 400, `shape ${JSON.stringify(bad)}`);
    assert.match(res.json.fields.imageDataUrls, /应为图片 data URL 数组|至少需要 1 张图片示意/, `shape ${JSON.stringify(bad)} message`);
  }
  const thirteen = await post(bodyWith({ utility: 'too-many', imageDataUrls: Array.from({ length: 13 }, () => png) }));
  assert.equal(thirteen.status, 400);
  assert.equal(thirteen.json.fields.imageDataUrls, '图片数量不能超过 12 张（当前 13 张）');
  await expectNothing();

  // image validation errors under fields.imageDataUrls; mixed valid+invalid writes nothing
  const svgBytes = await fsp.readFile(INVALID_FILES.svg);
  const fakeText = await fsp.readFile(INVALID_FILES.fakeTextPng);
  const pngAsJpg = await fsp.readFile(INVALID_FILES.fakePngAsJpg);
  const cases = [
    ['SVG declared as SVG', [bufferToDataUrl(svgBytes, 'image/svg+xml')], 400, /不支持 SVG 图片/],
    ['SVG bytes as PNG', [bufferToDataUrl(svgBytes, 'image/png')], 400, /无法识别图片内容/],
    ['text as PNG', [bufferToDataUrl(fakeText, 'image/png')], 400, /无法识别图片内容/],
    ['PNG bytes as JPEG', [bufferToDataUrl(pngAsJpg, 'image/jpeg')], 400, /图片内容与声明的格式不一致（声明为 JPEG，实际为 PNG）/],
    ['empty payload', ['data:image/png;base64,'], 400, /图片内容为空/],
    ['bad base64', ['data:image/png;base64,!!!!'], 400, /图片 base64 数据无效/],
    ['not a data URL', ['not-a-data-url'], 400, /图片数据格式无效/],
    ['unsupported bmp', ['data:image/bmp;base64,AAAA'], 400, /仅支持 PNG \/ JPEG \/ WebP \/ GIF \/ AVIF/],
    ['mixed valid + invalid (indexed)', [png, 'data:image/png;base64,AAAA'], 400, /第 2 张新图片：无法识别图片内容/],
    ['JSON item type', [{ foo: 1 }], 400, /图片数据格式无效/],
  ];
  let i = 0;
  for (const [label, imageDataUrls, status, match] of cases) {
    i += 1;
    const res = await post(bodyWith({ utility: `img-reject-${i}`, imageDataUrls }));
    assert.equal(res.status, status, `${label}: status (${res.text.slice(0, 200)})`);
    assert.match(res.json.fields?.imageDataUrls ?? '', match, `${label}: fields.imageDataUrls`);
    assert.match(res.json.error, match, `${label}: top-level error`);
  }
  await expectNothing();
  const rawBefore = await fsp.readFile(ws.dataFile, 'utf8');

  // per-image limit: 12 MiB + 1 decoded -> 413 (imageDataUrls)
  const bigPng = Buffer.alloc(12 * 1024 * 1024 + 1);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bigPng, 0);
  const bigDataUrl = bufferToDataUrl(bigPng, 'image/png');
  const tooBig = await post(bodyWith({ utility: 'oversize-image', imageDataUrls: [bigDataUrl] }));
  assert.equal(tooBig.status, 413, `oversize image -> 413 (got ${tooBig.status}: ${tooBig.text.slice(0, 200)})`);
  assert.match(tooBig.json.fields.imageDataUrls, /图片过大/);
  assert.match(tooBig.json.fields.imageDataUrls, /最大允许 12 MB/);
  await expectNothing();

  // total NEW images > 64 MiB -> 413 (6 × 11 MiB = 66 MiB; body ~88 MiB < 96 MiB)
  const elevenMiB = Buffer.alloc(11 * 1024 * 1024);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(elevenMiB, 0);
  const elevenUrl = bufferToDataUrl(elevenMiB, 'image/png');
  const tooMuchTotal = await post(bodyWith({ utility: 'oversize-total', imageDataUrls: Array.from({ length: 6 }, () => elevenUrl) }));
  assert.equal(tooMuchTotal.status, 413, `new total >64MiB -> 413 (got ${tooMuchTotal.status}: ${tooMuchTotal.text.slice(0, 200)})`);
  assert.match(tooMuchTotal.json.fields.imageDataUrls, /新增图片总大小不能超过 64 MB/);
  await expectNothing();

  // body > 96 MiB -> 413 generic; server healthy afterwards
  const hugeBody = Buffer.alloc(96 * 1024 * 1024 + 4096, 0x78);
  const bodyTooBig = await http(base, '/api/utilities', { method: 'POST', rawBody: hugeBody, contentType: 'application/json' });
  assert.equal(bodyTooBig.status, 413, `body >96MiB -> 413 (got ${bodyTooBig.status}: ${bodyTooBig.text.slice(0, 120)})`);
  assert.match(bodyTooBig.json.error, /请求体过大/);
  assert.equal((await http(base, '/api/health')).status, 200);
  assert.equal(await fsp.readFile(ws.dataFile, 'utf8'), rawBefore, 'rejected creates never rewrite data');

  // boundary: exactly 12 images accepted; 12 + 1 rejected; each at 12 MiB? (covered by per-image/total tests)
  const twelve = await post(bodyWith({ utility: 'twelve-images', imageDataUrls: Array.from({ length: 12 }, () => png) }));
  assert.equal(twelve.status, 201, twelve.text.slice(0, 300));
  assert.equal(twelve.json.item.images.length, 12);
  assert.equal(new Set(twelve.json.item.images).size, 12);
  assert.equal((await listUploads(ws.docsDir)).length, 12);
  const twelveFile = path.join(ws.docsDir, twelve.json.item.images[0]);
  assert.ok(await exists(twelveFile));

  // duplicate tuple with new images: 409, no extra uploads (checked before writes)
  const uploadsBeforeDup = (await listUploads(ws.docsDir)).length;
  const dup = await post(bodyWith({ utility: 'twelve-images', imageDataUrls: [png] }));
  assert.equal(dup.status, 409);
  assert.match(dup.json.error, /已存在相同的道具 Profile/);
  assert.equal((await listUploads(ws.docsDir)).length, uploadsBeforeDup, 'duplicate rejected before writing uploads');
  const dupCase = await post(bodyWith({ map: 'validation map', utility: 'TWELVE-IMAGES', imageDataUrls: [png] }));
  assert.equal(dupCase.status, 409);
  assert.equal((await listUploads(ws.docsDir)).length, uploadsBeforeDup);

  // accepted boundary: 120-emoji utility + 80-char map + 20000-char text + two images
  const boundary = await post({
    map: '地'.repeat(80), side: 'CT', utility: '🎯'.repeat(120), throwName: '丢'.repeat(120), text: '段'.repeat(20000),
    imageDataUrls: [png, await fixtureImageDataUrl('avif')],
  });
  assert.equal(boundary.status, 201, boundary.text.slice(0, 300));
  assert.equal(boundary.json.item.images.length, 2);
  assert.equal(Array.from(boundary.json.item.text).length, 20000);
});

/* ========================================================================== */
/* 4. Update: keepImages, append, legacy compat, limits, cleanup, shared refs   */
/* ========================================================================== */

test('update: keepImages subset/reorder, append new images, legacy imageDataUrl, limits, no partial writes, shared/seed cleanup, conflicts', async (t) => {
  const { ws, base } = await boot(t, { fixtures: false, name: 'update' });
  const cardA = await fixtureImageDataUrl('cardA');
  const gif = await fixtureImageDataUrl('gif');
  const tall = await fixtureImageDataUrl('tall');
  const webp = await fixtureImageDataUrl('webp');
  const square = await fixtureImageDataUrl('square');

  const item = await createOk(base, {
    map: 'Mirage', side: 'CT', utility: 'A道具', throwName: 'A丢法', text: 'v1', imageDataUrls: [cardA, gif, tall],
  });
  const [imgA, imgB, imgC] = item.images;
  assert.equal(item.images.length, 3);
  const abs = (p) => path.join(ws.docsDir, p);

  // --- text-only update keeps all images untouched, no upload writes ---
  await sleep(25);
  const textOnly = await putItem(base, item.id, { text: 'v2\n\n\tTab & <script>alert(1)</script> & 🎯' });
  assert.equal(textOnly.status, 200, textOnly.text);
  let cur = textOnly.json.item;
  assertItemShape(cur);
  assert.deepEqual(cur.images, item.images, 'text-only update preserves image order');
  assert.equal(cur.createdAt, item.createdAt);
  assert.ok(Date.parse(cur.updatedAt) > Date.parse(item.updatedAt));
  assert.equal((await listUploads(ws.docsDir)).length, 3);

  // --- keepImages reorder + subset: keep [C, A]; B becomes unreferenced -> deleted ---
  await sleep(25);
  const reorder = await putItem(base, item.id, { keepImages: [imgC, imgA] });
  assert.equal(reorder.status, 200, reorder.text);
  cur = reorder.json.item;
  assert.deepEqual(cur.images, [imgC, imgA], 'keepImages order is honoured');
  assert.equal(await exists(abs(imgB)), false, 'omitted image B is cleaned up');
  assert.ok(await exists(abs(imgA)));
  assert.ok(await exists(abs(imgC)));
  assert.equal((await listUploads(ws.docsDir)).length, 2);
  assert.equal(cur.createdAt, item.createdAt);
  assert.equal(cur.text, textOnly.json.item.text);

  // --- omitted keepImages + new imageDataUrls appends ---
  const append = await putItem(base, item.id, { imageDataUrls: [webp] });
  assert.equal(append.status, 200, append.text);
  cur = append.json.item;
  assert.equal(cur.images.length, 3);
  assert.deepEqual(cur.images.slice(0, 2), [imgC, imgA], 'kept images stay first in order');
  assert.match(cur.images[2], /\.webp$/);
  assert.equal((await listUploads(ws.docsDir)).length, 3);

  // --- legacy imageDataUrl appends one image when imageDataUrls absent ---
  const legacyAppend = await putItem(base, item.id, { imageDataUrl: square });
  assert.equal(legacyAppend.status, 200, legacyAppend.text);
  cur = legacyAppend.json.item;
  assert.equal(cur.images.length, 4);
  assert.match(cur.images[3], /\.jpg$/);

  // --- both present: imageDataUrls wins (legacy imageDataUrl ignored) ---
  const both = await putItem(base, item.id, { imageDataUrls: [gif], imageDataUrl: square });
  assert.equal(both.status, 200, both.text);
  cur = both.json.item;
  assert.equal(cur.images.length, 5);
  assert.match(cur.images[4], /\.gif$/);
  assert.equal(cur.images.filter((p) => p.endsWith('.gif')).length, 1, 'exactly one gif appended (legacy square ignored)');

  // --- keepImages [] + new image: replaces all images; old uploads cleaned ---
  const beforeReplace = cur.images;
  const replace = await putItem(base, item.id, { keepImages: [], imageDataUrls: [webp] });
  assert.equal(replace.status, 200, replace.text);
  cur = replace.json.item;
  assert.equal(cur.images.length, 1);
  assert.match(cur.images[0], /\.webp$/);
  for (const old of beforeReplace) assert.equal(await exists(abs(old)), false, `old upload ${old} removed`);
  assert.equal((await listUploads(ws.docsDir)).length, 1);

  // --- keepImages [] with no new image -> 400; both image fields flagged ---
  const zero = await putItem(base, item.id, { keepImages: [] });
  assert.equal(zero.status, 400);
  assert.deepEqual(Object.keys(zero.json.fields).sort(), ['imageDataUrls', 'keepImages']);
  assert.match(zero.json.error, /至少需要保留或添加 1 张图片示意/);
  assert.match(zero.json.error, /不能移除全部当前图片（除非同时添加新图片）/);
  assert.deepEqual((await getData(base)).items[0].images, cur.images, 'rejected update leaves images untouched');

  // --- invalid keepImages -> 400 fields.keepImages only; no uploads changed ---
  const current = cur.images[0];
  const keepCases = [
    ['not array', 'nope', /应为图片路径数组/],
    ['non-string entry', [123], /第 1 项不是字符串/],
    ['duplicate entry', [current, current], /存在重复的图片路径/],
    ['unknown path', ['assets/images/uploads/00000000-0000-4000-8000-000000000000.png'], /包含不存在的图片路径/],
  ];
  for (const [label, value, match] of keepCases) {
    const res = await putItem(base, item.id, { keepImages: value, imageDataUrls: [gif] });
    assert.equal(res.status, 400, `keepImages ${label}`);
    assert.deepEqual(Object.keys(res.json.fields).sort(), ['keepImages'], `keepImages ${label}: only keepImages field`);
    assert.match(res.json.fields.keepImages, match, `keepImages ${label}`);
    assert.equal((await listUploads(ws.docsDir)).length, 1, `keepImages ${label}: no new upload written`);
  }
  assert.deepEqual((await getData(base)).items[0].images, cur.images);

  // --- invalid new image with valid kept images -> 400, no partial writes ---
  const badNew = await putItem(base, item.id, { keepImages: [current], imageDataUrls: [gif, 'data:image/png;base64,AAAA'] });
  assert.equal(badNew.status, 400);
  assert.deepEqual(Object.keys(badNew.json.fields).sort(), ['imageDataUrls']);
  assert.match(badNew.json.fields.imageDataUrls, /第 2 张新图片：无法识别图片内容/);
  assert.equal((await listUploads(ws.docsDir)).length, 1, 'no partial uploads written when one new image is invalid');
  assert.deepEqual((await getData(base)).items[0].images, cur.images);

  // --- oversize NEW image on PUT -> 413, no partial writes; item unchanged ---
  const bigPng = Buffer.alloc(12 * 1024 * 1024 + 1);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bigPng, 0);
  const bigUrl = bufferToDataUrl(bigPng, 'image/png');
  const oversize = await putItem(base, item.id, { keepImages: [current], imageDataUrls: [gif, bigUrl] });
  assert.equal(oversize.status, 413);
  assert.match(oversize.json.fields.imageDataUrls, /第 2 张新图片：图片过大/);
  assert.deepEqual((await getData(base)).items[0].images, cur.images);
  assert.equal((await listUploads(ws.docsDir)).length, 1);

  // --- no fields / unknown fields -> 400 with new message; 404 ---
  const noFields = await putItem(base, item.id, {});
  assert.equal(noFields.status, 400);
  assert.equal(noFields.json.error, '没有可更新的字段，请至少提供一项修改（map / side / utility / throwName / text / keepImages / imageDataUrls）');
  assert.equal((await putItem(base, item.id, { foo: 'bar', id: 'hacked' })).status, 400);
  const missingId = crypto.randomUUID();
  const notFound = await putItem(base, missingId, { text: 'x' });
  assert.equal(notFound.status, 404);
  assert.equal(notFound.json.error, `未找到该道具 Profile（id：${missingId}），可能已被删除`);

  // --- duplicate conflict on update (target tuple belongs to B) does not write uploads ---
  const other = await createOk(base, { map: 'Mirage', side: 'T', utility: 'B道具', throwName: 'B丢法', text: 'b', imageDataUrls: [cardA] });
  const uploadsBeforeConflict = (await listUploads(ws.docsDir)).length;
  const conflict = await putItem(base, item.id, { map: 'Mirage', side: 'T', utility: 'B道具', throwName: 'B丢法', imageDataUrls: [gif] });
  assert.equal(conflict.status, 409);
  assert.match(conflict.json.error, /已存在相同的道具 Profile/);
  assert.equal((await listUploads(ws.docsDir)).length, uploadsBeforeConflict, 'conflicting update must not write new uploads');

  // --- 12-image ceiling on update ---
  const twelveItem = await createOk(base, {
    map: 'Dust2', side: 'T', utility: '上限十二', throwName: '十二丢法', text: '12', imageDataUrls: Array.from({ length: 12 }, () => cardA),
  });
  assert.equal(twelveItem.images.length, 12);
  const thirteen = await putItem(base, twelveItem.id, { imageDataUrls: [gif] });
  assert.equal(thirteen.status, 400);
  assert.deepEqual(Object.keys(thirteen.json.fields).sort(), ['imageDataUrls']);
  assert.equal(thirteen.json.fields.imageDataUrls, '图片总数不能超过 12 张（保留 12 张 + 新增 1 张）');
  assert.deepEqual((await getData(base)).items.find((entry) => entry.id === twelveItem.id).images, twelveItem.images);
  // keepImages 12 + no new: no-op allowed
  const keepTwelve = await putItem(base, twelveItem.id, { keepImages: twelveItem.images });
  assert.equal(keepTwelve.status, 200);
  assert.deepEqual(keepTwelve.json.item.images, twelveItem.images);

  // --- shared references: removing an image from one item keeps it while another references it ---
  const itemX = await createOk(base, { map: 'Nuke', side: 'CT', utility: '共享图 X', throwName: '共享丢法 X', text: 'x', imageDataUrls: [cardA, gif] });
  const itemY = await createOk(base, { map: 'Nuke', side: 'T', utility: '共享图 Y', throwName: '共享丢法 Y', text: 'y', imageDataUrls: [webp] });
  const sharedImg = itemX.images[0];
  const onlyXImg = itemX.images[1];
  const data = await getData(base);
  data.items.find((entry) => entry.id === itemY.id).images = [sharedImg, itemY.images[0]];
  await writeDataFile(ws.docsDir, data);
  assert.equal((await listUploads(ws.docsDir)).filter((name) => name === path.basename(onlyXImg)).length, 1);
  // Remove sharedImg from X (keep onlyXImg): sharedImg still referenced by Y -> must stay; onlyXImg stays.
  const removeShared = await putItem(base, itemX.id, { keepImages: [onlyXImg] });
  assert.equal(removeShared.status, 200, removeShared.text);
  assert.ok(await exists(abs(sharedImg)), 'shared image kept while Y references it');
  assert.ok(await exists(abs(onlyXImg)));
  // Delete Y: sharedImg's last reference disappears with the item -> removed; Y's own webp also removed.
  const delY = await deleteItem(base, itemY.id);
  assert.equal(delY.status, 200);
  assert.deepEqual(delY.json.imagesRemoved, [sharedImg, data.items.find((entry) => entry.id === itemY.id).images[1]], 'imagesRemoved reports actually unlinked uploads in item order');
  assert.equal(await exists(abs(sharedImg)), false, 'shared image removed when last referencing item is deleted');
  // Delete X: onlyXImg removed.
  const delX = await deleteItem(base, itemX.id);
  assert.deepEqual(delX.json.imagesRemoved, [onlyXImg]);
  assert.equal(await exists(abs(onlyXImg)), false);

  // --- seed (non-upload) images are never reported/removed: fixture item ---
  const wsF = await createTempWorkspace({ fixtures: true, name: 'update-seed' });
  const srvF = await startServer({ docsDir: wsF.docsDir, repoDir: wsF.repoDir });
  t.after(async () => {
    await srvF.stop();
    await wsF.cleanup();
  });
  const seedImage = 'assets/images/fixtures/wide-1600x500.png';
  const seedPath = path.join(wsF.docsDir, seedImage);
  const seedSha = crypto.createHash('sha256').update(await fsp.readFile(seedPath)).digest('hex');
  const seedDel = await deleteItem(srvF.baseUrl, 'mirage-ct-a-retake-ct');
  assert.equal(seedDel.status, 200);
  assert.deepEqual(seedDel.json.imagesRemoved, [], 'seed fixture images are never reported as removed');
  assert.equal(await exists(seedPath), true);
  assert.equal(crypto.createHash('sha256').update(await fsp.readFile(seedPath)).digest('hex'), seedSha);
});

/* ========================================================================== */
/* 5. Delete: imagesRemoved, cleanup, 404                                       */
/* ========================================================================== */

test('delete: removes item, unlinks all unreferenced uploads in order, reports imagesRemoved; 404 on repeat', async (t) => {
  const { ws, base } = await boot(t, { fixtures: false, name: 'delete' });
  const item = await createOk(base, {
    map: 'Ancient', side: 'CT', utility: '删除测试', throwName: '删除丢法', text: 'bye',
    imageDataUrls: [await fixtureImageDataUrl('cardA'), await fixtureImageDataUrl('gif'), await fixtureImageDataUrl('avif')],
  });
  assert.equal(item.images.length, 3);
  for (const image of item.images) assert.ok(await exists(path.join(ws.docsDir, image)));

  // DELETE without JSON content-type -> 415, still there
  assert.equal((await http(base, `/api/utilities/${item.id}`, { method: 'DELETE' })).status, 415);
  assert.equal((await getData(base)).items.length, 1);

  const del = await deleteItem(base, item.id);
  assert.equal(del.status, 200);
  assert.deepEqual(Object.keys(del.json).sort(), ['deletedId', 'imagesRemoved']);
  assert.equal(del.json.deletedId, item.id);
  assert.deepEqual(del.json.imagesRemoved, item.images, 'reports unlinked uploads in item order');
  for (const image of item.images) {
    assert.equal(await exists(path.join(ws.docsDir, image)), false, `${image} unlinked`);
    assert.equal((await http(base, `/${image}`)).status, 404);
  }
  assert.deepEqual(await listUploads(ws.docsDir), []);
  assert.deepEqual((await getData(base)).items, []);

  const again = await deleteItem(base, item.id);
  assert.equal(again.status, 404);
  assert.equal(again.json.error, `未找到该道具 Profile（id：${item.id}），可能已被删除`);
  assert.equal((await deleteItem(base, crypto.randomUUID())).status, 404);
  // data file still valid, no temp files
  const rawItems = JSON.parse(await fsp.readFile(ws.dataFile, 'utf8')).items;
  assert.deepEqual(rawItems, []);
  assert.deepEqual(await fsp.readdir(path.dirname(ws.dataFile)), ['utilities.json']);
});

/* ========================================================================== */
/* 6. Legacy fixtures: canonical GET over legacy data, raw legacy static file   */
/* ========================================================================== */

test('legacy fixtures: 20 legacy image rows normalised to canonical images[] on GET; static JSON stays legacy; seed cleanup protected; dirty tracking', async (t) => {
  const { ws, base } = await boot(t, { fixtures: true, name: 'fixtures' });
  const fixtureJson = await readFixtureJson();
  const fixtureRaw = await fsp.readFile(path.join(ws.docsDir, 'data', 'utilities.json'));

  // GET canonical
  const data = await getData(base);
  assert.equal(data.items.length, 20);
  for (const [index, rawItem] of fixtureJson.items.entries()) {
    const item = data.items[index];
    assertItemShape(item);
    assert.equal('image' in item, false, `fixture[${index}] canonical: no image key`);
    assert.deepEqual(item.images, [rawItem.image], `fixture[${index}] legacy image normalised to [image]`);
    for (const field of ['id', 'map', 'side', 'utility', 'throwName', 'text', 'createdAt', 'updatedAt']) {
      assert.equal(item[field], rawItem[field], `fixture[${index}] ${field}`);
    }
  }
  assert.equal(data.updatedAt, fixtureJson.updatedAt);

  // static data file still legacy (the static frontend reads docs/data/utilities.json directly)
  const raw = await http(base, '/data/utilities.json');
  assert.equal(raw.status, 200);
  assert.ok(raw.buf.equals(fixtureRaw), 'static data stays byte-identical legacy fixture JSON');
  assert.ok(raw.json.items.every((item) => typeof item.image === 'string' && !('images' in item)), 'fixtures remain legacy image on disk');

  // images served; missing.png 404
  const uniqueImages = [...new Set(fixtureJson.items.map((item) => item.image))];
  assert.equal(uniqueImages.length, 12);
  for (const imagePath of uniqueImages) {
    const res = await http(base, `/${imagePath}`);
    if (imagePath.endsWith('missing.png')) {
      assert.equal(res.status, 404);
      continue;
    }
    assert.equal(res.status, 200, imagePath);
    assert.equal(res.headers.get('content-type'), mimeForPath(imagePath));
    assert.ok(res.buf.equals(await fsp.readFile(path.join(ws.docsDir, imagePath))));
  }
  assert.equal(await exists(path.join(ws.docsDir, 'assets/images/fixtures/missing.png')), false);

  // clean as committed
  let status = await http(base, '/api/status');
  assert.equal(status.json.dirty, 0);
  assert.equal(status.json.branch, 'main');

  // creating a canonical multi-image item makes data + uploads dirty; status.dirty == porcelain lines
  const created = await createOk(base, {
    map: 'Overpass', side: 'CT', utility: '夹具库多图新增', throwName: '新增丢法', text: '新增 <script>alert(1)</script>',
    imageDataUrls: [await fixtureImageDataUrl('cardA'), await fixtureImageDataUrl('webp')],
  });
  assert.equal(created.images.length, 2);
  status = await http(base, '/api/status');
  assert.equal(status.json.dirty, porcelainCount(ws.repoDir));
  assert.ok(status.json.dirty >= 2);
  assert.equal((await listUploads(ws.docsDir)).length, 2);

  // delete cleans uploads
  const delCreated = await deleteItem(base, created.id);
  assert.equal(delCreated.status, 200);
  assert.deepEqual(delCreated.json.imagesRemoved, created.images);
  assert.deepEqual(await listUploads(ws.docsDir), []);

  // reset working tree
  git(['checkout', '--', 'docs/data/utilities.json'], ws.repoDir);
  assert.equal((await http(base, '/api/status')).json.dirty, 0);

  // delete legacy fixture item: seed image is NOT removed/reported
  const delSeed = await deleteItem(base, 'mirage-ct-a-retake-ct');
  assert.equal(delSeed.status, 200);
  assert.deepEqual(delSeed.json.imagesRemoved, []);
  assert.ok(await exists(path.join(ws.docsDir, 'assets/images/fixtures/wide-1600x500.png')));
  // missing-image fixture item: nothing removed/reported
  const delMissing = await deleteItem(base, 'nuke-ct-a-retake-missing-image');
  assert.equal(delMissing.status, 200);
  assert.deepEqual(delMissing.json.imagesRemoved, []);

  // update text on a legacy fixture item: canonical rewrite (images, no legacy image), seed image kept
  const squareItem = fixtureJson.items.find((item) => item.id === 'mirage-t-a-ct-a-ramp');
  const upd = await putItem(base, squareItem.id, { text: '保留夹具图片的文字更新' });
  assert.equal(upd.status, 200, upd.text);
  assert.deepEqual(upd.json.item.images, ['assets/images/fixtures/square-900x900.jpg']);
  assert.equal('image' in upd.json.item, false);
  assert.equal(upd.json.item.createdAt, squareItem.createdAt);
  assert.ok(await exists(path.join(ws.docsDir, 'assets/images/fixtures/square-900x900.jpg')));
  const afterData = await readDataFile(ws.docsDir);
  assert.equal(afterData.items.length, 18);
  assert.ok(afterData.items.every((item) => Array.isArray(item.images) && !('image' in item)), 'write rewrites all rows canonical');
  assert.ok(afterData.items.find((item) => item.id === squareItem.id).images[0].startsWith('assets/images/fixtures/'));
  assert.equal((await fsp.readdir(path.join(ws.docsDir, 'assets/images/fixtures'))).length, 11);
});

/* ========================================================================== */
/* 7. Data-file normalisation: legacy / canonical / both / zero images         */
/* ========================================================================== */

test('data file read/write: legacy image, canonical images, both present (images wins), zero images; next write canonicalises legacy rows', async (t) => {
  const { ws, base } = await boot(t, { fixtures: true, name: 'normalise' });
  const now = '2026-12-15T10:30:00.000Z';
  const itemBase = { side: 'CT', utility: '归一化', throwName: '丢法', text: 'x', createdAt: now, updatedAt: now };
  const mixed = {
    version: 1,
    updatedAt: now,
    items: [
      { ...itemBase, id: 'legacy-only', map: 'Mirage', image: 'assets/images/fixtures/card-a-orange-1200x800.png' },
      { ...itemBase, id: 'canonical-only', map: 'Inferno', images: ['assets/images/fixtures/card-b-blue-1200x800.png', 'assets/images/fixtures/card-c-sage-1200x800.png'] },
      { ...itemBase, id: 'both-present', map: 'Dust2', side: 'T', image: 'assets/images/fixtures/card-d-sand-1200x800.png', images: ['assets/images/fixtures/gif-900x600.gif'] },
      { ...itemBase, id: 'zero-images', map: 'Nuke', side: 'T', images: [] },
    ],
  };
  await writeDataFile(ws.docsDir, mixed);

  const data = await getData(base);
  assert.equal(data.items.length, 4);
  const byId = new Map(data.items.map((item) => [item.id, item]));
  assert.deepEqual(byId.get('legacy-only').images, ['assets/images/fixtures/card-a-orange-1200x800.png']);
  assert.equal('image' in byId.get('legacy-only'), false);
  assert.deepEqual(byId.get('canonical-only').images, ['assets/images/fixtures/card-b-blue-1200x800.png', 'assets/images/fixtures/card-c-sage-1200x800.png']);
  assert.deepEqual(byId.get('both-present').images, ['assets/images/fixtures/gif-900x600.gif'], 'both present -> images wins');
  assert.deepEqual(byId.get('zero-images').images, [], 'empty images[] stays an empty array on read');
  for (const item of data.items) {
    if (item.images.length > 0) assertItemShape(item);
    else assert.equal('image' in item, false);
  }

  // A write rewrites every legacy row to canonical images (no legacy image remains anywhere).
  const upd = await putItem(base, 'legacy-only', { text: 'updated' });
  assert.equal(upd.status, 200, upd.text);
  assert.deepEqual(upd.json.item.images, ['assets/images/fixtures/card-a-orange-1200x800.png']);
  const after = await readDataFile(ws.docsDir);
  assert.ok(after.items.every((item) => Array.isArray(item.images) && !('image' in item)), 'all rows canonical after a write');
  assert.deepEqual(after.items.find((item) => item.id === 'both-present').images, ['assets/images/fixtures/gif-900x600.gif']);
  assert.deepEqual(after.items.find((item) => item.id === 'zero-images').images, []);
  // seed image untouched by the legacy -> canonical rewrite
  assert.ok(await exists(path.join(ws.docsDir, 'assets/images/fixtures/card-a-orange-1200x800.png')));
});

/* ========================================================================== */
/* 8. Publish: multi-image commit + push, clean, unpushed, failure/retry, branch */
/* ========================================================================== */

test('publish: multi-image commit+push to bare remote, remote tree/data match, clean, unpushed commit, failure/retry, branch guards', async (t) => {
  const { ws, base, origin } = await boot(t, { fixtures: true, name: 'publish' });
  const { repoDir, remoteDir } = ws;

  const head0 = localHead(repoDir);
  const clean0 = await publish(base, { Origin: origin });
  assert.equal(clean0.status, 200);
  assert.deepEqual(clean0.json, { status: 'clean', message: '没有待发布的修改' });
  assert.equal(localHead(repoDir), head0);

  // create a 2-image item; publish
  const created = await createOk(base, {
    map: 'Overpass', side: 'CT', utility: '发布多图道具', throwName: '发布多图丢法', text: '发布文字 <script>alert(1)</script>',
    imageDataUrls: [await fixtureImageDataUrl('cardA'), await fixtureImageDataUrl('webp')],
  });
  assert.equal(created.images.length, 2);
  const beforePublish = await http(base, '/api/status');
  assert.equal(beforePublish.json.dirty, porcelainCount(repoDir));
  assert.ok(beforePublish.json.dirty > 0);

  const pub1 = await publish(base, { Origin: origin });
  assert.equal(pub1.status, 200, pub1.text);
  assert.equal(pub1.json.status, 'pushed');
  assert.equal(pub1.json.commit.subject, 'chore: 更新 CS2 道具池');
  const head1 = localHead(repoDir);
  assert.equal(head1, pub1.json.commit.hash);
  assert.equal(gitOut(['rev-parse', 'HEAD^'], repoDir), head0);
  assert.equal(porcelainCount(repoDir), 0);
  assert.equal(remoteMain(remoteDir), head1);
  assert.equal(remoteTree(remoteDir), localTree(repoDir));
  const remoteData = JSON.parse(await gitBlobAtRef(remoteDir, 'main', 'docs/data/utilities.json'));
  assert.equal(remoteData.items.length, 21);
  assert.ok(remoteData.items.every((item) => Array.isArray(item.images) && !('image' in item)), 'remote data canonical');
  assert.deepEqual(remoteData.items.find((item) => item.id === created.id), created);
  const remoteSources = [FIXTURE_IMAGES.cardA, FIXTURE_IMAGES.webp];
  for (const [index, imagePath] of created.images.entries()) {
    const remoteBlob = await gitShowBuffer(remoteDir, 'main', `docs/${imagePath}`);
    assert.ok(remoteBlob.equals(await fsp.readFile(remoteSources[index])), `remote contains upload ${index + 1}`);
  }
  const status1 = await http(base, '/api/status');
  assert.equal(status1.json.dirty, 0);
  assert.equal(status1.json.ahead, 0);
  assert.equal(status1.json.lastCommit.hash, head1);
  assert.equal((await publish(base, { Origin: origin })).json.status, 'clean');
  assert.equal(localHead(repoDir), head1);

  // unpushed local commit -> pushed without a new commit
  const created2 = await createOk(base, { map: 'Nuke', side: 'T', utility: '本地待推送', throwName: '待推送丢法', text: 'x', imageDataUrls: [await fixtureImageDataUrl('cardB'), await fixtureImageDataUrl('gif')] });
  git(['add', '-A'], repoDir);
  git(['commit', '-m', 'local pre-existing commit'], repoDir);
  const head2 = localHead(repoDir);
  const s2 = await http(base, '/api/status');
  assert.equal(s2.json.dirty, 0);
  assert.equal(s2.json.ahead, 1);
  const pub2 = await publish(base, { Origin: origin });
  assert.equal(pub2.status, 200, pub2.text);
  assert.equal(pub2.json.commit.hash, head2);
  assert.equal(localHead(repoDir), head2);
  assert.equal(remoteMain(remoteDir), head2);
  assert.equal(remoteTree(remoteDir), localTree(repoDir));
  const remoteData2 = JSON.parse(await gitBlobAtRef(remoteDir, 'main', 'docs/data/utilities.json'));
  assert.deepEqual(remoteData2.items.find((item) => item.id === created2.id), created2);
  for (const imagePath of created2.images) {
    const blob = await gitShowBuffer(remoteDir, 'main', `docs/${imagePath}`);
    assert.ok(blob.length > 0);
  }

  // failure path: broken remote -> 502 + detail + commit retained; retry pushes retained commit
  const created3 = await createOk(base, { map: 'Ancient', side: 'T', utility: '失败保留多图', throwName: '失败丢法', text: 'x', imageDataUrls: [await fixtureImageDataUrl('cardC'), await fixtureImageDataUrl('large')] });
  const brokenRemote = path.join(ws.root, 'does-not-exist', 'missing.git');
  git(['remote', 'set-url', 'origin', brokenRemote], repoDir);
  const failed = await publish(base, { Origin: origin });
  assert.equal(failed.status, 502, failed.text.slice(0, 300));
  assert.equal(failed.json.status, 'push_failed');
  assert.match(failed.json.error, /修改已在本地提交/);
  assert.match(failed.json.detail, /fatal:|does not appear to be a git repository|Could not read/i);
  const head3 = localHead(repoDir);
  assert.equal(failed.json.commit.hash, head3);
  assert.notEqual(head3, head2);
  assert.equal(remoteMain(remoteDir), head2, 'failed push leaves remote untouched');
  const s3 = await http(base, '/api/status');
  assert.equal(s3.json.ahead, 1);
  assert.equal(s3.json.dirty, 0);
  git(['remote', 'set-url', 'origin', remoteDir], repoDir);
  const retry = await publish(base, { Origin: origin });
  assert.equal(retry.status, 200, retry.text);
  assert.equal(retry.json.commit.hash, head3);
  assert.equal(localHead(repoDir), head3);
  assert.equal(remoteMain(remoteDir), head3);
  assert.equal(remoteTree(remoteDir), localTree(repoDir));
  const remoteData3 = JSON.parse(await gitBlobAtRef(remoteDir, 'main', 'docs/data/utilities.json'));
  assert.deepEqual(remoteData3.items.find((item) => item.id === created3.id), created3);
  for (const imagePath of created3.images) assert.ok((await gitShowBuffer(remoteDir, 'main', `docs/${imagePath}`)).length > 0);
  assert.equal((await http(base, '/api/status')).json.ahead, 0);

  // branch guards
  git(['checkout', '-b', 'feature-branch'], repoDir);
  await fsp.appendFile(path.join(ws.docsDir, 'data', 'utilities.json'), '\n', 'utf8');
  const headOnFeature = localHead(repoDir);
  const remoteBeforeFeature = remoteMain(remoteDir);
  const feature = await publish(base, { Origin: origin });
  assert.equal(feature.status, 409);
  assert.match(feature.json.error, /不是 main/);
  assert.equal(localHead(repoDir), headOnFeature);
  assert.equal(remoteMain(remoteDir), remoteBeforeFeature);
  assert.ok((await http(base, '/api/status')).json.dirty > 0);
  git(['checkout', '--', 'docs/data/utilities.json'], repoDir);
  git(['checkout', 'main'], repoDir);
  git(['checkout', '--detach'], repoDir);
  const detached = await publish(base, { Origin: origin });
  assert.equal(detached.status, 409);
  assert.match(detached.json.error, /游离 HEAD/);
  git(['checkout', 'main'], repoDir);
  assert.equal((await publish(base, { Origin: origin })).json.status, 'clean');
  assert.equal((await http(base, '/api/status')).json.dirty, 0);
});

/* ========================================================================== */
/* 9. Empty pool lifecycle                                                      */
/* ========================================================================== */

test('empty pool lifecycle: clean, first multi-image item, delete-all, empty data publish', async (t) => {
  const { ws, base, origin } = await boot(t, { fixtures: false, name: 'empty-publish' });
  const { repoDir, remoteDir } = ws;
  assert.equal((await publish(base, { Origin: origin })).json.status, 'clean');

  const first = await createOk(base, { map: 'Mirage', side: 'CT', utility: '空池首条', throwName: '首条丢法', text: '空池里创建的第一条。', imageDataUrls: [await fixtureImageDataUrl('cardA'), await fixtureImageDataUrl('tall')] });
  assert.equal(first.images.length, 2);
  assert.equal((await listUploads(ws.docsDir)).length, 2);
  const pub1 = await publish(base, { Origin: origin });
  assert.equal(pub1.json.status, 'pushed');
  assert.equal(remoteMain(remoteDir), localHead(repoDir));
  assert.equal(remoteTree(remoteDir), localTree(repoDir));
  const remoteData = JSON.parse(await gitBlobAtRef(remoteDir, 'main', 'docs/data/utilities.json'));
  assert.deepEqual(remoteData.items, [first]);

  const del = await deleteItem(base, first.id);
  assert.equal(del.status, 200);
  assert.deepEqual(del.json.imagesRemoved, first.images);
  assert.deepEqual(await listUploads(ws.docsDir), []);
  assert.deepEqual((await readDataFile(ws.docsDir)).items, []);
  assert.equal((await http(base, '/api/status')).json.dirty, porcelainCount(repoDir));
  const pub2 = await publish(base, { Origin: origin });
  assert.equal(pub2.status, 200, pub2.text);
  assert.equal(pub2.json.status, 'pushed');
  assert.equal(remoteTree(remoteDir), localTree(repoDir));
  const remoteEmpty = JSON.parse(await gitBlobAtRef(remoteDir, 'main', 'docs/data/utilities.json'));
  assert.deepEqual(remoteEmpty.items, []);
  const remoteFiles = gitOut(['--git-dir', remoteDir, 'ls-tree', '-r', '--name-only', 'main'], REPO_ROOT).split(/\r?\n/);
  assert.equal(remoteFiles.some((file) => file.startsWith('docs/assets/images/uploads/')), false, 'deleted uploads not in remote tree');
  assert.equal((await http(base, '/api/status')).json.dirty, 0);
  assert.equal((await publish(base, { Origin: origin })).json.status, 'clean');
});

/* ========================================================================== */
/* 10. Concurrency                                                              */
/* ========================================================================== */

test('concurrent creates: multi-image items serialized, no lost updates, duplicate pair exactly one winner, no orphan uploads', async (t) => {
  const { ws, base } = await boot(t, { fixtures: false, name: 'concurrency' });
  const cardA = await fixtureImageDataUrl('cardA');
  const gif = await fixtureImageDataUrl('gif');
  const distinct = await Promise.all(
    ['Mirage', 'Inferno', 'Dust2', 'Nuke', 'Ancient'].map((map, index) =>
      postItem(base, { map, side: index % 2 === 0 ? 'CT' : 'T', utility: `并发道具 ${index}`, throwName: `并发丢法 ${index}`, text: `并发文本 ${index}`, imageDataUrls: [cardA, gif] })
    )
  );
  for (const res of distinct) {
    assert.equal(res.status, 201, res.text.slice(0, 200));
    assertItemShape(res.json.item);
    assert.equal(res.json.item.images.length, 2);
  }
  assert.equal(new Set(distinct.map((res) => res.json.item.id)).size, 5);
  let data = await getData(base);
  assert.equal(data.items.length, 5);
  assert.equal((await listUploads(ws.docsDir)).length, 10, '5 items × 2 images');

  const sameBody = { map: 'Overpass', side: 'CT', utility: '并发重复道具', throwName: '并发重复丢法', text: 'x', imageDataUrls: [cardA, gif] };
  const [r1, r2] = await Promise.all([http(base, '/api/utilities', { method: 'POST', body: sameBody }), http(base, '/api/utilities', { method: 'POST', body: sameBody })]);
  assert.deepEqual([r1.status, r2.status].sort((a, b) => a - b), [201, 409]);
  data = await getData(base);
  assert.equal(data.items.length, 6);
  assert.equal(data.items.filter((item) => item.utility === '并发重复道具').length, 1);
  assert.equal((await listUploads(ws.docsDir)).length, 12, 'losing duplicate writes no uploads');
  assert.equal((await getData(base)).items.find((item) => item.utility === '并发重复道具').images.length, 2);
});

/* ========================================================================== */
/* 11. Real repository purity                                                    */
/* ========================================================================== */

test('real repository is untouched: docs/data/utilities.json stays empty (77 B), no real uploads or QA commits', async (t) => {
  const baseline = JSON.parse(REAL_BASELINE.dataRaw.toString('utf8'));
  assert.deepEqual(baseline.items, [], 'real docs/data/utilities.json is the empty library');
  assert.equal(REAL_BASELINE.dataRaw.length, 77, 'real empty library is 77 bytes');

  const ws = await createTempWorkspace({ fixtures: false, name: 'real-readonly' });
  const server = await startServer({ docsDir: REAL_DOCS_DIR, repoDir: ws.repoDir });
  t.after(async () => {
    await server.stop();
    await ws.cleanup();
  });
  const base = server.baseUrl;
  assert.deepEqual((await getData(base)).items, [], 'real library remains empty');
  const raw = await http(base, '/data/utilities.json');
  assert.equal(raw.status, 200);
  assert.ok(raw.buf.equals(REAL_BASELINE.dataRaw), 'real data bytes unchanged');
  assert.equal((await http(base, '/')).status, 200);
  assert.equal((await http(base, '/admin')).status, 200);
  assert.equal((await http(base, '/assets/images/uploads/does-not-exist.png')).status, 404);
  await server.stop();

  const afterRaw = await fsp.readFile(REAL_DATA_FILE);
  assert.ok(afterRaw.equals(REAL_BASELINE.dataRaw), 'real docs/data/utilities.json byte-identical after run');
  assert.equal(afterRaw.length, 77);
  assert.deepEqual(JSON.parse(afterRaw.toString('utf8')).items, []);
  if (await exists(REAL_UPLOADS_DIR)) {
    assert.deepEqual(await fsp.readdir(REAL_UPLOADS_DIR), [], 'real uploads directory stays empty');
  }
  assert.equal(await exists(path.join(REAL_DOCS_DIR, 'assets', 'images', 'fixtures')), false, 'fixtures never copied into real docs');
  const realFiles = [];
  async function walk(dir) {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(abs);
      else realFiles.push(path.relative(REAL_DOCS_DIR, abs).replace(/\\/g, '/'));
    }
  }
  await walk(REAL_DOCS_DIR);
  assert.ok(!realFiles.some((file) => file.startsWith('assets/images/fixtures/') || file.startsWith('assets/images/uploads/')), `real docs has no fixture/upload images: ${realFiles.join(', ')}`);
  assert.ok(!realFiles.some((file) => /^assets\/images\/.*\.(png|jpe?g|webp|gif|avif)$/i.test(file)), 'real docs/assets/images has no sample images');
  assert.deepEqual(await fsp.readdir(path.dirname(REAL_DATA_FILE)), ['utilities.json'], 'no temp files in real docs/data');
  assert.equal(gitOut(['remote', 'get-url', 'origin'], REPO_ROOT), REAL_BASELINE.remote, 'real remote unchanged');
  const authors = gitOut(['log', '--all', '--format=%an <%ae>'], REPO_ROOT);
  assert.ok(!authors.includes('qa@example.test') && !authors.includes('CSUtility QA'), 'no QA commits in real repository');
});
