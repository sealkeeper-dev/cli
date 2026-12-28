// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import { realpathSync } from 'node:fs';
import { basename, delimiter, dirname, resolve } from 'node:path';
import { cliInvocation } from './claude-code-settings.js';

// How printed text spells this CLI. A line a person reads names the installed
// sealkeeper, whatever started this run, since npx inside a project runs what
// that project chooses. A line an agent runs next names sealkeeper too after
// a global install, and otherwise the absolute node and script of this run,
// see cliInvocation in claude-code-settings.ts, so it works with nothing on
// PATH and looks nothing up in the current folder.

export const BARE_INVOCATION = 'sealkeeper';

// The npx cache lives under a directory named _npx.
const NPX_CACHE = /[\\/]_npx[\\/]/;
// A project's own bin directory. npm run and npx put it on PATH, a shell
// does not.
const LOCAL_BIN = /[\\/]node_modules[\\/]\.bin$/;

// Whether this run started from a bin named sealkeeper in a PATH directory,
// the way a global install runs, and not from the npx cache or a project's
// own bin. Decided from argv1 and where it really points, never by spawning
// anything or searching PATH for other copies.
export function startedInstalled(
  argv1: string | undefined = process.argv[1],
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (argv1 === undefined || argv1.length === 0) return false;
  if (basename(argv1) !== BARE_INVOCATION) return false;
  // npx runs its copy through <cache>/node_modules/.bin/sealkeeper and puts
  // that directory on PATH for the run only.
  const script = realOrNull(argv1) ?? argv1;
  if (NPX_CACHE.test(argv1) || NPX_CACHE.test(script)) return false;
  if (startedFromProjectBin(argv1)) return false;
  const dir = resolve(dirname(argv1));
  return (env.PATH ?? '')
    .split(delimiter)
    .filter((entry) => entry.length > 0)
    .some((entry) => resolve(entry) === dir);
}

// Whether this run started from a project's own bin, as npx does in a
// project that has this package as a dependency.
export function startedFromProjectBin(
  argv1: string | undefined = process.argv[1],
): boolean {
  if (argv1 === undefined || argv1.length === 0) return false;
  return LOCAL_BIN.test(resolve(dirname(argv1)));
}

// The spelling for a line a person reads. SEALKEEPER_INVOCATION overrides it
// when set.
export function detectInvocation(env: NodeJS.ProcessEnv = process.env): string {
  return env.SEALKEEPER_INVOCATION?.trim() || BARE_INVOCATION;
}

// The spelling for a line an agent runs. SEALKEEPER_INVOCATION overrides it
// when set.
export function detectAgentInvocation(
  argv1: string | undefined = process.argv[1],
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
): string {
  const override = env.SEALKEEPER_INVOCATION?.trim();
  if (override) return override;
  return startedInstalled(argv1, env)
    ? BARE_INVOCATION
    : cliInvocation(execPath, argv1);
}

let decided: string | undefined;
let decidedForAgent: string | undefined;

// The invocation for this run, decided once.
export function printedInvocation(): string {
  decided ??= detectInvocation();
  return decided;
}

// A full command for a line a person reads. cli('sync --yes') gives
// sealkeeper sync --yes.
export function cli(args: string): string {
  return `${printedInvocation()} ${args}`;
}

// A full command for a line an agent runs, decided once per run.
export function agentCli(args: string): string {
  decidedForAgent ??= detectAgentInvocation();
  return `${decidedForAgent} ${args}`;
}

// For tests, so the next call decides again.
export function resetInvocation(): void {
  decided = undefined;
  decidedForAgent = undefined;
}

function realOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}
