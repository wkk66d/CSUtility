import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_IMAGE_BYTES, MAX_NEW_IMAGES_TOTAL_BYTES } from './images.mjs';

/** Absolute path to the `server/` directory. */
export const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** Repository root by default: parent of `server/`. */
export const DEFAULT_REPO_ROOT = path.resolve(SERVER_DIR, '..');
/** Static admin assets live here (always served under /admin). */
export const ADMIN_PUBLIC_DIR = path.join(SERVER_DIR, 'public');
export const DEFAULT_PAGES_URL = 'https://wkk66d.github.io/CSUtility/';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 4173;

/**
 * Multi-image limits (iteration 4):
 * - 1..12 images per utility profile.
 * - Each uploaded image: <= 12 MiB decoded (magic/MIME checked in images.mjs).
 * - New images in one request: <= 64 MiB decoded in total. Images that are
 *   kept (existing `images` on PUT) do NOT count toward this budget.
 * - Request body: <= 96 MiB (base64 inflates 64 MiB of new images to ~86 MiB;
 *   96 MiB leaves room for JSON + 20 000-char text + up to 12 data URLs).
 */
export const MAX_IMAGES = 12;
export const MAX_BODY_BYTES = 96 * 1024 * 1024;
export const PUBLISH_TIMEOUT_MS = 120_000;

export { MAX_IMAGE_BYTES, MAX_NEW_IMAGES_TOTAL_BYTES };

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : '';
}

function resolveDir(value, fallback, envName) {
  const raw = nonEmpty(value);
  if (!raw) return fallback;
  const resolved = path.resolve(raw);
  if (resolved === path.parse(resolved).root) {
    throw new Error(`${envName} 不能指向磁盘根目录：${raw}`);
  }
  return resolved;
}

/**
 * Resolve runtime configuration from environment variables.
 *
 * Supported overrides:
 *   PORT                   default 4173 (0 = pick a free port)
 *   HOST                   default 127.0.0.1
 *   CSUTILITY_DOCS_DIR     docs root served at / and written to; default <repo>/docs
 *   CSUTILITY_REPO_DIR     git root used by /api/status and /api/publish; default repo root (parent of server/)
 *   CSUTILITY_PAGES_URL    public GitHub Pages URL reported by /api/status
 */
export function loadConfig(env = process.env) {
  const requestedPort = nonEmpty(env.PORT);
  let port = DEFAULT_PORT;
  if (requestedPort) {
    if (!/^\d+$/.test(requestedPort)) {
      throw new Error(`PORT 环境变量无效：${requestedPort}（应为 0-65535 的整数）`);
    }
    port = Number.parseInt(requestedPort, 10);
    if (port < 0 || port > 65535) {
      throw new Error(`PORT 环境变量无效：${requestedPort}（应为 0-65535 的整数）`);
    }
  }

  const repoDir = resolveDir(env.CSUTILITY_REPO_DIR, DEFAULT_REPO_ROOT, 'CSUTILITY_REPO_DIR');
  const docsDir = resolveDir(env.CSUTILITY_DOCS_DIR, path.join(repoDir, 'docs'), 'CSUTILITY_DOCS_DIR');
  const pagesUrl = nonEmpty(env.CSUTILITY_PAGES_URL) || DEFAULT_PAGES_URL;

  return {
    host: nonEmpty(env.HOST) || DEFAULT_HOST,
    port,
    repoDir,
    docsDir,
    pagesUrl,
    adminDir: ADMIN_PUBLIC_DIR,
    dataFile: path.join(docsDir, 'data', 'utilities.json'),
    uploadsDir: path.join(docsDir, 'assets', 'images', 'uploads'),
    maxImages: MAX_IMAGES,
    maxImageBytes: MAX_IMAGE_BYTES,
    maxNewImagesTotalBytes: MAX_NEW_IMAGES_TOTAL_BYTES,
    maxBodyBytes: MAX_BODY_BYTES,
    publishTimeoutMs: PUBLISH_TIMEOUT_MS,
  };
}
