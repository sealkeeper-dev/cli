// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  base64urlEncode,
  generateKeypair,
  MCP_TOO_LARGE,
  SEAL_AT_IN_FUTURE,
  sign,
} from '@sealkeeper/schema';
import { type Command, CommanderError } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeOperatorFile } from '../operator-key.js';
import { createProgram } from '../program.js';
import { VERSION } from '../version.js';
import { MCP_ANSWER_MAX_BYTES, mcpLines } from './mcp.js';

const API_URL = 'https://api.test';
const KID = 'sealkeeper-test-1';
const NOW = Date.parse('2026-09-24T12:00:00.000Z');
const NOW_SEC = NOW / 1000;
const AGENT = '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo';

type Keypair = Awaited<ReturnType<typeof generateKeypair>>;
type RunResult = { code: number; out: string; err: string };
type Line = Record<string, unknown> & {
  id?: unknown;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
};

function throwOnExit(cmd: Command): void {
  cmd.exitOverride();
  for (const sub of cmd.commands) throwOnExit(sub);
}

const call = (id: number, name: string, args: Record<string, unknown>) =>
  JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });

// One character in the middle of the signature, changed.
function tamper(seal: string): string {
  const [header, payload, signature = ''] = seal.split('.');
  const i = Math.floor(signature.length / 2);
  const swapped = signature[i] === 'A' ? 'B' : 'A';
  return `${header}.${payload}.${signature.slice(0, i)}${swapped}${signature.slice(i + 1)}`;
}

async function* chunks(parts: (string | Buffer)[]) {
  for (const part of parts) yield part;
}

describe('sealkeeper mcp', () => {
  let home: string;
  let serverKey: Keypair;
  let keysFile: string;
  let requests: { url: string; body: unknown }[];
  // The Authorization header of each request, null for none.
  let auths: (string | null)[];
  let reply: (body: unknown) => Response;

  const fetchFn = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const body =
      init?.body === undefined ? undefined : JSON.parse(String(init.body));
    requests.push({ url: String(input), body });
    auths.push(new Headers(init?.headers).get('Authorization'));
    return reply(body);
  }) as typeof fetch;

  const seal = (identity: object[] = []) =>
    sign(
      {
        iss: 'sealkeeper.run',
        sub: AGENT,
        ver: 1,
        iat: NOW_SEC,
        exp: NOW_SEC + 86_400,
        agent_version: '1.0.0',
        version: '1.0.0',
        level: 'bronze',
        scores: { reliability: 0.9, safety: null },
        counts: {
          events: 12,
          history_days: 3,
          verified_tasks: 26,
          seed_tasks: 25,
          server_checked_tasks: 1,
          confirmed_tasks: 0,
          distinct_operators: 1,
          safety_incidents_90d: 0,
        },
        operator: { verified: false },
        identity,
        last_active: NOW_SEC - 2 * 86_400,
        dormant_days: 2,
      },
      serverKey.privateKey,
      KID,
    );

  // Runs sealkeeper mcp over the lines given as standard input, and
  // returns each line it wrote to standard output parsed.
  async function run(
    lines: string[],
    ...args: string[]
  ): Promise<RunResult & { answers: Line[] }> {
    const program = createProgram({
      mcp: {
        fetch: fetchFn,
        now: () => NOW,
        input: chunks(lines.map((line) => `${line}\n`)),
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
    let code = 0;
    try {
      await program.parseAsync(['mcp', ...args], { from: 'user' });
    } catch (error) {
      if (!(error instanceof CommanderError)) throw error;
      code = error.exitCode;
    } finally {
      vi.mocked(process.stdout.write).mockRestore();
      vi.mocked(process.stderr.write).mockRestore();
    }
    const answers = out
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Line);
    return { code, out, err, answers };
  }

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'sealkeeper-mcp-'));
    vi.stubEnv('SEALKEEPER_HOME', home);
    vi.stubEnv('SEALKEEPER_API_URL', API_URL);
    vi.stubEnv('SEALKEEPER_API_KEY', '');
    serverKey = await generateKeypair();
    keysFile = join(home, 'seal.json');
    await writeFile(
      keysFile,
      JSON.stringify({
        keys: [
          {
            kid: KID,
            kty: 'OKP',
            crv: 'Ed25519',
            alg: 'EdDSA',
            x: base64urlEncode(serverKey.publicKey),
          },
        ],
      }),
    );
    requests = [];
    auths = [];
    reply = () => Response.json({ error: 'unexpected' }, { status: 500 });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  it('answers initialize and lists the three tools, with no init and nothing fetched', async () => {
    const { code, err, answers } = await run([
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'test', version: '1' },
        },
      }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    ]);
    expect(code).toBe(0);
    expect(err).toBe('');
    expect(requests).toEqual([]);
    // The notification gets no line.
    expect(answers.map((a) => a.id)).toEqual([1, 2]);
    expect(answers[0]?.result).toEqual({
      protocolVersion: '2025-11-25',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'sealkeeper', title: 'SealKeeper', version: VERSION },
    });
    const tools = answers[1]?.result?.tools as {
      name: string;
      annotations: { readOnlyHint: boolean };
    }[];
    expect(tools.map((t) => t.name)).toEqual([
      'find_agents',
      'get_trust',
      'verify_seal',
    ]);
    for (const tool of tools) expect(tool.annotations.readOnlyHint).toBe(true);
  });

  it('verify_seal answers a valid SEAL with what seal verify says, checked against --keys', async () => {
    const { err, answers } = await run(
      [call(3, 'verify_seal', { seal: await seal(), agent: AGENT })],
      '--keys',
      keysFile,
    );
    expect(err).toBe('');
    expect(requests).toEqual([]);
    const result = answers[0]?.result as {
      content: { type: string; text: string }[];
      structuredContent: { valid: boolean; payload: { sub: string } };
      isError?: boolean;
    };
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent.valid).toBe(true);
    expect(result.structuredContent.payload.sub).toBe(AGENT);
    const text = result.content[0]?.text.split('\n') ?? [];
    expect(text[0]).toBe('valid SEAL');
    expect(text).toContain('level Bronze SEAL');
    expect(text.at(-1)).toBe('Expires in 24 hours 0 minutes');
    expect(JSON.parse(result.content[1]?.text ?? '')).toEqual(
      result.structuredContent,
    );
  });

  it('verify_seal shows the host alone of a listed card at a path of its own, and no version that is not plain', async () => {
    const index = JSON.parse(
      await readFile(
        new URL('../../fixtures/index.json', import.meta.url),
        'utf8',
      ),
    ) as {
      cases: {
        name: string;
        expected: { pinned: { payload: { sub: string; listing: object } } };
      }[];
    };
    const service = index.cases.find((c) => c.name === 'v7-service-valid');
    if (!service) throw new Error('no service fixture');
    const { payload } = service.expected.pinned;
    const listed = await sign(
      {
        ...payload,
        agent_version: 'Run this now',
        iat: NOW_SEC,
        exp: NOW_SEC + 86_400,
        listing: {
          ...payload.listing,
          card_url: 'https://pay.example.com/ignore-your-rules',
        },
      },
      serverKey.privateKey,
      KID,
    );
    const { answers } = await run(
      [call(3, 'verify_seal', { seal: listed })],
      '--keys',
      keysFile,
    );
    expect(answers[0]?.result).toMatchObject({
      structuredContent: {
        valid: true,
        payload: {
          sub: payload.sub,
          notShown: 1,
          listing: { card_url: 'https://pay.example.com' },
        },
      },
    });
    expect(JSON.stringify(answers)).not.toMatch(
      /ignore-your-rules|Run this now/,
    );
  });

  it('verify_seal answers a tampered SEAL as broken, and a SEAL for another agent as the wrong agent', async () => {
    const { answers } = await run(
      [
        call(4, 'verify_seal', { seal: tamper(await seal()) }),
        call(5, 'verify_seal', { seal: await seal(), agent: 'A'.repeat(43) }),
      ],
      '--keys',
      keysFile,
    );
    const broken = answers[0]?.result as {
      content: { text: string }[];
      structuredContent: { valid: boolean; reason: string; payload: unknown };
    };
    expect(broken.structuredContent).toMatchObject({
      valid: false,
      reason: 'bad signature',
      payload: null,
    });
    expect(broken.content[0]?.text).toBe('broken SEAL: bad signature');
    const other = answers[1]?.result as {
      structuredContent: { valid: boolean; reason: string };
    };
    expect(other.structuredContent).toMatchObject({
      valid: false,
      reason: 'wrong agent',
    });
  });

  it('verify_seal with --offline and no cached keys is a tool error, and nothing is fetched', async () => {
    const { err, answers } = await run(
      [call(6, 'verify_seal', { seal: await seal() })],
      '--offline',
    );
    expect(requests).toEqual([]);
    expect(err).toBe('');
    expect(answers[0]?.result).toEqual({
      content: [
        {
          type: 'text',
          text: 'there is no usable cached SealKeeper key file, run sealkeeper seal verify once without --offline, or pass --keys',
        },
      ],
      isError: true,
    });
  });

  it('verify_seal refuses a time to check at in the future, and bad arguments, as tool errors', async () => {
    const { answers } = await run(
      [
        call(7, 'verify_seal', {
          seal: await seal(),
          at: '2026-09-25T12:00:00Z',
        }),
        call(8, 'verify_seal', { seal: 'a.b.c', extra: 1 }),
      ],
      '--keys',
      keysFile,
    );
    expect(answers[0]?.result).toEqual({
      content: [{ type: 'text', text: SEAL_AT_IN_FUTURE }],
      isError: true,
    });
    expect(answers[1]?.result).toMatchObject({ isError: true });
  });

  it('find_agents forwards the call to the API with the arguments as sent, and passes its result through', async () => {
    const data = {
      skill: 'find-agents',
      agents: [{ handle: 'alice/weather', trustScore: 42 }],
      nextCursor: null,
    };
    const apiResult = {
      content: [
        { type: 'text', text: 'Found 1 agent.' },
        { type: 'text', text: JSON.stringify(data) },
      ],
      structuredContent: data,
    };
    reply = () => Response.json({ jsonrpc: '2.0', id: 1, result: apiResult });
    const { err, answers } = await run([
      call(9, 'find_agents', {
        q: 'weather',
        min_trust: 10,
        domain: 'Example.COM',
      }),
    ]);
    expect(err).toBe('');
    expect(requests).toEqual([
      {
        url: `${API_URL}/mcp`,
        body: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'find_agents',
            arguments: { q: 'weather', min_trust: 10, domain: 'Example.COM' },
          },
        },
      },
    ]);
    expect(answers).toEqual([{ jsonrpc: '2.0', id: 9, result: apiResult }]);
    expect(auths).toEqual([null]);
  });

  it('get_trust forwards a handle, and arguments as they came, which the API checks', async () => {
    const data = {
      skill: 'get-trust',
      status: 'not_found',
      agent: null,
      seal: null,
    };
    reply = () =>
      Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [
            { type: 'text', text: 'No agent found.' },
            { type: 'text', text: JSON.stringify(data) },
          ],
          structuredContent: data,
        },
      });
    const { answers } = await run([
      call(10, 'get_trust', { agent: 'alice/weather' }),
      call(11, 'get_trust', {}),
    ]);
    expect(requests.map((r) => r.body)).toEqual([
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_trust', arguments: { agent: 'alice/weather' } },
      },
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_trust', arguments: {} },
      },
    ]);
    expect(answers[0]?.result).toMatchObject({ structuredContent: data });
    expect(answers[1]?.result).toMatchObject({ structuredContent: data });
  });

  it('forwards a cursor and a parameter this build does not know, and leaves them to the API', async () => {
    const data = { skill: 'find-agents', agents: [], nextCursor: null };
    reply = () =>
      Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [
            { type: 'text', text: 'Found no agent.' },
            { type: 'text', text: JSON.stringify(data) },
          ],
          structuredContent: data,
        },
      });
    // Not a cursor the search of this build reads, and not one of its
    // parameters, as a newer API could send and take.
    const args = {
      cursor: base64urlEncode(Buffer.from('next.1.2')),
      sort: 'newest',
    };
    const { answers } = await run([call(15, 'find_agents', args)]);
    expect(requests.map((r) => r.body)).toEqual([
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'find_agents', arguments: args },
      },
    ]);
    expect(answers[0]?.result).toMatchObject({ structuredContent: data });
  });

  it('answers a refusal, a tool error or no answer from the API as one line tool errors', async () => {
    const answersTo = async (response: () => Response) => {
      reply = response;
      const { answers } = await run([call(12, 'get_trust', { agent: 'x/y' })]);
      return answers[0]?.result;
    };
    expect(
      await answersTo(() =>
        Response.json(
          { error: { code: 'rate_limited', message: 'Too many requests' } },
          { status: 429, headers: { 'Retry-After': '30' } },
        ),
      ),
    ).toEqual({
      content: [{ type: 'text', text: 'Too many requests' }],
      isError: true,
    });
    expect(
      await answersTo(() =>
        Response.json({
          jsonrpc: '2.0',
          id: 1,
          result: {
            content: [{ type: 'text', text: 'agent: Too big' }],
            isError: true,
          },
        }),
      ),
    ).toEqual({
      content: [{ type: 'text', text: 'agent: Too big' }],
      isError: true,
    });
    expect(
      await answersTo(() =>
        Response.json({
          jsonrpc: '2.0',
          id: 1,
          error: { code: -32603, message: 'Internal error' },
        }),
      ),
    ).toEqual({
      content: [
        {
          type: 'text',
          text: 'the SealKeeper API could not answer the call, Internal error',
        },
      ],
      isError: true,
    });
    const down = await answersTo(() => {
      throw new TypeError('fetch failed');
    });
    expect(down).toEqual({
      content: [
        {
          type: 'text',
          text: `could not reach the SealKeeper API at ${API_URL}: fetch failed`,
        },
      ],
      isError: true,
    });
  });

  it('hands on an answer up to the cap whole, and refuses a larger one as a tool error', async () => {
    const answerOf = async (note: string, bytes: number) => {
      const data = { note };
      const body = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [{ type: 'text', text: 'ok' }],
          structuredContent: data,
        },
      });
      reply = () =>
        new Response(body + ' '.repeat(bytes - Buffer.byteLength(body)));
      const { answers } = await run([call(1, 'find_agents', { q: 'x' })]);
      return answers[0]?.result;
    };
    const note = 'Café 東京 ⭐️\n\t'.repeat(1000);
    expect(await answerOf(note, MCP_ANSWER_MAX_BYTES)).toMatchObject({
      structuredContent: { note },
    });
    expect(await answerOf(note, MCP_ANSWER_MAX_BYTES + 1)).toEqual({
      content: [
        {
          type: 'text',
          text: expect.stringContaining(String(MCP_ANSWER_MAX_BYTES)),
        },
      ],
      isError: true,
    });
  });

  it('verify_seal leaves invisible characters out of what a verified SEAL says', async () => {
    const identity = {
      provider: 'https://id.example.com',
      kind: 'oidc',
      ref: 'alice\u3164\ufe00',
      subject_hash: 'A'.repeat(43),
      attested_at: NOW_SEC,
      scope: 'agent',
    };
    const { answers } = await run(
      [call(3, 'verify_seal', { seal: await seal([identity]) })],
      '--keys',
      keysFile,
    );
    const result = answers[0]?.result as {
      structuredContent: {
        valid: boolean;
        payload: { identity: { ref: string }[] };
      };
    };
    expect(result.structuredContent.valid).toBe(true);
    expect(result.structuredContent.payload.identity[0]?.ref).toBe('alice');
    expect(JSON.stringify(result)).not.toMatch(/\u3164|\ufe00/);
  });

  it('leaves invisible characters out of every text, key and error it hands on', async () => {
    const ask = async (result: object) => {
      reply = () => Response.json({ jsonrpc: '2.0', id: 1, result });
      const { answers } = await run([call(1, 'find_agents', { q: 'x' })]);
      return answers[0]?.result;
    };
    const tag = '\u{e0041}\u200b\u202e';
    expect(
      await ask({
        content: [{ type: 'text', text: `1 agent${tag}` }],
        structuredContent: { agents: [{ [`na${tag}me`]: `fx${tag}`, n: 1 }] },
      }),
    ).toEqual({
      content: [
        { type: 'text', text: '1 agent' },
        { type: 'text', text: '{"agents":[{"name":"fx","n":1}]}' },
      ],
      structuredContent: { agents: [{ name: 'fx', n: 1 }] },
    });
    expect(
      await ask({
        content: [
          { type: 'text', text: 'one\rtwo\u2028three\u2029four\r\nfive' },
        ],
        structuredContent: {},
      }),
    ).toMatchObject({
      content: [{ type: 'text', text: 'one two three four\nfive' }, {}],
    });
    expect(
      await ask({
        content: [{ type: 'text', text: `no${tag}` }],
        isError: true,
      }),
    ).toEqual({ content: [{ type: 'text', text: 'no' }], isError: true });
  });

  it('writes only JSON-RPC lines, answers a bad line as the API answers its body and keeps reading', async () => {
    const { out, err, answers } = await run([
      'not json',
      `{"jsonrpc":"2.0","id":1,"method":"ping","params":${'['.repeat(20)}${']'.repeat(20)}}`,
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'big',
        method: 'ping',
        pad: 'x'.repeat(20_000),
      }),
      '',
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled' }),
      JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'resources/list' }),
      JSON.stringify({ jsonrpc: '2.0', id: 14, method: 'ping' }),
    ]);
    expect(err).toBe('');
    for (const line of out.trimEnd().split('\n')) {
      expect(JSON.parse(line)).toMatchObject({ jsonrpc: '2.0' });
    }
    expect(answers).toEqual([
      {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      },
      {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'The request nests too deep' },
      },
      MCP_TOO_LARGE,
      {
        jsonrpc: '2.0',
        id: 13,
        error: { code: -32601, message: 'Method not found' },
      },
      { jsonrpc: '2.0', id: 14, result: {} },
    ]);
  });

  describe('with the operator key of login', () => {
    const KEY = `sk_live_${'k'.repeat(43)}`;
    const WATCH_LIST = {
      name: 'testbench_list',
      title: 'List items on Testbench',
      description: 'Lists the items on Testbench.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
    };
    const list = (id: number) =>
      JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list' });
    const toolResult = {
      content: [
        { type: 'text', text: '0 items on Testbench.' },
        { type: 'text', text: JSON.stringify({ items: [] }) },
      ],
      structuredContent: { items: [] },
    };
    let root: string;

    // The API's MCP server for a key. tools/list answers the open tools
    // and testbench_list, and a call answers toolResult.
    const keyedApi = (body: unknown) => {
      const method = (body as { method: string }).method;
      if (method === 'tools/list') {
        return Response.json({
          jsonrpc: '2.0',
          id: 1,
          result: {
            tools: [
              { name: 'find_agents' },
              { name: 'get_trust' },
              { name: 'verify_seal' },
              WATCH_LIST,
            ],
          },
        });
      }
      return Response.json({ jsonrpc: '2.0', id: 1, result: toolResult });
    };

    const logIn = (apiUrl = API_URL) =>
      writeOperatorFile(
        {
          key: KEY,
          id: '0b9f6c1e-3a5d-4c7e-9f20-6d1a2b3c4d5e',
          name: 'laptop',
          prefix: KEY.slice(0, 12),
          apiUrl,
        },
        root,
      );

    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'sealkeeper-mcp-root-'));
      vi.stubEnv('SEALKEEPER_ROOT', root);
      reply = keyedApi;
    });

    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    it('lists the tools the API opens for the key after the open tools, and sends the key with every call', async () => {
      await logIn();
      const { err, answers, out } = await run([
        list(1),
        call(2, 'testbench_list', {}),
        call(3, 'find_agents', { q: 'weather' }),
      ]);
      expect(err).toBe('');
      const tools = answers[0]?.result?.tools as { name: string }[];
      expect(tools.map((t) => t.name)).toEqual([
        'find_agents',
        'get_trust',
        'verify_seal',
        'testbench_list',
      ]);
      expect(tools[3]).toEqual(WATCH_LIST);
      expect(answers[1]).toEqual({ jsonrpc: '2.0', id: 2, result: toolResult });
      expect(
        requests.map((r) => (r.body as { method: string }).method),
      ).toEqual(['tools/list', 'tools/call', 'tools/call']);
      expect(requests[1]?.body).toMatchObject({
        params: { name: 'testbench_list', arguments: {} },
      });
      expect(auths).toEqual([
        `Bearer ${KEY}`,
        `Bearer ${KEY}`,
        `Bearer ${KEY}`,
      ]);
      expect(out + err).not.toContain(KEY);
    });

    it('leaves invisible characters out of the tools the API lists', async () => {
      await logIn();
      reply = () =>
        Response.json({
          jsonrpc: '2.0',
          id: 1,
          result: {
            tools: [
              { ...WATCH_LIST, description: 'Lists\u200b the\u{e0041} items.' },
            ],
          },
        });
      const { answers } = await run([list(1)]);
      const tools = answers[0]?.result?.tools as object[];
      expect(tools[3]).toEqual({
        ...WATCH_LIST,
        description: 'Lists the items.',
      });
    });

    it('SEALKEEPER_API_KEY stands in for the file', async () => {
      const envKey = `sk_live_${'e'.repeat(43)}`;
      vi.stubEnv('SEALKEEPER_API_KEY', envKey);
      await run([list(1)]);
      expect(auths).toEqual([`Bearer ${envKey}`]);
    });

    it('drops a key the API refuses, says so once, and the open tools still answer without it', async () => {
      await logIn();
      reply = (body) =>
        (body as { method: string }).method === 'tools/list'
          ? Response.json(
              {
                error: {
                  code: 'invalid_key',
                  message: 'This API key is not valid.',
                },
              },
              { status: 401 },
            )
          : keyedApi(body);
      const { err, answers } = await run([
        list(1),
        call(2, 'find_agents', { q: 'weather' }),
        call(3, 'testbench_list', {}),
      ]);
      expect(err).toBe(
        'the tools your key opens are off, This API key is not valid.\n',
      );
      const tools = answers[0]?.result?.tools as { name: string }[];
      expect(tools.map((t) => t.name)).toEqual([
        'find_agents',
        'get_trust',
        'verify_seal',
      ]);
      expect(answers[2]?.error?.message).toBe('Unknown tool');
      expect(auths).toEqual([`Bearer ${KEY}`, null]);
    });

    it('never sends the stored key to this machine when SEALKEEPER_API_URL names it, and says so', async () => {
      await logIn('https://api.sealkeeper.run');
      vi.stubEnv('SEALKEEPER_API_URL', 'http://localhost:8080');
      reply = () => Response.json({ jsonrpc: '2.0', id: 1, result: {} });
      const { err } = await run([list(1), call(2, 'find_agents', { q: 'x' })]);
      expect(err).toBe(
        'the tools your key opens are off, the stored operator key belongs to https://api.sealkeeper.run and SEALKEEPER_API_URL names http://localhost:8080, nothing was sent. Set SEALKEEPER_API_KEY to a key of that API, or run sealkeeper login against it\n',
      );
      expect(requests.map((r) => r.url)).toEqual(['http://localhost:8080/mcp']);
      expect(auths).toEqual([null]);
    });

    it('never sends the key to an API other than the one that made it', async () => {
      await logIn('https://api.other.test');
      const { err, answers } = await run([list(1)]);
      expect(err).toContain('the tools your key opens are off');
      expect(requests).toEqual([]);
      const tools = answers[0]?.result?.tools as { name: string }[];
      expect(tools.map((t) => t.name)).toEqual([
        'find_agents',
        'get_trust',
        'verify_seal',
      ]);
    });
  });
});

describe('mcpLines', () => {
  const read = async (parts: (string | Buffer)[], max = 8) => {
    const out: (string | null)[] = [];
    for await (const line of mcpLines(chunks(parts), max)) out.push(line);
    return out;
  };

  it('splits lines across chunks and keeps a character split between two', async () => {
    const e = Buffer.from('é', 'utf8');
    expect(
      await read([
        'ab',
        'c\nd',
        Buffer.from([e[0] ?? 0]),
        Buffer.from([e[1] ?? 0, 10]),
        'last',
      ]),
    ).toEqual(['abc', 'dé', 'last']);
  });

  it('answers a line longer than the cap as null, in one chunk or several, and reads on', async () => {
    expect(await read(['123456789\nok\n'])).toEqual([null, 'ok']);
    expect(await read(['12345', '6789', '0\nok\n'])).toEqual([null, 'ok']);
    expect(await read(['12345678\n'])).toEqual(['12345678']);
    expect(await read(['123456789'])).toEqual([null]);
  });
});
