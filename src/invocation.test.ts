// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agentCli,
  BARE_INVOCATION,
  cli,
  detectAgentInvocation,
  detectInvocation,
  printedInvocation,
  resetInvocation,
  startedFromProjectBin,
  startedInstalled,
} from './invocation.js';

describe('printed invocation', () => {
  let root: string;

  // <root>/<...parts>/sealkeeper/dist/index.js, the way npm lays it out.
  async function script(...parts: string[]): Promise<string> {
    const dir = join(root, ...parts, 'sealkeeper', 'dist');
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'index.js');
    await writeFile(file, '');
    return file;
  }

  // <root>/<...parts>/sealkeeper, a bin symlink to target.
  async function bin(target: string, ...parts: string[]): Promise<string> {
    const dir = join(root, ...parts);
    await mkdir(dir, { recursive: true });
    const link = join(dir, 'sealkeeper');
    await symlink(target, link);
    return link;
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'sealkeeper-invocation-'));
    resetInvocation();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetInvocation();
    await rm(root, { recursive: true, force: true });
  });

  it('started installed for a global bin on a PATH directory', async () => {
    const target = await script('lib', 'node_modules');
    const link = await bin(target, 'bin');
    const PATH = ['/usr/bin', join(root, 'bin')].join(delimiter);
    expect(startedInstalled(link, { PATH })).toBe(true);
  });

  it('did not start installed for the same bin when its directory is not on PATH', async () => {
    const target = await script('lib', 'node_modules');
    const link = await bin(target, 'bin');
    expect(startedInstalled(link, { PATH: '/usr/bin' })).toBe(false);
    expect(startedInstalled(link, {})).toBe(false);
  });

  it('did not start installed for the npx cache bin, even though npx puts it on PATH', async () => {
    const target = await script('.npm', '_npx', 'abc123', 'node_modules');
    const cache = join(root, '.npm', '_npx', 'abc123', 'node_modules', '.bin');
    const link = await bin(
      target,
      '.npm',
      '_npx',
      'abc123',
      'node_modules',
      '.bin',
    );
    expect(
      startedInstalled(link, { PATH: [cache, '/usr/bin'].join(delimiter) }),
    ).toBe(false);
  });

  it('did not start installed for a PATH bin that resolves into the npx cache', async () => {
    const target = await script('.npm', '_npx', 'abc123', 'node_modules');
    const link = await bin(target, 'bin');
    expect(startedInstalled(link, { PATH: join(root, 'bin') })).toBe(false);
  });

  it('did not start installed for a project bin that npm run puts on PATH', async () => {
    const target = await script('app', 'node_modules');
    const link = await bin(target, 'app', 'node_modules', '.bin');
    const PATH = join(root, 'app', 'node_modules', '.bin');
    expect(startedInstalled(link, { PATH })).toBe(false);
    expect(startedFromProjectBin(link)).toBe(true);
  });

  it('did not start installed when node runs the script path directly', async () => {
    const target = await script('lib', 'node_modules');
    const PATH = join(root, 'lib', 'node_modules', 'sealkeeper', 'dist');
    expect(startedInstalled(target, { PATH })).toBe(false);
    expect(startedInstalled(undefined, { PATH })).toBe(false);
    expect(startedInstalled('', { PATH })).toBe(false);
  });

  it('spells a line a person reads as sealkeeper, whatever started the run', () => {
    expect(detectInvocation({})).toBe(BARE_INVOCATION);
    expect(detectInvocation({ SEALKEEPER_INVOCATION: '' })).toBe(
      BARE_INVOCATION,
    );
    expect(cli('sync')).toBe('sealkeeper sync');
  });

  it('spells a line an agent runs as sealkeeper after a global install', async () => {
    const target = await script('lib', 'node_modules');
    const link = await bin(target, 'bin');
    const PATH = join(root, 'bin');
    expect(detectAgentInvocation(link, { PATH }, '/n/node')).toBe(
      BARE_INVOCATION,
    );
  });

  it('spells a line an agent runs as the node and script of this run under npx, never as npx', async () => {
    const target = await script('.npm', '_npx', 'abc123', 'node_modules');
    const cache = join(root, '.npm', '_npx', 'abc123', 'node_modules', '.bin');
    const link = await bin(
      target,
      '.npm',
      '_npx',
      'abc123',
      'node_modules',
      '.bin',
    );
    const invocation = detectAgentInvocation(link, { PATH: cache }, '/n/node');
    expect(invocation).toBe(`"/n/node" "${await realpath(target)}"`);
    expect(invocation).not.toContain('npx ');
  });

  it('takes SEALKEEPER_INVOCATION over anything it finds', async () => {
    const target = await script('lib', 'node_modules');
    const link = await bin(target, 'bin');
    const env = {
      PATH: join(root, 'bin'),
      SEALKEEPER_INVOCATION: ' pnpm dlx sealkeeper ',
    };
    expect(detectInvocation(env)).toBe('pnpm dlx sealkeeper');
    expect(detectAgentInvocation(link, env)).toBe('pnpm dlx sealkeeper');
  });

  it('keeps the quoted node and script invocation a routine run sets, so the submit lines run prints match its rule', () => {
    const invocation =
      '"/usr/local/bin/node" "/Users/alice/.sealkeeper/routine/cli.js"';
    vi.stubEnv('SEALKEEPER_INVOCATION', invocation);
    expect(agentCli('submit 1f0c --file <answer file>')).toBe(
      `${invocation} submit 1f0c --file <answer file>`,
    );
  });

  it('decides once per run and prefixes every command with it', () => {
    vi.stubEnv('SEALKEEPER_INVOCATION', 'sealkeeper');
    expect(cli('sync --yes')).toBe('sealkeeper sync --yes');
    expect(agentCli('run --json')).toBe('sealkeeper run --json');
    vi.stubEnv('SEALKEEPER_INVOCATION', 'pnpm dlx sealkeeper');
    expect(printedInvocation()).toBe('sealkeeper');
    expect(agentCli('run --json')).toBe('sealkeeper run --json');
    resetInvocation();
    expect(cli('status')).toBe('pnpm dlx sealkeeper status');
  });
});
