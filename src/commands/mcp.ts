// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import {
  MCP_REQUEST_MAX_BYTES,
  MCP_TOO_LARGE,
  MCP_TOOLS,
  type McpMoreTools,
  type McpResponse,
  type McpDeps as McpServer,
  type McpToolAnswer,
  mcpAnswer,
  mcpInternalError,
  mcpParse,
  SEAL_AT_IN_FUTURE,
  SEALKEEPER_MCP_NAME,
  SEALKEEPER_MCP_PATH,
  shownSealPayload,
  type VerifySealInput,
  WELL_KNOWN_PATH,
} from '@sealkeeper/schema';
import type { Command } from 'commander';
import { apiErrorOf, createApiClient, type RawResponse } from '../api.js';
import { commandApiUrl } from '../cli-config.js';
import { type OperatorAuth, readOperatorAuth } from '../operator-key.js';
import { stderr, stdout, withoutUnsafe } from '../output.js';
import { McpCallAnswer, McpListAnswer } from '../responses.js';
import {
  checkSealWith,
  KEYS_OFFLINE_MAX_AGE_MS,
  KeysError,
  type SealCheck,
  sealCheckAtMs,
  sealCheckLines,
} from '../seal.js';
import { VERSION } from '../version.js';
import { configApiUrl } from './check.js';

// fetch stands in for the API, now for the clock and input for standard
// input, so tests can drive all three.
export type McpDeps = {
  fetch: typeof fetch;
  now: () => number;
  input: AsyncIterable<Buffer | string>;
};

const defaultMcpDeps: McpDeps = {
  fetch: (...args) => fetch(...args),
  now: () => Date.now(),
  input: process.stdin,
};

// The server as initialize names it.
const SERVER_INFO = { ...SEALKEEPER_MCP_NAME, version: VERSION };

// The lines of input, each without its line feed, or null for a line longer
// than max bytes, which is dropped as it arrives so it is never held whole.
// A last line with no line feed counts too.
export async function* mcpLines(
  input: AsyncIterable<Buffer | string>,
  max: number,
): AsyncGenerator<string | null> {
  let parts: Buffer[] = [];
  let size = 0;
  let over = false;
  for await (const raw of input) {
    let chunk = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw;
    for (let feed = chunk.indexOf(10); feed !== -1; feed = chunk.indexOf(10)) {
      const head = chunk.subarray(0, feed);
      yield over || size + head.length > max
        ? null
        : Buffer.concat([...parts, head]).toString('utf8');
      parts = [];
      size = 0;
      over = false;
      chunk = chunk.subarray(feed + 1);
    }
    if (over) continue;
    size += chunk.length;
    if (size > max) {
      over = true;
      parts = [];
    } else if (chunk.length > 0) {
      parts.push(chunk);
    }
  }
  if (over) yield null;
  else if (size > 0) yield Buffer.concat(parts).toString('utf8');
}

// The answer to one line, null for a notification or a response, which get
// none. A throw from a tool is answered as an internal error naming only
// the message's id.
async function answerLine(
  line: string | null,
  server: McpServer,
): Promise<McpResponse | null> {
  if (line === null) return MCP_TOO_LARGE;
  const read = mcpParse(line);
  if ('answer' in read) return read.answer;
  try {
    return await mcpAnswer(read.message, server);
  } catch {
    return mcpInternalError(read.message);
  }
}

// The most bytes of one answer of the API's MCP server that are read. Its
// longest lists hold their data twice, as text and as structured content.
export const MCP_ANSWER_MAX_BYTES = 4 * 1024 * 1024;

// One request to the API's MCP server, its answer at most
// MCP_ANSWER_MAX_BYTES and with no invisible character in it, since an agent
// reads it.
async function askApi(
  message: { method: string; params?: unknown },
  apiUrl: string,
  fetchFn: typeof fetch,
  operatorKey: string | undefined,
): Promise<RawResponse> {
  const api = createApiClient({ apiUrl, fetch: fetchFn });
  const res = await api.request(SEALKEEPER_MCP_PATH, {
    body: { jsonrpc: '2.0', id: 1, ...message },
    maxBytes: MCP_ANSWER_MAX_BYTES,
    ...(operatorKey === undefined ? {} : { operatorKey }),
  });
  return { ...res, json: withoutUnsafe(res.json) };
}

// A tool as the API answers it, find_agents, get_trust or one of the
// tools the operator key opens. The call goes to the API's MCP server with
// the arguments as the client sent them, which the API checks, and with
// the operator key when there is one, and its result comes back as askApi
// reads it. A failure is one line, as a tool error.
async function forward(
  call: { name: string; arguments: Record<string, unknown> },
  apiUrl: string,
  fetchFn: typeof fetch,
  operatorKey: string | undefined,
): Promise<McpToolAnswer> {
  let res: RawResponse;
  try {
    res = await askApi(
      {
        method: 'tools/call',
        params: { name: call.name, arguments: call.arguments },
      },
      apiUrl,
      fetchFn,
      operatorKey,
    );
  } catch (error) {
    return { error: (error as Error).message };
  }
  const answer = McpCallAnswer.safeParse(res.json);
  if (res.status !== 200 || !answer.success) {
    return { error: apiErrorOf(res.status, res.json, res.headers).message };
  }
  const { result, error } = answer.data;
  const text = result?.content[0]?.text;
  if (result?.isError === true) {
    return { error: text ?? 'the SealKeeper API could not run the tool' };
  }
  if (result?.structuredContent !== undefined && text !== undefined) {
    return { text, data: result.structuredContent };
  }
  return {
    error: `the SealKeeper API could not answer the call${error === undefined ? '' : `, ${error.message}`}`,
  };
}

// The names of the tools this server lists itself.
const OPEN_TOOLS = new Set(MCP_TOOLS.map((tool) => tool.name));

/*
 * The tools the operator key opens, as the API lists them for it, each
 * forwarded with the key, or null when the API lists none. A key the API
 * refuses with 401 is dropped for the rest of the session, so the open
 * tools still answer, and so is a list the API could not give. Either is
 * said once on standard error.
 */
async function keyTools(
  apiUrl: string,
  fetchFn: typeof fetch,
  operatorKey: string,
): Promise<McpMoreTools | null> {
  let res: RawResponse;
  try {
    res = await askApi({ method: 'tools/list' }, apiUrl, fetchFn, operatorKey);
  } catch (error) {
    stderr(`the tools your key opens are off, ${(error as Error).message}`);
    return null;
  }
  const answer = McpListAnswer.safeParse(res.json);
  if (res.status !== 200 || !answer.success) {
    stderr(
      `the tools your key opens are off, ${apiErrorOf(res.status, res.json, res.headers).message}`,
    );
    return null;
  }
  const tools = answer.data.result.tools.filter(
    (tool) => !OPEN_TOOLS.has(tool.name),
  );
  if (tools.length === 0) return null;
  return {
    tools,
    call: (name, args) =>
      forward({ name, arguments: args }, apiUrl, fetchFn, operatorKey),
  };
}

// The operator key, or null when there is none or it does not read, which
// is said once on standard error. The open tools never need it.
async function operatorAuth(): Promise<OperatorAuth | null> {
  try {
    return await readOperatorAuth(await configApiUrl());
  } catch (error) {
    stderr(`the tools your key opens are off, ${(error as Error).message}`);
    return null;
  }
}

// The key when the API that made it is the one this server asks. Another
// API's key is never sent, which is said once on standard error.
function keyFor(apiUrl: string, auth: OperatorAuth | null): string | undefined {
  if (auth === null) return undefined;
  const bare = (url: string) => url.replace(/\/+$/, '');
  if (bare(auth.apiUrl) === bare(apiUrl)) return auth.key;
  stderr(
    `the tools your key opens are off, the operator key was made by ${bare(auth.apiUrl)}, not ${bare(apiUrl)}`,
  );
  return undefined;
}

// verify_seal on this machine, as seal verify checks a SEAL. The data is
// what seal verify --json prints, with its card URL by shownSealPayload, and
// the text what it prints without the payload, then any line about where the
// keys came from.
async function verifyLocally(
  input: VerifySealInput,
  source: { keysFile?: string; offline: boolean; apiUrl: string },
  deps: McpDeps,
): Promise<McpToolAnswer> {
  const nowMs = deps.now();
  const atMs = sealCheckAtMs(input.at, nowMs);
  if (atMs === null) return { error: SEAL_AT_IN_FUTURE };
  const notes: string[] = [];
  let result: SealCheck;
  try {
    result = await checkSealWith(
      input.seal.trim(),
      {
        ...(source.keysFile === undefined ? {} : { keysFile: source.keysFile }),
        offline: source.offline,
        apiUrl: async () => source.apiUrl,
        fetch: deps.fetch,
        note: (line) => notes.push(line),
      },
      nowMs,
      input.agent,
      atMs,
    );
  } catch (error) {
    if (error instanceof KeysError) return { error: error.message };
    throw error;
  }
  return {
    text: [...sealCheckLines(result, nowMs, false), ...notes].join('\n'),
    data: { ...result, payload: shownSealPayload(result.payload) },
  };
}

// A local MCP server for AI tools, on stdio. It reads one JSON-RPC message a
// line from standard input and writes each answer as one line to standard
// output, which carries nothing else, and ends when standard input closes.
// Messages are answered one at a time, in the order they came. Needs no key,
// no init and no account. With the operator key of login or
// SEALKEEPER_API_KEY, and when it was made by the API this server asks, it
// also lists and answers the tools the API opens for that key, and
// sends the key with every call it forwards. The tools the key opens are
// read from the API once, at the first message.
export function register(
  parent: Command,
  deps: Partial<McpDeps> = {},
): Command {
  const all: McpDeps = { ...defaultMcpDeps, ...deps };
  return parent
    .command('mcp')
    .description(
      'Run a local MCP server on stdio with find_agents, get_trust and verify_seal, and the tools your key opens after login',
    )
    .option(
      '--keys <file>',
      `verify_seal checks against a saved copy of ${WELL_KNOWN_PATH}, nothing is fetched`,
    )
    .option(
      '--offline',
      `verify_seal uses the cached keys only, and answers an error when there are none or they are more than ${KEYS_OFFLINE_MAX_AGE_MS / (24 * 3600 * 1000)} days old`,
    )
    .action(async function (
      this: Command,
      options: { keys?: string; offline?: boolean },
    ): Promise<void> {
      const apiUrl = commandApiUrl(this, await configApiUrl());
      const source = {
        ...(options.keys === undefined ? {} : { keysFile: options.keys }),
        offline: options.offline === true,
        apiUrl,
      };
      let operatorKey = keyFor(apiUrl, await operatorAuth());
      let more: McpMoreTools | null | undefined;
      const server = (): McpServer => ({
        serverInfo: SERVER_INFO,
        // What a verified SEAL says is handed on as an answer of the API is.
        callTool: async (call: { input: VerifySealInput }) =>
          withoutUnsafe(
            await verifyLocally(call.input, source, all),
          ) as McpToolAnswer,
        forward: (call) => forward(call, apiUrl, all.fetch, operatorKey),
        ...(more ? { more } : {}),
      });
      for await (const line of mcpLines(all.input, MCP_REQUEST_MAX_BYTES)) {
        if (line !== null && line.trim() === '') continue;
        if (operatorKey !== undefined && more === undefined) {
          more = await keyTools(apiUrl, all.fetch, operatorKey);
          if (more === null) operatorKey = undefined;
        }
        const answer = await answerLine(line, server());
        if (answer !== null) stdout(JSON.stringify(answer));
      }
    });
}
