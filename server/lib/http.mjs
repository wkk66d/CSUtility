import { HttpError } from './errors.mjs';

/** MIME types used by the docs site and the admin UI. */
export const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.pdf': 'application/pdf',
};

export function mimeTypeFor(filePath) {
  const ext = String(filePath).toLowerCase().match(/\.[a-z0-9]+$/)?.[0] ?? '';
  return MIME_TYPES[ext] ?? 'application/octet-stream';
}

export function sendJson(req, res, status, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    ...extraHeaders,
  });
  if (req.method === 'HEAD') res.end();
  else res.end(body);
}

export function sendText(req, res, status, text, { contentType = 'text/plain; charset=utf-8', headers = {} } = {}) {
  const body = Buffer.from(String(text), 'utf8');
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': body.length,
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  if (req.method === 'HEAD') res.end();
  else res.end(body);
}

export function sendHtml(req, res, status, html, headers = {}) {
  sendText(req, res, status, html, { contentType: 'text/html; charset=utf-8', headers });
}

/** Map any thrown value to a JSON error response (never throws). */
export function sendErrorResponse(req, res, err) {
  if (res.headersSent) {
    try {
      res.end();
    } catch {
      /* ignore */
    }
    return;
  }
  if (err instanceof HttpError) {
    const payload = {};
    if (err.extra && typeof err.extra === 'object') Object.assign(payload, err.extra);
    payload.error = err.message;
    if (err.fields && Object.keys(err.fields).length > 0) payload.fields = err.fields;
    if (err.detail) payload.detail = err.detail;
    sendJson(req, res, err.status, payload);
    return;
  }
  console.error('[CSUtility] 未处理的服务器错误：', err);
  sendJson(req, res, 500, {
    error: '服务器内部错误',
    detail: err && err.message ? String(err.message).slice(0, 1000) : '未知错误',
  });
}

/** True when Content-Type is application/json (parameters such as charset allowed). */
export function isJsonContentType(value) {
  if (typeof value !== 'string') return false;
  const mediaType = value.split(';')[0].trim().toLowerCase();
  return mediaType === 'application/json';
}

/**
 * CSRF guard for local mutating endpoints: reject cross-origin browser requests.
 * Allowed: no Origin header (curl/tests/CLI), an Origin whose host matches the
 * request Host header, or the canonical local origins for this server port.
 */
export function isAllowedOrigin(originHeader, hostHeader, port) {
  if (originHeader === undefined || originHeader === null) return true;
  const origin = String(originHeader).trim();
  if (!origin) return false;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.origin === 'null') return false;
  const originHost = parsed.host.toLowerCase();
  const requestHost = String(hostHeader || '').trim().toLowerCase();
  if (requestHost && originHost === requestHost) return true;
  const localOrigins = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
  return localOrigins.includes(parsed.origin.toLowerCase());
}

/**
 * Read and parse a JSON object body with a hard size cap.
 * Oversized bodies are drained (so the client reliably receives the 413) and
 * then rejected. `optional` allows an empty body (used by /api/publish).
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {{ limit: number, optional?: boolean }} options
 * @returns {Promise<Record<string, unknown>>}
 */
export function readJsonBody(req, { limit, optional = false }) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let overflow = false;
    let settled = false;

    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    function onData(chunk) {
      total += chunk.length;
      if (total > limit) {
        overflow = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    }

    function onEnd() {
      if (settled) return;
      if (overflow) {
        fail(new HttpError(413, `请求体过大（上限约 ${Math.round(limit / 1024 / 1024)} MB），请压缩图片或缩短文字后重试`));
        return;
      }
      const text = Buffer.concat(chunks, total).toString('utf8').replace(/^\uFEFF/, '');
      if (!text.trim()) {
        if (optional) {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({});
        } else {
          fail(new HttpError(400, '请求体不能为空，需要 JSON 对象'));
        }
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (err) {
        fail(new HttpError(400, '请求体不是有效的 JSON', { detail: err.message }));
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        fail(new HttpError(400, '请求体必须是 JSON 对象'));
        return;
      }
      if (settled) return;
      settled = true;
      cleanup();
      resolve(parsed);
    }

    function onError(err) {
      fail(new HttpError(400, `读取请求体失败：${err.message}`));
    }
    function onAborted() {
      fail(new HttpError(400, '请求已中断'));
    }

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}
