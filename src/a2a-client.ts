// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
// The A2A client of testbench test. It sends one test's input to an agent as an
// A2A message/send over JSON-RPC, polls the task the agent starts with
// tasks/get until it ends, and reads the answer with the same reader as
// SealKeeper, so both read an answer the same way. It sends the input and
// nothing else, no key and no header but the content type, and follows a
// redirect only to the agent's own origin.
import { randomUUID } from 'node:crypto';
import {
  a2aAnswerText,
  readA2aAnswer,
  type WatchRunnerError,
} from '@sealkeeper/schema';

// How long one request to the agent may take, how long one test may take
// with its polls, how often a task still running is polled, the largest
// answer read, and the redirects followed on the agent's own origin.
export const AGENT_REQUEST_TIMEOUT_MS = 30_000;
export const AGENT_TEST_TIMEOUT_MS = 60_000;
export const AGENT_POLL_EVERY_MS = 2_000;
export const AGENT_ANSWER_MAX_BYTES = 1024 * 1024;
const AGENT_REDIRECTS_MAX = 3;

export type AgentInput = { kind: 'text' | 'json'; value: string };

// The agent's answer as text with the status of the answer it read, or
// why there is none, and how long it took.
export type AgentReply =
  | { answer: string; latencyMs: number; status: number }
  | { error: Exclude<WatchRunnerError, 'not_run'>; latencyMs: number };

export type AgentDeps = {
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

type Got =
  | { json: unknown; status: number }
  | { error: Exclude<WatchRunnerError, 'not_run'> };

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

// Why a request or the read of its body failed. The request's time ran
// out, else the agent could not be reached. The MCP and path calls of
// testbench test (service-client.ts) read failures the same way.
export function failureOf(error: unknown): 'timeout' | 'unreachable' {
  const name = (error as Error | undefined)?.name;
  return name === 'TimeoutError' || name === 'AbortError'
    ? 'timeout'
    : 'unreachable';
}

// A redirect's address against the address it came from, or null.
function urlOf(location: string | null, base: URL): URL | null {
  if (location === null) return null;
  try {
    return new URL(location, base);
  } catch {
    return null;
  }
}

// The part a test's input goes as, a JSON input as a data part when it is
// a JSON object, any other input as a text part.
function partOf(input: AgentInput): Record<string, unknown> {
  if (input.kind === 'json') {
    try {
      const data: unknown = JSON.parse(input.value);
      if (isObject(data)) return { kind: 'data', data };
    } catch {
      // Not JSON, so it goes as text.
    }
  }
  return { kind: 'text', text: input.value };
}

// The body of an answer, at most max bytes, or null past it.
export async function readCapped(
  res: Response,
  max = AGENT_ANSWER_MAX_BYTES,
): Promise<string | null> {
  if (res.body === null) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

// One JSON-RPC request to the agent, its parsed answer and status or why
// there is none. A 307 or 308 to the same origin is followed, any other
// redirect is no answer.
async function rpc(
  url: string,
  method: string,
  params: unknown,
  timeoutMs: number,
  deps: AgentDeps,
): Promise<Got> {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: randomUUID(),
    method,
    params,
  });
  const fetchFn = deps.fetch ?? fetch;
  let target = new URL(url);
  for (let hop = 0; ; hop++) {
    let res: Response;
    try {
      res = await fetchFn(target.href, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      return { error: failureOf(error) };
    }
    if (res.status >= 300 && res.status < 400) {
      const next = urlOf(res.headers.get('Location'), target);
      if (
        (res.status !== 307 && res.status !== 308) ||
        next === null ||
        next.origin !== target.origin ||
        hop >= AGENT_REDIRECTS_MAX
      ) {
        return { error: 'bad_response' };
      }
      target = next;
      continue;
    }
    let text: string | null;
    try {
      text = await readCapped(res);
    } catch (error) {
      return { error: failureOf(error) };
    }
    if (text === null || res.status < 200 || res.status > 299) {
      return { error: 'bad_response' };
    }
    try {
      const json: unknown = JSON.parse(text);
      if (!isObject(json) || json.error !== undefined) {
        return { error: 'bad_response' };
      }
      return { json: json.result, status: res.status };
    } catch {
      return { error: 'bad_response' };
    }
  }
}

/*
 * One test's input sent to the agent at url, and its answer as text, the
 * text and data parts in order, with the status of the send or the poll
 * that held it. A task still submitted or working is polled every
 * AGENT_POLL_EVERY_MS until AGENT_TEST_TIMEOUT_MS after the send.
 * latencyMs runs from the send to the answer.
 */
export async function askAgent(
  url: string,
  input: AgentInput,
  deps: AgentDeps = {},
): Promise<AgentReply> {
  const now = deps.now ?? Date.now;
  const sleep =
    deps.sleep ??
    ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const start = now();
  const elapsed = () => Math.max(0, Math.round(now() - start));
  const left = () =>
    Math.min(AGENT_REQUEST_TIMEOUT_MS, AGENT_TEST_TIMEOUT_MS - elapsed());
  const message = {
    kind: 'message',
    messageId: randomUUID(),
    role: 'user',
    parts: [partOf(input)],
  };
  let got = await rpc(url, 'message/send', { message }, left(), deps);
  for (;;) {
    if ('error' in got) return { error: got.error, latencyMs: elapsed() };
    const read = readA2aAnswer(got.json);
    if (read.kind === 'answer') {
      return {
        answer: a2aAnswerText(read.parts),
        latencyMs: elapsed(),
        status: got.status,
      };
    }
    if (read.kind === 'ended') {
      return { error: 'no_answer', latencyMs: elapsed() };
    }
    if (read.kind === 'invalid') {
      return { error: 'bad_response', latencyMs: elapsed() };
    }
    if (left() <= AGENT_POLL_EVERY_MS) {
      return { error: 'timeout', latencyMs: elapsed() };
    }
    await sleep(AGENT_POLL_EVERY_MS);
    got = await rpc(url, 'tasks/get', { id: read.taskId }, left(), deps);
  }
}
