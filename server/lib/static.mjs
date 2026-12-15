import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { sendHtml, sendText, mimeTypeFor } from './http.mjs';

/**
 * Static serving for the docs site (/) and the local admin UI (/admin).
 *
 * - Path traversal is rejected after decoding via resolve() containment and a
 *   realpath containment check (symlinks cannot escape the root).
 * - `/` and `/data/utilities.json` are `no-store` so local preview is always
 *   fresh; other assets revalidate with ETag (`no-cache`), except uploaded
 *   images (uuid file names) which are immutable.
 * - Admin HTML gets a strict CSP (all assets are same-origin, previews use
 *   data: URLs, no inline scripts/styles).
 * - GET + HEAD only; all other methods get 405.
 */

const ADMIN_CSP = [
  "default-src 'self'",
  "img-src 'self' data:",
  "style-src 'self'",
  "script-src 'self'",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const ADMIN_SECURITY_HEADERS = {
  'Content-Security-Policy': ADMIN_CSP,
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

const DOCS_SECURITY_HEADERS = {
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

const UPLOAD_PREFIX = 'assets/images/uploads/';

function isPathInside(root, target) {
  return target === root || target.startsWith(root + path.sep);
}

/** Cache policy for docs static files. */
export function docsCacheControl(pathname) {
  if (pathname === '/' || pathname === '/data/utilities.json') return 'no-store';
  if (pathname.toLowerCase().endsWith('.html') || pathname.toLowerCase().endsWith('.htm')) return 'no-store';
  if (pathname.startsWith(`/${UPLOAD_PREFIX}`)) return 'public, max-age=31536000, immutable';
  return 'no-cache';
}

export function adminCacheControl(pathname) {
  if (pathname.toLowerCase().endsWith('.html') || pathname === '/admin' || pathname === '/admin/') return 'no-store';
  return 'no-cache';
}

/**
 * Try to serve a file beneath rootDir.
 * @returns {Promise<'served'|'not-found'|'forbidden'>}
 */
export async function tryServeFile(req, res, { rootDir, relPath, cacheControl, extraHeaders = {}, status = 200, allowNotModified = true }) {
  if (typeof relPath !== 'string' || relPath === '' || relPath.includes('\0')) return 'forbidden';

  const root = path.resolve(rootDir);
  const target = path.resolve(root, relPath);
  if (!isPathInside(root, target)) return 'forbidden';

  const segments = relPath.split(/[\\/]+/).filter(Boolean);
  if (segments.some((segment) => segment === '..' || segment.toLowerCase() === '.git')) return 'forbidden';

  let realRoot;
  try {
    realRoot = await fsp.realpath(root);
  } catch {
    return 'not-found';
  }

  let realTarget;
  try {
    realTarget = await fsp.realpath(target);
  } catch (err) {
    if (['ENOENT', 'ENOTDIR', 'EINVAL', 'ENAMETOOLONG'].includes(err?.code)) return 'not-found';
    throw err;
  }
  if (!isPathInside(realRoot, realTarget)) return 'forbidden';

  let stat;
  try {
    stat = await fsp.stat(realTarget);
  } catch (err) {
    if (['ENOENT', 'ENOTDIR', 'EINVAL'].includes(err?.code)) return 'not-found';
    throw err;
  }
  if (!stat.isFile()) return 'not-found';

  const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const lastModified = stat.mtime.toUTCString();
  const headers = {
    'Content-Type': mimeTypeFor(realTarget),
    'Cache-Control': cacheControl || 'no-cache',
    ETag: etag,
    'Last-Modified': lastModified,
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  };

  if (allowNotModified && status === 200) {
    const ifNoneMatch = req.headers['if-none-match'];
    if (typeof ifNoneMatch === 'string' && (ifNoneMatch.trim() === '*' || ifNoneMatch.split(',').map((part) => part.trim()).includes(etag))) {
      res.writeHead(304, { ETag: etag, 'Last-Modified': lastModified, 'Cache-Control': headers['Cache-Control'], 'X-Content-Type-Options': 'nosniff', ...extraHeaders });
      res.end();
      return 'served';
    }
  }

  headers['Content-Length'] = stat.size;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') {
    res.end();
    return 'served';
  }

  await new Promise((resolve) => {
    const stream = fs.createReadStream(realTarget);
    stream.on('error', (err) => {
      console.error(`[CSUtility] 读取静态文件失败：${realTarget} — ${err.message}`);
      if (!res.headersSent) {
        sendText(req, res, 500, '读取文件失败');
      } else {
        res.destroy();
      }
      resolve();
    });
    stream.on('end', resolve);
    stream.pipe(res);
  });
  return 'served';
}

function notFoundHtml(title, message) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · CSUtility</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #F3EFE7; color: #171A16; font-family: "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif; }
  main { max-width: 34rem; padding: 2rem; text-align: center; }
  .code { display: inline-flex; align-items: center; justify-content: center; width: 4.5rem; height: 4.5rem; border-radius: 1.4rem; background: #F06A3B; color: #171A16; font-size: 1.6rem; font-weight: 800; }
  h1 { margin: 1.2rem 0 .6rem; font-size: 1.8rem; }
  p { margin: 0; font-size: 1.05rem; line-height: 1.7; color: #5F5F57; }
  a { display: inline-block; margin-top: 1.4rem; color: #171A16; font-weight: 700; font-size: 1.05rem; }
</style>
</head>
<body>
<main>
  <span class="code" aria-hidden="true">404</span>
  <h1>${title}</h1>
  <p>${message}</p>
  <a href="/">返回站点首页</a>
</main>
</body>
</html>`;
}

async function sendDocsNotFound(req, res, { docsDir, method }) {
  if (method === 'HEAD') {
    sendText(req, res, 404, '404 Not Found', { headers: { 'Cache-Control': 'no-store' } });
    return;
  }
  try {
    const html = await fsp.readFile(path.join(docsDir, '404.html'), 'utf8');
    sendHtml(req, res, 404, html, { 'Cache-Control': 'no-store', ...DOCS_SECURITY_HEADERS });
    return;
  } catch {
    /* fall through to built-in 404 */
  }
  sendHtml(req, res, 404, notFoundHtml('页面不存在', '本地预览没有找到这个页面。请检查地址，或返回首页继续浏览。'), {
    'Cache-Control': 'no-store',
    ...DOCS_SECURITY_HEADERS,
  });
}

/**
 * Serve the static docs site for any non-API, non-admin GET/HEAD request.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 */
export async function handleDocsRequest(req, res, { docsDir, method, pathname, rawPathname, search }) {
  if (method !== 'GET' && method !== 'HEAD') {
    sendText(req, res, 405, 'Method Not Allowed', { headers: { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' } });
    return;
  }

  if (pathname === '/') {
    const result = await tryServeFile(req, res, {
      rootDir: docsDir,
      relPath: 'index.html',
      cacheControl: 'no-store',
      extraHeaders: DOCS_SECURITY_HEADERS,
    });
    if (result !== 'served') await sendDocsNotFound(req, res, { docsDir, method });
    return;
  }

  const rel = pathname.replace(/^\/+/, '');
  if (rel === '') {
    const result = await tryServeFile(req, res, {
      rootDir: docsDir,
      relPath: 'index.html',
      cacheControl: 'no-store',
      extraHeaders: DOCS_SECURITY_HEADERS,
    });
    if (result !== 'served') await sendDocsNotFound(req, res, { docsDir, method });
    return;
  }

  if (rel.endsWith('/')) {
    const result = await tryServeFile(req, res, {
      rootDir: docsDir,
      relPath: `${rel}index.html`,
      cacheControl: docsCacheControl(pathname),
      extraHeaders: DOCS_SECURITY_HEADERS,
    });
    if (result === 'forbidden') sendText(req, res, 403, 'Forbidden', { headers: { 'Cache-Control': 'no-store' } });
    else if (result !== 'served') await sendDocsNotFound(req, res, { docsDir, method });
    return;
  }

  const result = await tryServeFile(req, res, {
    rootDir: docsDir,
    relPath: rel,
    cacheControl: docsCacheControl(pathname),
    extraHeaders: DOCS_SECURITY_HEADERS,
  });
  if (result === 'forbidden') {
    sendText(req, res, 403, 'Forbidden', { headers: { 'Cache-Control': 'no-store' } });
    return;
  }
  if (result === 'served') return;

  // A directory requested without a trailing slash: redirect so relative links
  // inside its index.html resolve correctly (mirrors GitHub Pages / static hosts).
  try {
    const stat = await fsp.stat(path.join(docsDir, rel));
    if (stat.isDirectory() && isPathInside(path.resolve(docsDir), path.resolve(docsDir, rel))) {
      const location = `${rawPathname.replace(/\/+$/, '')}/${search || ''}`;
      res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end();
      return;
    }
  } catch {
    /* ignore: fall through to 404 */
  }
  await sendDocsNotFound(req, res, { docsDir, method });
}

/**
 * Serve the admin UI: /admin and /admin/ -> admin.html, plus its static assets
 * from server/public. Uses absolute asset URLs in the HTML, so both /admin and
 * /admin/ work without a redirect.
 */
export async function handleAdminRequest(req, res, { adminDir, method, pathname }) {
  if (method !== 'GET' && method !== 'HEAD') {
    sendText(req, res, 405, 'Method Not Allowed', { headers: { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' } });
    return;
  }

  let rel;
  if (pathname === '/admin' || pathname === '/admin/') {
    rel = 'admin.html';
  } else {
    rel = pathname.slice('/admin/'.length);
    if (!rel) rel = 'admin.html';
  }

  const isHtml = rel.toLowerCase().endsWith('.html') || rel.toLowerCase().endsWith('.htm');
  const extraHeaders = isHtml ? ADMIN_SECURITY_HEADERS : { 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' };
  const cacheControl = isHtml ? 'no-store' : 'no-cache';

  const result = await tryServeFile(req, res, {
    rootDir: adminDir,
    relPath: rel,
    cacheControl,
    extraHeaders,
    allowNotModified: !isHtml,
  });

  if (result === 'served') return;
  if (result === 'forbidden') {
    sendText(req, res, 403, 'Forbidden', { headers: { 'Cache-Control': 'no-store' } });
    return;
  }
  sendText(req, res, 404, '404 Not Found', { headers: { 'Cache-Control': 'no-store' } });
}

/** /favicon.ico: docs favicon when present, otherwise a quiet 204. */
export async function handleFaviconIco(req, res, { docsDir, method }) {
  const result = await tryServeFile(req, res, {
    rootDir: docsDir,
    relPath: 'favicon.ico',
    cacheControl: 'no-cache',
    allowNotModified: false,
  });
  if (result === 'served') return;
  if (method === 'HEAD') {
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  res.writeHead(204, { 'Cache-Control': 'no-store' });
  res.end();
}

/** /favicon.svg: docs favicon when present, otherwise the admin brand icon. */
export async function handleFaviconSvg(req, res, { docsDir, adminDir, method }) {
  const docsResult = await tryServeFile(req, res, {
    rootDir: docsDir,
    relPath: 'favicon.svg',
    cacheControl: 'no-cache',
    allowNotModified: false,
  });
  if (docsResult === 'served') return;
  if (docsResult === 'forbidden') {
    sendText(req, res, 403, 'Forbidden');
    return;
  }
  const adminResult = await tryServeFile(req, res, {
    rootDir: adminDir,
    relPath: 'favicon.svg',
    cacheControl: 'no-cache',
    allowNotModified: false,
  });
  if (adminResult === 'served') return;
  sendText(req, res, 404, '404 Not Found', { headers: { 'Cache-Control': 'no-store' } });
}
