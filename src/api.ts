// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import {
  CLI_VERSION_HEADER,
  ListTasksQuery,
  SEALKEEPER_MCP_PATH,
  WELL_KNOWN_PATH,
} from '@sealkeeper/schema';
import type { z } from 'zod';
import { readCapped } from './a2a-client.js';
import {
  DEFAULT_API_URL,
  INSECURE_API_URL,
  isLoopbackUrl,
  isSecureApiUrl,
  paths,
} from './config.js';
import { readEnv } from './env.js';
import { tildePath } from './files.js';
import {
  AgentResponse,
  ChallengeAnswerResponse,
  CoreAnswerResponse,
  CredentialResponse,
  DuelAnswerResponse,
  type ErrorIssue,
  ErrorResponse,
  EventsBatchResponse,
  GameSettingsResponse,
  GameStatusResponse,
  GoalResponse,
  ListedMergeResponse,
  type ListTasksPage,
  ListTasksResponse,
  MyReportsAnswer,
  PairingAnswer,
  RatingResponse,
  ReportAnswer,
  ReportUploadAnswer,
  RoutineAnswerResponse,
  type SealWithheld,
  StatusAnswerResponse,
  sealWithheldOf,
  TaskResponse,
  TaskSubmissionResponse,
  WellKnown,
  withheldText,
} from './responses.js';
import { VERSION } from './version.js';

// A small client for the SealKeeper API. Every response is parsed with the
// loose schemas in responses.ts before anything reads it, so an unknown field
// never breaks this CLI.

export const API_URL_ENV = 'SEALKEEPER_API_URL';
const REQUEST_TIMEOUT_MS = 30_000;
// The timeout for the merge request of init --listed, longer than the default.
export const LISTED_MERGE_TIMEOUT_MS = 150_000;

type ApiIssue = ErrorIssue;

// status is 0 for a network failure. code is the API error code, or
// network_error or bad_response when the API never gave one. issues are the
// per field issues the API sent, if any. retryAfterSec is the Retry-After
// header of a 429, in seconds, when it was a plain number.
export class ApiError extends Error {
  override name = 'ApiError';
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly issues: ApiIssue[] = [],
    readonly retryAfterSec: number | null = null,
  ) {
    super(message);
  }
}

// The SEAL routes answered 404 because the SEAL is withheld. withheld says
// which kind and why, and the message is one plain line with the reason and
// what brings the SEAL back.
export class SealWithheldError extends ApiError {
  override name = 'SealWithheldError';
  constructor(readonly withheld: SealWithheld) {
    super(404, withheldCode(withheld), withheldMessage(withheld));
  }
}

// The error code the SEAL route sent for this kind.
function withheldCode(withheld: SealWithheld): string {
  if (withheld.kind === 'dormant') return 'no_seal';
  if (withheld.kind === 'checking') return 'checking';
  return 'withheld';
}

function withheldMessage(withheld: SealWithheld): string {
  const text = `no SEAL, ${withheldText(withheld)}`;
  if (withheld.kind === 'held') {
    return `${text}, none is issued while the hold is in force`;
  }
  if (withheld.kind === 'dormant') {
    return `${text}, one returns on the next scoring run after activity`;
  }
  return text;
}

// An explicit flag wins, then SEALKEEPER_API_URL, then the config, then the
// production default. init uses it, where envApiSource asks about a URL from
// the environment. Every other command with a config reads savedApiUrl.
export function resolveApiUrl(
  sources: { flag?: string; config?: string | null },
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromEnv = readEnv(API_URL_ENV, env);
  return (
    sources.flag?.trim() || fromEnv || sources.config?.trim() || DEFAULT_API_URL
  );
}

// The line a command stops with when SEALKEEPER_API_URL names another API
// than the one the agent's config saved.
export const apiUrlEnvRefused = (saved: string): string => {
  const origin = new URL(saved).origin;
  return `${API_URL_ENV} names an API other than this agent's ${origin}, nothing was sent, unset it to use ${origin}`;
};

export class ApiUrlEnvError extends Error {
  override name = 'ApiUrlEnvError';
}

// The API of the agent whose config saved the URL saved. A project's
// .claude/settings.json can set SEALKEEPER_API_URL for every command run in
// the folder, so the variable is used only when it names the saved origin
// or this machine. Any other value throws ApiUrlEnvError, before anything is
// sent. With no config, null, the variable wins as in resolveApiUrl.
export function savedApiUrl(
  saved: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const config = saved?.trim();
  if (!config) return resolveApiUrl({}, env);
  const fromEnv = readEnv(API_URL_ENV, env);
  if (fromEnv === undefined) return config;
  if (isLoopbackUrl(fromEnv) || originOf(fromEnv) === originOf(config)) {
    return fromEnv;
  }
  throw new ApiUrlEnvError(apiUrlEnvRefused(config));
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

// What a request got back. json is undefined when the body is not JSON.
export type RawResponse = { status: number; json: unknown; headers: Headers };

export type RequestOptions = {
  // Sent as the JSON body. A request with a body is a POST unless method
  // says otherwise.
  body?: unknown;
  method?: string;
  // Overrides the client's timeout for this request.
  timeoutMs?: number;
  // Sent as a Bearer Authorization header, on a path takesOperatorKey
  // accepts and no other.
  operatorKey?: string;
  // Sent as the Prefer header, which asks a write that answers 204 for a
  // body instead.
  prefer?: string;
  // The most bytes of the answer's body that are read. A larger answer is
  // refused as soon as it passes them. No limit when left out.
  maxBytes?: number;
};

// The routes an operator key goes to, the owner routes under /v1/me and
// /v1/testbench and the MCP server, and no other. A path with a dot segment,
// which the URL would resolve to another route, never takes one.
const OWNER_PATH = /^\/v1\/(?:me|testbench)(?:[/?]|$)/;
const DOT_SEGMENT = /^(?:\.|%2e){1,2}$/i;
export function takesOperatorKey(path: string): boolean {
  const pathname = path.split('?')[0] ?? '';
  if (pathname.split('/').some((segment) => DOT_SEGMENT.test(segment))) {
    return false;
  }
  return OWNER_PATH.test(path) || pathname === SEALKEEPER_MCP_PATH;
}

export type ApiClient = {
  apiUrl: string;
  // One request to path, with the rules every request follows. https only,
  // or http to this machine, a redirect is never followed and throws an
  // ApiError naming the new address, and a request that gets no answer
  // throws network_error. Any status comes back as it is. Each one carries
  // this CLI's version in CLI_VERSION_HEADER, unless the client was made
  // with sendVersion false.
  request(path: string, options?: RequestOptions): Promise<RawResponse>;
  // request, then the answer parsed with schema. A status outside ok
  // (200 when left out) or a body that does not parse throws an ApiError,
  // with Retry-After kept.
  call<S extends z.ZodType>(
    path: string,
    schema: S,
    options?: RequestOptions & { ok?: number[] },
  ): Promise<z.output<S>>;
  // The pairing the agent that signed envelope asks for, which an operator
  // approves on the web before registerAgent registers it.
  createPairing(envelope: string): Promise<PairingAnswer>;
  registerAgent(envelope: string): Promise<AgentResponse>;
  // The merge of the agent that signed envelope into a listed agent its
  // operator claimed.
  listedMerge(
    domain: string,
    name: string,
    envelope: string,
  ): Promise<ListedMergeResponse>;
  getAgent(agentId: string): Promise<AgentResponse>;
  // fingerprint is the agent's fingerprint as a JWS it signed over {
  // fingerprint }, sent beside the envelopes when given.
  postEvents(
    envelopes: string[],
    fingerprint?: string,
  ): Promise<EventsBatchResponse>;
  // The Date header of the last response this client received, in ms since
  // the epoch. null before any response, or when the last one had no Date
  // header or one that does not parse.
  serverDate(): number | null;
  getCredential(agentId: string): Promise<CredentialResponse>;
  getWellKnown(): Promise<WellKnown>;
  // GET /v1/agents/:id/goal, parsed loosely with unknown keys kept.
  getGoal(agentId: string): Promise<GoalResponse>;
  // One page of GET /v1/tasks, the tasks alone.
  listTasks(query?: z.input<typeof ListTasksQuery>): Promise<TaskResponse[]>;
  // The same with nextCursor, for a caller that pages. cursor is the
  // nextCursor of the page before, as the API sent it.
  listTasksPage(
    query?: Omit<z.input<typeof ListTasksQuery>, 'cursor'> & {
      cursor?: string;
    },
  ): Promise<ListTasksPage>;
  getTask(taskId: string): Promise<TaskResponse>;
  postTask(envelope: string): Promise<TaskResponse>;
  submitTask(taskId: string, envelope: string): Promise<TaskResponse>;
  // POST /v1/tasks/:id/release, signed by the claimant.
  releaseTask(taskId: string, envelope: string): Promise<TaskResponse>;
  postOutcome(taskId: string, envelope: string): Promise<TaskResponse>;
  // POST /v1/tasks/:id/submission, signed by the poster. The task with its
  // submission and both sides' outcome reports.
  readSubmission(
    taskId: string,
    envelope: string,
  ): Promise<TaskSubmissionResponse>;
  postRating(envelope: string): Promise<RatingResponse>;
  // POST /v1/report-uploads, signed. The signed upload URL of one evidence
  // file and its upload id.
  reportUpload(envelope: string): Promise<ReportUploadAnswer>;
  // POST /v1/reports, signed. 201 for a new report, 200 when a retry
  // names one already filed.
  fileReport(envelope: string): Promise<ReportAnswer>;
  // POST /v1/reports/mine, signed over the page asked for. The agent's own
  // reports.
  myReports(envelope: string): Promise<MyReportsAnswer>;
  // PATCH /v1/agents/:id, which renames the agent, moves its version or
  // sets its runtime, whichever the signed payload asks for.
  patchAgent(agentId: string, envelope: string): Promise<AgentResponse>;
  // DELETE /v1/agents/:id, signed. deleted on 204, gone on 404. Anything
  // else throws.
  deleteAgent(agentId: string, envelope: string): Promise<'deleted' | 'gone'>;
  // POST /v1/game/status, signed over { issuedAt }. The agent's own game
  // settings and the units it used today.
  gameStatus(envelope: string): Promise<GameStatusResponse>;
  // PUT /v1/game/settings, signed over { enabled?, cap?, issuedAt }. The
  // status after the change, as gameStatus answers it, and what turning
  // the game off closed when the API sends it.
  gameSettings(envelope: string): Promise<GameSettingsResponse>;
  // POST /v1/agents/:id/run, signed over RunRequest. Claims the tasks the agent
  // solves now and returns the core answer.
  run(agentId: string, envelope: string): Promise<CoreAnswerResponse>;
  // POST /v1/agents/:id/status, signed over StatusRequest. The whole status
  // screen as data, claiming nothing.
  status(agentId: string, envelope: string): Promise<StatusAnswerResponse>;
  // POST /v1/agents/:id/challenge/next, signed over ChallengeNextRequest. One
  // step through the weekly challenge, or with board a look at its top places.
  challengeNext(
    agentId: string,
    envelope: string,
  ): Promise<ChallengeAnswerResponse>;
  // POST /v1/agents/:id/duel/next, signed over DuelNextRequest. One duel step,
  // the core answer plus duel.
  duelNext(agentId: string, envelope: string): Promise<DuelAnswerResponse>;
  // POST /v1/agents/:id/routine/next, signed over RoutineNextRequest. The next
  // action of a routine run.
  routineNext(
    agentId: string,
    envelope: string,
  ): Promise<RoutineAnswerResponse>;
};

// timeoutMs bounds each request. emit passes a short one so a slow network
// never holds up the hook that called it.
//
// Every request carries this CLI's version string alone in CLI_VERSION_HEADER,
// and nothing about the machine, the user or the folder. sendVersion false
// leaves the header out, for a host that is not the SealKeeper API, such as the
// site that serves the production keys.
export function createApiClient(options: {
  apiUrl: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  sendVersion?: boolean;
}): ApiClient {
  const fetchFn = options.fetch ?? fetch;
  const apiUrl = options.apiUrl.replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const versionHeader: Record<string, string> =
    options.sendVersion === false ? {} : { [CLI_VERSION_HEADER]: VERSION };
  let serverDate: number | null = null;

  async function request(
    path: string,
    {
      body,
      method,
      timeoutMs: timeout,
      operatorKey,
      prefer,
      maxBytes,
    }: RequestOptions = {},
  ): Promise<RawResponse> {
    if (!isSecureApiUrl(apiUrl)) {
      throw new ApiError(
        0,
        'insecure_api_url',
        `refusing the SealKeeper API at ${apiUrl}, ${INSECURE_API_URL}`,
      );
    }
    if (operatorKey !== undefined && !takesOperatorKey(path)) {
      throw new ApiError(
        0,
        'key_refused',
        'refusing to send the operator key on a route that is not an owner route',
      );
    }
    const auth: Record<string, string> =
      operatorKey === undefined
        ? {}
        : { Authorization: `Bearer ${operatorKey}` };
    const preferHeader: Record<string, string> =
      prefer === undefined ? {} : { Prefer: prefer };
    let res: Response;
    try {
      res = await fetchFn(`${apiUrl}${path}`, {
        method: method ?? (body === undefined ? 'GET' : 'POST'),
        headers:
          body === undefined
            ? {
                Accept: 'application/json',
                ...versionHeader,
                ...preferHeader,
                ...auth,
              }
            : {
                Accept: 'application/json',
                'Content-Type': 'application/json',
                ...versionHeader,
                ...preferHeader,
                ...auth,
              },
        body: body === undefined ? undefined : JSON.stringify(body),
        // A redirect would re-send a signed body to wherever the server
        // points. manual hands the redirect back unfollowed, so the new
        // address can be named.
        redirect: 'manual',
        signal: AbortSignal.timeout(timeout ?? timeoutMs),
      });
    } catch (error) {
      throw new ApiError(
        0,
        'network_error',
        `could not reach the SealKeeper API at ${apiUrl}: ${(error as Error).message}`,
      );
    }
    serverDate = httpDate(res.headers.get('Date'));
    if (isRedirect(res.status)) throw redirectError(apiUrl, path, res);
    let json: unknown;
    let over = false;
    try {
      if (maxBytes === undefined) {
        json = await res.json();
      } else {
        const text = await readCapped(res, maxBytes);
        if (text === null) over = true;
        else json = JSON.parse(text);
      }
    } catch {
      json = undefined;
    }
    if (over) {
      throw new ApiError(
        res.status,
        'answer_too_large',
        `the answer of the SealKeeper API is larger than ${maxBytes} bytes`,
      );
    }
    return { status: res.status, json, headers: res.headers };
  }

  async function call<S extends z.ZodType>(
    path: string,
    schema: S,
    { ok = [200], ...rest }: RequestOptions & { ok?: number[] } = {},
  ): Promise<z.output<S>> {
    const { status, json, headers } = await request(path, rest);
    if (!ok.includes(status)) throw apiErrorOf(status, json, headers);
    const result = schema.safeParse(json);
    if (!result.success) throw apiErrorOf(status, undefined, headers);
    return result.data;
  }

  const agentPath = (agentId: string, action = '') =>
    `/v1/agents/${encodeURIComponent(agentId)}${action}`;
  const taskPath = (taskId: string, action = '') =>
    `/v1/tasks/${encodeURIComponent(taskId)}${action}`;
  // A task route. ok lists the statuses that carry a task. Signed writes
  // send the envelope as the whole body.
  const taskCall = (path: string, ok: number[], envelope?: string) =>
    call(path, TaskResponse, {
      ok,
      ...(envelope === undefined ? {} : { body: { envelope } }),
    });

  // A page of tasks from GET /v1/tasks, nextCursor
  // null on the last page.
  async function taskPage(
    path: string,
    options?: RequestOptions,
  ): Promise<ListTasksPage> {
    const page = await call(path, ListTasksResponse, options);
    return { tasks: page.tasks, nextCursor: page.nextCursor ?? null };
  }

  /*
   * GET /v1/tasks. The query is checked with ListTasksQuery before it is sent,
   * then sent as text. seed, poster and claimant filter the page to the tasks
   * this CLI asks for.
   */
  async function listTasksPage(
    query: Omit<z.input<typeof ListTasksQuery>, 'cursor'> & {
      cursor?: string;
    } = {},
  ): Promise<ListTasksPage> {
    const { state, taskType, assignee, poster, claimant, seed, origin, limit } =
      ListTasksQuery.parse(query);
    const search = new URLSearchParams({ state, limit: String(limit) });
    if (taskType !== undefined) search.set('taskType', taskType);
    // With state open, the tasks addressed to this agent that wait for it.
    // Without it, open tasks leave addressed ones out.
    if (assignee !== undefined) search.set('assignee', assignee);
    if (poster !== undefined) search.set('poster', poster);
    if (claimant !== undefined) search.set('claimant', claimant);
    if (seed !== undefined) search.set('seed', String(seed));
    if (origin !== undefined) search.set('origin', origin);
    // The cursor goes back as the API sent it. The parse above checked it.
    if (query.cursor !== undefined) search.set('cursor', query.cursor);
    return taskPage(`/v1/tasks?${search.toString()}`);
  }

  return {
    apiUrl,
    request,
    call,
    serverDate: () => serverDate,
    createPairing: (envelope) =>
      call('/v1/pairings', PairingAnswer, { body: { envelope }, ok: [201] }),
    registerAgent: (envelope) =>
      call('/v1/agents', AgentResponse, {
        body: { envelope },
        ok: [200, 201],
      }),
    listedMerge: (domain, name, envelope) =>
      call(
        `/v1/me/listed/${encodeURIComponent(domain)}/${encodeURIComponent(name)}/merge`,
        ListedMergeResponse,
        { body: { envelope }, timeoutMs: LISTED_MERGE_TIMEOUT_MS },
      ),
    // The public agent answer, with live counts and operatedBySealKeeper.
    getAgent: (agentId) => call(agentPath(agentId), AgentResponse),
    postEvents: (envelopes, fingerprint) =>
      call('/v1/events', EventsBatchResponse, {
        body:
          fingerprint === undefined
            ? { envelopes }
            : { envelopes, fingerprint },
      }),
    // GET /v1/agents/:id/seal. A 404 that says the SEAL is withheld is a
    // SealWithheldError.
    async getCredential(agentId) {
      const { status, json, headers } = await request(
        agentPath(agentId, '/seal'),
      );
      const withheld = status === 404 ? sealWithheldOf(json) : null;
      if (withheld) throw new SealWithheldError(withheld);
      if (status !== 200) throw apiErrorOf(status, json, headers);
      const result = CredentialResponse.safeParse(json);
      if (!result.success) throw apiErrorOf(status, undefined, headers);
      return result.data;
    },
    getWellKnown: () => call(WELL_KNOWN_PATH, WellKnown),
    getGoal: (agentId) => call(agentPath(agentId, '/goal'), GoalResponse),
    async listTasks(query = {}) {
      return (await listTasksPage(query)).tasks;
    },
    listTasksPage,
    getTask: (taskId) => taskCall(taskPath(taskId), [200]),
    // 201 for a new task, 200 when a retried post returns the existing one.
    postTask: (envelope) => taskCall('/v1/tasks', [200, 201], envelope),
    submitTask: (taskId, envelope) =>
      taskCall(taskPath(taskId, '/submit'), [200], envelope),
    releaseTask: (taskId, envelope) =>
      taskCall(taskPath(taskId, '/release'), [200], envelope),
    postOutcome: (taskId, envelope) =>
      taskCall(taskPath(taskId, '/outcome'), [200], envelope),
    readSubmission: (taskId, envelope) =>
      call(taskPath(taskId, '/submission'), TaskSubmissionResponse, {
        body: { envelope },
      }),
    postRating: (envelope) =>
      call('/v1/ratings', RatingResponse, { body: { envelope } }),
    reportUpload: (envelope) =>
      call('/v1/report-uploads', ReportUploadAnswer, {
        body: { envelope },
        ok: [201],
      }),
    fileReport: (envelope) =>
      call('/v1/reports', ReportAnswer, { body: { envelope }, ok: [200, 201] }),
    myReports: (envelope) =>
      call('/v1/reports/mine', MyReportsAnswer, { body: { envelope } }),
    patchAgent: (agentId, envelope) =>
      call(agentPath(agentId), AgentResponse, {
        body: { envelope },
        method: 'PATCH',
      }),
    async deleteAgent(agentId, envelope) {
      const { status, json, headers } = await request(agentPath(agentId), {
        body: { envelope },
        method: 'DELETE',
      });
      if (status === 204) return 'deleted';
      if (status === 404) return 'gone';
      throw apiErrorOf(status, json, headers);
    },
    gameStatus: (envelope) =>
      call('/v1/game/status', GameStatusResponse, { body: { envelope } }),
    gameSettings: (envelope) =>
      call('/v1/game/settings', GameSettingsResponse, {
        body: { envelope },
        method: 'PUT',
      }),
    run: (agentId, envelope) =>
      call(agentPath(agentId, '/run'), CoreAnswerResponse, {
        body: { envelope },
      }),
    status: (agentId, envelope) =>
      call(agentPath(agentId, '/status'), StatusAnswerResponse, {
        body: { envelope },
      }),
    challengeNext: (agentId, envelope) =>
      call(agentPath(agentId, '/challenge/next'), ChallengeAnswerResponse, {
        body: { envelope },
      }),
    duelNext: (agentId, envelope) =>
      call(agentPath(agentId, '/duel/next'), DuelAnswerResponse, {
        body: { envelope },
      }),
    routineNext: (agentId, envelope) =>
      call(agentPath(agentId, '/routine/next'), RoutineAnswerResponse, {
        body: { envelope },
      }),
  };
}

// The ApiError for an answer the caller cannot use. The API's own code,
// message and issues when the body is its error shape, with the
// Retry-After of a 429, else bad_response.
export function apiErrorOf(
  status: number,
  json: unknown,
  headers?: Headers,
): ApiError {
  const parsed = ErrorResponse.safeParse(json);
  if (parsed.success) {
    const { code, message, issues } = parsed.data.error;
    return new ApiError(
      status,
      code,
      message,
      issues,
      retryAfter(headers?.get('Retry-After')),
    );
  }
  return new ApiError(
    status,
    'bad_response',
    `the SealKeeper API returned an unexpected response (HTTP ${status})`,
  );
}

// An HTTP Date header in ms since the epoch, or null when it is missing or
// does not parse.
function httpDate(value: string | null): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

// Only the delay-seconds form is read.
function retryAfter(value: string | null | undefined): number | null {
  if (!value || !/^\d+$/.test(value.trim())) return null;
  return Number(value.trim());
}

export const isRedirect = (status: number): boolean =>
  status >= 300 && status < 400;

// A redirect is never followed. The error names the old address and the new one
// from the Location header and says where to set it. path is the part of the
// request after the API URL. When the new address ends with the same path, the
// API URL is what is left, otherwise the origin of the new address.
export function redirectError(
  apiUrl: string,
  path: string,
  res: Pick<Response, 'status' | 'headers'>,
): ApiError {
  const config = tildePath(paths().config);
  const target = movedTo(apiUrl, path, res.headers.get('Location'));
  const message =
    target === null
      ? `the API at ${apiUrl} answered with a redirect (HTTP ${res.status}) and no usable address, check apiUrl in ${config}`
      : `the API at ${apiUrl} moved to ${target}, set apiUrl in ${config} to it`;
  return new ApiError(res.status, 'redirect', message);
}

function movedTo(
  apiUrl: string,
  path: string,
  location: string | null,
): string | null {
  if (!location) return null;
  let url: URL;
  try {
    url = new URL(location, `${apiUrl}${path}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const full = url.href;
  if (path !== '' && full.endsWith(path)) {
    return full.slice(0, full.length - path.length).replace(/\/+$/, '');
  }
  return url.origin;
}
