// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import { execFile, spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  fchmodSync,
  mkdirSync,
  openSync,
  realpathSync,
  writeSync,
} from 'node:fs';
import { access, constants, realpath, stat } from 'node:fs/promises';
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  relative,
  sep,
} from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { ScheduledAgent } from './config.js';
import { versionInOutput } from './fingerprint-content.js';

// The agent of a routine run. The routine puts one question to one agent and
// takes its answer back as text, a task's spec to solve or a submission to
// judge, see routine-prompt.ts. The agent has no tools and its prompt attaches
// no file (claudeEnv here, asData there), so whatever a spec written by
// another operator says, it can run nothing, read nothing and write nothing.
// The CLI writes and submits the text it answers.
//
// AgentRuntime is that one question, the one seam every runtime fills. It holds
// no routine rules, the API decides every step (routine-run.ts). For Claude
// Code it is claude -p with the question on stdin, no tools and stream-json
// output, so the run can count tokens as they are reported and stop the agent
// at the token cap or the wall clock, whichever comes first. None of the
// operator's own Claude Code settings apply, see claudeArgs. OpenClaw is in
// routine-openclaw.ts and Mastra, which runs in the operator's own process, in
// routine-mastra.ts.

// One question. timeoutMs and tokenCap are what the run has left.
export type AgentQuestion = {
  prompt: string;
  timeoutMs: number;
  tokenCap: number;
};

// The runtimes a routine run can put its questions to, by the name its run
// line keeps. The CLI's own job starts one of SCHEDULED_AGENTS (config.ts),
// and a Mastra routine runs in the operator's own process.
export type RoutineRuntimeName = ScheduledAgent | 'mastra';

export type AgentRuntime = {
  name: RoutineRuntimeName;
  ask(question: AgentQuestion): Promise<AgentResult>;
};

// Claude Code as a routine runtime, claude -p at command with claudeArgs,
// started in cwd, an empty folder outside the CLI home. Every question of
// a run goes to the one transcript, when there is one.
export function claudeCodeRuntime(o: {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  spawner?: Spawner;
  transcript?: Transcript | null;
}): AgentRuntime {
  return {
    name: 'claude-code',
    ask: (question) =>
      runAgent(
        {
          command: o.command,
          args: claudeArgs(),
          input: question.prompt,
          cwd: o.cwd,
          env: claudeEnv(o.env),
          timeoutMs: question.timeoutMs,
          tokenCap: question.tokenCap,
          transcript: o.transcript ?? null,
          reader: new UsageCounter(),
        },
        o.spawner ?? spawnAgent,
      ),
  };
}

export type AgentSpec = {
  command: string;
  args: string[];
  input: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  tokenCap: number;
  // Where the agent's output goes as received. Never printed.
  transcript?: Transcript | null;
  // Reads what the agent prints on stdout. Claude Code's stream-json when
  // not given.
  reader?: StdoutReader;
};

// What a runtime reads from the agent's stdout, the answer, the tokens and
// the cost it reported, the tokens split into in and out, the model it
// named, whether it says it ran out of time, and a problem that fails the
// run. end is called once, with the exit code.
export type StdoutReader = {
  write(chunk: string): void;
  end(code: number | null): void;
  readonly tokens: number | null;
  readonly split?: TokenSplit | null;
  readonly costUsd: number | null;
  readonly text: string | null;
  readonly model?: string | null;
  readonly timedOut?: boolean;
  readonly problem?: AgentProblem;
};

// Why an agent that ran gave no usable answer, in one line that holds no spec,
// answer or credential. auth is a provider credential missing or refused, tools
// a tool call the routine never allows, model a model that is not set or that
// OpenClaw or its provider did not find, failed anything else.
export type AgentProblem = {
  kind: 'auth' | 'tools' | 'model' | 'failed';
  reason: string;
};

// The tokens of one answer, in and out, as the runtime reported them, for the
// answer's usage event. Each runtime says which of its fields it maps to which.
export type TokenSplit = { tokensIn: number; tokensOut: number };

export type AgentResult = {
  // The agent's answer, the text of its result, null when it gave none.
  text: string | null;
  // null when the agent was stopped or never started.
  exitCode: number | null;
  // What stopped the agent, a limit of the run or, for a Mastra routine, the
  // caller's signal.
  stoppedFor: 'minutesPerRun' | 'tokensPerRun' | 'caller' | null;
  // Input, output and cache write tokens as the agent reported them. Cache
  // reads are not counted. null when it reported none.
  tokens: number | null;
  // tokens in and out, absent when the runtime did not report both.
  split?: TokenSplit;
  costUsd: number | null;
  // The model id the runtime reported for the answer, as it came, when it
  // reported one. The routine records it for the fingerprint source and sync
  // declares it.
  model?: string;
  // Why it could not start.
  error?: string;
  // Why it ran but gave no usable answer, which fails the run.
  problem?: AgentProblem;
};

// The parts of a child process the run uses, so tests can pass their own.
export type AgentProcess = {
  stdout: NodeJS.ReadableStream | null;
  stdin: NodeJS.WritableStream | null;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: 'close', listener: (code: number | null) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
};

export type Spawner = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
) => AgentProcess;

export const spawnAgent: Spawner = (command, args, options) => {
  const call = spawnCall(command, args);
  return spawn(call.file, call.args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsVerbatimArguments: call.verbatim,
  });
};

// How to start command with args. Node starts a .cmd or .bat file on
// Windows only through cmd.exe, which parses the line again, so there it
// goes through cmd.exe /d /s /c with every part quoted for both cmd.exe and
// the program, as cross-spawn does. An npm .cmd shim passes its arguments
// through cmd.exe once more, so they are escaped twice. Anything else is
// started directly.
export function spawnCall(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  comspec: string | undefined = process.env.ComSpec ?? process.env.COMSPEC,
): { file: string; args: string[]; verbatim: boolean } {
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(command)) {
    return { file: command, args, verbatim: false };
  }
  const line = [
    escapeCmdCommand(command),
    ...args.map((arg) => escapeCmdArgument(arg, true)),
  ].join(' ');
  return {
    file: comspec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${line}"`],
    verbatim: true,
  };
}

// Short, so a slow or hung program never holds up a run.
const VERSION_TIMEOUT_MS = 5_000;

// What the program prints for --version, at most this much, is read.
const VERSION_MAX_BYTES = 64 * 1024;

// The version that command prints for --version, run directly with no shell,
// as spawnCall starts it. For a wrapper script, whose path names no version.
// null when it cannot be started, fails, prints no version or takes longer
// than VERSION_TIMEOUT_MS. Never throws.
export function versionByRunning(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), VERSION_TIMEOUT_MS + 1_000);
    const done = (version: string | null) => {
      clearTimeout(timer);
      resolve(version);
    };
    try {
      const call = spawnCall(command, ['--version']);
      execFile(
        call.file,
        call.args,
        {
          env,
          timeout: VERSION_TIMEOUT_MS,
          maxBuffer: VERSION_MAX_BYTES,
          windowsHide: true,
          windowsVerbatimArguments: call.verbatim,
        },
        (error, stdout) => done(error ? null : versionInOutput(String(stdout))),
      );
    } catch {
      done(null);
    }
  });
}

const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

// The program path, with cmd.exe's special characters escaped.
export function escapeCmdCommand(command: string): string {
  return command.replace(CMD_META, '^$1');
}

// One argument, quoted for the program's own parser (backslashes before a
// quote doubled, the quote escaped), then with cmd.exe's special characters
// escaped, twice for a .cmd shim.
export function escapeCmdArgument(arg: string, twice: boolean): string {
  let out = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1');
  out = `"${out}"`.replace(CMD_META, '^$1');
  return twice ? out.replace(CMD_META, '^$1') : out;
}

// After a stop, how long the agent gets before it is killed outright.
const KILL_GRACE_MS = 10_000;

export function runAgent(
  spec: AgentSpec,
  spawner: Spawner = spawnAgent,
): Promise<AgentResult> {
  return new Promise((resolve) => {
    let child: AgentProcess;
    try {
      child = spawner(spec.command, spec.args, {
        cwd: spec.cwd,
        env: spec.env,
      });
    } catch (error) {
      resolve(notStarted((error as Error).message));
      return;
    }
    const reader: StdoutReader = spec.reader ?? new UsageCounter();
    const transcript = spec.transcript ?? null;
    let stoppedFor: AgentResult['stoppedFor'] = null;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    const stop = (reason: NonNullable<AgentResult['stoppedFor']>) => {
      if (stoppedFor !== null) return;
      stoppedFor = reason;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
      killTimer.unref?.();
    };
    const clock = setTimeout(() => stop('minutesPerRun'), spec.timeoutMs);

    // A character whose bytes come in two chunks is decoded whole, so a
    // long answer is never cut inside one.
    const decoder = new StringDecoder('utf8');
    child.stdout?.on('data', (chunk: Buffer | string) => {
      transcript?.write(chunk);
      reader.write(typeof chunk === 'string' ? chunk : decoder.write(chunk));
      if (reader.tokens !== null && reader.tokens > spec.tokenCap) {
        stop('tokensPerRun');
      }
    });

    const finish = (result: AgentResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(clock);
      if (killTimer) clearTimeout(killTimer);
      resolve(result);
    };
    child.on('error', (error) => finish(notStarted(error.message)));
    child.on('close', (code) => {
      const rest = decoder.end();
      if (rest !== '') reader.write(rest);
      reader.end(code);
      // An agent that says it ran out of time stopped at the wall clock,
      // the same as one this run stopped.
      const stopped = stoppedFor ?? (reader.timedOut ? 'minutesPerRun' : null);
      const problem = stopped === null ? reader.problem : undefined;
      finish({
        text: stopped === null && code === 0 ? reader.text : null,
        exitCode: stopped === null ? code : null,
        stoppedFor: stopped,
        tokens: reader.tokens,
        ...(reader.split ? { split: reader.split } : {}),
        costUsd: reader.costUsd,
        ...(typeof reader.model === 'string' ? { model: reader.model } : {}),
        ...(problem === undefined ? {} : { problem }),
      });
    });
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(spec.input);
  });
}

// The size a transcript is cut at, the cut line included.
export const TRANSCRIPT_CAP_BYTES = 8 * 1024 * 1024;

// The last line of a transcript that was cut, one JSON object like the
// lines before it.
export const TRANSCRIPT_CUT_LINE = JSON.stringify({
  type: 'sealkeeper',
  note: 'The transcript was cut at 8 MB. The rest of the run is not in it.',
});

// The last run's stream-json, every question of it, written as it arrives to a
// file of mode 600 that each run replaces. Once the next chunk would pass the
// cap, it writes that chunk up to its last whole line that fits and the cut
// line, then nothing more. A file that cannot be opened or written leaves the
// run without a transcript, never stops it.
export class Transcript {
  private fd: number | null;
  private written = 0;
  private lastByte = 10;

  private constructor(
    fd: number,
    private readonly cap: number,
  ) {
    this.fd = fd;
  }

  static open(
    path: string,
    cap: number = TRANSCRIPT_CAP_BYTES,
  ): Transcript | null {
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const fd = openSync(path, 'w', 0o600);
      // A file left by an earlier run keeps its mode through the truncate.
      fchmodSync(fd, 0o600);
      return new Transcript(fd, cap);
    } catch {
      return null;
    }
  }

  write(chunk: Buffer | string): void {
    if (this.fd === null) return;
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    const room = this.cap - this.written - TRANSCRIPT_CUT_LINE.length - 2;
    try {
      if (bytes.length <= room) {
        this.put(bytes);
        return;
      }
      const end = bytes.subarray(0, Math.max(0, room)).lastIndexOf(10);
      if (end >= 0) this.put(bytes.subarray(0, end + 1));
      this.put(
        Buffer.from(
          `${this.lastByte === 10 ? '' : '\n'}${TRANSCRIPT_CUT_LINE}\n`,
        ),
      );
    } catch {
      // Nothing more is kept.
    }
    this.close();
  }

  close(): void {
    if (this.fd === null) return;
    try {
      closeSync(this.fd);
    } catch {
      // Closed already.
    }
    this.fd = null;
  }

  private put(bytes: Buffer): void {
    if (this.fd === null || bytes.length === 0) return;
    writeSync(this.fd, bytes);
    this.written += bytes.length;
    this.lastByte = bytes[bytes.length - 1] ?? this.lastByte;
  }
}

const notStarted = (error: string): AgentResult => ({
  text: null,
  exitCode: null,
  stoppedFor: null,
  tokens: null,
  costUsd: null,
  error,
});

type Usage = {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
};

// Reads Claude Code's stream-json lines. The system init line names the
// model, each assistant message reports its usage, once per message id, and
// the result line has the answer, the total cost and the final usage, which
// wins when present. A result line that says it is an error gives no
// answer. The split counts as tokens the total counts, in is input_tokens
// plus cache_creation_input_tokens, out is output_tokens, and cache reads
// are in neither. It is known only from usage that reports both
// input_tokens and output_tokens as numbers.
export class UsageCounter implements StdoutReader {
  private readonly seen = new Map<string, number>();
  private readonly seenSplit = new Map<string, TokenSplit>();
  private buffer = '';
  private final: number | null = null;
  private finalSplit: TokenSplit | null = null;
  costUsd: number | null = null;
  text: string | null = null;
  model: string | null = null;

  get tokens(): number | null {
    if (this.final !== null) return this.final;
    if (this.seen.size === 0) return null;
    let sum = 0;
    for (const n of this.seen.values()) sum += n;
    return sum;
  }

  get split(): TokenSplit | null {
    if (this.finalSplit !== null) return this.finalSplit;
    if (this.seenSplit.size === 0) return null;
    const sum = { tokensIn: 0, tokensOut: 0 };
    for (const s of this.seenSplit.values()) {
      sum.tokensIn += s.tokensIn;
      sum.tokensOut += s.tokensOut;
    }
    return sum;
  }

  // A chunk of stdout, read a whole line at a time.
  write(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf('\n');
    while (newline !== -1) {
      this.read(this.buffer.slice(0, newline));
      this.buffer = this.buffer.slice(newline + 1);
      newline = this.buffer.indexOf('\n');
    }
  }

  end(): void {
    if (this.buffer !== '') this.read(this.buffer);
    this.buffer = '';
  }

  read(line: string): void {
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof json !== 'object' || json === null) return;
    const event = json as {
      type?: unknown;
      subtype?: unknown;
      model?: unknown;
      message?: { id?: unknown; usage?: Usage };
      usage?: Usage;
      total_cost_usd?: unknown;
      result?: unknown;
      is_error?: unknown;
    };
    if (
      event.type === 'system' &&
      event.subtype === 'init' &&
      typeof event.model === 'string'
    ) {
      this.model = event.model;
    }
    if (event.type === 'assistant' && event.message?.usage) {
      const id =
        typeof event.message.id === 'string'
          ? event.message.id
          : `n${this.seen.size}`;
      this.seen.set(id, count(event.message.usage));
      const split = splitOf(event.message.usage);
      if (split !== null) this.seenSplit.set(id, split);
    }
    if (event.type === 'result') {
      if (event.usage) {
        this.final = count(event.usage);
        this.finalSplit = splitOf(event.usage);
      }
      if (typeof event.total_cost_usd === 'number') {
        this.costUsd = event.total_cost_usd;
      }
      if (typeof event.result === 'string' && event.is_error !== true) {
        this.text = event.result;
      }
    }
  }
}

const count = (usage: Usage): number =>
  num(usage.input_tokens) +
  num(usage.output_tokens) +
  num(usage.cache_creation_input_tokens);

// in and out of one usage, as UsageCounter says, or null unless it
// reports input_tokens and output_tokens.
function splitOf(usage: Usage): TokenSplit | null {
  if (!isCount(usage.input_tokens) || !isCount(usage.output_tokens)) {
    return null;
  }
  return {
    tokensIn: usage.input_tokens + num(usage.cache_creation_input_tokens),
    tokensOut: usage.output_tokens,
  };
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

const num = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0;

// The claude arguments. The question goes on stdin.
//
// --tools with an empty list leaves Claude no tool at all, no Bash, no
// Read, no Write and no web, so the answer can only be text, and a spec
// that asks it to run a command, read a file or open a URL has nothing to
// do it with. The CLI takes the text from the result line and submits it.
// The operator's own Claude Code settings never apply to an unattended
// run. --setting-sources with an empty list loads no user, project or
// local settings file, so no permission rule, hook or tool from them.
// --strict-mcp-config with no --mcp-config starts no MCP server. --tools
// takes a list, so it goes last. routine-smoke.test.ts checks this against
// a real claude.
export function claudeArgs(): string[] {
  return [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--setting-sources',
    '',
    '--strict-mcp-config',
    '--tools',
    '',
  ];
}

// The environment claude -p starts with, env and one variable more. With it
// Claude Code attaches no file for an @ followed by a path in the prompt.
// That attaching is no tool call, so --tools '' does not stop it.
export function claudeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, CLAUDE_CODE_DISABLE_FILE_MENTIONS: '1' };
}

// The absolute path of a program on PATH, or null. Checked on disk, never
// by running anything.
export async function findOnPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  const dirs = (env.PATH ?? env.Path ?? '')
    .split(platform === 'win32' ? ';' : delimiter)
    .filter((dir) => dir.length > 0);
  const names =
    platform === 'win32' ? [`${name}.exe`, `${name}.cmd`, name] : [name];
  for (const dir of dirs) {
    for (const candidate of names) {
      const path = join(dir, candidate);
      if (await runnable(path, platform)) return path;
    }
  }
  return null;
}

// Whether path is a file this user may run. Windows has no execute bit.
// A folder passes the execute check, so it must be a file first, else a
// folder named claude, such as the native installer's ~/.local/share/claude,
// would be stored as the agent and every run would fail to start it.
export async function runnable(
  path: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// A project's own programs, which the daily job never runs. npx puts its
// cache's node_modules/.bin first on PATH, then node_modules/.bin of the
// current folder and of every folder above it. So a dependency of a cloned
// project could ship a bin named claude or openclaw, or node, which both
// launchers start through #!/usr/bin/env node, and an unattended job would run
// it every day. cwd is the folder the setup runs in, null in a run, which runs
// in the job's own folder. home is the user's home folder.
export type ProjectWhere = { cwd: string | null; home: string };

// A run, in the job's own folder, where no folder is the setup's project.
export const RUN_WHERE: ProjectWhere = { cwd: null, home: '' };

// Whether child is parent or inside it.
function inside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

// path as written and as the file system resolves it, so a symlink in a
// folder name compares either way.
function bothForms(path: string): string[] {
  try {
    const real = realpathSync(path);
    return real === path ? [path] : [path, real];
  } catch {
    return [path];
  }
}

const PACKAGE_FOLDERS = new Set(['node_modules', '_npx']);

// What makes the setup's folder a project, a package or a clone.
const PROJECT_MARKS = ['package.json', '.git'];

// The setup's folder as a project, in both forms, or none. It is one when
// it holds a package.json or a .git, so a setup from a tool or system
// folder, such as ~/.local, /opt or /usr, keeps the global folders in it.
// npx's own folders are node_modules and _npx, which the job drops from
// any folder. The home folder and the folders above it hold every global
// install, so a setup from there drops none of them, even with a .git.
function projectFolders(where: ProjectWhere): string[] {
  const folder = where.cwd;
  if (folder === null) return [];
  const cwds = bothForms(folder);
  const homes = bothForms(where.home);
  if (cwds.some((cwd) => homes.some((home) => inside(home, cwd)))) return [];
  return PROJECT_MARKS.some((mark) => existsSync(join(folder, mark)))
    ? cwds
    : [];
}

// Whether the job drops dir from its PATH. A relative entry, which reads
// from whatever folder the job is in, an entry inside a node_modules or an
// _npx folder, and an entry inside the setup's folder when it is a project,
// given as projects.
function dropped(dir: string, projects: string[]): boolean {
  if (!isAbsolute(dir)) return true;
  if (dir.split(/[\\/]+/).some((part) => PACKAGE_FOLDERS.has(part))) {
    return true;
  }
  return projects.some((project) => inside(dir, project));
}

// PATH for the daily job and the agent it starts, the install time PATH
// without the entries it drops, in the same order.
export function jobPath(
  path: string,
  where: ProjectWhere,
  platform: NodeJS.Platform = process.platform,
): string {
  const separator = platform === 'win32' ? ';' : delimiter;
  const projects = projectFolders(where);
  return path
    .split(separator)
    .filter((dir) => dir.length > 0 && !dropped(dir, projects))
    .join(separator);
}

// Whether command is a project's own program. The folder it was found in
// is checked as a PATH entry, then the file it resolves to, so a link from
// a global folder into a project counts as the project. The file counts
// when it is inside the setup's folder when that is a project, see
// projectFolders, inside an _npx folder, or inside
// the node_modules of the setup's folder or a folder above it, where npx
// looks. A global npm install resolves into a node_modules elsewhere, such
// as /opt/homebrew/lib/node_modules, and is allowed. A file that is not
// there runs nothing, and a run says it is gone.
export async function projectProgram(
  command: string,
  where: ProjectWhere,
): Promise<boolean> {
  const projects = projectFolders(where);
  if (dropped(dirname(command), projects)) return true;
  let real = command;
  try {
    real = await realpath(command);
  } catch {
    // Not there.
  }
  if (real.split(/[\\/]+/).includes('_npx')) return true;
  if (projects.some((project) => inside(real, project))) return true;
  return inSetupModules(real, where);
}

// Whether path is inside the node_modules of the setup's folder or of a
// folder above it, where npx looks for a program before the global ones.
function inSetupModules(path: string, where: ProjectWhere): boolean {
  if (where.cwd === null) return false;
  const cwds = bothForms(where.cwd);
  for (let dir = dirname(path); dirname(dir) !== dir; dir = dirname(dir)) {
    if (
      basename(dir) === 'node_modules' &&
      cwds.some((cwd) => inside(cwd, dirname(dir)))
    ) {
      return true;
    }
  }
  return false;
}

// The folder npx runs from for a setup in where.cwd, the nearest folder at
// or above it that holds a package.json, a .git or a node_modules, or null
// when there is none. npx puts the node_modules/.bin of that folder and of
// every folder above it first on PATH. The home folder and the folders above
// it hold every global install, see projectFolders, so they are never one.
export function npxFolder(where: ProjectWhere): string | null {
  if (where.cwd === null) return null;
  const homes = bothForms(where.home);
  for (let dir = where.cwd; ; dir = dirname(dir)) {
    if (bothForms(dir).some((d) => homes.some((home) => inside(home, d)))) {
      return null;
    }
    if (NPX_MARKS.some((mark) => existsSync(join(dir, mark)))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

const NPX_MARKS = [...PROJECT_MARKS, 'node_modules'];

// Whether node, the binary a Claude Code hook runs, is a project's own. It is
// checked as projectProgram checks a program, from the folder npx runs from,
// see npxFolder, and it counts too when it resolves to a file anywhere inside
// that folder, as a link in node_modules/.bin to a binary the project holds
// does.
export async function projectNode(
  node: string,
  where: ProjectWhere,
): Promise<boolean> {
  const folder = npxFolder(where);
  if (folder === null) return projectProgram(node, where);
  if (await projectProgram(node, { cwd: folder, home: where.home })) {
    return true;
  }
  let real = node;
  try {
    real = await realpath(node);
  } catch {
    // Not there.
  }
  return bothForms(folder).some((dir) => inside(real, dir));
}

// Whether script, the file of this CLI that a Claude Code hook runs, is a
// project's own copy, one npx found in the node_modules of the setup's
// folder or of a folder above it. script is the path node was given, such as
// a node_modules/.bin link, and it counts as written or as the file system
// resolves it. A global install and npx's own cache are elsewhere and
// allowed. A copy built in the setup's folder and run by its path is allowed
// too, since only a person who runs that file starts it.
export async function projectScript(
  script: string,
  where: ProjectWhere,
): Promise<boolean> {
  if (inSetupModules(script, where)) return true;
  try {
    return inSetupModules(await realpath(script), where);
  } catch {
    return false;
  }
}
