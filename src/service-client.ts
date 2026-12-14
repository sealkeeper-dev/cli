// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
// The MCP and path calls of testbench test. A tool test goes to an MCP
// server over Streamable HTTP, initialize, notifications/initialized and
// then one tools/call of the tool the test names with the test's
// arguments, and the result is read with the same reader as SealKeeper.
// Its answer carries the status of initialize's answer. A path test is one
// request of the test's method to the test's path on the URL's own origin,
// and its answer is the body as text with its status. Each sends what the
// test holds and nothing else, no key, no payment header and no header but
// the content type, Accept and the MCP session's own, and follows no
// redirect.
import {
  EC_MCP_PROTOCOL_VERSION,
  mcpMessageOf,
  readMcpToolResult,
  type WatchRunnerError,
} from '@sealkeeper/schema';
import {
  AGENT_REQUEST_TIMEOUT_MS,
  AGENT_TEST_TIMEOUT_MS,
  type AgentDeps,
  failureOf,
  readCapped,
} from './a2a-client.js';
import { VERSION } from './version.js';

type Failure = Exclude<WatchRunnerError, 'not_run'>;

// What came back, the answer as text with the status of the answer it
// read, and whether the tool said isError, or why there is none, and how
// long it took. An A2A client's reply (AgentReply) is one too.
export type ServiceReply =
  | { answer: string; latencyMs: number; status: number; isError?: true }
  | { error: Failure; latencyMs: number };

// A session id or a protocol version the server gives, printable ASCII
// with no space, the only kind sent back as a header.
const TOKEN = /^[\x21-\x7e]{1,1024}$/;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const clock = (deps: AgentDeps) => {
  const now = deps.now ?? Date.now;
  const start = now();
  return () => Math.max(0, Math.round(now() - start));
};

/*
 * One tool test's call to the MCP server at url, the tool and its
 * arguments, and its answer with the status initialize answered. Every
 * request within AGENT_REQUEST_TIMEOUT_MS and all of them within
 * AGENT_TEST_TIMEOUT_MS. latencyMs runs from initialize to the answer.
 */
export async function callTool(
  url: string,
  tool: string,
  args: Record<string, unknown>,
  deps: AgentDeps = {},
): Promise<ServiceReply> {
  const elapsed = clock(deps);
  const fetchFn = deps.fetch ?? fetch;
  let session: string | undefined;
  let version: string | undefined;
  let nextId = 1;

  // One JSON-RPC message posted, and for a request the result of the
  // answer with its id, an object, with the answer's headers.
  const post = async (
    method: string,
    params: unknown,
    request: boolean,
  ): Promise<
    | { result: Record<string, unknown>; headers: Headers; status: number }
    | { error: Failure }
  > => {
    const left = Math.min(
      AGENT_REQUEST_TIMEOUT_MS,
      AGENT_TEST_TIMEOUT_MS - elapsed(),
    );
    if (left <= 0) return { error: 'timeout' };
    const id = request ? nextId++ : undefined;
    let res: Response;
    let text: string | null;
    try {
      res = await fetchFn(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...(session === undefined ? {} : { 'Mcp-Session-Id': session }),
          ...(version === undefined ? {} : { 'MCP-Protocol-Version': version }),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          ...(id === undefined ? {} : { id }),
          method,
          ...(params === undefined ? {} : { params }),
        }),
        redirect: 'manual',
        signal: AbortSignal.timeout(left),
      });
      text = await readCapped(res);
    } catch (error) {
      return { error: failureOf(error) };
    }
    if (text === null || res.status < 200 || res.status > 299) {
      return { error: 'bad_response' };
    }
    if (id === undefined) {
      return { result: {}, headers: res.headers, status: res.status };
    }
    const message = mcpMessageOf(res.headers.get('content-type'), text, id);
    if (!isObject(message) || message.error !== undefined) {
      return { error: 'bad_response' };
    }
    const result = message.result;
    if (!isObject(result)) return { error: 'bad_response' };
    return { result, headers: res.headers, status: res.status };
  };

  const fail = (error: Failure): ServiceReply => ({
    error,
    latencyMs: elapsed(),
  });
  const init = await post(
    'initialize',
    {
      protocolVersion: EC_MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'sealkeeper', version: VERSION },
    },
    true,
  );
  if ('error' in init) return fail(init.error);
  const answered = init.result.protocolVersion;
  const given = init.headers.get('mcp-session-id');
  if (
    typeof answered !== 'string' ||
    !TOKEN.test(answered) ||
    (given !== null && !TOKEN.test(given))
  ) {
    return fail('bad_response');
  }
  version = answered;
  session = given ?? undefined;
  const ready = await post('notifications/initialized', undefined, false);
  if ('error' in ready) return fail(ready.error);
  const called = await post(
    'tools/call',
    { name: tool, arguments: args },
    true,
  );
  if ('error' in called) return fail(called.error);
  const read = readMcpToolResult(called.result);
  return {
    answer: read.answer,
    latencyMs: elapsed(),
    status: init.status,
    ...(read.isError ? { isError: true as const } : {}),
  };
}

// The address of path on the origin of base, or null for a path that
// would leave it.
export function pathUrl(base: URL, path: string): URL | null {
  try {
    const url = new URL(path, base.origin);
    return url.origin === base.origin ? url : null;
  } catch {
    return null;
  }
}

/*
 * One path test's request, method to url, a POST with body as JSON and a
 * GET with none, within AGENT_REQUEST_TIMEOUT_MS, and the body that came
 * back as text with its status, whatever the status.
 */
export async function callPath(
  url: URL,
  method: 'GET' | 'POST',
  body: string | undefined,
  deps: AgentDeps = {},
): Promise<ServiceReply> {
  const elapsed = clock(deps);
  const post = method === 'POST';
  let res: Response;
  let text: string | null;
  try {
    res = await (deps.fetch ?? fetch)(url.href, {
      method,
      headers: {
        Accept: 'application/json',
        ...(post ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(post ? { body: body ?? '{}' } : {}),
      redirect: 'manual',
      signal: AbortSignal.timeout(AGENT_REQUEST_TIMEOUT_MS),
    });
    text = await readCapped(res);
  } catch (error) {
    return { error: failureOf(error), latencyMs: elapsed() };
  }
  if (text === null) return { error: 'bad_response', latencyMs: elapsed() };
  return { answer: text, status: res.status, latencyMs: elapsed() };
}
