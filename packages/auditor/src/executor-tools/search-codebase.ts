import * as path from 'node:path';
import type { AuditConfig, ResolvedToolConfig } from '../config.js';
import { DEFAULT_IGNORE_PATTERNS } from '../config.js';
import { checkScope } from './scope.js';
import { spawnWithTimeout } from './spawn.js';
import type {
  SearchCodebaseInput,
  SearchCodebaseResult,
  SearchMatch,
} from './types.js';

// ─── rg JSON output types (partial) ────────────────────────────────────────

interface RgBeginEvent {
  type: 'begin';
  data: { path: { text: string } };
}
interface RgMatchEvent {
  type: 'match';
  data: {
    path: { text: string };
    lines: { text: string };
    line_number: number;
  };
}
interface RgContextEvent {
  type: 'context';
  data: {
    path: { text: string };
    lines: { text: string };
    line_number: number;
  };
}
interface RgOtherEvent {
  type: 'end' | 'summary';
  data: unknown;
}
type RgEvent = RgBeginEvent | RgMatchEvent | RgContextEvent | RgOtherEvent;

type LineEvent = { type: 'match' | 'context'; lineNumber: number; text: string };

function parseRgOutput(
  stdout: string,
  contextLines: number,
  maxResults: number,
): { matches: SearchMatch[]; truncated: boolean } {
  const matches: SearchMatch[] = [];
  let currentFile = '';
  let fileBuffer: LineEvent[] = [];

  function flushFile(): void {
    for (let i = 0; i < fileBuffer.length; i++) {
      if (matches.length >= maxResults) break;
      const ev = fileBuffer[i];
      if (ev.type !== 'match') continue;

      const contextBefore: string[] = [];
      for (let j = i - 1; j >= 0 && contextBefore.length < contextLines; j--) {
        if (fileBuffer[j].type === 'match') break;
        contextBefore.unshift(fileBuffer[j].text);
      }

      const contextAfter: string[] = [];
      for (let j = i + 1; j < fileBuffer.length && contextAfter.length < contextLines; j++) {
        if (fileBuffer[j].type === 'match') break;
        contextAfter.push(fileBuffer[j].text);
      }

      matches.push({
        file: currentFile,
        line: ev.lineNumber,
        excerpt: ev.text,
        context_before: contextBefore,
        context_after: contextAfter,
      });
    }
    fileBuffer = [];
  }

  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    let event: RgEvent;
    try {
      event = JSON.parse(line) as RgEvent;
    } catch {
      continue;
    }

    switch (event.type) {
      case 'begin':
        currentFile = (event as RgBeginEvent).data.path.text;
        fileBuffer = [];
        break;
      case 'match': {
        const m = event as RgMatchEvent;
        fileBuffer.push({
          type: 'match',
          lineNumber: m.data.line_number,
          text: m.data.lines.text.trimEnd(),
        });
        break;
      }
      case 'context': {
        const c = event as RgContextEvent;
        fileBuffer.push({
          type: 'context',
          lineNumber: c.data.line_number,
          text: c.data.lines.text.trimEnd(),
        });
        break;
      }
      case 'end':
        flushFile();
        break;
    }

    if (matches.length >= maxResults) {
      return { matches: matches.slice(0, maxResults), truncated: true };
    }
  }

  // Flush any buffered file that didn't emit 'end' (shouldn't happen, but defensive).
  if (fileBuffer.length > 0) flushFile();

  return {
    matches: matches.slice(0, maxResults),
    truncated: matches.length > maxResults,
  };
}

/**
 * Verify ripgrep is installed and meets the minimum version requirement.
 * Call once at audit init; throws with a clear message on failure.
 */
export async function verifyRipgrep(): Promise<void> {
  let result: Awaited<ReturnType<typeof spawnWithTimeout>>;
  try {
    result = await spawnWithTimeout('rg', ['--version'], { timeoutMs: 5_000 });
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('ripgrep (rg) is not installed or not in PATH');
    }
    throw e;
  }

  if (result.exitCode !== 0) {
    throw new Error('ripgrep is not working correctly (rg --version failed)');
  }

  // Output looks like: "ripgrep 14.1.1\n..." or "ripgrep 13.0.0-2 ..."
  const match = result.stdout.match(/^ripgrep\s+(\d+)\.(\d+)/);
  if (!match) {
    throw new Error(
      `could not parse ripgrep version from: ${result.stdout.slice(0, 80)}`,
    );
  }

  const major = parseInt(match[1], 10);
  if (major < 11) {
    throw new Error(
      `ripgrep 11.0+ required, found ${match[1]}.${match[2]}. Please upgrade ripgrep.`,
    );
  }
}

export async function searchCodebase(
  input: SearchCodebaseInput,
  config: AuditConfig,
  toolConfig: ResolvedToolConfig['searchCodebase'],
): Promise<SearchCodebaseResult> {
  const contextLines = Math.min(input.context_lines ?? 3, 10);
  const maxResults = Math.min(input.max_results ?? toolConfig.maxResults, toolConfig.maxResults);

  // Determine search paths.
  let searchPaths: string[];
  if (input.path_filter) {
    const scope = await checkScope(input.path_filter, config);
    if (!scope.ok) {
      return { ok: false, error: scope.code, message: scope.message };
    }
    searchPaths = [scope.absolutePath];
  } else {
    searchPaths = config.scope.allowed_roots.map((r) =>
      path.resolve(config.target.repo, r),
    );
  }

  // Build ignore globs.
  const patterns =
    config.scope.ignore && config.scope.ignore.length > 0
      ? config.scope.ignore
      : DEFAULT_IGNORE_PATTERNS;

  const ignoreGlobs: string[] = patterns.flatMap((p) => ['--glob', `!${p}`]);

  // Build argv. Pattern is passed via -e to prevent flag injection.
  const args: string[] = [
    '--json',
    `-C${contextLines}`,
    '-m',
    String(maxResults),
    ...ignoreGlobs,
    '-e',
    input.pattern,
    ...searchPaths,
  ];

  let result: Awaited<ReturnType<typeof spawnWithTimeout>>;
  try {
    result = await spawnWithTimeout('rg', args, { timeoutMs: toolConfig.timeoutMs });
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      // rg not installed — setup error, not a per-call error.
      throw new Error(
        'ripgrep (rg) is not installed. Run verifyRipgrep() at audit init.',
      );
    }
    throw e;
  }

  if (result.timedOut) {
    return {
      ok: false,
      error: 'invalid_args',
      message: `search timed out after ${toolConfig.timeoutMs / 1000}s`,
    };
  }

  // rg exits 1 when no matches found (not an error).
  if (result.exitCode !== 0 && result.exitCode !== 1) {
    return {
      ok: false,
      error: 'invalid_args',
      message: `ripgrep exited with code ${result.exitCode}: ${result.stderr.slice(0, 200)}`,
    };
  }

  const { matches, truncated } = parseRgOutput(result.stdout, contextLines, maxResults);
  return { ok: true, matches, truncated };
}
