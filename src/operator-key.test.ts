// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigError } from './config.js';
import {
  machineKeyName,
  operatorFilePath,
  readOperatorAuth,
  readOperatorFile,
} from './operator-key.js';

const KEY = `sk_live_${'k'.repeat(43)}`;

describe('machineKeyName', () => {
  it('keeps a host name a key name can hold', () => {
    expect(machineKeyName('build-01.example.com')).toBe('build-01.example.com');
  });

  it('makes every other character a dash and drops a leading one', () => {
    expect(machineKeyName("alice's:mac")).toBe('alice-s-mac');
    expect(machineKeyName('-_ci')).toBe('ci');
    expect(machineKeyName('x'.repeat(80))).toBe('x'.repeat(64));
  });

  it('falls back to sealkeeper-cli when nothing usable is left', () => {
    expect(machineKeyName('')).toBe('sealkeeper-cli');
    expect(machineKeyName('---')).toBe('sealkeeper-cli');
  });
});

describe('readOperatorAuth', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'sealkeeper-operator-key-'));
    vi.stubEnv('SEALKEEPER_ROOT', root);
    vi.stubEnv('SEALKEEPER_API_KEY', '');
    vi.stubEnv('SEALKEEPER_API_URL', '');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it('is null with no key anywhere', async () => {
    expect(await readOperatorAuth(null)).toBeNull();
  });

  it('takes SEALKEEPER_API_KEY to the API the command uses', async () => {
    vi.stubEnv('SEALKEEPER_API_KEY', ` ${KEY} `);
    expect(await readOperatorAuth('https://api.saved.test')).toEqual({
      key: KEY,
      apiUrl: 'https://api.saved.test',
      source: 'env',
    });
  });

  it('takes SEALKEEPER_API_KEY to the API SEALKEEPER_API_URL names', async () => {
    vi.stubEnv('SEALKEEPER_API_KEY', KEY);
    vi.stubEnv('SEALKEEPER_API_URL', 'http://localhost:8080');
    expect(await readOperatorAuth('https://api.saved.test')).toMatchObject({
      apiUrl: 'http://localhost:8080',
      source: 'env',
    });
  });

  it("takes a stored key to the file's own API alone, and refuses another origin, this machine included", async () => {
    const file = {
      key: KEY,
      id: '0b9f6c1e-3a5d-4c7e-9f20-6d1a2b3c4d5e',
      name: 'laptop',
      prefix: KEY.slice(0, 12),
      apiUrl: 'https://api.sealkeeper.run',
    };
    await writeFile(operatorFilePath(root), JSON.stringify(file));
    expect(await readOperatorAuth('https://api.saved.test')).toEqual({
      key: KEY,
      apiUrl: 'https://api.sealkeeper.run',
      source: 'file',
    });
    vi.stubEnv('SEALKEEPER_API_URL', 'https://api.sealkeeper.run/');
    expect((await readOperatorAuth(null))?.apiUrl).toBe(
      'https://api.sealkeeper.run',
    );
    for (const url of ['http://localhost:8080', 'http://127.0.0.1:8080']) {
      vi.stubEnv('SEALKEEPER_API_URL', url);
      await expect(readOperatorAuth(null)).rejects.toBeInstanceOf(ConfigError);
    }
  });

  it('refuses a file that does not read without quoting it', async () => {
    await writeFile(operatorFilePath(root), `{"key":"${KEY}x"}`);
    const read = readOperatorFile();
    await expect(read).rejects.toBeInstanceOf(ConfigError);
    await expect(read).rejects.not.toThrow(KEY);
  });
});
