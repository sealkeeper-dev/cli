// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Command, CommanderError } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeOperatorFile } from '../operator-key.js';
import { createProgram } from '../program.js';

const API = 'https://api.test';
const FILE_KEY = `sk_live_${'f'.repeat(43)}`;
const ENV_KEY = `sk_live_${'e'.repeat(43)}`;
const PATH = '/v1/me/listed/example.com/weather/changes/declare';
const OPEN_UNTIL = '2026-11-26T10:00:00.000Z';

type RunResult = { code: number; out: string; err: string };
type Sent = {
  method: string;
  path: string;
  auth: string | null;
  body: unknown;
};

function throwOnExit(cmd: Command): void {
  cmd.exitOverride();
  for (const sub of cmd.commands) throwOnExit(sub);
}

describe('sealkeeper declare', () => {
  let root: string;
  let sent: Sent[];
  let reply: (s: Sent) => Response;

  const fakeApi = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(String(input));
    const s: Sent = {
      method: init?.method ?? 'GET',
      path: `${url.pathname}${url.search}`,
      auth: new Headers(init?.headers).get('Authorization'),
      body:
        init?.body === undefined ? undefined : JSON.parse(String(init.body)),
    };
    sent.push(s);
    return reply(s);
  }) as typeof fetch;

  async function run(...args: string[]): Promise<RunResult> {
    const program = createProgram({ declare: { fetch: fakeApi } });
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
    process.exitCode = undefined;
    try {
      await program.parseAsync(args, { from: 'user' });
      return { code: Number(process.exitCode ?? 0), out, err };
    } catch (error) {
      if (error instanceof CommanderError) {
        return { code: error.exitCode, out, err };
      }
      throw error;
    } finally {
      process.exitCode = undefined;
      vi.restoreAllMocks();
    }
  }

  const logIn = () =>
    writeOperatorFile(
      {
        key: FILE_KEY,
        id: '0b9f6c1e-3a5d-4c7e-9f20-6d1a2b3c4d5e',
        name: 'laptop',
        prefix: FILE_KEY.slice(0, 12),
        apiUrl: API,
      },
      root,
    );

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'sealkeeper-declare-root-'));
    // No agent home, no config and no agent key. declare needs none.
    vi.stubEnv('SEALKEEPER_ROOT', root);
    vi.stubEnv('SEALKEEPER_HOME', join(root, 'no-agent'));
    vi.stubEnv('SEALKEEPER_API_URL', API);
    vi.stubEnv('SEALKEEPER_API_KEY', '');
    sent = [];
    reply = () => Response.json({ confirmed: 2, openUntil: OPEN_UNTIL });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it('sends one empty POST with the key of operator.json and prints what was confirmed, exit 0', async () => {
    await logIn();
    const r = await run('declare', 'example.com/weather');
    expect(r).toEqual({
      code: 0,
      out: `confirmed 2 recorded changes on example.com/weather as yours, the declaration is open until ${OPEN_UNTIL}\n`,
      err: '',
    });
    expect(sent).toEqual([
      { method: 'POST', path: PATH, auth: `Bearer ${FILE_KEY}`, body: {} },
    ]);
    expect(r.out + r.err).not.toContain(FILE_KEY);
  });

  it('says change for one confirmed change', async () => {
    await logIn();
    reply = () => Response.json({ confirmed: 1, openUntil: OPEN_UNTIL });
    const r = await run('declare', 'example.com/weather');
    expect(r.out).toContain('confirmed 1 recorded change on example.com/');
  });

  it('sends SEALKEEPER_API_KEY when it is set, over operator.json', async () => {
    await logIn();
    vi.stubEnv('SEALKEEPER_API_KEY', ENV_KEY);
    const r = await run('declare', 'example.com/weather');
    expect(r.code).toBe(0);
    expect(sent.map((s) => s.auth)).toEqual([`Bearer ${ENV_KEY}`]);
    expect(r.out + r.err).not.toContain(ENV_KEY);
  });

  it('exits 2, says how to log in and sends nothing with no key', async () => {
    const r = await run('declare', 'example.com/weather');
    expect(r.code).toBe(2);
    expect(r.err).toContain('not logged in, run npx sealkeeper login');
    expect(sent).toEqual([]);
  });

  it('exits 2 and sends nothing for a handle that is no <domain>/<name>', async () => {
    await logIn();
    for (const handle of ['weather', 'example.com/', 'example.com/a/b']) {
      const r = await run('declare', handle);
      expect(r.code, handle).toBe(2);
      expect(r.err, handle).toContain(`invalid listed handle ${handle}`);
    }
    expect(sent).toEqual([]);
  });

  it('exits 2 with the API message when the listing is not found', async () => {
    await logIn();
    reply = () =>
      Response.json(
        { error: { code: 'not_found', message: 'Listing not found' } },
        { status: 404 },
      );
    const r = await run('declare', 'example.com/weather');
    expect(r.code).toBe(2);
    expect(r.out).toBe('');
    expect(r.err).toContain('Listing not found');
  });

  it('exits 2 with the API message when the key is refused', async () => {
    await logIn();
    reply = () =>
      Response.json(
        {
          error: {
            code: 'invalid_key',
            message:
              'This API key is not valid. Make a new one on the account page.',
          },
        },
        { status: 401 },
      );
    const r = await run('declare', 'example.com/weather');
    expect(r.code).toBe(2);
    expect(r.err).toContain('This API key is not valid');
  });

  it('exits 2 when the answer does not read', async () => {
    await logIn();
    reply = () => Response.json({ confirmed: 'two' });
    const r = await run('declare', 'example.com/weather');
    expect(r.code).toBe(2);
    expect(r.out).toBe('');
  });

  it('--json prints the answer as sent, keys it does not know included', async () => {
    await logIn();
    const answer = { confirmed: 0, openUntil: OPEN_UNTIL, later: true };
    reply = () => Response.json(answer);
    const r = await run('declare', 'example.com/weather', '--json');
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual(answer);
  });
});
