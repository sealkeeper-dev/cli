// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  notPlainJson,
  readTestsFile,
  TESTS_FILE_MAX_BYTES,
} from './tests-file.js';

describe('readTestsFile', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sealkeeper-tests-file-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function read(name: string, text: string) {
    const file = join(dir, name);
    await writeFile(file, text);
    return readTestsFile(file, dir);
  }

  it('reads the example of the README as a push of its tests', async () => {
    const readme = readFileSync(
      new URL('../README.md', import.meta.url),
      'utf8',
    );
    const start = readme.indexOf('```yaml\ntests:');
    expect(start).toBeGreaterThan(-1);
    const end = readme.indexOf('```\n', start + 8);
    const r = await read('sealkeeper.tests.yaml', readme.slice(start + 8, end));
    expect(r).toEqual({
      body: {
        tests: [
          {
            name: 'summarise-short',
            skillId: 'summarise',
            input: {
              kind: 'text',
              value: 'Summarise this sentence in five words.',
            },
            matcher: { kind: 'contains', value: 'five' },
          },
          {
            name: 'health',
            endpoint: { method: 'GET', path: '/v1/health' },
            matcher: {
              kind: 'json_schema',
              schema: { type: 'object', required: ['ok'] },
            },
          },
        ],
      },
    });
  });

  it('refuses text that is not YAML, naming the file', async () => {
    const r = await read('bad.yaml', 'tests: [unclosed\n');
    expect(r).toEqual({
      error: expect.stringMatching(/bad\.yaml is not valid YAML, /),
    });
  });

  it('refuses a key repeated in one map', async () => {
    const r = await read('dup.yaml', 'tests: []\ntests: []\n');
    expect('error' in r && r.error).toContain('is not valid YAML');
  });

  it('refuses more than one document', async () => {
    const r = await read('two.yaml', 'tests: []\n---\ntests: []\n');
    expect('error' in r && r.error).toContain('is not valid YAML');
  });

  it('refuses a file whose aliases would expand it many times over', async () => {
    const lines = ['a: &a [x, x, x, x, x, x, x, x, x, x]'];
    for (let i = 1; i < 12; i++) {
      const prev = String.fromCharCode(96 + i);
      const next = String.fromCharCode(97 + i);
      lines.push(
        `${next}: &${next} [${Array(10).fill(`*${prev}`).join(', ')}]`,
      );
    }
    const r = await read('bomb.yaml', `${lines.join('\n')}\ntests: []\n`);
    expect('error' in r && r.error).toContain('is not valid YAML');
  });

  it('reads a tag it does not know as plain data, and runs nothing', async () => {
    const r = await read(
      'tag.yaml',
      'tests: !!js/function "function () { throw new Error(1) }"\n',
    );
    expect('error' in r).toBe(true);
  });

  it('refuses a number JSON cannot hold, naming where it is', async () => {
    const test = (value: string) =>
      `tests:\n  - name: t\n    tool: search\n    input:\n      kind: json\n      value: '{}'\n    matcher:\n      kind: json_schema\n      schema:\n        maximum: ${value}\n`;
    for (const value of ['1e400', '.nan', '.inf', '-.inf']) {
      expect(await read('num.yaml', test(value)), value).toEqual({
        error: `${join(dir, 'num.yaml')} is not a tests file, tests.0.matcher.schema.maximum: not a finite number`,
      });
    }
  });

  it('reads the YAML 1.1 tags as plain text, so no binary, set, map or date is ever made', async () => {
    const r = await read(
      'tags.yaml',
      'tests: []\nb: !!binary aGk=\ns: !!set {x}\no: !!omap [a: 1]\nd: !!timestamp 2026-11-03\n',
    );
    // The values come through as plain data, so only the extra keys are refused.
    expect('error' in r && r.error).toContain('is not a tests file');
    expect('error' in r && r.error).not.toContain('not a JSON value');
  });

  it('refuses a __proto__ key at any depth, naming where it is', async () => {
    const r = await read(
      'proto.yaml',
      'tests:\n  - name: t\n    tool: search\n    matcher:\n      kind: json_schema\n      schema:\n        properties:\n          __proto__: {polluted: 1}\n',
    );
    expect(r).toEqual({
      error: `${join(dir, 'proto.yaml')} is not a tests file, tests.0.matcher.schema.properties.__proto__: a __proto__ key is not taken`,
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(await read('top.yaml', '__proto__: {}\ntests: []\n')).toEqual({
      error: expect.stringContaining('__proto__: a __proto__ key is not taken'),
    });
  });

  it('notPlainJson takes plain JSON and refuses every other kind of value', () => {
    expect(notPlainJson({ a: [1, 'x', true, null, { b: -2.5 }] })).toBeNull();
    expect(notPlainJson({ a: new Uint8Array(2) })).toBe('a: not a JSON value');
    expect(notPlainJson({ a: [new Map()] })).toBe('a.0: not a JSON value');
    expect(notPlainJson({ a: new Set() })).toBe('a: not a JSON value');
    expect(notPlainJson({ a: new Date(0) })).toBe('a: not a JSON value');
    expect(notPlainJson({ a: 10n })).toBe('a: not a JSON value');
    expect(notPlainJson({ a: Number.NaN })).toBe('a: not a finite number');
    expect(notPlainJson(Number.POSITIVE_INFINITY)).toBe(
      'the file: not a finite number',
    );
    expect(notPlainJson(JSON.parse('{"x":{"__proto__":1}}'))).toBe(
      'x.__proto__: a __proto__ key is not taken',
    );
  });

  it('refuses a file that is no push of tests, with the first issue and where it is', async () => {
    const r = await read(
      'shape.yaml',
      'tests:\n  - name: t\n    tool: search\n    skillId: s\n    matcher:\n      kind: contains\n      value: x\n',
    );
    expect('error' in r && r.error).toMatch(
      /shape\.yaml is not a tests file, /,
    );
    expect(await read('extra.yaml', 'tests: []\nsuite: x\n')).toEqual({
      error: expect.stringContaining('is not a tests file'),
    });
  });

  it('refuses a test name used twice', async () => {
    const test =
      '  - name: same\n    tool: search\n    matcher:\n      kind: contains\n      value: x\n';
    const r = await read('twice.yaml', `tests:\n${test}${test}`);
    expect('error' in r && r.error).toContain('tests.1.name');
  });

  it('refuses a file with a secret name or past the size it reads, before reading it', async () => {
    expect('error' in (await read('.env', 'tests: []\n'))).toBe(true);
    const big = `tests: []\n#${'x'.repeat(TESTS_FILE_MAX_BYTES)}\n`;
    expect('error' in (await read('big.yaml', big))).toBe(true);
  });
});
