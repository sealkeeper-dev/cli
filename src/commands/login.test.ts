// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeHeader, publicKeyFromAgentId, verify } from '@sealkeeper/schema';
import { type Command, CommanderError } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { paths } from '../config.js';
import { createKey } from '../identity.js';
import { operatorFilePath } from '../operator-key.js';
import { createProgram } from '../program.js';
import { LOGIN_EXPIRED, maybeMade } from './login.js';

const API = 'https://api.test';
const KEY = `sk_live_${'k'.repeat(43)}`;
const KEY_ID = '0b9f6c1e-3a5d-4c7e-9f20-6d1a2b3c4d5e';

type RunResult = { code: number; out: string; err: string };
type Sent = { path: string; headers: Headers; body: unknown };

function throwOnExit(cmd: Command): void {
  cmd.exitOverride();
  for (const sub of cmd.commands) throwOnExit(sub);
}

// The payload of a signed request, once its signature checks against the
// key its kid names.
async function signedPayload(
  envelope: string,
): Promise<{ kid: string; payload: Record<string, unknown> }> {
  const { kid } = decodeHeader(envelope);
  const { payload } = await verify(envelope, publicKeyFromAgentId(kid));
  return { kid, payload: payload as Record<string, unknown> };
}

describe('sealkeeper login', () => {
  let root: string;
  let home: string;
  let sent: Sent[];
  // How many polls answer pending before the key comes.
  let pending: number;
  let keyReply: () => Response;
  // Answers the next polls take, in turn, before pending and keyReply.
  let polls: (() => Response)[];

  const fakeApi = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(String(input));
    const body =
      init?.body === undefined ? undefined : JSON.parse(String(init.body));
    sent.push({
      path: url.pathname,
      headers: new Headers(init?.headers),
      body,
    });
    if (url.pathname === '/v1/pairings/login') {
      return Response.json(
        {
          code: 'ABCD-1234',
          url: 'https://sealkeeper.test/pair?code=ABCD-1234&kind=login',
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          interval: 5,
        },
        { status: 201 },
      );
    }
    if (url.pathname === '/v1/pairings/login/key') {
      const next = polls.shift();
      if (next !== undefined) return next();
      if (pending > 0) {
        pending--;
        return Response.json(
          { error: { code: 'pairing_pending', message: 'Not approved yet' } },
          { status: 409 },
        );
      }
      return keyReply();
    }
    return Response.json(
      { error: { code: 'x', message: 'x' } },
      { status: 500 },
    );
  }) as typeof fetch;

  async function run(...args: string[]): Promise<RunResult> {
    const program = createProgram({
      login: {
        fetch: fakeApi,
        sleep: async () => {},
        hostname: () => 'build:box.local',
      },
    });
    throwOnExit(program);
    let out = '';
    let err = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out += String(chunk);
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      err += String(chunk);
      return true;
    });
    try {
      await program.parseAsync(args, { from: 'user' });
      return { code: 0, out, err };
    } catch (error) {
      if (error instanceof CommanderError) {
        return { code: error.exitCode, out, err };
      }
      throw error;
    } finally {
      vi.restoreAllMocks();
    }
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'sealkeeper-login-root-'));
    home = await mkdtemp(join(tmpdir(), 'sealkeeper-login-home-'));
    vi.stubEnv('SEALKEEPER_ROOT', root);
    vi.stubEnv('SEALKEEPER_HOME', home);
    vi.stubEnv('SEALKEEPER_API_URL', API);
    vi.stubEnv('SEALKEEPER_API_KEY', '');
    sent = [];
    polls = [];
    pending = 2;
    keyReply = () =>
      Response.json(
        {
          id: KEY_ID,
          name: 'build-box.local',
          prefix: KEY.slice(0, 12),
          lastUsedOn: null,
          revokedAt: null,
          createdAt: '2026-11-03T10:00:00.000Z',
          key: KEY,
        },
        { status: 201 },
      );
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });

  it('prints the page and the code, polls until approved and keeps the key in operator.json, mode 600, never printed', async () => {
    const r = await run('login');
    expect(r.code).toBe(0);
    expect(r.err).toBe(
      'Open https://sealkeeper.test/pair?code=ABCD-1234&kind=login\nApprove code ABCD-1234\n',
    );
    expect(r.out).toBe(
      `logged in, the key ${KEY.slice(0, 12)} named build-box.local is kept in ${operatorFilePath(root)}\n`,
    );
    expect(r.out + r.err).not.toContain(KEY);
    const file = operatorFilePath(root);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(root)).mode & 0o777).toBe(0o700);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      key: KEY,
      id: KEY_ID,
      name: 'build-box.local',
      prefix: KEY.slice(0, 12),
      apiUrl: API,
    });
    expect(sent.map((s) => s.path)).toEqual([
      '/v1/pairings/login',
      '/v1/pairings/login/key',
      '/v1/pairings/login/key',
      '/v1/pairings/login/key',
    ]);
  });

  it('signs each request with a key made for the login, never the agent key, and names the machine', async () => {
    const agent = await createKey({}, paths(home));
    await run('login');
    const kids = new Set<string>();
    for (const [i, s] of sent.entries()) {
      expect(s.headers.get('Authorization')).toBeNull();
      const envelope = (s.body as { envelope: string }).envelope;
      const { kid, payload } = await signedPayload(envelope);
      kids.add(kid);
      expect(kid).not.toBe(agent.agentId);
      expect(payload).toMatchObject({
        publicKey: kid,
        name: 'build-box.local',
        aud: API,
        purpose: i === 0 ? 'login.pair' : 'login.key',
      });
    }
    expect(kids.size).toBe(1);
  });

  it('--json prints the key id, name and prefix and the file, never the key', async () => {
    const r = await run('login', '--json');
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({
      loggedIn: true,
      id: KEY_ID,
      name: 'build-box.local',
      prefix: KEY.slice(0, 12),
      file: operatorFilePath(root),
    });
    expect(r.out).not.toContain(KEY);
  });

  it('stops with the expiry line when the code is never approved, and writes nothing', async () => {
    pending = Number.POSITIVE_INFINITY;
    const r = await run('login');
    expect(r.code).toBe(1);
    expect(r.err.endsWith(`${LOGIN_EXPIRED}\n`)).toBe(true);
    await expect(stat(operatorFilePath(root))).rejects.toThrow();
  });

  it('stops with the API message when the account has no room for another key', async () => {
    pending = 0;
    keyReply = () =>
      Response.json(
        {
          error: {
            code: 'key_limit',
            message: 'Revoke a key on the account page first',
          },
        },
        { status: 409 },
      );
    const r = await run('login');
    expect(r.code).toBe(1);
    expect(r.err).toContain('Revoke a key on the account page first');
    await expect(stat(operatorFilePath(root))).rejects.toThrow();
  });

  it('says a key may have been made when its answer does not read, never the key, and writes nothing', async () => {
    pending = 0;
    keyReply = () =>
      Response.json(
        { id: KEY_ID, name: 'n', prefix: 'p', key: 'not-a-key' },
        { status: 201 },
      );
    const r = await run('login');
    expect(r.code).toBe(1);
    expect(r.err).toContain(maybeMade('build-box.local'));
    expect(r.err).toContain('https://sealkeeper.run/me/account');
    expect(r.err).not.toContain('not-a-key');
    await expect(stat(operatorFilePath(root))).rejects.toThrow();
  });

  it('says a key may have been made when a poll got no answer and a later one finds the pairing gone', async () => {
    const gone = () =>
      Response.json(
        { error: { code: 'pairing_not_found', message: 'unknown' } },
        { status: 404 },
      );
    polls = [
      () => {
        throw new TypeError('fetch failed');
      },
      gone,
    ];
    const r = await run('login');
    expect(r.code).toBe(1);
    expect(r.err).toContain(maybeMade('build-box.local'));
    expect(r.err).not.toContain(LOGIN_EXPIRED);
    await expect(stat(operatorFilePath(root))).rejects.toThrow();

    // A server error counts as no answer too, and a plain 404 is expiry.
    polls = [
      () =>
        Response.json({ error: { code: 'x', message: 'x' } }, { status: 502 }),
      gone,
    ];
    expect((await run('login')).err).toContain(maybeMade('build-box.local'));
    polls = [gone];
    expect((await run('login')).err).toContain(LOGIN_EXPIRED);
  });

  it('says a key may have been made when operator.json cannot be written, never the key', async () => {
    // A folder in the file's place, with something in it, so the write fails.
    await mkdir(join(operatorFilePath(root), 'x'), { recursive: true });
    const r = await run('login');
    expect(r.code).toBe(1);
    expect(r.err).toContain(maybeMade('build-box.local'));
    expect(r.out + r.err).not.toContain(KEY);
  });

  it('refuses to log in again while a key is kept, and sends nothing', async () => {
    await writeFile(
      operatorFilePath(root),
      JSON.stringify({
        key: KEY,
        id: KEY_ID,
        name: 'laptop',
        prefix: KEY.slice(0, 12),
        apiUrl: API,
      }),
    );
    const r = await run('login');
    expect(r.code).toBe(1);
    expect(r.err).toContain(
      `already logged in with the key ${KEY.slice(0, 12)}, named laptop`,
    );
    expect(sent).toEqual([]);
  });
});
