// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import { parseListedHandle } from '@sealkeeper/schema';
import type { Command } from 'commander';
import { stdout, wantsJson } from '../output.js';
import { DeclareAnswer } from '../responses.js';
import { listedHandleInvalid } from './init.js';
import { ownerCall, type WatchDeps } from './watch.js';

// fetch stands in for the API, so tests can drive it.
export type DeclareDeps = Pick<WatchDeps, 'fetch'>;

// Exit codes, as check has them. 0 the API took the declaration, 2 the
// command could not run (no operator key, a bad handle, an answer the API
// refused, the network).
const EXIT_ERROR = 2;

// The line declare prints, how many recorded changes the declaration
// confirmed and when it ends.
export function declaredLine(handle: string, answer: DeclareAnswer): string {
  const changes = answer.confirmed === 1 ? 'change' : 'changes';
  return `confirmed ${answer.confirmed} recorded ${changes} on ${handle} as yours, the declaration is open until ${answer.openUntil}`;
}

// sealkeeper declare <domain>/<name>. One request with the operator key of
// login or SEALKEEPER_API_KEY, never the agent key, and an empty body.
export function register(parent: Command, deps: DeclareDeps = {}): Command {
  return parent
    .command('declare <handle>')
    .description(
      'Confirm that the changes recorded on one of your listings, such as a new pay-to wallet or a changed MCP tool list, are yours, by its <domain>/<name>',
    )
    .action(async function (this: Command, raw: string): Promise<void> {
      const listed = parseListedHandle(raw);
      if (listed === null) {
        this.error(listedHandleInvalid(raw), { exitCode: EXIT_ERROR });
      }
      const path = `/v1/me/listed/${encodeURIComponent(listed.domain)}/${encodeURIComponent(listed.name)}/changes/declare`;
      const { json, data } = await ownerCall(this, deps, path, DeclareAnswer, {
        body: {},
        ok: [200],
      });
      if (wantsJson(this)) stdout(JSON.stringify(json));
      else stdout(declaredLine(`${listed.domain}/${listed.name}`, data));
    });
}
