#!/usr/bin/env node
/**
 * CSUtility local backend.
 *
 *   node server/server.mjs        (or: npm start)
 *
 * Serves:
 *   /                     static site from <docs>/ (docs/ by default)
 *   /admin, /admin/*      local admin UI (server/public)
 *   /api/*                JSON API (health, utilities CRUD, git status, publish)
 *
 * Multi-image utilities (iteration 4): each item has `images: string[]`
 * (1..12 ordered paths; legacy `image` is normalized on read). POST accepts
 * `imageDataUrls` (legacy `imageDataUrl` fallback); PUT accepts `keepImages`
 * plus `imageDataUrls` (legacy `imageDataUrl` fallback). Limits: 12 images per
 * item, 12 MiB decoded per image, 64 MiB decoded for NEW images per request,
 * 96 MiB request body. See server/lib/config.mjs + images.mjs + store.mjs.
 *
 * Defaults bind 127.0.0.1:4173. Environment overrides:
 *   PORT                 listen port (default 4173; 0 = ephemeral)
 *   HOST                 bind address (default 127.0.0.1)
 *   CSUTILITY_DOCS_DIR   docs root served + written (default <repo>/docs)
 *   CSUTILITY_REPO_DIR   git root for /api/status and /api/publish (default: parent of server/)
 *   CSUTILITY_PAGES_URL  public Pages URL reported by /api/status
 *                        (default https://wkk66d.github.io/CSUtility/)
 *
 * Zero external dependencies (Node >= 20, ESM). Local-only: no authentication;
 * keep the default loopback bind. Mutating API calls require
 * Content-Type: application/json and a same-origin (or absent) Origin header.
 */
import http from 'node:http';
import { loadConfig } from './lib/config.mjs';
import { HttpError } from './lib/errors.mjs';
import { createStore } from './lib/store.mjs';
import { getGitStatus, publishChanges } from './lib/git.mjs';
import {
  isAllowedOrigin,
  isJsonContentType,
  readJsonBody,
  sendErrorResponse,
  sendJson,
  sendText,
} from './lib/http.mjs';
import {
  handleAdminRequest,
  handleDocsRequest,
  handleFaviconIco,
  handleFaviconSvg,
} from './lib/static.mjs';

const API_PREFIX = '/api';

function isApiPath(pathname) {
  return pathname === API_PREFIX || pathname.startsWith(`${API_PREFIX}/`);
}

function methodNotAllowed(req, res, allow) {
  sendJson(req, res, 405, { error: '不支持的请求方法' }, { Allow: allow });
}

function apiNotFound(req, res) {
  sendJson(req, res, 404, { error: '接口不存在' });
}

/**
 * @param {ReturnType<typeof loadConfig>} config
 */
function createApp(config) {
  const store = createStore(config);
  const state = { publishInProgress: false };

  function guardMutation(req, res) {
    if (!isAllowedOrigin(req.headers.origin, req.headers.host, config.port)) {
      sendJson(req, res, 403, { error: '拒绝跨站请求：Origin 与当前站点不匹配' });
      return false;
    }
    if (!isJsonContentType(req.headers['content-type'])) {
      sendJson(req, res, 415, { error: '请求必须使用 Content-Type: application/json' });
      return false;
    }
    return true;
  }

  async function handleApi(req, res, { method, pathname }) {
    // Tolerate a trailing slash on API routes (/api/utilities/ -> /api/utilities).
    const apiPath = pathname.replace(/\/+$/, '') || '/';

    if (apiPath === '/api/health') {
      if (method === 'GET' || method === 'HEAD') {
        sendJson(req, res, 200, { ok: true });
        return;
      }
      methodNotAllowed(req, res, 'GET, HEAD');
      return;
    }

    if (apiPath === '/api/utilities') {
      if (method === 'GET' || method === 'HEAD') {
        const data = await store.getData();
        sendJson(req, res, 200, data);
        return;
      }
      if (method === 'POST') {
        if (!guardMutation(req, res)) return;
        const body = await readJsonBody(req, { limit: config.maxBodyBytes });
        const item = await store.createItem(body);
        sendJson(req, res, 201, { item });
        return;
      }
      methodNotAllowed(req, res, 'GET, HEAD, POST');
      return;
    }

    if (apiPath.startsWith('/api/utilities/')) {
      const id = apiPath.slice('/api/utilities/'.length);
      if (!id || id.includes('/')) {
        apiNotFound(req, res);
        return;
      }
      if (method === 'PUT') {
        if (!guardMutation(req, res)) return;
        const body = await readJsonBody(req, { limit: config.maxBodyBytes });
        const item = await store.updateItem(id, body);
        sendJson(req, res, 200, { item });
        return;
      }
      if (method === 'DELETE') {
        if (!guardMutation(req, res)) return;
        req.resume();
        const result = await store.deleteItem(id);
        sendJson(req, res, 200, result);
        return;
      }
      methodNotAllowed(req, res, 'PUT, DELETE');
      return;
    }

    if (apiPath === '/api/status') {
      if (method === 'GET' || method === 'HEAD') {
        let status;
        try {
          status = await getGitStatus({ repoDir: config.repoDir, pagesUrl: config.pagesUrl });
        } catch (err) {
          // Defensive: getGitStatus is designed not to throw, but status must
          // never take down the admin header.
          status = {
            ok: true,
            branch: null,
            dirty: 0,
            ahead: 0,
            remote: null,
            lastCommit: null,
            pagesUrl: config.pagesUrl,
            error: `读取 Git 状态失败：${err?.message || String(err)}`,
          };
        }
        sendJson(req, res, 200, status);
        return;
      }
      methodNotAllowed(req, res, 'GET, HEAD');
      return;
    }

    if (apiPath === '/api/publish') {
      if (method !== 'POST') {
        methodNotAllowed(req, res, 'POST');
        return;
      }
      if (!guardMutation(req, res)) return;
      if (state.publishInProgress) {
        req.resume();
        sendJson(req, res, 409, { error: '已有发布任务正在进行，请稍候再试' });
        return;
      }
      state.publishInProgress = true;
      try {
        // Body is optional for publish; validate it if present so malformed
        // JSON is rejected before touching git.
        await readJsonBody(req, { limit: config.maxBodyBytes, optional: true });
        const result = await publishChanges({
          repoDir: config.repoDir,
          runExclusive: store.runExclusive,
          pushTimeoutMs: config.publishTimeoutMs,
        });
        sendJson(req, res, 200, result);
      } finally {
        state.publishInProgress = false;
      }
      return;
    }

    apiNotFound(req, res);
  }

  async function handleRequest(req, res) {
    const method = (req.method || 'GET').toUpperCase();

    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      sendText(req, res, 400, 'Bad Request');
      return;
    }

    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      sendText(req, res, 400, 'Bad Request');
      return;
    }
    if (pathname.includes('\0')) {
      sendText(req, res, 400, 'Bad Request');
      return;
    }

    if (isApiPath(pathname)) {
      await handleApi(req, res, { method, pathname });
      return;
    }

    if (pathname === '/favicon.ico') {
      await handleFaviconIco(req, res, { docsDir: config.docsDir, method });
      return;
    }
    if (pathname === '/favicon.svg') {
      await handleFaviconSvg(req, res, { docsDir: config.docsDir, adminDir: config.adminDir, method });
      return;
    }

    if (pathname === '/admin' || pathname === '/admin/' || pathname.startsWith('/admin/')) {
      await handleAdminRequest(req, res, { adminDir: config.adminDir, method, pathname });
      return;
    }

    await handleDocsRequest(req, res, {
      docsDir: config.docsDir,
      method,
      pathname,
      rawPathname: url.pathname,
      search: url.search,
    });
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (res.writableEnded || res.destroyed) return;
      const rawPath = String(req.url || '').split('?')[0];
      let decodedPath = rawPath;
      try {
        decodedPath = decodeURIComponent(rawPath);
      } catch {
        /* keep raw */
      }
      try {
        if (isApiPath(decodedPath)) {
          sendErrorResponse(req, res, err);
        } else {
          console.error('[CSUtility] 静态请求处理失败：', err);
          sendText(req, res, 500, '服务器内部错误');
        }
      } catch (writeErr) {
        console.error('[CSUtility] 写入错误响应失败：', writeErr);
        try {
          res.destroy();
        } catch {
          /* ignore */
        }
      }
    });
  });

  return { server, store, state };
}

function formatStartupMessage(config, actualPort) {
  const hostForUrl = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  const hostPart = hostForUrl.includes(':') ? `[${hostForUrl}]` : hostForUrl;
  const base = `http://${hostPart}:${actualPort}`;
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(config.host);
  const lines = [
    '',
    'CSUtility 本地服务已启动',
    '',
    `  管理后台   ${base}/admin`,
    `  站点预览   ${base}/`,
    `  数据文件   ${config.dataFile}`,
    `  图片上传   ${config.uploadsDir}`,
    `  上传限制   每道具 1–${config.maxImages} 张 · 单张 ≤ ${Math.round(config.maxImageBytes / 1024 / 1024)} MB · 单次新增合计 ≤ ${Math.round(config.maxNewImagesTotalBytes / 1024 / 1024)} MB`,
    `  Git 仓库   ${config.repoDir}`,
    `  发布目标   GitHub Pages（${config.pagesUrl}）`,
    '',
    loopback
      ? '  仅监听本机回环地址；按 Ctrl+C 停止服务。'
      : '  注意：当前 HOST 不是回环地址，管理后台没有登录鉴权，请勿暴露到公网！',
    '',
  ];
  return lines.join('\n');
}

function main() {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    console.error(`\n[启动失败] ${err.message}\n`);
    process.exitCode = 1;
    return;
  }

  const { server } = createApp(config);

  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      console.error(`\n[启动失败] 端口 ${config.port} 已被占用，无法启动 CSUtility 本地服务。`);
      console.error('  请关闭占用该端口的程序，或改用其他端口，例如：');
      console.error('    PowerShell:  $env:PORT = 4174; npm start');
      console.error('    cmd:         set PORT=4174 && npm start');
      console.error('  然后打开日志中打印的管理后台地址。\n');
      process.exit(1);
    }
    console.error(`\n[启动失败] ${err?.message || err}\n`);
    process.exit(1);
  });

  server.listen(config.port, config.host, () => {
    const address = server.address();
    const actualPort = address && typeof address === 'object' ? address.port : config.port;
    console.log(formatStartupMessage(config, actualPort));
  });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n收到 ${signal}，正在停止 CSUtility 本地服务…`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main();
