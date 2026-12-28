// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { adapterInvocation } from './adapter-core.js';
import { coreLoop } from './claude-code-command.js';
import { skillBody } from './claude-code-skill.js';

// What the slash commands, the skill and the adapters tell an agent to run.
// npx inside a project runs what the project chooses, a committed bin or
// another registry, so none of them tells it to run npx.
describe('how an agent is told to run sealkeeper', () => {
  it('names node and the script of an adapter by absolute path, and no npx', () => {
    const [node, script] = [...adapterInvocation().matchAll(/"([^"]+)"/g)].map(
      (m) => m[1] as string,
    );
    expect(isAbsolute(node as string)).toBe(true);
    expect(isAbsolute(script as string)).toBe(true);
    expect(script).toMatch(/index\.js$/);
    expect(adapterInvocation()).not.toContain('npx');
  });

  it('is plain sealkeeper when the module is not in the package', () => {
    expect(
      adapterInvocation(pathToFileURL(join(tmpdir(), 'app', 'out.js')).href),
    ).toBe('sealkeeper');
  });

  it.each([
    ['the core loop', coreLoop('"/n/node" "/s/index.js"')],
    ['the skill', skillBody('"/n/node" "/s/index.js"', false)],
  ])(
    '%s names npx only where it tells the agent never to run it',
    (_, text) => {
      const lines = text.split('\n').filter((line) => line.includes('npx'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('Never run `npx sealkeeper` yourself');
    },
  );
});
