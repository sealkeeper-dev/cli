// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
// The operator key, which signs the owner commands in, kept apart from the
// agent key. login writes it to operator.json in the SealKeeper root and
// logout removes it. SEALKEEPER_API_KEY stands in for the file, for CI.
// The key is never printed, and an error never quotes it.
import { chmod, mkdir, rm } from 'node:fs/promises';
import { hostname as osHostname } from 'node:os';
import { join } from 'node:path';
import { OperatorKey, OperatorKeyName } from '@sealkeeper/schema';
import type { Command } from 'commander';
import { z } from 'zod';
import { API_URL_ENV, resolveApiUrl } from './api.js';
import { ConfigError, sealkeeperRoot, writeFileAtomic } from './config.js';
import { readEnv } from './env.js';
import { readIfExists, tildePath } from './files.js';
import { cli } from './invocation.js';

export const API_KEY_ENV = 'SEALKEEPER_API_KEY';

// The route a key revokes itself on.
export const KEY_REVOKE_PATH = '/v1/me/key/revoke';

// The account page, where a key is made and revoked.
export const KEYS_PAGE_URL = 'https://sealkeeper.run/me/account';

export const operatorFilePath = (root: string = sealkeeperRoot()): string =>
  join(root, 'operator.json');

// What operator.json holds. key is the operator key. id, name and prefix
// name it on the account page, and apiUrl is the API that made it, the one
// API it is sent to.
const OperatorFile = z.object({
  key: OperatorKey,
  id: z.string(),
  name: z.string(),
  prefix: z.string(),
  apiUrl: z.string(),
});
export type OperatorFile = z.infer<typeof OperatorFile>;

// The file, or null when there is none. A file that does not read throws
// ConfigError naming the file alone, never what it holds.
export async function readOperatorFile(
  file: string = operatorFilePath(),
): Promise<OperatorFile | null> {
  const raw = await readIfExists(file);
  if (raw === null) return null;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    json = undefined;
  }
  const parsed = OperatorFile.safeParse(json);
  if (!parsed.success) {
    throw new ConfigError(
      `the operator key file at ${tildePath(file)} does not read, run ${cli('logout')} and then ${cli('login')}`,
    );
  }
  return parsed.data;
}

// Writes the file atomically, readable by its owner alone (mode 600), in
// the root, which only its owner can open (mode 700).
export async function writeOperatorFile(
  data: OperatorFile,
  root: string = sealkeeperRoot(),
): Promise<string> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  const file = operatorFilePath(root);
  await writeFileAtomic(file, `${JSON.stringify(data, null, 2)}\n`, 0o600);
  return file;
}

export async function removeOperatorFile(
  file: string = operatorFilePath(),
): Promise<void> {
  await rm(file, { force: true });
}

// The name a login gives its key, this machine's host name with every
// character a key name cannot hold made a dash, or sealkeeper-cli when
// nothing usable is left.
export function machineKeyName(host: string = osHostname()): string {
  const name = host
    .replace(/[^A-Za-z0-9 ._-]/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 64);
  return OperatorKeyName.safeParse(name).success ? name : 'sealkeeper-cli';
}

// The key an owner command sends and the API it goes to. source says
// where it came from.
export type OperatorAuth = {
  key: string;
  apiUrl: string;
  source: 'env' | 'file';
};

export const NOT_LOGGED_IN = `not logged in, run ${cli('login')} or set ${API_KEY_ENV}`;
const ENV_KEY_INVALID = `${API_KEY_ENV} does not hold an operator key, nothing was sent`;

/*
 * The operator key and the API it goes to, or null when there is none.
 * SEALKEEPER_API_KEY wins over operator.json and goes to the API
 * SEALKEEPER_API_URL names, else configApiUrl, the saved one of this
 * agent, else SealKeeper's, since whoever set the key chose the API too.
 * A key from operator.json goes to the API that made it, the file's
 * apiUrl, and never anywhere else, this machine included. Throws
 * ConfigError, before anything is sent, for a value of SEALKEEPER_API_KEY
 * that is no operator key, a file that does not read, and
 * SEALKEEPER_API_URL naming any other origin than the file's.
 */
export async function readOperatorAuth(
  configApiUrl: string | null,
): Promise<OperatorAuth | null> {
  const fromEnv = readEnv(API_KEY_ENV);
  if (fromEnv !== undefined) {
    if (!OperatorKey.safeParse(fromEnv).success) {
      throw new ConfigError(ENV_KEY_INVALID);
    }
    return {
      key: fromEnv,
      apiUrl: resolveApiUrl({ config: configApiUrl }),
      source: 'env',
    };
  }
  const file = await readOperatorFile();
  if (file === null) return null;
  const asked = readEnv(API_URL_ENV);
  if (asked !== undefined && originOf(asked) !== originOf(file.apiUrl)) {
    throw new ConfigError(
      `the stored operator key belongs to ${originOf(file.apiUrl)} and ${API_URL_ENV} names ${originOf(asked) ?? asked}, nothing was sent. Set ${API_KEY_ENV} to a key of that API, or run ${cli('login')} against it`,
    );
  }
  return { key: file.key, apiUrl: file.apiUrl, source: 'file' };
}

// The origin of url, or null for one that does not parse.
function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

// readOperatorAuth for a command, whose refusal ends it with exitCode.
export async function findOperatorAuth(
  cmd: Command,
  configApiUrl: string | null,
  exitCode = 1,
): Promise<OperatorAuth | null> {
  try {
    return await readOperatorAuth(configApiUrl);
  } catch (error) {
    if (error instanceof ConfigError) cmd.error(error.message, { exitCode });
    throw error;
  }
}
