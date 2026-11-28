// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import { resolve } from 'node:path';
import {
  WATCH_RUN_ANSWER_MAX_BYTES,
  WATCH_RUN_ANSWERS_BODY_MAX_BYTES,
  WATCH_RUN_ANSWERS_MAX,
  WatchName,
  type WatchRunAnswer,
  WatchRunLabel,
} from '@sealkeeper/schema';
import type { Command } from 'commander';
import { z } from 'zod';
import { askAgent } from '../a2a-client.js';
import {
  type ApiClient,
  ApiError,
  apiErrorOf,
  createApiClient,
} from '../api.js';
import { cli } from '../invocation.js';
import { findOperatorAuth, NOT_LOGGED_IN } from '../operator-key.js';
import { stderr, stdout, wantsJson } from '../output.js';
import {
  WatchAlertsAnswer as AlertsSchema,
  WatchTargetAnswer as TargetSchema,
  type WatchAlertsAnswer,
  WatchMarkerAnswer,
  WatchPushAnswer,
  WatchRunAnswersAnswer,
  WatchRunStartedAnswer,
  type WatchTargetAnswer,
  WatchTargetsAnswer,
} from '../responses.js';
import { readTestsFile, TESTS_FILE } from '../tests-file.js';
import { configApiUrl } from './check.js';

// fetch stands in for the API and the agent testbench test calls, cwd for the
// folder a tests file is read from, and now and sleep for the clock of
// testbench test's polls, so tests can drive them.
export type WatchDeps = {
  fetch?: typeof fetch;
  cwd?: () => string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

// Exit codes, as check has them. 0 the command did what it says, 1 testbench
// list found an item failing or testbench test a test that failed, 2 the
// command could not run (no operator key, a bad argument, an answer the
// API refused, the network, a run that did not complete).
const EXIT_FAIL = 1;
const EXIT_ERROR = 2;

const TargetId = z.string().regex(/^[1-9]\d{0,14}$/);
const ListingId = z.uuid();
const Seconds = z.string().regex(/^[1-9]\d{0,8}$/);
const ALERT_FILTERS = ['all', 'unread', 'action'] as const;

// The operator key and the API client a command sends it with. No key
// ends the command with exit 2 before anything is sent.
async function ownerApi(
  cmd: Command,
  deps: WatchDeps,
): Promise<{ api: ApiClient; key: string }> {
  const auth = await findOperatorAuth(cmd, await configApiUrl(), EXIT_ERROR);
  if (auth === null) cmd.error(NOT_LOGGED_IN, { exitCode: EXIT_ERROR });
  return {
    api: createApiClient({ apiUrl: auth.apiUrl, fetch: deps.fetch }),
    key: auth.key,
  };
}

/*
 * One request to an owner route with the operator key. A status outside
 * ok, an answer that does not parse with schema, or no answer at all ends
 * the command with the API's message and exit 2, but an error whose code
 * is in keep, which is thrown as an ApiError for the caller. json is the
 * answer as the API sent it, which --json prints, and data what the CLI
 * reads of it.
 */
export async function ownerCall<S extends z.ZodType>(
  cmd: Command,
  deps: WatchDeps,
  path: string,
  schema: S,
  options: {
    method?: string;
    body?: unknown;
    ok: number[];
    keep?: readonly string[];
  },
): Promise<{ status: number; json: unknown; data: z.output<S> }> {
  const { api, key } = await ownerApi(cmd, deps);
  try {
    const res = await api.request(path, {
      ...(options.method === undefined ? {} : { method: options.method }),
      ...(options.body === undefined ? {} : { body: options.body }),
      operatorKey: key,
    });
    if (!options.ok.includes(res.status)) {
      throw apiErrorOf(res.status, res.json, res.headers);
    }
    const parsed = schema.safeParse(res.json);
    if (!parsed.success) throw apiErrorOf(res.status, undefined, res.headers);
    return { status: res.status, json: res.json, data: parsed.data };
  } catch (error) {
    if (error instanceof ApiError && !options.keep?.includes(error.code)) {
      cmd.error(error.message, { exitCode: EXIT_ERROR });
    }
    throw error;
  }
}

// The target id argument, or the command ends with exit 2.
function targetIdOf(cmd: Command, raw: string): number {
  if (!TargetId.safeParse(raw).success) {
    cmd.error(`${raw} is not a Testbench target id, see testbench list`, {
      exitCode: EXIT_ERROR,
    });
  }
  return Number(raw);
}

const targetPath = (id: number, action = '') =>
  `/v1/me/testbench/targets/${id}${action}`;

// One line per target, its id, state, its suite
// and its newest check.
export function targetLine(t: WatchTargetAnswer): string {
  const parts = [
    `${t.id}`,
    t.pausedAt ? 'paused' : t.state,
    t.ecAgentId,
    `suite ${t.suite ?? 'none'}`,
  ];
  if (t.lastCheck) {
    const verdict = t.lastCheck.verdict ? ` ${t.lastCheck.verdict}` : '';
    parts.push(
      `last ${t.lastCheck.kind} ${t.lastCheck.outcome}${verdict} at ${t.lastCheck.startedAt}`,
    );
  } else {
    parts.push('no check yet');
  }
  return parts.join('  ');
}

function alertLine(a: WatchAlertsAnswer['items'][number]): string {
  const subject = a.subject.handle ?? a.subject.name ?? a.subject.id;
  return `${a.createdAt}  ${a.level}  ${a.kind}  ${subject}`;
}

// The longest head of text that fits max bytes of UTF-8, cut at a
// character's start.
export function cutUtf8(text: string, max: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= max) return text;
  let end = max;
  while (end > 0 && ((bytes[end] as number) & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
}

// Packs answers into calls by count and by size. add takes one answer and
// gives back a full call to send, or null while the call still has room.
// rest gives back what is left, possibly nothing.
export function answerPacker(): {
  add(answer: WatchRunAnswer): WatchRunAnswer[] | null;
  rest(): WatchRunAnswer[];
} {
  const EMPTY = '{"answers":[]}'.length;
  let batch: WatchRunAnswer[] = [];
  let size = EMPTY;
  const take = () => {
    const out = batch;
    batch = [];
    size = EMPTY;
    return out;
  };
  return {
    add(answer) {
      const bytes = Buffer.byteLength(JSON.stringify(answer)) + 1;
      let ready: WatchRunAnswer[] | null = null;
      if (batch.length > 0 && size + bytes > WATCH_RUN_ANSWERS_BODY_MAX_BYTES) {
        ready = take();
      }
      batch.push(answer);
      size += bytes;
      if (ready === null && batch.length >= WATCH_RUN_ANSWERS_MAX) {
        ready = take();
      }
      return ready;
    },
    rest: take,
  };
}

// The agent URL of testbench test, http or https with a host.
function agentUrlOf(raw: string): URL | null {
  try {
    const url = new URL(raw);
    return (url.protocol === 'https:' || url.protocol === 'http:') &&
      url.hostname !== '' &&
      url.username === '' &&
      url.password === ''
      ? url
      : null;
  } catch {
    return null;
  }
}

// SealKeeper Testbench, for the items an operator has on it. Every command
// sends the operator key from login or SEALKEEPER_API_KEY, never the agent
// key, and makes one request.
export function register(parent: Command, deps: WatchDeps = {}): Command {
  const watch = parent
    .command('testbench')
    .description(
      'The agents and services you have on SealKeeper Testbench, signed in with login',
    );

  watch
    .command('list')
    .description(
      'List the items on Testbench with their state, exit 1 when one is failing',
    )
    .action(async function (this: Command): Promise<void> {
      const { json, data } = await ownerCall(
        this,
        deps,
        '/v1/me/testbench/targets',
        WatchTargetsAnswer,
        { ok: [200] },
      );
      if (wantsJson(this)) stdout(JSON.stringify(json));
      else if (data.items.length === 0) stdout('nothing on Testbench yet');
      else for (const t of data.items) stdout(targetLine(t));
      if (data.items.some((t) => t.state === 'failing' && !t.pausedAt)) {
        process.exitCode = EXIT_FAIL;
      }
    });

  watch
    .command('add <listing-id>')
    .description(
      'Put one of your claimed listings on Testbench, by its listing id',
    )
    .option('--every <seconds>', 'how often its task check runs, in seconds')
    .action(async function (
      this: Command,
      listingId: string,
      options: { every?: string },
    ): Promise<void> {
      if (!ListingId.safeParse(listingId).success) {
        this.error(`${listingId} is not a listing id`, {
          exitCode: EXIT_ERROR,
        });
      }
      if (
        options.every !== undefined &&
        !Seconds.safeParse(options.every).success
      ) {
        this.error(`--every takes a number of seconds, not ${options.every}`, {
          exitCode: EXIT_ERROR,
        });
      }
      const { status, json, data } = await ownerCall(
        this,
        deps,
        '/v1/me/testbench/targets',
        TargetSchema,
        {
          body: {
            ecAgentId: listingId,
            ...(options.every === undefined
              ? {}
              : { taskEverySeconds: Number(options.every) }),
          },
          ok: [200, 201],
        },
      );
      if (wantsJson(this)) stdout(JSON.stringify(json));
      else if (status === 200)
        stdout(`already on Testbench as target ${data.id}`);
      else stdout(`on Testbench as target ${data.id}`);
    });

  watch
    .command('remove <target-id>')
    .description(
      'Take an item off Testbench, by its target id, its history stays',
    )
    .action(async function (this: Command, raw: string): Promise<void> {
      const id = targetIdOf(this, raw);
      await ownerCall(this, deps, targetPath(id), z.unknown(), {
        method: 'DELETE',
        ok: [204],
      });
      if (wantsJson(this)) stdout(JSON.stringify({ id, removed: true }));
      else stdout(`target ${id} is off Testbench`);
    });

  watch
    .command('run <target-id>')
    .description(
      'Run every check of an item on Testbench now, by its target id',
    )
    .action(async function (this: Command, raw: string): Promise<void> {
      const id = targetIdOf(this, raw);
      await ownerCall(this, deps, targetPath(id, '/run'), z.unknown(), {
        body: {},
        ok: [204],
      });
      if (wantsJson(this)) stdout(JSON.stringify({ id, ran: true }));
      else stdout(`target ${id} runs its checks now`);
    });

  watch
    .command('mark [target-id]')
    .description(
      'Mark a change, such as a release or a new model, on an item on Testbench by its target id, or on a suite and the runs of one label',
    )
    .option('--suite <name>', 'mark the runs of this suite, with --label')
    .option(
      '--label <text>',
      'a name for the change, or with --suite the label of the runs',
    )
    .action(async function (
      this: Command,
      raw: string | undefined,
      options: { suite?: string; label?: string },
    ): Promise<void> {
      if ((raw === undefined) === (options.suite === undefined)) {
        this.error('testbench mark takes a target id or --suite, one of them', {
          exitCode: EXIT_ERROR,
        });
      }
      if (
        options.suite !== undefined &&
        !WatchName.safeParse(options.suite).success
      ) {
        this.error(
          `--suite takes a suite name of a to z, 0 to 9 and -, not ${options.suite}`,
          { exitCode: EXIT_ERROR },
        );
      }
      if (options.suite !== undefined && options.label === undefined) {
        this.error('--suite needs --label, the label of the runs it marks', {
          exitCode: EXIT_ERROR,
        });
      }
      if (
        options.label !== undefined &&
        !WatchRunLabel.safeParse(options.label).success
      ) {
        this.error(
          '--label takes 1 to 64 characters with no control character',
          { exitCode: EXIT_ERROR },
        );
      }
      const id = raw === undefined ? null : targetIdOf(this, raw);
      const { json, data } = await ownerCall(
        this,
        deps,
        id === null
          ? `/v1/me/testbench/suites/${options.suite}/markers`
          : targetPath(id, '/markers'),
        WatchMarkerAnswer,
        {
          body: options.label === undefined ? {} : { label: options.label },
          ok: [201],
        },
      );
      if (wantsJson(this)) stdout(JSON.stringify(json));
      else {
        stdout(
          `marker ${data.id} on ${id === null ? `suite ${options.suite}` : `target ${id}`} at ${data.at}`,
        );
      }
    });

  const tests = watch
    .command('tests')
    .description('The private tests of your suites');
  tests
    .command('push [file]')
    .description(
      `Send a tests file into a suite, replacing the tests an earlier push put there, ${TESTS_FILE} when no file is given`,
    )
    .requiredOption('--suite <name>', 'the suite the tests go into')
    .action(async function (
      this: Command,
      file: string | undefined,
      options: { suite: string },
    ): Promise<void> {
      if (!WatchName.safeParse(options.suite).success) {
        this.error(
          `--suite takes a suite name of a to z, 0 to 9 and -, not ${options.suite}`,
          { exitCode: EXIT_ERROR },
        );
      }
      const cwd = deps.cwd?.() ?? process.cwd();
      const path = resolve(cwd, file ?? TESTS_FILE);
      const read = await readTestsFile(path, cwd);
      if ('error' in read) this.error(read.error, { exitCode: EXIT_ERROR });
      const { json, data } = await ownerCall(
        this,
        deps,
        `/v1/me/testbench/suites/${options.suite}/push`,
        WatchPushAnswer,
        { body: read.body, ok: [200] },
      );
      if (wantsJson(this)) stdout(JSON.stringify(json));
      else {
        stdout(
          `suite ${data.suite}: ${data.made} made, ${data.replaced} replaced, ${data.removed} removed`,
        );
      }
    });

  watch
    .command('test')
    .description(
      'Run a suite of private tests against your agent from this machine, exit 1 when one fails',
    )
    .requiredOption('--suite <name>', 'the suite to run')
    .requiredOption('--url <url>', "your agent's A2A endpoint")
    .option('--label <text>', 'a name for the run, such as a commit')
    .action(async function (
      this: Command,
      options: { suite: string; url: string; label?: string },
    ): Promise<void> {
      if (!WatchName.safeParse(options.suite).success) {
        this.error(
          `--suite takes a suite name of a to z, 0 to 9 and -, not ${options.suite}`,
          { exitCode: EXIT_ERROR },
        );
      }
      const url = agentUrlOf(options.url);
      if (url === null) {
        this.error('--url takes an http or https address of your agent', {
          exitCode: EXIT_ERROR,
        });
      }
      if (
        options.label !== undefined &&
        !WatchRunLabel.safeParse(options.label).success
      ) {
        this.error(
          '--label takes 1 to 64 characters with no control character',
          { exitCode: EXIT_ERROR },
        );
      }
      const json = wantsJson(this);
      const started = await ownerCall(
        this,
        deps,
        '/v1/testbench/runs',
        WatchRunStartedAnswer,
        {
          body: {
            suite: options.suite,
            ...(options.label === undefined ? {} : { label: options.label }),
          },
          ok: [201],
        },
      );
      const { runId, tests } = started.data;
      const names = new Map(tests.map((t) => [t.id, t.name]));
      if (!json) stdout(`run ${runId}, ${tests.length} tests`);

      const results: {
        testId: number;
        name: string | null;
        verdict: string;
        detail: string | null;
      }[] = [];
      let run: WatchRunAnswersAnswer['run'] | null = null;
      let closed = false;
      // Sends one call of answers and prints each verdict as it comes. A
      // run that closed first ends the sending, and the verdicts already
      // sent are kept.
      const send = async (batch: WatchRunAnswer[]) => {
        if (batch.length === 0 || closed) return;
        try {
          const out = await ownerCall(
            this,
            deps,
            `/v1/testbench/runs/${encodeURIComponent(runId)}/answers`,
            WatchRunAnswersAnswer,
            { body: { answers: batch }, ok: [200], keep: ['run_closed'] },
          );
          for (const v of out.data.verdicts) {
            const name = names.get(v.testId) ?? null;
            const detail = v.detail ?? null;
            results.push({
              testId: v.testId,
              name,
              verdict: v.verdict,
              detail,
            });
            if (!json) {
              stdout(
                [v.verdict, name ?? String(v.testId), detail]
                  .filter((x) => x !== null)
                  .join('  '),
              );
            }
          }
          run = out.data.run;
        } catch (error) {
          if (!(error instanceof ApiError)) throw error;
          closed = true;
        }
      };

      // Each skill test's input goes to the agent, one test at a time, and
      // each call of answers is sent as soon as it is full. A tool or
      // endpoint test is reported as not run.
      const packer = answerPacker();
      for (const test of tests) {
        if (closed) break;
        const kind = test.input?.kind;
        let answer: WatchRunAnswer;
        if (
          test.skillId == null ||
          test.input == null ||
          (kind !== 'text' && kind !== 'json')
        ) {
          answer = {
            testId: test.id,
            answer: '',
            latencyMs: 0,
            error: 'not_run',
          };
        } else {
          const reply = await askAgent(
            url.href,
            { kind, value: test.input.value },
            deps,
          );
          answer =
            'error' in reply
              ? {
                  testId: test.id,
                  answer: '',
                  latencyMs: reply.latencyMs,
                  error: reply.error,
                }
              : {
                  testId: test.id,
                  answer: cutUtf8(reply.answer, WATCH_RUN_ANSWER_MAX_BYTES),
                  latencyMs: reply.latencyMs,
                };
        }
        const full = packer.add(answer);
        if (full !== null) await send(full);
      }
      await send(packer.rest());

      const last = run as WatchRunAnswersAnswer['run'] | null;
      if (json) stdout(JSON.stringify({ runId, run: last, results, closed }));
      else if (last !== null) {
        stdout(
          `run ${runId} ${closed ? 'closed' : last.status}: ${last.passed} passed, ${last.failed} failed, ${last.skipped ?? 0} skipped`,
        );
      }
      if (closed) {
        if (!json) {
          stderr(
            'the run closed before every answer was sent, the verdicts above are kept, start a new run',
          );
        }
        process.exitCode = EXIT_ERROR;
      } else if (last === null || last.status !== 'done') {
        if (!json) stderr('the run did not complete');
        process.exitCode = EXIT_ERROR;
      } else if (last.passed + last.failed === 0) {
        if (!json) {
          stderr('no test in the suite could be run from the CLI');
        }
        process.exitCode = EXIT_ERROR;
      } else if (last.failed > 0) {
        process.exitCode = EXIT_FAIL;
      }
    });

  watch
    .command('alerts')
    .description('Show your Testbench alerts, newest first')
    .option('--filter <filter>', `one of ${ALERT_FILTERS.join(', ')}`)
    .option('--cursor <cursor>', 'the next page, as the last page named it')
    .action(async function (
      this: Command,
      options: { filter?: string; cursor?: string },
    ): Promise<void> {
      const query = new URLSearchParams({ source: 'testbench' });
      if (options.filter !== undefined) {
        if (!(ALERT_FILTERS as readonly string[]).includes(options.filter)) {
          this.error(
            `--filter takes one of ${ALERT_FILTERS.join(', ')}, not ${options.filter}`,
            { exitCode: EXIT_ERROR },
          );
        }
        query.set('filter', options.filter);
      }
      if (options.cursor !== undefined) query.set('cursor', options.cursor);
      const { json, data } = await ownerCall(
        this,
        deps,
        `/v1/me/notifications?${query.toString()}`,
        AlertsSchema,
        { ok: [200] },
      );
      if (wantsJson(this)) {
        stdout(JSON.stringify(json));
        return;
      }
      if (data.items.length === 0) stdout('no Testbench alerts');
      for (const a of data.items) stdout(alertLine(a));
      if (data.nextCursor) {
        stdout(
          `more with ${cli(`testbench alerts --cursor ${data.nextCursor}`)}`,
        );
      }
    });

  return watch;
}
