/**
 * Shared helpers for CSUtility QA tests (zero external dependencies).
 *
 * Used by:
 *   - tests/api.test.mjs        (node:test API / integration suite)
 *   - tests/ui/*.test.mjs       (playwright-core browser acceptance suite)
 *
 * Nothing here ever writes to the real repository: every server started through
 * these helpers points CSUTILITY_DOCS_DIR / CSUTILITY_REPO_DIR at a throw-away
 * copy under os.tmpdir(). The real docs/ directory is only ever read (and only
 * copied, for the read-only empty-library test).
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(TESTS_DIR, '..');
export const REAL_DOCS_DIR = path.join(REPO_ROOT, 'docs');
export const REAL_DATA_FILE = path.join(REAL_DOCS_DIR, 'data', 'utilities.json');
export const REAL_UPLOADS_DIR = path.join(REAL_DOCS_DIR, 'assets', 'images', 'uploads');
export const FIXTURES_DIR = path.join(TESTS_DIR, 'fixtures');
export const FIXTURES_DOCS_DIR = path.join(FIXTURES_DIR, 'docs');
export const FIXTURES_INVALID_DIR = path.join(FIXTURES_DIR, 'invalid');
export const TEST_ASSETS_DIR = path.join(TESTS_DIR, 'assets');
export const QA_ARTIFACTS_DIR = path.join(REPO_ROOT, 'qa-artifacts');
export const SERVER_ENTRY = path.join(REPO_ROOT, 'server', 'server.mjs');

/** System Chrome is used for UI tests (no browser download). Override with CHROME_PATH. */
export const CHROME_PATH =
  process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

/** Default (non-production) Pages URL reported by /api/status in tests. */
export const TEST_PAGES_URL = 'https://example.test/CSUtility/';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* -------------------------------------------------------------------------- */
/* git helpers                                                                */
/* -------------------------------------------------------------------------- */

export function git(args, cwd, { allowFailure = false } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      GIT_OPTIONAL_LOCKS: '0',
    },
  });
  if (result.error) {
    if (allowFailure) return { code: -1, stdout: '', stderr: String(result.error.message) };
    throw new Error(`git ${args.join(' ')} failed to spawn in ${cwd}: ${result.error.message}`);
  }
  const code = typeof result.status === 'number' ? result.status : -1;
  if (code !== 0 && !allowFailure) {
    throw new Error(
      `git ${args.join(' ')} failed (code ${code}) in ${cwd}\n--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}`
    );
  }
  return { code, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** Run git and return trimmed stdout; throws on non-zero exit. */
export function gitOut(args, cwd) {
  return git(args, cwd).stdout.trim();
}

export async function exists(target) {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}

async function rmQuiet(target) {
  try {
    await fsp.rm(target, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
  } catch (err) {
    console.warn(`[qa] 清理临时目录失败（忽略）：${target} — ${err.message}`);
  }
}

/* -------------------------------------------------------------------------- */
/* Temp workspace: repo copy + docs copy (+ optional fixture overlay) + bare remote */
/* -------------------------------------------------------------------------- */

/**
 * Build an isolated workspace under os.tmpdir():
 *
 *   <root>/repo/            git working tree (branch main, initial commit)
 *   <root>/repo/docs/       copy of the real docs/ (+ overlay fixtures when enabled)
 *   <root>/remote.git/      bare remote; repo's origin points here and main is pushed
 *
 * @param {{ fixtures?: boolean, name?: string }} [options]
 */
export async function createTempWorkspace({ fixtures = false, name = 'api' } = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), `csutility-qa-${name}-`));
  const repoDir = path.join(root, 'repo');
  const docsDir = path.join(repoDir, 'docs');
  const remoteDir = path.join(root, 'remote.git');

  await fsp.mkdir(repoDir, { recursive: true });
  // Full copy of the real docs/ (index.html, app.js, styles.css, empty utilities.json, ...).
  await fsp.cp(REAL_DOCS_DIR, docsDir, { recursive: true });
  if (fixtures) {
    // Overlay the edge-case fixture data + images onto the TEMP copy only.
    await fsp.cp(FIXTURES_DOCS_DIR, docsDir, { recursive: true });
  }
  // Start from a clean uploads state (real docs must not have uploads; be defensive).
  await rmQuiet(path.join(docsDir, 'assets', 'images', 'uploads'));

  git(['init', '-b', 'main'], repoDir);
  git(['config', 'user.name', 'CSUtility QA'], repoDir);
  git(['config', 'user.email', 'qa@example.test'], repoDir);
  git(['config', 'commit.gpgsign', 'false'], repoDir);
  git(['config', 'core.autocrlf', 'false'], repoDir);
  git(['add', '-A'], repoDir);
  git(['commit', '-m', 'chore: initial test repo'], repoDir);

  git(['init', '--bare', '-b', 'main', remoteDir], root);
  git(['remote', 'add', 'origin', remoteDir], repoDir);
  git(['push', '-u', 'origin', 'main'], repoDir);
  // Make the bare remote's HEAD point at main so clones/status are unsurprising.
  git(['symbolic-ref', 'HEAD', 'refs/heads/main'], remoteDir);

  return {
    root,
    repoDir,
    docsDir,
    remoteDir,
    dataFile: path.join(docsDir, 'data', 'utilities.json'),
    uploadsDir: path.join(docsDir, 'assets', 'images', 'uploads'),
    async cleanup() {
      await rmQuiet(root);
    },
  };
}

/** Copy real docs/ into a fresh temp dir without creating a git repo. */
export async function createTempDocsCopy({ fixtures = false, name = 'docs' } = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), `csutility-qa-${name}-`));
  const docsDir = path.join(root, 'docs');
  await fsp.cp(REAL_DOCS_DIR, docsDir, { recursive: true });
  if (fixtures) await fsp.cp(FIXTURES_DOCS_DIR, docsDir, { recursive: true });
  await rmQuiet(path.join(docsDir, 'assets', 'images', 'uploads'));
  return {
    root,
    docsDir,
    dataFile: path.join(docsDir, 'data', 'utilities.json'),
    uploadsDir: path.join(docsDir, 'assets', 'images', 'uploads'),
    async cleanup() {
      await rmQuiet(root);
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Server process                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Spawn the real server (server/server.mjs) on an ephemeral port.
 * Resolves once the startup banner prints the actual URL.
 *
 * @param {{ docsDir: string, repoDir: string, pagesUrl?: string, env?: Record<string,string>, timeoutMs?: number }} options
 */
export async function startServer({ docsDir, repoDir, pagesUrl = TEST_PAGES_URL, env = {}, timeoutMs = 25000 } = {}) {
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PORT: '0',
      HOST: '127.0.0.1',
      CSUTILITY_DOCS_DIR: docsDir,
      CSUTILITY_REPO_DIR: repoDir,
      CSUTILITY_PAGES_URL: pagesUrl,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  let exitInfo = null;
  child.on('exit', (code, signal) => {
    exitInfo = { code, signal };
  });

  const port = await new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      const match = /http:\/\/127\.0\.0\.1:(\d+)\/admin/.exec(stdout);
      if (match) {
        clearInterval(timer);
        resolve(Number.parseInt(match[1], 10));
        return;
      }
      if (exitInfo) {
        clearInterval(timer);
        reject(new Error(`server exited before listening (code=${exitInfo.code}, signal=${exitInfo.signal})\n${stdout}\n${stderr}`));
        return;
      }
      if (Date.now() - startedAt > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`server did not print its startup URL within ${timeoutMs} ms\n${stdout}\n${stderr}`));
      }
    }, 25);
  }).catch((err) => {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    throw err;
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  let stopped = false;

  async function stop() {
    if (stopped) return;
    stopped = true;
    if (exitInfo) return;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    try {
      child.kill('SIGTERM');
    } catch {
      /* ignore */
    }
    const timedOut = await Promise.race([
      exited.then(() => false),
      sleep(4000).then(() => true),
    ]);
    if (timedOut && !exitInfo) {
      // Windows fallback: make sure no server process is left behind.
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      await Promise.race([exited, sleep(2000)]);
    }
  }

  return {
    port,
    baseUrl,
    origin: baseUrl,
    child,
    logs: () => ({ stdout, stderr }),
    stop,
  };
}

/* -------------------------------------------------------------------------- */
/* HTTP helper                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Raw-ish HTTP request against a test server.
 *
 * @param {string} baseUrl
 * @param {string} pathname
 * @param {{
 *   method?: string,
 *   body?: unknown,
 *   rawBody?: string | Buffer,
 *   headers?: Record<string,string>,
 *   contentType?: string | null | undefined,
 *   timeoutMs?: number,
 * }} [options]
 */
export async function http(
  baseUrl,
  pathname,
  { method = 'GET', body, rawBody, headers = {}, contentType, timeoutMs = 90000 } = {}
) {
  const finalHeaders = { ...headers };
  let payload;
  if (rawBody !== undefined) {
    payload = rawBody;
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    if (contentType === undefined) finalHeaders['Content-Type'] = 'application/json';
  }
  if (contentType !== undefined && contentType !== null) finalHeaders['Content-Type'] = contentType;
  if (contentType === null) delete finalHeaders['Content-Type'];

  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: finalHeaders,
    body: payload,
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const buf = Buffer.from(await response.arrayBuffer());
  const text = buf.toString('utf8');
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: response.status, headers: response.headers, buf, text, json };
}

/** Same-origin Origin header value for a server. */
export function sameOrigin(baseUrl) {
  return new URL(baseUrl).origin;
}

/* -------------------------------------------------------------------------- */
/* Fixtures / data helpers                                                    */
/* -------------------------------------------------------------------------- */

export async function readFixtureJson() {
  return JSON.parse(await fsp.readFile(path.join(FIXTURES_DOCS_DIR, 'data', 'utilities.json'), 'utf8'));
}

export async function readDataFile(docsDir) {
  return JSON.parse(await fsp.readFile(path.join(docsDir, 'data', 'utilities.json'), 'utf8'));
}

export async function readDataFileRaw(docsDir) {
  return fsp.readFile(path.join(docsDir, 'data', 'utilities.json'), 'utf8');
}

export async function writeDataFile(docsDir, data) {
  await fsp.writeFile(path.join(docsDir, 'data', 'utilities.json'), `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

export async function listUploads(docsDir) {
  const dir = path.join(docsDir, 'assets', 'images', 'uploads');
  try {
    const entries = await fsp.readdir(dir);
    return entries.filter((name) => !name.startsWith('.')).sort();
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

/** Build a data URL string from a file on disk. */
export async function fileToDataUrl(filePath, mime) {
  const buffer = await fsp.readFile(filePath);
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

export function bufferToDataUrl(buffer, mime) {
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

/** Fixture image paths used by the edge-case fixtures. */
export const FIXTURE_IMAGES = {
  wide: path.join(FIXTURES_DOCS_DIR, 'assets', 'images', 'fixtures', 'wide-1600x500.png'),
  tall: path.join(FIXTURES_DOCS_DIR, 'assets', 'images', 'fixtures', 'tall-500x1200.png'),
  square: path.join(FIXTURES_DOCS_DIR, 'assets', 'images', 'fixtures', 'square-900x900.jpg'),
  transparent: path.join(FIXTURES_DOCS_DIR, 'assets', 'images', 'fixtures', 'transparent-900x600.png'),
  webp: path.join(FIXTURES_DOCS_DIR, 'assets', 'images', 'fixtures', 'webp-900x600.webp'),
  gif: path.join(FIXTURES_DOCS_DIR, 'assets', 'images', 'fixtures', 'gif-900x600.gif'),
  large: path.join(FIXTURES_DOCS_DIR, 'assets', 'images', 'fixtures', 'large-3000x2000.png'),
  cardA: path.join(FIXTURES_DOCS_DIR, 'assets', 'images', 'fixtures', 'card-a-orange-1200x800.png'),
  cardB: path.join(FIXTURES_DOCS_DIR, 'assets', 'images', 'fixtures', 'card-b-blue-1200x800.png'),
  cardC: path.join(FIXTURES_DOCS_DIR, 'assets', 'images', 'fixtures', 'card-c-sage-1200x800.png'),
  cardD: path.join(FIXTURES_DOCS_DIR, 'assets', 'images', 'fixtures', 'card-d-sand-1200x800.png'),
  avif: path.join(TEST_ASSETS_DIR, 'avif-sample.avif'),
};

/** Invalid upload samples under tests/fixtures/invalid/. */
export const INVALID_FILES = {
  svg: path.join(FIXTURES_INVALID_DIR, 'disallowed.svg'),
  fakeTextPng: path.join(FIXTURES_INVALID_DIR, 'fake-text.png'),
  fakePngAsJpg: path.join(FIXTURES_INVALID_DIR, 'fake-png-as-jpg.jpg'),
  emptyPng: path.join(FIXTURES_INVALID_DIR, 'empty.png'),
};

export const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
};

export function mimeForPath(filePath) {
  return MIME_BY_EXT[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

/** Deterministic image data URL from a known fixture image. */
export async function fixtureImageDataUrl(key) {
  const filePath = FIXTURE_IMAGES[key];
  if (!filePath) throw new Error(`unknown fixture image: ${key}`);
  return fileToDataUrl(filePath, mimeForPath(filePath));
}

export async function sha256(target) {
  const crypto = await import('node:crypto');
  const buf = typeof target === 'string' ? await fsp.readFile(target) : target;
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export { fs, fsp, path, os };
