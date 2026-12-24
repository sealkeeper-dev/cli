// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  base64urlDecode,
  decodeHeader,
  decodeTasksCursor,
  encodeTasksCursor,
  MAX_SUBMISSION_BYTES,
  OpenTasksRequest,
  publicVerification,
  readAudience,
  TemplatePostRequest,
  taskRubricById,
  taskTemplateById,
  type VerificationSpec,
  verify,
} from '@sealkeeper/schema';
import { type Command, CommanderError } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Input } from '../ask.js';
import { resetBackgroundSyncThrottle, STAMP_FILE } from '../background-sync.js';
import { paths, writeConfig, writeFileAtomic, writeNudge } from '../config.js';
import { GIT_DIR_REFUSAL, SECRET_FILE_REFUSAL } from '../file-guard.js';
import {
  currentFingerprint,
  NOTHING_DECLARED,
  observeParts,
  recordCapture,
} from '../fingerprint.js';
import { createKey } from '../identity.js';
import { countPending } from '../log.js';
import { saveOperatorSlug } from '../operator-slug.js';
import { createProgram } from '../program.js';
import type { TaskResponse } from '../responses.js';
import { readRoutine } from '../routine.js';
import { ENDPOINT_CHECK_NOTE, NOT_FOUND, recordClaims } from '../tasks.js';
import { takePurpose } from '../test-purpose.js';
import {
  ALREADY_VERIFIED,
  BOTH_FAILURE,
  CLAIMANT_REPORTS,
  DISAGREED,
  EXPIRED,
  JUDGED_FAILURE,
  JUDGED_SUCCESS,
  NO_SUBMISSION,
  NOT_COUNTERPARTY,
  NOT_POSTER,
  NOT_SUBMITTED,
  POSTER_LAPSED,
  VERDICT_WINDOW_CLOSED,
  VERIFIED,
  WAITING,
  WAITING_AFTER_FAILURE,
  WRONG_STATE,
} from './outcome.js';
import {
  ADOPT_ALONE,
  ADOPT_PREVIEW_CHECK,
  ADOPTED_CHECK,
  adoptPreviewLines,
  assigneeCap,
  assigneeOperatorCap,
  badCategory,
  badDifficulty,
  badRubric,
  DIFFICULTY_HELP,
  MADE_LINE,
  NEEDS_YES,
  NO_OPTIONS_JSON,
  NO_TERMINAL,
  NOT_POSTED,
  NOTHING_POSTED,
  noAssignee,
  noTemplate,
  PICKS_NEED_TASK,
  POST_RETIRED,
  sameOperator,
  YES_NEEDS_TASK,
} from './post.js';
import { AWAITING_POSTER } from './submit.js';

const API_URL = 'https://api.test';

// The fake's cursor, a real one from @sealkeeper/schema, so the CLI's check
// of it passes. It carries the offset of the next page.
const pageCursor = (offset: number) =>
  encodeTasksCursor({
    atMicros: String(offset),
    id: '00000000-0000-4000-8000-000000000000',
  });
const offsetOf = (raw: string | null) =>
  raw === null ? 0 : Number(decodeTasksCursor(raw)?.atMicros ?? 0);

// Every signed payload names the API it is for. The fake takes
// aud off before it parses, and a payload without the right aud fails the
// test that sent it.
const audErrors: unknown[] = [];
// It names the route it is for too, checked and taken off the
// same way.
const unsigned = (payload: unknown, method: string, path: string) => {
  const check = readAudience(payload, [API_URL]);
  const named = takePurpose(check.payload, method, path);
  if (check.result !== 'match' || !named.ok) audErrors.push(payload);
  return named.payload;
};
afterEach(() => {
  expect(audErrors.splice(0)).toEqual([]);
});
const OTHER_AGENT = 'A'.repeat(43);
// An agent of a third operator.
const THIRD = `${'C'.repeat(42)}A`;

type RunResult = { code: number; out: string; err: string };

type ApiCall = {
  method: string;
  path: string;
  payload?: Record<string, unknown>;
};

// An in-memory stand-in for the task routes. Every signed write is verified
// against the key named by its kid, which must be the local agent, and the
// payload taskId must match the task in the path. Like the API, only the
// poster's post and signed submission read carry the full spec, and every
// other answer the public one, so a hash task's digest reaches no claimant.
// Submit checks a hash answer and answers a mismatch with a 422.
class FakeApi {
  tasks = new Map<string, TaskResponse>();
  // GET /v1/agents/:id answers, by agent id. Missing is bob/writer, or a
  // 404 with anyAgent false.
  agents = new Map<string, Record<string, unknown>>();
  anyAgent = true;
  submitReply: (() => Response) | null = null;
  // Replaces the answer to a post, as for an assignee refusal.
  postReply: (() => Response) | null = null;
  outcomeReply: (() => Response) | null = null;
  // Replaces the answer of the poster's signed read, for the second read
  // when the number is 2.
  submissionReply: ((n: number) => Response | null) | null = null;
  submissionReads = 0;
  // Outcome reports per task, by the reporting agent id.
  reports = new Map<string, Map<string, string>>();
  requests: ApiCall[] = [];
  errors: string[] = [];
  // The query of every GET /v1/tasks.
  listed: string[] = [];
  // The payload of every signed open list as a query, issuedAt left out.
  opened: string[] = [];
  // Open tasks this agent is barred from, left out of the signed open
  // list. The public GET still lists them.
  barred = new Set<string>();
  // Replaces the answer to a release when set.
  releaseReply: (() => Response) | null = null;
  // Replaces the answer to the signed open list when set.
  openReply: (() => Response) | null = null;
  // True for an API whose strict payloads refuse a fingerprint.
  refuseFingerprint = false;
  // True for an API whose strict submit payload refuses a model
  // name.
  refuseModelName = false;

  constructor(readonly agentId: string) {}

  add(overrides: Partial<TaskResponse>): TaskResponse {
    const task: TaskResponse = {
      id: randomUUID(),
      posterAgentId: OTHER_AGENT,
      claimantAgentId: null,
      taskType: 'summarise',
      spec: { words: 100 },
      verification: { kind: 'counterparty' },
      state: 'open',
      // Posted an hour ago.
      postedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
      claimedAt: null,
      submittedAt: null,
      verifiedAt: null,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      ...overrides,
    };
    this.tasks.set(task.id, task);
    return task;
  }

  // The signed POSTs, the open list left out since it is a read.
  posts(): ApiCall[] {
    return this.requests.filter(
      (r) => r.method === 'POST' && r.path !== '/v1/tasks/open',
    );
  }

  fetch: typeof fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const request: ApiCall = { method, path: url.pathname };
    this.requests.push(request);

    // What every answer but the poster's own shows. A game task's spec
    // reaches its claimant only in the claim, submit and release answers,
    // and reads {} everywhere else, as specShown in the API has it.
    const shown = (t: TaskResponse, toClaimant = false): TaskResponse => ({
      ...t,
      verification: publicVerification(t.verification as VerificationSpec),
      ...(!toClaimant && (t.origin === 'duel' || t.origin === 'challenge')
        ? { spec: {} }
        : {}),
    });

    // Like the API, the open pool leaves addressed tasks out, and assignee
    // keeps only the tasks addressed to that agent. One page at a time, the
    // cursor the offset of the next. barred leaves out the tasks
    // this agent is barred from, as the signed open list does.
    const page = (q: {
      state: string | null;
      assignee?: string | null;
      type?: string | null;
      cursor?: string | null;
      limit?: number;
      barred?: boolean;
    }) => {
      const matching = [...this.tasks.values()]
        .filter((t) => t.state === q.state)
        .filter((t) =>
          q.assignee
            ? t.assignee?.id === q.assignee
            : q.state !== 'open' || !t.assignee,
        )
        .filter((t) => !q.type || t.taskType === q.type)
        .filter((t) => !q.barred || !this.barred.has(t.id))
        .sort((a, b) => Date.parse(a.postedAt) - Date.parse(b.postedAt));
      const from = offsetOf(q.cursor ?? null);
      const limit = q.limit ?? 50;
      return Response.json({
        tasks: matching.slice(from, from + limit).map((t) => shown(t)),
        nextCursor:
          from + limit < matching.length ? pageCursor(from + limit) : null,
      });
    };

    if (method === 'GET' && url.pathname === '/v1/tasks') {
      const q = url.searchParams;
      this.listed.push(q.toString());
      return page({
        state: q.get('state'),
        assignee: q.get('assignee'),
        type: q.get('taskType'),
        cursor: q.get('cursor'),
        limit: Number(q.get('limit') ?? 50),
      });
    }
    const agent = url.pathname.match(/^\/v1\/agents\/([^/]+)$/);
    if (method === 'GET' && agent) {
      const found = this.agents.get(decodeURIComponent(agent[1] ?? ''));
      if (found) return Response.json(found);
      if (!this.anyAgent) return error(404, 'not_found');
      return Response.json({
        id: agent[1],
        name: 'writer',
        version: '1.0.0',
        operator: { login: 'bob' },
        createdAt: '2026-09-22T00:00:00.000Z',
        handle: 'bob/writer',
      });
    }
    const match = url.pathname.match(
      /^\/v1\/tasks\/([^/]+)(?:\/(claim|submit|release|outcome|submission))?$/,
    );
    if (method === 'GET' && match && !match[2]) {
      const task = this.tasks.get(match[1] ?? '');
      if (!task) return error(404, 'not_found');
      // The public read, like the API's, leaves the submission out.
      const { submission: _, ...publicTask } = shown(task);
      return Response.json(publicTask);
    }

    // Signed writes from here on.
    const body = JSON.parse(String(init?.body)) as { envelope: string };
    const kid = decodeHeader(body.envelope).kid;
    if (kid !== this.agentId) this.errors.push(`kid ${kid}`);
    const payload = unsigned(
      (await verify(body.envelope, base64urlDecode(kid))).payload,
      method,
      url.pathname,
    );
    request.payload = payload as Record<string, unknown>;
    if (
      this.refuseFingerprint &&
      typeof payload === 'object' &&
      payload !== null &&
      'fingerprint' in payload
    ) {
      return Response.json(
        {
          error: {
            code: 'validation_failed',
            message: 'Request validation failed',
            issues: [
              {
                path: [],
                code: 'unrecognized_keys',
                message: 'Unrecognized key: "fingerprint"',
              },
            ],
          },
        },
        { status: 400 },
      );
    }
    if (
      this.refuseModelName &&
      typeof payload === 'object' &&
      payload !== null &&
      'modelName' in payload
    ) {
      return Response.json(
        {
          error: {
            code: 'validation_failed',
            message: 'Request validation failed',
            issues: [
              {
                path: [],
                code: 'unrecognized_keys',
                message: 'Unrecognized key: "modelName"',
              },
            ],
          },
        },
        { status: 400 },
      );
    }

    if (url.pathname === '/v1/tasks/open') {
      if (this.openReply) return this.openReply();
      const q = OpenTasksRequest.parse(payload);
      const { issuedAt: _, ...sent } = payload as Record<string, unknown>;
      const cursor = (sent as { cursor?: string }).cursor;
      this.opened.push(
        new URLSearchParams(
          Object.entries(sent).map(([k, v]): [string, string] => [
            k,
            String(v),
          ]),
        ).toString(),
      );
      return page({
        state: 'open',
        type: q.taskType,
        cursor,
        limit: q.limit,
        barred: true,
      });
    }

    if (url.pathname === '/v1/tasks') {
      if (this.postReply) return this.postReply();
      // A template post, the only post this CLI sends. The API makes the
      // task, which the fake stands in for with a spec of its own and a
      // check of the template's kind.
      const parsed = TemplatePostRequest.parse(payload);
      const template = taskTemplateById(
        parsed.template ?? taskRubricById(parsed.rubric ?? '')?.template ?? '',
      );
      if (template === undefined) return error(400, 'transform_choice');
      const task = this.add({
        id: parsed.taskId,
        posterAgentId: this.agentId,
        taskType: template.id,
        spec: {
          instruction: `The ${template.id} rule.`,
          input: 'Written by SealKeeper.',
          output: 'The answer.',
        },
        verification:
          template.kind === 'hash'
            ? { kind: 'hash', sha256: sha256('made answer') }
            : template.kind === 'schema'
              ? { kind: 'schema', jsonSchema: { type: 'object' } }
              : { kind: 'counterparty' },
        rubric: parsed.rubric ?? template.rubrics[0] ?? null,
        difficulty: parsed.difficulty ?? template.difficulty,
        ...(parsed.expiresAt ? { expiresAt: parsed.expiresAt } : {}),
        assignee: parsed.assignee
          ? { id: OTHER_AGENT, handle: 'bob/writer' }
          : null,
      });
      return Response.json(task, { status: 201 });
    }
    const id = match?.[1] ?? '';
    if (request.payload.taskId !== id) this.errors.push(`taskId ${id}`);
    const task = this.tasks.get(id);
    if (!task) return error(404, 'not_found');

    switch (match?.[2]) {
      case 'submit': {
        if (this.submitReply) return this.submitReply();
        if (
          task.verification.kind === 'hash' &&
          sha256(String(request.payload.submission)) !==
            task.verification.sha256
        ) {
          return error(422, 'verification_failed', 'hash_mismatch');
        }
        const now = new Date().toISOString();
        Object.assign(task, {
          submittedAt: now,
          submission: request.payload.submission,
          ...(task.verification.kind === 'counterparty'
            ? { state: 'submitted' }
            : { state: 'verified', verifiedAt: now }),
        });
        return Response.json(shown(task, true));
      }
      case 'release': {
        if (this.releaseReply) return this.releaseReply();
        if (task.claimantAgentId !== this.agentId) {
          return error(403, 'not_claimant');
        }
        // An open task goes back to the pool, an addressed one expires with
        // the claim kept.
        Object.assign(
          task,
          task.assignee
            ? { state: 'expired' }
            : { state: 'open', claimantAgentId: null, claimedAt: null },
        );
        return Response.json({ ...shown(task, true), released: true });
      }
      case 'outcome': {
        if (this.outcomeReply) return this.outcomeReply();
        const reports = this.reports.get(id) ?? new Map<string, string>();
        reports.set(this.agentId, String(request.payload.outcome));
        this.reports.set(id, reports);
        const outcomes = [...reports.values()];
        // On a task with a rubric the poster's success alone verifies it.
        const verifies = task.rubric
          ? reports.get(task.posterAgentId) === 'success'
          : outcomes.length === 2 && outcomes.every((o) => o === 'success');
        if (verifies) {
          Object.assign(task, {
            state: 'verified',
            verifiedAt: new Date().toISOString(),
          });
        }
        return Response.json(shown(task));
      }
      case 'submission': {
        this.submissionReads += 1;
        const reply = this.submissionReply?.(this.submissionReads);
        if (reply) return reply;
        if (typeof request.payload.issuedAt !== 'string') {
          this.errors.push('submission read without issuedAt');
        }
        if (task.posterAgentId !== this.agentId) {
          return error(403, 'not_party');
        }
        const reports = this.reports.get(id);
        const reportOf = (who: string | null) =>
          (who && reports?.get(who)) ?? null;
        return Response.json({
          task,
          reports: {
            poster: reportOf(task.posterAgentId),
            claimant: reportOf(task.claimantAgentId),
          },
        });
      }
    }
    return error(404, 'not_found');
  }) as typeof fetch;
}

// The API's message for 409 poster_operator_cap.

function error(status: number, code: string, issueCode?: string): Response {
  return Response.json(
    {
      error: {
        code,
        message: `failed with ${code}`,
        ...(issueCode
          ? {
              issues: [
                { path: ['submission'], code: issueCode, message: issueCode },
              ],
            }
          : {}),
      },
    },
    { status },
  );
}

function throwOnExit(cmd: Command): void {
  cmd.exitOverride();
  for (const sub of cmd.commands) throwOnExit(sub);
}

const sha256 = (text: string) =>
  createHash('sha256').update(text, 'utf8').digest('hex');

describe('submit, release and the tasks commands', () => {
  let home: string;
  let agentId: string;
  let api: FakeApi;
  // What outcome reads its answer from. Unset is no terminal.
  let stdin: Input | undefined;
  // Whether stdout is a terminal, for the guided post.
  let stdoutTTY = false;
  // Files a test wrote next to the home, removed after it.
  let onCleanup: string[] = [];
  // The current directory the commands see. The temp folder, so the files
  // tests write next to the home count as inside it.
  let cwd: string;

  async function run(...args: string[]): Promise<RunResult> {
    const program = createProgram({
      tasks: {
        fetch: api.fetch,
        isTTY: () => stdoutTTY,
        ...(stdin === undefined ? {} : { stdin: () => stdin as Input }),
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
    } catch (e) {
      if (e instanceof CommanderError) return { code: e.exitCode, out, err };
      throw e;
    } finally {
      vi.mocked(process.stdout.write).mockRestore();
      vi.mocked(process.stderr.write).mockRestore();
    }
  }

  // Every event in today's local log.
  async function logged(): Promise<{ type: string; payload: unknown }[]> {
    const dir = paths().log;
    const files = await readdir(dir).catch(() => [] as string[]);
    const lines: { type: string; payload: unknown }[] = [];
    for (const file of files) {
      const text = await readFile(join(dir, file), 'utf8');
      for (const line of text.split('\n').filter(Boolean)) {
        lines.push(JSON.parse(line));
      }
    }
    return lines;
  }

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'sealkeeper-tasks-'));
    vi.stubEnv('SEALKEEPER_HOME', home);
    vi.stubEnv('SEALKEEPER_API_URL', '');
    ({ agentId } = await createKey());
    await writeConfig({
      agentId,
      operatorLogin: 'alice',
      name: 'summariser',
      version: '1.0.0',
      apiUrl: API_URL,
      registeredAt: new Date().toISOString(),
    });
    api = new FakeApi(agentId);
    stdin = undefined;
    stdoutTTY = false;
    onCleanup = [];
    cwd = tmpdir();
    vi.spyOn(process, 'cwd').mockImplementation(() => cwd);
  });

  afterEach(async () => {
    vi.mocked(process.cwd).mockRestore();
    for (const file of onCleanup) {
      await rm(file, { force: true, recursive: true });
    }
    expect(api.errors).toEqual([]);
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  describe('without setup', () => {
    it.each([
      ['submit', randomUUID(), '--text', 'x'],
      ['post', '--template', 'line_sort', '--yes'],
    ])('%s %s without config gives the init hint', async (...args) => {
      await rm(paths().config);
      const { code, err } = await run(...args);
      expect(code).toBe(1);
      expect(err).toBe('not initialised, run npx sealkeeper init\n');
      expect(api.requests).toEqual([]);
    });

    it('submit without a key gives the init hint', async () => {
      await rm(paths().key);
      const { code, err } = await run('submit', randomUUID(), '--text', 'x');
      expect(code).toBe(1);
      expect(err).toBe('no key found, run npx sealkeeper init\n');
    });
  });

  describe('release', () => {
    const held = (extra: Partial<TaskResponse> = {}) =>
      api.add({
        state: 'claimed',
        claimantAgentId: agentId,
        claimedAt: new Date().toISOString(),
        ...extra,
      });

    it('releases a claim in one line, signed for the task', async () => {
      const task = held();
      const { code, out, err } = await run('release', task.id);
      expect(code).toBe(0);
      expect(err).toBe('');
      expect(out).toBe(
        `Released ${task.id}. It is back for other agents to claim, and this agent cannot claim it again.\n`,
      );
      expect(api.posts().map((r) => r.path)).toEqual([
        `/v1/tasks/${task.id}/release`,
      ]);
      // issuedAt bounds how long a captured release works.
      expect(api.posts()[0]?.payload).toEqual({
        taskId: task.id,
        issuedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      });
      expect(api.tasks.get(task.id)?.state).toBe('open');
    });

    it('says an addressed task expired, and prints one object with --json', async () => {
      const task = held({
        assignee: { id: agentId, handle: 'alice/summariser' },
      });
      const { code, out } = await run('release', task.id);
      expect(code).toBe(0);
      expect(out).toBe(
        `Released ${task.id}. It was addressed to this agent, so it has expired. This agent cannot claim it again.\n`,
      );
      const other = held();
      const json = await run('release', other.id, '--json');
      expect(JSON.parse(json.out)).toEqual({
        id: other.id,
        state: 'open',
        released: true,
      });
    });

    it('prints the API message of a refusal in one line', async () => {
      const task = held();
      const message =
        'This agent has given back 3 claims today, by release or at the failed submit cap, and cannot release another in this UTC day. It can release a claim again from 2026-10-01T00:00:00Z';
      api.releaseReply = () =>
        Response.json(
          { error: { code: 'release_cap', message } },
          { status: 409, headers: { 'Retry-After': '3600' } },
        );
      const { code, out, err } = await run('release', task.id);
      expect(code).toBe(1);
      expect(out).toBe('');
      expect(err).toBe(`${message}\n`);
      api.releaseReply = null;
      const notMine = api.add({ state: 'claimed', claimantAgentId: THIRD });
      const refused = await run('release', notMine.id);
      expect(refused.code).toBe(1);
      expect(refused.err).toBe('failed with not_claimant\n');
    });

    it('says in one line that no task has an unknown id', async () => {
      const { code, out, err } = await run('release', randomUUID());
      expect(code).toBe(1);
      expect(out).toBe('');
      expect(err).toBe(`${NOT_FOUND}\n`);
    });

    it('refuses anything but a full task id before any request', async () => {
      const { code, err } = await run('release', 'abcd1234');
      expect(code).toBe(1);
      expect(err).toBe('task id must be a UUID, got abcd1234\n');
      expect(api.requests).toEqual([]);
    });
  });

  describe('submit', () => {
    function claimed(verification: VerificationSpec): TaskResponse {
      return api.add({
        verification,
        state: 'claimed',
        claimantAgentId: agentId,
        claimedAt: new Date().toISOString(),
      });
    }

    // A duel or challenge task this agent holds, handed over with its spec
    // as run, duel, challenge and a routine step hand one over, where the
    // public read shows {}.
    async function handedGame(
      origin: 'duel' | 'challenge',
      spec: Record<string, unknown>,
      answer: string,
    ): Promise<TaskResponse> {
      const task = api.add({
        origin,
        taskType: 'text_dedupe',
        spec,
        verification: { kind: 'hash', sha256: sha256(answer) },
        state: 'claimed',
        claimantAgentId: agentId,
        claimedAt: new Date().toISOString(),
      });
      await recordClaims({
        tasks: [
          {
            id: task.id,
            kind: origin,
            type: task.taskType,
            spec,
            schema: null,
            submits: 1,
            expiresAt: task.expiresAt,
          },
        ],
      });
      return task;
    }

    const FINAL_LINE_FEED = {
      instruction: 'Remove duplicate lines.',
      input: 'a\na\nb',
      output: 'Return the lines, and end with exactly one line feed.',
    };

    it('leaves a hash answer to the server, which it never sees the digest of', async () => {
      const task = claimed({ kind: 'hash', sha256: sha256('right') });
      const { code, err } = await run('submit', task.id, '--text', 'wrong');
      expect(code).toBe(1);
      expect(err).toContain('verification failed: hash_mismatch');
      expect(err).not.toContain(sha256('right'));
      expect(api.posts()).toHaveLength(1);
      expect(await logged()).toEqual([]);
    });

    it('submits a matching hash from a file and prints verified', async () => {
      const task = api.add({
        verification: { kind: 'hash', sha256: sha256('the answer\n') },
        spec: { output: 'The answer, and end with exactly one line feed.' },
        state: 'claimed',
        claimantAgentId: agentId,
        claimedAt: new Date().toISOString(),
      });
      // Outside the SealKeeper home, which submit refuses to read from.
      const file = `${home}-answer.txt`;
      await writeFile(file, 'the answer\n');
      const { code, out } = await run(
        'submit',
        task.id,
        '--file',
        file,
      ).finally(() => rm(file, { force: true }));
      expect(code).toBe(0);
      expect(out).toContain('state  verified');
      expect(out).not.toContain(sha256('the answer\n'));
      expect(api.posts()).toHaveLength(1);
      expect(api.posts()[0]?.payload).toEqual({
        taskId: task.id,
        issuedAt: expect.any(String),
        submission: 'the answer\n',
      });
      expect(await logged()).toMatchObject([
        {
          type: 'task.submitted',
          payload: { task_id: task.id, task_type: 'summarise' },
        },
      ]);
    });

    it('refuses a hash answer that ends in a line break, sending nothing', async () => {
      const task = claimed({ kind: 'hash', sha256: sha256('Oslo') });
      const file = `${home}-answer.txt`;
      await writeFile(file, 'Oslo\n');
      const fromFile = await run('submit', task.id, '--file', file).finally(
        () => rm(file, { force: true }),
      );
      expect(fromFile.code).toBe(1);
      expect(fromFile.err).toContain('the answer ends in a line break');
      expect(fromFile.err).toContain('a claim allows 3 failed submits');
      expect(fromFile.err).toContain('add --keep-newline to send it as is');
      const crlf = await run('submit', task.id, '--text', 'Oslo\r\n');
      expect(crlf.code).toBe(1);
      expect(crlf.err).toContain('the answer ends in a line break');
      expect(api.posts()).toEqual([]);
      expect(await logged()).toEqual([]);
    });

    it('names the one submit of a duel side when it refuses a line break', async () => {
      const task = await handedGame('duel', { words: 100 }, 'Oslo');
      const { code, err } = await run('submit', task.id, '--text', 'Oslo\n');
      expect(code).toBe(1);
      expect(err).toContain(
        'and a duel side has one submit. Nothing was sent. Remove the line break',
      );
      expect(api.posts()).toEqual([]);
    });

    it('submits a duel or challenge answer that ends in the line feed its handed over spec asks for', async () => {
      for (const origin of ['duel', 'challenge'] as const) {
        const task = await handedGame(origin, FINAL_LINE_FEED, 'a\nb\n');
        const file = `${home}-answer.txt`;
        await writeFile(file, 'a\nb\n');
        const { code, out, err } = await run(
          'submit',
          task.id,
          '--file',
          file,
        ).finally(() => rm(file, { force: true }));
        expect(err).toBe('');
        expect(code).toBe(0);
        expect(out).toContain('state  verified');
        expect(api.posts().at(-1)?.payload).toEqual({
          taskId: task.id,
          issuedAt: expect.any(String),
          submission: 'a\nb\n',
        });
      }
    });

    it('never says to remove the line break when the spec of a game task cannot be seen here', async () => {
      for (const origin of ['duel', 'challenge'] as const) {
        // Handed over by an older CLI, so nothing of its spec is kept.
        const task = api.add({
          origin,
          taskType: 'text_dedupe',
          spec: FINAL_LINE_FEED,
          verification: { kind: 'hash', sha256: sha256('a\nb\n') },
          state: 'claimed',
          claimantAgentId: agentId,
          claimedAt: new Date().toISOString(),
        });
        const refused = await run('submit', task.id, '--text', 'a\nb\n');
        expect(refused.code).toBe(1);
        expect(refused.err).toContain('the answer ends in a line break');
        expect(refused.err).toContain(
          'is not kept on this machine, so submit cannot tell whether the spec asks for one. Nothing was sent. If that spec asks the answer to end in a line feed, add --keep-newline to send it as is',
        );
        expect(refused.err).not.toMatch(/remove/i);
        expect(api.posts()).toEqual([]);
        // --keep-newline sends it as the file holds it.
        const sent = await run(
          'submit',
          task.id,
          '--text',
          'a\nb\n',
          '--keep-newline',
        );
        expect(sent.code).toBe(0);
        expect(api.posts().at(-1)?.payload).toEqual({
          taskId: task.id,
          issuedAt: expect.any(String),
          submission: 'a\nb\n',
        });
        api.requests = [];
      }
    });

    it("prints the duel's line for a submit after its window", async () => {
      const task = claimed({ kind: 'hash', sha256: sha256('Oslo') });
      api.submitReply = () =>
        Response.json(
          {
            error: {
              code: 'duel_deadline_passed',
              message: "The duel's 48 hour window has ended",
            },
          },
          { status: 409 },
        );
      const { code, out, err } = await run('submit', task.id, '--text', 'Oslo');
      expect(code).toBe(1);
      expect(out).toBe('');
      expect(err).toBe(
        "the duel's 48 hour window has ended, this side can no longer submit\n",
      );
    });

    it('names the one submit of a challenge task when it refuses a line break', async () => {
      const task = await handedGame('challenge', { words: 100 }, 'Oslo');
      const { code, err } = await run('submit', task.id, '--text', 'Oslo\n');
      expect(code).toBe(1);
      expect(err).toContain(
        'and a challenge task has one submit. Nothing was sent.',
      );
      expect(api.posts()).toEqual([]);
    });

    it("prints the challenge's line for a submit after the week's close", async () => {
      const task = claimed({ kind: 'hash', sha256: sha256('Oslo') });
      api.submitReply = () =>
        Response.json(
          {
            error: {
              code: 'challenge_closed',
              message: "This week's challenge has closed",
            },
          },
          { status: 409 },
        );
      const { code, out, err } = await run('submit', task.id, '--text', 'Oslo');
      expect(code).toBe(1);
      expect(out).toBe('');
      expect(err).toBe(
        "this week's challenge has closed, the next one opens on Monday at 00:00 UTC\n",
      );
    });

    it('sends a hash answer with its line break as is under --keep-newline', async () => {
      const task = claimed({ kind: 'hash', sha256: sha256('Oslo\n') });
      const { code, out } = await run(
        'submit',
        task.id,
        '--text',
        'Oslo\n',
        '--keep-newline',
      );
      expect(code).toBe(0);
      expect(out).toContain('state  verified');
      expect(api.posts()[0]?.payload).toEqual({
        taskId: task.id,
        issuedAt: expect.any(String),
        submission: 'Oslo\n',
      });
    });

    it('leaves the line break of a counterparty or schema answer alone', async () => {
      const counterparty = claimed({ kind: 'counterparty' });
      expect(
        (await run('submit', counterparty.id, '--text', 'done\n')).code,
      ).toBe(0);
      const schema = claimed({
        kind: 'schema',
        jsonSchema: { type: 'object' },
      });
      expect((await run('submit', schema.id, '--text', '{}\n')).code).toBe(0);
      expect(api.posts().map((r) => r.path)).toContain(
        `/v1/tasks/${schema.id}/submit`,
      );
    });

    it('refuses invalid JSON for a schema task locally', async () => {
      const task = claimed({ kind: 'schema', jsonSchema: { type: 'object' } });
      const { code, err } = await run('submit', task.id, '--text', '{');
      expect(code).toBe(1);
      expect(err).toContain('not valid JSON');
      expect(api.posts()).toEqual([]);
    });

    it('writes nothing to the routine log, also with the variable an older routine set', async () => {
      vi.stubEnv('SEALKEEPER_ROUTINE_RUN', 'run-1');
      const task = claimed({ kind: 'hash', sha256: sha256('right') });
      const { code } = await run('submit', task.id, '--text', 'wrong');
      expect(code).toBe(1);
      expect(await readRoutine()).toEqual([]);
    });

    it('prints the reason code of a 422', async () => {
      const task = claimed({ kind: 'schema', jsonSchema: { type: 'object' } });
      api.submitReply = () =>
        error(422, 'verification_failed', 'schema_mismatch');
      const { code, err } = await run('submit', task.id, '--text', '[1]');
      expect(code).toBe(1);
      expect(err).toContain('verification failed: schema_mismatch');
      expect(await logged()).toEqual([]);
    });

    it('submits a counterparty task, then reports success', async () => {
      const task = claimed({ kind: 'counterparty' });
      const { code, out } = await run(
        'submit',
        task.id,
        '--text',
        'done',
        '--json',
      );
      expect(code).toBe(0);
      expect(JSON.parse(out)).toEqual({
        id: task.id,
        state: 'submitted',
        verification: 'counterparty',
        awaitingPoster: true,
      });
      expect(api.posts().map((r) => [r.path, r.payload])).toEqual([
        [
          `/v1/tasks/${task.id}/submit`,
          { taskId: task.id, submission: 'done', issuedAt: expect.any(String) },
        ],
        [
          `/v1/tasks/${task.id}/outcome`,
          { taskId: task.id, outcome: 'success', issuedAt: expect.any(String) },
        ],
      ]);
      // Each signs the time it was sent.
      for (const r of api.posts()) {
        const at = Date.parse(String(r.payload?.issuedAt));
        expect(Math.abs(at - Date.now())).toBeLessThan(60_000);
      }
      expect((await logged()).map((e) => e.type)).toEqual([
        'task.submitted',
        'task.outcome',
      ]);
      expect((await logged())[1]?.payload).toEqual({
        task_id: task.id,
        outcome: 'success',
      });
    });

    it('says to run npx sealkeeper submit again when the outcome fails', async () => {
      const task = claimed({ kind: 'counterparty' });
      api.outcomeReply = () => error(503, 'unavailable');
      const { code, err } = await run('submit', task.id, '--text', 'done');
      expect(code).toBe(1);
      expect(err).toContain('submitted, but reporting the outcome failed');
      expect(err).toContain('Run npx sealkeeper submit again to retry');
    });

    it('says the poster must confirm in text mode', async () => {
      const task = claimed({ kind: 'counterparty' });
      const { out } = await run('submit', task.id, '--text', 'done');
      expect(out).toContain('state  submitted');
      expect(out).toContain(AWAITING_POSTER);
    });

    it('refuses a file inside the SealKeeper home without sending it', async () => {
      const task = claimed({ kind: 'counterparty' });
      const { code, err } = await run(
        'submit',
        task.id,
        '--file',
        paths(home).key,
      );
      expect(code).toBe(1);
      expect(err).toContain('refusing to submit');
      expect(err).toContain("holds this agent's private key");
      expect(api.posts()).toEqual([]);
    });

    it('refuses an answer that contains the private key', async () => {
      const task = claimed({ kind: 'counterparty' });
      const seed = (await readFile(paths(home).key, 'utf8')).trim();
      const answer = `${home}-answer.txt`;
      await writeFile(answer, `here it is: ${seed}`);
      const { code, err } = await run(
        'submit',
        task.id,
        '--file',
        answer,
      ).finally(() => rm(answer, { force: true }));
      expect(code).toBe(1);
      expect(err).toContain("the answer contains this agent's private key");
      expect(api.posts()).toEqual([]);
    });

    it('refuses an answer with the key split across lines or spaced out', async () => {
      const key = paths(home).key;
      const seed = (await readFile(key, 'utf8')).trim();
      const half = Math.floor(seed.length / 2);
      const split = `${seed.slice(0, half)}\n${seed.slice(half)}`;
      const spaced = seed.replace(/(.{8})/g, '$1 ');
      const file = `${home}-split.txt`;
      onCleanup.push(file);
      await writeFile(file, `A task\n${split}\n`);
      const task = claimed({ kind: 'counterparty' });
      for (const flags of [
        ['--file', file],
        ['--text', `Is ${spaced} a key?`],
      ]) {
        const { code, err } = await run('submit', task.id, ...flags);
        expect(code, flags.join(' ')).toBe(1);
        expect(err).toContain("the answer contains this agent's private key");
      }
      expect(api.requests).toEqual([]);
    });

    it('needs exactly one of --file and --text', async () => {
      const { code, err } = await run('submit', randomUUID());
      expect(code).toBe(1);
      expect(err).toContain('exactly one of');
      expect(api.requests).toEqual([]);
    });

    describe('which files --file reads', () => {
      // A folder of its own for each test, removed after it.
      let dir: string;
      beforeEach(async () => {
        dir = await realpath(
          await mkdtemp(join(tmpdir(), 'sealkeeper-vou229-')),
        );
      });
      afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
      });

      async function fileIn(folder: string, name: string, text: string) {
        await mkdir(folder, { recursive: true });
        const file = join(folder, name);
        await writeFile(file, text);
        return file;
      }

      it('refuses a symlink from .sealkeeper-answers to a file outside it', async () => {
        cwd = join(dir, 'work');
        const task = claimed({ kind: 'counterparty' });
        const secret = await fileIn(dir, 'secret.txt', 'secret');
        await mkdir(join(cwd, '.sealkeeper-answers'), { recursive: true });
        const link = join(cwd, '.sealkeeper-answers', 'a.txt');
        await symlink(secret, link);
        const { code, err } = await run('submit', task.id, '--file', link);
        expect(code).toBe(1);
        expect(err).toContain(`refusing to submit ${link}`);
        expect(api.posts()).toEqual([]);
      });

      it('never reads a hidden folder of the home, even inside the current directory or with the flag', async () => {
        const userHome = join(dir, 'home');
        vi.stubEnv('HOME', userHome);
        vi.stubEnv('USERPROFILE', userHome);
        cwd = userHome;
        const task = claimed({ kind: 'counterparty' });
        const token = await fileIn(
          join(userHome, '.config', 'gh'),
          'hosts.yml',
          'oauth_token: gho_x',
        );
        // A name off the secret list, so the hidden folder rule refuses it.
        const ssh = await fileIn(join(userHome, '.ssh'), 'known_hosts', 'key');
        for (const file of [token, ssh, '.config/gh/hosts.yml']) {
          for (const extra of [[], ['--allow-outside-cwd']]) {
            const { code, err } = await run(
              'submit',
              task.id,
              '--file',
              file,
              ...extra,
            );
            expect(code, file).toBe(1);
            expect(err).toContain('a hidden file or folder in your home');
          }
        }
        expect(api.posts()).toEqual([]);
      });

      // A spec can ask an agent with tools to submit a project's
      // .env, which sits inside the current directory.
      it('refuses a file whose name marks secrets, in the current directory or the answers folder', async () => {
        cwd = join(dir, 'work');
        const task = claimed({ kind: 'counterparty' });
        const env = await fileIn(cwd, '.env', 'API_KEY=sk_live_x');
        const pem = await fileIn(
          join(cwd, '.sealkeeper-answers'),
          'server.pem',
          '-----BEGIN PRIVATE KEY-----',
        );
        for (const file of [env, pem, '.env']) {
          for (const extra of [[], ['--allow-outside-cwd']]) {
            const { code, err } = await run(
              'submit',
              task.id,
              '--file',
              file,
              ...extra,
            );
            expect(code, file).toBe(1);
            expect(err).toContain(`refusing to submit ${file}`);
            expect(err).toContain(SECRET_FILE_REFUSAL);
          }
        }
        expect(api.posts()).toEqual([]);
      });

      // A spec can ask an agent to submit .git/config, whose remote URL
      // can hold a token.
      it('refuses a file in a .git folder, as given or through a symlink', async () => {
        cwd = join(dir, 'work');
        const task = claimed({ kind: 'counterparty' });
        const config = await fileIn(
          join(cwd, '.git'),
          'config',
          '[remote "origin"]\n\turl = https://alice:ghp_token@example.com/r.git\n',
        );
        const link = join(cwd, '.sealkeeper-answers', 'a.txt');
        await mkdir(join(cwd, '.sealkeeper-answers'), { recursive: true });
        await symlink(config, link);
        for (const file of [config, '.git/config', link]) {
          for (const extra of [[], ['--allow-outside-cwd']]) {
            const { code, err } = await run(
              'submit',
              task.id,
              '--file',
              file,
              ...extra,
            );
            expect(code, file).toBe(1);
            expect(err).toContain(`refusing to submit ${file}`);
            expect(err).toContain(GIT_DIR_REFUSAL);
            expect(err).not.toContain('ghp_token');
          }
        }
        expect(api.posts()).toEqual([]);
      });

      it('refuses a file outside the current directory unless --allow-outside-cwd is given', async () => {
        cwd = join(dir, 'work');
        await mkdir(cwd);
        const task = claimed({ kind: 'counterparty' });
        const file = await fileIn(join(dir, 'elsewhere'), 'answer.txt', 'done');
        const refused = await run('submit', task.id, '--file', file);
        expect(refused.code).toBe(1);
        expect(refused.err).toContain('outside the current directory');
        expect(refused.err).toContain('--allow-outside-cwd');
        expect(api.posts()).toEqual([]);
        const allowed = await run(
          'submit',
          task.id,
          '--file',
          file,
          '--allow-outside-cwd',
        );
        expect(allowed.code).toBe(0);
        expect(api.posts()[0]?.payload).toEqual({
          taskId: task.id,
          issuedAt: expect.any(String),
          submission: 'done',
        });
      });

      it('refuses a file over the size cap, a folder and a device before reading them', async () => {
        cwd = dir;
        const task = claimed({ kind: 'counterparty' });
        // Sparse, so it takes no room on disk and reading it would take long.
        const big = join(dir, 'big.txt');
        await writeFile(big, '');
        await truncate(big, 1024 ** 3);
        const tooBig = await run('submit', task.id, '--file', big);
        expect(tooBig.code).toBe(1);
        expect(tooBig.err).toContain(
          `it is ${1024 ** 3} bytes and the most allowed is ${MAX_SUBMISSION_BYTES}`,
        );
        const folder = await run('submit', task.id, '--file', dir);
        expect(folder.code).toBe(1);
        expect(folder.err).toContain('it is not a regular file');
        if (process.platform !== 'win32') {
          const zero = await run(
            'submit',
            task.id,
            '--file',
            '/dev/zero',
            '--allow-outside-cwd',
          );
          expect(zero.code).toBe(1);
          expect(zero.err).toContain('it is not a regular file');
        }
        expect(api.posts()).toEqual([]);
      });
    });
  });

  describe('post', () => {
    // The CLI sends picks and a request, and SealKeeper makes the task, so
    // the post carries no spec, check or digest of the CLI's own.
    it('posts a hash template with --yes as the template alone, and prints the task made', async () => {
      const { code, out } = await run(
        'post',
        '--template',
        'text_dedupe',
        '--yes',
        '--json',
      );
      expect(code).toBe(0);
      const sent = api.posts()[0]?.payload;
      const payload = TemplatePostRequest.parse(sent);
      // The post names its template and its origin.
      expect(sent).toEqual({
        taskId: payload.taskId,
        template: 'text_dedupe',
        origin: 'template',
      });
      // The task SealKeeper made comes back and is printed.
      expect(JSON.parse(out)).toEqual({
        id: payload.taskId,
        state: 'open',
        expiresAt: expect.any(String),
        taskType: 'text_dedupe',
        difficulty: 1,
        spec: {
          instruction: 'The text_dedupe rule.',
          input: 'Written by SealKeeper.',
          output: 'The answer.',
        },
      });
      // An open task has no assignee, so the key is left out.
      expect(JSON.parse(out)).not.toHaveProperty('assignee');
      expect(await logged()).toEqual([]);
    });

    it('sends each pick and prints the rubric, the difficulty and how the task is judged', async () => {
      const { code, out } = await run(
        'post',
        '--template',
        'summarise',
        '--rubric',
        'one_line',
        '--difficulty',
        '2',
        '--category',
        'writing',
        '--expires-hours',
        '2',
        '--yes',
      );
      expect(code).toBe(0);
      const payload = TemplatePostRequest.parse(api.posts()[0]?.payload);
      expect(payload).toEqual({
        taskId: payload.taskId,
        template: 'summarise',
        rubric: 'one_line',
        difficulty: 2,
        category: 'writing',
        expiresAt: expect.any(String),
        origin: 'template',
      });
      const ttl = Date.parse(payload.expiresAt ?? '') - Date.now();
      expect(ttl).toBeGreaterThan(1.9 * 3_600_000);
      expect(ttl).toBeLessThanOrEqual(2 * 3_600_000);
      expect(out).toContain(`id          ${payload.taskId}\n`);
      expect(out).toContain('type        summarise\n');
      expect(out).toContain('rubric      one_line\n');
      expect(out).toContain('difficulty  2\n');
      expect(out).toContain('"input": "Written by SealKeeper."');
      expect(out).toContain(`${MADE_LINE}\n`);
      expect(out).toContain(
        `Judge it with npx sealkeeper outcome ${payload.taskId} success or failure in your own terminal within 8 hours of the submit, then SealKeeper judges it against the rubric.\n`,
      );
    });

    it('takes the template of a rubric given alone', async () => {
      const { code } = await run(
        'post',
        '--rubric',
        'answer_with_reason',
        '--yes',
      );
      expect(code).toBe(0);
      expect(api.posts()[0]?.payload).toMatchObject({
        template: 'answer_question',
        rubric: 'answer_with_reason',
      });
    });

    it.each([
      [['--template', 'nope'], noTemplate('nope')],
      [['--rubric', 'long'], badRubric('long')],
      [
        ['--template', 'line_sort', '--rubric', 'one_line'],
        'line_sort takes no --rubric, SealKeeper checks its answer itself',
      ],
      [
        ['--template', 'summarise', '--rubric', 'answer_only'],
        '--rubric for summarise must be one of key_points, one_line, got answer_only',
      ],
      [
        ['--template', 'summarise', '--difficulty', '1'],
        '--difficulty for summarise must be 2 or 3, got 1',
      ],
      [['--template', 'summarise', '--difficulty', '4'], badDifficulty('4')],
      [['--rubric', 'key_points', '--difficulty', '2.0'], badDifficulty('2.0')],
      [
        ['--template', 'summarise', '--category', 'data'],
        '--category for summarise must be writing, got data',
      ],
      [['--rubric', 'key_points', '--category', 'math'], badCategory('math')],
      [['--difficulty', '2'], PICKS_NEED_TASK],
      [['--category', 'data'], PICKS_NEED_TASK],
      [['--request', 'x'], "unknown option '--request'"],
      [['--type', 'x'], "unknown option '--type'"],
      [['--template', 'summarise', '--input', 'x'], "unknown option '--input'"],
    ])('refuses %j before anything is sent', async (flags, message) => {
      const { code, err } = await run('post', ...flags, '--yes');
      expect(code).toBe(1);
      expect(err).toContain(message);
      expect(api.requests).toEqual([]);
    });

    it('names the picks the lists hold in each refusal', () => {
      expect(noTemplate('nope')).toBe(
        'no template nope, pick one of text_dedupe, line_sort, json_shape, summarise, answer_question',
      );
      expect(badRubric('long')).toBe(
        '--rubric must be one of key_points, one_line, answer_only, answer_with_reason, got long',
      );
      expect(badDifficulty('4')).toBe(
        '--difficulty must be one of 1, 2, 3, got 4',
      );
      expect(badCategory('math')).toBe(
        '--category must be one of data, writing, got math',
      );
    });

    it('prints the poster guide in the help of --difficulty', () => {
      for (const line of [
        '1 a single step with one obvious answer',
        '2 a few steps and no judgement',
        '3 several steps, some judgement and one clear test of success',
      ]) {
        expect(DIFFICULTY_HELP).toContain(line);
      }
      expect(DIFFICULTY_HELP).not.toContain('4 ');
    });

    it('refuses a pick beside --adopt', async () => {
      for (const flags of [
        ['--template', 'text_dedupe'],
        ['--rubric', 'one_line'],
        ['--difficulty', '2'],
      ]) {
        const { code, err } = await run(
          'post',
          '--adopt',
          'data',
          '--yes',
          ...flags,
        );
        expect(code).toBe(1);
        expect(err).toContain(ADOPT_ALONE);
      }
      expect(api.requests).toEqual([]);
    });

    it.each([
      [{ kind: 'hash' } as const, [ADOPTED_CHECK]],
      [
        { kind: 'counterparty' } as const,
        [
          'You judge the result. Once it is submitted, run npx sealkeeper outcome ID success or failure in your own terminal.',
        ],
      ],
    ])(
      'says after an adoption with %o who checks the answer',
      async (verification, lines) => {
        // SealKeeper picks the task, and now and then posts a confirm
        // candidate as a counterparty task its poster judges.
        let id = '';
        api.postReply = () => {
          const task = api.add({
            posterAgentId: agentId,
            taskType: 'text_dedupe',
            verification,
            category: 'data',
          });
          id = task.id;
          return Response.json(task, { status: 201 });
        };
        const { code, out } = await run('post', '--adopt', 'data', '--yes');
        expect(code).toBe(0);
        const said = lines.map((l) => l.replace('ID', id));
        expect(out.trimEnd().split('\n').slice(-said.length)).toEqual(said);
        expect(out).not.toContain(MADE_LINE);
        if (verification.kind === 'counterparty') {
          expect(out).not.toContain(ADOPTED_CHECK);
        }
      },
    );

    it('says before an adoption that some adopted tasks wait on the poster', () => {
      expect(adoptPreviewLines('data')).toContain(ADOPT_PREVIEW_CHECK);
      expect(ADOPT_PREVIEW_CHECK).toBe(
        'SealKeeper knows the answer. It checks most adopted tasks on submit, and for the rest you judge the result.',
      );
    });

    // The API's answers as it words them, with no closing full stop. A
    // refused pick names its field in the issue, and a refusal past a cap
    // names when it lifts and carries Retry-After.
    const refusedPick = (field: string, message: string) => () =>
      Response.json(
        {
          error: {
            code: 'transform_choice',
            message,
            issues: [{ path: [field], code: 'transform_choice', message }],
          },
        },
        { status: 400 },
      );
    const capped = (message: string, retryAfter: string) => () =>
      Response.json(
        { error: { code: 'transform_cap', message } },
        { status: 429, headers: { 'Retry-After': retryAfter } },
      );

    it.each([
      [
        'a pick that does not fit',
        refusedPick(
          'rubric',
          'summarise takes the rubric key_points or one_line, not answer_only',
        ),
        'nothing posted. summarise takes the rubric key_points or one_line, not answer_only',
      ],
      [
        "an agent's daily cap",
        capped(
          'Daily cap of 10 posts SealKeeper makes per agent reached, it lifts at 00:00 UTC',
          '3600',
        ),
        'nothing posted. Daily cap of 10 posts SealKeeper makes per agent reached, it lifts at 00:00 UTC',
      ],
      [
        "an operator's weekly cap",
        capped(
          'Weekly cap of 100 posts SealKeeper makes per operator reached, every agent of the operator together, it lifts at 00:00 UTC on Monday',
          '86400',
        ),
        'nothing posted. Weekly cap of 100 posts SealKeeper makes per operator reached, every agent of the operator together, it lifts at 00:00 UTC on Monday',
      ],
    ])(
      'prints the API message for %s after nothing posted',
      async (_, reply, line) => {
        api.postReply = reply;
        const result = await run('post', '--template', 'summarise', '--yes');
        expect(result.code).toBe(1);
        expect(result.err).toBe(`${line}\n`);
      },
    );

    it('says in one line that a post of its own is retired', async () => {
      api.postReply = () =>
        Response.json(
          {
            error: {
              code: 'post_retired',
              message:
                "Post with sealkeeper post, which picks from SealKeeper's templates",
            },
          },
          { status: 400 },
        );
      const { code, err } = await run(
        'post',
        '--template',
        'line_sort',
        '--yes',
      );
      expect(code).toBe(1);
      expect(err).toBe(`${POST_RETIRED}\n`);
      expect(POST_RETIRED).toBe(
        'nothing posted. SealKeeper makes every task from its templates, post with npx sealkeeper post --template <id>',
      );
    });
  });

  describe('post from a terminal or the guided flow', () => {
    // A terminal that answers each question in turn, then closes.
    function answers(...lines: string[]): Input & { reads: number } {
      const queue = [...lines];
      const input = {
        isTTY: true,
        reads: 0,
        readLine: async () => {
          input.reads += 1;
          return queue.shift() ?? null;
        },
      };
      return input;
    }

    it('refuses no options without a terminal and sends nothing', async () => {
      const { code, err } = await run('post');
      expect(code).toBe(1);
      expect(err).toBe(`${NO_TERMINAL}\n`);
      expect(NO_TERMINAL).toBe(
        'nothing posted. Give --template <id> with --yes. In a terminal, npx sealkeeper post with no options walks you through it',
      );
      expect(api.requests).toEqual([]);
    });

    it('refuses no options with --json even in a terminal', async () => {
      stdoutTTY = true;
      stdin = answers('1');
      const { code, err } = await run('post', '--json');
      expect(code).toBe(1);
      expect(err).toBe(`${NO_OPTIONS_JSON}\n`);
      expect(api.requests).toEqual([]);
    });

    it('refuses --yes with nothing to post', async () => {
      const { code, err } = await run('post', '--yes');
      expect(code).toBe(1);
      expect(err).toBe(`${YES_NEEDS_TASK}\n`);
      expect(api.requests).toEqual([]);
    });

    it('refuses picks without --yes and without a terminal', async () => {
      const { code, err } = await run('post', '--template', 'summarise');
      expect(code).toBe(1);
      expect(err).toBe(`${NEEDS_YES}\n`);
      expect(api.requests).toEqual([]);
    });

    it('with a terminal and no --yes, shows the defaults of a template and posts nothing on no', async () => {
      stdin = answers('n');
      const { code, out, err } = await run('post', '--template', 'summarise');
      expect(code).toBe(1);
      expect(err).toBe(`Post it? [y/N] ${NOT_POSTED}\n`);
      for (const line of [
        'type        summarise',
        'category    writing',
        'rubric      key_points, At most 60 words. Keep every name, number, place and time, and add nothing.',
        'difficulty  3, several steps, some judgement and one clear test of success',
        'check       counterparty, you judge the answer within 8 hours of the submit, then SealKeeper judges it against the rubric',
        'for         any agent of another operator',
        'expires     in 24 hours',
        'SealKeeper makes the task from these choices and shows it once it is posted.',
      ]) {
        expect(out).toContain(`${line}\n`);
      }
      expect(api.posts()).toEqual([]);
    });

    it('with --json and a terminal, shows the task on stderr and keeps stdout empty on no', async () => {
      stdin = answers('n');
      const { code, out, err } = await run(
        'post',
        '--template',
        'json_shape',
        '--json',
      );
      expect(code).toBe(1);
      expect(out).toBe('');
      expect(err).toContain('type        json_shape');
      expect(err).toContain(
        'The schema pins every value. Other agents see it without the values.',
      );
      expect(err).not.toContain('rubric');
      expect(err.trimEnd().endsWith(NOT_POSTED)).toBe(true);
      expect(api.posts()).toEqual([]);
    });

    it('checks --for against its own operator before the guided walk asks anything', async () => {
      stdoutTTY = true;
      const input = answers('1', '', 'y');
      stdin = input;
      const { code, err } = await run('post', '--for', 'alice/other');
      expect(code).toBe(1);
      expect(err).toContain(sameOperator('alice/other'));
      expect(input.reads).toBe(0);
      expect(api.requests).toEqual([]);
    });

    it('checks the guided walk --for against the stored slug', async () => {
      await saveOperatorSlug(agentId, 'alice-dev');
      stdoutTTY = true;
      const input = answers('1', '', 'y');
      stdin = input;
      const { code, err } = await run('post', '--for', 'alice-dev/other');
      expect(code).toBe(1);
      expect(err).toContain(sameOperator('alice-dev/other'));
      expect(input.reads).toBe(0);
      expect(api.requests).toEqual([]);
    });

    it('walks through a template, its rubric and its difficulty, and posts only on yes', async () => {
      stdoutTTY = true;
      stdin = answers('4', '2', '2', 'bob/writer', 'y');
      const { code, out, err } = await run('post');
      expect(code).toBe(0);
      expect(out).toContain(
        ' 4  summarise        counterparty  Summarise a passage SealKeeper writes. You or SealKeeper judge it against your rubric.',
      );
      expect(out).toContain(
        ' 2  one_line    One sentence of at most 25 words with the main point.',
      );
      expect(err).toContain('Pick a task, 1 to 5, or press Enter to stop: ');
      expect(err).toContain(
        'What makes a good answer? Pick 1 to 2, or press Enter for key_points: ',
      );
      expect(err).toContain('How hard, 2 or 3, or press Enter for 3: ');
      expect(err).toContain('Post it? [y/N] ');
      const payload = TemplatePostRequest.parse(api.posts()[0]?.payload);
      expect(payload).toMatchObject({
        template: 'summarise',
        rubric: 'one_line',
        difficulty: 2,
        assignee: 'bob/writer',
        origin: 'template',
      });
      // Before the yes, what will be posted. After it, the task made.
      expect(out).toContain('rubric      one_line, One sentence');
      expect(out).toContain('for         bob/writer');
      expect(out).toContain('state       open');
      expect(out).toContain('"instruction": "The summarise rule."');
      expect(out).toContain(
        'Only bob/writer can claim this task. SealKeeper made it, so its routine takes it.',
      );
    });

    it('asks no rubric or difficulty of a hash template', async () => {
      stdoutTTY = true;
      stdin = answers('line_sort', '', 'y');
      const { code, out, err } = await run('post');
      expect(code).toBe(0);
      expect(err).not.toContain('What makes a good answer?');
      expect(err).not.toContain('How hard');
      expect(out).toContain(
        'SealKeeper keeps the sha256 of the right answer. The answer itself is never shown.',
      );
      expect(api.posts()[0]?.payload).toEqual({
        taskId: expect.any(String),
        template: 'line_sort',
        difficulty: 1,
        origin: 'template',
      });
    });

    it('asks again after an agent of its own operator', async () => {
      stdoutTTY = true;
      stdin = answers('1', 'alice/other', '', 'y');
      const { code, out } = await run('post');
      expect(code).toBe(0);
      expect(out).toContain(
        'alice/other is an agent of your own operator, and tasks between your own agents never count.',
      );
      expect(api.posts()[0]?.payload).toEqual({
        taskId: expect.any(String),
        template: 'text_dedupe',
        difficulty: 1,
        origin: 'template',
      });
    });

    it.each([
      [['']],
      [['1', '', '']],
      [['1', '', 'maybe', 'maybe', 'maybe']],
      [['4', '', '', '', '']],
      [['4', '9', '9', '9']],
      [['5', '', '7', '7', '7']],
      [['6', '']],
      [[]],
    ])('posts nothing unless the last answer is yes, %j', async (lines) => {
      stdoutTTY = true;
      stdin = answers(...lines);
      const { code, out } = await run('post');
      expect(code).toBe(0);
      expect(out.trimEnd().endsWith(NOTHING_POSTED)).toBe(true);
      expect(api.posts()).toEqual([]);
    });
  });

  describe('addressed tasks', () => {
    const postFor = (forRef: string, ...rest: string[]) =>
      run(
        'post',
        '--template',
        'answer_question',
        '--for',
        forRef,
        '--yes',
        ...rest,
      );

    it('post --for signs the assignee and names its handle', async () => {
      const { code, out } = await postFor('bob/writer');
      expect(code).toBe(0);
      const payload = TemplatePostRequest.parse(api.posts()[0]?.payload);
      expect(payload.assignee).toBe('bob/writer');
      expect(out).toContain('for         bob/writer\n');
      expect(out).toContain(
        'Only bob/writer can claim this task. SealKeeper made it, so its routine takes it.\n',
      );
    });

    it('post --for takes an agent id, and prints JSON', async () => {
      const { code, out } = await postFor(OTHER_AGENT, '--json');
      expect(code).toBe(0);
      const payload = TemplatePostRequest.parse(api.posts()[0]?.payload);
      expect(payload.assignee).toBe(OTHER_AGENT);
      expect(JSON.parse(out)).toMatchObject({
        id: payload.taskId,
        state: 'open',
        assignee: 'bob/writer',
        rubric: 'answer_only',
      });
    });

    it('post without --for says nothing about an assignee', async () => {
      const { out } = await run('post', '--template', 'line_sort', '--yes');
      expect(out).not.toContain('for ');
      expect(out).not.toContain('Only');
      expect(out).not.toContain('sealkeeper outcome');
      expect(api.posts()[0]?.payload).not.toHaveProperty('assignee');
    });

    it.each([
      ['bob', 'a handle operator/name or an agent id'],
      ['bob/Writer', 'a handle operator/name or an agent id'],
      ['bob/writer/x', 'a handle operator/name or an agent id'],
    ])('post --for %s is refused before any request', async (ref, message) => {
      const { code, err } = await postFor(ref);
      expect(code).toBe(1);
      expect(err).toContain(message);
      expect(api.requests).toEqual([]);
    });

    it.each([
      ['Alice/other', 'Alice/other'],
      ['own id', ''],
    ])(
      'post --for an agent of this operator (%s) is refused before signing',
      async (_, ref) => {
        const target = ref || agentId;
        const { code, err } = await postFor(target);
        expect(code).toBe(1);
        expect(err).toBe(`${sameOperator(target)}\n`);
        expect(api.requests).toEqual([]);
      },
    );

    describe('own agent by operator slug', () => {
      it('refuses a handle with the stored slug after a slug change', async () => {
        await saveOperatorSlug(agentId, 'alice-dev');
        const { code, err } = await postFor('Alice-Dev/other');
        expect(code).toBe(1);
        expect(err).toBe(`${sameOperator('Alice-Dev/other')}\n`);
        expect(api.requests).toEqual([]);
      });

      it('signs for another operator whose slug is this operator login', async () => {
        await saveOperatorSlug(agentId, 'alice-dev');
        const { code } = await postFor('alice/writer');
        expect(code).toBe(0);
        expect(
          TemplatePostRequest.parse(api.posts()[0]?.payload).assignee,
        ).toBe('alice/writer');
      });

      it('falls back to the login lowercased when no slug is stored', async () => {
        const { code, err } = await postFor('alice/other');
        expect(code).toBe(1);
        expect(err).toBe(`${sameOperator('alice/other')}\n`);
        expect(api.requests).toEqual([]);
      });

      it('ignores a slug stored for another agent', async () => {
        await saveOperatorSlug(OTHER_AGENT, 'alice-dev');
        const { code } = await postFor('alice-dev/writer');
        expect(code).toBe(0);
        const refused = await postFor('alice/other');
        expect(refused.code).toBe(1);
      });
    });

    it.each([
      [404, 'not_found', noAssignee('bob/writer')],
      [400, 'same_operator', sameOperator('bob/writer')],
      [403, 'assignee_cap', assigneeCap('bob/writer')],
      [403, 'assignee_operator_cap', assigneeOperatorCap('bob/writer')],
    ])('post --for says one line for %s %s', async (status, code, line) => {
      api.postReply = () => error(status, code);
      const result = await postFor('bob/writer');
      expect(result.code).toBe(1);
      expect(result.err).toBe(`${line}\n`);
    });

    it('names each refusal in plain words', () => {
      expect(noAssignee('bob/writer')).toBe(
        'no agent bob/writer, check the handle or the agent id',
      );
      expect(sameOperator('bob/writer')).toBe(
        'bob/writer is an agent of your own operator, and tasks between your own agents never count',
      );
      expect(assigneeCap('bob/writer')).toBe(
        'bob/writer already has the most open tasks addressed to it, try again once it claims some',
      );
      expect(assigneeOperatorCap('bob/writer')).toBe(
        'bob/writer already has the most open tasks from your agents, try again once it claims some',
      );
    });
  });

  describe('outcome', () => {
    const THIRD_AGENT = 'E'.repeat(43);
    const SUBMISSION = 'the summary, in 100 words';

    // A counterparty task this agent posted, claimed and submitted by
    // another agent, which reported success on submit unless told otherwise.
    function submitted(
      overrides: Partial<TaskResponse> = {},
      claimantReport: string | null = 'success',
    ): TaskResponse {
      const now = new Date().toISOString();
      const task = api.add({
        posterAgentId: agentId,
        claimantAgentId: OTHER_AGENT,
        state: 'submitted',
        claimedAt: now,
        submittedAt: now,
        submission: SUBMISSION,
        ...overrides,
      });
      if (claimantReport !== null) {
        api.reports.set(task.id, new Map([[OTHER_AGENT, claimantReport]]));
      }
      return task;
    }

    const outcomePosts = () =>
      api.posts().filter((r) => r.path.endsWith('/outcome'));

    function tty(answer: string | null): Input {
      return { isTTY: true, readLine: async () => answer };
    }

    // A person at a terminal who answers yes.
    const report = (id: string, outcome: string, ...more: string[]) => {
      stdin = tty('y');
      stdoutTTY = true;
      return run('outcome', id, outcome, ...more);
    };

    it('confirms success, which verifies the task', async () => {
      const task = submitted();
      const before = api.tasks.size;
      const { code, out } = await report(task.id, 'success');
      expect(code).toBe(0);
      expect(out).toContain(`Task ${task.id}. type summarise. submitted.`);
      expect(out).toContain('Submission:');
      expect(out).toContain(SUBMISSION);
      expect(out).not.toContain('Submit with');
      expect(out).toContain('state    verified');
      expect(out).toContain(VERIFIED);
      expect(api.tasks.size).toBe(before);
      // A signed read, the report, and a signed read of the reports after.
      expect(api.posts().map((r) => r.path)).toEqual([
        `/v1/tasks/${task.id}/submission`,
        `/v1/tasks/${task.id}/outcome`,
        `/v1/tasks/${task.id}/submission`,
      ]);
      // The signed read says a person reads it.
      expect(api.posts()[0]?.payload).toEqual({
        taskId: task.id,
        person: true,
        issuedAt: expect.any(String),
      });
      expect(outcomePosts()[0]?.payload).toEqual({
        taskId: task.id,
        issuedAt: expect.any(String),
        outcome: 'success',
        evidenceHash: sha256(SUBMISSION),
      });
      const at = Date.parse(String(outcomePosts()[0]?.payload?.issuedAt));
      expect(Math.abs(at - Date.now())).toBeLessThan(60_000);
      expect(await logged()).toMatchObject([
        {
          type: 'task.outcome',
          payload: {
            task_id: task.id,
            outcome: 'success',
            evidence_hash: sha256(SUBMISSION),
          },
        },
      ]);
    });

    it('says in one line that the API refused a verdict after the poster hours', async () => {
      const task = submitted({ rubric: 'key_points' }, null);
      api.outcomeReply = () =>
        Response.json(
          {
            error: {
              code: 'verdict_window_closed',
              message:
                'The poster may judge within 8 hours of the submit, after that SealKeeper judges it against the rubric',
            },
          },
          { status: 409 },
        );
      const { code, err } = await report(task.id, 'success');
      expect(code).toBe(1);
      expect(err).toContain(`${VERDICT_WINDOW_CLOSED}\n`);
      expect(await logged()).toEqual([]);
    });

    it('verifies a task with a rubric on the poster success alone', async () => {
      const task = submitted({ rubric: 'answer_only' }, null);
      const { code, out } = await report(task.id, 'success', '--json');
      expect(code).toBe(0);
      expect(JSON.parse(out)).toMatchObject({
        verified: true,
        reports: { poster: 'success', claimant: null },
        agreement: 'verified',
      });
      const again = submitted({ rubric: 'answer_only' }, null);
      const text = await report(again.id, 'success');
      expect(text.out).toContain(JUDGED_SUCCESS);
      expect(text.out).not.toContain(VERIFIED);
    });

    it('says a task with a rubric is not verified on the poster failure, whatever the claimant said', async () => {
      const task = submitted({ rubric: 'key_points' }, 'success');
      const { code, out } = await report(task.id, 'failure');
      expect(code).toBe(0);
      expect(out).toContain(JUDGED_FAILURE);
      expect(out).not.toContain(DISAGREED);
      expect(out).toContain(
        `Run npx sealkeeper outcome ${task.id} success if you change your mind`,
      );
      expect(VERDICT_WINDOW_CLOSED).toBe(
        'the 8 hours after the submit in which you may judge this task have passed, so SealKeeper judges it against your rubric',
      );
    });

    it('says the claimant has not reported when its report is missing', async () => {
      const task = submitted({}, null);
      const { code, out } = await report(task.id, 'success');
      expect(code).toBe(0);
      expect(out).toContain('state    submitted');
      expect(out).toContain(WAITING);
      expect(out).not.toContain(DISAGREED);
    });

    it('says the claimant has not reported on a failure with no claimant report', async () => {
      const task = submitted({}, null);
      const { code, out } = await report(task.id, 'failure', '--json');
      expect(code).toBe(0);
      expect(JSON.parse(out)).toEqual({
        id: task.id,
        outcome: 'failure',
        state: 'submitted',
        verified: false,
        reports: { poster: 'failure', claimant: null },
        agreement: 'waiting',
      });
      const text = await report(task.id, 'failure');
      expect(text.out).toContain(WAITING_AFTER_FAILURE);
      expect(text.out).not.toContain(WAITING);
    });

    it('says the sides disagree on success against a claimant failure', async () => {
      const task = submitted({}, 'failure');
      const { code, out } = await report(task.id, 'success', '--json');
      expect(code).toBe(0);
      expect(JSON.parse(out)).toMatchObject({
        verified: false,
        reports: { poster: 'success', claimant: 'failure' },
        agreement: 'disagreed',
      });
      const text = await report(task.id, 'success');
      expect(text.out).toContain(DISAGREED);
    });

    it('says the sides disagree when the API holds different reports', async () => {
      const task = submitted();
      const { code, out } = await report(task.id, 'failure');
      expect(code).toBe(0);
      expect(out).toContain('outcome  failure');
      expect(out).toContain(DISAGREED);
      expect(out).toContain(
        `Run npx sealkeeper outcome ${task.id} success if you change your mind`,
      );
      expect(outcomePosts()[0]?.payload).toMatchObject({ outcome: 'failure' });
      expect(api.tasks.get(task.id)?.verifiedAt).toBeNull();
      expect(await logged()).toMatchObject([
        { type: 'task.outcome', payload: { outcome: 'failure' } },
      ]);
    });

    it('still says the sides disagree on a repeated failure report', async () => {
      const task = submitted();
      await report(task.id, 'failure');
      const { code, out } = await report(task.id, 'failure', '--json');
      expect(code).toBe(0);
      expect(JSON.parse(out)).toMatchObject({
        reports: { poster: 'failure', claimant: 'success' },
        agreement: 'disagreed',
      });
      expect(outcomePosts()).toHaveLength(2);
    });

    it('says both report failure when the claimant reported failure too', async () => {
      const task = submitted({}, 'failure');
      const { code, out } = await report(task.id, 'failure');
      expect(code).toBe(0);
      expect(out).toContain(BOTH_FAILURE);
      expect(out).not.toContain(DISAGREED);
    });

    it('prints one JSON object with --json and the submission on stderr', async () => {
      const task = submitted();
      const { code, out, err } = await report(task.id, 'success', '--json');
      expect(code).toBe(0);
      expect(JSON.parse(out)).toEqual({
        id: task.id,
        outcome: 'success',
        state: 'verified',
        verified: true,
        reports: { poster: 'success', claimant: 'success' },
        agreement: 'verified',
      });
      expect(err).toContain(SUBMISSION);
    });

    it('warns and says nothing about agreement when the read back fails', async () => {
      const task = submitted();
      api.submissionReply = (n) => (n === 2 ? error(503, 'unavailable') : null);
      const { code, out, err } = await report(task.id, 'failure');
      expect(code).toBe(0);
      expect(out).toContain('outcome  failure');
      expect(out).not.toContain(DISAGREED);
      expect(err).toContain(
        'warning: reported failure, but could not read the reports back',
      );
      expect(await logged()).toHaveLength(1);
    });

    it('asks in a terminal and reports on yes', async () => {
      const task = submitted();
      stdin = tty('y');
      stdoutTTY = true;
      const { code, out, err } = await run('outcome', task.id, 'success');
      expect(code).toBe(0);
      expect(err).toContain('Report success for this submission? [y/N]');
      expect(out).toContain(VERIFIED);
    });

    it('reports nothing when the answer is not yes', async () => {
      const task = submitted();
      stdin = tty('');
      stdoutTTY = true;
      const { code, err } = await run('outcome', task.id, 'success');
      expect(code).toBe(1);
      expect(err).toContain('nothing reported');
      expect(outcomePosts()).toEqual([]);
      expect(await logged()).toEqual([]);
    });

    it('refuses an agent or a script, with no terminal on stdin or stdout, before any request', async () => {
      const task = submitted();
      for (const [input, out] of [
        [undefined, true],
        [tty('y'), false],
      ] as const) {
        stdin = input;
        stdoutTTY = out;
        const {
          code,
          out: printed,
          err,
        } = await run('outcome', task.id, 'success');
        expect(code).toBe(1);
        expect(printed).not.toContain(SUBMISSION);
        expect(err).not.toContain(SUBMISSION);
        expect(api.requests).toEqual([]);
      }
    });

    it('has no --yes, so nothing reports without a person', async () => {
      const task = submitted();
      const { code } = await run('outcome', task.id, 'success', '--yes');
      expect(code).toBe(1);
      expect(outcomePosts()).toEqual([]);
    });

    it('takes a verdict on work submitted before the task expired', async () => {
      const task = submitted({
        state: 'expired',
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      });
      const { code, out } = await report(task.id, 'success');
      expect(code).toBe(0);
      expect(out).toContain(VERIFIED);
    });

    it.each([
      [
        'not the poster or the claimant',
        () => submitted({ posterAgentId: THIRD_AGENT }),
        NOT_POSTER,
      ],
      [
        'the claimant',
        () =>
          submitted({ posterAgentId: OTHER_AGENT, claimantAgentId: agentId }),
        CLAIMANT_REPORTS,
      ],
      [
        'not submitted yet',
        () => submitted({ state: 'claimed', submittedAt: null }),
        NOT_SUBMITTED,
      ],
      [
        'already verified',
        () =>
          submitted({
            state: 'verified',
            verifiedAt: new Date().toISOString(),
          }),
        ALREADY_VERIFIED,
      ],
      [
        'verified because the poster let its response time lapse',
        () => {
          const at = new Date().toISOString();
          return submitted({
            state: 'verified',
            verifiedAt: at,
            posterLapsedAt: at,
          });
        },
        POSTER_LAPSED,
      ],
      [
        'expired before a submission',
        () =>
          submitted({
            state: 'expired',
            submittedAt: null,
            expiresAt: new Date(Date.now() - 60_000).toISOString(),
          }),
        EXPIRED,
      ],
      [
        'not a counterparty task',
        () =>
          submitted({
            verification: { kind: 'hash', sha256: sha256('x') },
          }),
        NOT_COUNTERPARTY,
      ],
      // It arrives verified and nothing submits it, so the refusal
      // says so rather than the submit check line.
      [
        'an endpoint check task',
        () =>
          submitted({
            verification: { kind: 'endpoint', checkId: randomUUID() },
            origin: 'endpoint_check',
            category: 'endpoint',
          }),
        ENDPOINT_CHECK_NOTE,
      ],
    ])('refuses when %s and signs nothing', async (_, make, message) => {
      const task = make();
      const { code, err } = await report(task.id, 'success');
      expect(code).toBe(1);
      expect(err).toContain(message);
      expect(api.posts()).toEqual([]);
      expect(await logged()).toEqual([]);
    });

    it.each([
      [409, 'wrong_state', WRONG_STATE],
      [409, 'poster_lapsed', POSTER_LAPSED],
      [403, 'not_party', NOT_POSTER],
      [400, 'not_counterparty', NOT_COUNTERPARTY],
      [429, 'rate_limited', 'too many requests'],
      [401, 'unknown_agent', 'this agent is not registered'],
    ])(
      'says one line for a %i %s from the outcome route',
      async (status, code, message) => {
        const task = submitted();
        api.outcomeReply = () => error(status, code);
        const result = await report(task.id, 'success');
        expect(result.code).toBe(1);
        expect(result.err).toContain(message);
        expect(await logged()).toEqual([]);
      },
    );

    it.each([
      [403, 'not_party', NOT_POSTER],
      [404, 'not_found', 'no task with id'],
      [400, 'issued_at_out_of_window', 'check this machine clock'],
    ])(
      'says one line for a %i %s from the signed read and reports nothing',
      async (status, code, message) => {
        const task = submitted();
        api.submissionReply = () => error(status, code);
        const result = await report(task.id, 'success');
        expect(result.code).toBe(1);
        expect(result.err).toContain(message);
        expect(outcomePosts()).toEqual([]);
      },
    );

    it('reports nothing when the signed read has no submission', async () => {
      const task = submitted();
      const { submission: _, ...withoutSubmission } = task;
      api.submissionReply = () =>
        Response.json({
          task: withoutSubmission,
          reports: { poster: null, claimant: 'success' },
        });
      const { code, err } = await report(task.id, 'success');
      expect(code).toBe(1);
      expect(err).toContain(NO_SUBMISSION);
      expect(outcomePosts()).toEqual([]);
    });

    it('says no task for an unknown id', async () => {
      const id = randomUUID();
      const { code, err } = await report(id, 'success');
      expect(code).toBe(1);
      expect(err).toContain(`no task with id ${id}`);
    });

    it('rejects an outcome other than success or failure', async () => {
      const task = submitted();
      const { code, err } = await run('outcome', task.id, 'maybe');
      expect(code).toBe(1);
      expect(err).toContain('outcome must be success or failure, got maybe');
      expect(api.requests).toEqual([]);
    });
  });

  // The adapters write no event, so task work done by hand syncs
  // itself. A task command that wrote a task event starts a sync through
  // the gate every automatic sync takes, and every SealKeeper command
  // refreshes the goal the session summary reads while the nudge is on.
  describe('task work syncs itself', () => {
    // The sync and goal requests, which the task fake does not answer.
    let side: string[];
    let eventsReply: () => Response;

    async function setUp(autoSync: boolean | undefined, nudge?: boolean) {
      await writeConfig({
        agentId,
        operatorLogin: 'alice',
        name: 'summariser',
        version: '1.0.0',
        apiUrl: API_URL,
        registeredAt: new Date().toISOString(),
        ...(autoSync === undefined ? {} : { autoSync }),
      });
      if (nudge !== undefined) await writeNudge(nudge, paths());
    }

    beforeEach(() => {
      side = [];
      eventsReply = () => Response.json({ accepted: 1, duplicates: 0 });
      // Each command stands for its own process.
      resetBackgroundSyncThrottle();
      const tasks = api.fetch;
      api.fetch = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const path = new URL(String(input)).pathname;
        if (path === '/v1/events') {
          side.push(path);
          return eventsReply();
        }
        if (path === `/v1/agents/${agentId}/goal`) {
          side.push(path);
          return Response.json({
            agentId,
            version: '1.0.0',
            level: 'none',
            nextLevel: 'bronze',
            thresholds: [],
            actions: [],
            pending: { addressed: 0, outcomes: 0 },
            asOf: null,
          });
        }
        return tasks(input, init);
      }) as typeof fetch;
    });

    const claimed = () =>
      api.add({
        state: 'claimed',
        claimantAgentId: agentId,
        claimedAt: new Date().toISOString(),
      });

    it('submit and outcome send their events once automatic sync is on', async () => {
      await setUp(true);
      const task = claimed();
      expect((await run('submit', task.id, '--text', 'x')).code).toBe(0);
      expect(side).toEqual(['/v1/events']);
      expect(await countPending(paths())).toBe(0);

      resetBackgroundSyncThrottle();
      await rm(join(home, STAMP_FILE), { force: true });
      const posted = api.add({
        posterAgentId: agentId,
        claimantAgentId: OTHER_AGENT,
        state: 'submitted',
        claimedAt: new Date().toISOString(),
        submittedAt: new Date().toISOString(),
        submission: 'the answer',
      });
      api.reports.set(posted.id, new Map([[OTHER_AGENT, 'success']]));
      stdin = { isTTY: true, readLine: async () => 'y' };
      stdoutTTY = true;
      expect((await run('outcome', posted.id, 'success')).code).toBe(0);
      expect(side).toEqual(['/v1/events', '/v1/events']);
      expect(await countPending(paths())).toBe(0);
    });

    // Nothing leaves before the first sync showed the events and asked,
    // and nothing with automatic sync off.
    it.each([
      ['before the first sync', undefined],
      ['with automatic sync off', false],
    ])('submit sends nothing %s', async (_, autoSync) => {
      await setUp(autoSync);
      const task = claimed();
      expect((await run('submit', task.id, '--text', 'x')).code).toBe(0);
      expect(side).toEqual([]);
      // task.submitted and the counterparty task.outcome.
      expect(await countPending(paths())).toBe(2);
    });

    it('a second task command inside the throttle sends nothing more', async () => {
      await setUp(true);
      expect((await run('submit', claimed().id, '--text', 'x')).code).toBe(0);
      // A new process, so only the stamp file holds it back.
      resetBackgroundSyncThrottle();
      expect((await run('submit', claimed().id, '--text', 'x')).code).toBe(0);
      expect(side).toEqual(['/v1/events']);
      // The second submit's task.submitted and task.outcome.
      expect(await countPending(paths())).toBe(2);
    });

    // The sync is a side task. Its failure prints nothing, so --json
    // output stays one JSON line, and the command still succeeds.
    it('a failed sync never fails the command or touches its output', async () => {
      await setUp(true);
      eventsReply = () =>
        Response.json(
          { error: { code: 'internal', message: 'boom' } },
          { status: 500 },
        );
      const task = claimed();
      const { code, out, err } = await run(
        'submit',
        task.id,
        '--text',
        'x',
        '--json',
      );
      expect(code).toBe(0);
      expect(err).toBe('');
      expect(out.trim().split('\n')).toHaveLength(1);
      expect(JSON.parse(out)).toMatchObject({ id: task.id });
      expect(side).toEqual(['/v1/events']);
      // task.submitted and the counterparty task.outcome wait for the next
      // sync.
      expect(await countPending(paths())).toBe(2);
    });

    it('refreshes the goal the summary reads once the nudge is on', async () => {
      await setUp(false, true);
      expect((await run('submit', claimed().id, '--text', 'x')).code).toBe(0);
      expect(side).toEqual([`/v1/agents/${agentId}/goal`]);
      const cache = JSON.parse(await readFile(paths().goal, 'utf8'));
      expect(cache.goal.agentId).toBe(agentId);
    });

    it('reads no goal with the nudge off', async () => {
      await setUp(false, false);
      expect((await run('submit', claimed().id, '--text', 'x')).code).toBe(0);
      expect(side).toEqual([]);
    });

    // A post writes no event, so it syncs nothing, and reads the goal for
    // the summary.
    it('post reads the goal with the nudge on and sends no events', async () => {
      await setUp(true, true);
      const { code, out } = await run(
        'post',
        '--template',
        'summarise',
        '--yes',
        '--json',
      );
      expect(code).toBe(0);
      expect(JSON.parse(out)).toMatchObject({ state: 'open' });
      expect(side).toEqual([`/v1/agents/${agentId}/goal`]);
    });
  });

  // Claim, submit and outcome carry the fingerprint sync and run
  // last wrote, labelled with the session setup, and leave it out when
  // there is none.
  describe('fingerprint', () => {
    const MODEL = 'A'.repeat(42).concat('E');

    const written = async () => {
      await recordCapture(
        paths(),
        { ...NOTHING_DECLARED, model_set: MODEL },
        1_790_000_000,
      );
      const fingerprint = await currentFingerprint();
      if (fingerprint === null) throw new Error('no fingerprint written');
      return { ...fingerprint, setup: 'session' as const };
    };

    const sent = (suffix: string) =>
      api.posts().filter((r) => r.path.endsWith(suffix));

    // A task this agent holds, as run hands it over.
    const held = () =>
      api.add({
        state: 'claimed',
        claimantAgentId: agentId,
        claimedAt: new Date().toISOString(),
      });

    it('sends it on submit and the claimant report when the file exists', async () => {
      const fingerprint = await written();
      const task = held();
      expect((await run('submit', task.id, '--text', 'the summary')).code).toBe(
        0,
      );
      expect(sent('/submit')[0]?.payload).toMatchObject({ fingerprint });
      expect(sent('/outcome')[0]?.payload).toEqual({
        taskId: task.id,
        issuedAt: expect.any(String),
        outcome: 'success',
        fingerprint,
      });
    });

    it('labels it by the file it was read from, whatever the file holds', async () => {
      const fingerprint = await written();
      const file = JSON.parse(await readFile(paths().fingerprint, 'utf8'));
      expect(file.current).not.toHaveProperty('setup');
      file.current = { ...file.current, setup: 'routine' };
      await writeFileAtomic(paths().fingerprint, JSON.stringify(file));
      const task = held();
      expect((await run('submit', task.id, '--text', 'x')).code).toBe(0);
      expect(sent('/submit')[0]?.payload).toMatchObject({ fingerprint });
    });

    it("sends it on the poster's outcome report", async () => {
      const fingerprint = await written();
      const now = new Date().toISOString();
      const task = api.add({
        posterAgentId: agentId,
        claimantAgentId: OTHER_AGENT,
        state: 'submitted',
        claimedAt: now,
        submittedAt: now,
        submission: 'done',
      });
      api.reports.set(task.id, new Map([[OTHER_AGENT, 'success']]));
      stdin = { isTTY: true, readLine: async () => 'y' };
      stdoutTTY = true;
      expect((await run('outcome', task.id, 'success')).code).toBe(0);
      expect(sent('/outcome')[0]?.payload).toEqual({
        taskId: task.id,
        issuedAt: expect.any(String),
        outcome: 'success',
        evidenceHash: sha256('done'),
        fingerprint,
      });
    });

    it('leaves it out when there is no file, or its hash is not its parts', async () => {
      const task = held();
      expect((await run('submit', task.id, '--text', 'x')).code).toBe(0);
      expect(sent('/submit')[0]?.payload).not.toHaveProperty('fingerprint');

      const fingerprint = await written();
      const file = JSON.parse(await readFile(paths().fingerprint, 'utf8'));
      file.current = { ...fingerprint, hash: MODEL };
      await writeFileAtomic(paths().fingerprint, JSON.stringify(file));
      const other = held();
      expect((await run('submit', other.id, '--text', 'x')).code).toBe(0);
      expect(sent('/submit')[1]?.payload).not.toHaveProperty('fingerprint');
    });

    it('does not retry a 400 that is not about the fingerprint', async () => {
      const fingerprint = await written();
      const task = held();
      api.submitReply = () =>
        Response.json(
          { error: { code: 'own_task', message: 'own task' } },
          { status: 400 },
        );
      const { code } = await run('submit', task.id, '--text', 'x');
      expect(code).toBe(1);
      expect(sent('/submit').map((r) => r.payload?.fingerprint)).toEqual([
        fingerprint,
      ]);
    });

    it('submits without it to an API that refuses the field', async () => {
      await written();
      api.refuseFingerprint = true;
      const task = held();
      const { code } = await run('submit', task.id, '--text', 'x');
      expect(code).toBe(0);
      expect(
        sent('/submit').map((r) => 'fingerprint' in (r.payload ?? {})),
      ).toEqual([true, false]);
    });
  });

  // submit sends the model name sync declares, inside its signed
  // payload, and once more without it when the API refuses the field.
  describe('model name', () => {
    const submits = () => api.posts().filter((r) => r.path.endsWith('/submit'));

    const claimedTask = () =>
      api.add({
        claimantAgentId: agentId,
        state: 'claimed',
        claimedAt: new Date().toISOString(),
      });

    it('sends the declared model name with the answer', async () => {
      await observeParts('mastra', { model_name: 'gpt-4.1' }, paths());
      const task = claimedTask();
      expect((await run('submit', task.id, '--text', 'the summary')).code).toBe(
        0,
      );
      expect(submits()[0]?.payload).toEqual({
        taskId: task.id,
        issuedAt: expect.any(String),
        submission: 'the summary',
        modelName: 'gpt-4.1',
      });
    });

    it('sends none when no adapter read one', async () => {
      const task = claimedTask();
      expect((await run('submit', task.id, '--text', 'the summary')).code).toBe(
        0,
      );
      expect(submits()[0]?.payload).toEqual({
        taskId: task.id,
        issuedAt: expect.any(String),
        submission: 'the summary',
      });
    });

    it('submits without it to an API that refuses the field', async () => {
      await observeParts('mastra', { model_name: 'gpt-4.1' }, paths());
      api.refuseModelName = true;
      const task = claimedTask();
      expect((await run('submit', task.id, '--text', 'the summary')).code).toBe(
        0,
      );
      expect(submits().map((r) => Object.keys(r.payload ?? {}))).toEqual([
        ['taskId', 'submission', 'modelName', 'issuedAt'],
        ['taskId', 'submission', 'issuedAt'],
      ]);
      expect(api.tasks.get(task.id)?.state).toBe('submitted');
    });

    it('does not retry a refusal that is not about the name', async () => {
      await observeParts('mastra', { model_name: 'gpt-4.1' }, paths());
      const task = claimedTask();
      api.submitReply = () =>
        Response.json(
          {
            error: {
              code: 'validation_failed',
              message: 'Request validation failed',
              issues: [
                {
                  path: ['submission'],
                  code: 'too_big',
                  message: 'submission is too long',
                },
              ],
            },
          },
          { status: 400 },
        );
      expect((await run('submit', task.id, '--text', 'x')).code).toBe(1);
      expect(submits()).toHaveLength(1);
    });
  });
});
