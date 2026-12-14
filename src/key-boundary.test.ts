// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
// The operator key and the agent key each go where they belong and
// nowhere else. The operator key goes to the owner routes and the MCP
// server, sent by the testbench commands, declare, mcp and logout alone, and the
// agent key never signs a request of those commands or of login.
import { readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Command, CommanderError } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeOperatorFile } from './operator-key.js';
import { createProgram } from './program.js';

const srcDir = fileURLToPath(new URL('.', import.meta.url));
const KEY = `sk_live_${'k'.repeat(43)}`;

function sources(dir: string = srcDir): { file: string; code: string }[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) {
      return [];
    }
    return [{ file: relative(srcDir, full), code: readFileSync(full, 'utf8') }];
  });
}

function throwOnExit(cmd: Command): void {
  cmd.exitOverride();
  for (const sub of cmd.commands) throwOnExit(sub);
}

describe('the key boundary', () => {
  it('only the testbench commands, mcp and logout pass the operator key to a request', () => {
    const senders = sources()
      .filter(({ code }) =>
        /\boperatorKey(?:,|\s*\}|: (?:\w+\.)?key\b)/.test(code),
      )
      .map(({ file }) => file)
      .filter((file) => file !== 'api.ts')
      .sort();
    expect(senders).toEqual([
      'commands/logout.ts',
      'commands/mcp.ts',
      'commands/watch.ts',
    ]);
  });

  it('login, testbench, declare and the operator key never load the agent key', () => {
    for (const file of [
      'commands/login.ts',
      'commands/watch.ts',
      'commands/declare.ts',
      'operator-key.ts',
      'tests-file.ts',
      'a2a-client.ts',
      'service-client.ts',
    ]) {
      const code = readFileSync(join(srcDir, file), 'utf8');
      expect(code, file).not.toMatch(/from '\.\.?\/identity\.js'/);
    }
  });

  it('the A2A, MCP and path clients of testbench test load no key and build no Authorization or payment header', () => {
    for (const file of ['a2a-client.ts', 'service-client.ts']) {
      const code = readFileSync(join(srcDir, file), 'utf8');
      expect(code, file).not.toMatch(
        /from '\.\/(?:identity|operator-key|api)\.js'/,
      );
      expect(code, file).not.toMatch(
        /Authorization|operatorKey|Bearer|X-PAYMENT|PAYMENT-SIGNATURE/i,
      );
    }
  });

  describe('an agent command with an operator key at hand', () => {
    let root: string;
    let home: string;

    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'sealkeeper-boundary-root-'));
      home = await mkdtemp(join(tmpdir(), 'sealkeeper-boundary-home-'));
      vi.stubEnv('SEALKEEPER_ROOT', root);
      vi.stubEnv('SEALKEEPER_HOME', home);
      vi.stubEnv('SEALKEEPER_API_URL', 'https://api.test');
      vi.stubEnv('SEALKEEPER_API_KEY', KEY);
      await writeOperatorFile(
        {
          key: KEY,
          id: '0b9f6c1e-3a5d-4c7e-9f20-6d1a2b3c4d5e',
          name: 'laptop',
          prefix: KEY.slice(0, 12),
          apiUrl: 'https://api.test',
        },
        root,
      );
    });

    afterEach(async () => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      await rm(root, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    });

    it('check sends no Authorization header', async () => {
      const auths: (string | null)[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
          auths.push(new Headers(init?.headers).get('Authorization'));
          return Response.json(
            { error: { code: 'not_found', message: 'Agent not found' } },
            { status: 404 },
          );
        }),
      );
      const program = createProgram();
      throwOnExit(program);
      vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        await program.parseAsync(['check', 'alice/claude-code'], {
          from: 'user',
        });
      } catch (error) {
        if (!(error instanceof CommanderError)) throw error;
      } finally {
        vi.restoreAllMocks();
      }
      expect(auths.length).toBeGreaterThan(0);
      expect(auths.every((auth) => auth === null)).toBe(true);
    });
  });
});
