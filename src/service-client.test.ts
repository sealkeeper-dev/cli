// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import { describe, expect, it } from 'vitest';
import { callPath, callTool, pathUrl } from './service-client.js';

const SERVER = 'https://mcp.test/mcp';

type Call = { url: string; init: RequestInit; body: Record<string, unknown> };

// A server that answers each request with the next of replies.
function server(replies: ((call: Call) => Response)[]) {
  const calls: Call[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const text = init?.body === undefined ? '' : String(init.body);
    const call = {
      url: String(input),
      init: init ?? {},
      body: text.startsWith('{') ? JSON.parse(text) : {},
    };
    calls.push(call);
    const next = replies[calls.length - 1];
    if (!next) throw new Error('no reply left');
    return next(call);
  }) as typeof globalThis.fetch;
  return { calls, deps: { fetch, now: () => 0 } };
}

const initialize = (call: Call) =>
  Response.json({
    jsonrpc: '2.0',
    id: call.body.id,
    result: { protocolVersion: '2025-11-25', capabilities: {} },
  });
const accepted = () => new Response(null, { status: 202 });

describe('callTool', () => {
  it('reads a JSON answer, the structured content when there is no text', async () => {
    const s = server([
      initialize,
      accepted,
      (call) =>
        Response.json({
          jsonrpc: '2.0',
          id: call.body.id,
          result: { content: [], structuredContent: { n: 2 } },
        }),
    ]);
    expect(await callTool(SERVER, 'count', { of: 'x' }, s.deps)).toEqual({
      answer: '{"n":2}',
      latencyMs: 0,
      status: 200,
    });
    expect(s.calls[2]?.body).toMatchObject({
      method: 'tools/call',
      params: { name: 'count', arguments: { of: 'x' } },
    });
    expect(s.calls.every((c) => c.init.redirect === 'manual')).toBe(true);
  });

  it("gives back the status of initialize's answer, whatever the tool call's", async () => {
    const s = server([
      (call) =>
        Response.json(
          {
            jsonrpc: '2.0',
            id: call.body.id,
            result: { protocolVersion: '2025-11-25', capabilities: {} },
          },
          { status: 201 },
        ),
      accepted,
      (call) =>
        Response.json({
          jsonrpc: '2.0',
          id: call.body.id,
          result: { content: [{ type: 'text', text: 'no such page' }] },
        }),
    ]);
    expect(await callTool(SERVER, 'search', {}, s.deps)).toEqual({
      answer: 'no such page',
      latencyMs: 0,
      status: 201,
    });
  });

  it('is a bad response for a JSON-RPC error, a status outside 2xx, a redirect or a session id with a space', async () => {
    const error = (call: Call) =>
      Response.json({
        jsonrpc: '2.0',
        id: call.body.id,
        error: { code: -32602, message: 'unknown tool' },
      });
    for (const replies of [
      [initialize, accepted, error],
      [() => new Response('no', { status: 500 })],
      [
        () =>
          new Response(null, {
            status: 307,
            headers: { Location: 'https://mcp.test/other' },
          }),
      ],
      [
        (call: Call) =>
          Response.json(
            {
              jsonrpc: '2.0',
              id: call.body.id,
              result: { protocolVersion: '2025-11-25' },
            },
            { headers: { 'Mcp-Session-Id': 'a b' } },
          ),
      ],
    ]) {
      const s = server(replies);
      expect(await callTool(SERVER, 'search', {}, s.deps)).toEqual({
        error: 'bad_response',
        latencyMs: 0,
      });
    }
  });

  it('is unreachable when the server cannot be reached', async () => {
    const s = server([
      () => {
        throw new TypeError('fetch failed');
      },
    ]);
    expect(await callTool(SERVER, 'search', {}, s.deps)).toEqual({
      error: 'unreachable',
      latencyMs: 0,
    });
  });
});

describe('callPath and pathUrl', () => {
  it("puts a path on the URL's origin and never on another host", () => {
    const base = new URL('https://svc.test/api/v1?x=1');
    expect(pathUrl(base, '/free?a=b')?.href).toBe('https://svc.test/free?a=b');
    expect(pathUrl(base, '//other.test/x')).toBeNull();
    expect(pathUrl(base, 'https://other.test/x')).toBeNull();
  });

  it('sends a GET with no body and gives back any status with the body, following no redirect', async () => {
    const s = server([
      () => new Response('gone', { status: 404 }),
      () =>
        new Response(null, {
          status: 302,
          headers: { Location: 'https://other.test/' },
        }),
    ]);
    const url = new URL('https://svc.test/x');
    expect(await callPath(url, 'GET', undefined, s.deps)).toEqual({
      answer: 'gone',
      status: 404,
      latencyMs: 0,
    });
    expect(await callPath(url, 'GET', undefined, s.deps)).toEqual({
      answer: '',
      status: 302,
      latencyMs: 0,
    });
    expect(s.calls).toHaveLength(2);
    expect(s.calls[0]?.init.body).toBeUndefined();
    expect(s.calls[0]?.init.redirect).toBe('manual');
  });

  it('sends a POST with no input as an empty JSON object', async () => {
    const s = server([() => new Response('ok')]);
    await callPath(new URL('https://svc.test/x'), 'POST', undefined, s.deps);
    expect(s.calls[0]?.init.body).toBe('{}');
  });
});
