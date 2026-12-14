// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import { describe, expect, it } from 'vitest';
import {
  AGENT_ANSWER_MAX_BYTES,
  AGENT_POLL_EVERY_MS,
  AGENT_TEST_TIMEOUT_MS,
  askAgent,
} from './a2a-client.js';

const AGENT = 'https://agent.test/a2a';

type Call = { url: string; headers: Headers; body: Record<string, unknown> };

// An agent that answers each JSON-RPC call with the next of replies, and
// a clock that moves only when the client sleeps.
function agent(replies: ((call: Call) => Response)[]) {
  const calls: Call[] = [];
  let t = 0;
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = {
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    };
    calls.push(call);
    const next = replies[calls.length - 1];
    if (!next) throw new Error('no reply left');
    return next(call);
  }) as typeof globalThis.fetch;
  return {
    calls,
    deps: {
      fetch,
      now: () => t,
      sleep: async (ms: number) => {
        t += ms;
      },
    },
  };
}

const rpc =
  (result: unknown, status = 200) =>
  (call: Call) =>
    Response.json({ jsonrpc: '2.0', id: call.body.id, result }, { status });
const message = (text: string) => ({
  kind: 'message',
  role: 'agent',
  messageId: 'm1',
  parts: [{ kind: 'text', text }],
});
const task = (state: string, more: object = {}) => ({
  kind: 'task',
  id: 'task-1',
  status: { state },
  ...more,
});

describe('askAgent', () => {
  it('sends the input as a message/send and reads a message as its text', async () => {
    const a = agent([rpc(message('Pong'))]);
    const reply = await askAgent(
      AGENT,
      { kind: 'text', value: 'Ping' },
      a.deps,
    );
    expect(reply).toEqual({ answer: 'Pong', latencyMs: 0, status: 200 });
    expect(a.calls).toHaveLength(1);
    const [call] = a.calls;
    expect(call?.url).toBe(AGENT);
    expect(call?.body).toMatchObject({
      jsonrpc: '2.0',
      method: 'message/send',
      params: {
        message: {
          kind: 'message',
          role: 'user',
          parts: [{ kind: 'text', text: 'Ping' }],
        },
      },
    });
  });

  it('sends a JSON input as a data part and no header but the content type', async () => {
    const a = agent([rpc(message('ok'))]);
    await askAgent(AGENT, { kind: 'json', value: '{"q":1}' }, a.deps);
    const [call] = a.calls;
    if (!call) throw new Error('no call');
    expect(
      (call.body.params as { message: { parts: unknown[] } }).message.parts,
    ).toEqual([{ kind: 'data', data: { q: 1 } }]);
    expect([...call.headers.keys()].sort()).toEqual(['accept', 'content-type']);
  });

  it('polls a running task until it completes and reads its artifacts and data, with the status of the answer that held them', async () => {
    const a = agent([
      rpc(task('submitted'), 202),
      rpc(task('working')),
      rpc(
        task('completed', {
          artifacts: [{ parts: [{ kind: 'data', data: { ok: true } }] }],
        }),
        203,
      ),
    ]);
    const reply = await askAgent(AGENT, { kind: 'text', value: 'go' }, a.deps);
    expect(reply).toEqual({
      answer: '{"ok":true}',
      latencyMs: 2 * AGENT_POLL_EVERY_MS,
      status: 203,
    });
    expect(a.calls.map((c) => c.body.method)).toEqual([
      'message/send',
      'tasks/get',
      'tasks/get',
    ]);
    expect(a.calls[1]?.body.params).toEqual({ id: 'task-1' });
  });

  it('gives up on a task that is still running when the test runs out of time', async () => {
    const a = agent(Array.from({ length: 100 }, () => rpc(task('working'))));
    const reply = await askAgent(AGENT, { kind: 'text', value: 'go' }, a.deps);
    expect(reply).toMatchObject({ error: 'timeout' });
    expect(reply.latencyMs).toBeLessThanOrEqual(AGENT_TEST_TIMEOUT_MS);
  });

  it('reads a task that ended with no answer, an error and a reply that is no A2A answer', async () => {
    for (const [replyOf, error] of [
      [rpc(task('failed')), 'no_answer'],
      [rpc(task('rejected')), 'no_answer'],
      [
        (c: Call) =>
          Response.json({
            jsonrpc: '2.0',
            id: c.body.id,
            error: { code: -32601, message: 'no' },
          }),
        'bad_response',
      ],
      [rpc({ hello: 'world' }), 'bad_response'],
      [() => new Response('not json'), 'bad_response'],
      [() => new Response('{}', { status: 500 }), 'bad_response'],
    ] as const) {
      const a = agent([replyOf]);
      const reply = await askAgent(AGENT, { kind: 'text', value: 'x' }, a.deps);
      expect(reply, error).toMatchObject({ error });
    }
  });

  it('follows a redirect to its own origin and refuses one to another host', async () => {
    const moved = (to: string) => () =>
      new Response(null, { status: 307, headers: { Location: to } });
    const same = agent([moved('/v2/a2a'), rpc(message('here'))]);
    expect(
      await askAgent(AGENT, { kind: 'text', value: 'x' }, same.deps),
    ).toEqual({ answer: 'here', latencyMs: 0, status: 200 });
    expect(same.calls.map((c) => c.url)).toEqual([
      AGENT,
      'https://agent.test/v2/a2a',
    ]);
    const away = agent([moved('https://elsewhere.test/a2a')]);
    expect(
      await askAgent(AGENT, { kind: 'text', value: 'x' }, away.deps),
    ).toMatchObject({ error: 'bad_response' });
    expect(away.calls).toHaveLength(1);
    const found = agent([
      () =>
        new Response(null, { status: 302, headers: { Location: '/v2/a2a' } }),
    ]);
    expect(
      await askAgent(AGENT, { kind: 'text', value: 'x' }, found.deps),
    ).toMatchObject({ error: 'bad_response' });
  });

  it('refuses an answer larger than it reads', async () => {
    const a = agent([
      () => new Response('x'.repeat(AGENT_ANSWER_MAX_BYTES + 1)),
    ]);
    expect(
      await askAgent(AGENT, { kind: 'text', value: 'x' }, a.deps),
    ).toMatchObject({ error: 'bad_response' });
  });

  it('reads a timeout while the body is read as a timeout, and a body that breaks off as unreachable', async () => {
    const breaking = (error: Error) => () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"jsonrpc"'));
            controller.error(error);
          },
        }),
      );
    const timeout = Object.assign(new Error('slow'), { name: 'TimeoutError' });
    expect(
      await askAgent(
        AGENT,
        { kind: 'text', value: 'x' },
        agent([breaking(timeout)]).deps,
      ),
    ).toMatchObject({ error: 'timeout' });
    expect(
      await askAgent(
        AGENT,
        { kind: 'text', value: 'x' },
        agent([breaking(new TypeError('terminated'))]).deps,
      ),
    ).toMatchObject({ error: 'unreachable' });
  });

  it('reads a timeout and an agent it cannot reach', async () => {
    const failing = (error: Error) =>
      agent([
        () => {
          throw error;
        },
      ]);
    const timeout = Object.assign(new Error('slow'), { name: 'TimeoutError' });
    expect(
      await askAgent(
        AGENT,
        { kind: 'text', value: 'x' },
        failing(timeout).deps,
      ),
    ).toMatchObject({ error: 'timeout' });
    expect(
      await askAgent(
        AGENT,
        { kind: 'text', value: 'x' },
        failing(new TypeError('fetch failed')).deps,
      ),
    ).toMatchObject({ error: 'unreachable' });
  });
});
