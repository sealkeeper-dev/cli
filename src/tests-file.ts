// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
// The tests file testbench tests push sends, sealkeeper.tests.yaml unless a
// path is given. It holds one YAML document whose content is the push
// request, a list of tests under tests:, and it is checked against that
// request's schema before anything is sent.
import { WATCH_TESTS_FILE, WatchPushRequest } from '@sealkeeper/schema';
import { parse } from 'yaml';
import type { z } from 'zod';
import { readGuardedFile } from './file-guard.js';

export const TESTS_FILE = WATCH_TESTS_FILE;
// The most bytes a tests file is read up to.
export const TESTS_FILE_MAX_BYTES = 1024 * 1024;
// Aliases one file may use. A file with more is refused, so a few lines
// that expand into a huge value are never built.
const MAX_ALIASES = 100;

export type TestsFileRead = { body: WatchPushRequest } | { error: string };

/*
 * The push request a tests file holds, or why it holds none, in one line
 * that names the file. YAML 1.2 with the core schema and none of the YAML
 * 1.1 tags, so no tag makes binary, a set, a map or a date, and no custom
 * tag runs code, and a key repeated in one map is refused. What is read
 * must then be plain JSON (notPlainJson). A file the file guard refuses is
 * never read.
 */
export async function readTestsFile(
  file: string,
  cwd?: string,
): Promise<TestsFileRead> {
  const read = await readGuardedFile(file, {
    maxBytes: TESTS_FILE_MAX_BYTES,
    refusing: 'refusing to push',
    what: 'the tests file',
    allowOutsideCwd: true,
    ...(cwd === undefined ? {} : { cwd }),
  });
  if ('error' in read) return read;
  let value: unknown;
  try {
    value = parse(read.text, {
      version: '1.2',
      schema: 'core',
      merge: false,
      resolveKnownTags: false,
      intAsBigInt: false,
      uniqueKeys: true,
      maxAliasCount: MAX_ALIASES,
      prettyErrors: false,
      logLevel: 'error',
    });
  } catch (error) {
    if (error instanceof Error) {
      return { error: `${file} is not valid YAML, ${firstLine(error)}` };
    }
    throw error;
  }
  const notJson = notPlainJson(value);
  if (notJson !== null) {
    return { error: `${file} is not a tests file, ${notJson}` };
  }
  const parsed = WatchPushRequest.safeParse(value);
  if (!parsed.success) {
    return { error: `${file} is not a tests file, ${issueOf(parsed.error)}` };
  }
  return { body: parsed.data };
}

const firstLine = (error: Error): string =>
  (error.message.split('\n')[0] ?? '').trim();

// The first issue, with where it is, as in tests.0.matcher: Invalid input.
function issueOf(error: z.ZodError): string {
  const issue = error.issues[0];
  if (issue === undefined) return 'it does not match';
  const where = issue.path.map(String).join('.');
  return where === '' ? issue.message : `${where}: ${issue.message}`;
}

// Where value holds anything JSON does not, as path: why, or null when it
// is plain JSON, objects, arrays, strings, finite numbers, booleans and
// null alone. A number past what a double holds, .nan and .inf are
// refused, so is any other kind of object, and so is a __proto__ key at
// any depth. Walked with a stack, so deep nesting never fills the call
// stack.
export function notPlainJson(value: unknown): string | null {
  const stack: [unknown, string][] = [[value, '']];
  const at = (path: string) => (path === '' ? 'the file' : path);
  const under = (path: string, key: string | number) =>
    path === '' ? String(key) : `${path}.${key}`;
  while (stack.length > 0) {
    const [v, path] = stack.pop() as [unknown, string];
    if (v === null || typeof v === 'string' || typeof v === 'boolean') {
      continue;
    }
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) return `${at(path)}: not a finite number`;
      continue;
    }
    if (Array.isArray(v)) {
      for (let i = v.length - 1; i >= 0; i--)
        stack.push([v[i], under(path, i)]);
      continue;
    }
    if (
      typeof v === 'object' &&
      Object.getPrototypeOf(v) === Object.prototype
    ) {
      const keys = Object.keys(v);
      if (keys.includes('__proto__')) {
        return `${under(path, '__proto__')}: a __proto__ key is not taken`;
      }
      // Pushed last first, so the first key is looked at first.
      for (const key of keys.reverse()) {
        stack.push([(v as Record<string, unknown>)[key], under(path, key)]);
      }
      continue;
    }
    return `${at(path)}: not a JSON value`;
  }
  return null;
}
