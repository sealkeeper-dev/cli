// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import { type ApiClient, ApiError } from './api.js';
import type { PairingAnswer } from './responses.js';
import type { Sleep } from './sync.js';

// Whether a poll that failed with error is tried again after the next
// wait. Not approved yet, no answer, a 429 rate_limited or a server error.
// Anything else ends the wait, a 429 with a code of its own included.
export const pollsAgain = (error: ApiError): boolean =>
  error.code === 'pairing_pending' ||
  error.code === 'network_error' ||
  (error.status === 429 && error.code === 'rate_limited') ||
  error.status >= 500;

/*
 * The wait for a pairing code to be approved on the web, for init and
 * login. poll runs every interval the API sent, longer when a Retry-After
 * asks for it but never past the code's life, until it answers. A poll
 * that pollsAgain refuses ends the wait with its error. Once the waits add
 * up to the code's life, the expiry the API sent less the Date of its
 * answer, or of this machine's clock without one, the wait ends with an
 * ApiError pairing_not_found carrying expired, which is what the API
 * answers by then too. No browser is opened.
 */
export async function waitForApproval<T>(
  api: Pick<ApiClient, 'serverDate'>,
  pairing: PairingAnswer,
  wait: Sleep,
  poll: () => Promise<T>,
  expired: string,
): Promise<T> {
  const lifeMs =
    Date.parse(pairing.expiresAt) - (api.serverDate() ?? Date.now());
  const intervalMs = pairing.interval * 1000;
  let waitedMs = 0;
  let nextMs = intervalMs;
  while (waitedMs < lifeMs) {
    await wait(nextMs);
    waitedMs += nextMs;
    nextMs = intervalMs;
    try {
      return await poll();
    } catch (error) {
      if (!(error instanceof ApiError) || !pollsAgain(error)) throw error;
      if (error.retryAfterSec !== null) {
        nextMs = Math.min(
          Math.max(intervalMs, error.retryAfterSec * 1000),
          lifeMs - waitedMs,
        );
      }
    }
  }
  throw new ApiError(0, 'pairing_not_found', expired);
}
