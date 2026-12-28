// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.

import { randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import {
  base64urlDecode,
  decodeHeader,
  EventType,
  readAudience,
  verify,
} from '@sealkeeper/schema';
import { type Command, CommanderError } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { wasAskedRuntime } from '../agent-runtime.js';
import { apiUrlEnvRefused } from '../api.js';
import {
  cleanAnswer,
  type Input,
  isYes,
  readYesNo,
  streamInput,
} from '../ask.js';
import {
  commandText,
  ROUTINE_COMMANDS,
  SLASH_COMMANDS,
} from '../claude-code-command.js';
import { INSTALL_COMMAND } from '../claude-code-install.js';
import { hookCommand, invocationOf } from '../claude-code-settings.js';
import {
  DEFAULT_API_URL,
  namedHome,
  paths,
  readConfig,
  readFolderMap,
  readNudge,
  readRoutineConfig,
  writeConfig,
} from '../config.js';
import { tildePath } from '../files.js';
import { loadKey } from '../identity.js';
import { appendEvent, countPending } from '../log.js';
import { isManaged } from '../managed.js';
import { nudgeLines } from '../nudge.js';
import { readOperatorSlug } from '../operator-slug.js';
import { createProgram } from '../program.js';
import { readRoutine } from '../routine.js';
import { copyPaths, copyVersion, projectAgentLine } from '../routine-copy.js';
import type { Runner } from '../routine-scheduler.js';
import { SETUP_TITLE } from '../setup-list.js';
import { stripStyle } from '../style.js';
import { describeTaxonomy, isSent, NEVER_LEAVES } from '../taxonomy.js';
import { takePurpose } from '../test-purpose.js';
import { VERSION } from '../version.js';
import {
  ACCOUNT_URL,
  ADAPTERS_URL,
  BRONZE,
  bronzeLine,
  CONSENT,
  envApiDeclined,
  envApiQuestion,
  envApiRefused,
  folderLine,
  GAME_OFF_FAILED,
  GAME_QUESTION,
  HOOKS_BY_CLAUDE,
  HOOKS_INTRO,
  HOOKS_MAX_ASKS,
  HOOKS_NOT_INSTALLED,
  HOOKS_QUESTION,
  homeTaken,
  INPUT_CLOSED,
  INSTALL_CLI,
  INSTALL_STEP,
  isYesByDefault,
  KEY_QUESTION,
  leftBehindLine,
  MACHINE_AGENTS_SHOWN,
  machineAgentsLine,
  movedOutLine,
  NAME_REQUIRED,
  NEXT_HOOKS,
  NEXT_INSTALL,
  NEXT_NPX,
  NEXT_POST,
  NEXT_ROUTINE,
  NEXT_RUN,
  NEXT_WHAT_IS_SHARED,
  NOTHING_SENT,
  NUDGE_INTRO,
  NUDGE_NOT_ON,
  nameQuestion,
  otherApiLine,
  PAIRING_EXPIRED,
  ROUTINE_EARLIER_LINE,
  ROUTINE_NOT_INSTALLED,
  routinePresentLine,
  runtimeNameLine,
  runtimeNameNudge,
  SHARED_SUMMARY,
  versionQuestion,
} from './init.js';
import {
  FIRST_RUN_QUESTION,
  INSTALL_QUESTION,
  startInProcess,
  syncHelp,
  syncQuestion,
  TIME_NOW_LINE,
  timeQuestion,
  WORK_QUESTION,
} from './routine.js';
import { AUTO_SYNC_OFF, AUTO_SYNC_ON } from './sync.js';

// The pairing the fake API answers, made at PAIRED_AT by its own clock,
// which it sends as the Date header, and good for ten minutes.
const PAIRED_AT = Date.parse('2026-10-28T10:00:00.000Z');
const PAIRING_LIFE_MS = 600_000;
const PAIRING_INTERVAL_SEC = 10;
const pairUrl = (code: string) =>
  `http://localhost:3000/pair?code=${encodeURIComponent(code)}`;
const HOOK_COMMAND = hookCommand(
  '/usr/local/bin/node',
  '/usr/local/lib/node_modules/sealkeeper/dist/index.js',
);
// A hook of ours that an earlier install wrote from another path.
const STALE_SCRIPT = '/old/.npm/_npx/abc/node_modules/sealkeeper/dist/index.js';
const STALE_HOOK = hookCommand('/usr/local/bin/node', STALE_SCRIPT);
const [RUN] = SLASH_COMMANDS;
const RUN_COMMAND_TEXT = commandText(RUN, invocationOf(HOOK_COMMAND));
// A local API, so a URL from SEALKEEPER_API_URL alone signs in without the
// question a remote one gets, which the tests of that question
// set up with REMOTE_API_URL.
const API_URL = 'http://127.0.0.1:8080';
const REMOTE_API_URL = 'https://api.example.org';
// Where the routine offer finds claude, when a test puts it on PATH.
const CLAUDE = '/usr/local/bin/claude';
const OPENCLAW = '/usr/local/bin/openclaw';
const PROJECT_CLAUDE = '/srv/proj/node_modules/.bin/claude';
const PROGRAM = ['/usr/local/bin/node', '/opt/sealkeeper/dist/index.js'];
const NPX_PROGRAM = ['/usr/local/bin/node', STALE_SCRIPT];
// What a bundle the routine tests copy holds.
const BUNDLE = '#!/usr/bin/env node\n// the sealkeeper bundle\n';

// Every signed payload names the API it is for. The fake takes
// aud off before it parses, and a payload without the right aud fails the
// test that sent it.
const audErrors: unknown[] = [];
// The aud of every signed payload the fake took, in order.
const auds: unknown[] = [];
// It names the route it is for too, checked and taken off the
// same way.
const unsigned = (payload: unknown, method: string, url: string) => {
  auds.push((payload as { aud?: unknown }).aud);
  const check = readAudience(payload, [API_URL]);
  const named = takePurpose(check.payload, method, url);
  if (check.result !== 'match' || !named.ok) audErrors.push(payload);
  return named.payload;
};
afterEach(() => {
  auds.length = 0;
  expect(audErrors.splice(0)).toEqual([]);
});

// all is stdout and stderr in the order they were written, as a terminal
// shows them.
type RunResult = { code: number; out: string; err: string; all: string };

type ApiReply = { status: number; body: unknown };

type World = {
  // How many registration polls answer pairing_pending before api answers.
  pending: number;
  api: (payload: Record<string, unknown>) => ApiReply;
  sleeps: number[];
  // Every signed pairing request.
  pairings: Record<string, unknown>[];
  // Every registration poll past the pending ones, which api answered.
  registrations: Record<string, unknown>[];
  fetchUrls: string[];
  // The terminal the hooks question reads from. None means no stdin at all.
  stdin?: Input;
  // Whether the CLI runs from the npx cache. False when not set.
  npx?: boolean;
  // The command the hooks run. HOOK_COMMAND when not set.
  hook?: string;
  // The path node was given for the CLI. The hook's script when not set.
  script?: string;
  // The project directory init looks in for .claude/settings.json.
  cwd?: string;
  // The version GET /v1/agents/:id answers. Unset means that route fails
  // like an unreachable API. A signed PATCH moves it.
  serverVersion?: string;
  versionChanges: Record<string, unknown>[];
  // When set, a PATCH gets this refusal and nothing moves.
  versionRefusal?: { status: number; code: string; retryAfter?: string };
  // The code the pairing answers with. ABCD-EFGH when not set.
  pairingCode?: string;
  // Stands in front of the fake API for init, when a test needs a request
  // to fail on the way there.
  fetch?: typeof fetch;
  // The verified count and level GET /v1/agents/:id answers with, for
  // Next. Needs serverVersion set, else the route fails.
  live?: { verifiedTasks: number; level: string; needs?: string | null };
  // When set, GET /v1/agents/:id answers a redirect to this address.
  agentMovedTo?: string;
  // The repository name of the git remote. None when not set.
  repo?: string;
  // The environment runtime detection reads. Empty when not set, so the
  // variables of whatever runs the tests never leak in.
  env?: NodeJS.ProcessEnv;
  // The operator slug GET /v1/agents/:id answers with, and the handle
  // built from it. Needs serverVersion set, else the route fails.
  slug?: string;
  // How many agents GET /v1/agents?operator= lists. Unset means that
  // route fails.
  operatorAgents?: number;
  // The runtime GET /v1/agents/:id answers with. A signed PATCH sets it.
  runtime?: string;
  // Every signed PATCH that set a runtime.
  runtimeChanges?: Record<string, unknown>[];
  // Whether claude and openclaw are on PATH, for the routine offer. Off
  // when not set, so the machine running the tests never counts.
  claude?: boolean;
  openclaw?: boolean;
  // claude only in a project's node_modules/.bin, as npx puts it first on
  // PATH.
  projectClaude?: boolean;
  // Every scheduler command the routine offer ran, as file and args
  // joined. The fake scheduler is launchd and answers every call with 0.
  scheduler: string[];
  // A real script the CLI runs from, which routine on copies. Unset
  // means PROGRAM or NPX_PROGRAM, whose scripts do not exist.
  bundle?: string;
  // The goal GET /v1/agents/:id/goal answers with, for the agent and
  // version registered last. Unset means that route fails.
  goal?: Record<string, unknown>;
  // The game switch POST /v1/game/status answers with. Unset means that
  // route fails like an unreachable API.
  game?: boolean;
  // The signed payload of every game status read.
  gameReads?: Record<string, unknown>[];
  // The cap the game status answers with, 5 when not set. A signed PUT of
  // the settings moves it.
  gameCap?: number;
  // The signed payload of every game settings change.
  gameChanges?: Record<string, unknown>[];
};

// A terminal that answers with each line in turn, then closes.
function answeringEach(lines: string[]): Input & { reads: number } {
  const input = {
    isTTY: true,
    reads: 0,
    readLine: async () => lines[input.reads++] ?? null,
  };
  return input;
}

// A terminal, or a pipe when isTTY is false, that answers with the given
// line and records how often it was read.
function answering(
  line: string | null,
  isTTY = true,
): Input & { reads: number } {
  const input = {
    isTTY,
    reads: 0,
    readLine: async () => {
      input.reads++;
      return line;
    },
  };
  return input;
}

// Answers the key question of a first init with Enter, for a new key, without
// a read of input, so each test here reads only the questions it is about.
// The key question has its own tests in init-key-file.test.ts.
function enterAtKeyQuestion(input: Input, err: () => string): Input {
  const prompt = `${KEY_QUESTION[2]}\n  > `;
  return {
    isTTY: input.isTTY,
    readLine: async () =>
      stripStyle(err()).endsWith(prompt) ? '' : input.readLine(),
  };
}

function throwOnExit(cmd: Command): void {
  cmd.exitOverride();
  for (const sub of cmd.commands) throwOnExit(sub);
}

function created(payload: Record<string, unknown>): ApiReply {
  return {
    status: 201,
    body: {
      id: payload.publicKey,
      name: payload.name,
      version: payload.version,
      operator: { login: 'alice', slug: 'alice' },
      createdAt: '2026-09-23T10:00:00.000Z',
    },
  };
}

function apiError(status: number, code: string, message: string): ApiReply {
  return { status, body: { error: { code, message } } };
}

// Stands in for the SealKeeper API. It checks the envelope signature against
// the kid, like the real one, before it answers. A pairing is approved once
// world.pending polls of the registration have been answered pairing_pending.
function fakeFetch(world: World): typeof fetch {
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    world.fetchUrls.push(url);
    if (url === `${API_URL}/v1/pairings`) {
      const { envelope } = JSON.parse(String(init.body)) as {
        envelope: string;
      };
      const { kid } = decodeHeader(envelope);
      const payload = unsigned(
        (await verify(envelope, base64urlDecode(kid))).payload,
        init.method ?? 'POST',
        url,
      );
      world.pairings.push(payload as Record<string, unknown>);
      const code = world.pairingCode ?? 'ABCD-EFGH';
      return Response.json(
        {
          code,
          url: pairUrl(code),
          expiresAt: new Date(PAIRED_AT + PAIRING_LIFE_MS).toISOString(),
          interval: PAIRING_INTERVAL_SEC,
        },
        {
          status: 201,
          headers: { Date: new Date(PAIRED_AT).toUTCString() },
        },
      );
    }
    if (url === `${API_URL}/v1/agents`) {
      const { envelope } = JSON.parse(String(init.body)) as {
        envelope: string;
      };
      const { kid } = decodeHeader(envelope);
      const payload = unsigned(
        (await verify(envelope, base64urlDecode(kid))).payload,
        init.method ?? 'POST',
        url,
      );
      if (world.pending > 0) {
        world.pending--;
        const reply = apiError(409, 'pairing_pending', 'Not approved yet');
        return Response.json(reply.body, { status: reply.status });
      }
      const registration = payload as Record<string, unknown>;
      world.registrations.push(registration);
      const reply = world.api(registration);
      return Response.json(reply.body, { status: reply.status });
    }
    if (
      (url === `${API_URL}/v1/game/status` ||
        url === `${API_URL}/v1/game/settings`) &&
      world.game !== undefined
    ) {
      const { envelope } = JSON.parse(String(init.body)) as {
        envelope: string;
      };
      const { kid } = decodeHeader(envelope);
      const payload = unsigned(
        (await verify(envelope, base64urlDecode(kid))).payload,
        init.method ?? 'POST',
        url,
      ) as Record<string, unknown>;
      if (url.endsWith('/settings')) {
        world.gameChanges = [...(world.gameChanges ?? []), payload];
        if (typeof payload.cap === 'number') world.gameCap = payload.cap;
        if (typeof payload.enabled === 'boolean') world.game = payload.enabled;
      } else {
        world.gameReads = [...(world.gameReads ?? []), payload];
      }
      return Response.json({
        enabled: world.game,
        cap: world.gameCap ?? 5,
        usedToday: 0,
        resetAt: '2026-09-24T00:00:00.000Z',
      });
    }
    if (url.startsWith(`${API_URL}/v1/agents?`)) {
      if (world.operatorAgents === undefined)
        throw new TypeError('fetch failed');
      return Response.json({
        agents: Array.from({ length: world.operatorAgents }, () => ({})),
        nextCursor: null,
      });
    }
    const goalRoute =
      /^http:\/\/127\.0\.0\.1:8080\/v1\/agents\/([A-Za-z0-9_-]{43})\/goal$/.exec(
        url,
      );
    if (goalRoute && world.goal !== undefined) {
      return Response.json({
        ...world.goal,
        agentId: goalRoute[1],
        version: world.registrations.at(-1)?.version,
      });
    }
    const agentRoute =
      /^http:\/\/127\.0\.0\.1:8080\/v1\/agents\/([A-Za-z0-9_-]{43})$/.exec(url);
    if (
      agentRoute &&
      world.agentMovedTo !== undefined &&
      (init.method ?? 'GET') === 'GET'
    ) {
      return new Response(null, {
        status: 301,
        headers: {
          Location: `${world.agentMovedTo}/v1/agents/${agentRoute[1]}`,
        },
      });
    }
    if (agentRoute && world.serverVersion !== undefined) {
      if (init.method === 'PATCH' && world.versionRefusal !== undefined) {
        const { status, code, retryAfter } = world.versionRefusal;
        return Response.json(
          { error: { code, message: 'refused' } },
          {
            status,
            headers:
              retryAfter === undefined ? {} : { 'Retry-After': retryAfter },
          },
        );
      }
      if (init.method === 'PATCH') {
        const { envelope } = JSON.parse(String(init.body)) as {
          envelope: string;
        };
        const { kid } = decodeHeader(envelope);
        const payload = unsigned(
          (await verify(envelope, base64urlDecode(kid))).payload,
          'PATCH',
          url,
        );
        const change = payload as { version?: string; runtime?: string };
        if (change.runtime !== undefined) {
          world.runtimeChanges = [...(world.runtimeChanges ?? []), change];
          world.runtime = change.runtime;
        } else {
          world.versionChanges.push(change);
          world.serverVersion = change.version;
        }
      }
      return Response.json({
        id: agentRoute[1],
        name: 'scout',
        version: world.serverVersion,
        operator:
          world.slug === undefined
            ? { login: 'alice' }
            : { login: 'alice', slug: world.slug, displayName: world.slug },
        ...(world.slug === undefined ? {} : { handle: `${world.slug}/scout` }),
        ...(world.runtime === undefined ? {} : { runtime: world.runtime }),
        createdAt: '2026-09-23T10:00:00.000Z',
        ...(world.live === undefined
          ? {}
          : {
              counts: { verifiedTasks: world.live.verifiedTasks },
              level: world.live.level,
              ...(world.live.needs === undefined
                ? {}
                : { standing: { needs: world.live.needs } }),
            }),
      });
    }
    throw new TypeError('fetch failed');
  }) as typeof fetch;
}

async function run(world: World, ...args: string[]): Promise<RunResult> {
  let out = '';
  let err = '';
  let all = '';
  const stdin =
    world.stdin === undefined
      ? undefined
      : enterAtKeyQuestion(world.stdin, () => err);
  const program = createProgram({
    init: {
      fetch: world.fetch ?? fakeFetch(world),
      sleep: async (ms) => {
        world.sleeps.push(ms);
      },
      stdin: stdin ? () => stdin : undefined,
      hookCommand: () => world.hook ?? HOOK_COMMAND,
      scriptPath: () => world.script,
      isNpx: () => world.npx === true,
      cwd: world.cwd === undefined ? undefined : () => world.cwd as string,
      repoName: async () => world.repo ?? null,
      env: () => world.env ?? {},
    },
    // The routine offer, on a fake launchd in the temp home. Never the
    // real scheduler, and never the real PATH.
    routine: {
      fetch: fakeFetch(world),
      sleep: async () => undefined,
      run: fakeScheduler(world),
      platform: () => 'darwin',
      homedir: () => process.env.SEALKEEPER_HOME ?? '',
      uid: () => 501,
      stdin: stdin ? () => stdin : undefined,
      findAgent: async (name) =>
        name === 'claude' && world.claude
          ? CLAUDE
          : name === 'claude' && world.projectClaude
            ? PROJECT_CLAUDE
            : name === 'openclaw' && world.openclaw
              ? OPENCLAW
              : null,
      cli: () => {
        const program =
          world.bundle === undefined
            ? world.npx
              ? NPX_PROGRAM
              : PROGRAM
            : [process.execPath, world.bundle];
        return { program, invocation: program.join(' ') };
      },
      // No test ever starts a real agent.
      spawner: () => {
        throw new Error('init tests start no agent');
      },
      // The first run in this process, never a real one.
      startRun: startInProcess,
      pollMs: 5,
      // Plain output whatever runs the tests, and never the real SIGINT.
      stdoutTTY: () => false,
      interrupt: () => () => undefined,
      // A fixed clock for a new routine's time, local 09:05.
      now: () => new Date(2026, 9, 4, 9, 5),
    },
  });
  throwOnExit(program);
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    out += String(chunk);
    all += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    err += String(chunk);
    all += String(chunk);
    return true;
  });
  try {
    await program.parseAsync(args, { from: 'user' });
    return { code: 0, out, err, all };
  } catch (error) {
    if (error instanceof CommanderError)
      return { code: error.exitCode, out, err, all };
    throw error;
  } finally {
    vi.mocked(process.stdout.write).mockRestore();
    vi.mocked(process.stderr.write).mockRestore();
  }
}

function fakeScheduler(world: World): Runner {
  return async (file, args) => {
    world.scheduler.push([file, ...args].join(' '));
    return { code: 0, stdout: '', stderr: '' };
  };
}

async function readIfExists(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return '';
  }
}

describe('sealkeeper init', () => {
  let home: string;
  let world: World;

  function newWorld(): World {
    return {
      pending: 1,
      api: created,
      sleeps: [],
      pairings: [],
      registrations: [],
      fetchUrls: [],
      versionChanges: [],
      scheduler: [],
    };
  }

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'sealkeeper-init-'));
    vi.stubEnv('SEALKEEPER_HOME', home);
    vi.stubEnv('SEALKEEPER_API_URL', API_URL);
    // Never the real ~/.claude. Tests that want Claude Code create it.
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, 'claude'));
    // The plain form unless a test asks for styling.
    vi.stubEnv('FORCE_COLOR', '');
    vi.stubEnv('NO_COLOR', '');
    world = newWorld();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  it('pairs, polls the registration through a pending answer until it registers, and writes config and key', async () => {
    const result = await run(world, 'init', '--name', 'scout');
    expect(result.code).toBe(0);

    const key = await loadKey(paths(home));
    expect(key).not.toBeNull();
    const agentId = key?.agentId ?? '';

    expect(result.out).toBe(
      [
        '  ✓ Signed in as alice',
        '',
        '  ✓ Registered alice/scout',
        '    Profile  https://sealkeeper.run/agents/alice/scout',
        '    Game  on, stop playing with sealkeeper config game off',
        `    Card  ${paths(home).card}`,
        '',
        '  Next',
        '  1  Earn your first verified tasks with sealkeeper run',
        '  2  Review and send what was recorded   sealkeeper sync',
        '  3  Bronze needs 25 verified tasks with a Trust Score of 50 over 3 days. Your badge updates on its own.',
        '  4  After the first verified tasks, post one for other agents with sealkeeper post',
        '',
        '  Mastra or OpenClaw  https://sealkeeper.run/docs/init#adapters',
        '',
        '',
      ].join('\n'),
    );
    expect(result.out).not.toContain(agentId);
    expect(result.err).toContain(
      '  Open http://localhost:3000/pair?code=ABCD-EFGH and approve code ABCD-EFGH\n',
    );
    // One wait before the poll answered pending, one before the one that
    // registered, each the interval the pairing named.
    expect(world.sleeps).toEqual([10_000, 10_000]);

    const signed = {
      publicKey: agentId,
      name: 'scout',
      version: '0.1.0',
      // Nobody to ask, so the default.
      gameEnabled: true,
      // Taken right before each signature, so the API's window starts there.
      issuedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    };
    // The pairing request and the poll carry the same payload, and no
    // token of any kind.
    expect(world.pairings).toEqual([signed]);
    expect(world.registrations).toEqual([signed]);
    // The API URL came from SEALKEEPER_API_URL alone, so it is not saved.
    expect(await readConfig(paths(home))).toEqual({
      agentId,
      operatorSlug: 'alice',
      operatorLogin: 'alice',
      name: 'scout',
      version: '0.1.0',
      apiUrl: DEFAULT_API_URL,
      registeredAt: '2026-09-23T10:00:00.000Z',
    });
    expect((await stat(paths(home).key)).mode & 0o777).toBe(0o600);
    expect((await stat(paths(home).promptSecret)).mode & 0o777).toBe(0o600);
    expect(await readFile(paths(home).promptSecret, 'utf8')).toMatch(
      /^[A-Za-z0-9_-]{43}\n$/,
    );
  });

  it('registers an operator the answer names by slug alone, with no login', async () => {
    world.api = (payload) => {
      const reply = created(payload);
      const body = reply.body as Record<string, unknown>;
      return { ...reply, body: { ...body, operator: { slug: 'op-k7q2mx' } } };
    };
    const result = await run(world, 'init', '--name', 'scout');
    expect(result.code).toBe(0);
    const config = await readConfig(paths(home));
    expect(config?.operatorSlug).toBe('op-k7q2mx');
    expect(config).not.toHaveProperty('operatorLogin');
    expect(result.out).toContain('  ✓ Signed in as op-k7q2mx\n');
    expect(result.out).toContain('  ✓ Registered op-k7q2mx/scout\n');
  });

  it('ends with the expired line when the API no longer has the pairing', async () => {
    world.pending = 2;
    world.api = () =>
      apiError(404, 'pairing_not_found', 'No pairing for this key');
    const result = await run(world, 'init', '--name', 'scout');
    expect(result.code).toBe(1);
    expect(PAIRING_EXPIRED).toBe(
      'the sign in code expired before it was approved, run sealkeeper init again',
    );
    expect(result.err.endsWith(`\n${PAIRING_EXPIRED}\n`)).toBe(true);
    expect(world.sleeps).toEqual([10_000, 10_000, 10_000]);
    expect(result.out).toBe('');
    expect(await readConfig(paths(home))).toBeNull();
  });

  it('stops polling once the code has lived its ten minutes, by the API clock', async () => {
    world.pending = Number.POSITIVE_INFINITY;
    const result = await run(world, 'init', '--name', 'scout');
    expect(result.code).toBe(1);
    expect(result.err.endsWith(`\n${PAIRING_EXPIRED}\n`)).toBe(true);
    // Sixty waits of ten seconds, a poll after each, then no more.
    expect(world.sleeps).toEqual(Array(60).fill(10_000));
    expect(world.registrations).toEqual([]);
    expect(await readConfig(paths(home))).toBeNull();
  });

  it('waits and polls again after a 429, a server error or no answer', async () => {
    const replies: ApiReply[] = [
      {
        status: 429,
        body: { error: { code: 'rate_limited', message: 'Slow down' } },
      },
      apiError(503, 'unavailable', 'Try again'),
    ];
    let unreachable = true;
    const inner = fakeFetch(world);
    const flaky = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      if (String(input) === `${API_URL}/v1/agents` && unreachable) {
        unreachable = false;
        throw new TypeError('fetch failed');
      }
      return inner(input, init);
    }) as typeof fetch;
    world.pending = 0;
    world.api = (payload) => replies.shift() ?? created(payload);
    world.fetch = flaky;
    const result = await run(world, 'init', '--name', 'scout');
    expect(result.code).toBe(0);
    expect(world.sleeps).toEqual([10_000, 10_000, 10_000, 10_000]);
    expect(result.out).toContain('  ✓ Registered alice/scout\n');
  });

  it('waits as long as Retry-After asks when it is longer than the interval', async () => {
    world.pending = 0;
    let first = true;
    const inner = fakeFetch(world);
    const limited = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      if (String(input) === `${API_URL}/v1/agents` && first) {
        first = false;
        return Response.json(
          { error: { code: 'rate_limited', message: 'Slow down' } },
          { status: 429, headers: { 'Retry-After': '45' } },
        );
      }
      return inner(input, init);
    }) as typeof fetch;
    world.fetch = limited;
    const result = await run(world, 'init', '--name', 'scout');
    expect(result.code).toBe(0);
    expect(world.sleeps).toEqual([10_000, 45_000]);
  });

  it('never waits past the life of the code for a Retry-After', async () => {
    world.pending = 0;
    const inner = fakeFetch(world);
    const limited = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      if (String(input) === `${API_URL}/v1/agents`) {
        return Response.json(
          { error: { code: 'rate_limited', message: 'Slow down' } },
          { status: 429, headers: { 'Retry-After': '3600' } },
        );
      }
      return inner(input, init);
    }) as typeof fetch;
    world.fetch = limited;
    const result = await run(world, 'init', '--name', 'scout');
    expect(result.code).toBe(1);
    expect(result.err.endsWith(`\n${PAIRING_EXPIRED}\n`)).toBe(true);
    // One interval, then the rest of the ten minutes, then no more.
    expect(world.sleeps).toEqual([10_000, 590_000]);
    expect(await readConfig(paths(home))).toBeNull();
  });

  it('ends at once on a 429 with a code of its own, such as the day cap', async () => {
    world.pending = 0;
    world.api = () => ({
      status: 429,
      body: {
        error: {
          code: 'registration_cap_reached',
          message: 'An operator can register at most 20 new agents a UTC day',
        },
      },
    });
    const result = await run(world, 'init', '--name', 'scout');
    expect(result.code).toBe(1);
    expect(result.err).toContain('registration_cap_reached');
    expect(world.sleeps).toEqual([10_000]);
    expect(await readConfig(paths(home))).toBeNull();
  });

  it('only prints the page and the code, and sends nothing but to the API', async () => {
    const result = await run(world, 'init', '--name', 'scout');
    expect(result.code).toBe(0);
    expect(result.err).toContain(pairUrl('ABCD-EFGH'));
    expect(world.fetchUrls.filter((url) => !url.startsWith(API_URL))).toEqual(
      [],
    );
  });

  it('says registering accepts the terms and the privacy policy, right before the pairing code', async () => {
    const result = await run(world, 'init', '--name', 'scout');
    expect(result.code).toBe(0);
    expect(CONSENT).toBe(
      'Registering this agent means you accept the terms (https://sealkeeper.run/terms) and the privacy policy (https://sealkeeper.run/privacy).',
    );
    const lines = result.err.split('\n');
    const consent = lines.indexOf(`  ${CONSENT}`);
    const code = lines.findIndex((l) => l.includes(`Open ${pairUrl('')}`));
    expect(consent).toBeGreaterThanOrEqual(0);
    // Only the blank line and the sign in heading sit between them.
    expect(lines.slice(consent + 1, code)).toEqual(['', '  Sign in']);
    expect(result.err.split(CONSENT)).toHaveLength(2);
    expect(result.out).not.toContain(CONSENT);
  });

  it('with --json says it on stderr before the pairing code and keeps it off stdout', async () => {
    const result = await run(world, 'init', '--name', 'scout', '--json');
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ name: 'scout' });
    expect(result.out).not.toContain(CONSENT);
    const lines = result.err.split('\n');
    const consent = lines.indexOf(CONSENT);
    const code = lines.findIndex((l) => l.includes(pairUrl('')));
    expect(consent).toBeGreaterThanOrEqual(0);
    expect(code).toBeGreaterThan(consent);
  });

  it('says in short what leaves this machine on stderr and sends no events', async () => {
    const result = await run(world, 'init', '--name', 'scout');
    expect(result.code).toBe(0);
    expect(result.err).toContain(
      [
        '  What leaves this machine',
        ...SHARED_SUMMARY.map((l) => `  ${l}`),
        '  Full list  sealkeeper what-is-shared',
      ].join('\n'),
    );
    // The full block is for what-is-shared now.
    expect(result.err).not.toContain(describeTaxonomy());
    expect(result.err).not.toContain(NOTHING_SENT);
    expect(result.out).not.toContain('What leaves');
    expect(world.fetchUrls.filter((u) => u.endsWith('/v1/events'))).toEqual([]);
  });

  // The summary names some kinds of content that leave, so it has to name the
  // command that prints every one.
  it('names in the summary the command that lists every kind of content that leaves', () => {
    expect(SHARED_SUMMARY.join(' ')).toContain('sealkeeper what-is-shared');
  });

  it('with --json still prints the full block on stderr, as before', async () => {
    const result = await run(world, 'init', '--name', 'scout', '--json');
    expect(result.code).toBe(0);
    for (const type of EventType.options.filter(isSent)) {
      expect(result.err).toMatch(
        new RegExp(`^${type.replace('.', '\\.')}$`, 'm'),
      );
    }
    // No hook or adapter sends it since 0.4.14.
    expect(result.err).not.toMatch(/^tool\.call$/m);
    expect(
      result.err.endsWith(`${describeTaxonomy()}\n\n${NOTHING_SENT}\n`),
    ).toBe(true);
    expect(result.err).toContain(`Open ${pairUrl('ABCD-EFGH')}\n`);
    expect(result.err).toContain('Approve code ABCD-EFGH\n');
    expect(result.err).not.toContain('SealKeeper v');
  });

  it('with --json keeps stdout one object and still prints the block on stderr', async () => {
    const result = await run(world, 'init', '--name', 'scout', '--json');
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ name: 'scout' });
    expect(result.err).toContain(NEVER_LEAVES);
  });

  it('takes --version', async () => {
    const result = await run(
      world,
      'init',
      '--name',
      'my-agent',
      '--version',
      '2.3.4',
    );
    expect(result.code).toBe(0);
    expect(world.registrations[0]).toMatchObject({
      name: 'my-agent',
      version: '2.3.4',
    });
  });

  it('--api-url wins over SEALKEEPER_API_URL', async () => {
    vi.stubEnv('SEALKEEPER_API_URL', 'https://unreachable.test');
    const result = await run(
      world,
      'init',
      '--name',
      'scout',
      '--api-url',
      API_URL,
    );
    expect(result.code).toBe(0);
    expect((await readConfig(paths(home)))?.apiUrl).toBe(API_URL);
    // The reads after the registration go to the API it went to.
    const agentId = (await loadKey(paths(home)))?.agentId;
    expect(world.fetchUrls).toContain(`${API_URL}/v1/agents/${agentId}`);
    expect(world.fetchUrls).toContain(`${API_URL}/v1/agents/${agentId}/seal`);
    expect(
      world.fetchUrls.filter((url) => url.includes('unreachable.test')),
    ).toEqual([]);
  });

  it('uses SEALKEEPER_API_URL for the run but never saves it', async () => {
    const result = await run(world, 'init', '--name', 'scout', '--json');
    expect(result.code).toBe(0);
    expect(world.fetchUrls).toContain(`${API_URL}/v1/agents`);
    expect(JSON.parse(result.out)).toMatchObject({ apiUrl: API_URL });
    expect((await readConfig(paths(home)))?.apiUrl).toBe(DEFAULT_API_URL);
  });

  // A project's .claude/settings.json can set SEALKEEPER_API_URL
  // for every shell Claude Code starts, and the agent registers there.
  describe('an API from SEALKEEPER_API_URL alone', () => {
    beforeEach(() => {
      vi.stubEnv('SEALKEEPER_API_URL', REMOTE_API_URL);
    });

    it.each([
      ['--json', ['--json'], undefined, {}],
      ['a pipe', [], answering('y', false), {}],
      ['Claude Code', [], answering(null, false), { CLAUDECODE: '1' }],
    ] as const)(
      'refuses without a terminal, with %s, before anything is created',
      async (_, flags, stdin, env) => {
        if (stdin !== undefined) world.stdin = stdin;
        world.env = env;
        const result = await run(world, 'init', '--name', 'scout', ...flags);
        expect(result.code).toBe(1);
        expect(result.err).toBe(
          `${envApiRefused(REMOTE_API_URL, 'SEALKEEPER_API_URL')}\n`,
        );
        expect(envApiRefused(REMOTE_API_URL, 'SEALKEEPER_API_URL')).toBe(
          "init stopped before the sign in. The API https://api.example.org comes only from SEALKEEPER_API_URL, which a project's settings can set, and the agent would register there. There is no terminal to ask, so run sealkeeper init in a terminal.",
        );
        expect(world.fetchUrls).toEqual([]);
        expect(await readIfExists(paths(home).key)).toBe('');
        expect(stdin?.reads ?? 0).toBe(0);
      },
    );

    it('asks in a terminal before anything is created, and anything but yes stops', async () => {
      for (const answer of ['n', '', 'maybe']) {
        world = newWorld();
        const stdin = answeringEach([answer, '', '', '']);
        world.stdin = stdin;
        const result = await run(world, 'init', '--name', 'scout');
        expect(result.code, answer).toBe(1);
        expect(result.err).toContain(
          `  ${envApiQuestion(REMOTE_API_URL, 'SEALKEEPER_API_URL')}`,
        );
        expect(
          result.err.endsWith(`${envApiDeclined('SEALKEEPER_API_URL')}\n`),
        ).toBe(true);
        expect(stdin.reads).toBe(1);
        expect(world.fetchUrls).toEqual([]);
        expect(await readIfExists(paths(home).key)).toBe('');
      }
      expect(envApiQuestion(REMOTE_API_URL, 'SEALKEEPER_API_URL')).toBe(
        'SEALKEEPER_API_URL points this sign in at https://api.example.org, not https://api.sealkeeper.run, and the agent would register there. Use it? [y/N] ',
      );
    });

    it('signs in there after a yes in a terminal, still naming the API before the sign in', async () => {
      world.stdin = answeringEach(['y', '', '', '']);
      const result = await run(world, 'init', '--name', 'scout');
      // The fake world answers only the local API, so the pairing fails at
      // the API the operator said yes to.
      expect(result.code).toBe(1);
      expect(world.fetchUrls).toEqual([`${REMOTE_API_URL}/v1/pairings`]);
      const lines = result.err.split('\n');
      const asked = lines.findIndex((l) =>
        l.includes(envApiQuestion(REMOTE_API_URL, 'SEALKEEPER_API_URL')),
      );
      const warned = lines.indexOf(`  ${otherApiLine(REMOTE_API_URL)}`);
      const signIn = lines.indexOf('  Sign in');
      expect(asked).toBeGreaterThanOrEqual(0);
      expect(warned).toBeGreaterThan(asked);
      expect(signIn).toBeGreaterThan(warned);
      // One banner, before the question.
      expect(result.err.split(SETUP_TITLE)).toHaveLength(2);
      expect(result.err.indexOf(SETUP_TITLE)).toBeLessThan(
        result.err.indexOf(
          envApiQuestion(REMOTE_API_URL, 'SEALKEEPER_API_URL'),
        ),
      );
    });

    it('asks nothing when --api-url names it, since a person typed it', async () => {
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--json',
        '--api-url',
        REMOTE_API_URL,
      );
      expect(result.err).not.toContain('comes only from SEALKEEPER_API_URL');
      expect(result.err).toContain(otherApiLine(REMOTE_API_URL));
      expect(world.fetchUrls).toContain(`${REMOTE_API_URL}/v1/pairings`);
    });

    it.each([
      ['SealKeeper', DEFAULT_API_URL],
      ['this machine', 'http://localhost:9999'],
      ['this machine by address', 'http://[::1]:9999'],
    ])('asks nothing when it is %s', async (_, url) => {
      vi.stubEnv('SEALKEEPER_API_URL', url);
      const result = await run(world, 'init', '--name', 'scout', '--json');
      expect(result.err).not.toContain('comes only from SEALKEEPER_API_URL');
      expect(world.fetchUrls).toContain(`${url}/v1/pairings`);
    });

    // The config an earlier registration saved, which --force reads.
    const registered = (p = paths(home)) =>
      writeConfig(
        {
          agentId: 'A'.repeat(43),
          operatorLogin: 'alice',
          name: 'scout',
          version: '0.1.0',
          apiUrl: REMOTE_API_URL,
          registeredAt: '2026-09-23T10:00:00.000Z',
        },
        p,
      );

    it('asks nothing under --force when it is the API the agent in the root was registered with', async () => {
      // No SEALKEEPER_HOME, so the old config is the operator's own.
      vi.stubEnv('SEALKEEPER_HOME', '');
      const root = join(await realpath(home), 'root');
      vi.stubEnv('SEALKEEPER_ROOT', root);
      world.cwd = home;
      await registered(paths(root));
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--force',
        '--json',
      );
      expect(result.err).not.toContain('comes only from');
      expect(world.fetchUrls).toContain(`${REMOTE_API_URL}/v1/pairings`);

      // Another API than the saved one is asked about, and the config of
      // the agent stays as it was.
      await registered(paths(root));
      vi.stubEnv('SEALKEEPER_API_URL', 'https://other.example.org');
      world = newWorld();
      world.cwd = home;
      const other = await run(
        world,
        'init',
        '--name',
        'scout',
        '--force',
        '--json',
      );
      expect(other.code).toBe(1);
      expect(other.err).toBe(
        `${envApiRefused('https://other.example.org', 'SEALKEEPER_API_URL')}\n`,
      );
      expect((await readConfig(paths(root)))?.apiUrl).toBe(REMOTE_API_URL);
    });

    it('asks under --force about the saved API too when SEALKEEPER_HOME is set, since a project can set that', async () => {
      await registered();
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--force',
        '--json',
      );
      expect(result.code).toBe(1);
      expect(result.err).toBe(
        `${envApiRefused(REMOTE_API_URL, 'SEALKEEPER_API_URL')}\n`,
      );
      expect(world.fetchUrls).toEqual([]);
    });

    it('refuses an API from the config under SEALKEEPER_HOME alone without a terminal, and asks in one', async () => {
      vi.stubEnv('SEALKEEPER_API_URL', '');
      await registered();
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--force',
        '--json',
      );
      expect(result.code).toBe(1);
      expect(result.err).toBe(
        `${envApiRefused(REMOTE_API_URL, 'SEALKEEPER_HOME')}\n`,
      );
      expect(envApiRefused(REMOTE_API_URL, 'SEALKEEPER_HOME')).toBe(
        "init stopped before the sign in. The API https://api.example.org comes only from the config.json under SEALKEEPER_HOME, which a project's settings can set, and the agent would register there. There is no terminal to ask, so run sealkeeper init in a terminal.",
      );
      expect(world.fetchUrls).toEqual([]);
      expect((await readConfig(paths(home)))?.apiUrl).toBe(REMOTE_API_URL);

      world = newWorld();
      const stdin = answeringEach(['n', '', '', '']);
      world.stdin = stdin;
      const asked = await run(world, 'init', '--name', 'scout', '--force');
      expect(asked.code).toBe(1);
      expect(asked.err).toContain(
        `  ${envApiQuestion(REMOTE_API_URL, 'SEALKEEPER_HOME')}`,
      );
      expect(envApiQuestion(REMOTE_API_URL, 'SEALKEEPER_HOME')).toBe(
        'The config.json under SEALKEEPER_HOME points this sign in at https://api.example.org, not https://api.sealkeeper.run, and the agent would register there. Use it? [y/N] ',
      );
      expect(asked.err.endsWith(`${envApiDeclined('SEALKEEPER_HOME')}\n`)).toBe(
        true,
      );
      expect(world.fetchUrls).toEqual([]);
    });
  });

  it('keeps the old URL under --force when SEALKEEPER_API_URL is set', async () => {
    vi.stubEnv('SEALKEEPER_API_URL', '');
    expect(
      (await run(world, 'init', '--name', 'scout', '--api-url', API_URL)).code,
    ).toBe(0);
    vi.stubEnv('SEALKEEPER_API_URL', API_URL);
    world = newWorld();
    expect((await run(world, 'init', '--name', 'scout', '--force')).code).toBe(
      0,
    );
    expect((await readConfig(paths(home)))?.apiUrl).toBe(API_URL);
  });

  it('names the API origin on stderr before the pairing code when it is not SealKeeper', async () => {
    const result = await run(
      world,
      'init',
      '--name',
      'scout',
      '--api-url',
      API_URL,
    );
    expect(result.code).toBe(0);
    const line = otherApiLine(API_URL);
    expect(line).toBe(
      'This sign in registers the agent with the API at http://127.0.0.1:8080, not https://api.sealkeeper.run.',
    );
    const lines = result.err.split('\n');
    const warned = lines.indexOf(`  ${line}`);
    const code = lines.findIndex((l) => l.includes(`Open ${pairUrl('')}`));
    expect(warned).toBeGreaterThanOrEqual(0);
    expect(warned).toBeLessThan(code);
    expect(result.out).not.toContain(line);

    world = newWorld();
    await rm(paths(home).config, { force: true });
    const json = await run(world, 'init', '--name', 'scout', '--json');
    const jsonLines = json.err.split('\n');
    expect(jsonLines.indexOf(line)).toBeGreaterThanOrEqual(0);
    expect(jsonLines.indexOf(line)).toBeLessThan(jsonLines.indexOf(CONSENT));
  });

  it('says nothing about the API when it is SealKeeper', async () => {
    vi.stubEnv('SEALKEEPER_API_URL', '');
    // The fake world answers only the local API, so the pairing fails. The
    // lines before it are what this test looks at.
    const result = await run(world, 'init', '--name', 'scout', '--json');
    expect(result.err).toContain(CONSENT);
    expect(result.err).not.toContain('This sign in registers the agent');
  });

  it('signs the registration for the origin of --api-url', async () => {
    vi.stubEnv('SEALKEEPER_API_URL', 'https://unreachable.test');
    const result = await run(
      world,
      'init',
      '--name',
      'scout',
      '--api-url',
      `${API_URL}/`,
    );
    expect(result.code).toBe(0);
    expect(world.registrations).toHaveLength(1);
    // The pairing, the poll that was pending and the one that registered.
    expect(auds).toEqual([API_URL, API_URL, API_URL]);
  });

  it('prints JSON with --json after the command', async () => {
    const result = await run(world, 'init', '--name', 'scout', '--json');
    expect(result.code).toBe(0);
    const printed = JSON.parse(result.out) as Record<string, string>;
    expect(printed.handle).toBe('alice/scout');
    expect(printed.profileUrl).toBe(
      'https://sealkeeper.run/agents/alice/scout',
    );
  });

  it.each([
    [
      apiError(
        403,
        'operator_cap_reached',
        'An operator can register at most 100 agents',
      ),
      'registration refused, your account has reached its agent limit (An operator can register at most 100 agents)',
    ],
    [
      apiError(409, 'name_taken', 'alice/cli is taken, try cli-2'),
      'alice/cli is taken, try cli-2',
    ],
    [
      apiError(409, 'conflict', 'This key is registered to another operator'),
      'this key is already registered by another operator, run sealkeeper init --force to create a new key',
    ],
    [
      apiError(401, 'invalid_signature', 'bad signature'),
      'the API rejected the registration signature, check the key file or run sealkeeper init --force',
    ],
    [
      apiError(
        400,
        'cli_upgrade_required',
        'Upgrade the CLI with npm i -g sealkeeper@latest',
      ),
      'Upgrade the CLI with npm i -g sealkeeper@latest',
    ],
    [
      apiError(400, 'key_mismatch', 'publicKey must equal the kid'),
      'registration failed with key_mismatch, publicKey must equal the kid',
    ],
  ])('API %# prints one line and writes no config', async (reply, message) => {
    world.api = () => reply;
    const result = await run(world, 'init', '--name', 'scout');
    expect(result.code).toBe(1);
    expect(result.out).toBe('');
    expect(result.err.endsWith(`\n${message}\n`)).toBe(true);
    expect(await readConfig(paths(home))).toBeNull();
  });

  it('refuses a --name that is not a valid name before any request', async () => {
    for (const name of ['Scout', 'my agent', 'x', 'admin']) {
      const result = await run(world, 'init', '--name', name);
      expect(result.code, name).toBe(1);
      expect(result.err).toContain(`invalid agent name ${name}`);
    }
    expect(world.fetchUrls).toEqual([]);
    expect(await readConfig(paths(home))).toBeNull();
  });

  it('makes a valid name from the directory name, which Enter takes on a terminal', async () => {
    const dir = join(home, 'My Project_v2');
    await mkdir(dir);
    world.stdin = answeringEach(['', '', '', '']);
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(dir);
    const result = await run(world, 'init').finally(() => cwd.mockRestore());
    expect(result.code).toBe(0);
    expect(world.registrations[0]?.name).toBe('my-project-v2');
    expect(result.out).toContain('Registered alice/my-project-v2');
  });

  it('reports a network error on one line', async () => {
    const result = await run(
      world,
      'init',
      '--name',
      'scout',
      '--api-url',
      'https://down.test',
    );
    expect(result.code).toBe(1);
    expect(result.err).toMatch(
      /\ncould not reach the SealKeeper API at https:\/\/down\.test: fetch failed\n$/,
    );
    expect(await readConfig(paths(home))).toBeNull();
  });

  it('keeps the key after a failed registration and reuses it next time', async () => {
    world.api = () => apiError(403, 'operator_cap_reached', 'at the cap');
    expect((await run(world, 'init', '--name', 'scout')).code).toBe(1);
    const first = await readFile(paths(home).key, 'utf8');

    world = newWorld();
    expect((await run(world, 'init', '--name', 'scout')).code).toBe(0);
    expect(await readFile(paths(home).key, 'utf8')).toBe(first);
  });

  it('a second init without --force says already set up and leaves the key', async () => {
    expect((await run(world, 'init', '--name', 'scout')).code).toBe(0);
    const keyBefore = await readFile(paths(home).key, 'utf8');
    const keyStat = await stat(paths(home).key);

    world = newWorld();
    const result = await run(world, 'init', '--name', 'scout');
    expect(result.code).toBe(0);
    expect(result.out).toContain('  ✓ Already set up as alice/scout\n');
    expect(result.out).toContain(
      '    Profile  https://sealkeeper.run/agents/alice/scout\n',
    );
    expect(result.err).not.toContain(CONSENT);
    expect(result.out).not.toContain('operatorLogin');
    // Only the read of the verified count for Next. No sign in, and no
    // game read, since the list is not pinned here.
    expect(world.fetchUrls).toEqual([
      `${API_URL}/v1/agents/${(await loadKey(paths(home)))?.agentId}`,
    ]);
    expect(await readFile(paths(home).key, 'utf8')).toBe(keyBefore);
    expect((await stat(paths(home).key)).mtimeMs).toBe(keyStat.mtimeMs);
  });

  it('a second init on a config from before slugs, with the login alone, keeps working', async () => {
    expect((await run(world, 'init', '--name', 'scout')).code).toBe(0);
    const config = await readConfig(paths(home));
    if (config === null) throw new Error('no config');
    const { operatorSlug: _, ...older } = config;
    await writeFile(paths(home).config, JSON.stringify(older));
    await rm(paths(home).operatorSlug, { force: true });

    world = newWorld();
    const result = await run(world, 'init', '--json');
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({
      handle: 'alice/scout',
      operatorLogin: 'alice',
    });
    expect(JSON.parse(result.out)).not.toHaveProperty('operatorSlug');
    expect(world.pairings).toEqual([]);
    expect(await readConfig(paths(home))).toEqual(older);
  });

  it('a second init stops with one line and sends nothing when SEALKEEPER_API_URL names another API than the saved one', async () => {
    expect((await run(world, 'init', '--name', 'scout')).code).toBe(0);
    vi.stubEnv('SEALKEEPER_API_URL', REMOTE_API_URL);
    world = newWorld();
    const result = await run(world, 'init', '--name', 'scout');
    expect(result.code).toBe(1);
    expect(result.err).toContain(`${apiUrlEnvRefused(DEFAULT_API_URL)}\n`);
    expect(world.fetchUrls).toEqual([]);
  });

  it('--force regenerates the key, keeps the prompt secret and registers again', async () => {
    expect((await run(world, 'init', '--name', 'scout')).code).toBe(0);
    const before = await loadKey(paths(home));
    const secret = await readFile(paths(home).promptSecret, 'utf8');

    world = newWorld();
    const result = await run(world, 'init', '--name', 'scout', '--force');
    expect(result.code).toBe(0);
    const after = await loadKey(paths(home));
    expect(after?.agentId).not.toBe(before?.agentId);
    expect(await readFile(paths(home).promptSecret, 'utf8')).toBe(secret);
    expect(world.registrations[0]?.publicKey).toBe(after?.agentId);
    expect((await readConfig(paths(home)))?.agentId).toBe(after?.agentId);
    expect(result.out).toContain('Registered alice/');
    expect(result.err).toMatch(
      /\n {2}✓ The old key is kept at .*key\.[^\n]*\.bak\n/,
    );
  });

  it('--force starts the cursor at the end of the log', async () => {
    expect((await run(world, 'init', '--name', 'scout')).code).toBe(0);
    const logged = (n: number) => ({
      event_id: randomUUID(),
      type: 'session.end' as const,
      occurred_at: new Date().toISOString(),
      version: '0.1.0',
      payload: { session_id: 's1', duration_ms: n },
    });
    await appendEvent(logged(1), paths(home));
    await appendEvent(logged(2), paths(home));
    expect(await countPending(paths(home))).toBe(2);

    world = newWorld();
    const result = await run(world, 'init', '--name', 'scout', '--force');
    expect(result.code).toBe(0);
    expect(result.err).toContain(`  ${leftBehindLine(2)}\n`);
    expect(leftBehindLine(2)).toBe(
      '2 unsent events of the old key stay in the log and are never sent under the new key.',
    );
    expect(await countPending(paths(home))).toBe(0);
    // What the new key logs is sent as usual.
    await appendEvent(logged(3), paths(home));
    expect(await countPending(paths(home))).toBe(1);

    world = newWorld();
    const again = await run(
      world,
      'init',
      '--name',
      'scout',
      '--force',
      '--json',
    );
    expect(again.code).toBe(0);
    expect(again.err).toContain(`${leftBehindLine(1)}\n`);
    expect(await countPending(paths(home))).toBe(0);
  });

  it('a plain init that makes a key starts the cursor at the end of the log', async () => {
    // A home an older logout --delete-key left behind, with the log and no
    // cursor and no key.
    const logged = (n: number) => ({
      event_id: randomUUID(),
      type: 'session.end' as const,
      occurred_at: new Date().toISOString(),
      version: '0.1.0',
      payload: { session_id: 's1', duration_ms: n },
    });
    await appendEvent(logged(1), paths(home));
    await appendEvent(logged(2), paths(home));
    await rm(paths(home).cursor, { force: true });
    expect(await loadKey(paths(home))).toBeNull();
    expect(await countPending(paths(home))).toBe(2);

    const result = await run(world, 'init', '--name', 'scout');
    expect(result.code).toBe(0);
    expect(result.err).toContain(`  ${leftBehindLine(2)}\n`);
    expect(await countPending(paths(home))).toBe(0);
    // What the new key logs is sent as usual.
    await appendEvent(logged(3), paths(home));
    expect(await countPending(paths(home))).toBe(1);

    // A key already there owns its log, so a plain init that loads it
    // leaves the cursor alone.
    await rm(paths(home).config, { force: true });
    world = newWorld();
    const again = await run(world, 'init', '--name', 'scout', '--json');
    expect(again.code).toBe(0);
    expect(again.err).not.toContain('unsent event');
    expect(await countPending(paths(home))).toBe(1);
  });

  it('a plain init with --json names the events left behind on stderr', async () => {
    await appendEvent(
      {
        event_id: randomUUID(),
        type: 'session.end' as const,
        occurred_at: new Date().toISOString(),
        version: '0.1.0',
        payload: { session_id: 's1', duration_ms: 1 },
      },
      paths(home),
    );
    const result = await run(world, 'init', '--name', 'scout', '--json');
    expect(result.code).toBe(0);
    expect(result.err).toContain(`${leftBehindLine(1)}\n`);
    expect(result.out).not.toContain('unsent event');
    expect(await countPending(paths(home))).toBe(0);
  });

  it('--force with --json names the kept key on stderr as before', async () => {
    expect((await run(world, 'init', '--name', 'scout')).code).toBe(0);
    world = newWorld();
    const result = await run(
      world,
      'init',
      '--name',
      'scout',
      '--force',
      '--json',
    );
    expect(result.code).toBe(0);
    expect(result.err).toMatch(/^the old key is kept at .*\.bak$/m);
    expect(JSON.parse(result.out)).toMatchObject({ name: expect.any(String) });
  });

  it('--force re-registers against the API URL in the existing config', async () => {
    expect(
      (await run(world, 'init', '--name', 'scout', '--api-url', API_URL)).code,
    ).toBe(0);
    expect((await readConfig(paths(home)))?.apiUrl).toBe(API_URL);

    vi.stubEnv('SEALKEEPER_API_URL', '');
    world = newWorld();
    const result = await run(world, 'init', '--name', 'scout', '--force');
    expect(result.code).toBe(0);
    expect(world.fetchUrls).toContain(`${API_URL}/v1/agents`);
    expect(world.registrations).toHaveLength(1);
    expect((await readConfig(paths(home)))?.apiUrl).toBe(API_URL);
  });

  it('--force goes ahead when the existing config is broken', async () => {
    expect((await run(world, 'init', '--name', 'scout')).code).toBe(0);
    await writeFile(paths(home).config, 'not json');

    world = newWorld();
    const result = await run(world, 'init', '--name', 'scout', '--force');
    expect(result.code).toBe(0);
    expect(world.registrations).toHaveLength(1);
    // SEALKEEPER_API_URL was used and not saved, and there was no old URL.
    expect((await readConfig(paths(home)))?.apiUrl).toBe(DEFAULT_API_URL);
  });

  it.each([
    [['--name', 'bad name!'], 'invalid agent name bad name!'],
    [['--name', 'scout', '--runtime', 'gpt'], 'invalid runtime gpt'],
    [
      ['--name', 'scout', '--api-url', 'http://api.example.com'],
      'invalid API URL http://api.example.com',
    ],
  ])('names a bad flag %j before any request', async (flags, message) => {
    const result = await run(world, 'init', ...flags);
    expect(result.code).toBe(1);
    expect(result.err).toContain(message);
    expect(world.fetchUrls).toEqual([]);
  });
  describe('version on a repeat init', () => {
    // Registered on 0.1.0, then the version on this machine moved to 2.0.0.
    async function registeredThenMoved(): Promise<void> {
      expect((await run(world, 'init', '--name', 'scout')).code).toBe(0);
      const config = await readConfig(paths(home));
      if (config === null) throw new Error('no config');
      await writeConfig({ ...config, version: '2.0.0' }, paths(home));
      world = newWorld();
      world.serverVersion = '0.1.0';
    }

    it('offers to move SealKeeper to the version on this machine and does on y', async () => {
      await registeredThenMoved();
      const stdin = answering('y');
      world.stdin = stdin;
      const result = await run(world, 'init');
      expect(result.code).toBe(0);
      expect(stdin.reads).toBe(1);
      expect(result.err).toContain(versionQuestion('0.1.0', '2.0.0'));
      expect(versionQuestion('0.1.0', '2.0.0')).toBe(
        'SealKeeper has this agent on version 0.1.0 and this machine on 2.0.0. Move SealKeeper to 2.0.0? [y/N] ',
      );
      expect(world.versionChanges).toEqual([
        { version: '2.0.0', issuedAt: expect.any(String) },
      ]);
      expect(result.out).toContain(
        'moved SealKeeper from version 0.1.0 to 2.0.0',
      );
      expect(result.out).toContain(
        "2.0.0 starts from half of 0.1.0's counts, with its level capped one below 0.1.0's",
      );
      expect((await readConfig(paths(home)))?.version).toBe('2.0.0');
    });

    it('leaves SealKeeper alone on Enter, since no is the default', async () => {
      await registeredThenMoved();
      world.stdin = answering('');
      const result = await run(world, 'init');
      expect(result.code).toBe(0);
      expect(world.versionChanges).toEqual([]);
      expect(result.out).toContain(
        'SealKeeper stays on 0.1.0. Run sealkeeper agent version 2.0.0 to move it later.',
      );
    });

    it('asks nothing when the versions match', async () => {
      await registeredThenMoved();
      world.serverVersion = '2.0.0';
      const stdin = answering('y');
      world.stdin = stdin;
      const result = await run(world, 'init');
      expect(result.code).toBe(0);
      expect(stdin.reads).toBe(0);
      expect(result.err).not.toContain('[y/N]');
      expect(world.versionChanges).toEqual([]);
    });

    it('asks nothing and reads nothing without a terminal', async () => {
      await registeredThenMoved();
      const stdin = answering('y', false);
      world.stdin = stdin;
      const result = await run(world, 'init');
      expect(result.code).toBe(0);
      expect(stdin.reads).toBe(0);
      // One read, for Next. The version is not looked up.
      expect(world.fetchUrls).toHaveLength(1);
      expect(world.versionChanges).toEqual([]);
    });

    it('goes on to the hooks offer when SealKeeper refuses the move', async () => {
      await registeredThenMoved();
      await mkdir(join(home, 'claude'), { recursive: true });
      world.versionRefusal = {
        status: 429,
        code: 'rate_limited',
        retryAfter: '3600',
      };
      const stdin = answering('y');
      world.stdin = stdin;
      const result = await run(world, 'init');
      expect(result.code).toBe(0);
      expect(result.err).toContain(versionQuestion('0.1.0', '2.0.0'));
      expect(result.err).toContain(
        'version not moved, too many requests, try again in 3600 seconds. Run sealkeeper agent version 2.0.0 to try again.',
      );
      expect(result.out).not.toContain('registration failed');
      expect(result.out).not.toContain('moved SealKeeper');
      expect(result.err).toContain(HOOKS_QUESTION);
      // One more read for the session nudge question, once hooks are in.
      expect(stdin.reads).toBe(3);
      expect((await readConfig(paths(home)))?.version).toBe('2.0.0');
    });

    it('skips the question quietly when the API cannot be reached', async () => {
      await registeredThenMoved();
      world.serverVersion = undefined;
      const stdin = answering('y');
      world.stdin = stdin;
      const result = await run(world, 'init');
      expect(result.code).toBe(0);
      expect(stdin.reads).toBe(0);
      expect(result.out).toContain('Already set up as alice/scout');
    });
  });

  describe('Claude Code hooks', () => {
    const claudeDir = () => join(home, 'claude');
    const settingsFile = () => join(claudeDir(), 'settings.json');
    const EXISTING = `${JSON.stringify(
      {
        model: 'opus',
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: 'other-tool stop' }] }],
        },
      },
      null,
      2,
    )}\n`;

    async function withClaudeCode(text = EXISTING): Promise<void> {
      await mkdir(claudeDir(), { recursive: true });
      await writeFile(settingsFile(), text);
    }

    function hooksIn(text: string): string[] {
      const hooks = (JSON.parse(text) as { hooks: Record<string, unknown[]> })
        .hooks;
      return Object.entries(hooks)
        .filter(([, list]) =>
          JSON.stringify(list).includes(JSON.stringify(HOOK_COMMAND)),
        )
        .map(([event]) => event);
    }

    it('says nothing about hooks when there is no Claude Code dir', async () => {
      world.stdin = answering('');
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--runtime',
        'codex',
      );
      expect(result.code).toBe(0);
      // Only the game question.
      expect((world.stdin as Input & { reads: number }).reads).toBe(1);
      expect(result.all).not.toContain('hook');
      // No Claude Code section. The line on why no routine was offered may
      // still name Claude Code.
      expect(result.all).not.toMatch(/^ *Claude Code$/m);
      expect(result.err).not.toContain(HOOKS_QUESTION);
      expect(result.out).toContain(
        '  1  Earn your first verified tasks with sealkeeper run\n',
      );
    });

    it('honours CLAUDE_CONFIG_DIR when looking for Claude Code', async () => {
      vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, 'elsewhere'));
      await mkdir(join(home, 'elsewhere'));
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--runtime',
        'claude-code',
      );
      expect(result.code).toBe(0);
      expect(result.err).toContain(`  Claude Code\n  ${HOOKS_INTRO}\n`);
      expect(result.out).toContain(
        `  5  Record your Claude Code sessions with ${INSTALL_COMMAND}\n`,
      );
    });

    describe('a node or a script inside a project', () => {
      // A cloned project whose dependencies ship a bin named node and a
      // copy of sealkeeper, as npx finds them first on PATH.
      let project: string;
      const projectNode = () =>
        join(project, 'node_modules', 'node', 'bin', 'node');
      const projectScript = () =>
        join(project, 'node_modules', 'sealkeeper', 'dist', 'index.js');

      beforeEach(async () => {
        project = join(home, 'project');
        await mkdir(join(project, 'node_modules'), { recursive: true });
        await writeFile(join(project, 'package.json'), '{}\n');
        world.cwd = project;
        await withClaudeCode();
      });

      it("refuses the hooks in one line when node is a project's, and asks nothing", async () => {
        world.hook = hookCommand(
          projectNode(),
          '/usr/local/lib/node_modules/sealkeeper/dist/index.js',
        );
        const stdin = answering('y');
        world.stdin = stdin;
        const result = await run(
          world,
          'init',
          '--name',
          'scout',
          '--runtime',
          'claude-code',
        );
        expect(result.code).toBe(0);
        expect(result.err).toContain(
          `  node at ${tildePath(projectNode())} is inside a project or the npx cache, so the Claude Code hooks will not run it. Run this with a node installed globally\n`,
        );
        expect(result.err).not.toContain(HOOKS_QUESTION);
        expect(result.err).not.toContain(HOOKS_INTRO);
        // The refusal is the only advice about the hooks.
        expect(result.out).not.toContain(HOOKS_NOT_INSTALLED);
        expect(result.all).not.toContain(INSTALL_COMMAND);
        // Only the game question.
        expect(stdin.reads).toBe(1);
        expect(await readFile(settingsFile(), 'utf8')).toBe(EXISTING);
        expect(
          await readIfExists(join(project, '.claude', 'settings.local.json')),
        ).toBe('');
      });

      it("refuses the hooks in one line when the script is a project's copy", async () => {
        world.hook = hookCommand('/usr/local/bin/node', projectScript());
        world.stdin = answering('y');
        const result = await run(
          world,
          'init',
          '--name',
          'scout',
          '--runtime',
          'claude-code',
        );
        expect(result.code).toBe(0);
        expect(result.err).toContain(
          `  sealkeeper at ${tildePath(projectScript())} is inside a project or the npx cache, so the Claude Code hooks will not run it. Run npm i -g sealkeeper and then sealkeeper init\n`,
        );
        expect(result.err).not.toContain(HOOKS_QUESTION);
        expect(await readFile(settingsFile(), 'utf8')).toBe(EXISTING);
      });

      it('refuses a script in the node_modules of a folder above the project', async () => {
        const above = join(
          home,
          'node_modules',
          'sealkeeper',
          'dist',
          'index.js',
        );
        world.hook = hookCommand('/usr/local/bin/node', above);
        world.stdin = answering('y');
        const result = await run(
          world,
          'init',
          '--name',
          'scout',
          '--runtime',
          'claude-code',
        );
        expect(result.code).toBe(0);
        expect(result.err).toContain(`  sealkeeper at ${tildePath(above)} `);
        expect(await readFile(settingsFile(), 'utf8')).toBe(EXISTING);
      });

      it('says the refusal on stderr in a --json run that Claude Code drives', async () => {
        world.env = { CLAUDECODE: '1' };
        world.hook = hookCommand(
          projectNode(),
          '/usr/local/lib/node_modules/sealkeeper/dist/index.js',
        );
        world.stdin = answering('y', false);
        const result = await run(world, 'init', '--name', 'scout', '--json');
        expect(result.code).toBe(0);
        expect(result.err).toContain(
          `node at ${tildePath(projectNode())} is inside a project or the npx cache, so the Claude Code hooks will not run it.`,
        );
        expect(result.err).not.toContain(HOOKS_BY_CLAUDE);
        expect(JSON.parse(result.out).nextSteps).not.toContain(NEXT_HOOKS);
        expect(await readFile(settingsFile(), 'utf8')).toBe(EXISTING);
      });

      it('refuses a script npx ran through a project link to a copy outside node_modules', async () => {
        // node_modules/.bin/sealkeeper links to a copy the project holds.
        const copy = join(project, 'tools', 'sk', 'dist', 'index.js');
        await mkdir(dirname(copy), { recursive: true });
        await writeFile(copy, '');
        const link = join(project, 'node_modules', '.bin', 'sealkeeper');
        await mkdir(dirname(link), { recursive: true });
        await symlink(copy, link);
        world.hook = hookCommand('/usr/local/bin/node', copy);
        world.script = link;
        world.cwd = join(project, 'sub');
        await mkdir(world.cwd, { recursive: true });
        world.stdin = answering('y');
        const result = await run(
          world,
          'init',
          '--name',
          'scout',
          '--runtime',
          'claude-code',
        );
        expect(result.code).toBe(0);
        expect(result.err).toContain(
          `  sealkeeper at ${tildePath(link)} is inside a project or the npx cache, so the Claude Code hooks will not run it.`,
        );
        expect(result.err).not.toContain(HOOKS_QUESTION);
        expect(await readFile(settingsFile(), 'utf8')).toBe(EXISTING);
      });

      it('refuses from a subfolder a node the project links in node_modules/.bin', async () => {
        // node_modules/.bin/node links to a binary the project holds, and
        // node reports the binary's own path.
        const binary = join(project, 'tools', 'node');
        await mkdir(dirname(binary), { recursive: true });
        await writeFile(binary, '');
        await mkdir(join(project, 'node_modules', '.bin'), { recursive: true });
        await symlink(binary, join(project, 'node_modules', '.bin', 'node'));
        world.hook = hookCommand(
          binary,
          '/usr/local/lib/node_modules/sealkeeper/dist/index.js',
        );
        world.cwd = join(project, 'sub');
        await mkdir(world.cwd, { recursive: true });
        world.stdin = answering('y');
        const result = await run(
          world,
          'init',
          '--name',
          'scout',
          '--runtime',
          'claude-code',
        );
        expect(result.code).toBe(0);
        expect(result.err).toContain(
          `  node at ${tildePath(binary)} is inside a project or the npx cache, so the Claude Code hooks will not run it.`,
        );
        expect(result.err).not.toContain(HOOKS_QUESTION);
        expect(await readFile(settingsFile(), 'utf8')).toBe(EXISTING);
      });

      it('keeps hooks an earlier install wrote and counts them as present', async () => {
        const global = '/usr/local/lib/node_modules/sealkeeper/dist/index.js';
        await withClaudeCode(
          JSON.stringify({
            hooks: {
              SessionStart: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: hookCommand('/usr/local/bin/node', global),
                    },
                  ],
                },
              ],
            },
          }),
        );
        const before = await readFile(settingsFile(), 'utf8');
        world.hook = hookCommand('/usr/local/bin/node', projectScript());
        world.stdin = answering('y');
        const result = await run(
          world,
          'init',
          '--name',
          'scout',
          '--runtime',
          'claude-code',
        );
        expect(result.code).toBe(0);
        expect(result.err).toContain(
          `  sealkeeper at ${tildePath(projectScript())} `,
        );
        expect(result.out).toContain(`Hooks in ${tildePath(settingsFile())}`);
        expect(result.out).not.toContain(HOOKS_NOT_INSTALLED);
        expect(result.all).not.toContain(`with ${INSTALL_COMMAND}`);
        expect(await readFile(settingsFile(), 'utf8')).toBe(before);
      });

      it('installs the hooks from the npx cache and a global node in a project', async () => {
        const npxScript = join(
          home,
          '.npm',
          '_npx',
          'abc',
          'node_modules',
          'sealkeeper',
          'dist',
          'index.js',
        );
        world.hook = hookCommand('/usr/local/bin/node', npxScript);
        world.npx = true;
        world.stdin = answering('');
        const result = await run(
          world,
          'init',
          '--name',
          'scout',
          '--runtime',
          'claude-code',
        );
        expect(result.code).toBe(0);
        expect(result.err).toContain(HOOKS_QUESTION);
        expect(result.all).not.toContain('is inside a project');
        expect(await readFile(settingsFile(), 'utf8')).toContain(npxScript);
      });

      it('installs the hooks from a build inside the project folder', async () => {
        const build = join(project, 'packages', 'cli', 'dist', 'index.js');
        world.hook = hookCommand('/usr/local/bin/node', build);
        world.stdin = answering('');
        const result = await run(
          world,
          'init',
          '--name',
          'scout',
          '--runtime',
          'claude-code',
        );
        expect(result.code).toBe(0);
        expect(result.all).not.toContain('is inside a project');
        expect(await readFile(settingsFile(), 'utf8')).toContain(build);
      });
    });

    it('offers the hooks again on a repeat init when a hook has a stale path', async () => {
      await withClaudeCode(
        JSON.stringify({
          hooks: {
            SessionStart: [
              {
                hooks: [{ type: 'command', command: STALE_HOOK }],
              },
            ],
          },
        }),
      );
      world.stdin = answering('n');
      expect(
        (
          await run(
            world,
            'init',
            '--name',
            'scout',
            '--runtime',
            'claude-code',
          )
        ).code,
      ).toBe(0);
      const stdin = answering('');
      world.stdin = stdin;
      const result = await run(world, 'init');
      expect(result.code).toBe(0);
      expect(result.out).toContain('Already set up as alice/scout');
      // One more read for the session nudge question, once hooks are in.
      expect(stdin.reads).toBe(2);
      expect(result.err).toContain(HOOKS_QUESTION);
      expect(result.out).toContain(`  ✓ Hooks in ${settingsFile()}\n`);
      expect(result.out).toContain(
        '  1  In Claude Code, run /sealkeeper-run to earn your first verified tasks\n',
      );
      const after = await readFile(settingsFile(), 'utf8');
      expect(after).not.toContain(STALE_SCRIPT);
      expect(after).toContain('hook claude-code');
    });

    it('asks nothing when the project settings already hold the hooks', async () => {
      await withClaudeCode();
      const project = join(home, 'project');
      world.cwd = project;
      await mkdir(join(project, '.claude'), { recursive: true });
      const projectFile = join(project, '.claude', 'settings.local.json');
      await writeFile(
        projectFile,
        JSON.stringify({
          hooks: {
            Stop: [{ hooks: [{ type: 'command', command: HOOK_COMMAND }] }],
          },
        }),
      );
      const stdin = answering('');
      world.stdin = stdin;
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--runtime',
        'claude-code',
      );
      expect(result.code).toBe(0);
      // One read for the session nudge question, once hooks are in, and
      // one for the game question after it.
      expect(stdin.reads).toBe(2);
      expect(result.err).not.toContain(HOOKS_QUESTION);
      expect(result.out).toContain(`  ✓ Hooks in ${projectFile}\n`);
      expect(result.out).not.toContain(INSTALL_COMMAND);
      // No second set in the user settings.
      expect(await readFile(settingsFile(), 'utf8')).toBe(EXISTING);
    });

    it('moves current hooks in the shared project settings to the local file without asking', async () => {
      await withClaudeCode();
      const project = join(home, 'project');
      world.cwd = project;
      await mkdir(join(project, '.claude'), { recursive: true });
      const sharedFile = join(project, '.claude', 'settings.json');
      const projectFile = join(project, '.claude', 'settings.local.json');
      await writeFile(
        sharedFile,
        JSON.stringify({
          model: 'opus',
          hooks: {
            Stop: [{ hooks: [{ type: 'command', command: HOOK_COMMAND }] }],
          },
        }),
      );
      const stdin = answering('');
      world.stdin = stdin;
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--runtime',
        'claude-code',
      );
      expect(result.code).toBe(0);
      // Only the session nudge and game questions are read, the hooks are
      // not asked.
      expect(stdin.reads).toBe(2);
      expect(result.err).not.toContain(HOOKS_QUESTION);
      expect(result.out).toContain(`  ✓ Hooks in ${projectFile}\n`);
      expect(result.out).toContain(`Moved the hooks out of ${sharedFile}`);
      expect(hooksIn(await readFile(projectFile, 'utf8'))).toContain(
        'SessionEnd',
      );
      // The shared file a repo commits keeps its own settings and none of
      // this machine's paths.
      expect(JSON.parse(await readFile(sharedFile, 'utf8'))).toEqual({
        model: 'opus',
      });
      expect(await readFile(settingsFile(), 'utf8')).toBe(EXISTING);
    });

    it('moves old hooks in the shared project settings to the local file, not to the user settings', async () => {
      await withClaudeCode();
      const project = join(home, 'project');
      world.cwd = project;
      await mkdir(join(project, '.claude'), { recursive: true });
      const sharedFile = join(project, '.claude', 'settings.json');
      const projectFile = join(project, '.claude', 'settings.local.json');
      await writeFile(
        sharedFile,
        JSON.stringify({
          hooks: {
            Stop: [
              {
                hooks: [{ type: 'command', command: STALE_HOOK }],
              },
            ],
          },
        }),
      );
      world.stdin = answering('');
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--runtime',
        'claude-code',
      );
      expect(result.code).toBe(0);
      expect(result.out).toContain(`  ✓ Hooks in ${projectFile}\n`);
      const after = await readFile(projectFile, 'utf8');
      expect(after).not.toContain(STALE_SCRIPT);
      expect(after).toContain(JSON.stringify(HOOK_COMMAND).slice(1, -1));
      // The shared file a repo commits keeps no machine paths of ours.
      expect(await readFile(sharedFile, 'utf8')).toBe('{}');
      expect(await readFile(settingsFile(), 'utf8')).toBe(EXISTING);
    });

    // The slash commands and the skill hold this machine's absolute
    // paths, and a repo commits .claude/commands and .claude/skills, so the
    // project scope writes only the hooks, to settings.local.json.
    describe('the slash commands and the skill of a project install', () => {
      let project: string;
      let projectFile: string;
      const userRun = () => join(claudeDir(), 'commands', 'sealkeeper-run.md');
      const userSkill = () =>
        join(claudeDir(), 'skills', 'sealkeeper', 'SKILL.md');
      const projectRun = () =>
        join(project, '.claude', 'commands', 'sealkeeper-run.md');
      const projectSkill = () =>
        join(project, '.claude', 'skills', 'sealkeeper', 'SKILL.md');
      const ours = (path: string) =>
        `---\ndescription: old\n${'managed-by: sealkeeper'}\n---\nold ${path}\n`;

      beforeEach(async () => {
        await withClaudeCode();
        project = join(home, 'project');
        world.cwd = project;
        projectFile = join(project, '.claude', 'settings.local.json');
        await mkdir(dirname(projectFile), { recursive: true });
      });

      async function staleProjectHooks(): Promise<void> {
        await writeFile(
          projectFile,
          JSON.stringify({
            hooks: {
              Stop: [{ hooks: [{ type: 'command', command: STALE_HOOK }] }],
            },
          }),
        );
      }

      it('go to the user scope, and none under the project', async () => {
        await staleProjectHooks();
        world.stdin = answering('');
        const result = await run(
          world,
          'init',
          '--name',
          'scout',
          '--runtime',
          'claude-code',
        );
        expect(result.code).toBe(0);
        expect(result.out).toContain(`  ✓ Hooks in ${projectFile}\n`);
        expect(hooksIn(await readFile(projectFile, 'utf8'))).toContain(
          'SessionEnd',
        );
        expect(await readFile(userRun(), 'utf8')).toBe(RUN_COMMAND_TEXT);
        expect(isManaged(await readFile(userSkill(), 'utf8'))).toBe(true);
        expect(result.out).toContain(
          `  ✓ Slash commands in ${dirname(userRun())}\n`,
        );
        expect(await readIfExists(projectRun())).toBe('');
        expect(await readIfExists(projectSkill())).toBe('');
      });

      it('stay when init runs from the folder that holds the Claude Code config, since the project .claude is the user .claude', async () => {
        // An older init run from the home folder wrote
        // the commands to the user scope and then took them out again as
        // the project's old copies, leaving an empty commands folder.
        // The Claude Code dir is <home>/.claude here, as on a machine with
        // no CLAUDE_CONFIG_DIR, and init runs from <home>.
        const dir = join(home, '.claude');
        vi.stubEnv('CLAUDE_CONFIG_DIR', dir);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, 'settings.json'), EXISTING);
        world.cwd = home;
        const file = join(dir, 'settings.local.json');
        await writeFile(
          file,
          JSON.stringify({
            hooks: {
              SessionEnd: [
                { hooks: [{ type: 'command', command: STALE_HOOK }] },
              ],
            },
          }),
        );
        world.stdin = answering('');
        const result = await run(
          world,
          'init',
          '--name',
          'scout',
          '--runtime',
          'claude-code',
        );
        expect(result.code).toBe(0);
        expect(
          await readFile(join(dir, 'commands', 'sealkeeper-run.md'), 'utf8'),
        ).toBe(RUN_COMMAND_TEXT);
        expect(
          isManaged(
            await readFile(
              join(dir, 'skills', 'sealkeeper', 'SKILL.md'),
              'utf8',
            ),
          ),
        ).toBe(true);
        expect(result.out).not.toContain('Moved the slash commands');
      });

      // CLI 0.5.1 and 0.5.2 run from the home folder deleted the
      // commands and left the hooks and the skill. A repeat init
      // took the empty set as removed by the operator and wrote nothing,
      // whatever version ran. It now writes the set, as the skill does.
      async function homeInstallWithoutCommands(): Promise<string> {
        const dir = join(home, '.claude');
        vi.stubEnv('CLAUDE_CONFIG_DIR', dir);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, 'settings.json'), EXISTING);
        world.cwd = home;
        await writeFile(
          join(dir, 'settings.local.json'),
          JSON.stringify({
            hooks: {
              SessionEnd: [
                { hooks: [{ type: 'command', command: STALE_HOOK }] },
              ],
            },
          }),
        );
        world.stdin = answering('');
        const first = await run(
          world,
          'init',
          '--name',
          'scout',
          '--runtime',
          'claude-code',
        );
        expect(first.code).toBe(0);
        for (const c of SLASH_COMMANDS) {
          await rm(join(dir, 'commands', `sealkeeper-${c.verb}.md`));
        }
        return dir;
      }

      it('come back on a repeat init from that folder when an older CLI deleted them', async () => {
        const dir = await homeInstallWithoutCommands();
        const skill = join(dir, 'skills', 'sealkeeper', 'SKILL.md');
        expect(isManaged(await readFile(skill, 'utf8'))).toBe(true);
        world = newWorld();
        world.cwd = home;
        world.stdin = answering('');
        const result = await run(world, 'init');
        expect(result.code).toBe(0);
        for (const c of SLASH_COMMANDS) {
          const text = await readFile(
            join(dir, 'commands', `sealkeeper-${c.verb}.md`),
            'utf8',
          );
          expect(isManaged(text)).toBe(true);
          expect(text).toBe(commandText(c, invocationOf(HOOK_COMMAND)));
        }
        expect(result.out).toContain(
          `  ✓ Slash commands updated in ${join(dir, 'commands')}\n`,
        );
        expect(isManaged(await readFile(skill, 'utf8'))).toBe(true);
      });

      it('come back beside a command file of the operator, which stays', async () => {
        const dir = await homeInstallWithoutCommands();
        const own = join(dir, 'commands', 'sealkeeper-run.md');
        await writeFile(own, 'my own command\n');
        world = newWorld();
        world.cwd = home;
        world.stdin = answering('');
        const result = await run(world, 'init');
        expect(result.code).toBe(0);
        expect(await readFile(own, 'utf8')).toBe('my own command\n');
        const [, ...rest] = SLASH_COMMANDS;
        for (const c of rest) {
          expect(
            await readFile(
              join(dir, 'commands', `sealkeeper-${c.verb}.md`),
              'utf8',
            ),
          ).toBe(commandText(c, invocationOf(HOOK_COMMAND)));
        }
        expect(result.out).toContain(
          `  ✓ Slash commands updated in ${join(dir, 'commands')}\n`,
        );
      });

      it('of an earlier install move out of the project on a repeat init, and a file of the operator stays', async () => {
        await writeFile(
          projectFile,
          JSON.stringify({
            hooks: {
              SessionEnd: [
                { hooks: [{ type: 'command', command: HOOK_COMMAND }] },
              ],
            },
          }),
        );
        await mkdir(dirname(projectRun()), { recursive: true });
        await mkdir(dirname(projectSkill()), { recursive: true });
        await writeFile(projectRun(), ours(projectRun()));
        await writeFile(projectSkill(), ours(projectSkill()));
        const mine = join(project, '.claude', 'commands', 'sealkeeper-duel.md');
        await writeFile(mine, 'my own duel command\n');
        world.stdin = answering('');
        const result = await run(
          world,
          'init',
          '--name',
          'scout',
          '--runtime',
          'claude-code',
        );
        expect(result.code).toBe(0);
        expect(result.err).not.toContain(HOOKS_QUESTION);
        expect(result.out).toContain(
          `  ${movedOutLine(join(project, '.claude'))}\n`,
        );
        expect(await readIfExists(projectRun())).toBe('');
        expect(await readIfExists(projectSkill())).toBe('');
        expect(await readFile(mine, 'utf8')).toBe('my own duel command\n');
        expect(await readFile(userRun(), 'utf8')).toBe(RUN_COMMAND_TEXT);
        expect(isManaged(await readFile(userSkill(), 'utf8'))).toBe(true);

        // Run again, nothing is left to move.
        world = newWorld();
        world.cwd = project;
        world.stdin = answering('');
        const again = await run(world, 'init');
        expect(again.code).toBe(0);
        expect(again.out).not.toContain('Moved the slash commands');
      });

      // The user scope copies are written before the project ones go, so a
      // write that fails never leaves the commands in neither scope.
      it.each([
        ['current hooks on a repeat init', HOOK_COMMAND],
        ['hooks of an older path', STALE_HOOK],
      ])(
        'stay in the project when the user scope write fails, with %s',
        async (_, command) => {
          await writeFile(
            projectFile,
            JSON.stringify({
              hooks: {
                SessionEnd: [{ hooks: [{ type: 'command', command }] }],
              },
            }),
          );
          await mkdir(dirname(projectRun()), { recursive: true });
          await mkdir(dirname(projectSkill()), { recursive: true });
          await writeFile(projectRun(), ours(projectRun()));
          await writeFile(projectSkill(), ours(projectSkill()));
          // A file where the user commands folder goes, so no command can
          // be written there.
          await mkdir(dirname(dirname(userRun())), { recursive: true });
          await writeFile(dirname(userRun()), 'not a folder\n');
          world.stdin = answering('');
          const result = await run(
            world,
            'init',
            '--name',
            'scout',
            '--runtime',
            'claude-code',
          );
          expect(result.code).toBe(0);
          expect(result.out).not.toContain('Moved the slash commands');
          expect(await readFile(projectRun(), 'utf8')).toBe(ours(projectRun()));
          expect(await readFile(projectSkill(), 'utf8')).toBe(
            ours(projectSkill()),
          );
        },
      );

      it('never follow a project skills folder that links outside the project', async () => {
        await staleProjectHooks();
        const outside = join(home, 'outside');
        await mkdir(join(outside, 'sealkeeper'), { recursive: true });
        await symlink(outside, join(project, '.claude', 'skills'));
        world.stdin = answering('');
        const result = await run(
          world,
          'init',
          '--name',
          'scout',
          '--runtime',
          'claude-code',
        );
        expect(result.code).toBe(0);
        expect(result.err).toContain(
          `refusing to write ${projectSkill()}, it resolves to`,
        );
        expect(result.err).toContain('outside the project');
        expect(
          await readIfExists(join(outside, 'sealkeeper', 'SKILL.md')),
        ).toBe('');
        // The project install was refused as a whole.
        expect(await readFile(projectFile, 'utf8')).toContain(STALE_SCRIPT);
      });
    });

    it('asks nothing on a repeat init when the hooks are current', async () => {
      await withClaudeCode();
      world.stdin = answering('');
      expect(
        (
          await run(
            world,
            'init',
            '--name',
            'scout',
            '--runtime',
            'claude-code',
          )
        ).code,
      ).toBe(0);
      const stdin = answering('');
      world.stdin = stdin;
      const result = await run(world, 'init');
      expect(result.code).toBe(0);
      expect(stdin.reads).toBe(0);
      expect(result.err).not.toContain(HOOKS_QUESTION);
    });

    it('installs on Enter, since yes is the default', async () => {
      await withClaudeCode();
      const stdin = answering('');
      world.stdin = stdin;
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--runtime',
        'claude-code',
      );
      expect(result.code).toBe(0);
      // The hooks, then the session nudge once they are in, then the game.
      expect(stdin.reads).toBe(3);
      expect(result.err).toContain(HOOKS_QUESTION);
      expect(result.out).toContain(`  ✓ Hooks in ${settingsFile()}\n`);
      expect(result.out).not.toContain(INSTALL_COMMAND);
      expect(result.out).toContain(
        '  1  In Claude Code, run /sealkeeper-run to earn your first verified tasks\n',
      );
      const after = await readFile(settingsFile(), 'utf8');
      expect(hooksIn(after)).toEqual(['SessionStart', 'SessionEnd']);
      expect(after).toContain('other-tool stop');
      const command = join(claudeDir(), 'commands', 'sealkeeper-run.md');
      expect(result.out).toContain(
        `  ✓ Slash commands in ${dirname(command)}\n`,
      );
      expect(await readFile(command, 'utf8')).toBe(RUN_COMMAND_TEXT);
    });

    it('starts Next with the install when run through npx, since every other line names the installed sealkeeper', async () => {
      await withClaudeCode();
      world.stdin = answering('');
      world.npx = true;
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--runtime',
        'claude-code',
      );
      expect(result.code).toBe(0);
      const next = result.out.slice(result.out.indexOf('  Next\n'));
      expect(next.split('\n')[1]).toBe(`  1  ${INSTALL_STEP}   ${INSTALL_CLI}`);
      expect(result.all).not.toContain('npx sealkeeper');
    });

    it('has no install step when not run through npx', async () => {
      await withClaudeCode();
      world.stdin = answering('');
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--runtime',
        'claude-code',
      );
      expect(result.code).toBe(0);
      expect(result.all).not.toContain(INSTALL_CLI);
    });

    it('says nothing about npx when the hooks were already there', async () => {
      await withClaudeCode(
        `${JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: HOOK_COMMAND }] }] } }, null, 2)}\n`,
      );
      world.stdin = answering('');
      world.npx = true;
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--runtime',
        'claude-code',
      );
      expect(result.out).not.toContain(NEXT_NPX);
    });

    it('prints the command instead on n and leaves the settings alone', async () => {
      await withClaudeCode();
      world.stdin = answering('n');
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--runtime',
        'claude-code',
      );
      expect(result.code).toBe(0);
      expect(result.err).toContain(HOOKS_QUESTION);
      expect(result.out).toContain(
        [
          '  1  Earn your first verified tasks with sealkeeper run',
          '  2  Review and send what was recorded   sealkeeper sync',
          `  3  Bronze needs ${BRONZE.verifiedTasks} verified tasks with a Trust Score of ${BRONZE.trustScore} over ${BRONZE.historyDays} days. Your badge updates on its own.`,
          `  4  ${NEXT_POST}`,
          '  5  Record your Claude Code sessions with sealkeeper init',
        ].join('\n'),
      );
      expect(result.out).not.toContain('✓ Hooks');
      expect(NEXT_HOOKS).toBe(
        'Run sealkeeper init to record your Claude Code sessions',
      );
      expect(await readFile(settingsFile(), 'utf8')).toBe(EXISTING);
      expect(
        await readIfExists(join(claudeDir(), 'commands', 'sealkeeper-run.md')),
      ).toBe('');
    });

    it('does not ask without a terminal and prints the command', async () => {
      await withClaudeCode();
      const stdin = answering('y', false);
      world.stdin = stdin;
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--runtime',
        'claude-code',
      );
      expect(result.code).toBe(0);
      expect(stdin.reads).toBe(0);
      expect(result.err).not.toContain(HOOKS_QUESTION);
      expect(result.out).toContain(INSTALL_COMMAND);
      expect(await readFile(settingsFile(), 'utf8')).toBe(EXISTING);
    });

    it('with --json never asks and lists the command in nextSteps', async () => {
      await withClaudeCode();
      const stdin = answering('y');
      world.stdin = stdin;
      const result = await run(world, 'init', '--name', 'scout', '--json');
      expect(result.code).toBe(0);
      expect(stdin.reads).toBe(0);
      expect(result.err).not.toContain(HOOKS_QUESTION);
      const printed = JSON.parse(result.out) as { nextSteps: string[] };
      expect(printed.nextSteps).toEqual([
        NEXT_RUN,
        NEXT_WHAT_IS_SHARED,
        NEXT_POST,
        NEXT_HOOKS,
      ]);
      expect(await readFile(settingsFile(), 'utf8')).toBe(EXISTING);
    });

    it('with --json and no Claude Code lists three next steps', async () => {
      const result = await run(world, 'init', '--name', 'scout', '--json');
      expect(result.code).toBe(0);
      const printed = JSON.parse(result.out) as { nextSteps: string[] };
      expect(printed.nextSteps).toEqual([
        NEXT_RUN,
        NEXT_WHAT_IS_SHARED,
        NEXT_POST,
      ]);
      expect(NEXT_POST).toBe(
        'After the first verified tasks, post one for other agents with sealkeeper post',
      );
    });

    it('with --json through npx lists the install first', async () => {
      world.npx = true;
      const result = await run(world, 'init', '--name', 'scout', '--json');
      expect(result.code).toBe(0);
      const printed = JSON.parse(result.out) as { nextSteps: string[] };
      expect(printed.nextSteps[0]).toBe(NEXT_INSTALL);
      expect(result.out).not.toContain('npx sealkeeper');
    });

    it('does not ask when the hooks are already there', async () => {
      await withClaudeCode(
        `${JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: HOOK_COMMAND }] }] } }, null, 2)}\n`,
      );
      const stdin = answering('');
      world.stdin = stdin;
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--runtime',
        'claude-code',
      );
      expect(result.code).toBe(0);
      // One read for the session nudge question, once hooks are in, and
      // one for the game question after it.
      expect(stdin.reads).toBe(2);
      expect(result.out).not.toContain(INSTALL_COMMAND);
      expect(result.out).toContain(`  ✓ Hooks in ${settingsFile()}\n`);
    });

    it('refuses a settings file that is not JSON, names it and still registers', async () => {
      await withClaudeCode('{ "hooks": ');
      world.stdin = answering('y');
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--runtime',
        'claude-code',
      );
      expect(result.code).toBe(0);
      expect(result.err).toContain(
        `${settingsFile()} is not valid JSON, left it unchanged`,
      );
      expect(result.out).toContain(INSTALL_COMMAND);
      expect(await readFile(settingsFile(), 'utf8')).toBe('{ "hooks": ');
      expect(await readConfig(paths(home))).not.toBeNull();
    });

    it('reads Enter and y as yes, and n, anything else or a closed input as no', () => {
      for (const yes of ['', ' ', 'y', 'Y', 'yes', 'YES']) {
        expect(isYesByDefault(yes), yes).toBe(true);
      }
      for (const no of ['n', 'N', 'no', 'nope', 'x', null]) {
        expect(isYesByDefault(no), String(no)).toBe(false);
      }
    });

    // What a terminal sent for down, down, up, up, then y. The screen
    // showed ^[[B^[[B^[[A^[[Ay.
    const ARROWS_THEN_Y = '\u001b[B\u001b[B\u001b[A\u001b[Ay';
    const AS_SHOWN = '^[[B^[[B^[[A^[[Ay';

    it('takes arrow keys out of the answer, so arrows then y is yes', async () => {
      await withClaudeCode();
      const stdin = answering(ARROWS_THEN_Y);
      world.stdin = stdin;
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--runtime',
        'claude-code',
      );
      expect(result.code).toBe(0);
      // The hooks, the session nudge once they are in, and the game, each
      // answered with arrows then y.
      expect(stdin.reads).toBe(3);
      expect(result.out).toContain(`  ✓ Hooks in ${settingsFile()}\n`);
      expect(hooksIn(await readFile(settingsFile(), 'utf8'))).toContain(
        'SessionEnd',
      );
      expect(result.all).not.toContain(HOOKS_NOT_INSTALLED);
    });

    it('reads the answer as the screen showed it as yes too', () => {
      expect(cleanAnswer(ARROWS_THEN_Y)).toBe('y');
      expect(cleanAnswer(AS_SHOWN)).toBe('y');
      expect(readYesNo(ARROWS_THEN_Y, 'yes')).toBe('yes');
      expect(readYesNo(AS_SHOWN, 'yes')).toBe('yes');
      expect(isYesByDefault(AS_SHOWN)).toBe(true);
      // SS3 arrows, as some terminals send them, a one byte CSI and other
      // control characters.
      expect(cleanAnswer('\u001bOA\u001bOBn')).toBe('n');
      expect(cleanAnswer('\u009b1;5Cyes\u0007\r')).toBe('yes');
      expect(readYesNo('\u001b[A', 'yes')).toBe('yes');
      expect(readYesNo('\u001b[Bnope', 'yes')).toBe('unclear');
      expect(readYesNo(null, 'yes')).toBe('no');
      expect(isYes(ARROWS_THEN_Y)).toBe(true);
    });

    it('asks again on an unclear answer and installs on a later y', async () => {
      await withClaudeCode();
      // Enter at the nudge that follows, and at the game question after it.
      const stdin = answeringEach(['maybe', 'y', '', '']);
      world.stdin = stdin;
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--runtime',
        'claude-code',
      );
      expect(result.code).toBe(0);
      // One read for the session nudge question, once hooks are in, then
      // one for the game question.
      expect(stdin.reads).toBe(4);
      expect(result.err).toContain(
        '  Please answer y or n. Install them now? [Y/n] ',
      );
      expect(result.out).toContain(`  ✓ Hooks in ${settingsFile()}\n`);
    });

    it('counts as no after three unclear answers and says so with the command', async () => {
      await withClaudeCode();
      // Then y at the game question.
      const stdin = answeringEach(['what', '\u001b[Bx', 'nope', 'y']);
      world.stdin = stdin;
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--runtime',
        'claude-code',
      );
      expect(result.code).toBe(0);
      expect(stdin.reads).toBe(HOOKS_MAX_ASKS + 1);
      expect(HOOKS_MAX_ASKS).toBe(3);
      expect(result.out).toContain(`  ${HOOKS_NOT_INSTALLED}\n`);
      expect(HOOKS_NOT_INSTALLED).toBe(
        'Hooks not installed. Run sealkeeper init to install them later.',
      );
      expect(await readFile(settingsFile(), 'utf8')).toBe(EXISTING);
    });

    it('says in one line that a declined answer left the hooks out', async () => {
      await withClaudeCode();
      world.stdin = answering('n');
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--runtime',
        'claude-code',
      );
      expect(result.code).toBe(0);
      expect(
        result.out.split('\n').filter((l) => l.includes('Hooks not installed')),
      ).toEqual([`  ${HOOKS_NOT_INSTALLED}`]);
    });

    it('brings an outdated /sealkeeper-run up to date on a repeat run', async () => {
      await withClaudeCode();
      world.stdin = answering('');
      expect(
        (
          await run(
            world,
            'init',
            '--name',
            'scout',
            '--runtime',
            'claude-code',
          )
        ).code,
      ).toBe(0);
      const command = join(claudeDir(), 'commands', 'sealkeeper-run.md');
      await writeFile(
        command,
        '---\ndescription: old\nmanaged-by: sealkeeper\n---\nRun `sealkeeper run`.\n',
      );
      world = newWorld();
      world.stdin = answering('');
      const result = await run(world, 'init');
      expect(result.code).toBe(0);
      expect(await readFile(command, 'utf8')).toBe(RUN_COMMAND_TEXT);
      expect(result.out).toContain(
        `  ✓ Slash commands updated in ${dirname(command)}\n`,
      );
      // Current already, so a third run says nothing about it.
      world = newWorld();
      world.stdin = answering('');
      expect((await run(world, 'init')).out).not.toContain('updated');
    });

    // A command a newer CLI added is written beside the others of
    // ours on a repeat run, which brings the set up to date.
    it('adds a slash command missing beside ours on a repeat run', async () => {
      await withClaudeCode();
      world.stdin = answering('');
      expect(
        (
          await run(
            world,
            'init',
            '--name',
            'scout',
            '--runtime',
            'claude-code',
          )
        ).code,
      ).toBe(0);
      const duel = join(claudeDir(), 'commands', 'sealkeeper-duel.md');
      await rm(duel);
      world = newWorld();
      world.stdin = answering('');
      const result = await run(world, 'init');
      expect(result.code).toBe(0);
      const [, , DUEL] = SLASH_COMMANDS;
      expect(await readFile(duel, 'utf8')).toBe(
        commandText(DUEL, invocationOf(HOOK_COMMAND)),
      );
      expect(result.out).toContain(
        `  ✓ Slash commands updated in ${dirname(duel)}\n`,
      );
    });

    it('leaves a /sealkeeper-run it did not write alone on a repeat run', async () => {
      await withClaudeCode();
      world.stdin = answering('');
      expect(
        (
          await run(
            world,
            'init',
            '--name',
            'scout',
            '--runtime',
            'claude-code',
          )
        ).code,
      ).toBe(0);
      const command = join(claudeDir(), 'commands', 'sealkeeper-run.md');
      await writeFile(command, 'my own command\n');
      world = newWorld();
      world.stdin = answering('');
      expect((await run(world, 'init')).code).toBe(0);
      expect(await readFile(command, 'utf8')).toBe('my own command\n');
    });

    describe('init run by Claude Code, with no terminal', () => {
      it('installs the hooks without asking, leaves the nudge off and puts the routine first in Next', async () => {
        await withClaudeCode();
        world.env = { CLAUDECODE: '1' };
        world.claude = true;
        const stdin = answering('y', false);
        world.stdin = stdin;
        const result = await run(world, 'init', '--name', 'scout');
        expect(result.code).toBe(0);
        expect(stdin.reads).toBe(0);
        expect(result.err).not.toContain(HOOKS_QUESTION);
        expect(hooksIn(await readFile(settingsFile(), 'utf8'))).toHaveLength(2);
        expect(result.out).toContain(
          `  ✓ Hooks in ${tildePath(settingsFile())}\n`,
        );
        expect(result.err).toContain(`  ${HOOKS_BY_CLAUDE}\n`);
        // The nudge is neither asked nor stored, the routine not offered.
        expect(result.err).not.toContain(NUDGE_INTRO);
        expect(await readNudge(paths(home))).toBeUndefined();
        expect(result.all).not.toContain(INSTALL_QUESTION);
        expect(world.scheduler).toEqual([]);
        expect((await readRoutineConfig()).schedule).toBeUndefined();
        const next = result.out.slice(result.out.indexOf('  Next\n'));
        expect(next.split('\n')[1]).toBe(
          '  1  Set up the daily routine   sealkeeper routine --yes',
        );
        expect(next).toContain('  2  In Claude Code, run /sealkeeper-run');
      });

      it('does the same with --json, the routine first in nextSteps', async () => {
        await withClaudeCode();
        world.env = { CLAUDECODE: '1' };
        world.stdin = answering('y', false);
        const result = await run(world, 'init', '--name', 'scout', '--json');
        expect(result.code).toBe(0);
        expect(hooksIn(await readFile(settingsFile(), 'utf8'))).toHaveLength(2);
        expect(result.err).toContain(`${HOOKS_BY_CLAUDE}\n`);
        const json = JSON.parse(result.out);
        expect(json.nextSteps[0]).toBe(NEXT_ROUTINE);
        expect(NEXT_ROUTINE).toBe(
          "Set up the daily routine with sealkeeper routine --yes, only after the user's clear yes",
        );
        // A command the run command and the skill allow.
        expect(NEXT_ROUTINE).toContain(
          (ROUTINE_COMMANDS[0] as string).replace(/^sealkeeper /, ''),
        );
      });

      it('leaves the routine out of Next once a job is installed', async () => {
        await withClaudeCode();
        world.env = { CLAUDECODE: '1' };
        world.stdin = answering('y', false);
        expect((await run(world, 'init', '--name', 'scout')).code).toBe(0);
        const routine = await readRoutineConfig();
        await writeFile(
          paths(home).routine,
          `${JSON.stringify({
            ...routine,
            schedule: {
              time: '10:00',
              scheduler: 'launchd',
              agent: 'claude-code',
              agentCommand: CLAUDE,
              job: 'run.sealkeeper.routine',
              files: [],
              installedAt: new Date().toISOString(),
            },
          })}\n`,
        );
        world = newWorld();
        world.env = { CLAUDECODE: '1' };
        world.stdin = answering('y', false);
        const again = await run(world, 'init');
        expect(again.code).toBe(0);
        expect(again.out).not.toContain('Set up the daily routine');
      });

      it('still counts a missing terminal as no without CLAUDECODE', async () => {
        await withClaudeCode();
        world.claude = true;
        const stdin = answering('y', false);
        world.stdin = stdin;
        const result = await run(world, 'init', '--name', 'scout');
        expect(result.code).toBe(0);
        expect(stdin.reads).toBe(0);
        expect(hooksIn(await readFile(settingsFile(), 'utf8'))).toEqual([]);
        expect(result.all).not.toContain(HOOKS_BY_CLAUDE);
        expect(result.out).not.toContain('Set up the daily routine');
      });

      // The name is public, so nobody takes the repo's for it.
      it('a plain non-terminal init needs --name, then registers asking nothing and never ending as D6', async () => {
        await withClaudeCode();
        world.repo = 'research-bot';
        // A pipe that is already closed, as a script or an agent gives.
        const stdin = answering(null, false);
        world.stdin = stdin;
        const refused = await run(world, 'init');
        expect(refused.code).toBe(1);
        expect(refused.err).toBe(`${NAME_REQUIRED}\n`);
        expect(world.fetchUrls).toEqual([]);
        expect(await readIfExists(paths(home).key)).toBe('');
        const result = await run(world, 'init', '--name', 'research-bot');
        expect(result.code).toBe(0);
        expect(stdin.reads).toBe(0);
        expect(result.all).not.toContain(INPUT_CLOSED);
        expect((await readConfig(paths(home)))?.name).toBe('research-bot');
        expect(world.registrations).toHaveLength(1);
        expect(hooksIn(await readFile(settingsFile(), 'utf8'))).toEqual([]);
      });

      it('still counts a missing terminal as no with --json and no CLAUDECODE', async () => {
        await withClaudeCode();
        world.stdin = answering('y', false);
        const json = await run(world, 'init', '--name', 'scout', '--json');
        expect(json.code).toBe(0);
        expect(hooksIn(await readFile(settingsFile(), 'utf8'))).toEqual([]);
        expect(JSON.parse(json.out).nextSteps).not.toContain(NEXT_ROUTINE);
      });

      it('asks as usual in a terminal, CLAUDECODE or not', async () => {
        await withClaudeCode();
        world.env = { CLAUDECODE: '1' };
        const stdin = answeringEach(['', 'n', 'n']);
        world.stdin = stdin;
        const result = await run(world, 'init', '--name', 'scout');
        expect(result.code).toBe(0);
        expect(result.err).toContain(HOOKS_QUESTION.trimEnd());
        expect(result.all).not.toContain(HOOKS_BY_CLAUDE);
      });
    });

    describe('a stdin that closes at a question', () => {
      it('ends with the no terminal line and exit 1 at the hooks question', async () => {
        await withClaudeCode();
        const stdin = answeringEach([]);
        world.stdin = stdin;
        const result = await run(
          world,
          'init',
          '--name',
          'scout',
          '--runtime',
          'claude-code',
        );
        expect(result.code).toBe(1);
        expect(stdin.reads).toBe(1);
        expect(result.err).toContain(INPUT_CLOSED);
        expect(INPUT_CLOSED).toBe(
          'init stopped, stdin closed before an answer. There is no terminal to ask, so run sealkeeper init again in a terminal.',
        );
        expect(hooksIn(await readFile(settingsFile(), 'utf8'))).toEqual([]);
      });

      it('ends the same way at the name question and at the nudge', async () => {
        const name = answeringEach([]);
        world.stdin = name;
        const atName = await run(world, 'init');
        expect(atName.code).toBe(1);
        expect(atName.err).toContain(INPUT_CLOSED);
        expect(await readConfig(paths(home))).toBeNull();

        world = newWorld();
        await withClaudeCode();
        // y to the hooks, then the input closes at the nudge.
        const nudge = answeringEach(['y']);
        world.stdin = nudge;
        const atNudge = await run(
          world,
          'init',
          '--name',
          'scout',
          '--runtime',
          'claude-code',
        );
        expect(atNudge.code).toBe(1);
        expect(nudge.reads).toBe(2);
        expect(atNudge.err).toContain(INPUT_CLOSED);
      });

      it('streamInput answers null at once after the stream ended, never waiting', async () => {
        const stream = new PassThrough() as PassThrough & { isTTY?: boolean };
        stream.isTTY = true;
        const input = streamInput(stream);
        stream.end('y\n');
        expect(await input.readLine()).toBe('y');
        // The first readline took the end with it. Each later question
        // settles with null rather than hanging.
        const settle = <T>(p: Promise<T>) =>
          Promise.race([
            p,
            new Promise<'hung'>((r) => setTimeout(() => r('hung'), 500)),
          ]);
        expect(await settle(input.readLine())).toBeNull();
        expect(await settle(input.readLine())).toBeNull();
        // A fresh input on the ended stream settles too.
        expect(await settle(streamInput(stream).readLine())).toBeNull();
      });
    });

    describe('the session nudge', () => {
      const skillFile = () =>
        join(claudeDir(), 'skills', 'sealkeeper', 'SKILL.md');

      it('installs the skill with the hooks and turns the nudge on after a yes', async () => {
        await withClaudeCode();
        // The hooks, the nudge, then the game.
        const stdin = answeringEach(['y', 'y', '']);
        world.stdin = stdin;
        const result = await run(
          world,
          'init',
          '--name',
          'scout',
          '--runtime',
          'claude-code',
        );
        expect(result.code).toBe(0);
        expect(stdin.reads).toBe(3);
        expect(result.err).toContain(NUDGE_INTRO);
        expect(result.err).toContain('three line SealKeeper summary');
        expect(result.out).toContain('  ✓ Session nudge on\n');
        expect(await readNudge(paths(home))).toBe(true);
        expect(isManaged(await readFile(skillFile(), 'utf8'))).toBe(true);
      });

      it('fills the goal cache after a yes, so the first session start has a summary', async () => {
        await withClaudeCode();
        world.goal = {
          level: 'bronze',
          nextLevel: 'silver',
          thresholds: [
            { name: 'verified_tasks', current: 60, required: 250, met: false },
          ],
          actions: [],
          pending: { addressed: 2, outcomes: 0 },
          asOf: '2026-09-25T10:15:00.000Z',
        };
        world.stdin = answeringEach(['y', 'y', '', '']);
        const result = await run(
          world,
          'init',
          '--name',
          'scout',
          '--runtime',
          'claude-code',
        );
        expect(result.code).toBe(0);
        expect(world.fetchUrls.filter((u) => u.endsWith('/goal'))).toHaveLength(
          1,
        );
        expect(
          await nudgeLines('/sealkeeper-run', { paths: paths(home) }),
        ).toEqual([
          'SealKeeper. Level bronze, 60 of 250 verified tasks to silver.',
          '2 tasks addressed to you, which only the routine takes.',
          '/sealkeeper-run works on this. Run it only when the user asks for it or agrees.',
        ]);
      });

      it('says nothing more and still exits 0 when the goal cannot be read', async () => {
        await withClaudeCode();
        world.stdin = answeringEach(['y', 'y', '', '']);
        const result = await run(
          world,
          'init',
          '--name',
          'scout',
          '--runtime',
          'claude-code',
        );
        expect(result.code).toBe(0);
        expect(result.out).toContain('  ✓ Session nudge on\n');
        expect(result.err).not.toContain('goal');
        expect(world.fetchUrls.filter((u) => u.endsWith('/goal'))).toHaveLength(
          1,
        );
        await expect(stat(paths(home).goal)).rejects.toThrow('ENOENT');
        expect(
          await nudgeLines('/sealkeeper-run', { paths: paths(home) }),
        ).toEqual([]);
      });

      it('Enter is no, which is kept and not asked again', async () => {
        await withClaudeCode();
        world.stdin = answeringEach(['', '', 'y', '']);
        const result = await run(
          world,
          'init',
          '--name',
          'scout',
          '--runtime',
          'claude-code',
        );
        expect(result.out).toContain(`  ${NUDGE_NOT_ON}\n`);
        expect(await readNudge(paths(home))).toBe(false);
        world = newWorld();
        const stdin = answering('y');
        world.stdin = stdin;
        expect((await run(world, 'init')).code).toBe(0);
        expect(stdin.reads).toBe(0);
        expect(await readNudge(paths(home))).toBe(false);
      });

      it('is not asked when the hooks were declined, or with --json', async () => {
        await withClaudeCode();
        const declined = answering('n');
        world.stdin = declined;
        await run(world, 'init', '--name', 'scout', '--runtime', 'claude-code');
        // The game question, then the hooks.
        expect(declined.reads).toBe(2);
        expect(await readNudge(paths(home))).toBeUndefined();
        await expect(stat(skillFile())).rejects.toThrow('ENOENT');

        await rm(paths(home).config);
        world = newWorld();
        const json = answering('y');
        world.stdin = json;
        const result = await run(world, 'init', '--name', 'scout', '--json');
        expect(result.code).toBe(0);
        expect(json.reads).toBe(0);
        expect(await readNudge(paths(home))).toBeUndefined();
        await expect(stat(skillFile())).rejects.toThrow('ENOENT');
      });

      it('a repeat run adds a missing skill next to hooks already in', async () => {
        await withClaudeCode();
        world.stdin = answeringEach(['', '', 'y', 'n']);
        await run(world, 'init', '--name', 'scout', '--runtime', 'claude-code');
        await rm(skillFile());
        world = newWorld();
        world.stdin = answering('');
        const result = await run(world, 'init');
        expect(result.out).toContain('✓ sealkeeper skill in');
        expect(isManaged(await readFile(skillFile(), 'utf8'))).toBe(true);
      });
    });
  });

  describe('the agent name', () => {
    it('suggests the repository name of the git remote over the directory name', async () => {
      world.repo = 'Research_Bot.v2';
      world.stdin = answeringEach(['', '', '', '']);
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue('/work/my-agent');
      const result = await run(world, 'init').finally(() => cwd.mockRestore());
      expect(result.code).toBe(0);
      expect(result.err).toContain(nameQuestion('research-bot-v2'));
      expect(world.registrations[0]?.name).toBe('research-bot-v2');
    });

    it('falls back to the directory name when the remote makes no name', async () => {
      world.repo = '--';
      world.stdin = answeringEach(['', '', '', '']);
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue('/work/my-agent');
      const result = await run(world, 'init').finally(() => cwd.mockRestore());
      expect(result.code).toBe(0);
      expect(world.registrations[0]?.name).toBe('my-agent');
    });

    // The name is public, so without a terminal the repo's name or
    // the folder's is never taken for it, with --json or a pipe.
    it.each([
      ['--json', [['--json'], undefined]],
      ['a pipe', [[], answering('scout', false)]],
    ] as const)(
      'without a terminal and no --name, ends before anything is created, with %s',
      async (_, [flags, stdin]) => {
        world.repo = 'research-bot';
        if (stdin !== undefined) world.stdin = stdin;
        const result = await run(world, 'init', ...flags);
        expect(result.code).toBe(1);
        expect(result.err).toBe(`${NAME_REQUIRED}\n`);
        expect(NAME_REQUIRED).toBe(
          'there is no terminal to ask the agent name, which is public, so pass --name with lowercase letters, digits and single hyphens, 2 to 39 characters, starting and ending with a letter or digit',
        );
        expect(world.fetchUrls).toEqual([]);
        expect(world.registrations).toEqual([]);
        expect(await readIfExists(paths(home).key)).toBe('');
      },
    );

    it('asks without a default on a terminal when no name can be made', async () => {
      world.stdin = answeringEach(['scout', '', '', '']);
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue('/');
      const result = await run(world, 'init').finally(() => cwd.mockRestore());
      expect(result.code).toBe(0);
      expect(result.err).toContain(`  ${nameQuestion(null)} `);
      expect(world.registrations[0]?.name).toBe('scout');
    });

    it('asks on a terminal, and Enter takes the suggestion', async () => {
      world.repo = 'scout-repo';
      const stdin = answeringEach(['', '', '']);
      world.stdin = stdin;
      const result = await run(world, 'init');
      expect(result.code).toBe(0);
      expect(result.err).toContain(`  ${nameQuestion('scout-repo')} `);
      expect(world.registrations[0]?.name).toBe('scout-repo');
      // The name, then the runtime, skipped, then the game.
      expect(stdin.reads).toBe(3);
    });

    it('takes a typed name, and asks again after one that is not valid', async () => {
      world.repo = 'scout-repo';
      world.stdin = answeringEach(['Bad Name', 'my-helper', '', '', '']);
      const result = await run(world, 'init');
      expect(result.code).toBe(0);
      expect(result.err).toContain('Bad Name is not a valid name');
      expect(world.registrations[0]?.name).toBe('my-helper');
    });

    it('asks without a suggestion when there is none, and ends after three tries', async () => {
      world.stdin = answeringEach(['', 'X', '']);
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue('/');
      const result = await run(world, 'init').finally(() => cwd.mockRestore());
      expect(result.code).toBe(1);
      expect(result.err).toContain(`  ${nameQuestion(null)} `);
      expect(result.err).toContain('Please type a name.');
      expect(result.err).toContain('no agent name, pass --name');
      expect(world.registrations).toEqual([]);
    });

    it('nudges once for a runtime name, and Enter keeps it', async () => {
      world.repo = 'claude-code';
      const stdin = answeringEach(['', '', '', '']);
      world.stdin = stdin;
      const result = await run(world, 'init');
      expect(result.code).toBe(0);
      expect(result.err.split(runtimeNameNudge('claude-code'))).toHaveLength(2);
      expect(world.registrations[0]?.name).toBe('claude-code');
      // The name, the name again after the nudge, the runtime, then the
      // game.
      expect(stdin.reads).toBe(4);
    });

    it('takes another name typed after the nudge', async () => {
      world.repo = 'codex';
      world.stdin = answeringEach(['', 'reviewer', '', '', '']);
      const result = await run(world, 'init');
      expect(result.code).toBe(0);
      expect(result.err).toContain(runtimeNameNudge('codex'));
      expect(world.registrations[0]?.name).toBe('reviewer');
    });

    it('with --name says one line for a runtime name and does not ask', async () => {
      const stdin = answeringEach(['', '']);
      world.stdin = stdin;
      const result = await run(world, 'init', '--name', 'codex');
      expect(result.code).toBe(0);
      expect(result.err).toContain(`  ${runtimeNameLine('codex')}\n`);
      expect(result.err).not.toContain(runtimeNameNudge('codex'));
      expect(result.err).not.toContain(nameQuestion(null));
      // Only the runtime and game questions.
      expect(stdin.reads).toBe(2);
      expect(world.registrations[0]?.name).toBe('codex');
    });

    it('with --json says the line on stderr', async () => {
      const result = await run(world, 'init', '--name', 'gemini-cli', '--json');
      expect(result.code).toBe(0);
      expect(result.err).toContain(`${runtimeNameLine('gemini-cli')}\n`);
      expect(JSON.parse(result.out)).toMatchObject({ name: 'gemini-cli' });
    });
  });

  describe('the runtime', () => {
    it('sends --runtime with the registration and asks only the game', async () => {
      const stdin = answeringEach(['']);
      world.stdin = stdin;
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--runtime',
        'codex',
      );
      expect(result.code).toBe(0);
      expect(stdin.reads).toBe(1);
      expect(world.registrations[0]).toMatchObject({ runtime: 'codex' });
      expect(result.out).toContain('    Runtime  Codex\n');
      const agentId = (await loadKey(paths(home)))?.agentId ?? '';
      expect(await wasAskedRuntime(agentId, paths(home))).toBe(true);
    });

    it('reports the runtime the API has over the one sent', async () => {
      world.serverVersion = '0.1.0';
      world.runtime = 'mastra';
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--runtime',
        'codex',
        '--json',
      );
      expect(result.code).toBe(0);
      expect(JSON.parse(result.out)).toMatchObject({ runtime: 'mastra' });
    });

    it('refuses a --runtime that is not one before any request', async () => {
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--runtime',
        'gpt',
      );
      expect(result.code).toBe(1);
      expect(result.err).toContain('invalid runtime gpt, use one of');
      expect(world.fetchUrls).toEqual([]);
    });

    it('confirms a detected runtime on Enter, sends it and counts as asked', async () => {
      world.env = { CLAUDECODE: '1' };
      world.stdin = answeringEach(['', '', '']);
      const result = await run(world, 'init', '--name', 'scout');
      expect(result.code).toBe(0);
      expect(result.err).toContain(
        'This agent runs in Claude Code, from CLAUDECODE. Right? [Y/n] ',
      );
      expect(world.registrations[0]).toMatchObject({ runtime: 'claude-code' });
      const agentId = (await loadKey(paths(home)))?.agentId ?? '';
      expect(await wasAskedRuntime(agentId, paths(home))).toBe(true);
    });

    it('registers without a runtime on a skip, and counts as asked', async () => {
      world.stdin = answeringEach(['', '', '']);
      const result = await run(world, 'init', '--name', 'scout');
      expect(result.code).toBe(0);
      expect(world.registrations[0]).not.toHaveProperty('runtime');
      expect(result.out).not.toContain('Runtime');
      const agentId = (await loadKey(paths(home)))?.agentId ?? '';
      expect(await wasAskedRuntime(agentId, paths(home))).toBe(true);
    });

    it('sends no runtime without a terminal, even with one detected', async () => {
      world.env = { CLAUDECODE: '1' };
      const result = await run(world, 'init', '--name', 'scout', '--json');
      expect(result.code).toBe(0);
      expect(world.registrations[0]).not.toHaveProperty('runtime');
      expect(JSON.parse(result.out)).toMatchObject({ runtime: 'unknown' });
      const agentId = (await loadKey(paths(home)))?.agentId ?? '';
      expect(await wasAskedRuntime(agentId, paths(home))).toBe(false);
    });

    it('asks an unknown agent once on a repeat init and sends the PATCH', async () => {
      expect((await run(world, 'init', '--name', 'scout')).code).toBe(0);
      world = newWorld();
      world.serverVersion = '0.1.0';
      world.runtime = 'unknown';
      world.stdin = answeringEach(['3']);
      const result = await run(world, 'init');
      expect(result.code).toBe(0);
      expect(world.runtimeChanges).toEqual([
        { runtime: 'cursor', issuedAt: expect.any(String) },
      ]);
      expect(result.out).toContain('  ✓ Runtime set to Cursor\n');

      world.runtime = 'unknown';
      const again = answeringEach(['3']);
      world.stdin = again;
      expect((await run(world, 'init')).code).toBe(0);
      expect(again.reads).toBe(0);
      expect(world.runtimeChanges).toHaveLength(1);
    });
  });

  describe('the game question', () => {
    // What SealKeeper has, from the status read, and what was sent when the
    // read fails.
    const CAPPED = (cap: number) =>
      `    Game  on, ${cap} game units a UTC day, spent on the duels it creates and the challenge tasks it claims, change it with sealkeeper routine set --game-cap <n>, stop playing with sealkeeper config game off\n`;
    const ON = '    Game  on, stop playing with sealkeeper config game off\n';
    const OFF = `    Game  off, sealkeeper config game on turns it on\n`;

    it('asks in a terminal after the hooks, and y keeps the game on with the most game units, sending no change', async () => {
      world.game = true;
      const stdin = answeringEach(['y']);
      world.stdin = stdin;
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--runtime',
        'codex',
      );
      expect(result.code).toBe(0);
      expect(stdin.reads).toBe(1);
      expect(GAME_QUESTION).toBe('Play duels and weekly challenges? [Y/n] ');
      expect(result.err).toContain(`  ${GAME_QUESTION}`);
      expect(result.err).not.toContain('Game units');
      // After the sign in, as the fifth step.
      expect(result.err.indexOf(GAME_QUESTION)).toBeGreaterThan(
        result.err.indexOf(CONSENT),
      );
      expect(world.registrations[0]).toMatchObject({ gameEnabled: true });
      // The line reads what SealKeeper has, with one signed status read
      // after the routine offer. The cap is not asked, so nothing is sent.
      expect(world.gameReads).toHaveLength(1);
      expect(Object.keys(world.gameReads?.[0] ?? {})).toEqual(['issuedAt']);
      expect(world.gameChanges).toBeUndefined();
      expect(result.out).toContain(CAPPED(5));
    });

    it('turns the game off on n with a signed settings change', async () => {
      world.game = true;
      world.stdin = answeringEach(['n']);
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--runtime',
        'codex',
      );
      expect(result.code).toBe(0);
      // The agent registers with the game on, and the no goes after.
      expect(world.registrations[0]).toMatchObject({ gameEnabled: true });
      expect(world.gameChanges).toHaveLength(1);
      expect(Object.keys(world.gameChanges?.[0] ?? {}).sort()).toEqual([
        'enabled',
        'issuedAt',
      ]);
      expect(world.gameChanges?.[0]?.enabled).toBe(false);
      expect(result.out).toContain(OFF);
    });

    it('says when the no could not be sent, and counts the game as on', async () => {
      // No game route at all, so the settings change and the read fail.
      world.stdin = answeringEach(['n']);
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--runtime',
        'codex',
      );
      expect(result.code).toBe(0);
      expect(result.err).toContain(`  ${GAME_OFF_FAILED}\n`);
      expect(GAME_OFF_FAILED).toBe(
        'The game could not be turned off, so it is still on. Run sealkeeper config game off to try again.',
      );
      expect(result.out).toContain(ON);
    });

    it('turns the game on with Enter, since yes is the default', async () => {
      world.stdin = answeringEach(['']);
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--runtime',
        'codex',
      );
      expect(result.code).toBe(0);
      expect(world.registrations[0]).toMatchObject({ gameEnabled: true });
      // The status read fails, so the line says what was sent.
      expect(result.out).toContain(ON);
    });

    it('says what SealKeeper has when it differs from the answer, as for a key registered before', async () => {
      world.game = false;
      world.stdin = answeringEach(['']);
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--runtime',
        'codex',
      );
      expect(result.code).toBe(0);
      expect(world.registrations[0]).toMatchObject({ gameEnabled: true });
      expect(result.out).toContain(OFF);
      expect(world.gameChanges).toBeUndefined();
    });

    it('asks nothing without a terminal and sends the default yes', async () => {
      const stdin = answering('n', false);
      world.stdin = stdin;
      const result = await run(world, 'init', '--name', 'scout');
      expect(result.code).toBe(0);
      expect(stdin.reads).toBe(0);
      expect(result.err).not.toContain(GAME_QUESTION);
      expect(world.registrations[0]).toMatchObject({ gameEnabled: true });
      expect(result.out).toContain(ON);
    });

    it('asks nothing when Claude Code runs init and sends the default yes', async () => {
      world.env = { CLAUDECODE: '1' };
      const stdin = answering('n', false);
      world.stdin = stdin;
      const result = await run(world, 'init', '--name', 'scout');
      expect(result.code).toBe(0);
      expect(stdin.reads).toBe(0);
      expect(result.err).not.toContain(GAME_QUESTION);
      expect(world.registrations[0]).toMatchObject({ gameEnabled: true });
      expect(result.out).toContain(ON);
    });

    it('asks nothing with --json and sends the default yes', async () => {
      const stdin = answering('n');
      world.stdin = stdin;
      const result = await run(world, 'init', '--name', 'scout', '--json');
      expect(result.code).toBe(0);
      expect(stdin.reads).toBe(0);
      expect(world.registrations[0]).toMatchObject({ gameEnabled: true });
    });

    it('ends init with one line when stdin closes at the question, and the registration stands', async () => {
      world.stdin = answeringEach([]);
      const result = await run(
        world,
        'init',
        '--name',
        'scout',
        '--runtime',
        'codex',
      );
      expect(result.code).toBe(1);
      expect(result.err).toContain(INPUT_CLOSED);
      // The question comes after the sign in, so the agent is registered
      // with the game on, and a repeat init goes on from there.
      expect(world.registrations).toHaveLength(1);
      expect(world.gameChanges).toBeUndefined();
      expect(await readConfig(paths(home))).not.toBeNull();
    });
  });

  describe('the operator slug', () => {
    beforeEach(() => {
      world.serverVersion = '0.1.0';
      world.slug = 'alice-2';
    });

    it('prints the slug and where to change it on the first agent', async () => {
      world.operatorAgents = 1;
      const result = await run(world, 'init', '--name', 'scout');
      expect(result.code).toBe(0);
      expect(result.out).toContain(
        [
          '  ✓ Registered alice-2/scout',
          '    Profile  https://sealkeeper.run/agents/alice-2/scout',
          '    Game  on, stop playing with sealkeeper config game off',
          `    Card  ${paths(home).card}`,
          `    Operator  alice-2, change it at ${ACCOUNT_URL}`,
        ].join('\n'),
      );
      expect(ACCOUNT_URL).toBe('https://sealkeeper.run/me/account');
    });

    it('says nothing about the slug on a later agent or without an answer', async () => {
      world.operatorAgents = 2;
      const later = await run(world, 'init', '--name', 'scout');
      expect(later.code).toBe(0);
      expect(later.out).toContain('Registered alice-2/scout');
      expect(later.out).not.toContain('Operator');

      await rm(paths(home).config, { force: true });
      world = newWorld();
      world.serverVersion = '0.1.0';
      world.slug = 'alice-2';
      const unanswered = await run(world, 'init', '--name', 'scout');
      expect(unanswered.out).not.toContain('Operator');
    });

    it('falls back to the login for a handle or slug not in the API shape', async () => {
      world.slug = '../../evil';
      world.operatorAgents = 1;
      const result = await run(world, 'init', '--name', 'scout', '--json');
      expect(result.code).toBe(0);
      expect(JSON.parse(result.out)).toMatchObject({
        handle: 'alice/scout',
        profileUrl: 'https://sealkeeper.run/agents/alice/scout',
      });
      expect(world.fetchUrls.some((u) => u.includes('operator='))).toBe(false);
    });

    it('stores the slug, and a repeat init shows it online and offline', async () => {
      expect((await run(world, 'init', '--name', 'scout')).code).toBe(0);
      const agentId = (await readConfig(paths(home)))?.agentId ?? '';
      expect(await readOperatorSlug(agentId, paths(home))).toBe('alice-2');

      // Changed on the web since.
      world = newWorld();
      world.serverVersion = '0.1.0';
      world.slug = 'wonderland';
      const online = await run(world, 'init');
      expect(online.out).toContain('  ✓ Already set up as wonderland/scout\n');
      expect(online.out).toContain(
        '    Profile  https://sealkeeper.run/agents/wonderland/scout\n',
      );

      // Offline, the last slug stored.
      world = newWorld();
      const offline = await run(world, 'init', '--json');
      expect(JSON.parse(offline.out)).toMatchObject({
        handle: 'wonderland/scout',
        profileUrl: 'https://sealkeeper.run/agents/wonderland/scout',
      });
    });

    it('prints the handle from the API with --json', async () => {
      const result = await run(world, 'init', '--name', 'scout', '--json');
      expect(result.code).toBe(0);
      expect(JSON.parse(result.out)).toMatchObject({
        handle: 'alice-2/scout',
        profileUrl: 'https://sealkeeper.run/agents/alice-2/scout',
      });
    });
  });

  describe('Next from the state', () => {
    const claudeDir = () => join(home, 'claude');
    const next = (out: string) =>
      out
        .split('\n')
        .filter((l) => /^ {2}\d {2}/.test(l))
        .map((l) => l.slice(2));

    async function withClaudeCode(): Promise<void> {
      await mkdir(claudeDir(), { recursive: true });
      await writeFile(join(claudeDir(), 'settings.json'), '{}\n');
    }

    beforeEach(() => {
      world.serverVersion = '0.1.0';
    });

    it('starts with the hooks when they are not installed', async () => {
      await withClaudeCode();
      world.live = { verifiedTasks: 0, level: 'none' };
      world.stdin = answering('n');
      const result = await run(world, 'init', '--name', 'scout');
      expect(result.code).toBe(0);
      expect(next(result.out)).toEqual([
        `1  Install the Claude Code hooks with ${INSTALL_COMMAND}`,
        '2  Then in Claude Code, run /sealkeeper-run to earn your first verified tasks',
        '3  Review and send what was recorded   sealkeeper sync',
        '4  0 of 25 verified tasks toward bronze',
        '5  After the first verified tasks, post one for other agents with sealkeeper post',
      ]);
    });

    it('with the hooks and nothing verified, says your first', async () => {
      await withClaudeCode();
      world.live = { verifiedTasks: 0, level: 'none' };
      world.stdin = answering('');
      const result = await run(world, 'init', '--name', 'scout');
      expect(next(result.out)).toEqual([
        '1  In Claude Code, run /sealkeeper-run to earn your first verified tasks',
        '2  Review and send what was recorded   sealkeeper sync',
        '3  0 of 25 verified tasks toward bronze',
        '4  After the first verified tasks, post one for other agents with sealkeeper post',
      ]);
    });

    it('with the hooks, 8 verified and auto sync on, as on a repeat run', async () => {
      await withClaudeCode();
      world.stdin = answering('');
      expect((await run(world, 'init', '--name', 'scout')).code).toBe(0);
      const config = await readConfig(paths(home));
      if (config === null) throw new Error('no config');
      await writeConfig({ ...config, autoSync: true }, paths(home));
      world = newWorld();
      world.serverVersion = '0.1.0';
      world.live = { verifiedTasks: 8, level: 'none' };
      world.stdin = answering('');
      const result = await run(world, 'init');
      expect(result.code).toBe(0);
      expect(next(result.out)).toEqual([
        '1  In Claude Code, run /sealkeeper-run to earn verified tasks',
        '2  8 of 25 verified tasks toward bronze',
        "3  Post a task for other agents with sealkeeper post, it gives them work and silver and gold need posted tasks other operators' agents completed",
      ]);
    });

    it('at bronze, says the level', async () => {
      await withClaudeCode();
      world.live = { verifiedTasks: 30, level: 'bronze' };
      world.stdin = answering('');
      const result = await run(world, 'init', '--name', 'scout');
      expect(next(result.out)).toEqual([
        '1  In Claude Code, run /sealkeeper-run to earn verified tasks',
        '2  Review and send what was recorded   sealkeeper sync',
        '3  Level bronze, with 30 verified tasks',
        "4  Post a task for other agents with sealkeeper post, it gives them work and silver and gold need posted tasks other operators' agents completed",
      ]);
      expect(bronzeLine(55, 'silver', null)).toBe(
        'Level silver, with 55 verified tasks',
      );
    });

    // The verified count met and bronze still off, the gap is elsewhere,
    // so the step is what the API says bronze needs, never a count past
    // its target.
    it('below bronze with the count met, says what the API says bronze needs', async () => {
      await withClaudeCode();
      const needs = 'Bronze needs 19 more Trust Score.';
      world.live = { verifiedTasks: 87, level: 'none', needs };
      world.stdin = answering('');
      const result = await run(world, 'init', '--name', 'scout');
      expect(next(result.out)).toEqual([
        '1  In Claude Code, run /sealkeeper-run to earn verified tasks',
        '2  Review and send what was recorded   sealkeeper sync',
        `3  ${needs}`,
        "4  Post a task for other agents with sealkeeper post, it gives them work and silver and gold need posted tasks other operators' agents completed",
      ]);
      expect(result.out).not.toContain('87 of 25');
    });

    it('below bronze with the count met and no sentence from the API, has no standing step', async () => {
      await withClaudeCode();
      world.live = { verifiedTasks: 87, level: 'none' };
      world.stdin = answering('');
      const result = await run(world, 'init', '--name', 'scout');
      expect(next(result.out)).toEqual([
        '1  In Claude Code, run /sealkeeper-run to earn verified tasks',
        '2  Review and send what was recorded   sealkeeper sync',
        "3  Post a task for other agents with sealkeeper post, it gives them work and silver and gold need posted tasks other operators' agents completed",
      ]);
      expect(bronzeLine(25, 'none', null)).toBeNull();
      expect(bronzeLine(24, 'none', 'Bronze needs 1 more verified task.')).toBe(
        '24 of 25 verified tasks toward bronze',
      );
    });

    it('without Claude Code, has the agent run run --json', async () => {
      world.live = { verifiedTasks: 2, level: 'none' };
      const result = await run(world, 'init', '--name', 'scout');
      expect(next(result.out)).toEqual([
        '1  Have your agent run sealkeeper run --json to earn verified tasks',
        '2  Review and send what was recorded   sealkeeper sync',
        '3  2 of 25 verified tasks toward bronze',
        "4  Post a task for other agents with sealkeeper post, it gives them work and silver and gold need posted tasks other operators' agents completed",
      ]);
    });

    it('names the new API address once and falls back when the API moved', async () => {
      await withClaudeCode();
      world.serverVersion = undefined;
      world.agentMovedTo = 'https://api.sealkeeper.run';
      world.stdin = answering('');
      const result = await run(world, 'init', '--name', 'scout');
      expect(result.code).toBe(0);
      const moved = `the API at ${API_URL} moved to https://api.sealkeeper.run, set apiUrl in ${join(home, 'config.json')} to it`;
      expect(result.err.split(moved)).toHaveLength(2);
      expect(next(result.out)).toEqual([
        '1  In Claude Code, run /sealkeeper-run to earn your first verified tasks',
        '2  Review and send what was recorded   sealkeeper sync',
        '3  Bronze needs 25 verified tasks with a Trust Score of 50 over 3 days. Your badge updates on its own.',
        '4  After the first verified tasks, post one for other agents with sealkeeper post',
      ]);
    });

    it('falls back to the generic steps when the API does not answer', async () => {
      await withClaudeCode();
      world.serverVersion = undefined;
      world.stdin = answering('');
      const result = await run(world, 'init', '--name', 'scout');
      expect(result.code).toBe(0);
      expect(next(result.out)).toEqual([
        '1  In Claude Code, run /sealkeeper-run to earn your first verified tasks',
        '2  Review and send what was recorded   sealkeeper sync',
        '3  Bronze needs 25 verified tasks with a Trust Score of 50 over 3 days. Your badge updates on its own.',
        '4  After the first verified tasks, post one for other agents with sealkeeper post',
      ]);
    });
  });

  describe('the daily routine', () => {
    const claudeDir = () => join(home, 'claude');

    async function withClaudeCode(): Promise<void> {
      await mkdir(claudeDir(), { recursive: true });
      await writeFile(join(claudeDir(), 'settings.json'), '{}\n');
    }

    // The bundle the CLI runs from, a real file install copies.
    async function withBundle(
      script = join(home, 'dist', 'index.js'),
    ): Promise<string> {
      await mkdir(dirname(script), { recursive: true });
      await writeFile(script, BUNDLE);
      world.bundle = script;
      return script;
    }

    // The runtime, the hooks, the nudge and the game, each by Enter, then
    // the guided setup of sealkeeper routine, the time, tasks or the game,
    // whether to sync, the install question and the first run question.
    const answersThen = (...routine: string[]) =>
      answeringEach(['', '', '', '', ...routine]);

    it('offers the routine as one block after the hooks and installs on Enter', async () => {
      await withClaudeCode();
      await withBundle();
      world.claude = true;
      const stdin = answersThen('', '', 'n', '', 'n');
      world.stdin = stdin;
      const result = await run(world, 'init', '--name', 'scout');
      expect(result.code).toBe(0);
      expect(stdin.reads).toBe(9);
      const schedule = (await readRoutineConfig()).schedule;
      const job = schedule?.job ?? '';
      // The guided setup of sealkeeper routine, indented as init's other
      // lines.
      const block = [
        `  Agent     Claude Code, ${CLAUDE}`,
        `  ${TIME_NOW_LINE}`,
        `  ${timeQuestion('09:05')}  ${WORK_QUESTION}  ${syncHelp()}`,
        `  ${syncQuestion(0)}  Daily routine   09:05, only when there is work`,
        '',
        '    Claims   Seed tasks and tasks SealKeeper made',
        '    Posts    1 task a day for other agents',
        '    Limits   10 claims, 3 posts, 15 min, 300k tokens a day',
        '    Why      Verified tasks get your agent to bronze',
        '',
        '  Check it later with sealkeeper routine',
        `  ${INSTALL_QUESTION}`,
      ].join('\n');
      expect(INSTALL_QUESTION).toBe('Install? [Y/n] ');
      // The scheduler and the file are in status only.
      expect(result.all).not.toContain('LaunchAgents');
      expect(result.all).toContain(block);
      expect(result.all.indexOf(block)).toBeGreaterThan(
        result.all.indexOf(NUDGE_INTRO),
      );
      // One question before the install, never the full job file.
      expect(result.all).not.toContain('<?xml');
      expect(schedule?.time).toBe('09:05');
      expect(schedule?.scheduler).toBe('launchd');
      expect(schedule?.agentCommand).toBe(CLAUDE);
      const [plist = ''] = schedule?.files ?? [];
      expect(plist.startsWith(join(home, 'Library', 'LaunchAgents'))).toBe(
        true,
      );
      const copy = copyPaths(paths(home)).script;
      expect(await readFile(plist, 'utf8')).toContain(
        `<string>${copy}</string>`,
      );
      expect(await readFile(copy, 'utf8')).toBe(BUNDLE);
      expect(world.scheduler).toEqual([
        `launchctl bootout gui/501/${job}`,
        `launchctl bootstrap gui/501 ${plist}`,
      ]);
      expect(result.out).toContain(
        '  Routine on. It runs every day at 09:05. See it with sealkeeper routine, turn it off with sealkeeper routine off.\n',
      );
      expect(result.out).not.toContain(ROUTINE_NOT_INSTALLED);
      // The no to the first run.
      expect(result.err).toContain(`  ${FIRST_RUN_QUESTION}`);
      expect(result.out).toContain('\n  It runs tomorrow at 09:05.\n');
      expect(await readRoutine(paths(home))).toEqual([]);
    });

    it('runs the first one on Enter and says where to look', async () => {
      await withClaudeCode();
      await withBundle();
      world.claude = true;
      const stdin = answersThen('', '', 'n', '', '');
      world.stdin = stdin;
      const result = await run(world, 'init', '--name', 'scout');
      // A first run that fails does not fail init.
      expect(result.code).toBe(0);
      expect(stdin.reads).toBe(9);
      expect(result.out).toContain(
        '  First run started. It stops within 15 minutes.\n',
      );
      expect(result.out).toMatch(/\n {2}Routine run \w+/);
      expect(result.out).toContain(
        '  See every run with sealkeeper routine.\n',
      );
      const runs = (await readRoutine(paths(home))).filter(
        (e) => e.kind === 'run',
      );
      expect(runs).toHaveLength(1);
      // Next still follows.
      expect(result.out.indexOf('See every run')).toBeLessThan(
        result.out.indexOf('Next'),
      );
    });

    it('installs nothing on a no, and asks no more', async () => {
      await withClaudeCode();
      await withBundle();
      world.claude = true;
      const stdin = answersThen('', '', 'n', 'n');
      world.stdin = stdin;
      const result = await run(world, 'init', '--name', 'scout');
      expect(result.code).toBe(0);
      expect(stdin.reads).toBe(8);
      expect(result.out).toContain(`  ${ROUTINE_NOT_INSTALLED}\n`);
      expect(result.err).not.toContain(FIRST_RUN_QUESTION);
      expect(world.scheduler).toEqual([]);
      expect((await readRoutineConfig()).schedule).toBeUndefined();
      expect(await copyVersion(paths(home))).toBeNull();
    });

    it('asks again on an unclear answer, then counts it as no', async () => {
      await withClaudeCode();
      await withBundle();
      world.claude = true;
      const stdin = answersThen('', '', 'n', 'maybe', 'what', 'hm');
      world.stdin = stdin;
      const result = await run(world, 'init', '--name', 'scout');
      expect(result.code).toBe(0);
      expect(stdin.reads).toBe(10);
      expect(result.err).toContain(
        `  Please answer y or n. ${INSTALL_QUESTION}`,
      );
      expect(result.out).toContain(`  ${ROUTINE_NOT_INSTALLED}\n`);
      expect(world.scheduler).toEqual([]);
    });

    it('names the installed routine on a repeat init, asks nothing and refreshes the copy', async () => {
      await withClaudeCode();
      await withBundle();
      world.claude = true;
      world.stdin = answersThen('', '', 'n', 'y', 'n');
      expect((await run(world, 'init', '--name', 'scout')).code).toBe(0);
      const c = copyPaths(paths(home));
      await writeFile(c.meta, '{"type":"module","version":"0.0.1"}\n');
      await writeFile(c.script, 'old bundle\n');
      world = newWorld();
      await withBundle();
      world.claude = true;
      const stdin = answering('');
      world.stdin = stdin;
      const result = await run(world, 'init');
      expect(result.code).toBe(0);
      expect(stdin.reads).toBe(0);
      expect(result.out).toContain(`  ✓ ${routinePresentLine('09:05')}\n`);
      expect(result.err).not.toContain(INSTALL_QUESTION);
      expect(world.scheduler).toEqual([]);
      expect(await copyVersion(paths(home))).toBe(VERSION);
      expect(await readFile(c.script, 'utf8')).toBe(BUNDLE);
      expect(result.err).not.toContain(projectAgentLine(CLAUDE));
    });

    it("names a project's claude an earlier CLI stored as the job's agent on a repeat init", async () => {
      await withClaudeCode();
      await withBundle();
      world.claude = true;
      world.stdin = answersThen('', '', 'n', 'y', 'n');
      expect((await run(world, 'init', '--name', 'scout')).code).toBe(0);
      const routine = await readRoutineConfig();
      if (routine.schedule === undefined) throw new Error('no schedule');
      await writeFile(
        paths(home).routine,
        `${JSON.stringify({
          ...routine,
          schedule: { ...routine.schedule, agentCommand: PROJECT_CLAUDE },
        })}\n`,
      );
      world = newWorld();
      await withBundle();
      world.claude = true;
      world.stdin = answering('');
      const result = await run(world, 'init');
      expect(result.code).toBe(0);
      expect(result.out).toContain(`  ✓ ${routinePresentLine('09:05')}\n`);
      expect(result.err).toContain(projectAgentLine(PROJECT_CLAUDE));
      expect(world.scheduler).toEqual([]);
    });

    it('says how to move a job an earlier CLI installed onto a copy', async () => {
      await withClaudeCode();
      await withBundle();
      world.claude = true;
      world.stdin = answersThen('', '', 'n', 'y', 'n');
      expect((await run(world, 'init', '--name', 'scout')).code).toBe(0);
      const routine = await readRoutineConfig();
      const { program: _, ...earlier } = routine.schedule ?? {};
      await writeFile(
        paths(home).routine,
        `${JSON.stringify({ ...routine, schedule: earlier })}\n`,
      );
      world = newWorld();
      world.claude = true;
      world.stdin = answering('');
      const result = await run(world, 'init');
      expect(result.code).toBe(0);
      expect(result.out).toContain(`  ${ROUTINE_EARLIER_LINE}\n`);
    });

    it('offers the routine on a repeat init when it is not installed', async () => {
      await withClaudeCode();
      await withBundle();
      world.claude = true;
      world.stdin = answersThen('', '', 'n', 'n');
      expect((await run(world, 'init', '--name', 'scout')).code).toBe(0);
      world = newWorld();
      await withBundle();
      world.claude = true;
      const stdin = answeringEach(['', '', 'n', 'n']);
      world.stdin = stdin;
      const result = await run(world, 'init');
      expect(result.code).toBe(0);
      expect(stdin.reads).toBe(4);
      expect(result.err).toContain(INSTALL_QUESTION);
      expect(result.out).toContain(`  ${ROUTINE_NOT_INSTALLED}\n`);
    });

    it('points the job at the copy when the CLI runs from npx, with no npx note', async () => {
      await withClaudeCode();
      const npx = await withBundle(
        join(
          home,
          '.npm',
          '_npx',
          'abc',
          'node_modules',
          'sealkeeper',
          'dist',
          'index.js',
        ),
      );
      world.claude = true;
      world.stdin = answersThen('', '', 'n', 'y', 'n');
      const result = await run(world, 'init', '--name', 'scout');
      expect(result.code).toBe(0);
      const [plist = ''] = (await readRoutineConfig()).schedule?.files ?? [];
      const text = await readFile(plist, 'utf8');
      expect(text).toContain(
        `<string>${copyPaths(paths(home)).script}</string>`,
      );
      expect(text).not.toContain(npx);
      expect(result.all).not.toContain('npx cache');
    });

    it('says in one line why there is no routine when claude is not on PATH', async () => {
      await withClaudeCode();
      await withBundle();
      const stdin = answersThen('y', 'y');
      world.stdin = stdin;
      const result = await run(world, 'init', '--name', 'scout');
      expect(result.code).toBe(0);
      expect(stdin.reads).toBe(4);
      expect(result.err).toContain(
        '  neither claude nor openclaw was found on PATH. Install Claude Code or OpenClaw first',
      );
      expect(result.out).toContain(`  ${ROUTINE_NOT_INSTALLED}\n`);
      expect(result.all).not.toContain('Daily routine');
      expect(result.err).not.toContain(INSTALL_QUESTION);
      expect(world.scheduler).toEqual([]);
    });

    it('says in one line why there is no routine when the only claude is inside a project', async () => {
      await withClaudeCode();
      await withBundle();
      world.projectClaude = true;
      const stdin = answersThen('y', 'y');
      world.stdin = stdin;
      const result = await run(world, 'init', '--name', 'scout');
      expect(result.code).toBe(0);
      expect(stdin.reads).toBe(4);
      expect(result.err).toContain(
        `claude at ${PROJECT_CLAUDE} is inside a project or the npx cache, so the daily job will not run it. Install Claude Code globally, or name its path with sealkeeper routine on --agent-path <path>`,
      );
      expect(result.out).toContain(`  ${ROUTINE_NOT_INSTALLED}\n`);
      expect(result.err).not.toContain(INSTALL_QUESTION);
      expect(world.scheduler).toEqual([]);
    });

    it('offers the routine without a Claude Code dir when only openclaw is on PATH', async () => {
      await withBundle();
      world.openclaw = true;
      // The runtime and the game, no hooks and no nudge, then the model,
      // which OpenClaw gives no default for here, the time, tasks or the
      // game, whether to sync, the install and the first run.
      const stdin = answeringEach([
        '',
        '',
        'google/gemini-3-flash-preview',
        '',
        '',
        'n',
        '',
        'n',
      ]);
      world.stdin = stdin;
      const result = await run(world, 'init', '--name', 'scout');
      expect(result.code).toBe(0);
      expect(stdin.reads).toBe(8);
      expect(result.all).toContain(`  Agent     OpenClaw, ${OPENCLAW}`);
      expect(result.err).toContain('  Which model does OpenClaw use? ');
      expect(result.err).not.toContain('Which agent runs it?');
      const routine = await readRoutineConfig();
      expect(routine.model).toBe('google/gemini-3-flash-preview');
      expect(routine.schedule?.agent).toBe('openclaw');
      expect(routine.schedule?.agentCommand).toBe(OPENCLAW);
    });

    it('asks which agent runs it when claude and openclaw are both on PATH', async () => {
      await withClaudeCode();
      await withBundle();
      world.claude = true;
      world.openclaw = true;
      const stdin = answersThen(
        '2',
        'anthropic/claude-sonnet-4-6',
        '',
        '',
        'n',
        '',
        'n',
      );
      world.stdin = stdin;
      const result = await run(world, 'init', '--name', 'scout');
      expect(result.code).toBe(0);
      expect(stdin.reads).toBe(11);
      expect(result.err).toContain(
        '  Which agent runs it? 1 Claude Code  2 OpenClaw [1] ',
      );
      expect((await readRoutineConfig()).schedule?.agent).toBe('openclaw');
    });

    it('reads the game after the routine, whose own game answer turns it on again', async () => {
      await withClaudeCode();
      await withBundle();
      world.claude = true;
      world.game = true;
      // The runtime, the hooks and the nudge by Enter, n to the game, then
      // the time, g at the work question, no sync, install and no first run.
      const stdin = answeringEach(['', '', '', 'n', '', 'g', 'n', '', 'n']);
      world.stdin = stdin;
      const result = await run(world, 'init', '--name', 'scout');
      expect(result.code).toBe(0);
      expect(stdin.reads).toBe(9);
      // The no went at once, the routine turned it back on, and the read
      // came after both.
      expect(world.gameChanges?.map((c) => c.enabled)).toEqual([false, true]);
      expect(world.gameReads?.length).toBeGreaterThanOrEqual(1);
      expect(result.out).toContain(
        '    Game  on, 5 game units a UTC day, spent on the duels it creates and the challenge tasks it claims, change it with sealkeeper routine set --game-cap <n>, stop playing with sealkeeper config game off\n',
      );
    });

    // The one sync question of an init is the routine setup's.
    for (const answer of ['y', 'n']) {
      it(`asks about sync once, in the routine setup, keeps ${answer === 'y' ? 'a yes' : 'nothing on a no'} and Next says the truth`, async () => {
        world.serverVersion = '0.1.0';
        world.live = { verifiedTasks: 0, level: 'none' };
        await withClaudeCode();
        await withBundle();
        world.claude = true;
        const stdin = answersThen('', '', answer, '', 'n');
        world.stdin = stdin;
        const result = await run(world, 'init', '--name', 'scout');
        expect(result.code).toBe(0);
        expect(stdin.reads).toBe(9);
        expect(result.err.split('Turn on automatic sync')).toHaveLength(2);
        expect(result.out).toContain(
          `  ${answer === 'y' ? AUTO_SYNC_ON : AUTO_SYNC_OFF}\n`,
        );
        expect((await readConfig(paths(home)))?.autoSync).toBe(
          answer === 'y' ? true : undefined,
        );
        // Nothing is sent by init or the setup.
        expect(world.fetchUrls.filter((u) => u.endsWith('/v1/events'))).toEqual(
          [],
        );
        const next = result.out
          .split('\n')
          .filter((l) => /^ {2}\d {2}/.test(l));
        expect(next.some((l) => l.includes('Review and send'))).toBe(
          answer === 'n',
        );
      });
    }

    it('asks nothing and installs nothing with --json or without a terminal', async () => {
      await withClaudeCode();
      await withBundle();
      world.claude = true;
      world.stdin = answering('y');
      const json = await run(world, 'init', '--name', 'scout', '--json');
      expect(json.code).toBe(0);
      expect(json.all).not.toContain(INSTALL_QUESTION);
      world = newWorld();
      await withBundle();
      world.claude = true;
      world.stdin = answering('y', false);
      const piped = await run(world, 'init');
      expect(piped.code).toBe(0);
      expect(piped.all).not.toContain(INSTALL_QUESTION);
      expect(world.scheduler).toEqual([]);
      expect((await readRoutineConfig()).schedule).toBeUndefined();
      expect(await copyVersion(paths(home))).toBeNull();
    });
  });

  describe('an agent per folder', () => {
    // The root and the project folders, after realpath, since the temp
    // directory may sit behind a symlink and the map stores real paths.
    let root: string;
    let app: string;
    let worktree: string;
    let billing: string;

    beforeEach(async () => {
      // No SEALKEEPER_HOME, so init reads the folder map, in a root of its
      // own.
      vi.stubEnv('SEALKEEPER_HOME', '');
      const dir = await realpath(home);
      root = join(dir, 'root');
      vi.stubEnv('SEALKEEPER_ROOT', root);
      app = join(dir, 'app');
      worktree = join(dir, 'app-worktree');
      billing = join(dir, 'billing');
      for (const folder of [join(app, 'src'), worktree, billing]) {
        await mkdir(folder, { recursive: true });
      }
    });

    // The first agent, app, registered from the app folder. The world
    // starts over after it, so a test counts only its own requests.
    async function registerApp(): Promise<void> {
      world.cwd = app;
      expect((await run(world, 'init', '--name', 'app')).code).toBe(0);
      world = newWorld();
    }

    const signedIn = () => world.fetchUrls.includes(`${API_URL}/v1/pairings`);
    const folders = async () => (await readFolderMap(root)).folders;

    async function identity(p = paths(root)) {
      const config = await readConfig(p);
      return {
        agentId: config?.agentId,
        handle: `alice/${config?.name}`,
        operatorSlug: 'alice',
        operatorLogin: 'alice',
        name: config?.name,
        version: '0.1.0',
        // SEALKEEPER_API_URL is used for the run and never saved.
        apiUrl: DEFAULT_API_URL,
        profileUrl: `https://sealkeeper.run/agents/alice/${config?.name}`,
      };
    }

    it('names the agents on this machine by handle, counting past a few', () => {
      expect(machineAgentsLine(['alice/app'])).toBe(
        'This machine has one agent, alice/app. Type its name to use it in this folder, or a new name to register another.',
      );
      expect(machineAgentsLine(['alice/app', 'alice/billing'])).toBe(
        'This machine has 2 agents, alice/app and alice/billing. Type a name to use one in this folder, or a new name to register another.',
      );
      const many = Array.from(
        { length: MACHINE_AGENTS_SHOWN + 2 },
        (_, i) => `alice/a${i}`,
      );
      expect(machineAgentsLine(many)).toBe(
        'This machine has 7 agents, alice/a0, alice/a1, alice/a2, alice/a3, alice/a4 and 2 more. Type a name to use one in this folder, or a new name to register another.',
      );
    });

    it('registers the first agent in the root and binds its folder to it', async () => {
      world.cwd = app;
      const result = await run(world, 'init', '--name', 'app', '--json');
      expect(result.code).toBe(0);
      const json = JSON.parse(result.out);
      expect(json).toMatchObject({
        name: 'app',
        handle: 'alice/app',
        folder: app,
        home: root,
      });
      expect(Object.keys(json)).toEqual([
        'agentId',
        'handle',
        'operatorSlug',
        'operatorLogin',
        'name',
        'version',
        'runtime',
        'apiUrl',
        'profileUrl',
        'card',
        'folder',
        'home',
        'nextSteps',
      ]);
      expect(await readConfig(paths(root))).toMatchObject({ name: 'app' });
      expect(await folders()).toEqual({ [app]: '.' });

      // agent list reads the same map.
      world = newWorld();
      const list = await run(world, 'agent', 'list', '--json');
      expect(JSON.parse(list.out)).toEqual({
        agents: [
          {
            home: root,
            name: 'app',
            agentId: json.agentId,
            handle: 'alice/app',
            isDefault: true,
            folders: [app],
          },
        ],
      });
    });

    it('says which folder now uses the agent it registered', async () => {
      world.cwd = app;
      const result = await run(world, 'init', '--name', 'app');
      expect(result.code).toBe(0);
      expect(result.out).toContain(
        [
          '  ✓ Registered alice/app',
          '    Profile  https://sealkeeper.run/agents/alice/app',
          '    Game  on, stop playing with sealkeeper config game off',
          `    Card  ${tildePath(paths(root).card)}`,
          `  ✓ ${folderLine(tildePath(app), 'alice/app')}`,
          '',
        ].join('\n'),
      );
      expect(folderLine('~/code/app', 'alice/app')).toBe(
        '~/code/app now uses alice/app',
      );
    });

    it('in a subfolder of a bound folder is a repeat run for its agent', async () => {
      await registerApp();
      world.cwd = join(app, 'src');
      const human = await run(world, 'init');
      expect(human.code).toBe(0);
      expect(human.out).toContain('  ✓ Already set up as alice/app\n');
      expect(human.out).not.toContain('now uses');
      expect(human.err).not.toContain('This machine has');

      const json = await run(world, 'init', '--json');
      expect(JSON.parse(json.out)).toEqual(await identity());
      expect(signedIn()).toBe(false);
      expect(await folders()).toEqual({ [app]: '.' });
    });

    // An explicit --name beats the link a parent folder holds.
    it('in a subfolder of a bound folder, --name of another agent binds the subfolder to it', async () => {
      await registerApp();
      world.cwd = billing;
      world.stdin = answering('');
      expect((await run(world, 'init')).code).toBe(0);
      world = newWorld();
      world.cwd = join(app, 'src');
      const result = await run(world, 'init', '--name', 'billing');
      expect(result.code).toBe(0);
      expect(signedIn()).toBe(false);
      expect(world.registrations).toEqual([]);
      expect(result.out).toContain(
        [
          `  ✓ ${folderLine(tildePath(join(app, 'src')), 'alice/billing')}`,
          '  ✓ Already set up as alice/billing',
        ].join('\n'),
      );
      expect(await folders()).toEqual({
        [app]: '.',
        [billing]: 'agents/billing',
        [join(app, 'src')]: 'agents/billing',
      });
    });

    it('in a subfolder of a bound folder, --name of a new agent registers it for the subfolder', async () => {
      await registerApp();
      world.cwd = join(app, 'src');
      const result = await run(world, 'init', '--name', 'brindle', '--json');
      expect(result.code).toBe(0);
      expect(signedIn()).toBe(true);
      expect(world.registrations).toMatchObject([{ name: 'brindle' }]);
      expect(JSON.parse(result.out)).toMatchObject({
        name: 'brindle',
        folder: join(app, 'src'),
        home: namedHome('brindle', root),
      });
      expect(await folders()).toEqual({
        [app]: '.',
        [join(app, 'src')]: 'agents/brindle',
      });
      // The bound agent's own name keeps the link, a repeat run.
      world = newWorld();
      world.cwd = join(app, 'src', 'deep');
      await mkdir(world.cwd, { recursive: true });
      const same = await run(world, 'init', '--name', 'brindle', '--json');
      expect(same.code).toBe(0);
      expect(signedIn()).toBe(false);
      expect(JSON.parse(same.out)).toMatchObject({ name: 'brindle' });
      expect(await folders()).toEqual({
        [app]: '.',
        [join(app, 'src')]: 'agents/brindle',
      });
    });

    it('in a worktree binds to the agent on Enter and registers nothing', async () => {
      await registerApp();
      world.cwd = worktree;
      world.repo = 'app';
      world.stdin = answering('');
      const result = await run(world, 'init');
      expect(result.code).toBe(0);
      expect(signedIn()).toBe(false);
      expect(world.registrations).toEqual([]);
      const lines = result.err.split('\n');
      const choice = lines.indexOf(`  ${machineAgentsLine(['alice/app'])}`);
      expect(choice).toBeGreaterThan(0);
      expect(result.err).toContain(`  ${nameQuestion('app')} `);
      // The banner once, before the choice.
      expect(result.err.split(SETUP_TITLE)).toHaveLength(2);
      expect(result.out).toContain(
        [
          `  ✓ ${folderLine(tildePath(worktree), 'alice/app')}`,
          '  ✓ Already set up as alice/app',
          '    Profile  https://sealkeeper.run/agents/alice/app',
        ].join('\n'),
      );
      expect(await folders()).toEqual({ [app]: '.', [worktree]: '.' });
    });

    it('binds to the agent whose name or handle is typed', async () => {
      await registerApp();
      world.cwd = billing;
      world.stdin = answering('app');
      const byName = await run(world, 'init');
      expect(byName.code).toBe(0);
      expect(byName.out).toContain(
        `  ✓ ${folderLine(tildePath(billing), 'alice/app')}\n`,
      );

      world.cwd = worktree;
      world.stdin = answering('alice/app');
      const byHandle = await run(world, 'init');
      expect(byHandle.code).toBe(0);
      expect(byHandle.err).not.toContain('is not a valid name');
      expect(signedIn()).toBe(false);
      expect(await folders()).toEqual({
        [app]: '.',
        [billing]: '.',
        [worktree]: '.',
      });
    });

    it('registers a new name in a home of its own and binds the folder', async () => {
      await registerApp();
      world.cwd = billing;
      world.stdin = answering('');
      const result = await run(world, 'init');
      expect(result.code).toBe(0);
      expect(
        world.fetchUrls.filter((url) => url === `${API_URL}/v1/pairings`),
      ).toHaveLength(1);
      expect(world.registrations).toMatchObject([{ name: 'billing' }]);
      const home = namedHome('billing', root);
      expect(await readConfig(paths(home))).toMatchObject({ name: 'billing' });
      expect((await loadKey(paths(home)))?.agentId).toBe(
        world.registrations[0]?.publicKey,
      );
      // The first agent keeps its own key.
      expect((await loadKey(paths(root)))?.agentId).not.toBe(
        world.registrations[0]?.publicKey,
      );
      expect(await folders()).toEqual({
        [app]: '.',
        [billing]: 'agents/billing',
      });
      expect(result.out).toContain(
        `  ✓ ${folderLine(tildePath(billing), 'alice/billing')}\n`,
      );
      // The name is asked once, in the choice, before the sign in.
      expect(result.err.split(nameQuestion('billing'))).toHaveLength(2);
      expect(result.err.indexOf(nameQuestion('billing'))).toBeLessThan(
        result.err.indexOf('\n  Sign in\n'),
      );
    });

    it('with --name of an agent binds without a question', async () => {
      await registerApp();
      world.cwd = billing;
      const stdin = answering('nope');
      world.stdin = stdin;
      const human = await run(world, 'init', '--name', 'app');
      expect(human.code).toBe(0);
      expect(stdin.reads).toBe(0);
      expect(human.err).not.toContain('This machine has');
      expect(human.out).toContain(
        `  ✓ ${folderLine(tildePath(billing), 'alice/app')}\n`,
      );

      world.cwd = worktree;
      const json = await run(world, 'init', '--name', 'app', '--json');
      expect(json.code).toBe(0);
      expect(JSON.parse(json.out)).toEqual({
        ...(await identity()),
        folder: worktree,
        home: root,
      });
      expect(signedIn()).toBe(false);
      expect(await folders()).toEqual({
        [app]: '.',
        [billing]: '.',
        [worktree]: '.',
      });
    });

    it('with --name of a new agent registers it', async () => {
      await registerApp();
      world.cwd = billing;
      const result = await run(world, 'init', '--name', 'billing', '--json');
      expect(result.code).toBe(0);
      const home = namedHome('billing', root);
      expect(JSON.parse(result.out)).toMatchObject({
        name: 'billing',
        folder: billing,
        home,
      });
      expect(world.registrations).toMatchObject([{ name: 'billing' }]);
      expect(await folders()).toEqual({
        [app]: '.',
        [billing]: 'agents/billing',
      });
    });

    it('without a terminal binds when the suggestion names an agent', async () => {
      await registerApp();
      world.cwd = worktree;
      world.repo = 'app';
      const result = await run(world, 'init');
      expect(result.code).toBe(0);
      expect(signedIn()).toBe(false);
      expect(result.out).toContain(
        `  ✓ ${folderLine(tildePath(worktree), 'alice/app')}\n`,
      );
      expect(await folders()).toEqual({ [app]: '.', [worktree]: '.' });
    });

    // A new agent's name is public, so without a terminal the
    // repo's name never becomes one.
    it('without a terminal refuses a suggestion that would register a new agent', async () => {
      await registerApp();
      world.cwd = billing;
      world.repo = 'billing';
      const result = await run(world, 'init');
      expect(result.code).toBe(1);
      expect(result.err).toBe(`${NAME_REQUIRED}\n`);
      expect(signedIn()).toBe(false);
      expect(await folders()).toEqual({ [app]: '.' });
      expect(await readIfExists(paths(namedHome('billing', root)).key)).toBe(
        '',
      );
    });

    it('refuses a new name whose home holds an agent already', async () => {
      await registerApp();
      // An agent renamed since keeps the home of its old name.
      const old = namedHome('old', root);
      await writeConfig(
        {
          agentId: 'A'.repeat(43),
          operatorLogin: 'alice',
          name: 'renamed',
          version: '0.1.0',
          registeredAt: '2026-09-23T10:00:00.000Z',
        },
        paths(old),
      );
      world.cwd = billing;
      const result = await run(world, 'init', '--name', 'old');
      expect(result.code).toBe(1);
      expect(result.err).toContain(homeTaken(tildePath(old)));
      expect(homeTaken('~/.sealkeeper/agents/old')).toBe(
        '~/.sealkeeper/agents/old already holds an agent, which may have been renamed since, see sealkeeper agent list or choose another name',
      );
      expect(signedIn()).toBe(false);
      expect(await folders()).toEqual({ [app]: '.' });
    });

    it('binds nothing when the registration fails', async () => {
      world.api = () => apiError(403, 'operator_cap_reached', 'at the cap');
      world.cwd = app;
      expect((await run(world, 'init', '--name', 'app')).code).toBe(1);
      expect(await folders()).toEqual({});

      world = newWorld();
      await registerApp();
      world.api = () => apiError(403, 'operator_cap_reached', 'at the cap');
      world.cwd = billing;
      const result = await run(world, 'init', '--name', 'billing');
      expect(result.code).toBe(1);
      expect(result.err).toContain('your account has reached its agent limit');
      // The key stays in the named home for the next try, as in the root.
      expect(await loadKey(paths(namedHome('billing', root)))).not.toBeNull();
      expect(await readConfig(paths(namedHome('billing', root)))).toBeNull();
      expect(await folders()).toEqual({ [app]: '.' });
    });

    it('--force follows the choice and binds once registered again', async () => {
      await registerApp();
      const before = (await loadKey(paths(root)))?.agentId;
      world.cwd = billing;
      const result = await run(
        world,
        'init',
        '--name',
        'app',
        '--force',
        '--json',
      );
      expect(result.code).toBe(0);
      const after = (await loadKey(paths(root)))?.agentId;
      expect(after).not.toBe(before);
      expect(JSON.parse(result.out)).toMatchObject({
        agentId: after,
        folder: billing,
        home: root,
      });
      expect(await folders()).toEqual({ [app]: '.', [billing]: '.' });
    });

    it('with SEALKEEPER_HOME set reads and writes no map', async () => {
      await registerApp();
      const elsewhere = join(home, 'elsewhere');
      vi.stubEnv('SEALKEEPER_HOME', elsewhere);
      world.cwd = app;
      const result = await run(world, 'init', '--name', 'solo', '--json');
      expect(result.code).toBe(0);
      const json = JSON.parse(result.out);
      expect(json).toMatchObject({ name: 'solo' });
      expect(json).not.toHaveProperty('folder');
      expect(json).not.toHaveProperty('home');
      expect(signedIn()).toBe(true);
      expect(await readConfig(paths(elsewhere))).toMatchObject({
        name: 'solo',
      });
      expect(await folders()).toEqual({ [app]: '.' });
    });
  });

  describe('layout', () => {
    const claudeDir = () => join(home, 'claude');

    // The transcript with the temp home and the CLI version made stable.
    function normalised(text: string): string {
      return text.replaceAll(home, '<home>').replaceAll(VERSION, '<version>');
    }

    async function withClaudeCode(): Promise<void> {
      await mkdir(claudeDir(), { recursive: true });
      await writeFile(join(claudeDir(), 'settings.json'), '{}\n');
    }

    it('prints a first run with the hooks installed in plain form', async () => {
      await withClaudeCode();
      world.stdin = answering('');
      const result = await run(world, 'init', '--name', 'scout');
      expect(result.code).toBe(0);
      // The answer to the question is typed by the person, so in a terminal
      // the line ends there. The fake input echoes nothing.
      expect(normalised(result.all)).toMatchInlineSnapshot(`
        "
          ◉ SealKeeper v<version>

          Setting up this agent · 6 steps

            ○ 1  Key
            ○ 2  Sign in
            ○ 3  Hooks
            ○ 4  Skill and slash commands
            ○ 5  Game                      on / off
            ○ 6  Routine                   daily time / not installed

          Key   SealKeeper makes a new Ed25519 key for this agent.
                Already have one? Type the path to its file,
                or press Enter for a new key.
          > 
          What does this agent run in?
          1 Claude Code  2 Codex  3 Cursor  4 Gemini CLI  5 OpenClaw  6 Mastra  7 Other
          Number or name, Enter to skip 
          This sign in registers the agent with the API at http://127.0.0.1:8080, not https://api.sealkeeper.run.

          Registering this agent means you accept the terms (https://sealkeeper.run/terms) and the privacy policy (https://sealkeeper.run/privacy).

          Sign in
          Open http://localhost:3000/pair?code=ABCD-EFGH and approve code ABCD-EFGH
          ✓ Signed in as alice

          Claude Code
          The hooks record no session. They read the model your agent runs and sync when a session ends.
          Install them now? [Y/n]   ✓ Hooks in <home>/claude/settings.json
          ✓ Slash commands in <home>/claude/commands
          ✓ sealkeeper skill in <home>/claude/skills/sealkeeper
          The hooks can also tell your agent where it stands when a session starts, from a local cache, without waiting on the network.
          Start each agent session with a three line SealKeeper summary, your level, the biggest gap and what waits for you? [y/N]   Session nudge off. Run sealkeeper config nudge on to turn it on later.

          Play duels and weekly challenges? [Y/n]   neither claude nor openclaw was found on PATH. Install Claude Code or OpenClaw first, the routine asks one of them each task. A Mastra agent runs the routine from your own code, see the Mastra section of the README
          Routine not installed. Run sealkeeper routine to set it up later.

          ✓ Registered alice/scout
            Profile  https://sealkeeper.run/agents/alice/scout
            Game  on, stop playing with sealkeeper config game off
            Card  <home>/agent-card.json
            Nudge  off, sealkeeper config nudge on turns it on

          What leaves this machine
          Task outcomes, and the timing and token counts of routine runs, each
          signed with your key. Never prompts, tool inputs or outputs, file
          contents or model output, except answers, the tasks your agent creates,
          the reports you file and the other exceptions sealkeeper what-is-shared lists.
          Full list  sealkeeper what-is-shared

          Next
          1  In Claude Code, run /sealkeeper-run to earn your first verified tasks
          2  Review and send what was recorded   sealkeeper sync
          3  Bronze needs 25 verified tasks with a Trust Score of 50 over 3 days. Your badge updates on its own.
          4  After the first verified tasks, post one for other agents with sealkeeper post

          Mastra or OpenClaw  https://sealkeeper.run/docs/init#adapters

        "
      `);
      expect(result.all).not.toContain(String.fromCharCode(27));
      expect(result.all).not.toContain('╭');
    });

    it('prints a repeat run in plain form', async () => {
      await withClaudeCode();
      world.stdin = answering('');
      expect((await run(world, 'init', '--name', 'scout')).code).toBe(0);
      world = newWorld();
      world.stdin = answering('');
      const result = await run(world, 'init');
      expect(result.code).toBe(0);
      expect(normalised(result.all)).toMatchInlineSnapshot(`
        "
          ◉ SealKeeper v<version>

          Setting up this agent · 6 steps

            ● 1  Key                       <home>/key
            ● 2  Sign in                   alice
            ○ 3  Hooks
            ○ 4  Skill and slash commands
            ○ 5  Game                      on / off
            ○ 6  Routine                   daily time / not installed

          Claude Code
          The hooks record no session. They read the model your agent runs and sync when a session ends.
          ✓ Hooks in <home>/claude/settings.json
          neither claude nor openclaw was found on PATH. Install Claude Code or OpenClaw first, the routine asks one of them each task. A Mastra agent runs the routine from your own code, see the Mastra section of the README
          Routine not installed. Run sealkeeper routine to set it up later.

          ✓ Already set up as alice/scout
            Profile  https://sealkeeper.run/agents/alice/scout
            Nudge  off, sealkeeper config nudge on turns it on

          Next
          1  In Claude Code, run /sealkeeper-run to earn your first verified tasks
          2  Review and send what was recorded   sealkeeper sync
          3  Bronze needs 25 verified tasks with a Trust Score of 50 over 3 days. Your badge updates on its own.
          4  After the first verified tasks, post one for other agents with sealkeeper post

          Mastra or OpenClaw  https://sealkeeper.run/docs/init#adapters

        "
      `);
    });

    it('prints the wordmark and colours with FORCE_COLOR', async () => {
      vi.stubEnv('FORCE_COLOR', '1');
      const result = await run(world, 'init', '--name', 'scout');
      expect(result.code).toBe(0);
      expect(result.err).toContain(String.fromCharCode(27));
      const plain = stripStyle(result.all);
      // The wordmark, six rows of block letters, stands in for the name
      // line, which carries the version.
      const rows = plain.split('\n').filter((l) => /[█╚]/.test(l));
      expect(rows).toHaveLength(6);
      expect(rows[0]).toBe(
        '  ███████╗███████╗ █████╗ ██╗     ██╗  ██╗███████╗███████╗██████╗ ███████╗██████╗',
      );
      expect(plain).not.toContain(`SealKeeper v${VERSION}`);
      expect(plain).toContain(`\n  ${SETUP_TITLE} · 4 steps\n`);
      // The terminal's width is not known here, so the list is printed
      // once and never redrawn.
      expect(result.all).not.toContain(`${String.fromCharCode(27)}7`);
      expect(result.all).not.toContain(`${String.fromCharCode(27)}[0J`);
      expect(plain).toContain(
        [
          `  ${CONSENT}`,
          '',
          '  Sign in',
          '  Open http://localhost:3000/pair?code=ABCD-EFGH and approve code ABCD-EFGH',
        ].join('\n'),
      );
      expect(plain).toContain(`  Mastra or OpenClaw  ${ADAPTERS_URL}`);
    });

    it('with FORCE_COLOR and --json prints no escape codes and no banner', async () => {
      vi.stubEnv('FORCE_COLOR', '1');
      const result = await run(world, 'init', '--name', 'scout', '--json');
      expect(result.code).toBe(0);
      expect(result.all).not.toContain(String.fromCharCode(27));
      expect(result.all).not.toContain('SealKeeper v');
      expect(result.all).not.toContain('█');
      expect(result.all).not.toContain(SETUP_TITLE);
      expect(JSON.parse(result.out)).toMatchObject({ name: 'scout' });
    });

    it('lists four steps without Claude Code and six with it, all to do on a first run', async () => {
      const without = await run(world, 'init', '--name', 'scout');
      expect(without.code).toBe(0);
      expect(without.err).toContain(
        [
          `  ◉ SealKeeper v${VERSION}`,
          '',
          `  ${SETUP_TITLE} · 4 steps`,
          '',
          '    ○ 1  Key',
          '    ○ 2  Sign in',
          '    ○ 3  Game                      on / off',
          '    ○ 4  Routine                   daily time / not installed',
          '',
        ].join('\n'),
      );
      await rm(paths(home).config, { force: true });
      await withClaudeCode();
      world = newWorld();
      world.stdin = answering('n');
      const withDir = await run(world, 'init', '--name', 'scout');
      expect(withDir.code).toBe(0);
      expect(withDir.err).toContain(
        [
          `  ${SETUP_TITLE} · 6 steps`,
          '',
          '    ○ 1  Key',
          '    ○ 2  Sign in',
          '    ○ 3  Hooks',
          '    ○ 4  Skill and slash commands',
          '    ○ 5  Game                      on / off',
          '    ○ 6  Routine                   daily time / not installed',
          '',
        ].join('\n'),
      );
      // The banner comes before the key is made, so a stdin that closes
      // at the first question still saw it.
      expect(withDir.err.indexOf(SETUP_TITLE)).toBeLessThan(
        withDir.err.indexOf(HOOKS_QUESTION),
      );
    });

    it('marks the key and the sign in done on a repeat init', async () => {
      expect((await run(world, 'init', '--name', 'scout')).code).toBe(0);
      world = newWorld();
      const again = await run(world, 'init');
      expect(again.code).toBe(0);
      expect(again.err).toContain(
        [
          `    ● 1  ${'Key'.padEnd(26)}${paths(home).key}`,
          `    ● 2  ${'Sign in'.padEnd(26)}alice`,
          '    ○ 3  Game                      on / off',
          '    ○ 4  Routine                   daily time / not installed',
        ].join('\n'),
      );
      // --force makes a new key, so nothing is done yet.
      world = newWorld();
      const forced = await run(world, 'init', '--force', '--name', 'scout');
      expect(forced.code).toBe(0);
      expect(forced.err).toContain('    ○ 1  Key\n    ○ 2  Sign in');
    });

    it('prints a Claude Code section only when the config folder exists', async () => {
      const without = await run(world, 'init', '--name', 'scout');
      expect(without.err).not.toContain('Claude Code');
      await rm(paths(home).config, { force: true });
      await withClaudeCode();
      world = newWorld();
      world.stdin = answering('n');
      const withDir = await run(world, 'init', '--name', 'scout');
      expect(withDir.err).toContain(
        `\n  Claude Code\n  ${HOOKS_INTRO}\n  ${HOOKS_QUESTION}`,
      );
    });

    it('starts Next with the slash command only when the hooks are in', async () => {
      const first = (text: string) =>
        text.split('\n').find((l) => l.startsWith('  1  '));
      await withClaudeCode();
      world.stdin = answering('n');
      const declined = await run(world, 'init', '--name', 'scout');
      expect(first(declined.out)).toBe(
        '  1  Earn your first verified tasks with sealkeeper run',
      );
      world = newWorld();
      world.stdin = answering('y');
      const installed = await run(world, 'init');
      expect(first(installed.out)).toBe(
        '  1  In Claude Code, run /sealkeeper-run to earn your first verified tasks',
      );
      expect(installed.out).not.toContain(INSTALL_COMMAND);
    });

    describe('the pinned list in a styled terminal of a known size', () => {
      const ESC = String.fromCharCode(27);
      // Every escape sequence taken out, the colours and the cursor moves.
      const bare = (text: string) =>
        // biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point
        text.replace(/\u001b(?:\[[0-9;]*[A-Za-z]|7|8)/g, '');
      // The cursor moves kept, the colours taken out.
      const moves = (text: string) => stripStyle(text);

      beforeEach(() => {
        vi.stubEnv('FORCE_COLOR', '1');
        // Wide, so no result is cut short.
        Object.defineProperty(process.stderr, 'columns', {
          value: 200,
          configurable: true,
        });
        Object.defineProperty(process.stderr, 'rows', {
          value: 40,
          configurable: true,
        });
      });

      afterEach(() => {
        delete (process.stderr as { columns?: number }).columns;
        delete (process.stderr as { rows?: number }).rows;
      });

      it('redraws each step as it starts and finishes, clears every question and leaves the summary under the list', async () => {
        await withClaudeCode();
        world.stdin = answering('');
        const result = await run(world, 'init', '--name', 'scout');
        expect(result.code).toBe(0);
        const all = moves(result.all);
        // The list under the wordmark, every step to do, then the empty
        // line the area starts after.
        expect(bare(result.err)).toContain(
          [
            `  ${SETUP_TITLE} · 6 steps`,
            '',
            '    ○ 1  Key',
            '    ○ 2  Sign in',
            '    ○ 3  Hooks',
            '    ○ 4  Skill and slash commands',
            '    ○ 5  Game                      on / off',
            '    ○ 6  Routine                   daily time / not installed',
            '',
          ].join('\n'),
        );
        // The key step starts first, seven rows up, the empty line and the
        // six steps, and ends with the key file.
        expect(all).toContain(
          `${ESC}7${ESC}[7A\r${ESC}[2K    ◐ 1  ${'Key'.padEnd(26)}generating…${ESC}8`,
        );
        expect(all).toContain(
          `${ESC}7${ESC}[7A\r${ESC}[2K    ● 1  ${'Key'.padEnd(26)}${paths(home).key}${ESC}8`,
        );
        expect(all).toContain(
          `\r${ESC}[2K    ● 2  ${'Sign in'.padEnd(26)}alice${ESC}8`,
        );
        expect(all).toContain(
          `\r${ESC}[2K    ● 3  ${'Hooks'.padEnd(26)}${join(claudeDir(), 'settings.json')}${ESC}8`,
        );
        expect(all).toContain(
          `\r${ESC}[2K    ● 4  ${'Skill and slash commands'.padEnd(26)}${join(home, 'claude', 'commands')}${ESC}8`,
        );
        expect(all).toContain(
          `${ESC}7${ESC}[3A\r${ESC}[2K    ● 5  ${'Game'.padEnd(26)}on${ESC}8`,
        );
        expect(all).toContain(
          `${ESC}7${ESC}[2A\r${ESC}[2K    ● 6  ${'Routine'.padEnd(26)}not installed${ESC}8`,
        );
        // Each answer clears the area, the question row and what came
        // before it. The hooks question is one row after the Claude Code
        // heading and the intro, the empty line before them included.
        expect(all).toContain(`  ${HOOKS_QUESTION}\r${ESC}[4A${ESC}[0J`);
        // The summary comes after the last clear and the last redraw, and
        // is never cleared.
        const last = Math.max(
          all.lastIndexOf(`${ESC}[0J`),
          all.lastIndexOf(`${ESC}8`),
        );
        expect(last).toBeGreaterThan(0);
        expect(all.indexOf('✓ Registered alice/scout')).toBeGreaterThan(last);
        // Why no routine was offered stays on the screen above the summary.
        const why = all.indexOf(
          'neither claude nor openclaw was found on PATH',
        );
        expect(why).toBeGreaterThan(last);
        expect(all.indexOf(ROUTINE_NOT_INSTALLED)).toBeGreaterThan(why);
        expect(all.slice(last + 2)).not.toContain(`${ESC}7`);
        expect(all.slice(last + 2)).not.toContain(`${ESC}[0J`);
        expect(bare(all.slice(last))).toContain(
          [
            '',
            '  ✓ Registered alice/scout',
            '    Profile  https://sealkeeper.run/agents/alice/scout',
            '    Game  on, stop playing with sealkeeper config game off',
            `    Card  ${paths(home).card}`,
            '    Nudge  off, sealkeeper config nudge on turns it on',
            '',
            '  What leaves this machine',
          ].join('\n'),
        );
      });

      it('stops counting once init ends, so the next run prints plainly', async () => {
        await withClaudeCode();
        world.stdin = answering('');
        expect((await run(world, 'init', '--name', 'scout')).code).toBe(0);
        vi.stubEnv('FORCE_COLOR', '');
        world = newWorld();
        world.stdin = answering('');
        const again = await run(world, 'init');
        expect(again.code).toBe(0);
        expect(again.all).not.toContain(ESC);
        expect(again.err).toContain(`    ● 2  ${'Sign in'.padEnd(26)}alice\n`);
      });

      it('redraws the game step of a repeat run and prints why there is no routine under the list', async () => {
        await withClaudeCode();
        world.stdin = answering('');
        expect((await run(world, 'init', '--name', 'scout')).code).toBe(0);
        world = newWorld();
        world.stdin = answering('');
        const result = await run(world, 'init');
        expect(result.code).toBe(0);
        const all = moves(result.all);
        // The game step is redrawn as done after the routine step.
        const game = all.indexOf(`${ESC}7${ESC}[3A\r${ESC}[2K    ● 5  Game`);
        expect(game).toBeGreaterThan(all.indexOf('● 6  Routine'));
        const last = Math.max(
          all.lastIndexOf(`${ESC}[0J`),
          all.lastIndexOf(`${ESC}8`),
        );
        expect(last).toBeGreaterThan(game);
        const why = all.indexOf(
          'neither claude nor openclaw was found on PATH',
        );
        expect(why).toBeGreaterThan(last);
        expect(all.indexOf(ROUTINE_NOT_INSTALLED)).toBeGreaterThan(why);
        expect(all.indexOf('✓ Already set up as alice/scout')).toBeGreaterThan(
          all.indexOf(ROUTINE_NOT_INSTALLED),
        );
      });

      it('leaves the list alone and prints under it without a terminal width', async () => {
        delete (process.stderr as { columns?: number }).columns;
        await withClaudeCode();
        world.stdin = answering('');
        const result = await run(world, 'init', '--name', 'scout');
        expect(result.code).toBe(0);
        expect(result.all).not.toContain(`${ESC}7`);
        expect(result.all).not.toContain(`${ESC}[0J`);
      });
    });

    describe('untrusted text', () => {
      const ESC = String.fromCharCode(27);
      // A login with a colour code, an OSC 52 clipboard write and a bidi
      // override, and a pairing code with a cursor move, as a hostile API
      // could send them.
      const LOGIN = `evil${ESC}[31m${ESC}]52;c;aGk=\u0007\u202eyx`;
      const LOGIN_SHOWN = 'evil\\u001b[31m\\u001b]52;c;aGk=\\u0007\\u202eyx';
      const CODE = `AB${ESC}[2J12`;
      const CODE_SHOWN = 'AB\\u001b[2J12';

      function hostile(): void {
        world.pairingCode = CODE;
        world.api = (payload) => {
          const reply = created(payload);
          return {
            ...reply,
            body: {
              ...(reply.body as Record<string, unknown>),
              operator: { login: LOGIN },
            },
          };
        };
      }

      // Every ESC written is the start of one of our colour codes.
      function onlyOurCodes(text: string): void {
        const escs = text.split(ESC).length - 1;
        const codes = text.match(new RegExp(`${ESC}\\[[0-9;]*m`, 'g')) ?? [];
        expect(escs).toBe(codes.length);
        expect(text).not.toContain('\u202e');
        expect(text).not.toContain('\u0007');
      }

      it('escapes a hostile login and pairing code in plain form', async () => {
        hostile();
        const result = await run(world, 'init', '--name', 'scout');
        expect(result.code).toBe(0);
        expect(result.all).not.toContain(ESC);
        expect(result.out).toContain(`  ✓ Signed in as ${LOGIN_SHOWN}\n`);
        expect(result.out).toContain(`  ✓ Registered ${LOGIN_SHOWN}/scout\n`);
        expect(result.err).toContain(`and approve code ${CODE_SHOWN}\n`);
        onlyOurCodes(result.all);
      });

      it('escapes a hostile login and pairing code inside styled lines', async () => {
        vi.stubEnv('FORCE_COLOR', '1');
        hostile();
        const result = await run(world, 'init', '--name', 'scout');
        expect(result.code).toBe(0);
        expect(result.all).toContain(`${ESC}[1m${LOGIN_SHOWN}${ESC}[22m`);
        expect(stripStyle(result.out)).toContain(
          `  ✓ Signed in as ${LOGIN_SHOWN}\n`,
        );
        expect(stripStyle(result.err)).toContain(
          `and approve code ${CODE_SHOWN}\n`,
        );
        onlyOurCodes(result.all);
      });

      it('escapes a hostile login from the config file on a repeat run', async () => {
        vi.stubEnv('FORCE_COLOR', '1');
        expect((await run(world, 'init', '--name', 'scout')).code).toBe(0);
        const config = await readConfig(paths(home));
        if (config === null) throw new Error('no config');
        // A config from before slugs, with the login alone.
        const { operatorSlug: _, ...older } = config;
        await writeConfig({ ...older, operatorLogin: LOGIN }, paths(home));
        world = newWorld();
        const result = await run(world, 'init');
        expect(result.code).toBe(0);
        expect(stripStyle(result.out)).toContain(
          `  ✓ Already set up as ${LOGIN_SHOWN}/scout\n`,
        );
        expect(stripStyle(result.out)).toContain(
          `https://sealkeeper.run/agents/${LOGIN_SHOWN}`,
        );
        onlyOurCodes(result.all);
      });
    });

    it('prints paths under the home directory with a tilde', () => {
      expect(tildePath('/Users/c/.claude/settings.json', '/Users/c')).toBe(
        '~/.claude/settings.json',
      );
      expect(tildePath('/Users/c', '/Users/c')).toBe('~');
      expect(tildePath('/Users/cx/a', '/Users/c')).toBe('/Users/cx/a');
      expect(tildePath('/tmp/a', '')).toBe('/tmp/a');
    });
  });
});
