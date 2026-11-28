// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import {
  audienceOf,
  generateKeypair,
  type LoginPairingRequest,
  signRequest,
} from '@sealkeeper/schema';
import type { Command } from 'commander';
import { ApiError, createApiClient } from '../api.js';
import { commandApiUrl } from '../cli-config.js';
import { tildePath } from '../files.js';
import { cli } from '../invocation.js';
import {
  KEYS_PAGE_URL,
  machineKeyName,
  operatorFilePath,
  readOperatorFile,
  writeOperatorFile,
} from '../operator-key.js';
import { stderr, stdout, wantsJson } from '../output.js';
import { waitForApproval } from '../pairing-wait.js';
import { OperatorKeyAnswer, PairingAnswer } from '../responses.js';
import { type Sleep, sleep } from '../sync.js';
import { VERSION } from '../version.js';
import { configApiUrl } from './check.js';

// fetch stands in for the API, sleep for the wait between polls and
// hostname for this machine's name, so tests can drive all three.
export type LoginDeps = {
  fetch?: typeof fetch;
  sleep?: Sleep;
  hostname?: () => string;
};

export const LOGIN_EXPIRED = `the sign in code expired before it was approved, run ${cli('login')} again`;

// What login says when the API may have made a key that this machine did
// not keep, a poll with no answer before the pairing was gone, an answer
// that did not read, or a file that could not be written. The key is never
// printed, so the owner checks the keys and revokes it there.
export const maybeMade = (name: string): string =>
  `a key named ${name} may have been made that this machine did not keep. Check the keys at ${KEYS_PAGE_URL}, revoke it if it is there, and run ${cli('login')} again`;

// A poll whose request may have reached the API with no answer coming
// back, no answer at all or a server error.
const unanswered = (error: unknown): boolean =>
  error instanceof ApiError &&
  (error.code === 'network_error' || error.status >= 500);

/*
 * Signs this machine in as the operator, for the owner commands. It makes a
 * key pair for this login alone, which never touches the agent key, signs
 * a login request with it, prints the page and the code to approve, and
 * polls until the code is approved on the web, when the answer carries an
 * operator key named after this machine. The key goes to operator.json in
 * the SealKeeper root, readable by its owner alone, and is never printed.
 * The key pair is dropped once the login ends.
 */
export function register(parent: Command, deps: LoginDeps = {}): Command {
  return parent
    .command('login')
    .description(
      'Sign this machine in as the operator for the testbench, declare and mcp commands, with a key kept apart from the agent key',
    )
    .action(async function (this: Command): Promise<void> {
      const json = wantsJson(this);
      const file = operatorFilePath();
      const held = await readOperatorFile(file).catch(() => null);
      if (held !== null) {
        this.error(
          `already logged in with the key ${held.prefix}, named ${held.name}. Run ${cli('logout')} first to sign in again`,
        );
      }
      const apiUrl = commandApiUrl(this, await configApiUrl());
      const api = createApiClient({ apiUrl, fetch: deps.fetch });
      const pair = await generateKeypair();
      const aud = audienceOf(api.apiUrl);
      const name = machineKeyName(deps.hostname?.());
      const payload = (): LoginPairingRequest => ({
        publicKey: pair.agentId,
        name,
        version: VERSION,
        issuedAt: new Date().toISOString(),
      });
      const signed = (purpose: 'login.pair' | 'login.key') =>
        signRequest(payload(), pair.privateKey, pair.agentId, aud, purpose);

      // Set once a poll for the key got no answer, after which the API
      // may have made the key and a later poll finds the pairing used.
      let lostAnswer = false;
      let made: OperatorKeyAnswer;
      try {
        const pairing = await api.call('/v1/pairings/login', PairingAnswer, {
          body: { envelope: await signed('login.pair') },
          ok: [201],
        });
        stderr(`Open ${pairing.url}`);
        stderr(`Approve code ${pairing.code}`);
        made = await waitForApproval(
          api,
          pairing,
          deps.sleep ?? sleep,
          async () => {
            try {
              return await api.call(
                '/v1/pairings/login/key',
                OperatorKeyAnswer,
                { body: { envelope: await signed('login.key') }, ok: [201] },
              );
            } catch (error) {
              if (unanswered(error)) lostAnswer = true;
              throw error;
            }
          },
          LOGIN_EXPIRED,
        );
      } catch (error) {
        if (error instanceof ApiError) {
          // A 201 whose body did not read carried a key all the same.
          const keyLost =
            (error.code === 'bad_response' && error.status === 201) ||
            (error.code === 'pairing_not_found' && lostAnswer);
          this.error(
            keyLost
              ? maybeMade(name)
              : error.code === 'pairing_not_found'
                ? LOGIN_EXPIRED
                : error.message,
          );
        }
        throw error;
      }

      try {
        await writeOperatorFile({
          key: made.key,
          id: made.id,
          name: made.name,
          prefix: made.prefix,
          apiUrl: api.apiUrl,
        });
      } catch {
        this.error(maybeMade(made.name));
      }
      if (json) {
        stdout(
          JSON.stringify({
            loggedIn: true,
            id: made.id,
            name: made.name,
            prefix: made.prefix,
            file,
          }),
        );
        return;
      }
      stdout(
        `logged in, the key ${made.prefix} named ${made.name} is kept in ${tildePath(file)}`,
      );
    });
}
