import { spawn } from 'node:child_process';
import { HttpError, boundText } from './errors.mjs';

/**
 * Git integration: read-only status for the admin header and the one-click
 * "push to GitHub" flow.
 *
 * Safety / robustness:
 * - Commands are spawned with argument arrays (never a shell), stdin ignored,
 *   `windowsHide: true`, and a hard timeout.
 * - `GIT_TERMINAL_PROMPT=0` + `GCM_INTERACTIVE=never` prevent credential
 *   prompts from blocking the server. The user's own git config (including
 *   `core.sshCommand` for the SSH remote) is left untouched.
 * - The commit message is fixed (`chore: 更新 CS2 道具池`).
 * - Status never throws: git problems become null/0 fields + `error`.
 */

const GIT_ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
};

export const COMMIT_MESSAGE = 'chore: 更新 CS2 道具池';
const MAX_OUTPUT_CHARS = 512 * 1024;
const DETAIL_LIMIT = 4000;

/**
 * Spawn git without a shell and capture bounded stdout/stderr. Never rejects.
 * @returns {Promise<{ ok: boolean, code: number, stdout: string, stderr: string, timedOut: boolean, error: Error | null }>}
 */
export function runGit(args, { cwd, timeoutMs = 15000, env = {} } = {}) {
  return new Promise((resolve) => {
    let child;
    let timer = null;
    let fallbackTimer = null;
    let settled = false;
    let timedOut = false;
    let code = null;
    let stdout = '';
    let stderr = '';
    let spawnError = null;

    const append = (current, chunk) => {
      const next = current + chunk;
      return next.length > MAX_OUTPUT_CHARS ? `${next.slice(0, MAX_OUTPUT_CHARS)}\n…（输出已截断）` : next;
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (fallbackTimer) clearTimeout(fallbackTimer);
      resolve({
        ok: !timedOut && !spawnError && code === 0,
        code: code ?? -1,
        stdout,
        stderr,
        timedOut,
        error: spawnError,
      });
    };

    try {
      child = spawn('git', args, {
        cwd,
        env: { ...process.env, ...GIT_ENV, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      spawnError = err;
      finish();
      return;
    }

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr = append(stderr, chunk);
    });
    child.on('error', (err) => {
      spawnError = err;
      finish();
    });
    child.on('close', (exitCode) => {
      code = typeof exitCode === 'number' ? exitCode : -1;
      finish();
    });

    timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      // If the process does not close promptly after kill, release the caller.
      fallbackTimer = setTimeout(finish, 2500);
    }, timeoutMs);
  });
}

/** Build a readable, bounded diagnostic from a failed git run. */
function describeFailure(result) {
  if (!result) return '未知错误';
  const lines = [];
  if (result.timedOut) lines.push('命令执行超时，已终止');
  if (result.error) lines.push(`无法执行 git：${result.error.message}`);
  const output = [result.stderr, result.stdout]
    .map((part) => (typeof part === 'string' ? part.trim() : ''))
    .filter(Boolean)
    .join('\n');
  if (output) lines.push(output);
  if (!result.timedOut && !result.error && typeof result.code === 'number' && result.code !== 0) {
    lines.push(`退出码：${result.code}`);
  }
  if (lines.length === 0) lines.push('git 命令失败，但没有返回错误输出');
  return boundText(lines.join('\n'), DETAIL_LIMIT);
}

function parseCommitOutput(text) {
  const raw = typeof text === 'string' ? text.trim() : '';
  if (!raw) return null;
  const parts = raw.split('\x1f');
  const hash = (parts[0] || '').trim();
  if (!hash) return null;
  const shortHash = (parts[1] || hash.slice(0, 7)).trim();
  const subject = (parts[2] || '').trim();
  let date = (parts[3] || '').trim();
  if (date) {
    const parsed = new Date(date);
    if (!Number.isNaN(parsed.getTime())) date = parsed.toISOString();
  }
  return { hash, shortHash, subject, date };
}

async function readHeadCommit(repoDir, timeoutMs = 15000) {
  const res = await runGit(['log', '-1', '--format=%H%x1f%h%x1f%s%x1f%cI'], {
    cwd: repoDir,
    timeoutMs,
    env: { GIT_OPTIONAL_LOCKS: '0' },
  });
  if (!res.ok) return null;
  return parseCommitOutput(res.stdout);
}

const READ_ONLY_ENV = { GIT_OPTIONAL_LOCKS: '0' };

/**
 * Collect sync status. Never throws and never returns non-2xx: a broken git
 * setup yields null/0 fields plus a readable `error`.
 */
export async function getGitStatus({ repoDir, pagesUrl }) {
  const result = {
    ok: true,
    branch: null,
    dirty: 0,
    ahead: 0,
    remote: null,
    lastCommit: null,
    pagesUrl,
  };
  const errors = [];

  try {
    const preflight = await runGit(['rev-parse', '--is-inside-work-tree'], {
      cwd: repoDir,
      timeoutMs: 8000,
      env: READ_ONLY_ENV,
    });
    if (!preflight.ok || preflight.stdout.trim() !== 'true') {
      result.error = `无法读取 Git 仓库状态：${describeFailure(preflight)}`;
      return result;
    }

    const [branchRes, dirtyRes, remoteRes, logRes, aheadRes] = await Promise.all([
      runGit(['symbolic-ref', '--short', 'HEAD'], { cwd: repoDir, timeoutMs: 8000, env: READ_ONLY_ENV }),
      runGit(['status', '--porcelain'], { cwd: repoDir, timeoutMs: 20000, env: READ_ONLY_ENV }),
      runGit(['remote', 'get-url', 'origin'], { cwd: repoDir, timeoutMs: 8000, env: READ_ONLY_ENV }),
      runGit(['log', '-1', '--format=%H%x1f%h%x1f%s%x1f%cI'], { cwd: repoDir, timeoutMs: 8000, env: READ_ONLY_ENV }),
      runGit(['rev-list', '--count', 'origin/main..HEAD'], { cwd: repoDir, timeoutMs: 15000, env: READ_ONLY_ENV }),
    ]);

    // Branch: symbolic-ref works on normal branches (even unborn); fall back to
    // rev-parse so a detached HEAD is reported as null rather than an error.
    if (branchRes.ok && branchRes.stdout.trim()) {
      result.branch = branchRes.stdout.trim();
    } else {
      const retry = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: repoDir,
        timeoutMs: 8000,
        env: READ_ONLY_ENV,
      });
      const name = retry.ok ? retry.stdout.trim() : '';
      if (name && name !== 'HEAD') result.branch = name;
      else if (!retry.ok && !retry.stdout.trim() && !/not a symbolic ref|ambiguous argument|unknown revision/i.test(retry.stderr)) {
        errors.push(`读取当前分支失败：${describeFailure(retry)}`);
      }
    }

    if (dirtyRes.ok) {
      result.dirty = dirtyRes.stdout.split(/\r?\n/).filter((line) => line.trim() !== '').length;
    } else {
      errors.push(`git status 失败：${describeFailure(dirtyRes)}`);
    }

    if (remoteRes.ok) {
      const url = remoteRes.stdout.trim().split(/\r?\n/)[0]?.trim();
      result.remote = url || null;
    }

    if (logRes.ok) result.lastCommit = parseCommitOutput(logRes.stdout);

    if (aheadRes.ok) {
      const parsed = Number.parseInt(aheadRes.stdout.trim(), 10);
      if (Number.isFinite(parsed) && parsed >= 0) result.ahead = parsed;
    }
  } catch (err) {
    errors.push(`读取 Git 状态时出错：${err?.message || String(err)}`);
  }

  if (errors.length > 0) result.error = boundText(errors.join('；'), 2000);
  return result;
}

/**
 * One-click publish: verify branch/remote, stage everything, commit if there
 * are staged changes, and push origin main when there is something to push.
 *
 * `runExclusive` is the data store's mutation lock; add/commit/ahead detection
 * run under it so the data file cannot change between `git add` and `git
 * commit`. The network push runs outside the data lock (saves stay responsive)
 * while the HTTP layer's `publishInProgress` flag blocks concurrent publishes.
 *
 * @throws {HttpError} 409 branch, 500 local git/stage/commit, 502 push failure
 */
export async function publishChanges({ repoDir, runExclusive, pushTimeoutMs = 120_000 }) {
  const preflight = await runGit(['rev-parse', '--is-inside-work-tree'], {
    cwd: repoDir,
    timeoutMs: 10000,
    env: READ_ONLY_ENV,
  });
  if (!preflight.ok || preflight.stdout.trim() !== 'true') {
    throw new HttpError(500, '无法访问 Git 仓库，请检查仓库目录是否正确', { detail: describeFailure(preflight) });
  }

  const branchRes = await runGit(['symbolic-ref', '--short', 'HEAD'], {
    cwd: repoDir,
    timeoutMs: 8000,
    env: READ_ONLY_ENV,
  });
  if (!branchRes.ok) {
    throw new HttpError(409, '当前 Git 仓库处于游离 HEAD 状态，无法发布；请先切换到 main 分支后重试', {
      detail: describeFailure(branchRes),
    });
  }
  const branch = branchRes.stdout.trim();
  if (branch !== 'main') {
    throw new HttpError(409, `当前分支是「${branch || '未知'}」，不是 main，无法发布；请先切换到 main 分支后重试`);
  }

  const remoteRes = await runGit(['remote', 'get-url', 'origin'], {
    cwd: repoDir,
    timeoutMs: 8000,
    env: READ_ONLY_ENV,
  });
  if (!remoteRes.ok || !remoteRes.stdout.trim()) {
    throw new HttpError(500, '未配置 origin 远程仓库，无法推送到 GitHub；请先配置 git remote origin', {
      detail: describeFailure(remoteRes),
    });
  }

  // Stage + commit + decide whether a push is needed while holding the data lock.
  const plan = await runExclusive(async () => {
    const addRes = await runGit(['add', '-A'], { cwd: repoDir, timeoutMs: 30_000 });
    if (!addRes.ok) {
      throw new HttpError(500, 'git add -A 失败，未能暂存修改', { detail: describeFailure(addRes) });
    }

    const stagedRes = await runGit(['diff', '--cached', '--quiet'], { cwd: repoDir, timeoutMs: 15_000, env: READ_ONLY_ENV });
    let staged = false;
    if (stagedRes.ok) {
      staged = false;
    } else if (stagedRes.code === 1 && !stagedRes.timedOut && !stagedRes.error) {
      staged = true;
    } else {
      throw new HttpError(500, '无法判断是否有待提交的修改（git diff --cached 失败）', {
        detail: describeFailure(stagedRes),
      });
    }

    let committed = false;
    let headCommit;
    if (staged) {
      const commitRes = await runGit(['commit', '-m', COMMIT_MESSAGE], { cwd: repoDir, timeoutMs: 60_000 });
      if (!commitRes.ok) {
        throw new HttpError(500, 'git commit 失败，修改尚未提交；请检查 Git 用户名/邮箱配置或提交钩子', {
          detail: describeFailure(commitRes),
        });
      }
      committed = true;
      headCommit = await readHeadCommit(repoDir, 15_000);
      if (!headCommit) {
        throw new HttpError(500, '修改已在本地提交，但读取提交信息失败；请检查 git log 后重试', {
          detail: 'git log -1 未返回有效提交信息',
        });
      }
    } else {
      headCommit = await readHeadCommit(repoDir, 15_000);
    }

    const aheadRes = await runGit(['rev-list', '--count', 'origin/main..HEAD'], {
      cwd: repoDir,
      timeoutMs: 20_000,
      env: READ_ONLY_ENV,
    });
    let ahead = null;
    if (aheadRes.ok) {
      const parsed = Number.parseInt(aheadRes.stdout.trim(), 10);
      if (Number.isFinite(parsed) && parsed >= 0) ahead = parsed;
    }

    if (!staged) {
      // Nothing new staged: clean when in sync with origin/main, or when the
      // repository has no commits at all (nothing can be pushed).
      if (ahead === 0) return { action: 'clean', committed: false, headCommit };
      if (ahead === null && !headCommit) return { action: 'clean', committed: false, headCommit: null };
    }

    if (!headCommit) {
      throw new HttpError(500, '无法读取当前提交信息，已中止推送', { detail: 'git log -1 未返回有效提交信息' });
    }
    return { action: 'push', committed, ahead, headCommit };
  });

  if (plan.action === 'clean') {
    return { status: 'clean', message: '没有待发布的修改' };
  }

  const pushRes = await runGit(['push', 'origin', 'main'], { cwd: repoDir, timeoutMs: pushTimeoutMs });
  if (!pushRes.ok) {
    const prefix = plan.committed
      ? `修改已在本地提交（${plan.headCommit.shortHash}），但推送到 GitHub 失败。请检查网络或 SSH 权限后重试；再次点击「一键 Push」即可推送已提交的修改。`
      : `推送到 GitHub 失败（本地提交 ${plan.headCommit.shortHash} 尚未推送）。请检查网络或 SSH 权限后重试。`;
    throw new HttpError(502, prefix, {
      detail: describeFailure(pushRes),
      extra: { status: 'push_failed', commit: plan.headCommit },
    });
  }

  return {
    status: 'pushed',
    commit: plan.headCommit,
    message: '已推送到 GitHub，GitHub Pages 将自动更新',
  };
}
