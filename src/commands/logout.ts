// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import { rm } from 'node:fs/promises';
import { basename } from 'node:path';
import type { Command } from 'commander';
import { createApiClient } from '../api.js';
import { type Paths, paths, readConfig } from '../config.js';
import { exists } from '../files.js';
import {
  keyCopies as findKeyCopies,
  deleteKey as removeKey,
} from '../identity.js';
import { cli } from '../invocation.js';
import {
  KEY_REVOKE_PATH,
  KEYS_PAGE_URL,
  type OperatorFile,
  operatorFilePath,
  readOperatorFile,
  removeOperatorFile,
} from '../operator-key.js';
import { stdout, wantsJson } from '../output.js';
import { SchedulerError } from '../routine-scheduler.js';
import { releaseFolders, unboundLines } from './agent.js';
import {
  defaultRoutineDeps,
  jobLines,
  type RoutineDeps,
  uninstallJob,
} from './routine.js';

// Removes the local session. config.json, credential.json, score.json,
// inbox.json, goal.json, operator-slug.json and an older post-prompt.json go,
// and the daily routine job when one is installed. nudge.json and the routine's
// limits and allowlist stay. The key, the log, the cursor and the fingerprint
// files stay too, so a later init brings the same identity back and sync goes
// on where it was.
//
// logout also revokes the operator key login made, sending it once to
// the API that made it to revoke itself, and removes operator.json. When
// that request gets no answer or is refused, the file is removed all the
// same and the last line says the key may still work and where to check.
// SEALKEEPER_API_KEY is never revoked or read.
//
// --delete-key with --yes also deletes the key, every copy of it
// (key.<time>.bak and key.<id>.tmp), the log, the cursor and the fingerprint
// files, as agent delete does, so a new key never signs the events the old one
// logged. There is no prompt, the --yes flag is the confirmation, and
// everything removed is printed. With the key gone the folders init bound to
// this agent are unbound too, and a named home left empty is removed. A plain
// logout keeps them, since the key stays.

const NOT_INITIALISED_LOGOUT = 'not initialised, nothing to log out';

type LogoutOptions = {
  deleteKey?: boolean;
  yes?: boolean;
};

export function register(
  parent: Command,
  deps: RoutineDeps = defaultRoutineDeps,
): Command {
  return parent
    .command('logout')
    .description(
      'Remove the local session for this agent, keeping the key, and the operator key of login',
    )
    .option(
      '--delete-key',
      'also delete the private key, the identity is gone for good',
    )
    .option('--yes', 'confirm --delete-key')
    .action(async function (this: Command, options: LogoutOptions) {
      const p = paths();
      const json = wantsJson(this);
      const deleteKey = options.deleteKey === true && options.yes === true;
      if (!(await exists(p.config))) {
        // After a plain logout only the key and the log are left. The key must
        // still be deletable then, and --delete-key without --yes is refused as
        // before a logout. A copy of the key left with no key beside it holds
        // the seed too, so it counts as a key here.
        const hasKey = await exists(p.key);
        const copies = await findKeyCopies(p);
        const keyLeft = hasKey || copies.length > 0;
        if (options.deleteKey && !options.yes && keyLeft) {
          this.error(deleteKeyRefusal(p, 'this agent', hasKey, copies));
        }
        if (deleteKey && keyLeft) {
          const { removed, keyCopies, hadKey } = await removeSession(p, true);
          const folders = await releaseFolders(p);
          const droppedKey = await dropOperatorKey(deps.fetch);
          if (json) {
            stdout(
              JSON.stringify({
                loggedOut: false,
                removed,
                keyDeleted: true,
                keyCopies,
                folders,
                ...keyField(droppedKey),
              }),
            );
          } else {
            for (const line of deletedKeyLines(
              p,
              'this agent',
              hadKey,
              keyCopies,
            )) {
              stdout(line);
            }
            for (const line of unboundLines(folders)) stdout(line);
            for (const line of operatorKeyLines(droppedKey)) stdout(line);
          }
          return;
        }
        const droppedKey = await dropOperatorKey(deps.fetch);
        if (json) {
          stdout(
            JSON.stringify({
              loggedOut: false,
              removed: [],
              ...keyField(droppedKey),
            }),
          );
        } else if (droppedKey === null) {
          stdout(NOT_INITIALISED_LOGOUT);
        } else {
          for (const line of operatorKeyLines(droppedKey)) stdout(line);
        }
        return;
      }

      // Only used to name the identity in messages. A broken config must not
      // stop logout, so any error here is ignored.
      const agentId = await readConfig(p)
        .then((config) => config?.agentId ?? null)
        .catch(() => null);
      const identity = agentId ? `agent ${agentId}` : 'this agent';

      if (options.deleteKey && !options.yes) {
        this.error(
          deleteKeyRefusal(
            p,
            identity,
            await exists(p.key),
            await findKeyCopies(p),
          ),
        );
      }

      // The job first, so a scheduler that refuses stops logout with
      // everything still in place.
      let routineJob: { removed: string[]; kept: string[] } | null;
      try {
        routineJob = await uninstallJob(deps, p);
      } catch (error) {
        if (error instanceof SchedulerError) {
          this.error(
            `nothing removed. The daily routine job could not be removed: ${error.message}`,
          );
        }
        throw error;
      }
      const { removed, keyCopies, hadKey } = await removeSession(p, deleteKey);
      const folders = deleteKey ? await releaseFolders(p) : [];
      const droppedKey = await dropOperatorKey(deps.fetch);

      if (json) {
        stdout(
          JSON.stringify({
            loggedOut: true,
            removed,
            keyDeleted: deleteKey,
            ...(deleteKey ? { keyCopies } : {}),
            routineJob,
            folders,
            ...keyField(droppedKey),
          }),
        );
        return;
      }
      stdout(`logged out, removed ${removed.join(', ')}`);
      if (routineJob !== null) {
        for (const line of jobLines(routineJob)) stdout(line);
      }
      if (deleteKey) {
        for (const line of deletedKeyLines(p, identity, hadKey, keyCopies)) {
          stdout(line);
        }
        for (const line of unboundLines(folders)) stdout(line);
      } else {
        stdout(
          `kept the key at ${p.key} and the log at ${p.log}, run ${cli('init')} to sign in again`,
        );
      }
      for (const line of operatorKeyLines(droppedKey)) stdout(line);
    });
}

// The operator key logout removed from this machine, its prefix and name
// when the file still read, and whether SealKeeper revoked it, or null
// when there was no file.
type DroppedKey = {
  prefix: string | null;
  name: string | null;
  revoked: boolean;
} | null;

// How long logout waits for the revoke before it goes on without it.
const REVOKE_TIMEOUT_MS = 10_000;

// The stored key revokes itself, sent to the API that made it alone. True
// when SealKeeper answered that it is revoked. No answer, a refusal or a
// key already revoked is false, and logout goes on.
async function revokeHeld(
  held: OperatorFile,
  fetchFn: typeof fetch,
): Promise<boolean> {
  try {
    const api = createApiClient({
      apiUrl: held.apiUrl,
      fetch: fetchFn,
      timeoutMs: REVOKE_TIMEOUT_MS,
    });
    const res = await api.request(KEY_REVOKE_PATH, {
      method: 'POST',
      operatorKey: held.key,
    });
    return res.status === 204;
  } catch {
    return false;
  }
}

// Revokes the key of operator.json when the file reads, then removes the
// file whether or not the revoke went through. A file that does not read
// is removed too. SEALKEEPER_API_KEY is never read here.
async function dropOperatorKey(fetchFn: typeof fetch): Promise<DroppedKey> {
  const file = operatorFilePath();
  if (!(await exists(file))) return null;
  const held = await readOperatorFile(file).catch(() => null);
  const revoked = held === null ? false : await revokeHeld(held, fetchFn);
  await removeOperatorFile(file);
  return { prefix: held?.prefix ?? null, name: held?.name ?? null, revoked };
}

// operatorKey in the --json answer, only when there was one.
const keyField = (dropped: DroppedKey) =>
  dropped === null ? {} : { operatorKey: dropped };

// What logout says about the operator key, nothing when there was none.
function operatorKeyLines(dropped: DroppedKey): string[] {
  if (dropped === null) return [];
  const which =
    dropped.prefix === null
      ? 'the operator key'
      : `the operator key ${dropped.prefix} named ${dropped.name}`;
  return [
    dropped.revoked
      ? `revoked ${which} and removed it from this machine`
      : `removed ${which} from this machine, but SealKeeper did not confirm it is revoked, so it may still work. Check it and revoke it at ${KEYS_PAGE_URL}`,
  ];
}

// What --delete-key without --yes says, three lines, and nothing is
// deleted. Copies left with no key beside them are named in place of the
// key.
function deleteKeyRefusal(
  p: Paths,
  identity: string,
  hasKey: boolean,
  copies: string[],
): string {
  const what =
    hasKey || copies.length === 0
      ? `the key at ${p.key}, any copies of it`
      : `the key copies at ${copies.join(', ')}`;
  return [
    `--delete-key would delete ${what} and the log at ${p.log} along with the local session.`,
    `The identity of ${identity} would be gone for good and its track record could not be extended.`,
    `Nothing was deleted. Run ${cli('logout --delete-key --yes')} to go ahead.`,
  ].join('\n');
}

// What logout --delete-key says it deleted. The key is named only when it
// was there. Each copy of the key is named by its full path, since each held
// the private seed.
function deletedKeyLines(
  p: Paths,
  identity: string,
  hadKey: boolean,
  keyCopies: string[],
): string[] {
  return [
    ...(hadKey
      ? [
          `deleted the key at ${p.key}, the identity of ${identity} is gone for good`,
        ]
      : []),
    ...keyCopies.map((file) => `deleted the key copy at ${file}`),
    `deleted the log at ${p.log}`,
  ];
}

// Removes the session files and, when asked, the key with its copies, the
// cursor and the log. A kept key keeps the cursor, so sync goes on where it
// was after the next init. config.json goes last so a run cut short can be
// repeated. removed names the files and folders that existed, keyCopies
// the full paths of the key copies deleted, hadKey whether the key itself
// was there and deleted.
async function removeSession(
  p: Paths,
  deleteKey: boolean,
): Promise<{ removed: string[]; keyCopies: string[]; hadKey: boolean }> {
  const targets = [
    p.credential,
    p.status,
    p.goal,
    p.operatorSlug,
    ...(deleteKey
      ? [
          p.cursor,
          p.cursorOffset,
          p.log,
          p.fingerprint,
          p.fingerprintRoutine,
          p.fingerprintSources,
          p.promptSecret,
          p.handed,
          p.reportPending,
        ]
      : []),
  ];
  const removed: string[] = [];
  const remove = async (target: string) => {
    if (await exists(target)) removed.push(basename(target));
    await rm(target, { recursive: true, force: true });
  };
  for (const target of targets) await remove(target);
  let keyCopies: string[] = [];
  let hadKey = false;
  if (deleteKey) {
    hadKey = await exists(p.key);
    keyCopies = await removeKey(p);
    if (hadKey) removed.push(basename(p.key));
    removed.push(...keyCopies.map((file) => basename(file)));
  }
  await remove(p.config);
  return { removed, keyCopies, hadKey };
}
