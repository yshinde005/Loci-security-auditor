import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import type { AuditConfig, ResolvedToolConfig } from '../config.js';
import { checkScope } from './scope.js';
import { spawnWithTimeout } from './spawn.js';
import type { GitLogInput, GitLogResult, CommitInfo } from './types.js';

// Field separator (U+001F) and record separator (U+001E) don't appear in
// commit messages, so they cleanly delimit fields and records.
const FIELD_SEP = '\x1f';
const RECORD_SEP = '\x1e';
const GIT_FORMAT = `tformat:%H${FIELD_SEP}%an${FIELD_SEP}%aI${FIELD_SEP}%s${FIELD_SEP}%b${RECORD_SEP}`;

function parseGitLog(
  stdout: string,
  toolConfig: ResolvedToolConfig['gitLog'],
): CommitInfo[] {
  const commits: CommitInfo[] = [];
  const records = stdout.split(RECORD_SEP).filter((r) => r.trim().length > 0);

  for (const record of records) {
    const parts = record.split(FIELD_SEP);
    if (parts.length < 4) continue;

    const [sha, author, date, subject, ...bodyParts] = parts;
    const rawBody = bodyParts.join(FIELD_SEP).trim();
    const body =
      rawBody.length > toolConfig.bodyTruncate
        ? rawBody.slice(0, toolConfig.bodyTruncate) + '...'
        : rawBody;

    commits.push({
      sha: sha.trim(),
      author: author.trim(),
      date: date.trim(),
      subject: subject.slice(0, toolConfig.subjectTruncate).trim(),
      body,
    });
  }

  return commits;
}

/**
 * Verify the audit repo is at the expected commit.
 * Call once at audit init; throws with a clear message on mismatch.
 */
export async function verifyGitState(config: AuditConfig): Promise<void> {
  let result: Awaited<ReturnType<typeof spawnWithTimeout>>;
  try {
    result = await spawnWithTimeout('git', ['rev-parse', 'HEAD'], {
      cwd: config.target.repo,
      timeoutMs: 5_000,
    });
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('git is not installed or not in PATH');
    }
    throw e;
  }

  if (result.exitCode !== 0) {
    throw new Error(`not a git repository: ${config.target.repo}`);
  }

  const currentCommit = result.stdout.trim();
  if (currentCommit !== config.target.commit) {
    throw new Error(
      `git HEAD (${currentCommit}) does not match audit config commit (${config.target.commit})`,
    );
  }
}

export async function gitLog(
  input: GitLogInput,
  config: AuditConfig,
  toolConfig: ResolvedToolConfig['gitLog'],
): Promise<GitLogResult> {
  const scope = await checkScope(input.path, config);
  if (!scope.ok) {
    return { ok: false, error: scope.code, message: scope.message };
  }

  // Check for .git existence before spawning — fast and produces a clear error.
  try {
    await fsPromises.access(path.join(config.target.repo, '.git'));
  } catch {
    return {
      ok: false,
      error: 'invalid_args',
      message: 'audit target is not a git repository',
    };
  }

  const maxCommits = Math.min(input.max_commits ?? 10, 50);
  const relPath = path.relative(config.target.repo, scope.absolutePath);

  const args = [
    'log',
    `--max-count=${maxCommits}`,
    `--pretty=${GIT_FORMAT}`,
    '--',
    relPath,
  ];

  let result: Awaited<ReturnType<typeof spawnWithTimeout>>;
  try {
    result = await spawnWithTimeout('git', args, {
      cwd: config.target.repo,
      timeoutMs: toolConfig.timeoutMs,
    });
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('git is not installed or not in PATH');
    }
    throw e;
  }

  if (result.timedOut) {
    return {
      ok: false,
      error: 'invalid_args',
      message: `git log timed out after ${toolConfig.timeoutMs / 1000}s`,
    };
  }

  if (result.exitCode !== 0) {
    return {
      ok: false,
      error: 'invalid_args',
      message: `git log failed: ${result.stderr.slice(0, 200)}`,
    };
  }

  const commits = parseGitLog(result.stdout, toolConfig);
  return { ok: true, commits };
}
