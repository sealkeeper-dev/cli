// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
// What the in-process adapters (Mastra, OpenClaw) and the routine share.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { EventPayload } from '@sealkeeper/schema';
import { cliInvocation } from './claude-code-settings.js';
import { skillBody } from './claude-code-skill.js';
import { nudgeLines } from './nudge.js';
import { quietly } from './output.js';

const MAX_MS = EventPayload['session.end'].shape.duration_ms.maxValue ?? 0;

// A duration in whole milliseconds within the range the schema accepts.
export function clampMs(ms: number): number {
  return Math.min(Math.max(Math.round(ms), 0), MAX_MS);
}

// How an agent inside a host program runs this CLI, the node binary that
// runs the host and the CLI's script, which sits beside this module in the
// package. It names both by absolute path, so the agent never runs npx,
// which inside a project runs what that project chooses. When this module
// is not in the package, as after a host bundled it into its own output,
// the file beside it is not the CLI, so it is plain sealkeeper. here is
// this module's URL.
export function adapterInvocation(here: string = import.meta.url): string {
  try {
    const script = fileURLToPath(new URL('./index.js', here));
    const pkg = fileURLToPath(new URL('../package.json', here));
    if (JSON.parse(readFileSync(pkg, 'utf8'))?.name === 'sealkeeper') {
      return cliInvocation(process.execPath, script);
    }
  } catch {
    // No package.json there, or not one to read.
  }
  return 'sealkeeper';
}

// The session nudge for an in-process adapter. The short SealKeeper summary
// followed by the sealkeeper skill's body once the operator turned the nudge
// on, else ''. It reads the cached goal only, so it never waits on the network,
// and never rejects.
export async function adapterNudge(): Promise<string> {
  try {
    const run = '`sealkeeper run --json`';
    const summary = await quietly(() => nudgeLines(run));
    if (summary.length === 0) return '';
    return [...summary, '', skillBody(adapterInvocation(), false)].join('\n');
  } catch {
    return '';
  }
}
