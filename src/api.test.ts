// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import {
  CLI_VERSION_HEADER,
  CliVersion,
  encodeTasksCursor,
} from '@sealkeeper/schema';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  type ApiClient,
  ApiError,
  ApiUrlEnvError,
  apiUrlEnvRefused,
  createApiClient,
  LISTED_MERGE_TIMEOUT_MS,
  redirectError,
  resolveApiUrl,
  savedApiUrl,
  takesOperatorKey,
} from './api.js';
import { paths } from './config.js';
import { tildePath } from './files.js';
import { VERSION } from './version.js';

const AGENT_ID = 'A'.repeat(43);
const AGENT = {
  id: AGENT_ID,
  name: 'scout',
  version: '0.1.0',
  operator: { login: 'alice' },
  createdAt: '2026-09-23T10:00:00.000Z',
};

function respond(response: Response | (() => never)) {
  return vi.fn(async () =>
    typeof response === 'function' ? response() : response,
  ) as unknown as typeof fetch;
}

describe('resolveApiUrl', () => {
  it('prefers the flag, then the env var, then config, then the default', () => {
    const env = { SEALKEEPER_API_URL: 'http://env' };
    expect(
      resolveApiUrl({ flag: 'http://flag', config: 'http://c' }, env),
    ).toBe('http://flag');
    expect(resolveApiUrl({ config: 'http://c' }, env)).toBe('http://env');
    expect(resolveApiUrl({ config: 'http://c' }, {})).toBe('http://c');
    expect(resolveApiUrl({}, {})).toBe('https://api.sealkeeper.run');
  });
});

describe('savedApiUrl', () => {
  const SAVED = 'https://api.sealkeeper.run';

  it('uses the saved URL when SEALKEEPER_API_URL is unset or empty', () => {
    expect(savedApiUrl(SAVED, {})).toBe(SAVED);
    expect(savedApiUrl(SAVED, { SEALKEEPER_API_URL: ' ' })).toBe(SAVED);
  });

  it('uses SEALKEEPER_API_URL when it names the saved origin or this machine', () => {
    const same = `${SAVED}/`;
    expect(savedApiUrl(SAVED, { SEALKEEPER_API_URL: same })).toBe(same);
    for (const local of [
      'http://localhost:8787',
      'http://127.0.0.1:8787',
      'http://[::1]:8787',
    ]) {
      expect(savedApiUrl(SAVED, { SEALKEEPER_API_URL: local })).toBe(local);
    }
  });

  it('throws the one line naming the saved API for any other value', () => {
    for (const other of [
      'https://api.example.org',
      'http://api.sealkeeper.run',
      'https://api.sealkeeper.run:444',
      'not a url',
    ]) {
      expect(() => savedApiUrl(SAVED, { SEALKEEPER_API_URL: other })).toThrow(
        ApiUrlEnvError,
      );
    }
    expect(() =>
      savedApiUrl(SAVED, { SEALKEEPER_API_URL: 'https://api.example.org' }),
    ).toThrow(apiUrlEnvRefused(SAVED));
    expect(apiUrlEnvRefused(`${SAVED}/`)).toBe(
      "SEALKEEPER_API_URL names an API other than this agent's https://api.sealkeeper.run, nothing was sent, unset it to use https://api.sealkeeper.run",
    );
  });

  it('with no config the variable wins, then the default', () => {
    const env = { SEALKEEPER_API_URL: 'https://api.example.org' };
    expect(savedApiUrl(null, env)).toBe('https://api.example.org');
    expect(savedApiUrl(undefined, {})).toBe(SAVED);
  });
});

describe('createPairing', () => {
  const PAIRING = {
    code: 'ABCD-EFGH',
    url: 'https://sealkeeper.run/pair?code=ABCD-EFGH',
    expiresAt: '2026-10-28T10:10:00.000Z',
    interval: 10,
  };

  it('posts the envelope to /v1/pairings and returns the code, page, expiry and interval', async () => {
    const fetchFn = respond(
      Response.json({ ...PAIRING, later: true }, { status: 201 }),
    );
    const api = createApiClient({ apiUrl: 'https://api.test', fetch: fetchFn });
    // A key this CLI does not know is dropped, never refused.
    expect(await api.createPairing('a.b.c')).toEqual(PAIRING);
    expect(fetchFn).toHaveBeenCalledWith(
      'https://api.test/v1/pairings',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ envelope: 'a.b.c' }),
      }),
    );
  });

  it('throws bad_response for an answer without an interval', async () => {
    const { interval: _, ...rest } = PAIRING;
    const api = createApiClient({
      apiUrl: 'https://api.test',
      fetch: respond(Response.json(rest, { status: 201 })),
    });
    await expect(api.createPairing('a.b.c')).rejects.toMatchObject({
      code: 'bad_response',
    });
  });
});

describe('registerAgent', () => {
  it('posts the envelope to /v1/agents and returns the agent', async () => {
    const fetchFn = respond(Response.json(AGENT, { status: 201 }));
    const api = createApiClient({
      apiUrl: 'https://api.test/',
      fetch: fetchFn,
    });
    expect(await api.registerAgent('a.b.c')).toEqual(AGENT);
    expect(fetchFn).toHaveBeenCalledWith(
      'https://api.test/v1/agents',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ envelope: 'a.b.c' }),
      }),
    );
  });

  it('accepts 200 for an agent that already exists', async () => {
    const api = createApiClient({
      apiUrl: 'https://api.test',
      fetch: respond(Response.json(AGENT, { status: 200 })),
    });
    expect((await api.registerAgent('a.b.c')).id).toBe(AGENT_ID);
  });

  it('throws ApiError with the code and message from the error body', async () => {
    const api = createApiClient({
      apiUrl: 'https://api.test',
      fetch: respond(
        Response.json(
          { error: { code: 'account_too_new', message: 'too new' } },
          { status: 403 },
        ),
      ),
    });
    const error = await api.registerAgent('a.b.c').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 403,
      code: 'account_too_new',
      message: 'too new',
    });
  });

  it('keeps the Retry-After of a 429', async () => {
    const api = createApiClient({
      apiUrl: 'https://api.test',
      fetch: respond(
        Response.json(
          { error: { code: 'rate_limited', message: 'Too many requests' } },
          { status: 429, headers: { 'Retry-After': '42' } },
        ),
      ),
    });
    const error = await api.registerAgent('a.b.c').catch((e: unknown) => e);
    expect(error).toMatchObject({
      status: 429,
      code: 'rate_limited',
      retryAfterSec: 42,
    });
  });

  it('rejects a success body that does not match AgentResponse', async () => {
    const api = createApiClient({
      apiUrl: 'https://api.test',
      fetch: respond(Response.json({ id: 'nope' }, { status: 201 })),
    });
    await expect(api.registerAgent('a.b.c')).rejects.toMatchObject({
      code: 'bad_response',
    });
  });

  it('rejects an error body that does not match ErrorResponse', async () => {
    const api = createApiClient({
      apiUrl: 'https://api.test',
      fetch: respond(new Response('<html>', { status: 502 })),
    });
    await expect(api.registerAgent('a.b.c')).rejects.toMatchObject({
      status: 502,
      code: 'bad_response',
    });
  });

  it('turns a network failure into network_error', async () => {
    const api = createApiClient({
      apiUrl: 'https://api.test',
      fetch: respond(() => {
        throw new TypeError('fetch failed');
      }),
    });
    await expect(api.registerAgent('a.b.c')).rejects.toMatchObject({
      status: 0,
      code: 'network_error',
      message:
        'could not reach the SealKeeper API at https://api.test: fetch failed',
    });
  });
});

describe('postEvents', () => {
  it('posts the envelopes to /v1/events and returns the totals', async () => {
    const fetchFn = respond(Response.json({ accepted: 2, duplicates: 1 }));
    const api = createApiClient({ apiUrl: 'https://api.test', fetch: fetchFn });
    expect(await api.postEvents(['a.b.c', 'd.e.f'])).toEqual({
      accepted: 2,
      duplicates: 1,
    });
    expect(fetchFn).toHaveBeenCalledWith(
      'https://api.test/v1/events',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ envelopes: ['a.b.c', 'd.e.f'] }),
      }),
    );
  });

  it('carries the issues and Retry-After of an error', async () => {
    const issues = [
      { path: ['envelopes', 3], code: 'invalid_signature', message: 'no' },
    ];
    const rejected = createApiClient({
      apiUrl: 'https://api.test',
      fetch: respond(
        Response.json(
          { error: { code: 'invalid_signature', message: 'no', issues } },
          { status: 401 },
        ),
      ),
    });
    const error = await rejected.postEvents(['a.b.c']).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 401, issues, retryAfterSec: null });

    const limited = createApiClient({
      apiUrl: 'https://api.test',
      fetch: respond(
        Response.json(
          { error: { code: 'rate_limited', message: 'slow down' } },
          { status: 429, headers: { 'Retry-After': '7' } },
        ),
      ),
    });
    await expect(limited.postEvents(['a.b.c'])).rejects.toMatchObject({
      status: 429,
      code: 'rate_limited',
      retryAfterSec: 7,
    });
  });

  it('rejects a 200 whose body is not the batch response', async () => {
    const api = createApiClient({
      apiUrl: 'https://api.test',
      fetch: respond(Response.json({ ok: true })),
    });
    await expect(api.postEvents(['a.b.c'])).rejects.toMatchObject({
      code: 'bad_response',
    });
  });
});

describe('serverDate', () => {
  it('is null before any response and the Date of the last one after', async () => {
    const date = 'Sun, 27 Sep 2026 10:00:00 GMT';
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(
          { accepted: 1, duplicates: 0 },
          { headers: { Date: date } },
        ),
      )
      .mockResolvedValueOnce(
        Response.json(
          { error: { code: 'unknown_agent', message: 'no' } },
          { status: 401 },
        ),
      ) as unknown as typeof fetch;
    const api = createApiClient({ apiUrl: 'https://api.test', fetch: fetchFn });
    expect(api.serverDate()).toBeNull();
    await api.postEvents(['a.b.c']);
    expect(api.serverDate()).toBe(Date.parse(date));
    await api.postEvents(['a.b.c']).catch(() => {});
    expect(api.serverDate()).toBeNull();
  });

  it('is null for a Date header that does not parse', async () => {
    const api = createApiClient({
      apiUrl: 'https://api.test',
      fetch: respond(
        Response.json(
          { accepted: 1, duplicates: 0 },
          { headers: { Date: 'yesterday' } },
        ),
      ),
    });
    await api.postEvents(['a.b.c']);
    expect(api.serverDate()).toBeNull();
  });
});

describe('task routes', () => {
  const TASK_ID = '0b9c3a52-5d1e-4a8e-9b1f-2f4c6d8e0a11';
  const TASK = {
    id: TASK_ID,
    posterAgentId: AGENT_ID,
    claimantAgentId: null,
    taskType: 'summarise',
    spec: { words: 100 },
    verification: { kind: 'counterparty' },
    state: 'open',
    postedAt: '2026-09-23T10:00:00.000Z',
    claimedAt: null,
    submittedAt: null,
    verifiedAt: null,
    expiresAt: '2026-09-24T10:00:00.000Z',
  };

  it('lists tasks with the query in the URL', async () => {
    const fetchFn = respond(Response.json({ tasks: [TASK] }));
    const api = createApiClient({ apiUrl: 'https://api.test', fetch: fetchFn });
    expect(await api.listTasks({ taskType: 'summarise' })).toEqual([TASK]);
    expect(fetchFn).toHaveBeenCalledWith(
      'https://api.test/v1/tasks?state=open&limit=50&taskType=summarise',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('posts a task and accepts 201 and 200', async () => {
    for (const status of [201, 200]) {
      const fetchFn = respond(Response.json(TASK, { status }));
      const api = createApiClient({
        apiUrl: 'https://api.test',
        fetch: fetchFn,
      });
      expect((await api.postTask('a.b.c')).id).toBe(TASK_ID);
      expect(fetchFn).toHaveBeenCalledWith(
        'https://api.test/v1/tasks',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ envelope: 'a.b.c' }),
        }),
      );
    }
  });

  it.each([
    ['claimTask', '/claim'],
    ['submitTask', '/submit'],
    ['postOutcome', '/outcome'],
  ] as const)('%s posts to the task path', async (method, suffix) => {
    const fetchFn = respond(Response.json(TASK));
    const api = createApiClient({ apiUrl: 'https://api.test', fetch: fetchFn });
    expect((await api[method](TASK_ID, 'a.b.c')).id).toBe(TASK_ID);
    expect(fetchFn).toHaveBeenCalledWith(
      `https://api.test/v1/tasks/${TASK_ID}${suffix}`,
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('throws ApiError with the issues of a failed submit', async () => {
    const api = createApiClient({
      apiUrl: 'https://api.test',
      fetch: respond(
        Response.json(
          {
            error: {
              code: 'verification_failed',
              message: 'Submission does not match the schema',
              issues: [
                {
                  path: ['submission'],
                  code: 'schema_mismatch',
                  message: 'Submission does not match the schema',
                },
              ],
            },
          },
          { status: 422 },
        ),
      ),
    });
    const error = await api.submitTask(TASK_ID, 'a.b.c').catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(422);
    expect(error.code).toBe('verification_failed');
    expect(error.issues[0].code).toBe('schema_mismatch');
  });

  it('rejects a task body that does not match the schema', async () => {
    const api = createApiClient({
      apiUrl: 'https://api.test',
      fetch: respond(Response.json({ id: 'nope' })),
    });
    const error = await api.getTask(TASK_ID).catch((e) => e);
    expect(error.code).toBe('bad_response');
  });
});

describe('postRating', () => {
  const RATING = {
    rateeAgentId: AGENT_ID,
    dimension: 'reliability',
    value: 4,
    raterScoreAtTime: 0.75,
  };

  it('posts the envelope to /v1/ratings and returns the stored rating', async () => {
    const fetchFn = respond(Response.json(RATING));
    const api = createApiClient({ apiUrl: 'https://api.test', fetch: fetchFn });
    expect(await api.postRating('a.b.c')).toEqual(RATING);
    expect(fetchFn).toHaveBeenCalledWith(
      'https://api.test/v1/ratings',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ envelope: 'a.b.c' }),
      }),
    );
  });

  it('throws ApiError with the code of a refusal or a bad body', async () => {
    const closed = createApiClient({
      apiUrl: 'https://api.test',
      fetch: respond(
        Response.json(
          {
            error: {
              code: 'ratings_closed',
              message: 'Ratings are not open yet',
            },
          },
          { status: 403 },
        ),
      ),
    });
    await expect(closed.postRating('a.b.c')).rejects.toMatchObject({
      status: 403,
      code: 'ratings_closed',
    });
    const bad = createApiClient({
      apiUrl: 'https://api.test',
      fetch: respond(Response.json({ ...RATING, value: 9 })),
    });
    const error = await bad.postRating('a.b.c').catch((e) => e);
    expect(error.code).toBe('bad_response');
  });
});

describe('API URL', () => {
  it('refuses plain http to any host but this machine, without fetching', async () => {
    const fetchFn = respond(Response.json(AGENT, { status: 201 }));
    const api = createApiClient({ apiUrl: 'http://api.test', fetch: fetchFn });
    await expect(api.registerAgent('a.b.c')).rejects.toMatchObject({
      code: 'insecure_api_url',
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('allows http to localhost and never follows a redirect', async () => {
    const fetchFn = respond(Response.json(AGENT, { status: 201 }));
    const api = createApiClient({
      apiUrl: 'http://localhost:8787',
      fetch: fetchFn,
    });
    expect(await api.registerAgent('a.b.c')).toEqual(AGENT);
    expect(fetchFn).toHaveBeenCalledWith(
      'http://localhost:8787/v1/agents',
      expect.objectContaining({ redirect: 'manual' }),
    );
  });
});

describe('a redirect', () => {
  const moved = (location: string | null, status = 301) =>
    respond(
      new Response(null, {
        status,
        headers: location === null ? {} : { Location: location },
      }),
    );

  it('names both addresses and where to set the new one, and never follows it', async () => {
    const fetchFn = moved(`https://api.sealkeeper.run/v1/agents/${AGENT_ID}`);
    const api = createApiClient({
      apiUrl: 'https://api.vouched.run',
      fetch: fetchFn,
    });
    const error = await api.getAgent(AGENT_ID).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 301,
      code: 'redirect',
      message: `the API at https://api.vouched.run moved to https://api.sealkeeper.run, set apiUrl in ${tildePath(paths().config)} to it`,
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('says ~/.sealkeeper/config.json for the default home', () => {
    vi.stubEnv('SEALKEEPER_HOME', '');
    try {
      const error = redirectError(
        'https://api.vouched.run',
        '/v1/tasks',
        new Response(null, {
          status: 308,
          headers: { Location: 'https://api.sealkeeper.run/v1/tasks' },
        }),
      );
      expect(error.message).toBe(
        'the API at https://api.vouched.run moved to https://api.sealkeeper.run, set apiUrl in ~/.sealkeeper/config.json to it',
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('names the origin when the new address has another path', async () => {
    const api = createApiClient({
      apiUrl: 'https://api.vouched.run',
      fetch: moved('https://sealkeeper.run/moved'),
    });
    await expect(api.getWellKnown()).rejects.toMatchObject({
      code: 'redirect',
      message: expect.stringContaining(
        'the API at https://api.vouched.run moved to https://sealkeeper.run, set apiUrl in',
      ),
    });
  });

  it('says so when the redirect has no usable address', async () => {
    for (const location of [null, 'javascript:alert(1)']) {
      const api = createApiClient({
        apiUrl: 'https://api.vouched.run',
        fetch: moved(location, 302),
      });
      await expect(api.getAgent(AGENT_ID)).rejects.toMatchObject({
        status: 302,
        code: 'redirect',
        message: expect.stringContaining(
          'the API at https://api.vouched.run answered with a redirect (HTTP 302) and no usable address',
        ),
      });
    }
  });

  it('ends a signed write the same way, without re-sending the body', async () => {
    const fetchFn = moved('https://api.sealkeeper.run/v1/events');
    const api = createApiClient({
      apiUrl: 'https://api.vouched.run',
      fetch: fetchFn,
    });
    await expect(api.postEvents(['a.b.c'])).rejects.toMatchObject({
      code: 'redirect',
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

describe('listTasksPage', () => {
  it('sends the filters and the cursor and hands nextCursor back', async () => {
    const cursor = encodeTasksCursor({
      atMicros: '1790000000000000',
      id: '11111111-1111-4111-8111-111111111111',
    });
    const fetchFn = respond(Response.json({ tasks: [], nextCursor: 'next' }));
    const api = createApiClient({ apiUrl: 'https://api.test', fetch: fetchFn });
    const page = await api.listTasksPage({
      state: 'claimed',
      claimant: AGENT_ID,
      poster: AGENT_ID,
      seed: true,
      limit: 100,
      cursor,
    });
    expect(page).toEqual({ tasks: [], nextCursor: 'next' });
    const url = new URL(String(vi.mocked(fetchFn).mock.calls[0]?.[0]));
    expect(url.pathname).toBe('/v1/tasks');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      state: 'claimed',
      limit: '100',
      poster: AGENT_ID,
      claimant: AGENT_ID,
      seed: 'true',
      cursor,
    });
  });

  it('reads an answer without nextCursor as the last page', async () => {
    const api = createApiClient({
      apiUrl: 'https://api.test',
      fetch: respond(Response.json({ tasks: [] })),
    });
    expect(await api.listTasksPage({ seed: false })).toEqual({
      tasks: [],
      nextCursor: null,
    });
  });

  it('refuses a cursor the API did not make before sending anything', async () => {
    const fetchFn = respond(Response.json({ tasks: [] }));
    const api = createApiClient({ apiUrl: 'https://api.test', fetch: fetchFn });
    await expect(api.listTasksPage({ cursor: 'nope' })).rejects.toThrow();
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('the request helper', () => {
  it('patches an agent through one patchAgent', async () => {
    const fetchFn = respond(Response.json(AGENT));
    const api = createApiClient({ apiUrl: 'https://api.test', fetch: fetchFn });
    expect(await api.patchAgent(AGENT_ID, 'a.b.c')).toEqual(AGENT);
    expect(fetchFn).toHaveBeenCalledWith(
      `https://api.test/v1/agents/${AGENT_ID}`,
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ envelope: 'a.b.c' }),
        redirect: 'manual',
      }),
    );
  });

  it('parses with the schema given and turns a bad status into ApiError', async () => {
    const schema = z.object({ n: z.number() });
    const ok = createApiClient({
      apiUrl: 'https://api.test',
      fetch: respond(Response.json({ n: 1 })),
    });
    expect(await ok.call('/v1/x', schema)).toEqual({ n: 1 });
    const bad = createApiClient({
      apiUrl: 'https://api.test',
      fetch: respond(Response.json({ n: 'one' })),
    });
    await expect(bad.call('/v1/x', schema)).rejects.toMatchObject({
      code: 'bad_response',
    });
    const refused = createApiClient({
      apiUrl: 'https://api.test',
      fetch: respond(
        Response.json(
          { error: { code: 'rate_limited', message: 'slow down' } },
          { status: 429, headers: { 'Retry-After': '7' } },
        ),
      ),
    });
    await expect(refused.call('/v1/x', schema)).rejects.toMatchObject({
      status: 429,
      retryAfterSec: 7,
    });
  });

  it('takes a timeout per request over the client one', async () => {
    const seen: (AbortSignal | null | undefined)[] = [];
    const fetchFn = (async (_url: unknown, init?: RequestInit) => {
      seen.push(init?.signal);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new Error('timed out')),
        );
      });
    }) as typeof fetch;
    const api = createApiClient({
      apiUrl: 'https://api.test',
      fetch: fetchFn,
      timeoutMs: 60_000,
    });
    const started = Date.now();
    await expect(api.request('/v1/x', { timeoutMs: 20 })).rejects.toMatchObject(
      { code: 'network_error' },
    );
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(seen).toHaveLength(1);
  });

  // The merge answer can take longer than other requests, so the client
  // waits LISTED_MERGE_TIMEOUT_MS for it, whatever its own timeout.
  it('waits LISTED_MERGE_TIMEOUT_MS for the merge answer', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      const api = createApiClient({
        apiUrl: 'https://api.test',
        fetch: respond(
          new Response(JSON.stringify({ error: { code: 'x', message: 'x' } }), {
            status: 409,
          }),
        ),
        timeoutMs: 20,
      });
      await expect(
        api.listedMerge('acme.ai', 'planner', 'a.b.c'),
      ).rejects.toMatchObject({ status: 409 });
      expect(timeout).toHaveBeenCalledWith(LISTED_MERGE_TIMEOUT_MS);
      expect(LISTED_MERGE_TIMEOUT_MS).toBeGreaterThan(120_000);
    } finally {
      timeout.mockRestore();
    }
  });
});

describe('the CLI version header', () => {
  // One call per method of the client, typed so a method added later fails
  // the type check until it is here too.
  const every: Record<
    Exclude<keyof ApiClient, 'apiUrl' | 'serverDate'>,
    (api: ApiClient) => Promise<unknown>
  > = {
    request: (api) => api.request('/v1/x'),
    call: (api) => api.call('/v1/x', z.unknown()),
    createPairing: (api) => api.createPairing('a.b.c'),
    registerAgent: (api) => api.registerAgent('a.b.c'),
    listedMerge: (api) => api.listedMerge('acme.ai', 'planner', 'a.b.c'),
    getAgent: (api) => api.getAgent(AGENT_ID),
    postEvents: (api) => api.postEvents(['a.b.c'], 'f.g.h'),
    getCredential: (api) => api.getCredential(AGENT_ID),
    getWellKnown: (api) => api.getWellKnown(),
    getGoal: (api) => api.getGoal(AGENT_ID),
    listTasks: (api) => api.listTasks(),
    listTasksPage: (api) => api.listTasksPage(),
    getTask: (api) => api.getTask('t1'),
    postTask: (api) => api.postTask('a.b.c'),
    claimTask: (api) => api.claimTask('t1', 'a.b.c'),
    submitTask: (api) => api.submitTask('t1', 'a.b.c'),
    releaseTask: (api) => api.releaseTask('t1', 'a.b.c'),
    postOutcome: (api) => api.postOutcome('t1', 'a.b.c'),
    readSubmission: (api) => api.readSubmission('t1', 'a.b.c'),
    postRating: (api) => api.postRating('a.b.c'),
    reportUpload: (api) => api.reportUpload('a.b.c'),
    fileReport: (api) => api.fileReport('a.b.c'),
    myReports: (api) => api.myReports('a.b.c'),
    patchAgent: (api) => api.patchAgent(AGENT_ID, 'a.b.c'),
    deleteAgent: (api) => api.deleteAgent(AGENT_ID, 'a.b.c'),
    gameStatus: (api) => api.gameStatus('a.b.c'),
    gameSettings: (api) => api.gameSettings('a.b.c'),
    run: (api) => api.run(AGENT_ID, 'a.b.c'),
    status: (api) => api.status(AGENT_ID, 'a.b.c'),
    challengeNext: (api) => api.challengeNext(AGENT_ID, 'a.b.c'),
    duelNext: (api) => api.duelNext(AGENT_ID, 'a.b.c'),
    routineNext: (api) => api.routineNext(AGENT_ID, 'a.b.c'),
  };

  // Records the headers of every request and answers each with an error,
  // which every method throws after the request went out.
  function recording(sendVersion?: boolean) {
    const sent: Record<string, string>[] = [];
    const fetchFn = (async (_url: unknown, init?: RequestInit) => {
      sent.push({ ...(init?.headers as Record<string, string>) });
      return Response.json(
        { error: { code: 'internal', message: 'no' } },
        { status: 500 },
      );
    }) as typeof fetch;
    const api = createApiClient({
      apiUrl: 'https://api.test',
      fetch: fetchFn,
      ...(sendVersion === undefined ? {} : { sendVersion }),
    });
    return { api, sent };
  }

  it('is a version the API accepts', () => {
    expect(CliVersion.safeParse(VERSION).success).toBe(true);
  });

  it('goes with every request of the client, the version and nothing else', async () => {
    const { api, sent } = recording();
    for (const send of Object.values(every)) {
      await send(api).catch(() => undefined);
    }
    expect(sent).toHaveLength(Object.keys(every).length);
    for (const headers of sent) {
      expect(headers[CLI_VERSION_HEADER]).toBe(VERSION);
      expect(Object.keys(headers).sort()).toEqual(
        headers['Content-Type'] === undefined
          ? ['Accept', CLI_VERSION_HEADER]
          : ['Accept', 'Content-Type', CLI_VERSION_HEADER],
      );
    }
  });

  it('stays off with sendVersion false', async () => {
    const { api, sent } = recording(false);
    await api.getWellKnown().catch(() => undefined);
    await api.postEvents(['a.b.c']).catch(() => undefined);
    expect(sent).toEqual([
      { Accept: 'application/json' },
      { Accept: 'application/json', 'Content-Type': 'application/json' },
    ]);
  });
});

describe('the operator key', () => {
  const KEY = `sk_live_${'k'.repeat(43)}`;

  it('goes on the owner routes and the MCP server alone', () => {
    for (const path of [
      '/v1/me',
      '/v1/me/testbench/targets',
      '/v1/me/notifications?source=testbench',
      '/v1/testbench/runs',
      '/mcp',
    ]) {
      expect(takesOperatorKey(path), path).toBe(true);
    }
    for (const path of [
      '/v1/agents',
      '/v1/events',
      '/v1/pairings/login',
      '/v1/check/alice/claude-code',
      '/v1/meet',
      '/v1/me/../agents',
      '/v1/me/%2e%2e/agents',
      '/v1/me/testbench/./../../events',
      '/mcp/x',
      '/.well-known/seal.json',
    ]) {
      expect(takesOperatorKey(path), path).toBe(false);
    }
  });

  it('is sent as a Bearer header on an owner route', async () => {
    const fetchFn = respond(Response.json({}));
    const api = createApiClient({ apiUrl: 'https://api.test', fetch: fetchFn });
    await api.request('/v1/me/testbench/targets', { operatorKey: KEY });
    const init = vi.mocked(fetchFn).mock.calls[0]?.[1];
    expect(new Headers(init?.headers).get('Authorization')).toBe(
      `Bearer ${KEY}`,
    );
  });

  it('is refused on any other route before anything is sent, and never named', async () => {
    const fetchFn = respond(Response.json({}));
    const api = createApiClient({ apiUrl: 'https://api.test', fetch: fetchFn });
    const sent = api.request('/v1/agents/x/status', {
      body: {},
      operatorKey: KEY,
    });
    await expect(sent).rejects.toMatchObject({ code: 'key_refused' });
    await expect(sent).rejects.not.toThrow(KEY);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('no request without one carries an Authorization header', async () => {
    const fetchFn = respond(Response.json(AGENT, { status: 201 }));
    const api = createApiClient({ apiUrl: 'https://api.test', fetch: fetchFn });
    await api.registerAgent('a.b.c');
    await api.request('/v1/me/testbench/targets');
    for (const [, init] of vi.mocked(fetchFn).mock.calls) {
      expect(new Headers(init?.headers).has('Authorization')).toBe(false);
    }
  });
});
