import * as fsPromises from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import * as readline from 'node:readline';
import type { AuditConfig, ResolvedToolConfig } from '../config.js';
import { checkScope } from './scope.js';
import type { ReadFileInput, ReadFileResult } from './types.js';

/**
 * Scan the first 8 KB of a Buffer for null bytes — standard heuristic for
 * binary content. Reliable for source code files.
 */
function isBinary(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Format lines with right-aligned line numbers separated from content by a tab.
 *
 * Example (showing lines 40-42 of a 200-line file):
 *   " 40\tconst x = 1;"
 *   " 41\t"
 *   " 42\treturn x;"
 *
 * The numeric prefix is **display-only**. When citing an excerpt in a finding,
 * the prefix must be stripped — it is not part of the source text.
 */
function formatLines(lines: string[], startLine: number): string {
  if (lines.length === 0) return '';
  const width = String(startLine + lines.length - 1).length;
  return lines
    .map((line, i) => `${String(startLine + i).padStart(width)}\t${line}`)
    .join('\n');
}

/**
 * Stream a file line by line, collecting lines in [startLine, endLine].
 * Scans the whole file so totalLines is always accurate without a second pass.
 */
async function streamLineRange(
  filePath: string,
  startLine: number,
  endLine: number,
): Promise<{ captured: string[]; totalLines: number }> {
  const stream = createReadStream(filePath);
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const captured: string[] = [];
  let lineNum = 0;

  try {
    for await (const line of rl) {
      lineNum++;
      if (lineNum >= startLine && lineNum <= endLine) {
        captured.push(line);
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  return { captured, totalLines: lineNum };
}

export async function readFile(
  input: ReadFileInput,
  config: AuditConfig,
  toolConfig: ResolvedToolConfig['readFile'],
): Promise<ReadFileResult> {
  const scope = await checkScope(input.path, config);
  if (!scope.ok) {
    return { ok: false, error: scope.code, message: scope.message };
  }
  const absPath = scope.absolutePath;

  let stat: Awaited<ReturnType<typeof fsPromises.stat>>;
  try {
    stat = await fsPromises.stat(absPath);
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: false, error: 'not_found', message: `file not found: ${input.path}` };
    }
    throw e;
  }

  if (stat.isDirectory()) {
    return { ok: false, error: 'invalid_args', message: 'path is a directory; use list_directory' };
  }

  const hasRange = input.start_line !== undefined || input.end_line !== undefined;

  if (hasRange) {
    const startLine = input.start_line ?? 1;
    const endLine = input.end_line ?? Number.MAX_SAFE_INTEGER;

    if (startLine < 1) {
      return { ok: false, error: 'invalid_args', message: 'start_line must be >= 1' };
    }
    if (input.end_line !== undefined && input.end_line < startLine) {
      return {
        ok: false,
        error: 'invalid_args',
        message: `end_line (${input.end_line}) must be >= start_line (${startLine})`,
      };
    }

    // Peek first 8 KB before streaming to detect binary without loading the whole file.
    const peekBuf = Buffer.alloc(8192);
    const fd = await fsPromises.open(absPath, 'r');
    try {
      const { bytesRead } = await fd.read(peekBuf, 0, 8192, 0);
      if (isBinary(peekBuf.subarray(0, bytesRead))) {
        return { ok: false, error: 'invalid_args', message: 'file appears to be binary (non-UTF-8 content)' };
      }
    } finally {
      await fd.close();
    }

    const { captured, totalLines } = await streamLineRange(absPath, startLine, endLine);

    if (totalLines > 0 && startLine > totalLines) {
      return {
        ok: false,
        error: 'invalid_args',
        message: `start_line (${startLine}) exceeds file length (${totalLines} lines)`,
      };
    }

    return { ok: true, path: input.path, content: formatLines(captured, startLine), lineCount: captured.length };
  }

  // ── Full file read ──────────────────────────────────────────────────────────

  if (stat.size > toolConfig.maxBytes) {
    return {
      ok: false,
      error: 'too_large',
      message: `file exceeds ${toolConfig.maxBytes} bytes; use start_line/end_line to read a specific range`,
      context: { sizeBytes: stat.size, suggestion: 'use start_line/end_line' },
    };
  }

  const raw = await fsPromises.readFile(absPath);

  if (isBinary(raw)) {
    return { ok: false, error: 'invalid_args', message: 'file appears to be binary (non-UTF-8 content)' };
  }

  const text = raw.toString('utf-8');

  if (text.length === 0) {
    return { ok: true, path: input.path, content: '', lineCount: 0 };
  }

  // Drop the trailing empty element produced by a final newline.
  const allLines = text.split('\n');
  const lines = text.endsWith('\n') ? allLines.slice(0, -1) : allLines;

  return { ok: true, path: input.path, content: formatLines(lines, 1), lineCount: lines.length };
}
