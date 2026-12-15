/**
 * CSUtility API / integration tests (zero dependencies; `npm test`).
 *
 * Every test runs the REAL server (server/server.mjs) against a throw-away copy
 * of docs/ and a throw-away git repo with a bare remote under os.tmpdir().
 * The real repository, real docs/ and real git history are never written to.
 *
 * Run:  npm test          (from the repo root)
 *       node --test tests/api.test.mjs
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
  fileToDataUrl,
  bufferToDataUrl,
  fixtureImageDataUrl,
  readFixtureJson,
  mimeForPath,
  sha256,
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

/* -------------------------------------------------------------------------- */
/* Small assertion helpers                                                    */
/* -------------------------------------------------------------------------- */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ITEM_KEYS = ['createdAt', 'id', 'image', 'map', 'side', 'text', 'throwName', 'updatedAt', 'utility'];

function assertIso(value, label) {
  assert.equal(typeof value, 'string', `${label} should be a string`);
  assert.match(value, ISO_RE, `${label} should be an ISO-8601 UTC timestamp (${value})`);
  assert.ok(!Number.isNaN(Date.parse(value)), `${label} should parse as a date (${value})`);
}

function assertItemShape(item) {
  assert.ok(item && typeof item === 'object' && !Array.isArray(item), 'item should be an object');
  assert.deepEqual(Object.keys(item).sort(), ITEM_KEYS, 'item should expose exactly the documented fields');
  assert.match(item.id, UUID_RE, 'item.id should be a UUID');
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

function porcelainCount(repoDir) {
  return porcelain(repoDir).length;
}

async function gitBlobAtRef(remoteDir, ref, relPath) {
  return gitOut(['--git-dir', remoteDir, 'show', `${ref}:${relPath}`], REPO_ROOT);
}

function remoteMain(remoteDir) {
  return gitOut(['--git-dir', remoteDir, 'rev-parse', 'refs/heads/main'], REPO_ROOT);
}

function remoteTree(remoteDir) {
  return gitOut(['--git-dir', remoteDir, 'rev-parse', 'refs/heads/main^{tree}'], REPO_ROOT);
}

function localHead(repoDir) {
  return gitOut(['rev-parse', 'HEAD'], repoDir);
}

function localTree(repoDir) {
  return gitOut(['rev-parse', 'HEAD^{tree}'], repoDir);
}

/** Read a binary blob out of a bare remote's tree (no encoding conversion). */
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

/** Boot a temp workspace + real server; registers cleanup on the test context. */
async function boot(t, { fixtures = false, name = 'api', pagesUrl = TEST_PAGES_URL } = {}) {
  const ws = await createTempWorkspace({ fixtures, name });
  const server = await startServer({ docsDir: ws.docsDir, repoDir: ws.repoDir, pagesUrl });
  t.after(async () => {
    await server.stop();
    await ws.cleanup();
  });
  return { ws, server, base: server.baseUrl, origin: sameOrigin(server.baseUrl), pagesUrl };
}

/** Default valid create payload (unique enough per call when overridden). */
async function validPayload(overrides = {}) {
  return {
    map: 'Overpass',
    side: 'CT',
    utility: '测试道具',
    throwName: '测试丢法',
    text: '站位：测试。\n\n瞄准：测试。',
    imageDataUrl: await fixtureImageDataUrl('cardA'),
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

async function createOk(base, overrides = {}) {
  const res = await postItem(base, overrides);
  assert.equal(res.status, 201, `create should succeed, got ${res.status}: ${res.text}`);
  assertItemShape(res.json.item);
  return res.json.item;
}

async function getData(base) {
  const res = await http(base, '/api/utilities');
  assert.equal(res.status, 200);
  return res.json;
}

/* ========================================================================== */
/* 1. Empty workspace: health, empty library, status, static serving           */
/* ========================================================================== */

test('empty workspace: health, empty library, git status and static serving', async (t) => {
  const { ws, base } = await boot(t, { fixtures: false, name: 'empty-read' });

  // --- health ---
  const health = await http(base, '/api/health');
  assert.equal(health.status, 200);
  assert.deepEqual(health.json, { ok: true });
  assert.match(health.headers.get('content-type'), /^application\/json; charset=utf-8$/);
  assert.equal(health.headers.get('cache-control'), 'no-store');
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(health.headers.get('x-frame-options'), 'DENY');

  const healthHead = await http(base, '/api/health', { method: 'HEAD' });
  assert.equal(healthHead.status, 200);
  assert.equal(healthHead.buf.length, 0, 'HEAD responses must not include a body');
  assert.equal(Number(healthHead.headers.get('content-length')), 11, 'Content-Length should describe the JSON body');

  // --- empty library ---
  const data = await getData(base);
  assert.equal(data.version, 1);
  assert.deepEqual(data.items, []);
  assertIso(data.updatedAt, 'library.updatedAt');
  const onDisk = await readDataFile(ws.docsDir);
  assert.deepEqual(data, onDisk, 'GET /api/utilities should return the persisted data verbatim');
  assert.equal((await listUploads(ws.docsDir)).length, 0);

  // --- git status on a clean temp repo ---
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
  assert.equal(status.json.lastCommit.shortHash, status.json.lastCommit.hash.slice(0, 7));
  assertIso(status.json.lastCommit.date, 'status.lastCommit.date');

  // --- static docs site ---
  const index = await http(base, '/');
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-type'), /^text\/html; charset=utf-8$/);
  assert.equal(index.headers.get('cache-control'), 'no-store');
  assert.equal(index.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.match(index.text, /CSUtility/);
  // Folder-tree navigation (the old flat four-section nav / nav-map-label is gone).
  assert.match(index.text, /id="nav-tree"/);
  assert.match(index.text, /class="tree"/);
  assert.match(index.text, /aria-label="道具分类"/);

  const css = await http(base, '/styles.css');
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /^text\/css/);
  assert.ok(css.buf.length > 1000);

  const js = await http(base, '/app.js');
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /^text\/javascript/);

  const dataJson = await http(base, '/data/utilities.json');
  assert.equal(dataJson.status, 200);
  assert.match(dataJson.headers.get('content-type'), /^application\/json; charset=utf-8$/);
  assert.equal(dataJson.headers.get('cache-control'), 'no-store');
  assert.deepEqual(dataJson.json.items, []);
  const etag = dataJson.headers.get('etag');
  assert.ok(etag, 'static data file should expose an ETag');
  const notModified = await http(base, '/data/utilities.json', { headers: { 'If-None-Match': etag } });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.buf.length, 0);

  const indexHead = await http(base, '/', { method: 'HEAD' });
  assert.equal(indexHead.status, 200);
  assert.equal(indexHead.buf.length, 0);
  assert.ok(Number(indexHead.headers.get('content-length')) > 1000);

  // --- admin UI ---
  const admin = await http(base, '/admin');
  assert.equal(admin.status, 200);
  assert.match(admin.headers.get('content-type'), /^text\/html; charset=utf-8$/);
  assert.equal(admin.headers.get('x-frame-options'), 'DENY');
  assert.equal(admin.headers.get('referrer-policy'), 'no-referrer');
  const csp = admin.headers.get('content-security-policy');
  assert.ok(csp, 'admin HTML should carry a CSP');
  for (const directive of ["default-src 'self'", "img-src 'self' data:", "script-src 'self'", "frame-ancestors 'none'"]) {
    assert.ok(csp.includes(directive), `CSP should include ${directive}`);
  }
  assert.match(admin.text, /道具池管理/);
  assert.match(admin.text, /admin\.js/);

  const adminSlash = await http(base, '/admin/');
  assert.equal(adminSlash.status, 200);
  assert.equal(adminSlash.buf.length, admin.buf.length);

  const adminCss = await http(base, '/admin/admin.css');
  assert.equal(adminCss.status, 200);
  assert.match(adminCss.headers.get('content-type'), /^text\/css/);
  const adminJs = await http(base, '/admin/admin.js');
  assert.equal(adminJs.status, 200);
  assert.match(adminJs.headers.get('content-type'), /^text\/javascript/);
  const adminIcon = await http(base, '/admin/favicon.svg');
  assert.equal(adminIcon.status, 200);
  assert.match(adminIcon.headers.get('content-type'), /^image\/svg\+xml/);

  // --- 404s / 405 / favicon ---
  const docs404 = await http(base, '/definitely-not-a-page');
  assert.equal(docs404.status, 404);
  assert.match(docs404.headers.get('content-type'), /^text\/html/);
  assert.match(docs404.text, /页面不存在/);

  const admin404 = await http(base, '/admin/nope.js');
  assert.equal(admin404.status, 404);
  const upload404 = await http(base, '/assets/images/uploads/does-not-exist.png');
  assert.equal(upload404.status, 404);
  const favicon = await http(base, '/favicon.ico');
  assert.equal(favicon.status, 204);
  const postRoot = await http(base, '/', { method: 'POST', body: {} });
  assert.equal(postRoot.status, 405);
  assert.equal(postRoot.headers.get('allow'), 'GET, HEAD');

  // A read-only pass must not have created anything on disk.
  assert.equal((await listUploads(ws.docsDir)).length, 0);
  assert.equal(porcelainCount(ws.repoDir), 0, 'read-only requests must leave the temp repo clean');
});

/* ========================================================================== */
/* 2. API routing, methods, content-type / Origin guards, path traversal       */
/* ========================================================================== */

test('API routing, method guards, JSON/Origin guards and path traversal protection', async (t) => {
  const { ws, base } = await boot(t, { fixtures: false, name: 'guards' });
  const origin = sameOrigin(base);

  // --- unknown routes / tolerated trailing slash ---
  for (const [method, route] of [
    ['GET', '/api/nope'],
    ['GET', '/api'],
    ['GET', '/api/utilities/one/two'],
    ['POST', '/api/utilities/one/two'],
    ['GET', '/api/health/extra'],
  ]) {
    const res = await http(base, route, method === 'POST' ? { method, body: {}, contentType: 'application/json' } : { method });
    assert.equal(res.status, 404, `${method} ${route} should be 404`);
    assert.equal(res.json?.error, '接口不存在', `${method} ${route} should return the JSON 404 body`);
  }
  const trailing = await http(base, '/api/utilities/');
  assert.equal(trailing.status, 200);
  assert.deepEqual(trailing.json.items, []);
  const healthSlash = await http(base, '/api/health/');
  assert.equal(healthSlash.status, 200);

  // --- wrong methods ---
  const methodCases = [
    ['POST', '/api/status', 'GET, HEAD'],
    ['DELETE', '/api/status', 'GET, HEAD'],
    ['GET', '/api/publish', 'POST'],
    ['PUT', '/api/publish', 'POST'],
    ['PUT', '/api/utilities', 'GET, HEAD, POST'],
    ['DELETE', '/api/utilities', 'GET, HEAD, POST'],
    ['POST', '/api/health', 'GET, HEAD'],
    ['DELETE', '/api/health', 'GET, HEAD'],
    ['POST', '/api/utilities/some-id', 'PUT, DELETE'],
    ['GET', '/api/utilities/some-id', 'PUT, DELETE'],
  ];
  for (const [method, route, allow] of methodCases) {
    const isBodyMethod = method === 'POST' || method === 'PUT';
    const res = await http(base, route, isBodyMethod ? { method, body: {}, contentType: 'application/json' } : { method });
    assert.equal(res.status, 405, `${method} ${route} should be 405`);
    assert.equal(res.headers.get('allow'), allow, `${method} ${route} Allow header`);
    assert.equal(res.json?.error, '不支持的请求方法');
  }

  // --- Content-Type guard on every mutating endpoint ---
  const valid = await validPayload();
  for (const [route, method, body] of [
    ['/api/utilities', 'POST', valid],
    ['/api/utilities/whatever', 'PUT', valid],
    ['/api/utilities/whatever', 'DELETE', undefined],
    ['/api/publish', 'POST', {}],
  ]) {
    const res = await http(base, route, {
      method,
      body,
      contentType: 'text/plain',
      headers: { Origin: origin },
    });
    assert.equal(res.status, 415, `${method} ${route} with text/plain should be 415`);
    assert.equal(res.json?.error, '请求必须使用 Content-Type: application/json');
  }
  // Missing Content-Type entirely (Buffer body => fetch does not add one).
  const noCt = await http(base, '/api/utilities', { method: 'POST', rawBody: Buffer.from(JSON.stringify(valid)) });
  assert.equal(noCt.status, 415);
  assert.equal(noCt.json?.error, '请求必须使用 Content-Type: application/json');
  // Non-JSON media type with a JSON suffix is still rejected.
  const jsonish = await http(base, '/api/utilities', { method: 'POST', body: valid, contentType: 'application/jsonx' });
  assert.equal(jsonish.status, 415);

  // --- malformed / empty bodies ---
  for (const [rawBody, expectedError] of [
    ['', '请求体不能为空，需要 JSON 对象'],
    ['   \n\t ', '请求体不能为空，需要 JSON 对象'],
    ['{', '请求体不是有效的 JSON'],
    ['{"map": }', '请求体不是有效的 JSON'],
    ['[]', '请求体必须是 JSON 对象'],
    ['null', '请求体必须是 JSON 对象'],
    ['"just a string"', '请求体必须是 JSON 对象'],
    ['42', '请求体必须是 JSON 对象'],
  ]) {
    const res = await http(base, '/api/utilities', {
      method: 'POST',
      rawBody,
      contentType: 'application/json',
    });
    assert.equal(res.status, 400, `body ${JSON.stringify(rawBody)} should be 400`);
    assert.equal(res.json?.error, expectedError, `body ${JSON.stringify(rawBody)} error message`);
  }
  // Publish with malformed JSON must fail before touching git.
  const badPublish = await http(base, '/api/publish', { method: 'POST', rawBody: '{', contentType: 'application/json', headers: { Origin: origin } });
  assert.equal(badPublish.status, 400);
  assert.equal(badPublish.json?.error, '请求体不是有效的 JSON');

  // --- Origin guard ---
  const crossOrigins = ['http://evil.example', 'https://evil.example', 'http://127.0.0.1:1', 'http://localhost:1', 'null', 'file://', 'not an origin'];
  for (const badOrigin of crossOrigins) {
    const res = await http(base, '/api/utilities', { method: 'POST', body: valid, headers: { Origin: badOrigin } });
    assert.equal(res.status, 403, `Origin ${badOrigin} should be rejected with 403`);
    assert.equal(res.json?.error, '拒绝跨站请求：Origin 与当前站点不匹配');
  }
  // Charset parameter + same-origin Origin + BOM-prefixed JSON must be accepted.
  const bomBody = `\uFEFF${JSON.stringify({ ...valid, map: 'BOM Map', utility: 'BOM 测试', throwName: 'BOM 丢法' })}`;
  const bomRes = await http(base, '/api/utilities', {
    method: 'POST',
    rawBody: bomBody,
    contentType: 'application/json; charset=utf-8',
    headers: { Origin: origin },
  });
  assert.equal(bomRes.status, 201, `BOM + same-origin create failed: ${bomRes.text}`);
  const bomItem = bomRes.json.item;
  assert.equal(bomItem.map, 'BOM Map');
  // The test server runs on an ephemeral port (PORT=0), so the canonical
  // localhost:<configured port> allowance does not apply: localhost is a
  // different origin from 127.0.0.1 and must be rejected. (When the server is
  // started on the default fixed port 4173, isAllowedOrigin also allows
  // http://localhost:4173 and http://127.0.0.1:4173 explicitly.)
  const localhostRes = await http(base, '/api/utilities', {
    method: 'POST',
    body: await validPayload({ map: 'Localhost Map', utility: 'localhost', throwName: 'localhost' }),
    headers: { Origin: `http://localhost:${new URL(base).port}` },
  });
  assert.equal(localhostRes.status, 403, `localhost origin on an ephemeral port should be rejected: ${localhostRes.text}`);
  assert.equal(localhostRes.json?.error, '拒绝跨站请求：Origin 与当前站点不匹配');

  // Cross-origin PUT / DELETE / publish are rejected and change nothing.
  const before = await getData(base);
  const beforeHead = localHead(ws.repoDir);
  const evilPut = await putItem(base, bomItem.id, { text: 'hacked' }, { Origin: 'http://evil.example' });
  assert.equal(evilPut.status, 403);
  const evilDelete = await deleteItem(base, bomItem.id, { Origin: 'http://evil.example' });
  assert.equal(evilDelete.status, 403);
  const evilPublish = await publish(base, { Origin: 'http://evil.example' });
  assert.equal(evilPublish.status, 403);
  assert.deepEqual(await getData(base), before, 'rejected cross-origin mutations must not change data');
  assert.equal(localHead(ws.repoDir), beforeHead, 'rejected cross-origin publish must not commit');

  // --- path traversal / file isolation ---
  const traversalPaths = [
    '/..%2fpackage.json',
    '/..%2f..%2fpackage.json',
    '/assets/..%2f..%2fpackage.json',
    '/data/..%2f..%2f..%2fpackage.json',
    '/admin/..%2f..%2fserver%2fserver.mjs',
    '/admin/..%2f..%2fserver%2fserver.mjs',
    '/..%5c..%5cpackage.json',
    '/assets%5c..%5c..%5cpackage.json',
    '/data/..%5c..%5c..%5c..%5cpackage.json',
  ];
  for (const route of traversalPaths) {
    const res = await http(base, route);
    assert.ok([403, 404].includes(res.status), `${route} must not be served (got ${res.status})`);
    assert.ok(!res.text.includes('"name": "csutility"'), `${route} leaked package.json`);
    assert.ok(!res.text.includes('loadConfig'), `${route} leaked server source`);
  }
  for (const route of ['/%2e%2e/%2e%2e/package.json', '/server/server.mjs', '/tests/fixtures/README.md', '/docs/index.html', '/.git/config']) {
    const res = await http(base, route);
    assert.ok([403, 404].includes(res.status), `${route} must not be served (got ${res.status})`);
    assert.ok(!res.text.includes('"name": "csutility"'));
    assert.ok(!res.text.includes('loadConfig'));
    assert.ok(!res.text.includes('[core]'));
  }
  // API path with an encoded slash in the id is not treated as a nested route.
  const apiTraversal = await http(base, '/api/utilities/..%2f..%2fetc');
  assert.equal(apiTraversal.status, 404);
  assert.equal(apiTraversal.json?.error, '接口不存在');
  // NUL bytes are rejected outright.
  for (const route of ['/data/%00', '/..%00', '/api/utilities/%00']) {
    const res = await http(base, route);
    assert.ok([400, 404].includes(res.status), `${route} should be rejected`);
    assert.ok(!res.text.includes('"name": "csutility"'));
  }

  // Delete the two items created above (leaves the workspace clean for the next assertions).
  for (const item of [bomItem]) {
    const del = await deleteItem(base, item.id);
    assert.equal(del.status, 200);
    assert.equal(del.json.imageDeleted, true);
  }
  assert.deepEqual((await getData(base)).items, []);
  assert.deepEqual(await listUploads(ws.docsDir), []);
  assert.equal(porcelainCount(ws.repoDir), 1, 'only the data file (updatedAt changed) should be dirty; the empty uploads dir is not tracked');
});

/* ========================================================================== */
/* 3. Create: all image formats, arbitrary content, sort order, persistence     */
/* ========================================================================== */

test('create: PNG/JPEG/WebP/GIF/AVIF/large images, arbitrary text, sort order, persistence and serving', async (t) => {
  const { ws, base } = await boot(t, { fixtures: false, name: 'create' });
  const fixtureJson = await readFixtureJson();
  const longText = fixtureJson.items.find((item) => item.id === 'ancient-ct-a-retake-long-text').text;

  assert.ok(Array.from(longText).length >= 1000, 'fixture long text should be 1000+ characters');
  assert.ok(longText.includes('<script>alert(\'xss\')</script>'));
  assert.ok(longText.includes('END-OF-LONG-TEXT-FIXTURE'));

  const startedAt = Date.now();
  const cases = [
    {
      key: 'anubis-large',
      overrides: {
        map: 'Anubis',
        side: 'CT',
        utility: '大图测试 PNG 3000×2000',
        throwName: '大图丢法',
        text: '大图条目：这张图是 3000×2000 的 PNG。',
        imageDataUrl: await fixtureImageDataUrl('large'),
      },
      ext: 'png',
      mime: 'image/png',
      source: FIXTURE_IMAGES.large,
    },
    {
      key: 'ancient-avif',
      overrides: {
        map: 'Ancient',
        side: 'CT',
        utility: 'AVIF 测试',
        throwName: 'AVIF 丢法',
        text: 'AVIF 条目：640×400 的 AVIF 图片。',
        imageDataUrl: await fixtureImageDataUrl('avif'),
      },
      ext: 'avif',
      mime: 'image/avif',
      source: FIXTURE_IMAGES.avif,
    },
    {
      key: 'nuke-gif',
      overrides: {
        map: 'Nuke',
        side: 'CT',
        utility: 'GIF 动图',
        throwName: 'GIF 丢法',
        text: 'GIF 条目：3 帧动画。',
        imageDataUrl: await fixtureImageDataUrl('gif'),
      },
      ext: 'gif',
      mime: 'image/gif',
      source: FIXTURE_IMAGES.gif,
    },
    {
      key: 'dust2-webp',
      overrides: {
        map: 'Dust2',
        side: 'T',
        utility: 'WebP 测试',
        throwName: 'WebP 丢法',
        text: 'WebP 条目。',
        imageDataUrl: await fixtureImageDataUrl('webp'),
      },
      ext: 'webp',
      mime: 'image/webp',
      source: FIXTURE_IMAGES.webp,
    },
    {
      key: 'inferno-jpeg',
      overrides: {
        map: 'Inferno',
        side: 'T',
        utility: 'JPEG 方图',
        throwName: 'JPEG 丢法',
        text: 'JPEG 条目：900×900 方图。',
        imageDataUrl: await fixtureImageDataUrl('square'),
      },
      ext: 'jpg',
      mime: 'image/jpeg',
      source: FIXTURE_IMAGES.square,
    },
    {
      key: 'mirage-t',
      overrides: {
        map: 'Mirage',
        side: 'T',
        utility: '超长中文 English 🎯 A点警家烟',
        throwName: '含 <b> 标签 & 特殊字符 " \' 🔥',
        text: longText,
        imageDataUrl: await fixtureImageDataUrl('wide'),
      },
      ext: 'png',
      mime: 'image/png',
      source: FIXTURE_IMAGES.wide,
    },
    {
      key: 'mirage-ct',
      overrides: {
        map: 'Mirage',
        side: 'CT',
        utility: '🎯'.repeat(120), // exactly 120 Unicode code points (240 UTF-16 units)
        throwName: '透明 PNG 丢法',
        text: '极短',
        imageDataUrl: await fixtureImageDataUrl('transparent'),
      },
      ext: 'png',
      mime: 'image/png',
      source: FIXTURE_IMAGES.transparent,
    },
    {
      key: 'zeta-custom',
      overrides: {
        map: 'Zeta Custom',
        side: 'T',
        utility: '未知道具',
        throwName: '未知道具丢法',
        text: '自定义地图条目。',
        imageDataUrl: await fixtureImageDataUrl('cardA'),
      },
      ext: 'png',
      mime: 'image/png',
      source: FIXTURE_IMAGES.cardA,
    },
    {
      key: 'alpha-custom',
      overrides: {
        map: 'Alpha Custom',
        side: 'CT',
        utility: '未知道具',
        throwName: '未知道具丢法',
        text: '自定义地图条目。',
        imageDataUrl: await fixtureImageDataUrl('cardA'),
      },
      ext: 'png',
      mime: 'image/png',
      source: FIXTURE_IMAGES.cardA,
    },
  ];

  const created = new Map();
  for (const entry of cases) {
    const res = await http(base, '/api/utilities', { method: 'POST', body: entry.overrides });
    assert.equal(res.status, 201, `create ${entry.key} failed: ${res.status} ${res.text}`);
    const item = res.json.item;
    assertItemShape(item);
    assert.equal(item.map, entry.overrides.map);
    assert.equal(item.side, entry.overrides.side);
    assert.equal(item.utility, entry.overrides.utility);
    assert.equal(item.throwName, entry.overrides.throwName);
    assert.equal(item.text, entry.overrides.text, `${entry.key}: text must be persisted verbatim`);
    assert.equal(item.createdAt, item.updatedAt, `${entry.key}: createdAt/updatedAt should be equal right after create`);
    assert.match(
      item.image,
      new RegExp(`^assets/images/uploads/[0-9a-f-]{36}\\.${entry.ext}$`),
      `${entry.key}: image under uploads/ with .${entry.ext}`
    );
    created.set(entry.key, { item, entry });
  }
  const finishedAt = Date.now();

  // --- returned content / arbitrary text fidelity ---
  const mirageT = created.get('mirage-t').item;
  assert.equal(mirageT.text, longText);
  assert.ok(Array.from(mirageT.text).length >= 1000);
  assert.ok(mirageT.text.includes('<script>alert(\'xss\')</script>'));
  assert.ok(mirageT.text.includes('<img src=x onerror=alert(1)>'));
  assert.ok(mirageT.text.includes('& < > " \''));
  assert.ok(mirageT.text.includes('🔥🧪'));
  assert.ok(mirageT.text.includes('日本語'));
  assert.ok(mirageT.throwName.includes('<b>'));
  assert.equal(mirageT.createdAt, mirageT.updatedAt);

  const mirageCt = created.get('mirage-ct').item;
  assert.equal(Array.from(mirageCt.utility).length, 120, '120 emoji should be counted as 120 code points');
  assert.equal(mirageCt.utility, '🎯'.repeat(120));
  assert.equal(mirageCt.text, '极短');

  const ids = [...created.values()].map(({ item }) => item.id);
  assert.equal(new Set(ids).size, ids.length, 'all item ids must be unique');

  for (const { item } of created.values()) {
    const createdMs = Date.parse(item.createdAt);
    assert.ok(createdMs >= startedAt - 1000 && createdMs <= finishedAt + 1000, 'createdAt should be within the test window');
    assert.equal(item.updatedAt, item.createdAt);
  }

  // --- GET: order + consistency with persisted data ---
  const data = await getData(base);
  assert.equal(data.version, 1);
  const expectedOrder = ['mirage-ct', 'mirage-t', 'inferno-jpeg', 'dust2-webp', 'nuke-gif', 'ancient-avif', 'anubis-large', 'alpha-custom', 'zeta-custom'];
  assert.deepEqual(
    data.items.map((item) => item.utility),
    expectedOrder.map((key) => created.get(key).item.utility),
    'items must be sorted by map order (Mirage→Inferno→Dust2→Nuke→Ancient→Anubis), CT before T, unknown maps after by name'
  );
  assert.deepEqual(
    data.items.map((item) => item.id),
    expectedOrder.map((key) => created.get(key).item.id)
  );
  assert.deepEqual(
    data.items.map((item) => item.side),
    ['CT', 'T', 'T', 'T', 'CT', 'CT', 'CT', 'CT', 'T']
  );
  const lastCreated = created.get('alpha-custom').item;
  assert.equal(data.updatedAt, lastCreated.updatedAt, 'library.updatedAt should reflect the last mutation');
  assertIso(data.updatedAt, 'library.updatedAt');
  for (const { item } of created.values()) {
    assert.deepEqual(data.items.find((candidate) => candidate.id === item.id), item, 'GET should return the exact created item');
  }

  // --- persisted file ---
  const onDiskRaw = await fsp.readFile(ws.dataFile, 'utf8');
  assert.ok(onDiskRaw.endsWith('\n'), 'data file should end with a newline');
  assert.deepEqual(JSON.parse(onDiskRaw), data, 'data file should match GET /api/utilities');
  const dataDirEntries = await fsp.readdir(path.dirname(ws.dataFile));
  assert.deepEqual(dataDirEntries, ['utilities.json'], 'no temp files may be left next to utilities.json');
  const persisted = await readDataFile(ws.docsDir);
  assert.equal(persisted.items.length, cases.length);

  // --- uploads on disk ---
  const uploadFiles = await listUploads(ws.docsDir);
  assert.equal(uploadFiles.length, cases.length, 'one upload file per created item');
  assert.deepEqual(
    [...uploadFiles].sort(),
    [...created.values()].map(({ item }) => path.basename(item.image)).sort()
  );
  const uploadsEntries = await fsp.readdir(ws.uploadsDir);
  assert.ok(!uploadsEntries.some((name) => name.startsWith('.')), 'no temp upload files may remain');
  for (const { item, entry } of created.values()) {
    const written = await fsp.readFile(path.join(ws.docsDir, item.image));
    const source = await fsp.readFile(entry.source);
    assert.ok(written.equals(source), `${entry.key}: uploaded bytes must equal the source image`);
  }

  // --- uploads served over HTTP with the right MIME + immutable caching ---
  for (const key of ['mirage-t', 'inferno-jpeg', 'dust2-webp', 'nuke-gif', 'ancient-avif', 'anubis-large', 'mirage-ct']) {
    const { item, entry } = created.get(key);
    const res = await http(base, `/${item.image}`);
    assert.equal(res.status, 200, `${key}: uploaded image should be served`);
    assert.equal(res.headers.get('content-type'), entry.mime, `${key}: MIME type`);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    const source = await fsp.readFile(entry.source);
    assert.ok(res.buf.equals(source), `${key}: served bytes must equal the source image`);
    assert.equal(Number(res.headers.get('content-length')), source.length);
    const headRes = await http(base, `/${item.image}`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.buf.length, 0);
  }

  // Non-existent uploads are 404 (and never fall back to something else).
  assert.equal((await http(base, '/assets/images/uploads/not-a-real-file.png')).status, 404);
});

/* ========================================================================== */
/* 4. Create validation: fields, limits, controls, duplicates, image checks     */
/* ========================================================================== */

test('create validation: fields, lengths, control chars, duplicate tuples, image magic/size limits', async (t) => {
  const { ws, base } = await boot(t, { fixtures: false, name: 'validate' });
  const pngDataUrl = await fixtureImageDataUrl('cardA');

  const baseFields = {
    map: 'Validation Map',
    side: 'CT',
    utility: 'Valid Utility',
    throwName: 'Valid Throw',
    text: 'Valid text',
    imageDataUrl: pngDataUrl,
  };
  const bodyWith = (overrides = {}) => {
    const body = { ...baseFields, ...overrides };
    for (const key of Object.keys(body)) {
      if (body[key] === undefined) delete body[key];
    }
    return body;
  };
  const post = (body) => http(base, '/api/utilities', { method: 'POST', body });
  const expectNoItems = async () => {
    assert.deepEqual((await getData(base)).items, [], 'no item may be created by a rejected request');
    assert.deepEqual(await listUploads(ws.docsDir), [], 'no upload may be written by a rejected request');
  };

  // --- missing fields ---
  const missing = await post({});
  assert.equal(missing.status, 400);
  assert.equal(missing.json.error, '请检查以下字段：地图、道具名、丢法名、文字补充、阵营、图片示意');
  assert.deepEqual(Object.keys(missing.json.fields).sort(), ['imageDataUrl', 'map', 'side', 'text', 'throwName', 'utility']);
  assert.equal(missing.json.fields.map, '请填写地图');
  assert.equal(missing.json.fields.side, '请选择阵营（CT 或 T）');
  assert.equal(missing.json.fields.utility, '请填写道具名');
  assert.equal(missing.json.fields.throwName, '请填写丢法名');
  assert.equal(missing.json.fields.text, '请填写文字补充');
  assert.equal(missing.json.fields.imageDataUrl, '请上传图片示意（必填）');
  await expectNoItems();

  // --- blank / whitespace-only fields ---
  const blank = await post(bodyWith({ map: '   ', utility: '\t\n', throwName: '', text: '  ', side: '   ' }));
  assert.equal(blank.status, 400);
  assert.deepEqual(Object.keys(blank.json.fields).sort(), ['map', 'side', 'text', 'throwName', 'utility']);
  assert.equal(blank.json.fields.map, '请填写地图');
  assert.equal(blank.json.fields.utility, '请填写道具名');
  assert.equal(blank.json.fields.throwName, '请填写丢法名');
  assert.equal(blank.json.fields.text, '请填写文字补充');
  assert.equal(blank.json.fields.side, '请选择阵营（CT 或 T）');
  assert.ok(!('imageDataUrl' in blank.json.fields), 'valid image must not produce an image error');
  for (const label of ['地图', '道具名', '丢法名', '文字补充', '阵营']) {
    assert.ok(blank.json.error.includes(label), `error should mention ${label}`);
  }
  await expectNoItems();

  // --- wrong types ---
  const typeCases = [
    [{ map: 123 }, 'map', '地图格式不正确，应为文本'],
    [{ map: ['x'] }, 'map', '地图格式不正确，应为文本'],
    [{ utility: null }, 'utility', '请填写道具名'],
    [{ utility: 42 }, 'utility', '道具名格式不正确，应为文本'],
    [{ throwName: {} }, 'throwName', '丢法名格式不正确，应为文本'],
    [{ text: 5 }, 'text', '文字补充格式不正确，应为文本'],
    [{ side: 7 }, 'side', '阵营格式不正确，应为 "CT" 或 "T"'],
    [{ side: 'ct' }, 'side', '阵营只能是 CT 或 T'],
    [{ side: 'CTX' }, 'side', '阵营只能是 CT 或 T'],
    [{ imageDataUrl: 123 }, 'imageDataUrl', '图片数据格式无效，需要 data:image/...;base64 形式的图片'],
  ];
  for (const [override, field, message] of typeCases) {
    const res = await post(bodyWith(override));
    assert.equal(res.status, 400, `${JSON.stringify(override)} should be 400`);
    assert.equal(res.json.fields?.[field], message, `${JSON.stringify(override)} field error`);
    assert.ok(res.json.error.length > 0);
  }
  await expectNoItems();

  // --- length limits (code points) ---
  const tooLongCases = [
    [{ map: 'm'.repeat(81) }, 'map', '地图不能超过 80 个字符（当前 81 个）'],
    [{ map: '地'.repeat(81) }, 'map', '地图不能超过 80 个字符（当前 81 个）'],
    [{ utility: 'u'.repeat(121) }, 'utility', '道具名不能超过 120 个字符（当前 121 个）'],
    [{ throwName: '丢'.repeat(121) }, 'throwName', '丢法名不能超过 120 个字符（当前 121 个）'],
    [{ text: 'x'.repeat(20001) }, 'text', '文字补充不能超过 20000 个字符（当前 20001 个）'],
  ];
  for (const [override, field, message] of tooLongCases) {
    const res = await post(bodyWith(override));
    assert.equal(res.status, 400, `${field} over limit should be 400`);
    assert.equal(res.json.fields?.[field], message, `${field} over-limit message`);
  }
  // Multiple errors are aggregated.
  const multi = await post(bodyWith({ map: 'm'.repeat(81), utility: 'u'.repeat(121), side: 'X' }));
  assert.equal(multi.status, 400);
  assert.deepEqual(Object.keys(multi.json.fields).sort(), ['map', 'side', 'utility']);
  assert.equal(multi.json.error, '请检查以下字段：地图、道具名、阵营');
  await expectNoItems();

  // --- control characters ---
  const controlCases = [
    [{ map: 'Bad\u0000Map' }, 'map'],
    [{ map: 'Bad\u0007Map' }, 'map'],
    [{ utility: 'Bad\u001bUtility' }, 'utility'],
    [{ throwName: 'Bad\u001fThrow' }, 'throwName'],
    [{ text: 'ok\u0000' }, 'text'],
    [{ text: 'ok\u007f' }, 'text'],
    [{ text: 'ok\u0085' }, 'text'],
  ];
  for (const [override, field] of controlCases) {
    const res = await post(bodyWith(override));
    assert.equal(res.status, 400, `control char in ${field} should be 400`);
    assert.match(res.json.fields?.[field] ?? '', /控制字符/, `control char in ${field} error`);
  }
  await expectNoItems();

  // --- image validation: SVG / fake / mismatched / empty / malformed ---
  const svgBytes = await fsp.readFile(INVALID_FILES.svg);
  const fakeTextBytes = await fsp.readFile(INVALID_FILES.fakeTextPng);
  const fakePngAsJpgBytes = await fsp.readFile(INVALID_FILES.fakePngAsJpg);
  const pngBytes = await fsp.readFile(FIXTURE_IMAGES.cardA);
  const gifBytes = await fsp.readFile(FIXTURE_IMAGES.gif);

  const imageCases = [
    {
      label: 'SVG declared as SVG',
      imageDataUrl: bufferToDataUrl(svgBytes, 'image/svg+xml'),
      match: /不支持 SVG 图片/,
    },
    {
      label: 'SVG bytes declared as PNG',
      imageDataUrl: bufferToDataUrl(svgBytes, 'image/png'),
      match: /无法识别图片内容/,
    },
    {
      label: 'SVG bytes with svg+xml sneaked as png',
      imageDataUrl: `data:image/png;base64,${svgBytes.toString('base64')}`,
      match: /无法识别图片内容/,
    },
    {
      label: 'plain text named .png',
      imageDataUrl: bufferToDataUrl(fakeTextBytes, 'image/png'),
      match: /无法识别图片内容/,
    },
    {
      label: 'HTML declared as PNG',
      imageDataUrl: bufferToDataUrl(Buffer.from('<html><script>alert(1)</script></html>'), 'image/png'),
      match: /无法识别图片内容/,
    },
    {
      label: 'PNG bytes declared as JPEG',
      imageDataUrl: bufferToDataUrl(fakePngAsJpgBytes, 'image/jpeg'),
      match: /图片内容与声明的格式不一致（声明为 JPEG，实际为 PNG）/,
    },
    {
      label: 'PNG fixture declared as WebP',
      imageDataUrl: bufferToDataUrl(pngBytes, 'image/webp'),
      match: /图片内容与声明的格式不一致（声明为 WebP，实际为 PNG）/,
    },
    {
      label: 'GIF bytes declared as PNG',
      imageDataUrl: bufferToDataUrl(gifBytes, 'image/png'),
      match: /图片内容与声明的格式不一致（声明为 PNG，实际为 GIF）/,
    },
    {
      label: 'empty data URL payload',
      imageDataUrl: 'data:image/png;base64,',
      match: /图片内容为空/,
    },
    {
      label: 'three-byte dummy payload',
      imageDataUrl: 'data:image/png;base64,AAAA',
      match: /无法识别图片内容/,
    },
    {
      label: 'invalid base64',
      imageDataUrl: 'data:image/png;base64,!!!!',
      match: /图片 base64 数据无效/,
    },
    {
      label: 'truncated base64',
      imageDataUrl: 'data:image/png;base64,A',
      match: /图片 base64 数据无效/,
    },
    {
      label: 'non-base64 data URL',
      imageDataUrl: 'data:image/png,hello',
      match: /图片数据格式无效|仅支持/,
    },
    {
      label: 'not a data URL',
      imageDataUrl: 'not-a-data-url',
      match: /图片数据格式无效/,
    },
    {
      label: 'unsupported BMP type',
      imageDataUrl: 'data:image/bmp;base64,AAAA',
      match: /仅支持 PNG \/ JPEG \/ WebP \/ GIF \/ AVIF/,
    },
    {
      label: 'non-image data URL',
      imageDataUrl: 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
      match: /图片数据格式无效/,
    },
    {
      label: 'imageDataUrl set to empty string',
      imageDataUrl: '',
      match: /请上传图片示意（必填）/,
    },
    {
      label: 'imageDataUrl set to null',
      imageDataUrl: null,
      match: /请上传图片示意（必填）/,
    },
  ];
  for (const testCase of imageCases) {
    const res = await post(bodyWith({ utility: `img-reject-${testCase.label}`, imageDataUrl: testCase.imageDataUrl }));
    assert.equal(res.status, 400, `${testCase.label} should be 400 (got ${res.status}: ${res.text})`);
    assert.match(res.json.fields?.imageDataUrl ?? '', testCase.match, `${testCase.label} error message`);
    assert.match(res.json.error, testCase.match, `${testCase.label} top-level error`);
  }
  await expectNoItems();
  const dataRawAfterRejects = await fsp.readFile(ws.dataFile, 'utf8');

  // --- oversize decoded image (> 12 MiB) => 413 ---
  const bigPng = Buffer.alloc(12 * 1024 * 1024 + 1);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bigPng, 0);
  const bigImage = bufferToDataUrl(bigPng, 'image/png');
  const tooBig = await post(bodyWith({ utility: 'oversize-image', imageDataUrl: bigImage }));
  assert.equal(tooBig.status, 413, `oversize decoded image should be 413 (got ${tooBig.status}: ${tooBig.text.slice(0, 300)})`);
  assert.match(tooBig.json.error, /图片过大/);
  assert.match(tooBig.json.error, /最大允许 12 MB/);
  assert.match(tooBig.json.fields?.imageDataUrl ?? '', /图片过大/);
  // Oversize image + missing map: 413 with aggregated field info.
  const bigAndMissing = await post(bodyWith({ map: undefined, imageDataUrl: bigImage }));
  assert.equal(bigAndMissing.status, 413);
  assert.match(bigAndMissing.json.error, /图片过大/);
  assert.match(bigAndMissing.json.error, /另有字段需修正：地图/);
  assert.deepEqual(Object.keys(bigAndMissing.json.fields).sort(), ['imageDataUrl', 'map']);
  await expectNoItems();

  // --- oversize body (> 17 MiB) => 413, server stays healthy ---
  const hugeBody = Buffer.alloc(17 * 1024 * 1024 + 1, 0x78);
  const tooBigBody = await http(base, '/api/utilities', { method: 'POST', rawBody: hugeBody, contentType: 'application/json' });
  assert.equal(tooBigBody.status, 413, `oversize request body should be 413 (got ${tooBigBody.status}: ${tooBigBody.text.slice(0, 200)})`);
  assert.match(tooBigBody.json.error, /请求体过大/);
  assert.equal((await http(base, '/api/health')).status, 200, 'server should remain healthy after an oversized body');

  // Rejected requests must not have touched data/uploads.
  assert.equal(await fsp.readFile(ws.dataFile, 'utf8'), dataRawAfterRejects, 'rejected creates must not rewrite the data file');
  await expectNoItems();

  // --- accepted boundary values (exactly at the limits, Unicode code points) ---
  const boundary = await post({
    map: '地'.repeat(80),
    side: 'CT',
    utility: '🎯'.repeat(120),
    throwName: '丢'.repeat(120),
    text: '段'.repeat(20000),
    imageDataUrl: pngDataUrl,
  });
  assert.equal(boundary.status, 201, `boundary create failed: ${boundary.status} ${boundary.text.slice(0, 400)}`);
  const boundaryItem = boundary.json.item;
  assertItemShape(boundaryItem);
  assert.equal(Array.from(boundaryItem.map).length, 80);
  assert.equal(Array.from(boundaryItem.utility).length, 120);
  assert.equal(Array.from(boundaryItem.throwName).length, 120);
  assert.equal(Array.from(boundaryItem.text).length, 20000);
  assert.equal(boundaryItem.text, '段'.repeat(20000));

  // Internal tabs / blank lines / trailing spaces are preserved verbatim.
  const whitespaceText = 'A\tB\n\n  C  \nD\t\tE';
  const whitespaceItem = await createOk(base, {
    map: 'Whitespace Map',
    side: 'T',
    utility: 'Tab 与空行',
    throwName: 'Tab 丢法',
    text: whitespaceText,
  });
  assert.equal(whitespaceItem.text, whitespaceText);
  assert.equal((await getData(base)).items.find((item) => item.id === whitespaceItem.id).text, whitespaceText);

  // Leading/trailing whitespace is trimmed on save (documented normalization).
  const trimmedItem = await createOk(base, {
    map: '  Trim Map  ',
    side: '  CT  ',
    utility: '  Trim Utility  ',
    throwName: '  Trim Throw  ',
    text: '  trimmed text  ',
  });
  assert.equal(trimmedItem.map, 'Trim Map');
  assert.equal(trimmedItem.side, 'CT');
  assert.equal(trimmedItem.utility, 'Trim Utility');
  assert.equal(trimmedItem.throwName, 'Trim Throw');
  assert.equal(trimmedItem.text, 'trimmed text');

  // --- duplicate tuples (exact, then case/whitespace variants) ---
  const uploadsBeforeDup = await listUploads(ws.docsDir);
  assert.equal(uploadsBeforeDup.length, 3);
  const dupExact = await post(bodyWith({ utility: 'Tab 与空行', throwName: 'Tab 丢法', map: 'Whitespace Map', side: 'T' }));
  assert.equal(dupExact.status, 409);
  assert.match(dupExact.json.error, /已存在相同的道具 Profile/);
  assert.match(dupExact.json.error, /Whitespace Map \/ T \/ Tab 与空行 \/ Tab 丢法/);
  assert.ok(dupExact.json.fields?.utility);
  assert.ok(dupExact.json.fields?.throwName);
  const dupCase = await post(bodyWith({ map: 'whitespace map', side: 'T', utility: 'tab 与空行', throwName: 'TAB 丢法' }));
  assert.equal(dupCase.status, 409, 'duplicate detection must be case-insensitive after trimming');
  const dupSpaces = await post(bodyWith({ map: '  Whitespace Map  ', side: 'T', utility: ' Tab 与空行 ', throwName: '  Tab 丢法  ' }));
  assert.equal(dupSpaces.status, 409);
  assert.equal((await listUploads(ws.docsDir)).length, 3, 'rejected duplicates must not write upload files');
  assert.equal((await getData(base)).items.length, 3);

  // Duplicate check in a different side is allowed (tuple includes side).
  const otherSide = await createOk(base, { map: 'Whitespace Map', side: 'CT', utility: 'Tab 与空行', throwName: 'Tab 丢法' });
  assert.equal(otherSide.side, 'CT');
  assert.equal((await getData(base)).items.length, 4);
  assert.equal((await listUploads(ws.docsDir)).length, 4);
});

/* ========================================================================== */
/* 5. Update: keywords/text, replace image, duplicate/self, timestamps, cleanup */
/* ========================================================================== */

test('update: text/keywords/image replacement, self-exclusion, timestamps and unreferenced upload cleanup', async (t) => {
  const { ws, base } = await boot(t, { fixtures: false, name: 'update' });

  const a1 = await createOk(base, {
    map: 'Mirage',
    side: 'CT',
    utility: 'A道具',
    throwName: 'A丢法',
    text: 'v1',
    imageDataUrl: await fixtureImageDataUrl('wide'),
  });
  const b1 = await createOk(base, {
    map: 'Mirage',
    side: 'T',
    utility: 'B道具',
    throwName: 'B丢法',
    text: 'b',
    imageDataUrl: await fixtureImageDataUrl('square'),
  });
  const aFile = path.join(ws.docsDir, a1.image);
  const bFile = path.join(ws.docsDir, b1.image);
  assert.equal((await listUploads(ws.docsDir)).length, 2);
  assert.ok(await exists(aFile));

  await sleep(25);

  // --- text-only update ---
  const newText = 'v2\n\n\tTab & <script>alert(1)</script> & <b>bold</b> & "quote" & emoji 🎯\nhttps://example.test/' + 'long'.repeat(80);
  const textOnly = await putItem(base, a1.id, { text: newText });
  assert.equal(textOnly.status, 200, `text-only update failed: ${textOnly.text}`);
  const a2 = textOnly.json.item;
  assertItemShape(a2);
  assert.equal(a2.id, a1.id);
  assert.equal(a2.text, newText);
  assert.equal(a2.map, a1.map);
  assert.equal(a2.side, a1.side);
  assert.equal(a2.utility, a1.utility);
  assert.equal(a2.throwName, a1.throwName);
  assert.equal(a2.image, a1.image, 'text-only update must keep the image');
  assert.equal(a2.createdAt, a1.createdAt, 'createdAt must be preserved');
  assert.ok(Date.parse(a2.updatedAt) > Date.parse(a1.updatedAt), 'updatedAt must advance');
  assert.ok(await exists(aFile), 'image file must survive a text-only update');
  assert.equal((await listUploads(ws.docsDir)).length, 2, 'text-only update must not create an upload');

  // --- keyword-only update (including map/side) ---
  await sleep(25);
  const kw = await putItem(base, a1.id, { map: 'Dust2', side: 'T', utility: 'A道具改名', throwName: 'A丢法改名' });
  assert.equal(kw.status, 200, `keyword update failed: ${kw.text}`);
  const a3 = kw.json.item;
  assert.equal(a3.id, a1.id);
  assert.equal(a3.createdAt, a1.createdAt);
  assert.equal(a3.image, a1.image, 'keyword-only update must keep the image');
  assert.equal(a3.map, 'Dust2');
  assert.equal(a3.side, 'T');
  assert.equal(a3.utility, 'A道具改名');
  assert.equal(a3.throwName, 'A丢法改名');
  assert.equal(a3.text, newText);
  assert.ok(Date.parse(a3.updatedAt) > Date.parse(a2.updatedAt), 'updatedAt must advance again');
  assert.ok(await exists(aFile));
  assert.equal((await listUploads(ws.docsDir)).length, 2);
  // Resorted: Mirage (B) before Dust2 (A).
  let data = await getData(base);
  assert.deepEqual(data.items.map((item) => item.id), [b1.id, a1.id]);
  assert.equal(data.updatedAt, a3.updatedAt);

  // --- self update with unchanged tuple must NOT be a duplicate conflict ---
  await sleep(25);
  const self = await putItem(base, a1.id, { text: 'v3 self' });
  assert.equal(self.status, 200, `self update should not conflict: ${self.text}`);
  assert.equal(self.json.item.text, 'v3 self');
  assert.equal(self.json.item.createdAt, a1.createdAt);
  const a4 = self.json.item;
  const dataBeforeConflict = await fsp.readFile(ws.dataFile, 'utf8');

  // --- duplicate conflict excluding self (target tuple belongs to B) ---
  await sleep(10);
  const conflict = await putItem(base, a1.id, { map: 'Mirage', side: 'T', utility: 'B道具', throwName: 'B丢法' });
  assert.equal(conflict.status, 409);
  assert.match(conflict.json.error, /已存在相同的道具 Profile/);
  assert.match(conflict.json.error, /Mirage \/ T \/ B道具 \/ B丢法/);
  assert.ok(conflict.json.fields?.utility);
  assert.equal(await fsp.readFile(ws.dataFile, 'utf8'), dataBeforeConflict, 'conflicting update must not change the data file');
  assert.equal((await listUploads(ws.docsDir)).length, 2, 'conflicting update must not create an upload');
  data = await getData(base);
  assert.deepEqual(data.items.find((item) => item.id === a1.id), a4);
  assert.deepEqual(data.items.find((item) => item.id === b1.id), b1);

  // --- 404 / empty body / unknown fields ---
  const missingId = crypto.randomUUID();
  const notFound = await putItem(base, missingId, { text: 'nope' });
  assert.equal(notFound.status, 404);
  assert.equal(notFound.json.error, `未找到该道具 Profile（id：${missingId}），可能已被删除`);
  const notFoundEncoded = await http(base, `/api/utilities/${encodeURIComponent('不存在 的 id')}`, { method: 'PUT', body: { text: 'x' } });
  assert.equal(notFoundEncoded.status, 404);
  assert.match(notFoundEncoded.json.error, /未找到该道具 Profile/);
  const emptyUpdate = await putItem(base, a1.id, {});
  assert.equal(emptyUpdate.status, 400);
  assert.equal(emptyUpdate.json.error, '没有可更新的字段，请至少提供一项修改（map / side / utility / throwName / text / imageDataUrl）');
  const unknownField = await putItem(base, a1.id, { foo: 'bar', id: 'hacked' });
  assert.equal(unknownField.status, 400);
  assert.equal(unknownField.json.error, '没有可更新的字段，请至少提供一项修改（map / side / utility / throwName / text / imageDataUrl）');
  assert.deepEqual(await getData(base), data, 'invalid updates must not change data');

  // --- invalid replacement images must not touch the item or uploads ---
  const svgBytes = await fsp.readFile(INVALID_FILES.svg);
  for (const [label, imageDataUrl, expectedStatus, match] of [
    ['SVG', bufferToDataUrl(svgBytes, 'image/svg+xml'), 400, /不支持 SVG 图片/],
    ['fake png', `data:image/png;base64,${(await fsp.readFile(INVALID_FILES.fakeTextPng)).toString('base64')}`, 400, /无法识别图片内容/],
    ['mismatch', bufferToDataUrl(svgBytes, 'image/png'), 400, /无法识别图片内容/],
  ]) {
    const res = await putItem(base, a1.id, { text: 'must not be saved', imageDataUrl });
    assert.equal(res.status, expectedStatus, `${label} replacement should be ${expectedStatus}`);
    assert.match(res.json.fields?.imageDataUrl ?? '', match);
    assert.match(res.json.error, match);
  }
  const bigPng = Buffer.alloc(12 * 1024 * 1024 + 1);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bigPng, 0);
  const oversizeReplace = await putItem(base, a1.id, { text: 'must not be saved', imageDataUrl: bufferToDataUrl(bigPng, 'image/png') });
  assert.equal(oversizeReplace.status, 413);
  assert.match(oversizeReplace.json.fields?.imageDataUrl ?? '', /图片过大/);
  data = await getData(base);
  assert.deepEqual(data.items.find((item) => item.id === a1.id), a4, 'rejected image replacements must leave the item untouched');
  assert.equal((await listUploads(ws.docsDir)).length, 2);
  assert.ok(await exists(aFile));

  // --- valid image replacement: new upload written, old unreferenced upload deleted ---
  await sleep(25);
  const replace = await putItem(base, a1.id, { imageDataUrl: await fixtureImageDataUrl('cardC') });
  assert.equal(replace.status, 200, `image replacement failed: ${replace.text}`);
  const a5 = replace.json.item;
  assert.equal(a5.id, a1.id);
  assert.equal(a5.createdAt, a1.createdAt);
  assert.notEqual(a5.image, a1.image, 'replaced image should get a new upload path');
  assert.match(a5.image, /^assets\/images\/uploads\/[0-9a-f-]{36}\.png$/);
  assert.equal(a5.map, a4.map);
  assert.equal(a5.utility, a4.utility);
  assert.equal(a5.throwName, a4.throwName);
  assert.equal(a5.text, a4.text);
  assert.ok(Date.parse(a5.updatedAt) > Date.parse(a4.updatedAt));
  const aNewFile = path.join(ws.docsDir, a5.image);
  assert.ok(await exists(aNewFile), 'new upload should exist');
  assert.ok((await fsp.readFile(aNewFile)).equals(await fsp.readFile(FIXTURE_IMAGES.cardC)), 'new upload bytes should match');
  assert.equal(await exists(aFile), false, 'old upload should be deleted once unreferenced');
  assert.equal((await http(base, `/${a1.image}`)).status, 404, 'old upload URL should 404 after replacement');
  assert.equal((await http(base, `/${a5.image}`)).status, 200);
  assert.deepEqual(await listUploads(ws.docsDir), [path.basename(b1.image), path.basename(a5.image)].sort());

  // --- old upload must survive while another item still references it ---
  const c1 = await createOk(base, {
    map: 'Nuke',
    side: 'CT',
    utility: '共享图道具 C',
    throwName: '共享图丢法 C',
    text: 'C',
    imageDataUrl: await fixtureImageDataUrl('cardD'),
  });
  const d1 = await createOk(base, {
    map: 'Nuke',
    side: 'T',
    utility: '共享图道具 D',
    throwName: '共享图丢法 D',
    text: 'D',
    imageDataUrl: await fixtureImageDataUrl('cardD'),
  });
  const cFile = path.join(ws.docsDir, c1.image);
  const dFile = path.join(ws.docsDir, d1.image);
  assert.notEqual(c1.image, d1.image, 'each create writes its own upload');
  assert.equal((await listUploads(ws.docsDir)).length, 4);
  // Simulate a shared reference directly in data JSON (the API cannot create shared uploads):
  // D now points at C's upload; D's original upload is removed by hand.
  data = await getData(base);
  data.items.find((item) => item.id === d1.id).image = c1.image;
  await writeDataFile(ws.docsDir, data);
  await fsp.rm(dFile, { force: true });
  assert.equal((await listUploads(ws.docsDir)).length, 3);

  // Replace C's image: C's old upload is still referenced by D, so it must survive.
  const cReplace = await putItem(base, c1.id, { imageDataUrl: await fixtureImageDataUrl('cardA') });
  assert.equal(cReplace.status, 200, `C image replacement failed: ${cReplace.text}`);
  const c2 = cReplace.json.item;
  assert.notEqual(c2.image, c1.image);
  const cNewFile = path.join(ws.docsDir, c2.image);
  assert.ok(await exists(cNewFile));
  assert.ok(await exists(cFile), 'old upload must survive while D still references it');
  assert.equal((await listUploads(ws.docsDir)).length, 4, 'B, A(new), C(old shared), C(new)');
  assert.equal((await http(base, `/${c1.image}`)).status, 200, 'shared old upload should still be served');

  // Deleting D removes the last reference to C's old upload => it is cleaned up.
  const delD = await deleteItem(base, d1.id);
  assert.equal(delD.status, 200);
  assert.equal(delD.json.deletedId, d1.id);
  assert.equal(delD.json.imageDeleted, true, 'last reference to the shared upload must delete it');
  assert.equal(await exists(cFile), false);
  assert.equal((await listUploads(ws.docsDir)).length, 3);

  // --- delete cleanup + 404 on missing ---
  const delB = await deleteItem(base, b1.id);
  assert.equal(delB.status, 200);
  assert.equal(delB.json.imageDeleted, true);
  assert.equal(await exists(bFile), false);
  const delBAgain = await deleteItem(base, b1.id);
  assert.equal(delBAgain.status, 404);
  assert.equal(delBAgain.json.error, `未找到该道具 Profile（id：${b1.id}），可能已被删除`);
  const delUnknown = await deleteItem(base, crypto.randomUUID());
  assert.equal(delUnknown.status, 404);
  // DELETE without the JSON content-type is rejected by the mutation guard.
  const delNoCt = await http(base, `/api/utilities/${a1.id}`, { method: 'DELETE' });
  assert.equal(delNoCt.status, 415);
  assert.ok((await getData(base)).items.some((item) => item.id === a1.id), 'rejected DELETE must not remove the item');

  // Delete everything that is left; uploads and data end up empty.
  for (const item of [a5, c2]) {
    const del = await deleteItem(base, item.id);
    assert.equal(del.status, 200);
    assert.equal(del.json.imageDeleted, true);
    assert.equal(await exists(path.join(ws.docsDir, item.image)), false);
  }
  data = await getData(base);
  assert.deepEqual(data.items, []);
  assert.deepEqual(await listUploads(ws.docsDir), []);
  assert.equal((await http(base, `/${a5.image}`)).status, 404);
  const finalRaw = await readDataFile(ws.docsDir);
  assert.deepEqual(finalRaw.items, []);
});

/* ========================================================================== */
/* 6. Fixtures: read fidelity, serving, seed-image protection, dirty tracking   */
/* ========================================================================== */

test('fixtures overlay: 20 items read verbatim, images served, seed uploads protected, dirty tracking', async (t) => {
  const { ws, base } = await boot(t, { fixtures: true, name: 'fixtures' });
  const fixtureJson = await readFixtureJson();
  const fixtureRaw = await fsp.readFile(path.join(ws.docsDir, 'data', 'utilities.json'));

  // --- GET returns the 20 fixture profiles verbatim, in the same order ---
  const data = await getData(base);
  assert.equal(data.version, fixtureJson.version);
  assert.equal(data.updatedAt, fixtureJson.updatedAt);
  assert.equal(data.items.length, 20);
  assert.deepEqual(data.items, fixtureJson.items, 'GET /api/utilities must return all 20 fixture profiles unchanged');
  const longTextItem = data.items.find((item) => item.id === 'ancient-ct-a-retake-long-text');
  assert.equal(Array.from(longTextItem.text).length, 1115, 'long fixture text should be 1115 Unicode code points');
  assert.equal(longTextItem.text, fixtureJson.items.find((item) => item.id === 'ancient-ct-a-retake-long-text').text);
  assert.match(data.items.find((item) => item.id === 'unicode-ct-special-chars').utility, /& < > " ' 道具名/);
  assert.equal(data.items.find((item) => item.id === 'nuke-ct-a-retake-missing-image').image, 'assets/images/fixtures/missing.png');

  const raw = await http(base, '/data/utilities.json');
  assert.equal(raw.status, 200);
  assert.ok(raw.buf.equals(fixtureRaw), 'static data file should be byte-identical to the fixtures JSON');

  // --- all 11 fixture images are served correctly; missing.png is 404 ---
  const fixtureImageDir = path.join(ws.docsDir, 'assets', 'images', 'fixtures');
  const imageFiles = (await fsp.readdir(fixtureImageDir)).sort();
  assert.equal(imageFiles.length, 11, 'fixtures should ship 11 images');
  const uniqueImages = [...new Set(fixtureJson.items.map((item) => item.image))];
  assert.equal(uniqueImages.length, 12, '12 distinct paths: 11 existing + missing.png');
  for (const imagePath of uniqueImages) {
    const res = await http(base, `/${imagePath}`);
    if (imagePath.endsWith('missing.png')) {
      assert.equal(res.status, 404, 'missing.png must stay missing (intentional fallback fixture)');
      continue;
    }
    assert.equal(res.status, 200, `${imagePath} should be served`);
    assert.equal(res.headers.get('content-type'), mimeForPath(imagePath), `${imagePath} content-type`);
    const onDisk = await fsp.readFile(path.join(ws.docsDir, imagePath));
    assert.ok(res.buf.equals(onDisk), `${imagePath} bytes should match the fixture file`);
    assert.equal(Number(res.headers.get('content-length')), onDisk.length);
  }
  assert.equal(await exists(path.join(fixtureImageDir, 'missing.png')), false);

  // --- clean status before mutations ---
  let status = await http(base, '/api/status');
  assert.equal(status.json.branch, 'main');
  assert.equal(status.json.dirty, 0);
  assert.equal(status.json.ahead, 0);
  assert.equal(status.json.lastCommit.subject, 'chore: initial test repo');
  assert.equal(status.json.error, undefined);

  // --- create: status dirty count matches git status exactly ---
  const created = await createOk(base, {
    map: 'Overpass',
    side: 'CT',
    utility: '夹具库新增道具',
    throwName: '夹具库新增丢法',
    text: '新增条目：<script>alert(\'new\')</script> & <b>bold</b> 🎯',
    imageDataUrl: await fixtureImageDataUrl('cardA'),
  });
  const createdFile = path.join(ws.docsDir, created.image);
  assert.ok(await exists(createdFile));
  assert.equal((await listUploads(ws.docsDir)).length, 1);
  status = await http(base, '/api/status');
  assert.equal(status.json.dirty, porcelainCount(ws.repoDir), 'dirty must equal the number of git status entries');
  assert.ok(status.json.dirty >= 2, 'data file + untracked upload should be dirty');
  assert.equal(status.json.ahead, 0);
  assert.equal(status.json.lastCommit.subject, 'chore: initial test repo', 'creating must not commit');
  const porcelainAfterCreate = porcelain(ws.repoDir);
  assert.ok(porcelainAfterCreate.some((line) => line.includes('docs/data/utilities.json')));
  assert.ok(porcelainAfterCreate.some((line) => line.includes('docs/assets/images/uploads')));

  // Update keeps it dirty (data only changes).
  await sleep(15);
  const updated = await putItem(base, created.id, { text: '更新后的文字' });
  assert.equal(updated.status, 200);
  status = await http(base, '/api/status');
  assert.equal(status.json.dirty, porcelainCount(ws.repoDir));
  assert.equal(status.json.ahead, 0);

  // Delete removes the upload; dirty count still matches git.
  const deleted = await deleteItem(base, created.id);
  assert.equal(deleted.status, 200);
  assert.equal(deleted.json.imageDeleted, true);
  assert.equal(await exists(createdFile), false);
  status = await http(base, '/api/status');
  assert.equal(status.json.dirty, porcelainCount(ws.repoDir));
  assert.equal(status.json.lastCommit.subject, 'chore: initial test repo');
  assert.equal(porcelain(ws.repoDir).some((line) => line.includes('uploads')), false, 'empty untracked uploads dir should not be dirty');

  // Reset the working tree so the seed-protection checks start clean again.
  git(['checkout', '--', 'docs/data/utilities.json'], ws.repoDir);
  status = await http(base, '/api/status');
  assert.equal(status.json.dirty, 0);

  // --- deleting / updating items that reference fixture (seed) images never deletes them ---
  const seedWide = path.join(ws.docsDir, 'assets', 'images', 'fixtures', 'wide-1600x500.png');
  const seedSquare = path.join(ws.docsDir, 'assets', 'images', 'fixtures', 'square-900x900.jpg');
  const wideSha = await sha256(seedWide);
  const squareSha = await sha256(seedSquare);

  // #1 references wide-1600x500.png.
  const delSeed = await deleteItem(base, 'mirage-ct-a-retake-ct');
  assert.equal(delSeed.status, 200);
  assert.equal(delSeed.json.deletedId, 'mirage-ct-a-retake-ct');
  assert.equal(delSeed.json.imageDeleted, false, 'seed fixture images must never be deleted by cleanup');
  assert.equal(await exists(seedWide), true);
  assert.equal(await sha256(seedWide), wideSha, 'seed image content must be untouched');

  // #14 references the intentionally missing fixture image.
  const delMissing = await deleteItem(base, 'nuke-ct-a-retake-missing-image');
  assert.equal(delMissing.status, 200);
  assert.equal(delMissing.json.imageDeleted, false);
  assert.equal(await exists(path.join(fixtureImageDir, 'missing.png')), false);

  // Update the text of #2 (square-900x900.jpg fixture image) => image kept.
  const squareItem = fixtureJson.items.find((item) => item.id === 'mirage-t-a-ct-a-ramp');
  const textUpdate = await putItem(base, squareItem.id, { text: '保留夹具图片的文字更新' });
  assert.equal(textUpdate.status, 200);
  assert.equal(textUpdate.json.item.image, 'assets/images/fixtures/square-900x900.jpg');
  assert.equal(textUpdate.json.item.createdAt, squareItem.createdAt);
  assert.equal(await sha256(seedSquare), squareSha);
  assert.equal(await exists(seedSquare), true);

  let after = await getData(base);
  assert.equal(after.items.length, 18, '20 fixtures - 2 deleted = 18');
  assert.equal(after.items.some((item) => item.id === 'mirage-ct-a-retake-ct'), false);
  assert.equal(after.items.some((item) => item.id === 'nuke-ct-a-retake-missing-image'), false);
  assert.equal((await fsp.readdir(fixtureImageDir)).length, 11, 'no fixture image removed');

  // --- a tampered upload reference must not let cleanup escape uploads/ ---
  const escapeItem = await createOk(base, {
    map: 'Ancient',
    side: 'T',
    utility: '路径逃逸清理测试',
    throwName: '路径逃逸丢法',
    text: 'x',
    imageDataUrl: await fixtureImageDataUrl('cardB'),
  });
  const escapeFile = path.join(ws.docsDir, escapeItem.image);
  const tampered = await getData(base);
  tampered.items.find((item) => item.id === escapeItem.id).image = 'assets/images/uploads/../data/utilities.json';
  await writeDataFile(ws.docsDir, tampered);
  const delEscape = await deleteItem(base, escapeItem.id);
  assert.equal(delEscape.status, 200);
  assert.equal(delEscape.json.imageDeleted, false, 'traversal image references must never be deleted');
  assert.ok(await exists(ws.dataFile), 'data file must not be deleted by crafted image reference');
  assert.equal((await getData(base)).items.length, 18, 'data file must remain valid after tampered cleanup attempt');
  // Clean the orphan file the tampering left behind (test hygiene only).
  await fsp.rm(escapeFile, { force: true });
});

/* ========================================================================== */
/* 7. Publish: clean, success, unpushed local commit, failure/retry, branch     */
/* ========================================================================== */

test('publish: clean, commit+push to bare remote, unpushed commit, failure/retry and branch guards', async (t) => {
  const { ws, base, origin } = await boot(t, { fixtures: true, name: 'publish' });
  const { repoDir, remoteDir } = ws;

  // --- publish with nothing to publish => clean, no commit/push ---
  const head0 = localHead(repoDir);
  const remote0 = remoteMain(remoteDir);
  const clean0 = await publish(base, { Origin: origin });
  assert.equal(clean0.status, 200, `clean publish failed: ${clean0.text}`);
  assert.deepEqual(clean0.json, { status: 'clean', message: '没有待发布的修改' });
  assert.equal(localHead(repoDir), head0);
  assert.equal(remoteMain(remoteDir), remote0);

  // --- create + publish => local commit + push; remote tree matches local ---
  const created = await createOk(base, {
    map: 'Overpass',
    side: 'CT',
    utility: '发布测试道具',
    throwName: '发布测试丢法',
    text: '发布测试文字：<script>alert(\'publish\')</script>\n\n第二段 🎯',
    imageDataUrl: await fixtureImageDataUrl('cardA'),
  });
  const beforePublishStatus = await http(base, '/api/status');
  assert.equal(beforePublishStatus.json.dirty, porcelainCount(repoDir));
  assert.ok(beforePublishStatus.json.dirty > 0);
  assert.equal(beforePublishStatus.json.ahead, 0);

  const pub1 = await publish(base, { Origin: origin });
  assert.equal(pub1.status, 200, `publish failed: ${pub1.status} ${pub1.text}`);
  assert.equal(pub1.json.status, 'pushed');
  assert.match(pub1.json.message, /已推送到 GitHub/);
  assert.deepEqual(Object.keys(pub1.json.commit).sort(), ['date', 'hash', 'shortHash', 'subject']);
  assert.match(pub1.json.commit.hash, /^[0-9a-f]{40}$/);
  assert.equal(pub1.json.commit.shortHash, pub1.json.commit.hash.slice(0, 7));
  assert.equal(pub1.json.commit.subject, 'chore: 更新 CS2 道具池');
  assertIso(pub1.json.commit.date, 'publish.commit.date');

  const head1 = localHead(repoDir);
  assert.equal(head1, pub1.json.commit.hash, 'publish should report the new HEAD');
  assert.equal(gitOut(['rev-parse', 'HEAD^'], repoDir), head0, 'new commit should be a child of the previous HEAD');
  assert.equal(gitOut(['log', '-1', '--format=%s'], repoDir), 'chore: 更新 CS2 道具池');
  assert.equal(porcelainCount(repoDir), 0, 'working tree should be clean after publish');
  assert.equal(remoteMain(remoteDir), head1, 'bare remote main should point at the new commit');
  assert.equal(remoteTree(remoteDir), localTree(repoDir), 'remote tree must match local HEAD tree');

  // Remote contains the data file and the uploaded image, with the new item committed.
  const remoteData = JSON.parse(await gitBlobAtRef(remoteDir, 'main', 'docs/data/utilities.json'));
  assert.equal(remoteData.items.length, 21);
  assert.deepEqual(remoteData.items.find((item) => item.id === created.id), created);
  const remoteImage = await gitShowBuffer(remoteDir, 'main', `docs/${created.image}`);
  assert.ok(remoteImage.equals(await fsp.readFile(FIXTURE_IMAGES.cardA)), 'remote should contain the uploaded image bytes');

  // Status after publish.
  const statusAfterPub = await http(base, '/api/status');
  assert.equal(statusAfterPub.json.branch, 'main');
  assert.equal(statusAfterPub.json.dirty, 0);
  assert.equal(statusAfterPub.json.ahead, 0);
  assert.equal(statusAfterPub.json.lastCommit.hash, head1);
  assert.equal(statusAfterPub.json.lastCommit.shortHash, head1.slice(0, 7));
  assert.equal(statusAfterPub.json.lastCommit.subject, 'chore: 更新 CS2 道具池');
  assert.equal(statusAfterPub.json.error, undefined);

  // --- second publish immediately => clean ---
  const clean1 = await publish(base, { Origin: origin });
  assert.equal(clean1.status, 200);
  assert.deepEqual(clean1.json, { status: 'clean', message: '没有待发布的修改' });
  assert.equal(localHead(repoDir), head1);
  assert.equal(remoteMain(remoteDir), head1);

  // --- no working-tree changes but an unpushed local commit => push it without a new commit ---
  const created2 = await createOk(base, {
    map: 'Nuke',
    side: 'T',
    utility: '本地已提交待推送',
    throwName: '本地已提交丢法',
    text: '这条变更会被手动提交但不推送。',
    imageDataUrl: await fixtureImageDataUrl('cardB'),
  });
  git(['add', '-A'], repoDir);
  git(['commit', '-m', 'local pre-existing commit'], repoDir);
  const head2 = localHead(repoDir);
  assert.notEqual(head2, head1);
  const statusUnpushed = await http(base, '/api/status');
  assert.equal(statusUnpushed.json.dirty, 0, 'working tree clean after manual commit');
  assert.equal(statusUnpushed.json.ahead, 1, 'one unpushed commit should be reported');
  assert.equal(statusUnpushed.json.lastCommit.subject, 'local pre-existing commit');

  const pub2 = await publish(base, { Origin: origin });
  assert.equal(pub2.status, 200, `unpushed-commit publish failed: ${pub2.text}`);
  assert.equal(pub2.json.status, 'pushed');
  assert.equal(pub2.json.commit.hash, head2, 'publish should push the existing commit instead of creating a new one');
  assert.equal(localHead(repoDir), head2, 'no new commit should be created');
  assert.equal(remoteMain(remoteDir), head2, 'bare remote should now have the local commit');
  assert.equal(remoteTree(remoteDir), localTree(repoDir));
  const remoteData2 = JSON.parse(await gitBlobAtRef(remoteDir, 'main', 'docs/data/utilities.json'));
  assert.equal(remoteData2.items.length, 22);
  assert.ok(remoteData2.items.some((item) => item.id === created2.id));
  const statusAfterPub2 = await http(base, '/api/status');
  assert.equal(statusAfterPub2.json.dirty, 0);
  assert.equal(statusAfterPub2.json.ahead, 0);
  assert.equal(statusAfterPub2.json.lastCommit.hash, head2);

  // --- failure path: invalid remote => 502 with useful detail, local commit retained ---
  const created3 = await createOk(base, {
    map: 'Ancient',
    side: 'T',
    utility: '推送失败保留提交',
    throwName: '推送失败丢法',
    text: '即使推送失败，本地提交也应保留。',
    imageDataUrl: await fixtureImageDataUrl('cardC'),
  });
  const headBeforeFail = localHead(repoDir);
  const brokenRemote = path.join(ws.root, 'does-not-exist', 'missing.git');
  git(['remote', 'set-url', 'origin', brokenRemote], repoDir);
  const statusDirtyBefore = await http(base, '/api/status');
  assert.ok(statusDirtyBefore.json.dirty > 0);
  assert.equal(statusDirtyBefore.json.ahead, 0);
  assert.equal(statusDirtyBefore.json.remote, brokenRemote);

  const failed = await publish(base, { Origin: origin });
  assert.equal(failed.status, 502, `publish with broken remote should be 502 (got ${failed.status}: ${failed.text.slice(0, 400)})`);
  assert.equal(failed.json.status, 'push_failed');
  assert.match(failed.json.error, /修改已在本地提交/);
  assert.match(failed.json.error, /推送到 GitHub 失败/);
  assert.match(failed.json.error, /再次点击/);
  assert.equal(typeof failed.json.detail, 'string');
  assert.ok(failed.json.detail.length > 0, 'failure detail should include git output');
  assert.match(failed.json.detail, /does not appear to be a git repository|Could not read from remote repository|No such file|not found|fatal:/i);
  assert.equal(failed.json.commit.hash, localHead(repoDir), 'failure payload should identify the retained local commit');
  assert.equal(failed.json.commit.shortHash, localHead(repoDir).slice(0, 7));
  assert.equal(failed.json.commit.subject, 'chore: 更新 CS2 道具池');

  const headAfterFail = localHead(repoDir);
  assert.notEqual(headAfterFail, headBeforeFail, 'local commit must be retained after push failure');
  assert.equal(gitOut(['rev-parse', 'HEAD^'], repoDir), headBeforeFail);
  assert.equal(porcelainCount(repoDir), 0, 'working tree clean after local commit even though push failed');
  const statusAfterFail = await http(base, '/api/status');
  assert.equal(statusAfterFail.json.dirty, 0);
  assert.equal(statusAfterFail.json.ahead, 1, 'the retained local commit should be reported as ahead');
  assert.equal(statusAfterFail.json.lastCommit.hash, headAfterFail);
  assert.equal(remoteMain(remoteDir), head2, 'the remote must not have changed after a failed push');

  // Retry after restoring the remote: the retained commit is pushed, no new commit.
  git(['remote', 'set-url', 'origin', remoteDir], repoDir);
  const retry = await publish(base, { Origin: origin });
  assert.equal(retry.status, 200, `retry publish failed: ${retry.text}`);
  assert.equal(retry.json.status, 'pushed');
  assert.equal(retry.json.commit.hash, headAfterFail, 'retry should push the retained commit');
  assert.equal(localHead(repoDir), headAfterFail, 'retry must not create another commit');
  assert.equal(remoteMain(remoteDir), headAfterFail);
  assert.equal(remoteTree(remoteDir), localTree(repoDir));
  const remoteData3 = JSON.parse(await gitBlobAtRef(remoteDir, 'main', 'docs/data/utilities.json'));
  assert.equal(remoteData3.items.length, 23);
  assert.ok(remoteData3.items.some((item) => item.id === created3.id));
  const statusAfterRetry = await http(base, '/api/status');
  assert.equal(statusAfterRetry.json.dirty, 0);
  assert.equal(statusAfterRetry.json.ahead, 0);

  // --- branch guard: non-main branch => 409, nothing committed or pushed ---
  git(['checkout', '-b', 'feature-branch'], repoDir);
  // Make a local change so a buggy publish would have something to commit.
  await fsp.appendFile(path.join(ws.docsDir, 'data', 'utilities.json'), '\n', 'utf8');
  const headOnFeature = localHead(repoDir);
  const remoteBeforeFeature = remoteMain(remoteDir);
  const featurePublish = await publish(base, { Origin: origin });
  assert.equal(featurePublish.status, 409, `non-main publish should be 409 (got ${featurePublish.status}: ${featurePublish.text})`);
  assert.match(featurePublish.json.error, /不是 main/);
  assert.match(featurePublish.json.error, /feature-branch/);
  assert.equal(localHead(repoDir), headOnFeature, 'non-main publish must not commit');
  assert.equal(remoteMain(remoteDir), remoteBeforeFeature, 'non-main publish must not push');
  const statusFeature = await http(base, '/api/status');
  assert.equal(statusFeature.json.branch, 'feature-branch');
  assert.ok(statusFeature.json.dirty > 0, 'local change should still be uncommitted');
  // Restore main and the clean tree.
  git(['checkout', '--', 'docs/data/utilities.json'], repoDir);
  git(['checkout', 'main'], repoDir);

  // --- detached HEAD => 409 ---
  git(['checkout', '--detach'], repoDir);
  const detachedPublish = await publish(base, { Origin: origin });
  assert.equal(detachedPublish.status, 409);
  assert.match(detachedPublish.json.error, /游离 HEAD/);
  assert.equal(localHead(repoDir), headAfterFail);
  git(['checkout', 'main'], repoDir);

  // Final clean publish after returning to main.
  const finalClean = await publish(base, { Origin: origin });
  assert.equal(finalClean.status, 200);
  assert.equal(finalClean.json.status, 'clean');
});

/* ========================================================================== */
/* 8. Empty pool lifecycle: clean publish, first item, delete-all publish       */
/* ========================================================================== */

test('empty pool publish lifecycle: clean, first item, delete-all, empty data publish', async (t) => {
  const { ws, base, origin } = await boot(t, { fixtures: false, name: 'empty-publish' });
  const { repoDir, remoteDir } = ws;

  // Fresh repo: nothing to publish.
  const clean0 = await publish(base, { Origin: origin });
  assert.equal(clean0.status, 200);
  assert.equal(clean0.json.status, 'clean');

  // Create the first item from an empty pool, then publish.
  const first = await createOk(base, {
    map: 'Mirage',
    side: 'CT',
    utility: '空池首条',
    throwName: '首条丢法',
    text: '空池里创建的第一条。',
    imageDataUrl: await fixtureImageDataUrl('cardA'),
  });
  assert.equal((await listUploads(ws.docsDir)).length, 1);
  const pub1 = await publish(base, { Origin: origin });
  assert.equal(pub1.status, 200, `first publish failed: ${pub1.text}`);
  assert.equal(pub1.json.status, 'pushed');
  assert.equal(remoteMain(remoteDir), localHead(repoDir));
  assert.equal(remoteTree(remoteDir), localTree(repoDir));
  let remoteData = JSON.parse(await gitBlobAtRef(remoteDir, 'main', 'docs/data/utilities.json'));
  assert.equal(remoteData.items.length, 1);
  assert.deepEqual(remoteData.items[0], first);

  // Delete the only item: upload cleaned up, data empty; publish the empty library.
  const del = await deleteItem(base, first.id);
  assert.equal(del.status, 200);
  assert.equal(del.json.imageDeleted, true);
  assert.deepEqual(await listUploads(ws.docsDir), []);
  let localData = await readDataFile(ws.docsDir);
  assert.deepEqual(localData.items, []);
  const statusDirty = await http(base, '/api/status');
  assert.equal(statusDirty.json.dirty, porcelainCount(repoDir));
  assert.ok(statusDirty.json.dirty >= 1);

  const pub2 = await publish(base, { Origin: origin });
  assert.equal(pub2.status, 200, `empty-library publish failed: ${pub2.text}`);
  assert.equal(pub2.json.status, 'pushed');
  assert.equal(remoteMain(remoteDir), localHead(repoDir));
  assert.equal(remoteTree(remoteDir), localTree(repoDir));
  remoteData = JSON.parse(await gitBlobAtRef(remoteDir, 'main', 'docs/data/utilities.json'));
  assert.deepEqual(remoteData.items, [], 'published empty library must contain zero items');
  const remoteTreeFiles = gitOut(['--git-dir', remoteDir, 'ls-tree', '-r', '--name-only', 'main'], REPO_ROOT).split(/\r?\n/);
  assert.ok(!remoteTreeFiles.some((file) => file.startsWith('docs/assets/images/uploads/')), 'deleted upload must not linger in the remote tree');
  assert.ok(remoteTreeFiles.includes('docs/data/utilities.json'));
  const statusClean = await http(base, '/api/status');
  assert.equal(statusClean.json.dirty, 0);
  assert.equal(statusClean.json.ahead, 0);
  assert.equal(statusClean.json.lastCommit.hash, pub2.json.commit.hash);

  // Publishing again is clean.
  const clean2 = await publish(base, { Origin: origin });
  assert.equal(clean2.status, 200);
  assert.equal(clean2.json.status, 'clean');
});

/* ========================================================================== */
/* 9. Concurrency: parallel creates are serialized, no lost updates/duplicates   */
/* ========================================================================== */

test('concurrent creates: no lost updates, exactly one winner for a duplicate tuple, no orphan uploads', async (t) => {
  const { ws, base } = await boot(t, { fixtures: false, name: 'concurrency' });

  const distinct = await Promise.all(
    ['Mirage', 'Inferno', 'Dust2', 'Nuke', 'Ancient'].map((map, index) =>
      postItem(base, {
        map,
        side: index % 2 === 0 ? 'CT' : 'T',
        utility: `并发道具 ${index}`,
        throwName: `并发丢法 ${index}`,
        text: `并发文本 ${index}`,
      })
    )
  );
  for (const res of distinct) {
    assert.equal(res.status, 201, `concurrent create failed: ${res.status} ${res.text}`);
    assertItemShape(res.json.item);
  }
  assert.equal(new Set(distinct.map((res) => res.json.item.id)).size, 5);
  let data = await getData(base);
  assert.equal(data.items.length, 5, 'all concurrent creates must be persisted');
  assert.equal((await listUploads(ws.docsDir)).length, 5);

  // Two concurrent creates with the SAME tuple: one 201, one 409, exactly one upload.
  const sameBody = {
    map: 'Overpass',
    side: 'CT',
    utility: '并发重复道具',
    throwName: '并发重复丢法',
    text: '重复竞争',
    imageDataUrl: await fixtureImageDataUrl('cardB'),
  };
  const [r1, r2] = await Promise.all([
    http(base, '/api/utilities', { method: 'POST', body: sameBody }),
    http(base, '/api/utilities', { method: 'POST', body: sameBody }),
  ]);
  assert.deepEqual([r1.status, r2.status].sort((a, b) => a - b), [201, 409], `expected one 201 and one 409, got ${r1.status}/${r2.status}`);
  const conflict = r1.status === 409 ? r1 : r2;
  assert.match(conflict.json.error, /已存在相同的道具 Profile/);
  data = await getData(base);
  assert.equal(data.items.length, 6);
  assert.equal(data.items.filter((item) => item.utility === '并发重复道具').length, 1);
  assert.equal((await listUploads(ws.docsDir)).length, 6, 'the losing duplicate must not leave an upload behind');
  assert.equal(await fsp.readFile(ws.dataFile, 'utf8').then((raw) => JSON.parse(raw).items.length), 6);
});

/* ========================================================================== */
/* 10. Real repository purity: tests never touched the shipped docs/repo        */
/* ========================================================================== */

test('real repository is untouched: docs/data/utilities.json stays empty, no real uploads or QA commits', async (t) => {
  // Baseline recorded when the test file was loaded.
  const baselineParsed = JSON.parse(REAL_BASELINE.dataRaw.toString('utf8'));
  assert.deepEqual(baselineParsed.items, [], 'real docs/data/utilities.json must be the empty library');
  assert.equal(REAL_BASELINE.dataRaw.length, 77, 'real docs/data/utilities.json should be the 77-byte empty library');

  // Run the real server READ-ONLY against the real docs dir (repo dir still temp, so
  // status/git can never point at the real repository) and make only GET requests.
  const ws = await createTempWorkspace({ fixtures: false, name: 'real-readonly' });
  const server = await startServer({ docsDir: REAL_DOCS_DIR, repoDir: ws.repoDir });
  t.after(async () => {
    await server.stop();
    await ws.cleanup();
  });
  const base = server.baseUrl;

  const data = await getData(base);
  assert.deepEqual(data.items, [], 'real library must remain empty');
  const raw = await http(base, '/data/utilities.json');
  assert.equal(raw.status, 200);
  assert.ok(raw.buf.equals(REAL_BASELINE.dataRaw), 'served real data must equal the empty baseline');
  assert.equal((await http(base, '/')).status, 200);
  assert.equal((await http(base, '/admin')).status, 200);
  assert.equal((await http(base, '/assets/images/uploads/does-not-exist.png')).status, 404);
  await server.stop();

  // Nothing changed on the real docs/ disk.
  const afterRaw = await fsp.readFile(REAL_DATA_FILE);
  assert.ok(afterRaw.equals(REAL_BASELINE.dataRaw), 'real docs/data/utilities.json must be byte-identical after the run');
  assert.equal(afterRaw.length, 77);
  assert.deepEqual(JSON.parse(afterRaw.toString('utf8')).items, []);
  if (await exists(REAL_UPLOADS_DIR)) {
    assert.deepEqual(await fsp.readdir(REAL_UPLOADS_DIR), [], 'real uploads directory must stay empty');
  }
  assert.equal(await exists(path.join(REAL_DOCS_DIR, 'assets', 'images', 'fixtures')), false, 'fixtures must never be copied into real docs/');
  // Walk the real docs tree and make sure no fixture/upload image ever landed in it.
  const realFiles = [];
  async function walk(dir) {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(abs);
      else realFiles.push(path.relative(REAL_DOCS_DIR, abs).replace(/\\/g, '/'));
    }
  }
  await walk(REAL_DOCS_DIR);
  assert.ok(
    !realFiles.some((file) => file.startsWith('assets/images/fixtures/') || file.startsWith('assets/images/uploads/')),
    `real docs/ must not contain fixture or upload images: ${realFiles.join(', ')}`
  );
  assert.ok(
    !realFiles.some((file) => /^assets\/images\/.*\.(png|jpe?g|webp|gif|avif)$/i.test(file)),
    `real docs/assets/images/ must not contain sample images: ${realFiles.join(', ')}`
  );
  const realDataEntries = await fsp.readdir(path.dirname(REAL_DATA_FILE));
  assert.deepEqual(realDataEntries, ['utilities.json'], 'no temp file may be left in real docs/data');

  // Real git remote must not have been changed by the tests.
  const currentRemote = gitOut(['remote', 'get-url', 'origin'], REPO_ROOT);
  assert.equal(currentRemote, REAL_BASELINE.remote, 'real git remote must be unchanged');

  // No commit authored by the QA identity may exist in the real repository.
  const authors = gitOut(['log', '--all', '--format=%an <%ae>'], REPO_ROOT);
  assert.ok(!authors.includes('qa@example.test'), 'tests must never create commits in the real repository');
  assert.ok(!authors.includes('CSUtility QA'), 'tests must never create commits in the real repository');
});
